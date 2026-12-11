const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const fsSync = require('node:fs');

const { createConfigStore, normalizeSettings } = require('../electron/config-store');
const { createRuntimeConfig } = require('../electron/runtime-config');
const { validateSettingsUpdate } = require('../electron/settings-validation');

test('新安装默认关闭同步，旧设置缺字段时保留历史开启行为', async () => {
  const freshPath = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-fresh-settings-'));
  const legacyPath = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-legacy-settings-'));
  try {
    const fresh = createConfigStore({ userDataPath: freshPath });
    assert.equal(fresh.load().syncEnabled, false);

    const legacy = createConfigStore({ userDataPath: legacyPath });
    await fs.mkdir(legacy.directory, { recursive: true });
    await fs.writeFile(legacy.filePath, JSON.stringify({ schemaVersion: 1, vaultDir: 'C:\\vault' }), 'utf8');
    assert.equal(legacy.load().syncEnabled, true);

    await fs.writeFile(legacy.filePath, JSON.stringify({ schemaVersion: 1, syncEnabled: false }), 'utf8');
    assert.equal(legacy.load().syncEnabled, false);
  } finally {
    await Promise.all([freshPath, legacyPath].map(target => fs.rm(target, { recursive: true, force: true })));
  }
});

test('桌面设置原子保存并保留上一版快照', async () => {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-settings-'));
  try {
    const store = createConfigStore({ userDataPath });
    store.write({ ...normalizeSettings(), vaultDir: 'C:\\vault-one' });
    store.write({ ...store.load(), vaultDir: 'C:\\vault-two' });

    assert.equal(store.load().vaultDir, 'C:\\vault-two');
    const previous = JSON.parse(await fs.readFile(store.backupPath, 'utf8'));
    assert.equal(previous.vaultDir, 'C:\\vault-one');
  } finally {
    await fs.rm(userDataPath, { recursive: true, force: true });
  }
});

test('比应用更新的设置版本不会被旧版静默覆写', async () => {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-newer-settings-'));
  try {
    const store = createConfigStore({ userDataPath });
    await fs.mkdir(store.directory, { recursive: true });
    await fs.writeFile(store.filePath, JSON.stringify({ schemaVersion: 99, vaultDir: 'C:\\future' }), 'utf8');
    await fs.writeFile(store.backupPath, JSON.stringify({ schemaVersion: 1, vaultDir: 'C:\\old' }), 'utf8');

    assert.throws(() => store.load(), /更新版本/);
  } finally {
    await fs.rm(userDataPath, { recursive: true, force: true });
  }
});

test('旧版 AI 密文设置会被忽略并在下一次保存时移除，不读取安全存储', async () => {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-legacy-ai-'));
  try {
    const store = createConfigStore({
      userDataPath,
      safeStorage: { decryptString() { throw new Error('不应读取旧密文'); } }
    });
    await fs.mkdir(store.directory, { recursive: true });
    await fs.writeFile(store.filePath, JSON.stringify({
      schemaVersion: 4,
      vaultDir: 'C:\\vault',
      secrets: { anthropicApiKey: 'legacy-encrypted-value' }
    }), 'utf8');

    const settings = store.load();
    assert.equal(Object.hasOwn(settings, 'secrets'), false);
    store.write(settings);
    const saved = JSON.parse(await fs.readFile(store.filePath, 'utf8'));
    assert.equal(Object.hasOwn(saved, 'secrets'), false);
    assert.equal(Object.hasOwn(saved, 'anthropicApiKey'), false);
  } finally {
    await fs.rm(userDataPath, { recursive: true, force: true });
  }
});

test('旧检查器和 AI 设置字段在归一化时被丢弃，且不再接受更新', () => {
  const normalized = normalizeSettings({
    vaultDir: ' /vault ',
    checkDraftPath: ' /tools/check_draft.py ',
    pythonPath: ' python3 ',
    anthropicApiKey: 'legacy-value',
    secrets: { anthropicApiKey: 'legacy-encrypted-value' }
  });
  assert.deepEqual(normalized, {
    schemaVersion: 5,
    vaultDir: '/vault',
    device: '',
    readOnly: false,
    syncEnabled: false,
    syncIntervalMinutes: 15,
    launchAtLogin: false,
    theme: 'system'
  });
  assert.throws(() => validateSettingsUpdate({
    settings: { vaultDir: '/vault', checkDraftPath: '/tools/check_draft.py' }
  }), /未知设置字段：checkDraftPath/);
  assert.throws(() => validateSettingsUpdate({
    settings: { vaultDir: '/vault', pythonPath: 'python3' }
  }), /未知设置字段：pythonPath/);
  assert.throws(() => validateSettingsUpdate({
    settings: { vaultDir: '/vault' }, secrets: {}
  }), /未知设置数据字段：secrets/);
});

test('设置归一化把同步间隔限制为有效整数范围', () => {
  assert.equal(normalizeSettings({ syncIntervalMinutes: 0 }).syncIntervalMinutes, 1);
  assert.equal(normalizeSettings({ syncIntervalMinutes: 12.9 }).syncIntervalMinutes, 12);
  assert.equal(normalizeSettings({ syncIntervalMinutes: 9_999 }).syncIntervalMinutes, 1_440);
  assert.equal(normalizeSettings({ syncIntervalMinutes: 'invalid' }).syncIntervalMinutes, 15);
});

test('运行配置总是生成新的内部令牌并固定回环随机端口', () => {
  const settings = normalizeSettings({ vaultDir: path.resolve('vault') });
  const one = createRuntimeConfig(settings);
  const two = createRuntimeConfig(settings);
  assert.equal(one.host, '127.0.0.1');
  assert.equal(one.port, 0);
  assert.equal(one.internalToken.length, 64);
  assert.notEqual(one.internalToken, two.internalToken);
});

test('窗口外框由主进程决定，设置文件里写了也不生效', () => {
  const settings = normalizeSettings({ vaultDir: path.resolve('vault') });
  assert.equal(createRuntimeConfig(settings).windowChrome, 'native');
  assert.equal(createRuntimeConfig(settings, { windowChrome: 'inset' }).windowChrome, 'inset');
  assert.equal(createRuntimeConfig({ ...settings, windowChrome: 'inset' }).windowChrome, 'native');
});

// settings.json 的落盘过去是裸 fs.renameSync。这个应用发 Windows，那边的 rename
// 会被杀毒软件和索引服务的瞬时句柄打断（EPERM/EACCES/EBUSY）—— vault 里的笔记
// 早就为此走 atomic.js 的重试了，唯独设置文件没有。而它偏偏是被夹在
// 「改设置 → 重启运行时 → 失败就整体回滚」中间的那一次写入：在这里 EBUSY 一下，
// 一份本来完全合法的新配置就被连坐回滚掉，用户看到的是「保存设置失败」。
test('设置落盘遇到 Windows 瞬时占用时重试，而不是让保存失败', async () => {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-settings-busy-'));
  const rename = fsSync.renameSync;
  let attempts = 0;
  fsSync.renameSync = (...args) => {
    attempts += 1;
    if (attempts <= 3) {
      const error = new Error('文件正被占用');
      error.code = 'EBUSY';
      throw error;
    }
    return rename(...args);
  };

  try {
    const store = createConfigStore({ userDataPath: userData });
    const written = store.write({ ...normalizeSettings(), device: 'busy-box' });
    assert.equal(written.device, 'busy-box');
    assert.equal(attempts, 4, '前三次应被当成瞬时占用重试');
    assert.equal(store.load().device, 'busy-box');

    // 重试路径不能留下临时文件：设置目录里除了 settings.json 不该多出东西。
    assert.deepEqual((await fs.readdir(store.directory)).sort(), ['settings.json']);
  } finally {
    fsSync.renameSync = rename;
    await fs.rm(userData, { recursive: true, force: true });
  }
});

// 真失败（不在瞬时占用码表里）必须照常抛出去，别把重试写成吞错误。
test('设置落盘遇到非瞬时错误立刻失败且不留临时文件', async () => {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-settings-fail-'));
  const rename = fsSync.renameSync;
  let attempts = 0;
  fsSync.renameSync = () => {
    attempts += 1;
    const error = new Error('磁盘只读');
    error.code = 'EROFS';
    throw error;
  };

  try {
    const store = createConfigStore({ userDataPath: userData });
    assert.throws(() => store.write({ ...normalizeSettings(), device: 'doomed' }), /磁盘只读/);
    assert.equal(attempts, 1, '非瞬时错误不该重试');
    assert.deepEqual(await fs.readdir(store.directory), []);
  } finally {
    fsSync.renameSync = rename;
    await fs.rm(userData, { recursive: true, force: true });
  }
});

test('外观设置只接受跟随系统、浅色、深色，旧配置默认跟随系统', () => {
  assert.equal(normalizeSettings({ vaultDir: '/vault' }).theme, 'system');
  assert.equal(normalizeSettings({ vaultDir: '/vault', theme: 'dark' }).theme, 'dark');
  assert.equal(normalizeSettings({ vaultDir: '/vault', theme: 'sepia' }).theme, 'system');
  assert.doesNotThrow(() => validateSettingsUpdate({ settings: { vaultDir: '/vault', theme: 'light' } }));
  assert.throws(() => validateSettingsUpdate({ settings: { vaultDir: '/vault', theme: 'sepia' } }), /外观/);
});

test('索引库放在应用数据目录，每个资料库一份，资料库里不再出现 workstation.db', () => {
  const { indexDatabasePath, pruneStaleIndexes } = require('../electron/runtime-config');
  const indexDir = path.resolve('user-data', 'index');
  const vaultA = normalizeSettings({ vaultDir: path.resolve('vault-a') });
  const vaultB = normalizeSettings({ vaultDir: path.resolve('vault-b') });
  const configA = createRuntimeConfig(vaultA, { indexDir });
  assert.equal(path.dirname(configA.dbPath), indexDir);
  assert.ok(!configA.dbPath.startsWith(configA.vaultDir), '索引不在资料库里');
  assert.equal(createRuntimeConfig(vaultA, { indexDir }).dbPath, configA.dbPath, '同一个资料库总是同一份索引');
  assert.notEqual(createRuntimeConfig(vaultB, { indexDir }).dbPath, configA.dbPath);
  assert.equal(indexDatabasePath(indexDir, path.resolve('vault-a') + path.sep), configA.dbPath, '结尾斜杠不影响');

  const physicalRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ws-index-physical-'));
  try {
    const realVault = path.join(physicalRoot, 'CaféVault');
    fsSync.mkdirSync(realVault, { recursive: true });
    const symlinkVault = path.join(physicalRoot, 'vault-link');
    let symlinkCreated = false;
    try {
      fsSync.symlinkSync(realVault, symlinkVault, 'dir');
      symlinkCreated = true;
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error?.code)) throw error;
    }
    if (symlinkCreated) {
      assert.equal(indexDatabasePath(indexDir, symlinkVault), indexDatabasePath(indexDir, realVault), '指向同一目录的符号链接共享同一份索引');
    }
    if (process.platform === 'darwin') {
      const nfdAlias = path.join(physicalRoot, 'Cafe\u0301Vault');
      if (fsSync.existsSync(nfdAlias)) {
        assert.equal(indexDatabasePath(indexDir, nfdAlias), indexDatabasePath(indexDir, realVault), 'macOS NFC/NFD 别名共享同一份索引');
      }
      const lowerAlias = path.join(physicalRoot, 'cafévault');
      if (fsSync.existsSync(lowerAlias)) {
        assert.equal(indexDatabasePath(indexDir, lowerAlias), indexDatabasePath(indexDir, realVault), 'macOS 大小写不敏感卷上大小写别名共享同一份索引');
      }
    }
  } finally {
    fsSync.rmSync(physicalRoot, { recursive: true, force: true });
  }

  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ws-index-'));
  try {
    const current = indexDatabasePath(dir, '/current');
    const stale = indexDatabasePath(dir, '/stale');
    const recent = indexDatabasePath(dir, '/recent');
    for (const file of [current, stale, stale + '-wal', recent]) fsSync.writeFileSync(file, 'x');
    const old = new Date(Date.now() - 200 * 86_400_000);
    fsSync.utimesSync(stale, old, old);
    fsSync.utimesSync(stale + '-wal', old, old);
    fsSync.utimesSync(current, old, old);
    pruneStaleIndexes(dir, current);
    assert.deepEqual(fsSync.readdirSync(dir).sort(), [path.basename(current), path.basename(recent)].sort());
  } finally {
    fsSync.rmSync(dir, { recursive: true, force: true });
  }
});

test('旧索引和缓存索引都按最近活动的 SQLite 文件决定是否清理', async t => {
  const { indexDatabasePath, pruneStaleIndexes, removeLegacyVaultIndex } = require('../electron/runtime-config');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-index-companions-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const legacy = path.join(dir, 'workstation.db');
  const cached = indexDatabasePath(dir, '/inactive');
  const currentIndex = indexDatabasePath(dir, '/current');
  const bases = [legacy, cached];
  const companions = ['-wal', '-shm', '-journal'];
  const files = bases.flatMap(base => ['', ...companions].map(suffix => base + suffix));
  const now = new Date();
  const old = new Date(now.getTime() - 100 * 86_400_000);
  for (const file of files) {
    await fs.writeFile(file, 'x');
    await fs.utimes(file, old, old);
  }
  const cleanIndexes = () => {
    removeLegacyVaultIndex(dir, now.getTime());
    pruneStaleIndexes(dir, currentIndex, now.getTime());
  };
  const expected = files.map(file => path.basename(file)).sort();
  for (const suffix of companions) {
    for (const base of bases) await fs.utimes(base + suffix, now, now);
    cleanIndexes();
    assert.deepEqual((await fs.readdir(dir)).sort(), expected, suffix + ' 最近写入时保留整组文件');
    for (const base of bases) await fs.utimes(base + suffix, old, old);
  }

  const lstatSync = fsSync.lstatSync;
  const stat = t.mock.method(fsSync, 'lstatSync', (file, options) => {
    if (file.endsWith('-wal')) throw Object.assign(new Error('文件被占用'), { code: 'EBUSY' });
    return lstatSync(file, options);
  });
  cleanIndexes();
  assert.deepEqual((await fs.readdir(dir)).sort(), expected, '无法读取修改时间时保留整组文件');
  stat.mock.restore();

  cleanIndexes();
  assert.deepEqual(await fs.readdir(dir), [], '所有文件都已过期时才删除整组文件');
});

test('设置文件损坏：坏文件改名留存，用备份并报告；坏文件不会覆盖好备份；两份都坏按首次启动处理', async () => {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-settings-corrupt-'));
  try {
    const store = createConfigStore({ userDataPath });
    store.write({ ...normalizeSettings(), vaultDir: '/vault-one', device: 'mac-1' });
    store.write({ ...store.load(), vaultDir: '/vault-two' });
    await fs.writeFile(store.filePath, '{"schemaVersion":5,"vaultDir":"/vault-tw');
    const restored = store.load();
    assert.equal(restored.vaultDir, '/vault-one');
    assert.equal(store.lastLoadIssue().kind, 'backup');
    assert.match(path.basename(store.lastLoadIssue().corruptPath), /^settings\.corrupt-.+\.json$/);
    await fs.writeFile(store.filePath, '{broken');
    store.write({ ...restored, device: 'mac-1' });
    assert.equal(JSON.parse(await fs.readFile(store.backupPath, 'utf8')).vaultDir, '/vault-one', '坏的主文件不会被拷成备份');
    await fs.writeFile(store.filePath, '{broken');
    await fs.writeFile(store.backupPath, '{broken too');
    const reset = store.load();
    assert.equal(reset.vaultDir, '');
    assert.equal(store.lastLoadIssue().kind, 'reset');
  } finally {
    await fs.rm(userDataPath, { recursive: true, force: true });
  }
});

test('设备名不能清空；老用户沿用主机名算出的设备名', () => {
  const { legacyDeviceName, normalizeDeviceName } = require('../src/config');
  assert.throws(() => validateSettingsUpdate({ settings: { vaultDir: '/vault', device: '  ' } }), /设备名不能为空/);
  assert.doesNotThrow(() => validateSettingsUpdate({ settings: { vaultDir: '/vault', device: 'mac-1' } }));
  assert.equal(legacyDeviceName('vm'), normalizeDeviceName('vm'));
  assert.equal(legacyDeviceName('Zhangs-MacBook-Pro.local'), normalizeDeviceName('Zhangs-MacBook-Pro.local'));
});

test('资料库里旧版本留下的 workstation.db：几天没动过就清掉，最近还在用的不碰', async () => {
  const { removeLegacyVaultIndex, LEGACY_INDEX_IDLE_DAYS } = require('../electron/runtime-config');
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-legacy-index-'));
  try {
    for (const name of ['workstation.db', 'workstation.db-wal', 'workstation.db-shm']) await fs.writeFile(path.join(vault, name), 'x');
    assert.deepEqual(removeLegacyVaultIndex(vault), [], '刚修改过：可能另一台设备的旧版本正开着');
    const later = Date.now() + (LEGACY_INDEX_IDLE_DAYS + 1) * 86_400_000;
    assert.deepEqual(removeLegacyVaultIndex(vault, later), ['workstation.db', 'workstation.db-wal', 'workstation.db-shm']);
    assert.deepEqual(await fs.readdir(vault), []);
    assert.deepEqual(removeLegacyVaultIndex(vault, later), []);
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});

test('换资料库失败回滚后 revision 回到设置窗口看到的那一版，下次保存不误报冲突', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  const replace = main.slice(main.indexOf('async function replaceRuntime('), main.indexOf('function enqueueRestart('));
  assert.match(replace, /const revisionBefore = settingsRevision;/);
  const rollback = replace.slice(replace.indexOf('} catch (error) {'));
  assert.ok(rollback.indexOf('writeSettings(previousSettings)') > -1);
  assert.ok(rollback.indexOf('settingsRevision = revisionBefore;') > rollback.indexOf('writeSettings(previousSettings)'));
});

test('启动时的运行时也排进重启队列：启动途中退出会等它起来再停掉', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  const startup = main.slice(main.indexOf('const choice = await chooseInitialVault();'));
  assert.match(startup, /await enqueueRestart\(async \(\) => \{[^}]*setRuntime\(await startConfiguredRuntime\(settings\)\);/);
  // 此前被强行中断的「复制并切换」留下的暂存目录，在同一个重启队列回调里、启动运行时之前收拾。
  assert.match(startup, /await enqueueRestart\(async \(\) => \{[^}]*interruptedMigrations = await settleInterruptedMigrations\(\);[^}]*setRuntime\(await startConfiguredRuntime\(settings\)\);/);
  assert.match(startup, /\} catch \(error\) \{\s*\/\/[^\n]*\n\s*if \(quitting\) return;/);
  const finish = main.slice(main.indexOf('async function finishQuit()'), main.indexOf('function endSession()'));
  assert.ok(finish.indexOf('await restartQueue;') < finish.indexOf('await runtime?.stop();'));
});

test('设置里的 Git 操作经 git-mutation.js 进 Git 队列，等待时不占重启队列，执行前复核是否在退出', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  assert.match(main, /const runGitMutation = createGitMutationRunner\(\{\s*enqueueRestart,\s*assertTarget: assertGitMutationTarget,\s*snapshot: \(\) => \(\{[^}]*\bquitting\b[^}]*\}\)/);
  assert.match(main, /snapshot: \(\) => \(\{ runtime, vaultDir: settings\.vaultDir, revision: settingsRevision, quitting \}\)/);
  assert.doesNotMatch(main, /runSerialized/, 'Git 队列只经 git-mutation.js 进入，main.js 里不再直接排队');
});

test('替换运行时先收拾中断的迁移；复制完成后失败时先写回旧设置，再记下撤销、撤销副本', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  const replace = main.slice(main.indexOf('async function replaceRuntime('), main.indexOf('function enqueueRestart('));
  const settle = replace.indexOf('await settleInterruptedMigrations()');
  assert.ok(settle > -1 && settle < replace.indexOf('migrateVaultContents('), '每次替换运行时都先收拾中断的迁移');
  assert.ok(replace.indexOf('await migrationJournal.finish()') > replace.indexOf('writeSettings(nextSettings);'), '写入新设置后才清掉这次迁移的记录');
  const rollback = replace.slice(replace.indexOf('} catch (error) {'));
  assert.ok(rollback.indexOf('writeSettings(previousSettings)') > -1);
  assert.ok(rollback.indexOf('writeSettings(previousSettings)') < rollback.indexOf('discardMigratedCopy('), '旧设置写回之后才动副本');
  assert.match(rollback, /settingsRestored\s*\?\s*await discardMigratedCopy\(migration\.receipt, \{ journal: migrationJournal \}\)/);
});
