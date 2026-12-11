const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const { checkVaultChange, samePhysicalDir, normalizePathKey } = require('./vault-change');
const { isGitUnavailableError, resolveGitCommand } = require('../src/gitBinary');
const { renameExclusive, isHelperAvailable } = require('../src/recovery/rename-exclusive');
const { isVaultTemporary } = require('../src/vault/atomic');
const { recoverInterruptedSaves, moveExclusive } = require('../src/vault/publish-note');
const { MIGRATION_STAGING_PATTERN } = require('./vault-migrate-journal');

const run = promisify(execFile);

const SYSTEM_CLUTTER = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.localized']);
const APPLE_DOUBLE_MAGIC = Buffer.from([0x00, 0x05, 0x16, 0x07]);
const EXCLUDED_ROOT_FILES = new Set([
  'workstation.db',
  'workstation.db-wal',
  'workstation.db-shm',
  'workstation.db-journal',
  'workstation.db-corrupt'
]);
const IGNORED_MAC_DIR_XATTRS = new Set(['com.apple.provenance']);

function inside(parent, child, platform = process.platform) {
  const normalizedParent = normalizePathKey(parent, platform);
  const normalizedChild = normalizePathKey(child, platform);
  if (!normalizedParent || !normalizedChild) return false;
  const relative = path.relative(normalizedParent, normalizedChild);
  return relative === '' || (relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative));
}

/** 结合 dev、ino 与 birthtimeMs 确认目录/文件身份未被替换。 */
function sameIdentity(left, right) {
  const born = value => Number(value?.birthtimeMs) || 0;
  return Boolean(left && right
    && left.dev === right.dev
    && left.ino === right.ino
    && (left.dev !== 0 || left.ino !== 0)
    && (!born(left) || !born(right) || born(left) === born(right)));
}

/**
 * 识别普通文件形式的系统杂项，以及 exFAT / SMB 上仅对应已知系统杂项的 AppleDouble 伴随文件
 * （如 `._.DS_Store`，必须具备 AppleDouble 魔数头）。普通附件的 `._*` 绝不视为杂项。
 */
async function isSystemClutterFile(filePath, name, stat = null) {
  const info = stat || await fsp.lstat(filePath).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile()) return false;
  if (SYSTEM_CLUTTER.has(name)) return true;
  if (!name.startsWith('._') || !SYSTEM_CLUTTER.has(name.slice(2))) return false;
  let handle;
  try {
    handle = await fsp.open(filePath, 'r');
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, 4, 0);
    return bytesRead === 4 && header.equals(APPLE_DOUBLE_MAGIC);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * 只有当目录中除了指定忽略名之外，其余条目全部是普通文件形式的系统杂项时，才视为空目录。
 * 名为 .DS_Store / Thumbs.db 的子目录或符号链接绝不视为空。
 */
async function isDirectoryEmpty(dir, { ignoreEntryName = '' } = {}) {
  const names = await fsp.readdir(dir);
  for (const name of names) {
    if (ignoreEntryName && name === ignoreEntryName) continue;
    if (!(await isSystemClutterFile(path.join(dir, name), name))) return false;
  }
  return true;
}

async function hasLinkedGitFile(dir) {
  try {
    const stat = await fsp.lstat(path.join(dir, '.git'));
    return stat.isFile() || stat.isSymbolicLink();
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

/** 主工作树若关联了附加 worktree（.git/worktrees/*），直接复制会把外部工作树登记带进副本。 */
async function hasAttachedWorktrees(dir) {
  const worktreesDir = path.join(dir, '.git', 'worktrees');
  let stat;
  try {
    stat = await fsp.lstat(worktreesDir);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return true;
  const entries = await fsp.readdir(worktreesDir);
  for (const name of entries) {
    if (!(await isSystemClutterFile(path.join(worktreesDir, name), name))) return true;
  }
  return false;
}

/** 解码 Git alternates 中的 C 转义路径（与 src/recovery/git.js 保持一致）。 */
function decodeAlternatePath(line) {
  if (!line.startsWith('"')) return line;
  if (!/^"(?:[^"\\]|\\(?:[abfnrtv"\\]|[0-3][0-7]{2}))*"$/.test(line)) return null;
  const escapes = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, '\\': 92 };
  const parts = line.slice(1, -1).match(/[^\\]+|\\(?:[0-3][0-7]{2}|.)/g) || [];
  const bytes = parts.map(part => {
    if (!part.startsWith('\\')) return Buffer.from(part);
    return Buffer.from([part.length === 2 ? escapes[part[1]] : parseInt(part.slice(1), 8)]);
  });
  return Buffer.concat(bytes).toString('utf8');
}

/** 检查 .git/objects/info/alternates 是否指向资料库外部（外部共享对象库不能随复制独立迁移）。 */
async function checkSelfContainedObjectStores(vaultDir, gitDir) {
  const root = await fsp.realpath(vaultDir);
  const visited = new Set();
  async function visit(directory) {
    const objects = await fsp.realpath(directory);
    if (!inside(root, objects)) {
      throw new Error('Git 对象库引用了资料库外部路径，无法完整复制迁移。');
    }
    if (visited.has(objects)) return;
    visited.add(objects);
    let contents;
    try {
      contents = await fsp.readFile(path.join(objects, 'info', 'alternates'), 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const line of contents.split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const alternate = decodeAlternatePath(line);
      if (!alternate || path.isAbsolute(alternate)) {
        throw new Error('Git 对象库引用了资料库外部路径，无法完整复制迁移。');
      }
      try {
        await visit(path.resolve(objects, alternate));
      } catch (error) {
        if (error?.code === 'ENOENT') {
          throw new Error('Git 对象库的 alternates 指向不存在的目录，无法完整复制迁移。');
        }
        throw error;
      }
    }
  }
  await visit(path.join(gitDir, 'objects'));
}

async function verifyCopiedGitRepository(candidateDir, { runner = run } = {}) {
  const gitDir = path.join(candidateDir, '.git');
  let gitStat;
  try {
    gitStat = await fsp.lstat(gitDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return { isRepo: false };
    throw error;
  }
  if (!gitStat.isDirectory() || gitStat.isSymbolicLink()) {
    throw new Error('复制出的 .git 不是普通目录，无法验证 Git 仓库完整性。');
  }
  if (await hasAttachedWorktrees(candidateDir)) {
    throw new Error('复制出的 Git 仓库关联了外部 worktree，无法完整迁移。');
  }
  await checkSelfContainedObjectStores(candidateDir, gitDir);

  const gitCmd = runner === run ? resolveGitCommand() : 'git';
  const execOfflineGit = args => runner(gitCmd, ['-C', candidateDir, '-c', 'protocol.ext.allow=never', ...args], {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: ''
    }
  });

  try {
    const insideWorkTree = (await execOfflineGit(['rev-parse', '--is-inside-work-tree'])).stdout.trim();
    if (insideWorkTree !== 'true') throw new Error('复制出的 Git 仓库工作树无效。');
    const [expectedReal, actualGitDir, commonDir] = await Promise.all([
      fsp.realpath(gitDir),
      execOfflineGit(['rev-parse', '--absolute-git-dir']).then(r => fsp.realpath(r.stdout.trim())),
      execOfflineGit(['rev-parse', '--git-common-dir']).then(r => fsp.realpath(path.resolve(candidateDir, r.stdout.trim())))
    ]);
    if (normalizePathKey(expectedReal) !== normalizePathKey(actualGitDir)
      || normalizePathKey(expectedReal) !== normalizePathKey(commonDir)) {
      throw new Error('复制出的 Git 仓库仍指向外部 Git 目录，无法完整迁移。');
    }
    await execOfflineGit(['fsck', '--connectivity-only', '--no-dangling']);
    const missing = await execOfflineGit([
      'rev-list', '--all', '--reflog', '--indexed-objects', '--objects', '--quiet', '--missing=print'
    ]);
    if (/^\?/m.test(String(missing.stdout || ''))) {
      throw new Error('原资料库是部分克隆或缺少 Git 对象，无法完整复制迁移。');
    }
  } catch (error) {
    // 若系统未安装 Git（或 macOS Xcode CLT stub 不可用），仅依赖已通过的本地目录与 alternates 检查，不阻断纯文件迁移。
    if (isGitUnavailableError(error)) return { isRepo: true, gitChecked: false };
    throw new Error(error.message?.startsWith('复制出') || error.message?.startsWith('原资料库')
      ? error.message
      : '复制出的 Git 仓库完整性校验未通过，未切换资料库。');
  }
  return { isRepo: true, gitChecked: true };
}

async function inspectVaultChange({
  previousVaultDir = '',
  nextVaultDir = '',
  pickedDirs = new Set()
} = {}) {
  const previous = String(previousVaultDir || '').trim();
  const next = String(nextVaultDir || '').trim();
  if (!next || !path.isAbsolute(next)) {
    throw new Error('资料库必须是绝对路径。');
  }
  await checkVaultChange({ previousVaultDir: previous, nextVaultDir: next, pickedDirs });
  if (await samePhysicalDir(previous, next)) {
    return {
      changed: false,
      previousVaultDir: previous,
      nextVaultDir: next,
      sourceExists: Boolean(previous),
      targetEmpty: false,
      overlapping: false,
      isLinkedWorktree: false,
      gitIncomplete: false,
      canMigrate: false
    };
  }

  // 原目录不可访问或无权限时，只取消「复制」资格，绝不阻塞独立验证后的「仅切换」。
  let sourceExists = false;
  let sourceReal = '';
  if (previous) {
    try {
      const stat = await fsp.stat(previous);
      if (stat.isDirectory()) {
        sourceReal = await fsp.realpath(previous);
        sourceExists = true;
      }
    } catch {
      sourceExists = false;
    }
  }

  let overlapping = false;
  if (sourceExists) {
    const targetReal = await fsp.realpath(next);
    if (normalizePathKey(sourceReal) === normalizePathKey(targetReal)) {
      return {
        changed: false,
        previousVaultDir: previous,
        nextVaultDir: next,
        sourceExists: true,
        targetEmpty: false,
        overlapping: false,
        isLinkedWorktree: false,
        gitIncomplete: false,
        canMigrate: false
      };
    }
    overlapping = inside(sourceReal, targetReal) || inside(targetReal, sourceReal);
  }

  const targetEmpty = await isDirectoryEmpty(next);
  let isLinkedWorktree = false;
  let gitIncomplete = false;
  if (sourceExists) {
    try {
      isLinkedWorktree = (await hasLinkedGitFile(previous)) || (await hasAttachedWorktrees(previous));
      if (!isLinkedWorktree) {
        const gitPath = path.join(previous, '.git');
        const gitStat = await fsp.lstat(gitPath).catch(() => null);
        if (gitStat?.isDirectory()) {
          await checkSelfContainedObjectStores(previous, gitPath);
        }
      }
    } catch {
      gitIncomplete = true;
    }
  }
  const canMigrate = Boolean(sourceExists && targetEmpty && !overlapping && !isLinkedWorktree && !gitIncomplete);

  return {
    changed: true,
    previousVaultDir: previous,
    nextVaultDir: next,
    sourceExists,
    targetEmpty,
    overlapping,
    isLinkedWorktree,
    gitIncomplete,
    canMigrate
  };
}

/** 清理已证明归属本次操作的独占暂存目录；失败时不吞错。 */
async function removeOwnedEntry(target, expectedIdentity) {
  let current;
  try {
    current = await fsp.lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  if (expectedIdentity && !sameIdentity(current, expectedIdentity)) {
    throw new Error(`路径身份已变化，拒绝清理：${path.basename(target)}`);
  }
  try {
    await fsp.rm(target, { recursive: true, force: true });
    return;
  } catch (error) {
    if (error?.code === 'ENOENT') return;
  }
  // Windows 上 .git/objects/pack 常带只读属性，逐层去掉只读位后再删。
  const stack = [target];
  while (stack.length) {
    const item = stack.pop();
    let stat;
    try { stat = await fsp.lstat(item); } catch { continue; }
    if (stat.isDirectory()) {
      await fsp.chmod(item, 0o700).catch(() => {});
      const entries = await fsp.readdir(item).catch(() => []);
      for (const name of entries) stack.push(path.join(item, name));
    } else if (!stat.isSymbolicLink()) {
      await fsp.chmod(item, 0o600).catch(() => {});
    }
  }
  await fsp.rm(target, { recursive: true, force: true });
}

function isGitInternalPath(relative) {
  return relative === '.git' || relative.startsWith('.git/');
}

async function listSignificantNames(dir, { atRoot = false } = {}) {
  const names = await fsp.readdir(dir);
  const kept = [];
  for (const name of names) {
    if (atRoot && name === '.git') continue;
    const full = path.join(dir, name);
    const stat = await fsp.lstat(full).catch(() => null);
    if (!stat) continue;
    if (stat.isFile()) {
      if (atRoot && EXCLUDED_ROOT_FILES.has(name)) continue;
      if (await isSystemClutterFile(full, name, stat)) continue;
      if (isVaultTemporary(name)) continue;
    }
    kept.push(name);
  }
  kept.sort();
  return kept;
}

async function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function resourceForkSize(filePath) {
  if (process.platform !== 'darwin') return 0;
  const stat = await fsp.lstat(`${filePath}/..namedfork/rsrc`).catch(() => null);
  return stat && stat.isFile() ? stat.size : 0;
}

/** 仅按 macOS /usr/bin/xattr 实际使用的单个 LF 分隔属性名，原样保留空格、CR 等合法字符；遇到空段或过滤前重复名（说明属性名自身含 LF）时返回 null（失败关闭）。 */
function parseMacXattrNames(listOut) {
  const text = String(listOut || '');
  if (!text) return [];
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const names = body.split('\n');
  if (names.some(name => name.length === 0)) return null;
  if (new Set(names).size !== names.length) return null;
  return names.filter(name => !IGNORED_MAC_DIR_XATTRS.has(name));
}

/** macOS 读取文件或目录的非系统扩展属性摘要（不跟随符号链接，跳过 provenance），用于校验并发修改与保护回滚。 */
async function macXattrDigest(targetPath, { xattrRunner = run } = {}) {
  if (process.platform !== 'darwin') return '';
  try {
    const listOut = (await xattrRunner('/usr/bin/xattr', ['-s', targetPath], {
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024
    })).stdout;
    const parsed = parseMacXattrNames(listOut);
    if (parsed === null) return null;
    const attrs = parsed.sort();
    if (attrs.length === 0) return '';
    const hash = crypto.createHash('sha256');
    for (const attr of attrs) {
      const hex = (await xattrRunner('/usr/bin/xattr', ['-p', '-x', '-s', attr, targetPath], {
        encoding: 'utf8',
        windowsHide: true,
        shell: false,
        timeout: 15_000,
        maxBuffer: 8 * 1024 * 1024
      })).stdout.replace(/\s+/g, '');
      hash.update(attr).update('\0').update(hex).update('\0');
    }
    return hash.digest('hex');
  } catch {
    return null;
  }
}

/** macOS 复制目录上的自定义扩展属性（如访达标签），不跟随符号链接并跳过系统自动维护的 provenance；枚举失败时传播错误防止静默丢属性。 */
async function copyMacDirectoryXattrs(sourceDir, targetDir, { xattrRunner = run } = {}) {
  if (process.platform !== 'darwin') return;
  const listOut = (await xattrRunner('/usr/bin/xattr', ['-s', sourceDir], {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: 15_000,
    maxBuffer: 2 * 1024 * 1024
  })).stdout;
  const attrs = parseMacXattrNames(listOut);
  if (attrs === null) {
    throw new Error('目录包含无法安全按行解析的扩展属性名，已中止迁移。');
  }
  for (const attr of attrs) {
    const hex = (await xattrRunner('/usr/bin/xattr', ['-p', '-x', '-s', attr, sourceDir], {
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024
    })).stdout.replace(/\s+/g, '');
    await xattrRunner('/usr/bin/xattr', ['-w', '-x', '-s', attr, hex, targetDir], {
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      timeout: 15_000
    });
  }
}

async function copyRegularFile(sourcePath, targetPath, { relative, stat }) {
  const preserveMacMetadata = process.platform === 'darwin' && !isGitInternalPath(relative);
  if (!preserveMacMetadata) {
    await fsp.copyFile(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
    await fsp.utimes(targetPath, stat.atime, stat.mtime).catch(() => {});
    if (process.platform !== 'win32') {
      await fsp.chmod(targetPath, stat.mode & 0o777).catch(() => {});
    }
    return;
  }

  // macOS 上使用 /bin/cp -nP 复制用户文件：完整保留数据叉、资源叉与扩展属性，
  // 不跟随符号链接；同时先显式检查目标路径是否已存在（兼容 macOS 13 及更早版本 cp -n 跳过时退出码为 0 的差异，
  // 防止从大小写敏感卷迁往大小写不敏感 APFS 卷时静默漏文件）。
  const existingTarget = await fsp.lstat(targetPath).catch(e => (e?.code === 'ENOENT' ? null : Promise.reject(e)));
  if (existingTarget) {
    throw new Error(`目标卷存在大小写或路径冲突，已中止迁移：${relative}`);
  }
  const sourceRsrcSize = await resourceForkSize(sourcePath);
  await run('/bin/cp', ['-nP', '--', sourcePath, targetPath], {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    maxBuffer: 2 * 1024 * 1024
  });
  const copiedStat = await fsp.lstat(targetPath);
  if (copiedStat.isSymbolicLink() || !copiedStat.isFile()) {
    throw new Error(`复制期间文件类型异常，已中止迁移：${relative}`);
  }
  if (sourceRsrcSize > 0) {
    const copiedRsrcSize = await resourceForkSize(targetPath);
    if (copiedRsrcSize !== sourceRsrcSize) {
      throw new Error(`目标卷无法保留 macOS 资源叉元数据，已中止迁移：${relative}`);
    }
  }
  await fsp.utimes(targetPath, stat.atime, stat.mtime).catch(() => {});
  await fsp.chmod(targetPath, stat.mode & 0o777).catch(() => {});
}

/** 采集即将发布的顶层条目及其全部子项的身份、时间（含纳秒级 ctimeNs）与内容校验清单，回滚时只删除未被修改的归属项。 */
async function collectOwnedManifest(rootPath, rootRelative) {
  const items = [];
  async function visit(currentPath, relative) {
    const stat = await fsp.lstat(currentPath);
    const isDir = stat.isDirectory() && !stat.isSymbolicLink();
    if (isDir) {
      const xattrDigest = process.platform === 'darwin' ? await macXattrDigest(currentPath) : '';
      items.push({ relative, isDir: true, identity: stat, mode: stat.mode & 0o777, xattrDigest });
      const names = await fsp.readdir(currentPath);
      for (const name of names) {
        await visit(path.join(currentPath, name), `${relative}/${name}`);
      }
    } else {
      const bigStat = await fsp.lstat(currentPath, { bigint: true });
      const sha256 = stat.isFile() ? await hashFileSha256(currentPath) : '';
      const isTopFile = currentPath === rootPath && stat.isFile();
      const entry = {
        relative,
        isDir: false,
        identity: stat,
        mode: stat.mode & 0o7777,
        uid: stat.uid,
        gid: stat.gid,
        size: stat.size,
        mtimeNs: bigStat.mtimeNs,
        ctimeNs: bigStat.ctimeNs,
        sha256
      };
      // 顶层普通文件在独占发布/硬链接后会刷新 ctimeNs：额外记录扩展属性摘要与资源叉大小，
      // 防止发布间隙的外部元数据修改被误登记为迁移自身的 ctimeNs 刷新。
      if (isTopFile && process.platform === 'darwin') {
        entry.xattrDigest = await macXattrDigest(currentPath);
        entry.rsrcSize = await resourceForkSize(currentPath);
      }
      items.push(entry);
    }
  }
  await visit(rootPath, rootRelative);
  return items;
}

/** 核验目录根路径本身（lstat）与实际指向目录（stat）均与初始身份一致；任一基线缺失即失败关闭。 */
async function verifyTargetRootUnchanged(targetPath, expectedLstat, expectedRealStat) {
  if (!expectedLstat || !expectedRealStat) return false;
  const [curLstat, curRealStat] = await Promise.all([
    fsp.lstat(targetPath).catch(() => null),
    fsp.stat(targetPath).catch(() => null)
  ]);
  if (!curLstat || !curRealStat || !curRealStat.isDirectory()) return false;
  if (curLstat.isSymbolicLink() !== expectedLstat.isSymbolicLink() || !sameIdentity(curLstat, expectedLstat)) {
    return false;
  }
  if (!sameIdentity(curRealStat, expectedRealStat)) {
    return false;
  }
  return true;
}

/**
 * 逐项回滚已发布的条目：
 * - 先核对目标根目录及各级祖先目录身份，根目录或任一祖先被替换时停止并保留整棵子树；
 * - 文件仅在身份、大小、修改时间、ctimeNs（及 macOS 顶层文件扩展属性）与内容哈希均一致时才 unlink；
 * - 目录仅用 rmdir 删除空目录，绝不 recursive rm，确保其他程序写入的外来文件完好无损。
 */
async function rollbackPublishedEntry(targetRoot, entry, {
  expectedRootLstat = null,
  expectedRootRealStat = null,
  platform = process.platform,
  openFn = fsp.open,
  unlinkFn = fsp.unlink,
  rmdirFn = fsp.rmdir
} = {}) {
  const preserved = [];
  const dirIdentities = new Map(entry.manifest.filter(item => item.isDir).map(item => [item.relative, item.identity]));
  const compromisedDirs = new Set();

  const verifyOwnedAncestors = async relative => {
    if (!(await verifyTargetRootUnchanged(targetRoot, expectedRootLstat, expectedRootRealStat))) {
      return { ok: false, reason: '目标根目录身份已变化，已保留' };
    }
    const parts = relative.split('/');
    if (parts.length <= 1) return { ok: true };
    for (let depth = 1; depth < parts.length; depth += 1) {
      const ancRel = parts.slice(0, depth).join('/');
      if (compromisedDirs.has(ancRel)) {
        return { ok: false, reason: `上级目录 ${ancRel} 身份已变化，已保留` };
      }
      const expected = dirIdentities.get(ancRel);
      if (!expected) continue;
      const ancPath = path.join(targetRoot, ...parts.slice(0, depth));
      let ancStat;
      try {
        ancStat = await fsp.lstat(ancPath);
      } catch (error) {
        if (error?.code === 'ENOENT') return { missing: true };
        compromisedDirs.add(ancRel);
        return { ok: false, reason: `上级目录 ${ancRel} 无法校验（${error.message}），已保留` };
      }
      if (ancStat.isSymbolicLink() || !ancStat.isDirectory() || !sameIdentity(ancStat, expected)) {
        compromisedDirs.add(ancRel);
        return { ok: false, reason: `上级目录 ${ancRel} 身份已变化，已保留` };
      }
    }
    return { ok: true };
  };

  const ensureOwnedParentWritable = async relative => {
    const slash = relative.lastIndexOf('/');
    if (slash <= 0) return true;
    const ancCheck = await verifyOwnedAncestors(relative);
    if (!ancCheck.ok) return false;
    if (platform === 'win32') return true;
    const parentRel = relative.slice(0, slash);
    const expected = dirIdentities.get(parentRel);
    if (!expected) return false;
    const parentPath = path.join(targetRoot, ...parentRel.split('/'));
    const flags = fs.constants.O_RDONLY
      | (fs.constants.O_DIRECTORY || 0)
      | (fs.constants.O_NOFOLLOW || 0);
    let handle;
    try {
      handle = await openFn(parentPath, flags);
      const fdStat = await handle.stat();
      if (!fdStat.isDirectory() || !sameIdentity(fdStat, expected)) {
        compromisedDirs.add(parentRel);
        return false;
      }
      await handle.chmod(0o700);
      return true;
    } catch {
      return false;
    } finally {
      await handle?.close().catch(() => {});
    }
  };

  const verifyUnchangedDir = async (itemPath, item) => {
    const ancCheck = await verifyOwnedAncestors(item.relative);
    if (ancCheck.missing) return { missing: true };
    if (!ancCheck.ok) return ancCheck;
    if (compromisedDirs.has(item.relative)) {
      return { ok: false, reason: '路径身份已变化，已保留' };
    }
    let stat;
    try {
      stat = await fsp.lstat(itemPath);
    } catch (error) {
      if (error?.code === 'ENOENT') return { missing: true };
      return { ok: false, reason: error.message };
    }
    if (stat.isSymbolicLink() || !stat.isDirectory() || !sameIdentity(stat, item.identity)) {
      compromisedDirs.add(item.relative);
      return { ok: false, reason: '路径身份已变化，已保留' };
    }
    if (process.platform === 'darwin') {
      const currentDirXattr = await macXattrDigest(itemPath);
      if (item.xattrDigest === null || currentDirXattr === null || currentDirXattr !== item.xattrDigest) {
        return { ok: false, reason: '目录扩展属性已被外部修改，已保留' };
      }
    }
    return { ok: true };
  };

  const verifyUnchangedFile = async (itemPath, item, { expectedCtimeNs = item.ctimeNs } = {}) => {
    const ancCheck = await verifyOwnedAncestors(item.relative);
    if (ancCheck.missing) return { missing: true };
    if (!ancCheck.ok) return ancCheck;
    let stat;
    try {
      stat = await fsp.lstat(itemPath);
    } catch (error) {
      if (error?.code === 'ENOENT') return { missing: true };
      return { ok: false, reason: error.message };
    }
    if (stat.isSymbolicLink() || !sameIdentity(stat, item.identity)) {
      return { ok: false, reason: '路径身份已变化，已保留' };
    }
    const statBig = await fsp.lstat(itemPath, { bigint: true }).catch(() => null);
    if (!stat.isFile() || !statBig || stat.size !== item.size || statBig.mtimeNs !== item.mtimeNs
      || statBig.ctimeNs !== expectedCtimeNs) {
      return { ok: false, reason: '内容或扩展属性已被外部修改，已保留' };
    }
    if (process.platform === 'darwin' && item.xattrDigest !== undefined) {
      const currentXattr = await macXattrDigest(itemPath);
      const currentRsrcSize = await resourceForkSize(itemPath);
      if (item.xattrDigest === null || currentXattr === null || currentXattr !== item.xattrDigest || currentRsrcSize !== item.rsrcSize) {
        return { ok: false, reason: '内容或扩展属性已被外部修改，已保留' };
      }
    }
    let currentHash;
    try {
      currentHash = await hashFileSha256(itemPath);
    } catch (error) {
      if (error?.code === 'ENOENT') return { missing: true };
      return { ok: false, reason: '无法校验内容，已保留' };
    }
    if (currentHash !== item.sha256) {
      return { ok: false, reason: '内容已被外部修改，已保留' };
    }
    // 哈希结束后、删除前再次复核祖先、身份与纳秒级时间戳，避免在计算哈希期间被写入扩展属性或替换。
    const afterAncCheck = await verifyOwnedAncestors(item.relative);
    if (afterAncCheck.missing) return { missing: true };
    if (!afterAncCheck.ok) return afterAncCheck;
    const [afterHash, afterHashBig] = await Promise.all([
      fsp.lstat(itemPath).catch(() => null),
      fsp.lstat(itemPath, { bigint: true }).catch(() => null)
    ]);
    if (!afterHash || !afterHashBig || afterHash.isSymbolicLink() || !sameIdentity(afterHash, item.identity)
      || !afterHash.isFile() || afterHash.size !== item.size
      || afterHashBig.mtimeNs !== item.mtimeNs || afterHashBig.ctimeNs !== expectedCtimeNs) {
      return { ok: false, reason: '校验期间内容或扩展属性发生变化，已保留' };
    }
    return { ok: true };
  };

  for (let i = entry.manifest.length - 1; i >= 0; i -= 1) {
    const item = entry.manifest[i];
    const itemPath = path.join(targetRoot, ...item.relative.split('/'));
    if (item.isDir) {
      const check = await verifyUnchangedDir(itemPath, item);
      if (check.missing) continue;
      if (!check.ok) {
        preserved.push(`${item.relative}（${check.reason}）`);
        continue;
      }
      try {
        await rmdirFn(itemPath);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST') {
          preserved.push(`${item.relative}（目录中存在外部新增文件，已保留）`);
          continue;
        }
        await ensureOwnedParentWritable(item.relative);
        // 绝不对目录路径直接调用 path-based chmod（避免对象替换窗口）：POSIX 通过已校验目录句柄解锁父目录，
        // Windows 若因只读属性仍无法 rmdir，则安全保留并报告残留。
        const retryCheck = await verifyUnchangedDir(itemPath, item);
        if (retryCheck.missing) continue;
        if (!retryCheck.ok) {
          preserved.push(`${item.relative}（${retryCheck.reason}）`);
          continue;
        }
        try {
          await rmdirFn(itemPath);
        } catch (retryError) {
          if (retryError?.code === 'ENOENT') continue;
          const detail = retryError?.code === 'ENOTEMPTY' || retryError?.code === 'EEXIST'
            ? '目录中存在外部新增文件，已保留'
            : retryError.message;
          preserved.push(`${item.relative}（${detail}）`);
        }
      }
    } else {
      const check = await verifyUnchangedFile(itemPath, item, { expectedCtimeNs: item.ctimeNs });
      if (check.missing) continue;
      if (!check.ok) {
        preserved.push(`${item.relative}（${check.reason}）`);
        continue;
      }
      try {
        await unlinkFn(itemPath);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        // Windows 下修改文件属性会刷新 ctimeNs 且无法与外部 ACL/元数据并发修改可靠区分：
        // 首次 unlink 失败时不修改权限、不放松原始 ctimeNs 基准，安全保留并报告残留。
        if (platform === 'win32') {
          preserved.push(`${item.relative}（${error.message}，已保留）`);
          continue;
        }
        await ensureOwnedParentWritable(item.relative);
        // POSIX 仅通过 O_NOFOLLOW 目录句柄解锁父目录，不改动文件自身 mode/ctimeNs；重试前严格复核全部基线。
        const retryCheck = await verifyUnchangedFile(itemPath, item, { expectedCtimeNs: item.ctimeNs });
        if (retryCheck.missing) continue;
        if (!retryCheck.ok) {
          preserved.push(`${item.relative}（${retryCheck.reason}）`);
          continue;
        }
        try {
          await unlinkFn(itemPath);
        } catch (retryError) {
          if (retryError?.code === 'ENOENT') continue;
          preserved.push(`${item.relative}（${retryError.message}）`);
        }
      }
    }
  }
  if (preserved.length > 0) {
    throw new Error(preserved.join('；'));
  }
}

const WINDOWS_NO_LINK_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EINVAL', 'ENOSYS', 'EMLINK']);

/**
 * 严格使用内核独占语义将暂存项发布到目标，不存在任何会静默覆盖已有文件或空目录的回退路径。
 */
async function publishEntryExclusively(from, to, {
  name,
  isDirectory,
  platform = process.platform,
  linkFn = fsp.link,
  unlinkFn = fsp.unlink,
  moveFileExclusive = moveExclusive,
  onPublished = null
} = {}) {
  const existsError = () => new Error(`目标目录已存在同名项（${name}），已中止迁移，原内容保持不变。`);
  const unsupportedError = () => new Error(`当前文件系统或环境不支持独占发布（${name}），已中止迁移，原目标内容保持不变。`);

  const linkAndUnlink = async allowFallbackToMove => {
    let linked = false;
    try {
      await linkFn(from, to);
      linked = true;
    } catch (error) {
      if (error?.code === 'EEXIST') throw existsError();
      if (WINDOWS_NO_LINK_CODES.has(error?.code)) {
        if (allowFallbackToMove) return false;
        throw unsupportedError();
      }
      throw error;
    }
    if (linked) {
      // 目标路径已对外可见：先登记发布（或清理目标）再删除暂存名，防止 unlink 遇 EBUSY 留下孤立残留。
      if (typeof onPublished === 'function') await onPublished();
      try {
        await unlinkFn(from);
      } catch (unlinkError) {
        if (typeof onPublished !== 'function') {
          await unlinkFn(to).catch(() => {});
        }
        throw unlinkError;
      }
      return true;
    }
    return false;
  };

  if (platform === 'win32') {
    if (!isDirectory) {
      if (await linkAndUnlink(true)) return;
      // Windows exFAT / FAT32 等不支持硬链接的卷，复用项目已有的 [IO.File]::Move 独占移动。
      try {
        await moveFileExclusive(from, to);
        return;
      } catch (error) {
        if (error?.code === 'EEXIST') throw existsError();
        throw unsupportedError();
      }
    }
    try {
      await renameExclusive(from, to);
      return;
    } catch (error) {
      if (error?.code === 'destination-exists') throw existsError();
      throw error;
    }
  }

  if (isHelperAvailable()) {
    try {
      await renameExclusive(from, to);
      return;
    } catch (error) {
      if (error?.code === 'destination-exists') throw existsError();
      const existing = await fsp.lstat(to).catch(e => (e?.code === 'ENOENT' ? null : Promise.reject(e)));
      if (existing) throw existsError();
      throw error;
    }
  }

  if (!isDirectory) {
    await linkAndUnlink(false);
    return;
  }
  throw unsupportedError();
}

/** 通过 O_NOFOLLOW | O_DIRECTORY 句柄核验目录身份后再 fchmod，防止修改被外部替换或符号链接指向的目录。 */
async function restoreDirectoryModeSafely(finalPath, expectedIdentity, mode, relative) {
  let preStat;
  try {
    preStat = await fsp.lstat(finalPath);
  } catch {
    throw new Error(`发布期间目录已消失，无法恢复权限：${relative}`);
  }
  if (preStat.isSymbolicLink() || !preStat.isDirectory() || !sameIdentity(preStat, expectedIdentity)) {
    throw new Error(`发布期间目标目录已被外部替换，已中止权限恢复：${relative}`);
  }
  const flags = fs.constants.O_RDONLY
    | (fs.constants.O_DIRECTORY || 0)
    | (fs.constants.O_NOFOLLOW || 0);
  let handle;
  try {
    handle = await fsp.open(finalPath, flags);
    const fdStat = await handle.stat();
    if (!fdStat.isDirectory() || !sameIdentity(fdStat, expectedIdentity)) {
      throw new Error(`发布期间目标目录已被外部替换，已中止权限恢复：${relative}`);
    }
    await handle.chmod(mode).catch(() => {});
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * 将原资料库完整复制到空目标目录：
 * 1. 先在目标内创建本次独占暂存目录，完成复制、Git 离线完整性检查与离线保存恢复；
 * 2. 校验源/目标目录身份与全部复制过的用户目录/文件均未在复制与发布期间增删改，且目标仍为空；
 * 3. 再用内核独占改名将暂存目录中的顶层项逐一移入目标、移除空暂存目录，并用已校验句柄恢复目录权限；
 * 4. 任何阶段失败按清单（身份 + 内容哈希）逐项回滚，绝不删除目标原有或外部新写入/修改的任何文件。
 */
async function migrateVaultContents({
  sourceDir,
  targetDir,
  logger = console,
  runner = run,
  xattrRunner = run,
  publishEntry = publishEntryExclusively,
  rollbackUnlinkFn = fsp.unlink,
  rollbackRmdirFn = fsp.rmdir,
  journal = null,
  beforePublish,
  beforePublishEntry,
  beforeRestoreModes
} = {}) {
  const source = String(sourceDir || '').trim();
  const target = String(targetDir || '').trim();
  if (!source || !target) throw new Error('迁移资料库需要有效的源目录和目标目录。');

  const [sourceStat, targetStat, sourceRealStat, targetRealStat] = await Promise.all([
    fsp.lstat(source).catch(() => null),
    fsp.lstat(target).catch(() => null),
    fsp.stat(source).catch(() => null),
    fsp.stat(target).catch(() => null)
  ]);
  if (!sourceStat || !sourceRealStat?.isDirectory()) throw new Error(`原资料库目录不存在：${source}`);
  if (!targetStat || !targetRealStat?.isDirectory()) throw new Error(`目标资料库目录不存在：${target}`);

  const [sourceReal, targetReal] = await Promise.all([fsp.realpath(source), fsp.realpath(target)]);
  if (inside(sourceReal, targetReal) || inside(targetReal, sourceReal)) {
    throw new Error('不能把资料库复制到原目录内部或上级目录。');
  }
  if (!(await isDirectoryEmpty(target))) {
    throw new Error('目标目录不为空，无法自动复制迁移；请先选择一个空目录，或选择「仅切换」。');
  }
  if (await hasLinkedGitFile(source)) {
    throw new Error('当前资料库是 Git linked worktree，无法直接复制迁移；请手动移动工作树或重新克隆。');
  }
  if (await hasAttachedWorktrees(source)) {
    throw new Error('当前资料库关联了其他 Git worktree，无法直接复制迁移；请先移除附加 worktree 或手动迁移。');
  }

  const stagingName = `.workstation-migrate-${crypto.randomUUID()}`;
  const stagingDir = path.join(target, stagingName);
  // 先记日志再建暂存目录：进程在复制途中被杀时，下次启动凭日志删掉它（见 vault-migrate-journal.js）。
  await journal?.begin({ sourceDir: source, targetDir: target, stagingName });
  try {
    await fsp.mkdir(stagingDir, { mode: 0o700 });
  } catch (error) {
    await journal?.finish().catch(() => {});
    throw error;
  }
  const stagingIdentity = await fsp.lstat(stagingDir);
  let result;

  let copied = 0;
  const dirModes = [];
  const fileSnapshots = [];
  const dirSnapshots = [];
  const published = [];

  async function walk(from, relative, { dirIdentity = null, dirXattrDigest = '' } = {}) {
    const entries = await fsp.readdir(from, { withFileTypes: true });
    const trackDir = !isGitInternalPath(relative);
    const trackedEntries = trackDir ? [] : null;
    for (const entry of entries) {
      const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const sourcePath = path.join(from, entry.name);
      // 始终以 lstat 判定真实类型：避免把 Windows 云盘占位文件误判为符号链接，同时拒绝真链接和非常规项。
      const stat = await fsp.lstat(sourcePath);
      if (stat.isSymbolicLink()) {
        throw new Error(`资料库包含符号链接，未复制：${nextRelative}`);
      }
      if (stat.isFile()) {
        if (!relative && EXCLUDED_ROOT_FILES.has(entry.name)) continue;
        if (await isSystemClutterFile(sourcePath, entry.name, stat)) continue;
        if (isVaultTemporary(entry.name)) continue;

        // 在复制前采集源文件纳秒级基准时间戳，确保复制途中或复制后修改内容/扩展属性都会被后续复核拦截。
        const preCopyBigStat = !isGitInternalPath(nextRelative)
          ? await fsp.lstat(sourcePath, { bigint: true })
          : null;
        const targetPath = path.join(stagingDir, nextRelative);
        await copyRegularFile(sourcePath, targetPath, { relative: nextRelative, stat });
        if (trackedEntries) trackedEntries.push(entry.name);
        if (preCopyBigStat) {
          fileSnapshots.push({
            sourcePath,
            relative: nextRelative,
            size: stat.size,
            mtimeNs: preCopyBigStat.mtimeNs,
            ctimeNs: preCopyBigStat.ctimeNs,
            identity: stat
          });
        }
        copied += 1;
      } else if (stat.isDirectory()) {
        if (trackedEntries && !(relative === '' && entry.name === '.git')) trackedEntries.push(entry.name);
        const targetPath = path.join(stagingDir, nextRelative);
        const childDirXattrDigest = process.platform === 'darwin' && !isGitInternalPath(nextRelative)
          ? await macXattrDigest(sourcePath, { xattrRunner })
          : '';
        if (process.platform === 'darwin' && !isGitInternalPath(nextRelative) && childDirXattrDigest === null) {
          throw new Error(`无法读取原目录扩展属性，已中止迁移：${nextRelative}`);
        }
        await fsp.mkdir(targetPath, { mode: 0o700 });
        if (process.platform === 'darwin' && !isGitInternalPath(nextRelative)) {
          await copyMacDirectoryXattrs(sourcePath, targetPath, { xattrRunner });
          const stagedXattrDigest = await macXattrDigest(targetPath, { xattrRunner });
          if (stagedXattrDigest === null || stagedXattrDigest !== childDirXattrDigest) {
            throw new Error(`目标卷无法完整保留目录扩展属性，已中止迁移：${nextRelative}`);
          }
        }
        const stagedDirStat = await fsp.lstat(targetPath);
        dirModes.push({ relative: nextRelative, mode: stat.mode & 0o777, identity: stagedDirStat });
        await walk(sourcePath, nextRelative, { dirIdentity: stat, dirXattrDigest: childDirXattrDigest });
      } else {
        throw new Error(`资料库包含无法安全复制的特殊文件类型：${nextRelative}`);
      }
    }
    if (trackedEntries) {
      trackedEntries.sort();
      dirSnapshots.push({
        sourcePath: from,
        relative,
        atRoot: relative === '',
        entries: trackedEntries,
        identity: dirIdentity,
        xattrDigest: dirXattrDigest
      });
    }
  }

  async function assertSourceUnchanged() {
    if (!(await verifyTargetRootUnchanged(source, sourceStat, sourceRealStat))) {
      throw new Error('复制期间原资料库目录发生变化，已中止迁移。');
    }
    if (!(await verifyTargetRootUnchanged(target, targetStat, targetRealStat))) {
      throw new Error('复制期间目标目录发生变化，已中止迁移。');
    }
    for (const dirSnap of dirSnapshots) {
      if (dirSnap.identity) {
        const latestDir = await fsp.lstat(dirSnap.sourcePath).catch(() => null);
        if (!latestDir || latestDir.isSymbolicLink() || !latestDir.isDirectory() || !sameIdentity(latestDir, dirSnap.identity)) {
          throw new Error(`复制期间原资料库文件已变动（${dirSnap.relative || '根目录'}），已中止迁移，请稍后重试。`);
        }
      }
      if (process.platform === 'darwin' && !dirSnap.atRoot && !isGitInternalPath(dirSnap.relative)) {
        const currentDirXattr = await macXattrDigest(dirSnap.sourcePath, { xattrRunner });
        if (dirSnap.xattrDigest === null || currentDirXattr === null || currentDirXattr !== dirSnap.xattrDigest) {
          throw new Error(`复制期间原资料库目录属性已变动（${dirSnap.relative}），已中止迁移，请稍后重试。`);
        }
      }
      const currentNames = await listSignificantNames(dirSnap.sourcePath, { atRoot: dirSnap.atRoot }).catch(() => null);
      if (!currentNames
        || currentNames.length !== dirSnap.entries.length
        || currentNames.some((name, idx) => name !== dirSnap.entries[idx])) {
        throw new Error(`复制期间原资料库文件已变动（${dirSnap.relative || '根目录'}），已中止迁移，请稍后重试。`);
      }
    }
    for (const snap of fileSnapshots) {
      const [latest, latestBig] = await Promise.all([
        fsp.lstat(snap.sourcePath).catch(() => null),
        fsp.lstat(snap.sourcePath, { bigint: true }).catch(() => null)
      ]);
      if (!latest || !latestBig || !latest.isFile()
        || latest.size !== snap.size
        || latestBig.mtimeNs !== snap.mtimeNs
        || latestBig.ctimeNs !== snap.ctimeNs
        || !sameIdentity(latest, snap.identity)) {
        throw new Error(`复制期间原资料库文件已变动（${snap.relative}），已中止迁移，请稍后重试。`);
      }
    }
  }

  try {
    await walk(source, '');

    // 校验 Git 仓库完整且不依赖外部对象库。
    await verifyCopiedGitRepository(stagingDir, { runner });

    // 在独立副本上做离线保存恢复，确保原机中断的原子写能在新库找回。
    const stagedNotes = path.join(stagingDir, 'notes');
    if ((await fsp.lstat(stagedNotes).catch(() => null))?.isDirectory()) {
      await recoverInterruptedSaves(stagedNotes, logger, { offlineCopy: true });
    }
    await recoverInterruptedSaves(stagingDir, logger, { cardsOnly: true, offlineCopy: true });

    // 离线保存恢复会合法清理暂存副本中的 .workstation-save-* 目录，发布前同步过滤权限清单。
    const activeDirModes = [];
    for (const entry of dirModes) {
      const stagedPath = path.join(stagingDir, ...entry.relative.split('/'));
      const current = await fsp.lstat(stagedPath).catch(() => null);
      if (current && !current.isSymbolicLink() && current.isDirectory() && sameIdentity(current, entry.identity)) {
        activeDirModes.push(entry);
      }
    }

    // 测试钩子：允许验证发布前源库/目标被并发写入的场景。
    if (typeof beforePublish === 'function') await beforePublish({ stagingDir, targetDir: target, sourceDir: source });

    // 先为全部顶层项采集回滚清单（要给每个文件算哈希，耗时和把资料库再读一遍相当），再集中发布。
    // 以前是算完一项就发布一项，发布阶段和复制一样长：进程在这期间被杀，目标目录里会留下
    // 「有 .git 却缺笔记」的半份副本，之后若被当成资料库打开同步，会把「笔记被删光」提交上去。
    // 现在发布阶段只剩几次改名。
    const plans = [];
    for (const name of await fsp.readdir(stagingDir)) {
      const from = path.join(stagingDir, name);
      const fromStat = await fsp.lstat(from);
      plans.push({ name, from, to: path.join(target, name), fromStat, manifest: await collectOwnedManifest(from, name) });
    }

    // 发布前复核源库全部目录与用户文件均无增删改，且目标仍为空（仅含本次暂存目录与系统杂项）。
    await assertSourceUnchanged();
    if (!(await isDirectoryEmpty(target, { ignoreEntryName: stagingName }))) {
      throw new Error('复制期间目标目录出现了其他文件，已中止迁移，原目标内容保持不变。');
    }

    await journal?.setPhase('publishing');
    for (const { name, from, to, fromStat, manifest } of plans) {
      if (typeof beforePublishEntry === 'function') {
        await beforePublishEntry({ name, from, to, targetDir: target, stagingDir, sourceDir: source });
      }
      let publishedEntry = null;
      const canRefreshTopFileCtime = async (identity, identityBig, item) => {
        if (identity.isSymbolicLink() || !identity.isFile()) return false;
        if (!sameIdentity(identity, item.identity)) return false;
        if (identity.size !== item.size || identityBig.mtimeNs !== item.mtimeNs) return false;
        if ((identity.mode & 0o7777) !== item.mode || identity.uid !== item.uid || identity.gid !== item.gid) return false;
        if (process.platform === 'darwin') {
          if (item.xattrDigest === null) return false;
          const [currentXattr, currentRsrcSize] = await Promise.all([
            macXattrDigest(to),
            resourceForkSize(to)
          ]);
          if (currentXattr === null || currentXattr !== item.xattrDigest || currentRsrcSize !== item.rsrcSize) return false;
        }
        const currentHash = await hashFileSha256(to).catch(() => '');
        if (currentHash !== item.sha256) return false;
        const [afterCheck, afterCheckBig] = await Promise.all([
          fsp.lstat(to).catch(() => null),
          fsp.lstat(to, { bigint: true }).catch(() => null)
        ]);
        if (!afterCheck || !afterCheckBig || afterCheck.isSymbolicLink() || !afterCheck.isFile()) return false;
        if (!sameIdentity(afterCheck, item.identity)) return false;
        if (afterCheck.size !== item.size || afterCheckBig.mtimeNs !== item.mtimeNs || afterCheckBig.ctimeNs !== identityBig.ctimeNs) return false;
        if ((afterCheck.mode & 0o7777) !== item.mode || afterCheck.uid !== item.uid || afterCheck.gid !== item.gid) return false;
        return true;
      };
      const recordPublished = async () => {
        // 目标路径一旦对外可见，先用已有暂存身份和清单登记到回滚表，
        // 避免随后首次 lstat(to) 遇 EACCES 等异常时跳过该项回滚或漏报残留。
        if (!publishedEntry) {
          publishedEntry = { name, path: to, identity: fromStat, manifest };
          published.push(publishedEntry);
        }
        let identity;
        let identityBig;
        try {
          [identity, identityBig] = await Promise.all([
            fsp.lstat(to),
            fsp.lstat(to, { bigint: true })
          ]);
        } catch (statError) {
          if (statError?.code === 'ENOENT') {
            throw new Error(`发布期间目标项已消失，已中止迁移：${name}`);
          }
          throw statError;
        }
        const typeMatches = fromStat.isDirectory() ? identity.isDirectory() : identity.isFile();
        if (identity.isSymbolicLink() || !typeMatches || !sameIdentity(identity, fromStat)) {
          throw new Error(`发布期间目标项身份发生变化，已中止迁移：${name}`);
        }
        // 顶层普通文件经过独占改名、硬链接或 unlink(from)（nlink 下降）后会刷新 ctimeNs：
        // 仅在身份、权限、属主、内容哈希及 macOS 扩展属性/资源叉均与发布前完全一致时，才更新 ctimeNs 基准。
        if (!fromStat.isDirectory() && manifest.length === 1 && !manifest[0].isDir
          && await canRefreshTopFileCtime(identity, identityBig, manifest[0])) {
          manifest[0].ctimeNs = identityBig.ctimeNs;
        }
      };
      // 保持暂存目录可写直到移入目标：macOS/POSIX 对只读顶层目录跨父目录 rename 会报 EACCES。
      await publishEntry(from, to, {
        name,
        isDirectory: fromStat.isDirectory(),
        onPublished: recordPublished
      });
      await recordPublished();
    }

    // 逐项发布结束后再复核一次源库与目标根目录，确保发布间隙未发生外部写入；若变化则安全回滚。
    await assertSourceUnchanged();

    // 清理暂存目录前再次无条件核对目标根目录身份，避免在 assertSourceUnchanged 遍历期间被替换为符号链接。
    if (!(await verifyTargetRootUnchanged(target, targetStat, targetRealStat))) {
      throw new Error('复制期间目标目录发生变化，已中止迁移。');
    }
    await removeOwnedEntry(stagingDir, stagingIdentity);

    if (typeof beforeRestoreModes === 'function') {
      await beforeRestoreModes({ targetDir: target, sourceDir: source });
    }

    // 发布成功后，先核对目标根目录与各级祖先目录均未变，再用校验过身份的目录句柄逆序恢复权限（绝不改到外来目录或已移走目录）。
    if (process.platform !== 'win32') {
      const dirModeIdentities = new Map(activeDirModes.map(entry => [entry.relative, entry.identity]));
      for (let i = activeDirModes.length - 1; i >= 0; i -= 1) {
        if (!(await verifyTargetRootUnchanged(target, targetStat, targetRealStat))) {
          throw new Error('复制期间目标目录发生变化，已中止迁移。');
        }
        const parts = activeDirModes[i].relative.split('/');
        for (let depth = 1; depth < parts.length; depth += 1) {
          const ancRel = parts.slice(0, depth).join('/');
          const expectedAnc = dirModeIdentities.get(ancRel);
          if (!expectedAnc) continue;
          const ancPath = path.join(target, ...parts.slice(0, depth));
          const ancStat = await fsp.lstat(ancPath).catch(() => null);
          if (!ancStat || ancStat.isSymbolicLink() || !ancStat.isDirectory() || !sameIdentity(ancStat, expectedAnc)) {
            throw new Error(`发布期间目标目录已被外部替换，已中止权限恢复：${ancRel}`);
          }
        }
        const finalPath = path.join(target, ...parts);
        await restoreDirectoryModeSafely(finalPath, activeDirModes[i].identity, activeDirModes[i].mode, activeDirModes[i].relative);
      }
    }

    // 返回成功前在所有平台（含 Windows 与仅含顶层文件时）无条件核验目标根目录与全部已发布清单项（含子目录内文件）仍在位且身份未变。
    if (!(await verifyTargetRootUnchanged(target, targetStat, targetRealStat))) {
      throw new Error('复制期间目标目录发生变化，已中止迁移。');
    }
    for (const entry of published) {
      for (const item of entry.manifest) {
        const itemPath = path.join(target, ...item.relative.split('/'));
        const current = await fsp.lstat(itemPath).catch(() => null);
        const typeMatches = current ? (item.isDir ? current.isDirectory() : current.isFile()) : false;
        if (!current || current.isSymbolicLink() || !typeMatches || !sameIdentity(current, item.identity)) {
          throw new Error(`发布期间目标项发生变化，已中止迁移：${item.relative}`);
        }
      }
    }
    // receipt 留给调用方：切换在复制之后失败时，用它把这份副本原样撤销（discardMigratedCopy）。
    result = { copied, receipt: { target, targetStat, targetRealStat, published } };
  } catch (error) {
    const cleanupErrors = [];
    const targetRootIntact = await verifyTargetRootUnchanged(target, targetStat, targetRealStat);
    if (!targetRootIntact) {
      cleanupErrors.push('目标根目录身份已变化，已停止清理并保留现场');
    } else {
      for (let i = published.length - 1; i >= 0; i -= 1) {
        try {
          await rollbackPublishedEntry(target, published[i], {
            expectedRootLstat: targetStat,
            expectedRootRealStat: targetRealStat,
            unlinkFn: rollbackUnlinkFn,
            rmdirFn: rollbackRmdirFn
          });
        } catch (cleanupError) {
          cleanupErrors.push(`${published[i].name}（${cleanupError.message}）`);
        }
      }
      if (await verifyTargetRootUnchanged(target, targetStat, targetRealStat)) {
        try {
          await removeOwnedEntry(stagingDir, stagingIdentity);
        } catch (cleanupError) {
          cleanupErrors.push(`${stagingName}（${cleanupError.message}）`);
        }
      } else {
        cleanupErrors.push(`${stagingName}（目标根目录身份已变化，已保留）`);
      }
    }
    if (cleanupErrors.length > 0) {
      error.message += `；另有临时迁移残留未能自动清理：${cleanupErrors.join('、')}`;
    } else {
      // 已全部清理干净；有残留时保留日志，下次启动再删暂存目录并提醒。
      await journal?.finish().catch(() => {});
    }
    throw error;
  }
  // 副本已完整发布。切换是否完成由调用方决定：写入新设置后清掉日志，失败时撤销副本后清掉。
  await journal?.setPhase('published').catch(error => {
    logger.warn?.(`[migrate] 无法更新迁移日志：${error.message}`);
  });
  return result;
}

/**
 * 列出发布后副本里第一处「不是这次复制原样留下的」地方：清单外的新文件或目录、身份或大小与时间戳变了的文件。
 * 返回相对路径；完全原样时返回空字符串。只看元数据，内容哈希和 macOS 扩展属性由逐项回滚再核对一遍。
 */
async function findChangedPublishedItem(target, published) {
  const expected = new Map();
  for (const entry of published) {
    for (const item of entry.manifest) expected.set(item.relative, item);
  }
  const topNames = new Set(published.map(entry => entry.name));
  for (const name of await fsp.readdir(target)) {
    if (topNames.has(name)) continue;
    if (await isSystemClutterFile(path.join(target, name), name)) continue;
    return name;
  }
  for (const [relative, item] of expected) {
    const itemPath = path.join(target, ...relative.split('/'));
    let stat;
    try {
      stat = await fsp.lstat(itemPath);
    } catch (error) {
      // 已经不在了：逐项回滚本来就会跳过它，不影响整份撤销。
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    if (stat.isSymbolicLink() || !sameIdentity(stat, item.identity)) return relative;
    if (item.isDir) {
      if (!stat.isDirectory()) return relative;
      for (const name of await fsp.readdir(itemPath)) {
        if (!expected.has(`${relative}/${name}`)) return `${relative}/${name}`;
      }
      continue;
    }
    const statBig = await fsp.lstat(itemPath, { bigint: true }).catch(() => null);
    if (!stat.isFile() || !statBig || stat.size !== item.size
      || statBig.mtimeNs !== item.mtimeNs || statBig.ctimeNs !== item.ctimeNs) {
      return relative;
    }
  }
  return '';
}

/**
 * 「复制并切换」在复制完成之后失败（新运行时起不来、主窗口打不开、设置写不进去）时撤销这份副本。
 *
 * 只在副本原封未动时整份删除。新运行时可能已经在副本里建过目录、补过 .gitignore、刷新过 Git 索引；
 * 这时再逐个删「没改过的文件」，只会留下半个 .git 或缺笔记的工作树，之后若被当成资料库打开同步，
 * 还可能把「笔记被删光」提交上去。所以先完整核对一遍：有任何改动或外来文件就整份保留，交给用户决定。
 */
async function discardMigratedCopy(receipt, { journal = null } = {}) {
  const { target, targetStat, targetRealStat, published } = receipt || {};
  if (!target || !Array.isArray(published)) return { removed: false, reason: '缺少这次复制的记录' };
  try {
    if (!(await verifyTargetRootUnchanged(target, targetStat, targetRealStat))) {
      return { removed: false, reason: '新目录本身已经变化' };
    }
    const changed = await findChangedPublishedItem(target, published);
    if (changed) {
      return { removed: false, reason: `副本在切换过程中已被改动（${changed}），为避免只删掉一半而整份保留` };
    }
  } catch (error) {
    return { removed: false, reason: `无法核对副本：${error.message}` };
  }
  // 删之前先记下「正在撤销」：进程在删到一半时被杀，下次启动提醒的是「副本不完整，不要直接使用」，
  // 而不是「有一份完整副本」。记不下来就不删。
  try {
    await journal?.setPhase('discarding');
  } catch (error) {
    return { removed: false, reason: `无法记录撤销进度（${error.message}）` };
  }
  // .git 最先删：删到一半时留下的是没有 .git 的零散文件，而不是「.git 还在、笔记已删」——
  // 后者一旦被当成资料库打开同步，会把「笔记被删光」提交上去。其余按发布的逆序删。
  const order = [
    ...published.filter(entry => entry.name === '.git'),
    ...published.filter(entry => entry.name !== '.git').reverse()
  ];
  const errors = [];
  for (const entry of order) {
    try {
      await rollbackPublishedEntry(target, entry, {
        expectedRootLstat: targetStat,
        expectedRootRealStat: targetRealStat
      });
    } catch (error) {
      errors.push(`${entry.name}（${error.message}）`);
    }
  }
  if (errors.length > 0) return { removed: false, partial: true, reason: errors.join('、') };
  return { removed: true };
}

/**
 * 收拾上次被强行中断的迁移留下的暂存目录（日志见 vault-migrate-journal.js）。
 * 只删日志里记下的那个随机名字的目录，而且必须是目标目录下的普通目录（不跟随符号链接）。
 * 返回 settled: true 表示这条记录可以清掉了；目标目录暂时不在（外接盘、网络盘没接上）时
 * 返回 targetMissing，记录留着下次再试；拒绝清理时抛错，记录同样留着。
 */
async function discardInterruptedMigration({ targetDir, stagingName } = {}) {
  if (typeof stagingName !== 'string' || !MIGRATION_STAGING_PATTERN.test(stagingName)
    || typeof targetDir !== 'string' || !path.isAbsolute(targetDir)) {
    throw new Error('迁移日志记录不合法，拒绝自动清理。');
  }
  try {
    const targetStat = await fsp.stat(targetDir);
    if (!targetStat.isDirectory()) return { settled: false, targetMissing: true };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { settled: false, targetMissing: true };
    throw error;
  }
  const stagingDir = path.join(targetDir, stagingName);
  let stat;
  try {
    stat = await fsp.lstat(stagingDir);
  } catch (error) {
    // 目标目录在、暂存目录不在（迁移自己清理过）：没有要收拾的了。
    if (error?.code === 'ENOENT') return { settled: true, removed: false };
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`迁移暂存路径不是普通目录，拒绝自动清理：${stagingDir}`);
  }
  await removeOwnedEntry(stagingDir, stat);
  return { settled: true, removed: true };
}

module.exports = {
  inspectVaultChange,
  migrateVaultContents,
  discardMigratedCopy,
  discardInterruptedMigration,
  publishEntryExclusively,
  rollbackPublishedEntry,
  isDirectoryEmpty,
  SYSTEM_CLUTTER,
  EXCLUDED_ROOT_FILES
};
