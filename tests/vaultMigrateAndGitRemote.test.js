const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const {
  inspectVaultChange,
  migrateVaultContents,
  discardMigratedCopy,
  discardInterruptedMigration,
  publishEntryExclusively,
  rollbackPublishedEntry,
  isDirectoryEmpty
} = require('../electron/vault-migrate');
const { createMigrationJournal, MIGRATION_STAGING_PATTERN } = require('../electron/vault-migrate-journal');
const { isGitUnavailableError, resolveGitCommand } = require('../src/gitBinary');
const {
  validateSyncRemote,
  inspectGitRepository,
  initGitRepository,
  testGitRemote,
  configureGitRemote,
  removeGitRemote
} = require('../src/gitRemote');

const runReal = promisify(execFile);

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

test('P0-2 测试远端连接在隔离上下文运行，绝不读取或执行资料库本地 core.sshCommand 与外部 GIT_DIR 注入', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-git-isolated-'));
  const prevGitSshCommand = process.env.GIT_SSH_COMMAND;
  const prevGitSsh = process.env.GIT_SSH;
  const prevGitDir = process.env.GIT_DIR;
  const prevGitWorkTree = process.env.GIT_WORK_TREE;
  const prevGitConfigParams = process.env.GIT_CONFIG_PARAMETERS;
  const prevGitConfigCount = process.env.GIT_CONFIG_COUNT;
  const prevGitConfigKey0 = process.env.GIT_CONFIG_KEY_0;
  const prevGitConfigValue0 = process.env.GIT_CONFIG_VALUE_0;
  const prevGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevGitConfigSystem = process.env.GIT_CONFIG_SYSTEM;
  const prevMixedGitDir = process.env.Git_Dir;
  const prevSshSock = process.env.SSH_AUTH_SOCK;
  try {
    const evilVault = path.join(root, 'evil-vault');
    await fsp.mkdir(evilVault, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', evilVault]);
    execFileSync('git', ['-C', evilVault, 'config', '--local', 'core.sshCommand', 'calc.exe']);

    delete process.env.GIT_SSH_COMMAND;
    delete process.env.GIT_SSH;
    process.env.GIT_DIR = path.join(evilVault, '.git');
    process.env.Git_Dir = path.join(evilVault, '.git');
    process.env.GIT_WORK_TREE = evilVault;
    process.env.GIT_CONFIG_PARAMETERS = "'core.sshCommand=evil'";
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.sshCommand';
    process.env.GIT_CONFIG_VALUE_0 = 'evil';
    process.env.GIT_CONFIG_GLOBAL = path.join(root, 'evil-global.gitconfig');
    process.env.GIT_CONFIG_SYSTEM = path.join(root, 'evil-system.gitconfig');
    process.env.SSH_AUTH_SOCK = '/tmp/test-ssh-agent.sock';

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
      assert.equal(call.env.GIT_DIR, undefined, '必须剥离外部 GIT_DIR');
      assert.equal(call.env.Git_Dir, undefined, '必须按大小写不敏感剥离混合大小写 Git_Dir');
      assert.equal(call.env.GIT_WORK_TREE, undefined, '必须剥离外部 GIT_WORK_TREE');
      assert.equal(call.env.GIT_CONFIG_PARAMETERS, undefined, '必须剥离外部 GIT_CONFIG_PARAMETERS');
      assert.equal(call.env.GIT_CONFIG_COUNT, undefined);
      assert.equal(call.env.GIT_CONFIG_KEY_0, undefined);
      assert.equal(call.env.GIT_CONFIG_VALUE_0, undefined);
      assert.equal(call.env.GIT_CONFIG_GLOBAL, undefined, '必须剥离外部 GIT_CONFIG_GLOBAL');
      assert.equal(call.env.GIT_CONFIG_SYSTEM, undefined, '必须剥离外部 GIT_CONFIG_SYSTEM');
      assert.equal(call.env.SSH_AUTH_SOCK, '/tmp/test-ssh-agent.sock', '必须保留用户 SSH agent 环境变量');
    }
    const lsRemoteCall = calls.find(call => call.args.includes('ls-remote'));
    assert.ok(lsRemoteCall.args.includes('protocol.allow=never'));
    assert.ok(lsRemoteCall.args.includes('protocol.https.allow=always'));
    assert.ok(lsRemoteCall.args.includes('protocol.ssh.allow=always'));
    assert.equal(lsRemoteCall.env.GIT_SSH_COMMAND, 'ssh -o BatchMode=yes');

    // 当用户显式设置 GIT_SSH_COMMAND 时应原样保留，不强行覆盖。
    process.env.GIT_SSH_COMMAND = 'ssh -i ~/.ssh/custom';
    const customCalls = [];
    await testGitRemote(evilVault, 'git@github.com:example/repo.git', {
      runner: async (_cmd, args, opts) => {
        customCalls.push({ args, env: opts.env });
        return { stdout: '', stderr: '' };
      }
    });
    assert.equal(customCalls[0].env.GIT_SSH_COMMAND, 'ssh -i ~/.ssh/custom');
  } finally {
    const restore = (key, val) => {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    };
    restore('GIT_SSH_COMMAND', prevGitSshCommand);
    restore('GIT_SSH', prevGitSsh);
    restore('GIT_DIR', prevGitDir);
    restore('GIT_WORK_TREE', prevGitWorkTree);
    restore('GIT_CONFIG_PARAMETERS', prevGitConfigParams);
    restore('GIT_CONFIG_COUNT', prevGitConfigCount);
    restore('GIT_CONFIG_KEY_0', prevGitConfigKey0);
    restore('GIT_CONFIG_VALUE_0', prevGitConfigValue0);
    restore('GIT_CONFIG_GLOBAL', prevGitConfigGlobal);
    restore('GIT_CONFIG_SYSTEM', prevGitConfigSystem);
    restore('Git_Dir', prevMixedGitDir);
    restore('SSH_AUTH_SOCK', prevSshSock);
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

test('同一远端配置多个 url 时真实报告首条拉取地址与全部推送地址，更新时统一替换不报错', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-git-multi-url-'));
  try {
    const vault = path.join(root, 'vault');
    await fsp.mkdir(path.join(vault, 'notes'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', vault]);
    execFileSync('git', ['-C', vault, 'remote', 'add', 'origin', 'https://github.com/example/primary.git']);
    execFileSync('git', ['-C', vault, 'config', '--add', 'remote.origin.url', 'https://github.com/example/mirror.git']);

    const inspected = await inspectGitRepository(vault);
    assert.equal(inspected.remoteUrl, 'https://github.com/example/primary.git', '拉取地址应是第一条 url');
    assert.equal(inspected.hasMultipleFetchUrls, true);
    assert.equal(inspected.hasCustomPushUrl, true);
    assert.deepEqual(inspected.pushUrls, [
      'https://github.com/example/primary.git',
      'https://github.com/example/mirror.git'
    ]);

    const updated = await configureGitRemote(vault, 'https://github.com/example/unified.git', { remoteName: 'origin' });
    assert.equal(updated.remoteUrl, 'https://github.com/example/unified.git');
    assert.equal(updated.hasMultipleFetchUrls, false);
    assert.equal(updated.hasCustomPushUrl, false);
    assert.deepEqual(updated.pushUrls, ['https://github.com/example/unified.git']);

    // pushInsteadOf 重写规则：探测时应如实上报 Git 解析后的实际推送地址；
    // 尝试将 origin 改为受 pushInsteadOf 影响的新地址时，必须在写前拒绝且保持原 origin 地址不变。
    const rewriteVault = path.join(root, 'vault-rewrite');
    await fsp.mkdir(path.join(rewriteVault, 'notes'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', rewriteVault]);
    execFileSync('git', ['-C', rewriteVault, 'remote', 'add', 'origin', 'https://original.example/repo.git']);
    execFileSync('git', ['-C', rewriteVault, 'config', '--local', 'url.https://write.example/.pushInsteadOf', 'https://read.example/']);
    await assert.rejects(
      () => configureGitRemote(rewriteVault, 'https://read.example/repo.git', { remoteName: 'origin' }),
      /重写规则|未完全统一/
    );
    const afterRejectedRewrite = await inspectGitRepository(rewriteVault);
    assert.equal(afterRejectedRewrite.remoteUrl, 'https://original.example/repo.git', '写前拦截不得改坏原有远端地址');
    assert.deepEqual(afterRejectedRewrite.pushUrls, ['https://original.example/repo.git']);

    // 已存在受 pushInsteadOf 影响的远端时，inspectGitRepository 应准确报告重写后的推送目标。
    execFileSync('git', ['-C', rewriteVault, 'remote', 'set-url', 'origin', 'https://read.example/repo.git']);
    const rewritten = await inspectGitRepository(rewriteVault);
    assert.equal(rewritten.remoteUrl, 'https://read.example/repo.git');
    assert.deepEqual(rewritten.pushUrls, ['https://write.example/repo.git']);
    assert.equal(rewritten.hasCustomPushUrl, true);

    // 清除旧 pushurl 时遇到非 exit 5 写错，必须回滚原 url 与 pushurl；若回滚本身也失败，绝不谎报已恢复。
    const { execFile } = require('node:child_process');
    const realRun = require('node:util').promisify(execFile);
    const pushFailVault = path.join(root, 'vault-pushurl-fail');
    await fsp.mkdir(path.join(pushFailVault, 'notes'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', pushFailVault]);
    execFileSync('git', ['-C', pushFailVault, 'remote', 'add', 'origin', 'https://old-fetch.example/repo.git']);
    execFileSync('git', ['-C', pushFailVault, 'remote', 'set-url', '--push', 'origin', 'https://old-push.example/repo.git']);
    let pushUnsetFailedOnce = false;
    await assert.rejects(
      () => configureGitRemote(pushFailVault, 'https://new.example/repo.git', {
        remoteName: 'origin',
        runner: async (cmd, args, opts) => {
          if (args.includes('--unset-all') && args.includes('remote.origin.pushurl') && !pushUnsetFailedOnce) {
            pushUnsetFailedOnce = true;
            throw Object.assign(new Error('lock failed'), { code: 4, stderr: 'fatal: could not lock config file' });
          }
          return realRun(cmd, args, opts);
        }
      }),
      /已恢复原配置/
    );
    const afterPushFail = await inspectGitRepository(pushFailVault);
    assert.equal(afterPushFail.remoteUrl, 'https://old-fetch.example/repo.git');
    assert.deepEqual(afterPushFail.pushUrls, ['https://old-push.example/repo.git']);

    await assert.rejects(
      () => configureGitRemote(pushFailVault, 'https://new.example/repo.git', {
        remoteName: 'origin',
        runner: async (cmd, args, opts) => {
          if (args.includes('--unset-all') && args.includes('remote.origin.pushurl')) {
            throw Object.assign(new Error('locked'), { code: 4, stderr: 'fatal: locked' });
          }
          return realRun(cmd, args, opts);
        }
      }),
      /自动恢复原配置失败/
    );

    // 远端原本仅配置了 pushurl（无 remote.origin.url）：若清理 pushurl 失败，回滚必须移除新写入的 remote.origin.url 并保留原 pushurl。
    const pushOnlyVault = path.join(root, 'vault-push-only');
    await fsp.mkdir(path.join(pushOnlyVault, 'notes'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', pushOnlyVault]);
    execFileSync('git', ['-C', pushOnlyVault, 'config', '--local', 'remote.origin.pushurl', 'https://push-only.example/repo.git']);
    let pushOnlyUnsetFailedOnce = false;
    await assert.rejects(
      () => configureGitRemote(pushOnlyVault, 'https://new-unified.example/repo.git', {
        remoteName: 'origin',
        runner: async (cmd, args, opts) => {
          if (args.includes('--unset-all') && args.includes('remote.origin.pushurl') && !pushOnlyUnsetFailedOnce) {
            pushOnlyUnsetFailedOnce = true;
            throw Object.assign(new Error('lock failed'), { code: 4, stderr: 'fatal: could not lock config file' });
          }
          return realRun(cmd, args, opts);
        }
      }),
      /已恢复原配置/
    );
    assert.throws(
      () => execFileSync('git', ['-C', pushOnlyVault, 'config', '--local', '--get-all', 'remote.origin.url'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
      '原无 remote.origin.url 时，回滚必须清除新写入的 url'
    );
    const restoredPushOnly = execFileSync('git', ['-C', pushOnlyVault, 'config', '--local', '--get-all', 'remote.origin.pushurl'], { encoding: 'utf8' }).trim();
    assert.equal(restoredPushOnly, 'https://push-only.example/repo.git');

    // 读取现有配置快照时若遇到非 exit 1 错误（如超时/锁冲突），必须在首次写入前中止，不得静默丢弃旧 pushurl。
    await assert.rejects(
      () => configureGitRemote(pushFailVault, 'https://new-after-read-fail.example/repo.git', {
        remoteName: 'origin',
        runner: async (cmd, args, opts) => {
          if (args.includes('--local') && args.includes('--get-all') && args.includes('remote.origin.pushurl')) {
            throw Object.assign(new Error('timeout'), { code: 124, stderr: 'timed out reading config' });
          }
          return realRun(cmd, args, opts);
        }
      }),
      /无法读取现有远端配置/
    );
    const afterReadFail = await inspectGitRepository(pushFailVault);
    assert.equal(afterReadFail.remoteUrl, 'https://old-fetch.example/repo.git');
    assert.deepEqual(afterReadFail.pushUrls, ['https://old-push.example/repo.git']);

    // checkExternalConfigEntries 定位主配置文件失败（如 rev-parse 返回 128）时必须中止，不得跳过 include 比对直接调用 remote set-url。
    let setUrlAttempted = false;
    await assert.rejects(
      () => configureGitRemote(pushFailVault, 'https://should-not-write.example/repo.git', {
        remoteName: 'origin',
        runner: async (cmd, args, opts) => {
          if (args.includes('set-url')) setUrlAttempted = true;
          if (args.includes('rev-parse') && args.includes('--git-path')) {
            throw Object.assign(new Error('rev-parse failed'), { code: 128, stderr: 'fatal: unable to resolve git-path' });
          }
          return realRun(cmd, args, opts);
        }
      }),
      /无法定位本地 Git 主配置文件/
    );
    assert.equal(setUrlAttempted, false, '无法定位主配置文件时绝不能执行 remote set-url');

    // 主配置文件定位成功，但 --show-origin 来源路径的 realpath 解析失败时，必须写前中止且绝不调用 remote set-url。
    let setUrlAttemptedOnOriginFail = false;
    await assert.rejects(
      () => configureGitRemote(pushFailVault, 'https://should-not-write-origin.example/repo.git', {
        remoteName: 'origin',
        runner: async (cmd, args, opts) => {
          if (args.includes('set-url')) setUrlAttemptedOnOriginFail = true;
          if (args.includes('--show-origin') && args.includes('remote.origin.url')) {
            return { stdout: `local\0file:${path.join(pushFailVault, 'nonexistent-missing-config')}\0https://old-fetch.example/repo.git\0`, stderr: '' };
          }
          return realRun(cmd, args, opts);
        }
      }),
      /无法解析远端/
    );
    assert.equal(setUrlAttemptedOnOriginFail, false, '来源路径 realpath 失败时绝不能执行 remote set-url');

    // 原 pushurl 含尾随空格时，写后核对失败触发回滚必须按 --null 无损恢复原值，不得丢失尾随空格。
    const spacePushVault = path.join(root, 'vault-space-pushurl');
    await fsp.mkdir(path.join(spacePushVault, 'notes'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', spacePushVault]);
    execFileSync('git', ['-C', spacePushVault, 'remote', 'add', 'origin', 'https://space-fetch.example/repo.git']);
    execFileSync('git', ['-C', spacePushVault, 'config', '--local', '--add', '--', 'remote.origin.pushurl', '/Volumes/backups/mirror ']);
    await assert.rejects(
      () => configureGitRemote(spacePushVault, 'https://space-new.example/repo.git', {
        remoteName: 'origin',
        runner: async (cmd, args, opts) => {
          if (args.includes('get-url') && args.includes('--push')) {
            throw Object.assign(new Error('probe failed'), { code: 2, stderr: 'forced get-url fail' });
          }
          return realRun(cmd, args, opts);
        }
      }),
      /已恢复原配置/
    );
    const restoredRawPushUrl = execFileSync('git', ['-C', spacePushVault, 'config', '--local', '--null', '--get-all', 'remote.origin.pushurl']);
    assert.equal(Buffer.compare(restoredRawPushUrl, Buffer.from('/Volumes/backups/mirror \0', 'utf8')), 0, '回滚必须按原始字节保留原 pushurl 末尾空格');

    // 原配置含非 UTF-8 原始字节（如 0xE9）：无法经字符串参数无损回滚，必须在首次写入前中止且原字节完好无损。
    const nonUtf8Vault = path.join(root, 'vault-non-utf8-pushurl');
    await fsp.mkdir(path.join(nonUtf8Vault, 'notes'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', nonUtf8Vault]);
    execFileSync('git', ['-C', nonUtf8Vault, 'remote', 'add', 'origin', 'https://utf8-fetch.example/repo.git']);
    const rawPushBytes = Buffer.concat([Buffer.from('/tmp/old-'), Buffer.from([0xe9]), Buffer.from('-mirror')]);
    const cfgPath = path.join(nonUtf8Vault, '.git', 'config');
    const existingCfg = await fsp.readFile(cfgPath);
    await fsp.writeFile(cfgPath, Buffer.concat([existingCfg, Buffer.from('\tpushurl = '), rawPushBytes, Buffer.from('\n')]));
    let nonUtf8WriteCalls = 0;
    await assert.rejects(
      () => configureGitRemote(nonUtf8Vault, 'https://utf8-next.example/repo.git', {
        remoteName: 'origin',
        runner: async (cmd, args, opts) => {
          if (args.includes('set-url') || args.includes('--replace-all') || args.includes('--unset-all')) nonUtf8WriteCalls += 1;
          return realRun(cmd, args, opts);
        }
      }),
      /非 UTF-8 原始字节/
    );
    assert.equal(nonUtf8WriteCalls, 0, '检测到非 UTF-8 配置字节时必须在首次写入前中止');
    const intactRawBytes = execFileSync('git', ['-C', nonUtf8Vault, 'config', '--local', '--null', '--get-all', 'remote.origin.pushurl']);
    assert.equal(Buffer.compare(intactRawBytes, Buffer.concat([rawPushBytes, Buffer.from([0x00])])), 0, '原非 UTF-8 字节必须完好无损，不得变为 EF BF BD');

    // POSIX 上尾随空格的外部配置文件（.git/config ）与主配置 .git/config 是不同文件，不得因 trim() 放行写入；
    // 同时覆盖仓库目录名末尾带反斜杠（vault\）与目录名内含换行（line1\nline2）时均能正常更新已有远端。
    if (process.platform !== 'win32') {
      const backslashVault = path.join(root, 'vault\\');
      await fsp.mkdir(path.join(backslashVault, 'notes'), { recursive: true });
      execFileSync('git', ['init', '-q', '-b', 'main', backslashVault]);
      execFileSync('git', ['-C', backslashVault, 'remote', 'add', 'origin', 'https://bs-before.example/repo.git']);
      const bsUpdated = await configureGitRemote(backslashVault, 'https://bs-after.example/repo.git', { remoteName: 'origin' });
      assert.equal(bsUpdated.remoteUrl, 'https://bs-after.example/repo.git');

      const lfVault = path.join(root, 'vault-line1\nline2');
      await fsp.mkdir(path.join(lfVault, 'notes'), { recursive: true });
      execFileSync('git', ['init', '-q', '-b', 'main', lfVault]);
      execFileSync('git', ['-C', lfVault, 'remote', 'add', 'origin', 'https://lf-before.example/repo.git']);
      const lfUpdated = await configureGitRemote(lfVault, 'https://lf-after.example/repo.git', { remoteName: 'origin' });
      assert.equal(lfUpdated.remoteUrl, 'https://lf-after.example/repo.git');
      const trailSpaceVault = path.join(root, 'vault-include-trailing-space');
      await fsp.mkdir(path.join(trailSpaceVault, 'notes'), { recursive: true });
      execFileSync('git', ['init', '-q', '-b', 'main', trailSpaceVault]);
      execFileSync('git', ['-C', trailSpaceVault, 'remote', 'add', 'origin', 'https://github.com/example/local.git']);
      const trailingSpaceConfig = path.join(trailSpaceVault, '.git', 'config ');
      await fsp.writeFile(trailingSpaceConfig, '[remote "origin"]\n\turl = https://github.com/example/trailing-space.git\n');
      execFileSync('git', ['-C', trailSpaceVault, 'config', '--local', 'include.path', trailingSpaceConfig]);
      await assert.rejects(
        () => configureGitRemote(trailSpaceVault, 'https://github.com/example/unified.git', { remoteName: 'origin' }),
        /include\.path/
      );

      // POSIX 上 .git/hop 指向外部子目录时，include.path = hop/../config 指向外部配置：不得因 path.resolve 提前折叠 hop/.. 误判为 .git/config，且写入次数必须为 0。
      const hopVault = path.join(root, 'vault-hop-include');
      const extDir = path.join(root, 'ext-hop-holder');
      await fsp.mkdir(path.join(hopVault, 'notes'), { recursive: true });
      await fsp.mkdir(path.join(extDir, 'sub'), { recursive: true });
      await fsp.writeFile(path.join(extDir, 'config'), '[remote "origin"]\n\turl = https://github.com/example/ext-hop.git\n');
      execFileSync('git', ['init', '-q', '-b', 'main', hopVault]);
      execFileSync('git', ['-C', hopVault, 'remote', 'add', 'origin', 'https://github.com/example/local-hop.git']);
      await fsp.symlink(path.join(extDir, 'sub'), path.join(hopVault, '.git', 'hop'));
      execFileSync('git', ['-C', hopVault, 'config', '--local', 'include.path', 'hop/../config']);
      let hopWriteCalls = 0;
      await assert.rejects(
        () => configureGitRemote(hopVault, 'https://github.com/example/hop-unified.git', {
          remoteName: 'origin',
          runner: async (cmd, args, opts) => {
            if (args.includes('set-url') || args.includes('--replace-all') || args.includes('--unset-all')) hopWriteCalls += 1;
            return realRun(cmd, args, opts);
          }
        }),
        /include\.path/
      );
      assert.equal(hopWriteCalls, 0, 'hop/../config 外部 include 必须在写前拦截，写入次数必须为 0');

      // 仓库目录名末尾带 CR（\r）时，POSIX 仅剥离行尾 LF，inspectGitRepository 必须准确识别 isRepo: true。
      const crRepoDir = path.join(root, 'cr-vault\r');
      await fsp.mkdir(path.join(crRepoDir, 'notes'), { recursive: true });
      execFileSync('git', ['init', '-q', '-b', 'main', crRepoDir]);
      const crInfo = await inspectGitRepository(crRepoDir);
      assert.equal(crInfo.isRepo, true, '末尾带 CR 的仓库根目录也应被识别为 Git 仓库');
    }

    // 中文主仓库路径 + linked worktree：--null --show-origin --show-scope 原始输出未转义路径，合法更新远端应正常工作。
    const zhMain = path.join(root, '中文主库');
    const zhWt = path.join(root, '中文工作树');
    await fsp.mkdir(path.join(zhMain, 'notes'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', zhMain]);
    execFileSync('git', ['-C', zhMain, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', zhMain, 'config', 'user.email', 'test@example.invalid']);
    await fsp.writeFile(path.join(zhMain, 'notes', 'a.md'), '# 中文\n');
    execFileSync('git', ['-C', zhMain, 'add', '.']);
    execFileSync('git', ['-C', zhMain, 'commit', '-q', '-m', 'init']);
    execFileSync('git', ['-C', zhMain, 'remote', 'add', 'origin', 'https://github.com/example/zh-before.git']);
    execFileSync('git', ['-C', zhMain, 'worktree', 'add', '-q', '-b', 'side', zhWt]);
    const zhUpdated = await configureGitRemote(zhWt, 'https://github.com/example/zh-after.git', { remoteName: 'origin' });
    assert.equal(zhUpdated.remoteUrl, 'https://github.com/example/zh-after.git');

    // 多 URL 远端保留首个拉取地址、仅移除额外推送镜像时，必须保留仍有效的分支跟踪配置（branch.local.remote/merge）。
    const keepTrackVault = path.join(root, 'vault-keep-tracking');
    await fsp.mkdir(path.join(keepTrackVault, 'notes'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'local', keepTrackVault]);
    execFileSync('git', ['-C', keepTrackVault, 'remote', 'add', 'origin', 'https://primary.example/repo.git']);
    execFileSync('git', ['-C', keepTrackVault, 'config', '--local', '--add', 'remote.origin.url', 'https://mirror.example/repo.git']);
    execFileSync('git', ['-C', keepTrackVault, 'config', '--local', 'branch.local.remote', 'origin']);
    execFileSync('git', ['-C', keepTrackVault, 'config', '--local', 'branch.local.merge', 'refs/heads/shared']);
    await configureGitRemote(keepTrackVault, 'https://primary.example/repo.git', { remoteName: 'origin' });
    assert.equal(execFileSync('git', ['-C', keepTrackVault, 'config', '--local', '--get', 'branch.local.remote'], { encoding: 'utf8' }).trim(), 'origin');
    assert.equal(execFileSync('git', ['-C', keepTrackVault, 'config', '--local', '--get', 'branch.local.merge'], { encoding: 'utf8' }).trim(), 'refs/heads/shared');

    // include.path 中包含的远端 URL：--local 无法修改，应明确拒绝而不是假装统一成功。
    const includeVault = path.join(root, 'vault-include');
    await fsp.mkdir(path.join(includeVault, 'notes'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', includeVault]);
    execFileSync('git', ['-C', includeVault, 'remote', 'add', 'origin', 'https://github.com/example/local.git']);
    const extraConfig = path.join(root, 'extra.gitconfig');
    await fsp.writeFile(extraConfig, '[remote "origin"]\n\turl = https://github.com/example/mirror-included.git\n');
    execFileSync('git', ['-C', includeVault, 'config', '--local', 'include.path', extraConfig]);
    await assert.rejects(
      () => configureGitRemote(includeVault, 'https://github.com/example/new-unified.git', { remoteName: 'origin' }),
      /include\.path/
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('macOS 工具链未就绪（xcrun stub / missing DEVELOPER_DIR）准确识别为未安装 Git，并支持 Homebrew Git 兜底', async () => {
  const stubError = Object.assign(new Error('Command failed: git --version'), {
    code: 1,
    stderr: 'xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun'
  });
  const missingDevDirError = Object.assign(new Error('Command failed: git --version'), {
    code: 1,
    stderr: 'xcrun: error: missing DEVELOPER_DIR path: /nonexistent-tools'
  });
  assert.equal(isGitUnavailableError(stubError), true);
  assert.equal(isGitUnavailableError(missingDevDirError), true);

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-git-stub-'));
  try {
    const vault = path.join(root, 'vault');
    const target = path.join(root, 'target');
    await fsp.mkdir(path.join(vault, 'notes'), { recursive: true });
    await fsp.mkdir(path.join(vault, '.git', 'objects'), { recursive: true });
    await fsp.mkdir(target, { recursive: true });
    await fsp.writeFile(path.join(vault, 'notes', 'a.md'), '# A\n');

    const stubRunner = async () => { throw stubError; };
    const info = await inspectGitRepository(vault, { runner: stubRunner });
    assert.equal(info.gitInstalled, false);
    assert.equal(info.repoError, '');

    await assert.rejects(() => testGitRemote(vault, 'https://github.com/example/repo.git', { runner: stubRunner }), /未检测到 Git/);

    // 迁移遇到 macOS xcrun stub 时按未安装 Git 处理，不阻断纯文件迁移。
    await migrateVaultContents({ sourceDir: vault, targetDir: target, runner: stubRunner });
    assert.equal(await fsp.readFile(path.join(target, 'notes', 'a.md'), 'utf8'), '# A\n');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }

  // 模拟 macOS Finder 启动（仅含 /usr/bin:/bin），即使 DEVELOPER_DIR 失效，存在 Homebrew Git 也优先兜底。
  const resolved = resolveGitCommand({
    platform: 'darwin',
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', DEVELOPER_DIR: '/nonexistent-dev-dir' },
    accessSync: p => {
      if (p === '/opt/homebrew/bin/git') return;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
  });
  assert.equal(resolved, '/opt/homebrew/bin/git');
});

test('资料库迁移：支持只读顶层目录与只读文件、保留 macOS 资源叉与扩展属性，兼容 AppleDouble 系统杂项', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-vault-mac-meta-'));
  const source = path.join(root, 'src');
  const target = path.join(root, 'dst');
  const notesDir = path.join(source, 'notes');
  const targetNotes = path.join(target, 'notes');
  try {
    await fsp.mkdir(path.join(source, 'notes'), { recursive: true });
    await fsp.mkdir(path.join(source, 'attachments'), { recursive: true });
    await fsp.mkdir(target, { recursive: true });

    const noteFile = path.join(notesDir, 'readonly.md');
    await fsp.writeFile(noteFile, '# 只读笔记\n');
    const attachment = path.join(source, 'attachments', 'asset.bin');
    await fsp.writeFile(attachment, 'data-fork-body');

    // 目标里仅有合法 AppleDouble 伴随文件 ._.DS_Store 时仍视为空目录。
    const appleDoubleHeader = Buffer.concat([Buffer.from([0x00, 0x05, 0x16, 0x07]), Buffer.alloc(22)]);
    await fsp.writeFile(path.join(target, '._.DS_Store'), appleDoubleHeader);
    assert.equal(await isDirectoryEmpty(target), true);

    // 伪造的普通文本文件名为 ._.DS_Store（非 AppleDouble 魔数）绝不视为空。
    const fakeDir = path.join(root, 'fake-ad');
    await fsp.mkdir(fakeDir, { recursive: true });
    await fsp.writeFile(path.join(fakeDir, '._.DS_Store'), 'not-appledouble');
    assert.equal(await isDirectoryEmpty(fakeDir), false);

    if (process.platform === 'darwin') {
      await fsp.writeFile(`${attachment}/..namedfork/rsrc`, 'rsrc-payload!');
      execFileSync('/usr/bin/xattr', ['-w', 'user.ws_test', 'keep-xattr', attachment]);
      execFileSync('/usr/bin/xattr', ['-w', 'user.ws_dir_tag', 'keep-dir-xattr', path.join(source, 'attachments')]);
      // 合法的单空格与 CR 目录扩展属性名也必须原样保留，不得被 trim() 或 strip CR 丢弃。
      execFileSync('/usr/bin/xattr', ['-w', ' ', 'space-attr-value', path.join(source, 'attachments')]);
      execFileSync('/usr/bin/xattr', ['-w', '\r', 'cr-attr-value', path.join(source, 'attachments')]);
    }
    if (process.platform !== 'win32') {
      await fsp.chmod(noteFile, 0o444);
      await fsp.chmod(notesDir, 0o555);
    }

    await migrateVaultContents({ sourceDir: source, targetDir: target });

    assert.equal(await fsp.readFile(path.join(targetNotes, 'readonly.md'), 'utf8'), '# 只读笔记\n');
    assert.equal(await fsp.readFile(path.join(target, 'attachments', 'asset.bin'), 'utf8'), 'data-fork-body');
    if (process.platform !== 'win32') {
      assert.equal((await fsp.lstat(targetNotes)).mode & 0o777, 0o555, '只读顶层目录应成功迁移并恢复原权限');
      assert.equal((await fsp.lstat(path.join(targetNotes, 'readonly.md'))).mode & 0o777, 0o444);
    }
    if (process.platform === 'darwin') {
      assert.equal(await fsp.readFile(`${path.join(target, 'attachments', 'asset.bin')}/..namedfork/rsrc`, 'utf8'), 'rsrc-payload!');
      const xattrVal = execFileSync('/usr/bin/xattr', ['-p', 'user.ws_test', path.join(target, 'attachments', 'asset.bin')], { encoding: 'utf8' }).trim();
      assert.equal(xattrVal, 'keep-xattr');
      const dirXattrVal = execFileSync('/usr/bin/xattr', ['-p', 'user.ws_dir_tag', path.join(target, 'attachments')], { encoding: 'utf8' }).trim();
      assert.equal(dirXattrVal, 'keep-dir-xattr');
      const spaceAttrVal = execFileSync('/usr/bin/xattr', ['-p', ' ', path.join(target, 'attachments')], { encoding: 'utf8' }).trim();
      assert.equal(spaceAttrVal, 'space-attr-value');
      const crAttrVal = execFileSync('/usr/bin/xattr', ['-p', '\r', path.join(target, 'attachments')], { encoding: 'utf8' }).trim();
      assert.equal(crAttrVal, 'cr-attr-value');
    }
  } finally {
    if (process.platform !== 'win32') {
      await fsp.chmod(notesDir, 0o755).catch(() => {});
      await fsp.chmod(path.join(notesDir, 'readonly.md'), 0o644).catch(() => {});
      await fsp.chmod(targetNotes, 0o755).catch(() => {});
      await fsp.chmod(path.join(targetNotes, 'readonly.md'), 0o644).catch(() => {});
    }
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('资料库迁移：拦截含附加 worktree 的主工作树、复制期间新增笔记、发布独占冲突及安全回滚保留外来文件', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-vault-migrate-integrity-'));
  try {
    // 1. 含附加 worktree 的主工作树禁止复制迁移。
    const mainRepo = path.join(root, 'main-repo');
    const secondaryWt = path.join(root, 'secondary-wt');
    const emptyWtTarget = path.join(root, 'wt-target');
    await fsp.mkdir(path.join(mainRepo, 'notes'), { recursive: true });
    await fsp.mkdir(emptyWtTarget, { recursive: true });
    await fsp.writeFile(path.join(mainRepo, 'notes', 'a.md'), '# A\n');
    execFileSync('git', ['init', '-q', '-b', 'main', mainRepo]);
    execFileSync('git', ['-C', mainRepo, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', mainRepo, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', mainRepo, 'add', '.']);
    execFileSync('git', ['-C', mainRepo, 'commit', '-q', '-m', 'init']);
    execFileSync('git', ['-C', mainRepo, 'worktree', 'add', '-q', '-b', 'side', secondaryWt]);

    const wtInfo = await inspectVaultChange({
      previousVaultDir: mainRepo,
      nextVaultDir: emptyWtTarget,
      pickedDirs: new Set([emptyWtTarget])
    });
    assert.equal(wtInfo.isLinkedWorktree, true);
    assert.equal(wtInfo.canMigrate, false);
    await assert.rejects(() => migrateVaultContents({ sourceDir: mainRepo, targetDir: emptyWtTarget }), /worktree/);

    // 2. 复制期间源库新增附件或发布途中改写笔记时必须中止迁移并回滚。
    const src = path.join(root, 'src-concurrent');
    const dstAdded = path.join(root, 'dst-added');
    await fsp.mkdir(path.join(src, 'notes'), { recursive: true });
    await fsp.mkdir(path.join(src, 'cards'), { recursive: true });
    await fsp.mkdir(path.join(src, 'attachments'), { recursive: true });
    await fsp.mkdir(dstAdded, { recursive: true });
    await fsp.writeFile(path.join(src, 'notes', 'a.md'), '# A\n');
    await fsp.writeFile(path.join(src, 'cards', 'deck.md'), '## Q\nA\n');
    await fsp.writeFile(path.join(src, 'attachments', 'pic.bin'), 'pic');
    await assert.rejects(() => migrateVaultContents({
      sourceDir: src,
      targetDir: dstAdded,
      beforePublish: async ({ sourceDir }) => {
        await fsp.writeFile(path.join(sourceDir, 'attachments', 'new.jpg'), 'new-img');
      }
    }), /原资料库文件已变动/);
    assert.deepEqual(await fsp.readdir(dstAdded), []);

    // 发布中途源库笔记被改写：发布结束后复核应捕获变动并回滚全部已发布项。
    const dstMidEdit = path.join(root, 'dst-mid-edit');
    await fsp.mkdir(dstMidEdit, { recursive: true });
    let editedDuringPublish = false;
    await assert.rejects(() => migrateVaultContents({
      sourceDir: src,
      targetDir: dstMidEdit,
      beforePublishEntry: async ({ sourceDir }) => {
        if (editedDuringPublish) return;
        editedDuringPublish = true;
        await fsp.writeFile(path.join(sourceDir, 'notes', 'a.md'), '# A-edited-mid-publish\n');
      }
    }), /原资料库文件已变动/);
    assert.deepEqual(await fsp.readdir(dstMidEdit), []);

    // 3. 发布间隙遇到同名空目录时拒绝覆盖；回滚已发布目录时绝不删掉外来文件或被原地改写的文件。
    const dstRace = path.join(root, 'dst-publish-race');
    await fsp.mkdir(dstRace, { recursive: true });
    let firstPublishedDir = '';
    let inPlaceTarget = '';
    await assert.rejects(() => migrateVaultContents({
      sourceDir: src,
      targetDir: dstRace,
      beforePublishEntry: async ({ name, to, targetDir }) => {
        if (!firstPublishedDir) {
          firstPublishedDir = name;
          return;
        }
        const firstDirPath = path.join(targetDir, firstPublishedDir);
        const filesInFirst = await fsp.readdir(firstDirPath);
        inPlaceTarget = path.join(firstDirPath, filesInFirst[0]);
        // 原地改写已发布文件（保留原 inode 和 birthtime），并新增外来文件，再在待发布路径制造空目录冲突。
        await fsp.writeFile(inPlaceTarget, 'user-modified-in-place-content');
        await fsp.writeFile(path.join(firstDirPath, 'foreign-icloud.txt'), 'must-survive');
        await fsp.mkdir(to);
      }
    }), /已存在同名项/);

    // 外来文件与原地改写过的文件都必须安然无恙，且暂存目录已清理。
    assert.equal(await fsp.readFile(path.join(dstRace, firstPublishedDir, 'foreign-icloud.txt'), 'utf8'), 'must-survive');
    assert.equal(await fsp.readFile(inPlaceTarget, 'utf8'), 'user-modified-in-place-content', '回滚绝不能删除原地改写过的文件');
    const remainingTop = await fsp.readdir(dstRace);
    assert.equal(remainingTop.some(name => name.startsWith('.workstation-migrate-')), false, '暂存目录应已清理');

    // 4. POSIX 下恢复只读目录权限前若目标目录被外部替换，绝不能把外来目录改写成 0555，也不能删除它。
    if (process.platform !== 'win32') {
      const roSrc = path.join(root, 'ro-swap-src');
      const roDst = path.join(root, 'ro-swap-dst');
      const displaced = path.join(root, 'ro-swap-displaced');
      await fsp.mkdir(path.join(roSrc, 'notes'), { recursive: true });
      await fsp.mkdir(roDst, { recursive: true });
      await fsp.writeFile(path.join(roSrc, 'notes', 'a.md'), '# A\n');
      await fsp.chmod(path.join(roSrc, 'notes'), 0o555);
      try {
        await assert.rejects(() => migrateVaultContents({
          sourceDir: roSrc,
          targetDir: roDst,
          beforeRestoreModes: async ({ targetDir }) => {
            await fsp.rename(path.join(targetDir, 'notes'), displaced);
            await fsp.mkdir(path.join(targetDir, 'notes'), { mode: 0o700 });
            await fsp.writeFile(path.join(targetDir, 'notes', 'foreign.md'), 'foreign');
          }
        }), /已被外部替换/);
        assert.equal((await fsp.lstat(path.join(roDst, 'notes'))).mode & 0o777, 0o700, '外来目录权限不得被改成 0555');
        assert.equal(await fsp.readFile(path.join(roDst, 'notes', 'foreign.md'), 'utf8'), 'foreign');
      } finally {
        await fsp.chmod(path.join(roSrc, 'notes'), 0o755).catch(() => {});
      }
    }

    // 5. 含合法中断保存记录（.workstation-local/pending-saves + .workstation-save-<uuid>）的资料库在离线恢复清理暂存目录后仍能成功迁移。
    const pendingSrc = path.join(root, 'pending-src');
    const pendingDst = path.join(root, 'pending-dst');
    const saveId = '11111111-1111-4111-8111-111111111111';
    await fsp.mkdir(path.join(pendingSrc, 'notes', '.workstation-local', 'pending-saves'), { recursive: true });
    await fsp.mkdir(path.join(pendingSrc, 'notes', `.workstation-save-${saveId}`), { recursive: true });
    await fsp.mkdir(pendingDst, { recursive: true });
    await fsp.writeFile(path.join(pendingSrc, 'notes', `.workstation-save-${saveId}`, 'captured'), '# 恢复出的笔记\n');
    await fsp.writeFile(
      path.join(pendingSrc, 'notes', '.workstation-local', 'pending-saves', `${saveId}.json`),
      JSON.stringify({ id: saveId, path: 'recovered.md', hash: '0'.repeat(64), operation: 'save' })
    );
    await migrateVaultContents({ sourceDir: pendingSrc, targetDir: pendingDst });
    assert.equal(await fsp.readFile(path.join(pendingDst, 'notes', 'recovered.md'), 'utf8'), '# 恢复出的笔记\n');
    assert.equal(fs.existsSync(path.join(pendingDst, 'notes', `.workstation-save-${saveId}`)), false);

    // 6. macOS 上仅修改扩展属性（mtime 不变）：源端并发修改中止迁移，目标已发布文件修改 xattr 时回滚予以保留。
    if (process.platform === 'darwin') {
      const xattrSrc = path.join(root, 'xattr-race-src');
      const xattrDst1 = path.join(root, 'xattr-race-dst1');
      const xattrDst2 = path.join(root, 'xattr-race-dst2');
      await fsp.mkdir(path.join(xattrSrc, 'notes'), { recursive: true });
      await fsp.mkdir(path.join(xattrSrc, 'attachments'), { recursive: true });
      await fsp.mkdir(xattrDst1, { recursive: true });
      await fsp.mkdir(xattrDst2, { recursive: true });
      await fsp.writeFile(path.join(xattrSrc, 'notes', 'n.md'), '# N\n');
      await fsp.writeFile(path.join(xattrSrc, 'attachments', 'a.bin'), 'bin-data');

      await assert.rejects(() => migrateVaultContents({
        sourceDir: xattrSrc,
        targetDir: xattrDst1,
        beforePublish: async ({ sourceDir }) => {
          execFileSync('/usr/bin/xattr', ['-w', 'user.concurrent_src', 'changed', path.join(sourceDir, 'attachments', 'a.bin')]);
        }
      }), /原资料库文件已变动/);
      assert.deepEqual(await fsp.readdir(xattrDst1), []);

      let firstDir = '';
      let touchedFile = '';
      await assert.rejects(() => migrateVaultContents({
        sourceDir: xattrSrc,
        targetDir: xattrDst2,
        beforePublishEntry: async ({ name, to, targetDir }) => {
          if (!firstDir) {
            firstDir = name;
            return;
          }
          const dirPath = path.join(targetDir, firstDir);
          const [firstFile] = await fsp.readdir(dirPath);
          touchedFile = path.join(dirPath, firstFile);
          execFileSync('/usr/bin/xattr', ['-w', 'user.concurrent_dst', 'keep-me', touchedFile]);
          await fsp.mkdir(to);
        }
      }), /已存在同名项/);
      assert.equal(fs.existsSync(touchedFile), true, '仅被外部修改过扩展属性的目标文件回滚时必须保留');
      assert.equal(execFileSync('/usr/bin/xattr', ['-p', 'user.concurrent_dst', touchedFile], { encoding: 'utf8' }).trim(), 'keep-me');

      // 已发布的空目录在回滚前被外部写入扩展属性时，回滚也必须保留该目录。
      const emptyDirSrc = path.join(root, 'empty-dir-xattr-src');
      const emptyDirDst = path.join(root, 'empty-dir-xattr-dst');
      await fsp.mkdir(path.join(emptyDirSrc, 'empty-folder'), { recursive: true });
      await fsp.mkdir(path.join(emptyDirSrc, 'notes'), { recursive: true });
      await fsp.writeFile(path.join(emptyDirSrc, 'notes', 'a.md'), '# A\n');
      await fsp.mkdir(emptyDirDst, { recursive: true });
      let publishedDirForXattr = '';
      await assert.rejects(() => migrateVaultContents({
        sourceDir: emptyDirSrc,
        targetDir: emptyDirDst,
        beforePublishEntry: async ({ name, to, targetDir }) => {
          if (!publishedDirForXattr) {
            publishedDirForXattr = name;
            return;
          }
          execFileSync('/usr/bin/xattr', ['-w', 'user.dir_concurrent', 'keep-dir', path.join(targetDir, publishedDirForXattr)]);
          await fsp.mkdir(to);
        }
      }), /已存在同名项/);
      assert.equal(fs.existsSync(path.join(emptyDirDst, publishedDirForXattr)), true, '外部写入了扩展属性的目录回滚时必须保留');

      // 源目录自身的扩展属性在复制后、发布前被修改时，迁移必须中止而非静默写入旧属性。
      const srcDirXattrSrc = path.join(root, 'src-dir-xattr-src');
      const srcDirXattrDst = path.join(root, 'src-dir-xattr-dst');
      await fsp.mkdir(path.join(srcDirXattrSrc, 'notes'), { recursive: true });
      await fsp.mkdir(srcDirXattrDst, { recursive: true });
      await fsp.writeFile(path.join(srcDirXattrSrc, 'notes', 'a.md'), '# A\n');
      execFileSync('/usr/bin/xattr', ['-w', 'user.src_dir_tag', 'before', path.join(srcDirXattrSrc, 'notes')]);
      await assert.rejects(() => migrateVaultContents({
        sourceDir: srcDirXattrSrc,
        targetDir: srcDirXattrDst,
        beforePublish: async ({ sourceDir }) => {
          execFileSync('/usr/bin/xattr', ['-w', 'user.src_dir_tag', 'after', path.join(sourceDir, 'notes')]);
        }
      }), /目录属性已变动/);
      assert.deepEqual(await fsp.readdir(srcDirXattrDst), []);
    }

    // 7. Windows exFAT 卷不支持硬链接时，顶层普通文件降级到独占 moveExclusive 且仍拒绝覆盖同名文件；
    //    若硬链接成功但随后 unlink 暂存名报 EBUSY，不得留下孤立的目标文件残留。
    const winStage = path.join(root, 'win-exfat-from.txt');
    const winTarget = path.join(root, 'win-exfat-to.txt');
    await fsp.writeFile(winStage, 'gitignore-content');
    const moveCalls = [];
    await publishEntryExclusively(winStage, winTarget, {
      name: '.gitignore',
      isDirectory: false,
      platform: 'win32',
      linkFn: async () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); },
      moveFileExclusive: async (from, to) => {
        moveCalls.push([from, to]);
        await fsp.rename(from, to);
      }
    });
    assert.equal(moveCalls.length, 1);
    assert.equal(await fsp.readFile(winTarget, 'utf8'), 'gitignore-content');

    const winStage2 = path.join(root, 'win-exfat-from2.txt');
    await fsp.writeFile(winStage2, 'new-content');
    await assert.rejects(() => publishEntryExclusively(winStage2, winTarget, {
      name: '.gitignore',
      isDirectory: false,
      platform: 'win32',
      linkFn: async () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); },
      moveFileExclusive: async () => { throw Object.assign(new Error('exists'), { code: 'EEXIST' }); }
    }), /已存在同名项/);

    const winBusyFrom = path.join(root, 'win-busy-from.txt');
    const winBusyTo = path.join(root, 'win-busy-to.txt');
    await fsp.writeFile(winBusyFrom, 'busy-body');
    await assert.rejects(() => publishEntryExclusively(winBusyFrom, winBusyTo, {
      name: '.gitignore',
      isDirectory: false,
      platform: 'win32',
      linkFn: fsp.link,
      unlinkFn: async target => {
        if (target === winBusyFrom) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        return fsp.unlink(target);
      }
    }), /EBUSY/);
    assert.equal(fs.existsSync(winBusyTo), false, '硬链接成功后 unlink 失败必须清理已生成的目标路径');

    // 8. 通过硬链接 + unlink(from) 发布的顶层普通文件（nlink 下降刷新 ctimeNs），
    //    当后续条目失败触发回滚时仍应正常清理，不得因旧 ctimeNs 误判为外部修改而残留。
    const hlSrc = path.join(root, 'hl-src');
    const hlDst = path.join(root, 'hl-dst');
    await fsp.mkdir(path.join(hlSrc, 'notes'), { recursive: true });
    await fsp.mkdir(hlDst, { recursive: true });
    await fsp.writeFile(path.join(hlSrc, '.gitignore'), 'node_modules/\n');
    await fsp.writeFile(path.join(hlSrc, 'notes', 'a.md'), '# A\n');
    let gitignorePublished = false;
    await assert.rejects(() => migrateVaultContents({
      sourceDir: hlSrc,
      targetDir: hlDst,
      publishEntry: async (from, to, opts) => {
        await publishEntryExclusively(from, to, {
          ...opts,
          platform: opts.isDirectory ? process.platform : 'win32',
          linkFn: fsp.link,
          unlinkFn: async targetPath => {
            // 轻微延时确保 unlink(from) 降低 nlink 产生的 ctimeNs 与 linkFn 时刻不同。
            await new Promise(resolve => setTimeout(resolve, 15));
            return fsp.unlink(targetPath);
          }
        });
        if (opts.name === '.gitignore') {
          gitignorePublished = true;
          // 无论目录遍历顺序如何，发布完 .gitignore 后改写源库触发发布后复核失败并回滚。
          await fsp.writeFile(path.join(hlSrc, 'notes', 'a.md'), '# A-trigger-rollback\n');
        }
      }
    }), /原资料库文件已变动/);
    assert.equal(gitignorePublished, true);
    assert.deepEqual(await fsp.readdir(hlDst), [], '硬链接发布后触发回滚时，顶层普通文件应干净移除且无残留');

    // 8b. macOS 上硬链接发布 unlink(from) 后、二次登记前外部写入了扩展属性：不得误登记为迁移自身的 ctimeNs 刷新，回滚必须保留。
    if (process.platform === 'darwin') {
      const hlXattrSrc = path.join(root, 'hl-xattr-src');
      const hlXattrDst = path.join(root, 'hl-xattr-dst');
      await fsp.mkdir(path.join(hlXattrSrc, 'notes'), { recursive: true });
      await fsp.mkdir(hlXattrDst, { recursive: true });
      await fsp.writeFile(path.join(hlXattrSrc, '.gitignore'), 'node_modules/\n');
      await fsp.writeFile(path.join(hlXattrSrc, 'notes', 'a.md'), '# A\n');
      await assert.rejects(() => migrateVaultContents({
        sourceDir: hlXattrSrc,
        targetDir: hlXattrDst,
        publishEntry: async (from, to, opts) => {
          await publishEntryExclusively(from, to, {
            ...opts,
            platform: opts.isDirectory ? process.platform : 'win32',
            linkFn: fsp.link,
            unlinkFn: async targetPath => {
              await new Promise(resolve => setTimeout(resolve, 15));
              await fsp.unlink(targetPath);
              if (opts.name === '.gitignore') {
                execFileSync('/usr/bin/xattr', ['-w', 'user.hl_concurrent', 'keep-xattr', to]);
              }
            }
          });
          if (opts.name === '.gitignore') {
            await fsp.writeFile(path.join(hlXattrSrc, 'notes', 'a.md'), '# A-trigger-rollback\n');
          }
        }
      }), /原资料库文件已变动/);
      const preservedIgnore = path.join(hlXattrDst, '.gitignore');
      assert.equal(fs.existsSync(preservedIgnore), true, '硬链接间隙被外部写入 xattr 的文件回滚时必须保留');
      assert.equal(execFileSync('/usr/bin/xattr', ['-p', 'user.hl_concurrent', preservedIgnore], { encoding: 'utf8' }).trim(), 'keep-xattr');
    }

    // 9. POSIX 下只读目录中的只读文件回滚重试：显式观测首次 unlink EACCES 与通过 O_NOFOLLOW 目录句柄解锁后的重试成功；
    //    同时验证祖先目录被替换为符号链接时，回滚保留整棵子树而不沿链接误删外部文件。
    if (process.platform !== 'win32') {
      const retrySrc = path.join(root, 'retry-ro-src');
      const retryDst = path.join(root, 'retry-ro-dst');
      const retryDisplaced = path.join(root, 'retry-ro-displaced');
      await fsp.mkdir(path.join(retrySrc, 'ro-dir'), { recursive: true });
      await fsp.mkdir(path.join(retrySrc, 'swap-dir'), { recursive: true });
      await fsp.mkdir(retryDst, { recursive: true });
      await fsp.writeFile(path.join(retrySrc, 'ro-dir', 'keep.md'), '# RO\n');
      await fsp.writeFile(path.join(retrySrc, 'swap-dir', 's.md'), '# S\n');
      await fsp.chmod(path.join(retrySrc, 'ro-dir', 'keep.md'), 0o444);
      await fsp.chmod(path.join(retrySrc, 'ro-dir'), 0o555);
      await fsp.chmod(path.join(retrySrc, 'swap-dir'), 0o555);
      const unlinkAttempts = [];
      try {
        await assert.rejects(() => migrateVaultContents({
          sourceDir: retrySrc,
          targetDir: retryDst,
          rollbackUnlinkFn: async filePath => {
            try {
              await fsp.unlink(filePath);
              unlinkAttempts.push({ filePath, ok: true });
            } catch (error) {
              unlinkAttempts.push({ filePath, ok: false, code: error.code });
              throw error;
            }
          },
          beforeRestoreModes: async ({ targetDir }) => {
            await fsp.chmod(path.join(targetDir, 'ro-dir'), 0o555);
            await fsp.rename(path.join(targetDir, 'swap-dir'), retryDisplaced);
            await fsp.mkdir(path.join(targetDir, 'swap-dir'), { mode: 0o700 });
            await fsp.writeFile(path.join(targetDir, 'swap-dir', 'foreign.md'), 'keep');
          }
        }), /已被外部替换/);
        assert.equal(fs.existsSync(path.join(retryDst, 'ro-dir')), false, '只读目录中的未改写文件在重试解锁父目录后应被完整回滚清理');
        assert.equal(await fsp.readFile(path.join(retryDst, 'swap-dir', 'foreign.md'), 'utf8'), 'keep');
        if (typeof process.geteuid === 'function' && process.geteuid() !== 0) {
          const keepAttempts = unlinkAttempts.filter(item => item.filePath.endsWith(`${path.sep}ro-dir${path.sep}keep.md`));
          assert.equal(keepAttempts.length, 2, '非 root 下应明确触发首次 unlink 失败与解锁父目录后的重试');
          assert.equal(keepAttempts[0].ok, false);
          assert.equal(keepAttempts[0].code, 'EACCES');
          assert.equal(keepAttempts[1].ok, true);
        }
      } finally {
        await fsp.chmod(path.join(retrySrc, 'ro-dir'), 0o755).catch(() => {});
        await fsp.chmod(path.join(retrySrc, 'ro-dir', 'keep.md'), 0o644).catch(() => {});
        await fsp.chmod(path.join(retrySrc, 'swap-dir'), 0o755).catch(() => {});
        await fsp.chmod(path.join(retryDst, 'ro-dir'), 0o755).catch(() => {});
        await fsp.chmod(retryDisplaced, 0o755).catch(() => {});
      }

      // 祖先目录在回滚与权限恢复前被替换为指向旧目录的符号链接：
      // 既不能沿符号链接修改移走目录内子目录（sub）的权限，也不能沿符号链接删除移走目录内的后代文件。
      const symAncSrc = path.join(root, 'sym-anc-src');
      const symAncDst = path.join(root, 'sym-anc-dst');
      const symMoved = path.join(root, 'sym-anc-moved');
      await fsp.mkdir(path.join(symAncSrc, 'notes', 'sub'), { recursive: true });
      await fsp.mkdir(symAncDst, { recursive: true });
      await fsp.writeFile(path.join(symAncSrc, 'notes', 'sub', 'a.md'), '# Keep via moved dir\n');
      await fsp.chmod(path.join(symAncSrc, 'notes', 'sub'), 0o755);
      await fsp.chmod(path.join(symAncSrc, 'notes'), 0o555);
      try {
        await assert.rejects(() => migrateVaultContents({
          sourceDir: symAncSrc,
          targetDir: symAncDst,
          beforeRestoreModes: async ({ targetDir }) => {
            await fsp.rename(path.join(targetDir, 'notes'), symMoved);
            await fsp.symlink(symMoved, path.join(targetDir, 'notes'));
            await fsp.chmod(path.join(symMoved, 'sub'), 0o700);
          }
        }), /已被外部替换/);
        assert.equal(
          (await fsp.stat(path.join(symMoved, 'sub'))).mode & 0o777,
          0o700,
          '祖先目录被替换为符号链接后，权限恢复绝不能沿符号链接改动移走子目录（sub）的权限'
        );
        assert.equal(
          await fsp.readFile(path.join(symMoved, 'sub', 'a.md'), 'utf8'),
          '# Keep via moved dir\n',
          '祖先目录被替换为符号链接后，回滚绝不能沿符号链接删除移走目录内的后代文件'
        );
      } finally {
        await fsp.chmod(path.join(symAncSrc, 'notes'), 0o755).catch(() => {});
        await fsp.chmod(symMoved, 0o755).catch(() => {});
      }

      // 目标根目录本身在发布间隙被移走并替换为指向原目录的符号链接：发布后复核中止，且回滚必须停止，绝不沿符号链接删除已移走目录内文件。
      const rootSwapSrc = path.join(root, 'root-swap-src');
      const rootSwapDst = path.join(root, 'root-swap-dst');
      const rootSwapMoved = path.join(root, 'root-swap-moved');
      await fsp.mkdir(path.join(rootSwapSrc, 'notes'), { recursive: true });
      await fsp.mkdir(rootSwapDst, { recursive: true });
      await fsp.writeFile(path.join(rootSwapSrc, 'notes', 'stay.md'), '# Stay Safe\n');
      let swappedRoot = false;
      await assert.rejects(() => migrateVaultContents({
        sourceDir: rootSwapSrc,
        targetDir: rootSwapDst,
        publishEntry: async (from, to, opts) => {
          await publishEntryExclusively(from, to, opts);
          if (!swappedRoot) {
            swappedRoot = true;
            await fsp.rename(rootSwapDst, rootSwapMoved);
            await fsp.symlink(rootSwapMoved, rootSwapDst);
          }
        }
      }), /目标目录发生变化/);
      assert.equal(
        await fsp.readFile(path.join(rootSwapMoved, 'notes', 'stay.md'), 'utf8'),
        '# Stay Safe\n',
        '目标根目录被替换为符号链接后，回滚绝不能沿符号链接删除已移走目录中的文件'
      );

      // 仅含顶层普通文件（activeDirModes 为空）时，若返回前目标根目录被替换为符号链接，返回前无条件根核验也必须拦截并保留移走目录内文件。
      const topOnlySrc = path.join(root, 'top-only-root-swap-src');
      const topOnlyDst = path.join(root, 'top-only-root-swap-dst');
      const topOnlyMoved = path.join(root, 'top-only-root-swap-moved');
      await fsp.mkdir(topOnlySrc, { recursive: true });
      await fsp.mkdir(topOnlyDst, { recursive: true });
      await fsp.writeFile(path.join(topOnlySrc, '.gitignore'), 'top-only\n');
      await assert.rejects(() => migrateVaultContents({
        sourceDir: topOnlySrc,
        targetDir: topOnlyDst,
        beforeRestoreModes: async ({ targetDir }) => {
          await fsp.rename(targetDir, topOnlyMoved);
          await fsp.symlink(topOnlyMoved, targetDir);
        }
      }), /目标目录发生变化/);
      assert.equal(await fsp.readFile(path.join(topOnlyMoved, '.gitignore'), 'utf8'), 'top-only\n');

      // 独占发布后、recordPublished 首次核验前唯一顶层文件被移走：必须中止迁移，不得返回成功。
      const vanishedSrc = path.join(root, 'vanished-src');
      const vanishedDst = path.join(root, 'vanished-dst');
      const vanishedElsewhere = path.join(root, 'vanished-moved');
      await fsp.mkdir(vanishedSrc, { recursive: true });
      await fsp.mkdir(vanishedDst, { recursive: true });
      await fsp.writeFile(path.join(vanishedSrc, '.gitignore'), 'vanish-test\n');
      await assert.rejects(() => migrateVaultContents({
        sourceDir: vanishedSrc,
        targetDir: vanishedDst,
        publishEntry: async (from, to, opts) => {
          await publishEntryExclusively(from, to, opts);
          await fsp.rename(to, vanishedElsewhere);
        }
      }), /目标项已消失/);
      assert.equal(await fsp.readFile(vanishedElsewhere, 'utf8'), 'vanish-test\n');

      // 已发布子目录内的笔记（notes/a.md）在返回成功前被移走：必须检测到缺失并中止迁移、回滚剩余条目。
      const nestedVanishSrc = path.join(root, 'nested-vanish-src');
      const nestedVanishDst = path.join(root, 'nested-vanish-dst');
      const nestedMovedNote = path.join(root, 'nested-vanish-moved.md');
      await fsp.mkdir(path.join(nestedVanishSrc, 'notes'), { recursive: true });
      await fsp.mkdir(nestedVanishDst, { recursive: true });
      await fsp.writeFile(path.join(nestedVanishSrc, 'notes', 'a.md'), '# A\n');
      await fsp.writeFile(path.join(nestedVanishSrc, 'notes', 'b.md'), '# B\n');
      await assert.rejects(() => migrateVaultContents({
        sourceDir: nestedVanishSrc,
        targetDir: nestedVanishDst,
        beforeRestoreModes: async ({ targetDir }) => {
          await fsp.rename(path.join(targetDir, 'notes', 'a.md'), nestedMovedNote);
        }
      }), /目标项发生变化.*notes\/a\.md/);
      assert.equal(await fsp.readFile(nestedMovedNote, 'utf8'), '# A\n');
      assert.deepEqual(await fsp.readdir(nestedVanishDst), [], '子目录内文件缺失中止迁移后，其余已发布项应干净回滚');

      // 8c. POSIX 下发布间隙仅修改顶层文件特殊权限位（sticky 0o1644，0o777 未变）：不得接受新 ctimeNs，回滚必须保留。
      const stickyProbe = path.join(root, 'sticky-probe');
      await fsp.writeFile(stickyProbe, 'x');
      await fsp.chmod(stickyProbe, 0o1644).catch(() => {});
      const supportsSticky = ((await fsp.lstat(stickyProbe)).mode & 0o7777) === 0o1644;
      await fsp.unlink(stickyProbe).catch(() => {});
      if (supportsSticky) {
        const stickySrc = path.join(root, 'sticky-src');
        const stickyDst = path.join(root, 'sticky-dst');
        await fsp.mkdir(path.join(stickySrc, 'notes'), { recursive: true });
        await fsp.mkdir(stickyDst, { recursive: true });
        await fsp.writeFile(path.join(stickySrc, '.gitignore'), 'sticky-test\n');
        await fsp.chmod(path.join(stickySrc, '.gitignore'), 0o644);
        await fsp.writeFile(path.join(stickySrc, 'notes', 'a.md'), '# A\n');
        await assert.rejects(() => migrateVaultContents({
          sourceDir: stickySrc,
          targetDir: stickyDst,
          publishEntry: async (from, to, opts) => {
            await publishEntryExclusively(from, to, {
              ...opts,
              platform: opts.isDirectory ? process.platform : 'win32',
              linkFn: fsp.link,
              unlinkFn: async targetPath => {
                await new Promise(resolve => setTimeout(resolve, 15));
                await fsp.unlink(targetPath);
                if (opts.name === '.gitignore') {
                  await fsp.chmod(to, 0o1644);
                }
              }
            });
            if (opts.name === '.gitignore') {
              await fsp.writeFile(path.join(stickySrc, 'notes', 'a.md'), '# A-trigger-rollback\n');
            }
          }
        }), /原资料库文件已变动/);
        assert.equal(fs.existsSync(path.join(stickyDst, '.gitignore')), true, '仅改动特殊权限位（0o1644）的顶层文件回滚时必须保留');
        assert.equal((await fsp.lstat(path.join(stickyDst, '.gitignore'))).mode & 0o7777, 0o1644);
      }
    }

    // 9b. macOS 目录 xattr 复制枚举失败传播错误，以及暂存目录 xattr 摘要不匹配时中止迁移。
    if (process.platform === 'darwin') {
      const { execFile } = require('node:child_process');
      const realXattrRun = require('node:util').promisify(execFile);

      const xattrFailSrc = path.join(root, 'dir-xattr-enum-fail-src');
      const xattrFailDst = path.join(root, 'dir-xattr-enum-fail-dst');
      await fsp.mkdir(path.join(xattrFailSrc, 'notes'), { recursive: true });
      await fsp.mkdir(xattrFailDst, { recursive: true });
      await fsp.writeFile(path.join(xattrFailSrc, 'notes', 'a.md'), '# A\n');
      execFileSync('/usr/bin/xattr', ['-w', 'user.must_copy', 'v1', path.join(xattrFailSrc, 'notes')]);

      let listCalls = 0;
      await assert.rejects(() => migrateVaultContents({
        sourceDir: xattrFailSrc,
        targetDir: xattrFailDst,
        xattrRunner: async (cmd, args, opts) => {
          if (args.length === 2 && args[0] === '-s' && args[1] === path.join(xattrFailSrc, 'notes')) {
            listCalls += 1;
            if (listCalls === 2) throw new Error('xattr list transient failure');
          }
          return realXattrRun(cmd, args, opts);
        }
      }), /xattr list transient failure/);
      assert.deepEqual(await fsp.readdir(xattrFailDst), []);

      const xattrDropDst = path.join(root, 'dir-xattr-drop-dst');
      await fsp.mkdir(xattrDropDst, { recursive: true });
      await assert.rejects(() => migrateVaultContents({
        sourceDir: xattrFailSrc,
        targetDir: xattrDropDst,
        xattrRunner: async (cmd, args, opts) => {
          // 模拟写入目录 xattr 未生效：暂存目录摘要核对必须发现丢失并中止迁移。
          if (args[0] === '-w') return { stdout: '', stderr: '' };
          return realXattrRun(cmd, args, opts);
        }
      }), /无法完整保留目录扩展属性/);
      assert.deepEqual(await fsp.readdir(xattrDropDst), []);

      // 含 LF 且拆行后全为被忽略属性名（如 com.apple.provenance\ncom.apple.provenance）的目录属性：
      // 过滤前检测重复名必须失败关闭，绝不静默丢弃。
      const lfDupSrc = path.join(root, 'lf-dup-xattr-src');
      const lfDupDst = path.join(root, 'lf-dup-xattr-dst');
      await fsp.mkdir(path.join(lfDupSrc, 'notes'), { recursive: true });
      await fsp.mkdir(lfDupDst, { recursive: true });
      await fsp.writeFile(path.join(lfDupSrc, 'notes', 'a.md'), '# A\n');
      execFileSync('/usr/bin/xattr', ['-w', 'com.apple.provenance\ncom.apple.provenance', 'keep-lf', path.join(lfDupSrc, 'notes')]);
      await assert.rejects(() => migrateVaultContents({
        sourceDir: lfDupSrc,
        targetDir: lfDupDst
      }), /无法读取原目录扩展属性/);
      assert.deepEqual(await fsp.readdir(lfDupDst), []);
    }

    // 10. Windows 回滚失败保护：文件 unlink 或目录 rmdir 遇 EPERM 时绝不调用 chmod 或放松 ctimeNs，直接保留并报告残留；
    //     缺少目标根目录基线时，rollbackPublishedEntry 必须失败关闭（unlink 与 rmdir 均为 0 次）。
    const winRbDir = path.join(root, 'win-rb-dir');
    await fsp.mkdir(winRbDir, { recursive: true });
    const [winRbRootLstat, winRbRootRealStat] = await Promise.all([fsp.lstat(winRbDir), fsp.stat(winRbDir)]);
    const winFile = path.join(winRbDir, 'ro.txt');
    await fsp.writeFile(winFile, 'win-body');
    const [winSt, winStBig] = await Promise.all([fsp.lstat(winFile), fsp.lstat(winFile, { bigint: true })]);
    const winSha = crypto.createHash('sha256').update('win-body').digest('hex');
    const winFileEntry = {
      name: 'ro.txt',
      path: winFile,
      identity: winSt,
      manifest: [{
        relative: 'ro.txt',
        isDir: false,
        identity: winSt,
        mode: winSt.mode & 0o7777,
        uid: winSt.uid,
        gid: winSt.gid,
        size: winSt.size,
        mtimeNs: winStBig.mtimeNs,
        ctimeNs: winStBig.ctimeNs,
        sha256: winSha
      }]
    };
    let winFileUnlinkCalls = 0;
    let winFileOpenCalls = 0;
    await assert.rejects(() => rollbackPublishedEntry(winRbDir, winFileEntry, {
      expectedRootLstat: winRbRootLstat,
      expectedRootRealStat: winRbRootRealStat,
      platform: 'win32',
      openFn: async (...args) => {
        winFileOpenCalls += 1;
        return fsp.open(...args);
      },
      unlinkFn: async () => {
        winFileUnlinkCalls += 1;
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
    }), /ro\.txt（EPERM，已保留）/);
    assert.equal(winFileUnlinkCalls, 1, 'Windows 文件 unlink 失败后不得修改权限并二次删除');
    assert.equal(winFileOpenCalls, 0);
    assert.equal(await fsp.readFile(winFile, 'utf8'), 'win-body');

    const winEmptySub = path.join(winRbDir, 'ro-sub');
    await fsp.mkdir(winEmptySub);
    const winSubSt = await fsp.lstat(winEmptySub);
    const winDirEntry = {
      name: 'ro-sub',
      path: winEmptySub,
      identity: winSubSt,
      manifest: [{
        relative: 'ro-sub',
        isDir: true,
        identity: winSubSt,
        mode: winSubSt.mode & 0o777,
        xattrDigest: ''
      }]
    };
    let winDirRmdirCalls = 0;
    await assert.rejects(() => rollbackPublishedEntry(winRbDir, winDirEntry, {
      expectedRootLstat: winRbRootLstat,
      expectedRootRealStat: winRbRootRealStat,
      platform: 'win32',
      rmdirFn: async () => {
        winDirRmdirCalls += 1;
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
    }), /ro-sub（EPERM）/);
    assert.equal(winDirRmdirCalls, 2);
    assert.equal(fs.existsSync(winEmptySub), true, 'Windows 目录 rmdir 重试失败后必须保留目录并报告残留');

    // 缺少目标根基线调用 rollbackPublishedEntry 时必须失败关闭，不执行任何 unlink 或 rmdir。
    let noBaseUnlinkCalls = 0;
    let noBaseRmdirCalls = 0;
    await assert.rejects(() => rollbackPublishedEntry(winRbDir, winFileEntry, {
      unlinkFn: async () => { noBaseUnlinkCalls += 1; },
      rmdirFn: async () => { noBaseRmdirCalls += 1; }
    }), /目标根目录身份已变化/);
    await assert.rejects(() => rollbackPublishedEntry(winRbDir, winDirEntry, {
      unlinkFn: async () => { noBaseUnlinkCalls += 1; },
      rmdirFn: async () => { noBaseRmdirCalls += 1; }
    }), /目标根目录身份已变化/);
    assert.equal(noBaseUnlinkCalls, 0);
    assert.equal(noBaseRmdirCalls, 0);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

function deferredSignal() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

async function createSourceVault(source) {
  await fsp.mkdir(path.join(source, 'notes'), { recursive: true });
  await fsp.mkdir(path.join(source, 'cards'), { recursive: true });
  await fsp.writeFile(path.join(source, 'notes', 'a.md'), '# A\n');
  await fsp.writeFile(path.join(source, 'cards', 'deck.md'), '## Q\nA\n');
  execFileSync('git', ['init', '-q', '-b', 'main', source]);
  execFileSync('git', ['-C', source, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', source, 'config', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', source, 'add', '-A']);
  execFileSync('git', ['-C', source, 'commit', '-q', '-m', 'init']);
}

test('移除远端与新增远端的回滚兼容新旧 Git：名字正常时不带 --，以 - 开头的名字在新版 Git 上改用 --', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-git-remove-compat-'));
  try {
    const vault = path.join(root, 'vault');
    await fsp.mkdir(vault, { recursive: true });
    await initGitRepository(vault);
    const calls = [];
    let spoofPushUrl = false;
    const runner = async (cmd, args, opts) => {
      calls.push(args);
      // 模拟全局 pushInsteadOf 一类的外部配置：写入后核对推送地址不一致，触发回滚。
      if (spoofPushUrl && args.includes('get-url') && args.includes('--push')) {
        return { stdout: 'https://mirror.example.com/vault.git\n', stderr: '' };
      }
      return runReal(cmd, args, opts);
    };
    const removeCalls = () => calls.filter(args => {
      const at = args.indexOf('remote');
      return at >= 0 && args[at + 1] === 'remove';
    });
    const listRemotes = () => execFileSync('git', ['-C', vault, 'remote'], { encoding: 'utf8' }).trim();

    // 新加远端写后核对失败：回滚要能真正删掉刚加的远端（Git 2.38 之前带 -- 会删不掉）。
    spoofPushUrl = true;
    await assert.rejects(
      () => configureGitRemote(vault, 'https://git.example.com/vault.git', { runner }),
      /已恢复原配置/
    );
    spoofPushUrl = false;
    assert.equal(listRemotes(), '', '新加的远端必须被回滚掉');

    await configureGitRemote(vault, 'https://git.example.com/vault.git', { runner });
    const removed = await removeGitRemote(vault, 'origin', { runner });
    assert.equal(removed.remotes.length, 0);
    assert.equal(removeCalls().length, 2);
    for (const args of removeCalls()) {
      assert.equal(args.includes('--'), false, `名字正常时 git remote remove 不能带 --：${args.join(' ')}`);
    }

    // 以 - 开头的远端名（只可能在命令行里建）在本机 Git 上照样能删。
    execFileSync('git', ['-C', vault, 'remote', 'add', '--', '-x', 'https://git.example.com/x.git']);
    await removeGitRemote(vault, '-x', { runner });
    assert.equal(listRemotes(), '');

    // 模拟 Git 2.38 起的行为：不带 -- 时把 -y 当成选项报用法错误（退出码 129），用 -- 隔开才删。
    // 带 -- 的那次交给本机真实的 Git 执行：新版直接认 --；旧版不认（同样报 129），再去掉 -- 执行，
    // 这样不论本机是哪个版本，模拟出来的都是新版 Git 的行为。
    execFileSync('git', ['-C', vault, 'remote', 'add', '--', '-y', 'https://git.example.com/y.git']);
    const modernCalls = [];
    const modernGit = async (cmd, args, opts) => {
      const at = args.indexOf('remote');
      if (at >= 0 && args[at + 1] === 'remove') {
        modernCalls.push(args.slice(at));
        const rest = args.slice(at + 2);
        if (rest[0] === '--') {
          return runReal(cmd, args, opts).catch(error => {
            if (Number(error?.code) !== 129) throw error;
            return runReal(cmd, [...args.slice(0, at + 2), ...rest.slice(1)], opts);
          });
        }
        if (rest[0].startsWith('-')) throw Object.assign(new Error(`error: unknown switch '${rest[0].slice(1)}'`), { code: 129 });
      }
      return runReal(cmd, args, opts);
    };
    await removeGitRemote(vault, '-y', { runner: modernGit });
    assert.deepEqual(modernCalls, [['remote', 'remove', '-y'], ['remote', 'remove', '--', '-y']]);
    assert.equal(listRemotes(), '');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('迁移日志按次记录：只接受合法记录，不覆盖旧记录，阶段推进、提醒标记、损坏与清除都按预期处理', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-migrate-journal-unit-'));
  try {
    const journalPath = path.join(root, 'app', 'vault-migration.json');
    const journal = createMigrationJournal({ journalPath, now: () => '2026-12-10T00:00:00.000Z' });
    const sourceDir = path.join(root, 'src');
    const targetDir = path.join(root, 'dst');
    const stagingNameFor = () => `.workstation-migrate-${crypto.randomUUID()}`;
    const names = async () => (await journal.list()).map(record => record.stagingName);
    assert.deepEqual(await journal.list(), []);
    await assert.rejects(() => journal.setPhase('publishing'), /尚未开始/);
    await assert.rejects(() => journal.begin({ sourceDir, targetDir, stagingName: '.workstation-migrate-../x' }), /不合法/);
    await assert.rejects(() => journal.begin({ sourceDir: 'relative', targetDir, stagingName: stagingNameFor() }), /不合法/);
    assert.equal(fs.existsSync(journalPath), false);

    // 上一次迁移的记录还在（残留暂时收拾不掉）时，新的迁移另起一条，不覆盖。
    const older = stagingNameFor();
    await createMigrationJournal({ journalPath }).begin({ sourceDir, targetDir: path.join(root, 'old'), stagingName: older });
    const stagingName = stagingNameFor();
    await journal.begin({ sourceDir, targetDir, stagingName });
    assert.deepEqual(await names(), [older, stagingName]);
    assert.deepEqual((await journal.list())[1], {
      phase: 'copying',
      sourceDir,
      targetDir,
      stagingName,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      notified: false
    });
    await journal.setPhase('publishing');
    await assert.rejects(() => journal.setPhase('bogus'), /不合法/);
    assert.equal((await journal.list())[1].phase, 'publishing', '非法阶段不能写进日志');
    assert.equal((await journal.list())[0].phase, 'copying', '只改当前这次迁移的记录');

    await journal.markNotified(older);
    assert.equal((await journal.list())[0].notified, true);
    await journal.finish();
    assert.deepEqual(await names(), [older], 'finish 只清掉当前这次迁移的记录');
    await journal.remove(older);
    assert.equal(fs.existsSync(journalPath), false, '没有记录时删掉日志文件');

    // 损坏或不合法的日志按没有处理。
    await fsp.mkdir(path.dirname(journalPath), { recursive: true });
    await fsp.writeFile(journalPath, '{broken');
    assert.deepEqual(await journal.list(), []);
    await fsp.writeFile(journalPath, JSON.stringify({ version: 1, records: [{ phase: 'copying', sourceDir, targetDir, stagingName: '../x' }] }));
    assert.deepEqual(await journal.list(), []);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('迁移日志：复制期间记下暂存目录，成功后停在 published，失败且清理干净后删除这次的记录', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-migrate-journal-'));
  try {
    const source = path.join(root, 'src');
    const target = path.join(root, 'dst');
    await createSourceVault(source);
    await fsp.mkdir(target);
    const journal = createMigrationJournal({ journalPath: path.join(root, 'app', 'vault-migration.json') });
    const phases = [];
    const tracked = {
      begin: record => { phases.push('copying'); return journal.begin(record); },
      setPhase: phase => { phases.push(phase); return journal.setPhase(phase); },
      finish: () => { phases.push('finish'); return journal.finish(); }
    };

    let duringCopy = null;
    const outcome = await migrateVaultContents({
      sourceDir: source,
      targetDir: target,
      journal: tracked,
      beforePublish: async ({ stagingDir }) => {
        const [record] = await journal.list();
        duringCopy = { record, stagingName: path.basename(stagingDir), stagingExists: fs.existsSync(stagingDir) };
      }
    });
    assert.equal(duringCopy.record.phase, 'copying');
    assert.equal(duringCopy.record.stagingName, duringCopy.stagingName);
    assert.match(duringCopy.record.stagingName, MIGRATION_STAGING_PATTERN);
    assert.equal(duringCopy.record.targetDir, path.resolve(target));
    assert.equal(duringCopy.stagingExists, true);
    assert.deepEqual(phases, ['copying', 'publishing', 'published']);
    assert.equal((await journal.list())[0].phase, 'published', '切换完成前记录停在 published，由调用方写入设置后清掉');
    assert.ok(outcome.receipt);
    assert.equal(fs.existsSync(path.join(target, duringCopy.stagingName)), false);

    // 复制期间原资料库被改动：迁移中止、目标恢复为空，清理干净后这次的记录一并删除，上一条不受影响。
    const target2 = path.join(root, 'dst2');
    await fsp.mkdir(target2);
    phases.length = 0;
    await assert.rejects(() => migrateVaultContents({
      sourceDir: source,
      targetDir: target2,
      journal: tracked,
      beforePublish: async ({ sourceDir }) => {
        await fsp.writeFile(path.join(sourceDir, 'notes', 'late.md'), '# late\n');
      }
    }), /原资料库文件已变动/);
    assert.deepEqual(phases, ['copying', 'finish']);
    assert.deepEqual((await journal.list()).map(record => record.targetDir), [path.resolve(target)]);
    assert.deepEqual(await fsp.readdir(target2), []);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('进程在复制或发布途中被杀：凭迁移日志删掉暂存目录，已移进目标目录的内容不动，目标盘没接上时留到下次', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-migrate-killed-'));
  try {
    const source = path.join(root, 'src');
    await createSourceVault(source);
    const journal = createMigrationJournal({ journalPath: path.join(root, 'app', 'vault-migration.json') });
    const recordFor = async target => (await journal.list()).find(record => record.targetDir === path.resolve(target));

    // 1. 复制完、发布前被杀：钩子永不返回，进程就停在这里，迁移自己的清理不会运行。
    const target = path.join(root, 'dst-copying');
    await fsp.mkdir(target);
    const reachedPublish = deferredSignal();
    migrateVaultContents({
      sourceDir: source,
      targetDir: target,
      journal,
      beforePublish: () => { reachedPublish.resolve(); return new Promise(() => {}); }
    });
    await reachedPublish.promise;
    const copying = await recordFor(target);
    assert.equal(copying.phase, 'copying');
    assert.equal(fs.existsSync(path.join(target, copying.stagingName)), true);
    assert.equal(await isDirectoryEmpty(target), false, '残留的暂存目录让目标目录不再算空');
    assert.deepEqual(await discardInterruptedMigration(copying), { settled: true, removed: true });
    assert.deepEqual(await fsp.readdir(target), []);

    // 2. 发布到一半被杀：只删暂存目录，已移进目标目录的项不自动删除（交给用户处理）。
    const target2 = path.join(root, 'dst-publishing');
    await fsp.mkdir(target2);
    const reachedSecond = deferredSignal();
    let entries = 0;
    migrateVaultContents({
      sourceDir: source,
      targetDir: target2,
      journal,
      beforePublishEntry: () => {
        entries += 1;
        if (entries < 2) return undefined;
        reachedSecond.resolve();
        return new Promise(() => {});
      }
    });
    await reachedSecond.promise;
    const publishing = await recordFor(target2);
    assert.equal(publishing.phase, 'publishing');
    const publishedBefore = (await fsp.readdir(target2)).filter(name => name !== publishing.stagingName).sort();
    assert.equal(publishedBefore.length, 1);
    assert.deepEqual(await discardInterruptedMigration(publishing), { settled: true, removed: true });
    assert.deepEqual((await fsp.readdir(target2)).sort(), publishedBefore);

    // 3. 暂存目录已经不在：没有要收拾的。
    assert.deepEqual(await discardInterruptedMigration(publishing), { settled: true, removed: false });

    // 4. 目标在外接盘上、下次启动时没接上：记录留着；接回来以后照常收拾。
    const volume = path.join(root, 'usb');
    const usbTarget = path.join(volume, 'vault-copy');
    const usbStaging = `.workstation-migrate-${crypto.randomUUID()}`;
    await fsp.mkdir(path.join(usbTarget, usbStaging, '.git'), { recursive: true });
    await fsp.rename(volume, `${volume}.unplugged`);
    const unplugged = { targetDir: usbTarget, stagingName: usbStaging };
    assert.deepEqual(await discardInterruptedMigration(unplugged), { settled: false, targetMissing: true });
    await fsp.rename(`${volume}.unplugged`, volume);
    assert.deepEqual(await discardInterruptedMigration(unplugged), { settled: true, removed: true });
    assert.deepEqual(await fsp.readdir(usbTarget), []);

    // 5. 记录不合法，或暂存路径不是普通目录：拒绝清理，不跟随符号链接。
    await assert.rejects(() => discardInterruptedMigration({ targetDir: target2, stagingName: '../escape' }), /不合法/);
    if (process.platform !== 'win32') {
      const linkParent = path.join(root, 'dst-link');
      const outside = path.join(root, 'outside');
      await fsp.mkdir(linkParent);
      await fsp.mkdir(outside);
      await fsp.writeFile(path.join(outside, 'keep.txt'), 'keep');
      const name = `.workstation-migrate-${crypto.randomUUID()}`;
      await fsp.symlink(outside, path.join(linkParent, name));
      await assert.rejects(() => discardInterruptedMigration({ targetDir: linkParent, stagingName: name }), /不是普通目录/);
      assert.equal(await fsp.readFile(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('复制完成后切换失败：副本原样时先记下撤销、先删 .git 再整份撤销，被改动过就整份保留', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-migrate-discard-'));
  const realUnlink = fsp.unlink;
  try {
    const source = path.join(root, 'src');
    await createSourceVault(source);
    const journal = createMigrationJournal({ journalPath: path.join(root, 'app', 'vault-migration.json') });

    // 原样：先把记录改成 discarding，再从 .git 删起，目标目录回到复制前（空），原资料库不受影响。
    const clean = path.join(root, 'dst-clean');
    await fsp.mkdir(clean);
    const first = await migrateVaultContents({ sourceDir: source, targetDir: clean, journal });
    const deleted = [];
    let phaseAtFirstDelete = '';
    fsp.unlink = async file => {
      if (file.startsWith(clean + path.sep)) {
        if (!phaseAtFirstDelete) phaseAtFirstDelete = (await journal.list())[0].phase;
        deleted.push(path.relative(clean, file).split(path.sep).join('/'));
      }
      return realUnlink(file);
    };
    assert.deepEqual(await discardMigratedCopy(first.receipt, { journal }), { removed: true });
    fsp.unlink = realUnlink;
    assert.equal(phaseAtFirstDelete, 'discarding');
    const lastGit = deleted.findLastIndex(file => file.startsWith('.git/'));
    const firstOther = deleted.findIndex(file => !file.startsWith('.git/'));
    assert.ok(lastGit >= 0 && firstOther > lastGit, `.git 要最先删：${deleted.join(', ')}`);
    assert.deepEqual(await fsp.readdir(clean), []);
    assert.equal(await fsp.readFile(path.join(source, 'notes', 'a.md'), 'utf8'), '# A\n');
    await journal.finish();

    // 撤销到一半被杀：留下的是没有 .git 的零散文件，记录停在 discarding（下次启动提醒「不完整」）。
    const halfway = path.join(root, 'dst-halfway');
    await fsp.mkdir(halfway);
    const second = await migrateVaultContents({ sourceDir: source, targetDir: halfway, journal });
    const reachedNotes = deferredSignal();
    fsp.unlink = async file => {
      if (file.startsWith(halfway + path.sep) && !file.includes(`${path.sep}.git${path.sep}`)) {
        reachedNotes.resolve();
        return new Promise(() => {});
      }
      return realUnlink(file);
    };
    discardMigratedCopy(second.receipt, { journal });
    await reachedNotes.promise;
    fsp.unlink = realUnlink;
    assert.equal(fs.existsSync(path.join(halfway, '.git')), false, '删到一半时 .git 已经不在');
    assert.equal(fs.existsSync(path.join(halfway, 'cards', 'deck.md')) || fs.existsSync(path.join(halfway, 'notes', 'a.md')), true);
    assert.equal((await journal.list()).find(record => record.targetDir === path.resolve(halfway)).phase, 'discarding');

    // 新运行时在副本里建了目录、改写或新增了文件：一个都不删，记录阶段也不动，整份保留并说明原因。
    const touches = [
      dir => fsp.mkdir(path.join(dir, '.workstation-local')),
      dir => fsp.appendFile(path.join(dir, 'notes', 'a.md'), 'edited\n'),
      dir => fsp.writeFile(path.join(dir, 'notes', 'new.md'), '# new\n')
    ];
    for (const touch of touches) {
      const dir = await fsp.mkdtemp(path.join(root, 'dst-touched-'));
      const outcome = await migrateVaultContents({ sourceDir: source, targetDir: dir, journal });
      await touch(dir);
      const result = await discardMigratedCopy(outcome.receipt, { journal });
      assert.equal(result.removed, false);
      assert.match(result.reason, /整份保留/);
      assert.equal((await journal.list()).find(record => record.targetDir === path.resolve(dir)).phase, 'published');
      assert.equal(fs.existsSync(path.join(dir, 'cards', 'deck.md')), true);
      assert.match(execFileSync('git', ['-C', dir, 'log', '--oneline', '-1'], { encoding: 'utf8' }), /init/);
      await journal.finish();
    }

    assert.deepEqual(await discardMigratedCopy(null), { removed: false, reason: '缺少这次复制的记录' });
  } finally {
    fsp.unlink = realUnlink;
    await fsp.rm(root, { recursive: true, force: true });
  }
});
