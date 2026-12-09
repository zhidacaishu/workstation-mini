const fs = require('node:fs');
const path = require('node:path');

const MAC_TOOL_CHAIN_UNAVAILABLE = /xcode-select:\s*(?:note|error):.*(?:no developer tools|unable to get active developer directory)|xcrun:\s*error:\s*(?:invalid active developer path|missing DEVELOPER_DIR path|unable to find utility)|you have not agreed to the Xcode/i;
const MAC_STANDALONE_GIT_PATHS = [
  '/opt/homebrew/bin/git',
  '/usr/local/bin/git'
];
const MAC_TOOLCHAIN_GIT_PATHS = [
  '/Library/Developer/CommandLineTools/usr/bin/git',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
  '/var/db/xcode_select_link/usr/bin/git'
];

function isExecutableFile(target, accessSync = fs.accessSync) {
  if (!target) return false;
  try {
    accessSync(target, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isMacDeveloperToolchainConfigured(env = process.env, accessSync = fs.accessSync) {
  const developerDir = String(env?.DEVELOPER_DIR || '').trim();
  if (developerDir) {
    return isExecutableFile(path.posix.join(developerDir, 'usr', 'bin', 'git'), accessSync);
  }
  return MAC_TOOLCHAIN_GIT_PATHS.some(candidate => isExecutableFile(candidate, accessSync));
}

/**
 * 识别「本机未安装或未就绪 Git」的错误：
 * - 所有平台：`ENOENT`；
 * - macOS：`/usr/bin/git` 总是作为 Apple xcrun stub 存在，未安装 Xcode Command Line Tools
 *   或 `DEVELOPER_DIR` 失效时会返回非零退出码而非 `ENOENT`。
 */
function isGitUnavailableError(error) {
  if (!error) return false;
  if (error.code === 'ENOENT') return true;
  const detail = `${error.stderr || ''}\n${error.message || ''}`;
  return MAC_TOOL_CHAIN_UNAVAILABLE.test(detail);
}

/**
 * 解析可用的 git 可执行路径。
 * macOS 从 Finder / Dock 启动的打包应用默认只有 `/usr/bin:/bin:/usr/sbin:/sbin`：
 * 仅装了 Homebrew Git 而未装 Xcode CLT（或 DEVELOPER_DIR 失效）时，直接执行裸 `git`
 * 会落到 `/usr/bin/git` stub 并报错或触发系统安装弹窗；优先查找可用独立 Git 或有效工具链。
 */
function resolveGitCommand({
  platform = process.platform,
  env = process.env,
  accessSync = fs.accessSync
} = {}) {
  if (platform !== 'darwin') return 'git';

  const pathEntries = String(env?.PATH || '').split(':').filter(Boolean);
  for (const dir of pathEntries) {
    const candidate = path.posix.join(dir, 'git');
    if (path.posix.resolve(candidate) === '/usr/bin/git') {
      if (isMacDeveloperToolchainConfigured(env, accessSync)) return 'git';
      continue;
    }
    if (isExecutableFile(candidate, accessSync)) return candidate;
  }

  for (const candidate of MAC_STANDALONE_GIT_PATHS) {
    if (isExecutableFile(candidate, accessSync)) return candidate;
  }

  // 当显式指定了无效 DEVELOPER_DIR 且本机无独立 Git 时，回退到 /usr/bin/git 让工具链诊断可被捕获。
  if (!String(env?.DEVELOPER_DIR || '').trim()) {
    for (const candidate of MAC_TOOLCHAIN_GIT_PATHS) {
      if (isExecutableFile(candidate, accessSync)) return candidate;
    }
  }

  return 'git';
}

module.exports = {
  isGitUnavailableError,
  resolveGitCommand,
  MAC_TOOL_CHAIN_UNAVAILABLE
};
