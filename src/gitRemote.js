const { execFile } = require('node:child_process');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const { validateRemote } = require('./recovery/git');

function normalizePathKey(value, platform = process.platform) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  const resolved = path.resolve(trimmed);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const run = promisify(execFile);

const AUTH_REQUIRED = /terminal prompts disabled|could not read (?:Username|Password)|Authentication failed|Permission denied \(publickey|Host key verification failed|Too many authentication failures|interactivity|GCM_INTERACTIVE/i;
const REMOTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function validateSyncRemote(value, options = {}) {
  try {
    return validateRemote(value, options);
  } catch (error) {
    const message = String(error?.message || '').replace(/^恢复/, 'Git 同步');
    throw new Error(message || 'Git 远端地址不合法。');
  }
}

/** 识别远端地址中是否可能带有内嵌凭据或查询参数。 */
function inspectRemoteUrlSafety(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) return { safeUrl: '', displayUrl: '', redacted: false };
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) {
    try {
      const parsed = new URL(value);
      const isSsh = parsed.protocol === 'ssh:';
      const hasSecret = Boolean(parsed.password || (!isSsh && parsed.username) || parsed.search || parsed.hash);
      if (hasSecret) {
        const tail = path.posix.basename(parsed.pathname || '') || 'repo';
        return {
          safeUrl: '',
          displayUrl: `${parsed.protocol}//${parsed.host}/…/${tail}（已隐藏凭据）`,
          redacted: true
        };
      }
      return { safeUrl: value, displayUrl: value, redacted: false };
    } catch {
      return { safeUrl: '', displayUrl: '（已隐藏异常远端地址）', redacted: true };
    }
  }
  // SCP 风格 ssh 地址不能包含查询串或凭据冒号密码。
  if (/[?#]/.test(value) || /^[^@:/]+:[^@]+@/.test(value)) {
    return { safeUrl: '', displayUrl: '（已隐藏含凭据远端地址）', redacted: true };
  }
  return { safeUrl: value, displayUrl: value, redacted: false };
}

function sanitizeGitText(value) {
  return String(value || '')
    .replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/\s@]+)@/g, '$1***@')
    .replace(/(\?[^\s'"]+)/g, '?***');
}

async function execGit(vaultDir, args, { timeoutMs = 8_000, env = {}, runner = run } = {}) {
  return runner('git', ['-C', vaultDir, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_OPTIONAL_LOCKS: '0',
      ...env
    }
  });
}

/**
 * 在与任何资料库完全隔离的空目录上下文中运行 Git（仅读取可信全局/系统用户配置，
 * 绝不发现资料库工作树，也不信任仓库级 core.sshCommand / credential.helper / insteadOf）。
 */
async function execIsolatedGit(args, { timeoutMs = 20_000, env = {}, runner = run } = {}) {
  const probeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-git-probe-'));
  try {
    const ceiling = path.dirname(probeDir);
    return await runner('git', args, {
      cwd: probeDir,
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_DISCOVERY_ACROSS_FILESYSTEM: '0',
        GIT_CEILING_DIRECTORIES: ceiling,
        ...env
      }
    });
  } finally {
    await fsp.rm(probeDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function isolatedSshGuardEnv({ runner = run } = {}) {
  if (process.env.GIT_SSH_COMMAND || process.env.GIT_SSH) return {};
  try {
    // 只读全局配置，绝不读资料库本地 .git/config 中的 core.sshCommand。
    const { stdout } = await execIsolatedGit(['config', '--global', '--get', 'core.sshCommand'], { timeoutMs: 3_000, runner });
    if (String(stdout || '').trim()) return {};
  } catch (error) {
    if (error?.code !== 1) return {};
  }
  return { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
}

function classifyRepoProbeError(error) {
  if (error?.killed || error?.code === 'ETIMEDOUT') return 'timeout';
  const detail = String(error?.stderr || error?.message || '');
  if (/dubious ownership|safe\.directory/i.test(detail)) return 'unsafe-ownership';
  if (/permission denied|EACCES|EPERM/i.test(detail)) return 'permission';
  if (/not a git repository/i.test(detail)) return '';
  return 'error';
}

async function probeVaultGitRoot(vaultDir, { runner = run } = {}) {
  try {
    const { stdout } = await execGit(vaultDir, ['rev-parse', '--show-toplevel'], { timeoutMs: 4_000, runner });
    const [root, vault] = await Promise.all([fsp.realpath(stdout.trim()), fsp.realpath(vaultDir)]);
    return { isRepo: normalizePathKey(root) === normalizePathKey(vault), repoError: '' };
  } catch (error) {
    return { isRepo: false, repoError: classifyRepoProbeError(error) };
  }
}

async function inspectGitRepository(vaultDir, { runner = run } = {}) {
  const base = {
    gitInstalled: true,
    isRepo: false,
    repoError: '',
    hasIdentity: false,
    branch: '',
    detachedHead: false,
    upstream: '',
    remotes: [],
    remoteName: '',
    remoteUrl: '',
    remoteDisplayUrl: '',
    remoteUrlRedacted: false,
    fetchRemote: '',
    fetchUrl: '',
    pushRemote: '',
    pushUrls: [],
    hasCustomPushUrl: false,
    otherRemotes: [],
    multipleWithoutOrigin: false
  };
  if (!vaultDir) return base;

  try {
    await runner('git', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 3_000 });
  } catch (error) {
    if (error?.code === 'ENOENT') return { ...base, gitInstalled: false };
    return { ...base, repoError: 'error' };
  }

  const probe = await probeVaultGitRoot(vaultDir, { runner });
  const readConfig = async key => {
    try {
      return (await execGit(vaultDir, ['config', '--get', key], { timeoutMs: 3_000, runner })).stdout.trim();
    } catch {
      return '';
    }
  };
  const readConfigAll = async key => {
    try {
      return (await execGit(vaultDir, ['config', '--get-all', key], { timeoutMs: 3_000, runner }))
        .stdout.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    } catch {
      return [];
    }
  };

  const [userName, userEmail] = await Promise.all([readConfig('user.name'), readConfig('user.email')]);
  base.hasIdentity = Boolean(userName && userEmail);
  base.repoError = probe.repoError;
  if (!probe.isRepo) return base;

  base.isRepo = true;
  try {
    base.branch = (await execGit(vaultDir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeoutMs: 3_000, runner })).stdout.trim();
  } catch {
    base.branch = '';
  }
  if (!base.branch) {
    try {
      await execGit(vaultDir, ['rev-parse', '--verify', 'HEAD'], { timeoutMs: 3_000, runner });
      base.detachedHead = true;
    } catch {
      base.detachedHead = false;
    }
  }
  try {
    base.upstream = (await execGit(vaultDir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { timeoutMs: 3_000, runner })).stdout.trim();
  } catch {
    base.upstream = '';
  }

  let remoteNames = [];
  try {
    const { stdout } = await execGit(vaultDir, ['remote'], { timeoutMs: 3_000, runner });
    remoteNames = stdout.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
  } catch {
    remoteNames = [];
  }

  const remoteMap = new Map();
  const remotes = [];
  for (const name of remoteNames) {
    const rawFetch = await readConfig(`remote.${name}.url`);
    const rawPushUrls = await readConfigAll(`remote.${name}.pushurl`);
    const fetchSafe = inspectRemoteUrlSafety(rawFetch);
    const pushSafeList = (rawPushUrls.length ? rawPushUrls : (rawFetch ? [rawFetch] : []))
      .map(url => inspectRemoteUrlSafety(url));
    const entry = {
      name,
      url: fetchSafe.safeUrl,
      displayUrl: fetchSafe.displayUrl,
      redacted: fetchSafe.redacted,
      pushUrls: pushSafeList.map(item => item.displayUrl).filter(Boolean),
      hasExplicitPushUrl: rawPushUrls.length > 0
    };
    remotes.push(entry);
    remoteMap.set(name, entry);
  }
  base.remotes = remotes;

  // 与 src/sync.js 保持一致的目标解析：先看当前分支上游/配置，再退回到 origin 或唯一远端。
  const branchRemote = base.branch ? await readConfig(`branch.${base.branch}.remote`) : '';
  const branchPushRemote = base.branch ? await readConfig(`branch.${base.branch}.pushRemote`) : '';
  const pushDefault = await readConfig('remote.pushDefault');

  const fallbackRemote = remoteMap.has('origin')
    ? 'origin'
    : remotes.length === 1 ? remotes[0].name : '';

  const effectiveFetchRemote = (branchRemote && remoteMap.has(branchRemote)) ? branchRemote : fallbackRemote;
  const effectivePushRemote = (branchPushRemote && remoteMap.has(branchPushRemote))
    ? branchPushRemote
    : (pushDefault && remoteMap.has(pushDefault))
      ? pushDefault
      : effectiveFetchRemote;

  const editableName = effectiveFetchRemote || fallbackRemote;
  const editable = editableName ? remoteMap.get(editableName) : null;
  if (editable) {
    base.remoteName = editable.name;
    base.remoteUrl = editable.url;
    base.remoteDisplayUrl = editable.displayUrl;
    base.remoteUrlRedacted = editable.redacted;
  } else if (remotes.length > 1) {
    base.multipleWithoutOrigin = true;
  }

  const fetchEntry = effectiveFetchRemote ? remoteMap.get(effectiveFetchRemote) : null;
  const pushEntry = effectivePushRemote ? remoteMap.get(effectivePushRemote) : null;
  base.fetchRemote = fetchEntry?.name || '';
  base.fetchUrl = fetchEntry?.displayUrl || '';
  base.pushRemote = pushEntry?.name || '';
  base.pushUrls = pushEntry?.pushUrls || [];
  base.hasCustomPushUrl = Boolean(
    (pushEntry && pushEntry.hasExplicitPushUrl)
    || (base.pushRemote && base.fetchRemote && base.pushRemote !== base.fetchRemote)
    || (base.pushUrls.length > 1)
    || (base.pushUrls.length === 1 && base.fetchUrl && base.pushUrls[0] !== base.fetchUrl)
  );
  base.otherRemotes = remotes.map(item => item.name).filter(name => name !== base.remoteName);

  return base;
}

async function initGitRepository(vaultDir, { runner = run } = {}) {
  if (!vaultDir) throw new Error('尚未设置资料库目录。');
  const current = await inspectGitRepository(vaultDir, { runner });
  if (!current.gitInstalled) throw new Error('本机未检测到 Git，请先安装 Git。');
  if (current.repoError) throw new Error('当前目录的 Git 状态异常，请先检查权限或安全目录配置。');
  if (current.isRepo) return current;

  try {
    await execGit(vaultDir, ['init', '-b', 'main'], { timeoutMs: 10_000, runner });
  } catch {
    await execGit(vaultDir, ['init'], { timeoutMs: 10_000, runner });
    await execGit(vaultDir, ['symbolic-ref', 'HEAD', 'refs/heads/main'], { timeoutMs: 5_000, runner }).catch(() => {});
  }
  return inspectGitRepository(vaultDir, { runner });
}

async function testGitRemote(_vaultDir, remoteUrl, { runner = run, timeoutMs = 20_000 } = {}) {
  const remote = validateSyncRemote(remoteUrl);
  const env = await isolatedSshGuardEnv({ runner });
  try {
    const { stdout } = await execIsolatedGit(
      [
        '-c', 'protocol.allow=never',
        '-c', 'protocol.https.allow=always',
        '-c', 'protocol.ssh.allow=always',
        '-c', 'http.lowSpeedLimit=1000',
        '-c', 'http.lowSpeedTime=15',
        'ls-remote', '--symref', '--', remote
      ],
      { timeoutMs, env, runner }
    );
    const lines = String(stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const heads = lines.filter(line => /\trefs\/heads\//.test(line));
    const totalRefs = lines.filter(line => !line.startsWith('ref: ')).length;
    const message = totalRefs === 0
      ? '远端可读取（当前为空仓库，尚无分支或标签；推送权限将在同步时验证）。'
      : heads.length === 0
        ? `远端可读取（暂无分支，检测到 ${totalRefs} 个其他引用）。`
        : `远端可读取（检测到 ${heads.length} 个分支；推送权限将在同步时验证）。`;
    return {
      ok: true,
      remote,
      empty: totalRefs === 0,
      headCount: heads.length,
      refCount: totalRefs,
      message
    };
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('本机未检测到 Git，请先安装 Git。');
    if (error?.killed || error?.code === 'ETIMEDOUT') {
      throw new Error('连接远端超时，请检查网络、代理或远端地址。');
    }
    const detail = sanitizeGitText(error?.stderr || error?.message || '').trim();
    if (AUTH_REQUIRED.test(detail)) {
      throw new Error('远端需要登录认证或确认主机指纹。请先在终端完成一次 git 登录 / SSH 密钥配置后再试。');
    }
    if (/not found|does not exist|repository .* not found/i.test(detail)) {
      throw new Error('远端仓库不存在或当前账号无权访问，请核对仓库地址和权限。');
    }
    if (/could not resolve host|unable to access|connection refused|network is unreachable/i.test(detail)) {
      throw new Error('无法连接到远端服务器，请检查网络、代理或远端地址。');
    }
    throw new Error('远端读取失败，请检查地址、网络和本机 Git 凭据配置。');
  }
}

async function clearStaleRemoteTracking(vaultDir, targetName, branch, { runner = run } = {}) {
  if (branch) {
    try {
      const trackedRemote = (await execGit(vaultDir, ['config', '--local', '--get', `branch.${branch}.remote`], { timeoutMs: 3_000, runner })).stdout.trim();
      if (trackedRemote === targetName) {
        await execGit(vaultDir, ['config', '--local', '--unset-all', `branch.${branch}.remote`], { timeoutMs: 3_000, runner }).catch(() => {});
        await execGit(vaultDir, ['config', '--local', '--unset-all', `branch.${branch}.merge`], { timeoutMs: 3_000, runner }).catch(() => {});
      }
    } catch {}
  }
  try {
    const { stdout } = await execGit(vaultDir, ['for-each-ref', '--format=%(refname)', `refs/remotes/${targetName}`], { timeoutMs: 4_000, runner });
    const refs = String(stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    for (const ref of refs) {
      await execGit(vaultDir, ['update-ref', '-d', ref], { timeoutMs: 3_000, runner }).catch(() => {});
    }
  } catch {}
}

async function configureGitRemote(vaultDir, remoteUrl, { remoteName = '', runner = run } = {}) {
  const remote = validateSyncRemote(remoteUrl);
  const current = await inspectGitRepository(vaultDir, { runner });
  if (!current.gitInstalled) throw new Error('本机未检测到 Git，请先安装 Git。');
  if (!current.isRepo) throw new Error('当前资料库还不是 Git 仓库，请先初始化 Git 仓库。');

  const requested = String(remoteName || '').trim();
  if (requested && !REMOTE_NAME_PATTERN.test(requested)) {
    throw new Error('Git 远端名称不合法。');
  }

  const targetName = requested || current.remoteName || 'origin';
  const exists = current.remotes.some(item => item.name === targetName);
  if (exists) {
    let previousUrl = '';
    try {
      previousUrl = (await execGit(vaultDir, ['config', '--local', '--get', `remote.${targetName}.url`], { timeoutMs: 3_000, runner })).stdout.trim();
    } catch {}
    await execGit(vaultDir, ['remote', 'set-url', '--', targetName, remote], { timeoutMs: 8_000, runner });
    // 清掉旧的独立 pushurl，避免界面承诺已改新地址但推送仍发往旧仓库。
    await execGit(vaultDir, ['config', '--local', '--unset-all', `remote.${targetName}.pushurl`], { timeoutMs: 3_000, runner }).catch(() => {});
    // 更换到不同地址时解除旧上游与旧跟踪引用，让同步器重新执行首次关联的共同历史校验。
    if (previousUrl && previousUrl !== remote) {
      await clearStaleRemoteTracking(vaultDir, targetName, current.branch, { runner });
    }
  } else {
    await execGit(vaultDir, ['remote', 'add', '--', targetName, remote], { timeoutMs: 8_000, runner });
  }
  return inspectGitRepository(vaultDir, { runner });
}

async function removeGitRemote(vaultDir, remoteName = '', { runner = run } = {}) {
  const current = await inspectGitRepository(vaultDir, { runner });
  if (!current.gitInstalled) throw new Error('本机未检测到 Git，请先安装 Git。');
  if (!current.isRepo) throw new Error('当前资料库不是 Git 仓库。');

  const targetName = String(remoteName || '').trim() || current.remoteName;
  if (!targetName || !current.remotes.some(item => item.name === targetName)) {
    throw new Error('没有可移除的 Git 远端。');
  }
  await execGit(vaultDir, ['remote', 'remove', '--', targetName], { timeoutMs: 8_000, runner });
  // 清理仓库本地指向已删远端的 pushRemote / pushDefault，避免悬空配置。
  if (current.branch) {
    const pushRemote = await execGit(vaultDir, ['config', '--local', '--get', `branch.${current.branch}.pushRemote`], { timeoutMs: 3_000, runner })
      .then(r => r.stdout.trim()).catch(() => '');
    if (pushRemote === targetName) {
      await execGit(vaultDir, ['config', '--local', '--unset-all', `branch.${current.branch}.pushRemote`], { timeoutMs: 3_000, runner }).catch(() => {});
    }
  }
  const localPushDefault = await execGit(vaultDir, ['config', '--local', '--get', 'remote.pushDefault'], { timeoutMs: 3_000, runner })
    .then(r => r.stdout.trim()).catch(() => '');
  if (localPushDefault === targetName) {
    await execGit(vaultDir, ['config', '--local', '--unset-all', 'remote.pushDefault'], { timeoutMs: 3_000, runner }).catch(() => {});
  }
  return inspectGitRepository(vaultDir, { runner });
}

module.exports = {
  validateSyncRemote,
  inspectRemoteUrlSafety,
  sanitizeGitText,
  inspectGitRepository,
  initGitRepository,
  testGitRemote,
  configureGitRemote,
  removeGitRemote
};
