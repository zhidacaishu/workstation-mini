const { execFile } = require('node:child_process');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const { validateRemote } = require('./recovery/git');
const { isGitUnavailableError, resolveGitCommand } = require('./gitBinary');

function stripTrailingNewline(value, platform = process.platform) {
  const text = String(value || '');
  if (platform === 'win32') return text.replace(/\r?\n$/, '');
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

function joinWithoutCollapsing(baseDir, relPath, platform = process.platform) {
  if (path.isAbsolute(relPath)) return relPath;
  if (!baseDir) return relPath;
  // 保留 baseDir 原文（POSIX 下末尾反斜杠是合法目录名字符），仅在缺少当前平台路径分隔符时补充。
  const hasTrailingSep = platform === 'win32'
    ? (baseDir.endsWith('\\') || baseDir.endsWith('/'))
    : baseDir.endsWith('/');
  return hasTrailingSep ? `${baseDir}${relPath}` : `${baseDir}${path.sep}${relPath}`;
}

function normalizePathKey(value, platform = process.platform) {
  const raw = String(value || '');
  if (!raw) return '';
  const resolved = path.resolve(raw);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const run = promisify(execFile);

const ISOLATED_STRIPPED_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_NAMESPACE'
]);
const ISOLATED_STRIPPED_ENV_PATTERN = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/;

function gitBinaryFor(runner) {
  return runner === run ? resolveGitCommand() : 'git';
}

function buildIsolatedEnv(ceiling, extraEnv = {}, sourceEnv = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    // Windows 环境变量名不区分大小写，统一按大写剥离仓库定位与配置重定向变量。
    const upper = key.toUpperCase();
    if (ISOLATED_STRIPPED_ENV_KEYS.has(upper) || ISOLATED_STRIPPED_ENV_PATTERN.test(upper)) continue;
    clean[key] = value;
  }
  return {
    ...clean,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_DISCOVERY_ACROSS_FILESYSTEM: '0',
    GIT_CEILING_DIRECTORIES: ceiling,
    ...extraEnv
  };
}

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

async function execGit(vaultDir, args, { timeoutMs = 8_000, env = {}, runner = run, encoding = 'utf8' } = {}) {
  return runner(gitBinaryFor(runner), ['-C', vaultDir, ...args], {
    encoding,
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
 * 绝不发现资料库工作树，也不继承外部 GIT_DIR / GIT_CONFIG_* 等仓库注入变量，
 * 不信任仓库级 core.sshCommand / credential.helper / insteadOf）。
 */
async function execIsolatedGit(args, { timeoutMs = 20_000, env = {}, runner = run } = {}) {
  const probeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-git-probe-'));
  try {
    const realProbeDir = await fsp.realpath(probeDir).catch(() => probeDir);
    const ceiling = path.dirname(realProbeDir);
    return await runner(gitBinaryFor(runner), args, {
      cwd: realProbeDir,
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: buildIsolatedEnv(ceiling, env)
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
    const [root, vault] = await Promise.all([fsp.realpath(stripTrailingNewline(stdout)), fsp.realpath(vaultDir)]);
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
    hasMultipleFetchUrls: false,
    otherRemotes: [],
    multipleWithoutOrigin: false
  };
  if (!vaultDir) return base;

  try {
    await runner(gitBinaryFor(runner), ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 3_000 });
  } catch (error) {
    if (isGitUnavailableError(error)) return { ...base, gitInstalled: false };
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
  const readRemoteUrls = async (name, extraArgs = []) => {
    try {
      return (await execGit(vaultDir, ['remote', 'get-url', ...extraArgs, '--', name], { timeoutMs: 3_000, runner }))
        .stdout.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    } catch {
      return [];
    }
  };
  for (const name of remoteNames) {
    // 区分可编辑原始配置与 Git 实际解析结果（包含 insteadOf / pushInsteadOf / 多 url 展开）：
    // 原始首条 url 供输入框回显，实际拉取和全部推送地址交由 git remote get-url 解析并脱敏展示。
    const rawFetchUrls = await readConfigAll(`remote.${name}.url`);
    const rawFetch = rawFetchUrls[0] || '';
    const rawPushUrls = await readConfigAll(`remote.${name}.pushurl`);
    const resolvedFetchList = await readRemoteUrls(name, ['--all']);
    const resolvedPushList = await readRemoteUrls(name, ['--push', '--all']);
    const effectiveFetchRaw = resolvedFetchList[0] || rawFetch;
    const effectivePushRaw = resolvedPushList.length
      ? resolvedPushList
      : (rawPushUrls.length ? rawPushUrls : rawFetchUrls);
    const editableSafe = inspectRemoteUrlSafety(rawFetch);
    const fetchSafe = inspectRemoteUrlSafety(effectiveFetchRaw);
    const pushSafeList = effectivePushRaw.map(url => inspectRemoteUrlSafety(url));
    const hasRewriteDifference = Boolean(
      (effectiveFetchRaw && rawFetch && effectiveFetchRaw !== rawFetch)
      || (effectivePushRaw.length === 1 && effectiveFetchRaw && effectivePushRaw[0] !== effectiveFetchRaw)
      || (effectivePushRaw.length === 1 && rawFetch && effectivePushRaw[0] !== rawFetch)
    );
    const entry = {
      name,
      url: editableSafe.safeUrl,
      displayUrl: editableSafe.displayUrl,
      redacted: editableSafe.redacted,
      fetchDisplayUrl: fetchSafe.displayUrl,
      pushUrls: pushSafeList.map(item => item.displayUrl).filter(Boolean),
      hasExplicitPushUrl: rawPushUrls.length > 0 || hasRewriteDifference,
      hasMultipleFetchUrls: rawFetchUrls.length > 1 || resolvedFetchList.length > 1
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
  base.fetchUrl = fetchEntry?.fetchDisplayUrl || fetchEntry?.displayUrl || '';
  base.pushRemote = pushEntry?.name || '';
  base.pushUrls = pushEntry?.pushUrls || [];
  base.hasMultipleFetchUrls = Boolean(fetchEntry?.hasMultipleFetchUrls);
  base.hasCustomPushUrl = Boolean(
    (pushEntry && pushEntry.hasExplicitPushUrl)
    || (fetchEntry && fetchEntry.hasMultipleFetchUrls)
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
    if (isGitUnavailableError(error)) throw new Error('本机未检测到 Git，请先安装 Git。');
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
  const readEffectiveRemoteUrlsStrict = async extraArgs => {
    const { stdout } = await execGit(vaultDir, ['remote', 'get-url', ...extraArgs, '--', targetName], { timeoutMs: 3_000, runner });
    return String(stdout || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean);
  };

  // 写前检查仓库/全局/系统配置中是否存在会改写目标地址的 insteadOf / pushInsteadOf 规则，
  // 命中时在修改 .git/config 之前直接拒绝，绝不留下部分修改后的错误推送目标。
  const detectUrlRewriteBeforeWrite = async candidateUrl => {
    try {
      const { stdout } = await execGit(
        vaultDir,
        ['config', '--null', '--get-regexp', '^url\\..*\\.(insteadOf|pushInsteadOf)$'],
        { timeoutMs: 3_000, runner }
      );
      let bestFetch = { len: 0, base: '' };
      let bestPush = { len: 0, base: '' };
      for (const entry of String(stdout || '').split('\0')) {
        if (!entry) continue;
        const newline = entry.indexOf('\n');
        if (newline <= 0) continue;
        const key = entry.slice(0, newline);
        const prefix = entry.slice(newline + 1);
        if (!prefix || !candidateUrl.startsWith(prefix)) continue;
        const match = /^url\.(.+)\.(insteadOf|pushInsteadOf)$/i.exec(key);
        if (!match) continue;
        const [, base, kind] = match;
        if (kind.toLowerCase() === 'insteadof') {
          if (prefix.length > bestFetch.len) bestFetch = { len: prefix.length, base };
        } else if (prefix.length > bestPush.len) {
          bestPush = { len: prefix.length, base };
        }
      }
      const rewrittenFetch = bestFetch.len > 0 ? bestFetch.base + candidateUrl.slice(bestFetch.len) : candidateUrl;
      const rewrittenPush = bestPush.len > 0 ? bestPush.base + candidateUrl.slice(bestPush.len) : rewrittenFetch;
      if (rewrittenFetch !== candidateUrl || rewrittenPush !== candidateUrl) {
        throw new Error(`远端 ${targetName} 受 Git URL 重写规则（insteadOf / pushInsteadOf）影响，实际拉取或推送目标将偏离 ${candidateUrl}，未修改远端配置。`);
      }
    } catch (error) {
      if (error?.message?.includes('重写规则')) throw error;
      if (Number(error?.code) !== 1) throw error;
    }
  };

  await detectUrlRewriteBeforeWrite(remote);

  let previousUrls = [];
  let previousPushUrls = [];
  const rollbackRemoteConfig = async () => {
    try {
      if (!exists) {
        await removeRemoteCompat(vaultDir, targetName, { timeoutMs: 5_000, runner });
        return { ok: true };
      }
      if (previousUrls.length > 0) {
        await execGit(vaultDir, ['config', '--local', '--replace-all', '--', `remote.${targetName}.url`, previousUrls[0]], { timeoutMs: 5_000, runner });
        for (let i = 1; i < previousUrls.length; i += 1) {
          await execGit(vaultDir, ['config', '--local', '--add', '--', `remote.${targetName}.url`, previousUrls[i]], { timeoutMs: 5_000, runner });
        }
      } else {
        try {
          await execGit(vaultDir, ['config', '--local', '--unset-all', '--', `remote.${targetName}.url`], { timeoutMs: 3_000, runner });
        } catch (unsetError) {
          if (Number(unsetError?.code) !== 5) throw unsetError;
        }
      }
      try {
        await execGit(vaultDir, ['config', '--local', '--unset-all', '--', `remote.${targetName}.pushurl`], { timeoutMs: 3_000, runner });
      } catch (unsetError) {
        if (Number(unsetError?.code) !== 5) throw unsetError;
      }
      for (const pushUrl of previousPushUrls) {
        await execGit(vaultDir, ['config', '--local', '--add', '--', `remote.${targetName}.pushurl`, pushUrl], { timeoutMs: 3_000, runner });
      }
      return { ok: true };
    } catch (rollbackError) {
      return { ok: false, error: rollbackError };
    }
  };
  const rollbackSuffix = rollback => (rollback.ok
    ? '已恢复原配置。'
    : '且自动恢复原配置失败，请在终端检查 .git/config。');

  if (exists) {
    // 写前检查是否存在来自 include.path / 全局配置的远程 url/pushurl，这类配置 --local 无法修改。
    // 使用单结果命令 --git-path config 定位主配置（兼容旧版 Git、linked worktree 及路径内含 LF/末尾反斜杠），
    // 只剥离末尾单次换行后交由文件系统 realpath 解析。
    const resolveLocalMainConfigFile = async () => {
      const rawOut = (await execGit(vaultDir, ['rev-parse', '--git-path', 'config'], { timeoutMs: 3_000, runner })).stdout;
      const rawPath = stripTrailingNewline(rawOut);
      if (!rawPath) throw new Error('无法定位本地 Git 主配置文件');
      const configPath = joinWithoutCollapsing(vaultDir, rawPath);
      return normalizePathKey(await fsp.realpath(configPath));
    };
    const checkExternalConfigEntries = async key => {
      let rawStdout = '';
      try {
        // 使用 --null 输出原始未转义路径与 NUL 分隔的 (scope, origin, value) 三元组，兼容中文路径与特殊字符。
        rawStdout = String((await execGit(vaultDir, ['config', '--null', '--show-origin', '--show-scope', '--get-all', key], { timeoutMs: 3_000, runner })).stdout || '');
      } catch (error) {
        if (Number(error?.code) === 1) return false;
        throw new Error(`无法检查远端 ${targetName} 的外部 Git 配置（${key}），未修改远端配置：${sanitizeGitText(error?.stderr || error?.message || '读取失败')}`);
      }
      if (!rawStdout) return false;
      const body = rawStdout.endsWith('\0') ? rawStdout.slice(0, -1) : rawStdout;
      const fields = body.split('\0');
      if (fields.length % 3 !== 0) {
        throw new Error(`无法解析远端 ${targetName} 的外部 Git 配置输出（${key}），未修改远端配置。`);
      }
      let localMainFile = '';
      try {
        localMainFile = await resolveLocalMainConfigFile();
      } catch (error) {
        throw new Error(`无法定位本地 Git 主配置文件以核对外部规则（${key}），未修改远端配置：${sanitizeGitText(error?.stderr || error?.message || '定位失败')}`);
      }
      if (!localMainFile) {
        throw new Error(`无法定位本地 Git 主配置文件以核对外部规则（${key}），未修改远端配置。`);
      }
      for (let i = 0; i < fields.length; i += 3) {
        const scope = fields[i];
        const origin = fields[i + 1];
        if (scope !== 'local') return true;
        if (!origin || !origin.startsWith('file:')) return true;
        const rawOriginPath = origin.slice(5);
        // 保留原始路径分量（不提前用 path.resolve 折叠符号链接后的 ..），交给文件系统 realpath 真实解析。
        const originPath = joinWithoutCollapsing(vaultDir, rawOriginPath);
        let resolvedOrigin = '';
        try {
          resolvedOrigin = normalizePathKey(await fsp.realpath(originPath));
        } catch (error) {
          throw new Error(`无法解析远端 ${targetName} 配置来源路径（${key}），未修改远端配置：${sanitizeGitText(error?.message || '解析失败')}`);
        }
        if (!resolvedOrigin || resolvedOrigin !== localMainFile) return true;
      }
      return false;
    };
    const [externalUrl, externalPushUrl] = await Promise.all([
      checkExternalConfigEntries(`remote.${targetName}.url`),
      checkExternalConfigEntries(`remote.${targetName}.pushurl`)
    ]);
    if (externalUrl || externalPushUrl) {
      throw new Error(`远端 ${targetName} 包含来自 include.path 或外部 Git 配置文件的规则，无法安全统一修改；请先在终端或对应配置文件中清理后再操作。`);
    }

    const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const readLocalConfigSnapshot = async key => {
      let stdout;
      try {
        // 以原始 Buffer 读取 --null 输出并严格校验 UTF-8：若原配置含非 UTF-8 字节导致字符串参数无法无损回滚，写前即中止。
        ({ stdout } = await execGit(vaultDir, ['config', '--local', '--null', '--get-all', key], {
          timeoutMs: 3_000,
          runner,
          encoding: 'buffer'
        }));
      } catch (error) {
        if (Number(error?.code) === 1) return [];
        const errText = Buffer.isBuffer(error?.stderr)
          ? error.stderr.toString('utf8')
          : (error?.stderr || error?.message || '读取失败');
        throw new Error(`无法读取现有远端配置（${key}），未修改远端配置：${sanitizeGitText(errText)}`);
      }
      const rawBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout || ''), 'utf8');
      if (rawBuf.length === 0) return [];
      const body = rawBuf[rawBuf.length - 1] === 0 ? rawBuf.subarray(0, rawBuf.length - 1) : rawBuf;
      const values = [];
      let start = 0;
      for (let i = 0; i <= body.length; i += 1) {
        if (i === body.length || body[i] === 0) {
          const slice = body.subarray(start, i);
          let decoded;
          try {
            decoded = utf8Strict.decode(slice);
          } catch {
            throw new Error(`远端 ${targetName} 原有配置（${key}）包含非 UTF-8 原始字节，无法安全无损回滚，未修改远端配置；请在终端检查 .git/config。`);
          }
          if (Buffer.compare(Buffer.from(decoded, 'utf8'), slice) !== 0) {
            throw new Error(`远端 ${targetName} 原有配置（${key}）包含无法无损表示的字节，未修改远端配置；请在终端检查 .git/config。`);
          }
          values.push(decoded);
          start = i + 1;
        }
      }
      return values;
    };
    previousUrls = await readLocalConfigSnapshot(`remote.${targetName}.url`);
    previousPushUrls = await readLocalConfigSnapshot(`remote.${targetName}.pushurl`);
    if (previousUrls.length > 1) {
      // git remote set-url 在 remote.<name>.url 有多个值时会直接拒绝，改用 --replace-all 统一替换。
      await execGit(vaultDir, ['config', '--local', '--replace-all', '--', `remote.${targetName}.url`, remote], { timeoutMs: 8_000, runner });
    } else {
      await execGit(vaultDir, ['remote', 'set-url', '--', targetName, remote], { timeoutMs: 8_000, runner });
    }
    // 清掉旧的独立 pushurl；仅忽略 exit code 5（键本就不存在），其他写错立即回滚旧配置。
    try {
      await execGit(vaultDir, ['config', '--local', '--unset-all', `remote.${targetName}.pushurl`], { timeoutMs: 3_000, runner });
    } catch (error) {
      if (Number(error?.code) !== 5) {
        const rollback = await rollbackRemoteConfig();
        throw new Error(`无法清除远端 ${targetName} 原有的独立 pushurl，${rollbackSuffix(rollback)}`);
      }
    }
  } else {
    await execGit(vaultDir, ['remote', 'add', '--', targetName, remote], { timeoutMs: 8_000, runner });
  }

  // 写后严格核对 Git 实际解析的拉取与推送目标：读取失败或非完全一致时回滚旧配置并报告真实回滚结果。
  let effectiveFetch = [];
  let effectivePush = [];
  try {
    [effectiveFetch, effectivePush] = await Promise.all([
      readEffectiveRemoteUrlsStrict(['--all']),
      readEffectiveRemoteUrlsStrict(['--push', '--all'])
    ]);
  } catch {
    const rollback = await rollbackRemoteConfig();
    throw new Error(`无法核对远端 ${targetName} 的生效地址，${rollbackSuffix(rollback)}`);
  }
  const fetchMatches = effectiveFetch.length === 1 && effectiveFetch[0] === remote;
  const pushMatches = effectivePush.length === 1 && effectivePush[0] === remote;
  if (!fetchMatches || !pushMatches) {
    const rollback = await rollbackRemoteConfig();
    throw new Error(`远端 ${targetName} 写入后仍受外部 Git 配置或 URL 重写规则影响（实际拉取/推送目标未完全统一为 ${remote}），${rollbackSuffix(rollback)}`);
  }

  // 仅在写后核对通过且首个拉取地址发生变化（或原先无 url）时，再解除旧上游与旧跟踪引用，
  // 保留「拉取地址未变、仅移除额外推送镜像」时仍有效的分支跟踪配置。
  if (exists && (previousUrls.length === 0 || previousUrls[0] !== remote)) {
    await clearStaleRemoteTracking(vaultDir, targetName, current.branch, { runner });
  }
  return inspectGitRepository(vaultDir, { runner });
}

/**
 * `git remote remove` 在 Git 2.38 之前不经过选项解析：带 `--` 反而报用法错误（退出码 129），
 * 所以先不带 `--`。2.38 起它改用通用选项解析，以 - 开头的名字（只可能是在命令行里建的）
 * 会被当成选项、同样报 129，这时再用 `--` 隔开重试。名字正常时只走第一种。
 */
async function removeRemoteCompat(vaultDir, name, { timeoutMs, runner }) {
  try {
    await execGit(vaultDir, ['remote', 'remove', name], { timeoutMs, runner });
  } catch (error) {
    if (!String(name).startsWith('-') || Number(error?.code) !== 129) throw error;
    await execGit(vaultDir, ['remote', 'remove', '--', name], { timeoutMs, runner });
  }
}

async function removeGitRemote(vaultDir, remoteName = '', { runner = run } = {}) {
  const current = await inspectGitRepository(vaultDir, { runner });
  if (!current.gitInstalled) throw new Error('本机未检测到 Git，请先安装 Git。');
  if (!current.isRepo) throw new Error('当前资料库不是 Git 仓库。');

  const targetName = String(remoteName || '').trim() || current.remoteName;
  if (!targetName || !current.remotes.some(item => item.name === targetName)) {
    throw new Error('没有可移除的 Git 远端。');
  }
  await removeRemoteCompat(vaultDir, targetName, { timeoutMs: 8_000, runner });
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
