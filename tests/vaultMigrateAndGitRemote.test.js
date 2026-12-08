const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { inspectVaultChange, migrateVaultContents } = require('../electron/vault-migrate');
const {
  validateSyncRemote,
  inspectGitRepository,
  initGitRepository,
  testGitRemote,
  configureGitRemote,
  removeGitRemote
} = require('../src/gitRemote');

test('资料库迁移：空目标目录可复制并保留原目录，跳过派生数据库与临时文件', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-vault-migrate-'));
  try {
    const source = path.join(root, 'old-vault');
    const target = path.join(root, 'new-vault');
    await fsp.mkdir(path.join(source, 'notes', 'inbox'), { recursive: true });
    await fsp.mkdir(path.join(source, 'cards'), { recursive: true });
    await fsp.mkdir(path.join(source, 'reviews'), { recursive: true });
    await fsp.mkdir(target, { recursive: true });

    await fsp.writeFile(path.join(source, 'notes', 'inbox', 'a.md'), '# 笔记 A\n');
    await fsp.writeFile(path.join(source, 'cards', 'deck.md'), '## 题目\n答案\n');
    await fsp.writeFile(path.join(source, 'reviews', '2026-12-pc.jsonl'), '{"card_id":"deck/题目","rating":3,"ts":"2026-12-08T00:00:00.000Z"}\n');
    await fsp.writeFile(path.join(source, 'workstation.db'), 'legacy-db');
    await fsp.writeFile(path.join(source, 'workstation.db-wal'), 'legacy-wal');
    await fsp.writeFile(path.join(source, 'a.md.tmp-123-00000000-0000-4000-8000-000000000000'), 'temp');

    execFileSync('git', ['init', '-q', '-b', 'main', source]);
    execFileSync('git', ['-C', source, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', source, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', source, 'add', 'notes', 'cards', 'reviews']);
    execFileSync('git', ['-C', source, 'commit', '-q', '-m', 'init']);

    const info = await inspectVaultChange({
      previousVaultDir: source,
      nextVaultDir: target,
      pickedDirs: new Set([target])
    });
    assert.equal(info.changed, true);
    assert.equal(info.sourceExists, true);
    assert.equal(info.targetEmpty, true);
    assert.equal(info.overlapping, false);
    assert.equal(info.isLinkedWorktree, false);
    assert.equal(info.canMigrate, true);

    const outcome = await migrateVaultContents({ sourceDir: source, targetDir: target });
    assert.ok(outcome.copied >= 3);
    assert.equal(await fsp.readFile(path.join(target, 'notes', 'inbox', 'a.md'), 'utf8'), '# 笔记 A\n');
    assert.equal(await fsp.readFile(path.join(target, 'cards', 'deck.md'), 'utf8'), '## 题目\n答案\n');
    assert.equal(fs.existsSync(path.join(target, 'workstation.db')), false);
    assert.equal(fs.existsSync(path.join(target, 'workstation.db-wal')), false);
    assert.equal(fs.existsSync(path.join(target, 'a.md.tmp-123-00000000-0000-4000-8000-000000000000')), false);
    assert.equal(fs.existsSync(path.join(source, 'notes', 'inbox', 'a.md')), true, '原目录内容保持不动');
    // 复制后的 .git 目录仍完整可用。
    const gitLog = execFileSync('git', ['-C', target, 'log', '--oneline', '-1'], { encoding: 'utf8' });
    assert.match(gitLog, /init/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('资料库迁移拒绝非空目标、包含关系目录以及 linked worktree', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-vault-migrate-guard-'));
  try {
    const source = path.join(root, 'vault');
    const existingTarget = path.join(root, 'other-vault');
    const nestedTarget = path.join(source, 'sub-empty');
    const linkedSource = path.join(root, 'linked');
    const emptyTarget = path.join(root, 'empty-target');
    await fsp.mkdir(path.join(source, 'notes'), { recursive: true });
    await fsp.mkdir(path.join(existingTarget, 'notes'), { recursive: true });
    await fsp.mkdir(nestedTarget, { recursive: true });
    await fsp.mkdir(path.join(linkedSource, 'notes'), { recursive: true });
    await fsp.mkdir(emptyTarget, { recursive: true });
    await fsp.writeFile(path.join(linkedSource, '.git'), 'gitdir: ../somewhere\n');

    const nonEmpty = await inspectVaultChange({ previousVaultDir: source, nextVaultDir: existingTarget });
    assert.equal(nonEmpty.changed, true);
    assert.equal(nonEmpty.targetEmpty, false);
    assert.equal(nonEmpty.canMigrate, false);
    await assert.rejects(() => migrateVaultContents({ sourceDir: source, targetDir: existingTarget }), /目标目录不为空/);

    const nested = await inspectVaultChange({
      previousVaultDir: source,
      nextVaultDir: nestedTarget,
      pickedDirs: new Set([nestedTarget])
    });
    assert.equal(nested.overlapping, true);
    assert.equal(nested.canMigrate, false);
    await assert.rejects(() => migrateVaultContents({ sourceDir: source, targetDir: nestedTarget }), /原目录内部或上级目录/);

    const worktree = await inspectVaultChange({
      previousVaultDir: linkedSource,
      nextVaultDir: emptyTarget,
      pickedDirs: new Set([emptyTarget])
    });
    assert.equal(worktree.isLinkedWorktree, true);
    assert.equal(worktree.canMigrate, false);
    await assert.rejects(() => migrateVaultContents({ sourceDir: linkedSource, targetDir: emptyTarget }), /linked worktree/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('Git 远端地址校验只接受安全的 HTTPS、ssh:// 与 SCP 形式', () => {
  assert.equal(validateSyncRemote('https://github.com/user/vault.git'), 'https://github.com/user/vault.git');
  assert.equal(validateSyncRemote('ssh://git@github.com/user/vault.git'), 'ssh://git@github.com/user/vault.git');
  assert.equal(validateSyncRemote('git@github.com:user/vault.git'), 'git@github.com:user/vault.git');
  for (const bad of [
    '',
    '--upload-pack=evil',
    'file:///tmp/repo.git',
    'ext::sh -c evil',
    'C:\\local\\repo',
    'https://user:pass@github.com/user/vault.git',
    'http://github.com/user/vault.git'
  ]) {
    assert.throws(() => validateSyncRemote(bad), /Git 同步|远端地址/);
  }
});

test('Git 仓库状态检测、初始化、连接/更新和移除远端正常工作', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-git-remote-'));
  try {
    const vault = path.join(root, 'vault');
    await fsp.mkdir(path.join(vault, 'notes'), { recursive: true });

    const before = await inspectGitRepository(vault);
    assert.equal(before.gitInstalled, true);
    assert.equal(before.isRepo, false);
    assert.equal(before.remoteName, '');

    const initialized = await initGitRepository(vault);
    assert.equal(initialized.isRepo, true);
    assert.equal(initialized.branch, 'main');
    assert.equal(initialized.remotes.length, 0);

    const added = await configureGitRemote(vault, 'https://github.com/example/vault.git');
    assert.equal(added.remoteName, 'origin');
    assert.equal(added.remoteUrl, 'https://github.com/example/vault.git');

    const updated = await configureGitRemote(vault, 'git@github.com:example/vault-v2.git');
    assert.equal(updated.remoteName, 'origin');
    assert.equal(updated.remoteUrl, 'git@github.com:example/vault-v2.git');

    const removed = await removeGitRemote(vault, 'origin');
    assert.equal(removed.remoteName, '');
    assert.equal(removed.remoteUrl, '');
    assert.equal(removed.remotes.length, 0);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('测试远端连接区分空仓库、有分支仓库、鉴权失败与仓库不存在', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-git-test-remote-'));
  try {
    const empty = await testGitRemote(root, 'https://github.com/example/empty.git', {
      runner: async (_cmd, args) => {
        if (args.includes('config')) { const err = new Error('missing'); err.code = 1; throw err; }
        return { stdout: '', stderr: '' };
      }
    });
    assert.equal(empty.ok, true);
    assert.equal(empty.empty, true);
    assert.match(empty.message, /空仓库/);

    const populated = await testGitRemote(root, 'https://github.com/example/vault.git', {
      runner: async (_cmd, args) => {
        if (args.includes('config')) { const err = new Error('missing'); err.code = 1; throw err; }
        return { stdout: 'abc123\trefs/heads/main\ndef456\trefs/heads/dev\n', stderr: '' };
      }
    });
    assert.equal(populated.ok, true);
    assert.equal(populated.headCount, 2);
    assert.match(populated.message, /2 个分支/);

    await assert.rejects(() => testGitRemote(root, 'https://github.com/example/private.git', {
      runner: async (_cmd, args) => {
        if (args.includes('config')) { const err = new Error('missing'); err.code = 1; throw err; }
        const err = new Error('auth');
        err.stderr = 'fatal: Authentication failed for ...';
        throw err;
      }
    }), /登录认证/);

    await assert.rejects(() => testGitRemote(root, 'https://github.com/example/missing.git', {
      runner: async (_cmd, args) => {
        if (args.includes('config')) { const err = new Error('missing'); err.code = 1; throw err; }
        const err = new Error('missing');
        err.stderr = 'ERROR: Repository not found.';
        throw err;
      }
    }), /不存在或当前账号无权访问/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('P0-1 迁移故障安全：源与目标同含 .DS_Store 不冲突且失败绝不删除目标原有或并发新文件', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-vault-migrate-safe-'));
  try {
    const source = path.join(root, 'src');
    const target = path.join(root, 'dst');
    await fsp.mkdir(path.join(source, 'notes'), { recursive: true });
    await fsp.mkdir(target, { recursive: true });
    await fsp.writeFile(path.join(source, 'notes', 'a.md'), '# A\n');
    await fsp.writeFile(path.join(source, '.DS_Store'), 'source-ds');
    await fsp.writeFile(path.join(source, 'workstation.db-journal'), 'journal');
    await fsp.writeFile(path.join(target, '.DS_Store'), 'target-existing-ds');

    // 1. 源与目标都存在普通文件 .DS_Store 时，迁移成功且保留目标原有 .DS_Store。
    await migrateVaultContents({ sourceDir: source, targetDir: target });
    assert.equal(await fsp.readFile(path.join(target, 'notes', 'a.md'), 'utf8'), '# A\n');
    assert.equal(await fsp.readFile(path.join(target, '.DS_Store'), 'utf8'), 'target-existing-ds');
    assert.equal(fs.existsSync(path.join(target, 'workstation.db-journal')), false);

    // 2. 目标里名为 .DS_Store 的目录绝不算空，且不会被删除。
    const dirClutterTarget = path.join(root, 'dst-dir-clutter');
    await fsp.mkdir(path.join(dirClutterTarget, '.DS_Store'), { recursive: true });
    await fsp.writeFile(path.join(dirClutterTarget, '.DS_Store', 'keep.txt'), 'precious');
    await assert.rejects(() => migrateVaultContents({ sourceDir: source, targetDir: dirClutterTarget }), /目标目录不为空/);
    assert.equal(await fsp.readFile(path.join(dirClutterTarget, '.DS_Store', 'keep.txt'), 'utf8'), 'precious');

    // 3. 发布前并发落入新文件时，迁移中止、清理暂存，且保留原有 .DS_Store 与并发新文件。
    const raceTarget = path.join(root, 'dst-race');
    await fsp.mkdir(raceTarget, { recursive: true });
    await fsp.writeFile(path.join(raceTarget, '.DS_Store'), 'keep-ds');
    await assert.rejects(() => migrateVaultContents({
      sourceDir: source,
      targetDir: raceTarget,
      beforePublish: async ({ targetDir }) => {
        await fsp.writeFile(path.join(targetDir, 'concurrent.txt'), 'cloud-synced');
      }
    }), /出现了其他文件/);
    assert.equal(await fsp.readFile(path.join(raceTarget, '.DS_Store'), 'utf8'), 'keep-ds');
    assert.equal(await fsp.readFile(path.join(raceTarget, 'concurrent.txt'), 'utf8'), 'cloud-synced');
    const remaining = await fsp.readdir(raceTarget);
    assert.deepEqual(remaining.sort(), ['.DS_Store', 'concurrent.txt'], '暂存目录应已彻底清理且不删原有项');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('P0-2 测试远端连接在隔离上下文运行，绝不读取或执行资料库本地 core.sshCommand', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-git-isolated-'));
  try {
    const evilVault = path.join(root, 'evil-vault');
    await fsp.mkdir(evilVault, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', evilVault]);
    execFileSync('git', ['-C', evilVault, 'config', '--local', 'core.sshCommand', 'calc.exe']);

    const calls = [];
    const result = await testGitRemote(evilVault, 'git@github.com:example/repo.git', {
      runner: async (cmd, args, opts) => {
        calls.push({ cmd, args, cwd: opts.cwd, env: opts.env });
        if (args.includes('config')) {
          const err = new Error('missing');
          err.code = 1;
          throw err;
        }
        return { stdout: 'ref: refs/heads/main\tHEAD\nabc\trefs/heads/main\n', stderr: '' };
      }
    });
    assert.equal(result.ok, true);
    assert.equal(result.headCount, 1);
    for (const call of calls) {
      assert.equal(call.args.includes('-C'), false, '绝不带 -C 指向资料库');
      assert.notEqual(path.resolve(call.cwd), path.resolve(evilVault), 'cwd 必须是隔离临时目录');
      assert.equal(call.env.GIT_DISCOVERY_ACROSS_FILESYSTEM, '0');
      assert.ok(call.env.GIT_CEILING_DIRECTORIES);
    }
    const lsRemoteCall = calls.find(call => call.args.includes('ls-remote'));
    assert.ok(lsRemoteCall.args.includes('protocol.allow=never'));
    assert.ok(lsRemoteCall.args.includes('protocol.https.allow=always'));
    assert.ok(lsRemoteCall.args.includes('protocol.ssh.allow=always'));
    assert.equal(lsRemoteCall.env.GIT_SSH_COMMAND, 'ssh -o BatchMode=yes');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('P0-3 / P1-11 / P1-12 多远端推送目标真实解析、脱敏旧凭据、更新远端清除旧 pushurl 与旧跟踪', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-git-push-truth-'));
  try {
    const vault = path.join(root, 'vault');
    await fsp.mkdir(path.join(vault, 'notes'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', vault]);
    execFileSync('git', ['-C', vault, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', vault, 'config', 'user.email', 'test@example.invalid']);
    await fsp.writeFile(path.join(vault, 'notes', 'a.md'), '# A\n');
    execFileSync('git', ['-C', vault, 'add', '.']);
    execFileSync('git', ['-C', vault, 'commit', '-q', '-m', 'init']);

    // 配置带内嵌凭据的远端与独立 pushurl + 第二个远端 team。
    execFileSync('git', ['-C', vault, 'remote', 'add', 'origin', 'https://alice:super-secret@github.com/example/old.git']);
    execFileSync('git', ['-C', vault, 'remote', 'set-url', '--push', 'origin', 'https://github.com/example/secret-push.git']);
    execFileSync('git', ['-C', vault, 'remote', 'add', 'team', 'https://github.com/example/team.git']);
    execFileSync('git', ['-C', vault, 'config', 'branch.main.remote', 'origin']);
    execFileSync('git', ['-C', vault, 'config', 'branch.main.merge', 'refs/heads/main']);
    const head = execFileSync('git', ['-C', vault, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', vault, 'update-ref', 'refs/remotes/origin/main', head]);

    const inspected = await inspectGitRepository(vault);
    assert.equal(inspected.remoteName, 'origin');
    assert.equal(inspected.remoteUrl, '', '含凭据的旧地址不得原样返回给输入框');
    assert.equal(inspected.remoteUrlRedacted, true);
    assert.equal(JSON.stringify(inspected).includes('super-secret'), false, '返回对象中不得泄露凭据');
    assert.equal(inspected.hasCustomPushUrl, true);
    assert.deepEqual(inspected.pushUrls, ['https://github.com/example/secret-push.git']);
    assert.deepEqual(inspected.otherRemotes, ['team']);

    // 更新 origin 到新地址后：清除旧 pushurl，解除旧上游与旧 refs/remotes/origin/* 跟踪引用。
    const updated = await configureGitRemote(vault, 'https://github.com/example/new.git', { remoteName: 'origin' });
    assert.equal(updated.remoteUrl, 'https://github.com/example/new.git');
    assert.equal(updated.remoteUrlRedacted, false);
    assert.equal(updated.hasCustomPushUrl, false);
    assert.deepEqual(updated.pushUrls, ['https://github.com/example/new.git']);
    assert.equal(updated.upstream, '', '更换远端地址后应解除旧上游跟踪以强制校验共同历史');
    const leftoverRefs = execFileSync('git', ['-C', vault, 'for-each-ref', 'refs/remotes/origin'], { encoding: 'utf8' }).trim();
    assert.equal(leftoverRefs, '');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
