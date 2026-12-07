const fsp = require('node:fs/promises');
const path = require('node:path');

// vault 内部一律用正斜杠表示相对路径。
//
// 这不是风格问题：同一个 vault 会在 Windows 和 macOS 之间用 git 同步。如果在
// Windows 上把 `diary\2026-08-06.md` 写进索引和双链，换到 macOS 就全部对不上。
// 所以「vault 相对路径」这个概念在整个程序里只有一种写法——正斜杠。
// 只有真正要碰文件系统时才转成平台原生分隔符。

function toPosix(value) {
  const text = String(value ?? '');
  if (!text.includes('\\') && !text.includes('//')) return text;
  return text.replaceAll('\\', '/').replace(/\/+/g, '/');
}

function samePath(left, right, platform = process.platform) {
  const normalize = value => platform === 'win32'
    ? path.resolve(value).toLowerCase()
    : path.resolve(value);
  return normalize(left) === normalize(right);
}

// 同一个目录项的名字：Windows 和 macOS 的默认磁盘不分大小写，macOS 还不分 Unicode
// 写法（NFC/NFD）。realpath 返回的是磁盘上的拼写，和用户输入的可以不一样。
function sameEntryName(actual, typed, platform = process.platform) {
  if (platform !== 'win32' && platform !== 'darwin') return actual === typed;
  const fold = value => value.normalize('NFC').toLowerCase();
  return fold(actual) === fold(typed);
}

function assertInsideRoot(root, target) {
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('目标路径超出资料库目录。');
  }
  return relative;
}

async function ensureSafeTargetParent(targetDir, absolute, { create = false, platform = process.platform } = {}) {
  const root = path.resolve(targetDir);
  const relative = assertInsideRoot(root, path.dirname(absolute));
  const rootReal = await fsp.realpath(root);
  if (!(await fsp.stat(rootReal)).isDirectory()) throw new Error('资料库不是目录。');
  let current = root;
  let parentReal = rootReal;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    if (create) {
      try {
        await fsp.mkdir(current);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    const stats = await fsp.lstat(current);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      // 带上 400：这是用户填的路径有问题（上级是个文件或符号链接），不是应用内部错误。
      throw Object.assign(new Error('目标路径包含符号链接或非目录祖先。'), { status: 400 });
    }
    // 每一级的真实位置都必须是上一级真实位置的直接子项：目录联接、挂载点把它带到
    // 别处时 dirname 对不上。名字只按平台规则比较，大小写、NFC/NFD 不同不算离开。
    const real = await fsp.realpath(current);
    if (!samePath(path.dirname(real), parentReal, platform) || !sameEntryName(path.basename(real), segment, platform)) {
      throw Object.assign(new Error('目标路径离开了资料库目录。'), { status: 400 });
    }
    parentReal = real;
  }
  return absolute;
}

async function ensureSafeFilePath(vaultDir, relativePath, { allowMissing = false, createParents = false, platform } = {}) {
  const absolute = toAbsolute(vaultDir, relativePath);
  await ensureSafeTargetParent(vaultDir, absolute, { create: createParents, platform });
  try {
    const stats = await fsp.lstat(absolute);
    if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('目标不是普通文件。');
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return absolute;
    throw error;
  }
  return absolute;
}

/**
 * 把 vault 内的绝对路径转成正斜杠相对路径。不在 vault 内则返回空串。
 */
function toRelative(vaultDir, absolutePath) {
  const relative = path.relative(vaultDir, absolutePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return '';
  return toPosix(relative);
}

/**
 * 判断一个相对路径是否安全：不越界、不是绝对路径、不含盘符。
 *
 * HTTP 请求会直接把路径传进来，所以这里是防目录穿越的关口。
 * `path.resolve` 之后再比较前缀，能挡住 `../`、`..\\`、`%2e%2e` 解码后的形式，
 * 以及 Windows 上的 `C:\` 和 `\\server\share` 这类写法。
 */
function isSafeRelativePath(relativePath) {
  const value = String(relativePath ?? '');
  if (!value) return false;
  // Windows 盘符与 UNC 路径：path.isAbsolute 在 Linux 上不认这两种。
  if (/^[a-zA-Z]:/.test(value)) return false;
  if (value.startsWith('/') || value.startsWith('\\')) return false;
  if (path.isAbsolute(value)) return false;

  // 按分隔符切开时不折叠重复分隔符：`a//b` 和 `a/b` 指向同一个文件，
  // 但会在索引里变成两行、在双链里变成两个目标。非规范写法直接拒绝。
  const segments = value.split(/[\\/]/);
  return !segments.some(segment => {
    if (segment === '..' || segment === '.' || segment === '') return true;
    if (/[<>:"|?*]/.test(segment) || /[ .]$/.test(segment)) return true;
    if (/[\x00-\x1f]/.test(segment)) return true;
    const stem = segment.split('.')[0].replace(/[ .]+$/g, '');
    return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem);
  });
}

/**
 * 相对路径转 vault 内的绝对路径。路径不安全时抛错，绝不返回 vault 之外的位置。
 */
function toAbsolute(vaultDir, relativePath) {
  if (!isSafeRelativePath(relativePath)) {
    throw new Error(`Unsafe vault path: ${relativePath}`);
  }
  const absolute = path.resolve(vaultDir, ...toPosix(relativePath).split('/'));

  // resolve 之后再确认一次。符号链接不在这里处理——indexer 扫描时不跟随符号链接。
  const relative = path.relative(vaultDir, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Vault path escapes the vault: ${relativePath}`);
  }
  return absolute;
}

/**
 * 笔记所属的分区：`diary/2026-08-06.md` → `diary`。顶层文件返回空串。
 */
function sectionOf(relativePath) {
  const posix = toPosix(relativePath);
  const slash = posix.indexOf('/');
  return slash > 0 ? posix.slice(0, slash) : '';
}

/**
 * 去掉扩展名的路径，也是 wikilink 的规范目标形式。
 * `notes/diary/2026-08-06.md` → `notes/diary/2026-08-06`
 */
function stripExtension(relativePath) {
  const posix = toPosix(relativePath);
  if (posix.length >= 3 && posix.charCodeAt(posix.length - 3) === 46) {
    const c1 = posix.charCodeAt(posix.length - 2);
    const c2 = posix.charCodeAt(posix.length - 1);
    if ((c1 === 109 || c1 === 77) && (c2 === 100 || c2 === 68)) return posix.slice(0, -3);
  }
  return posix;
}

// 写进 [[...]] 或待建笔记 URL 的目标需要能还原文件名。foo.md.md 的最后一层不能省略。
function wikilinkTarget(value) {
  const posix = toPosix(value);
  const stem = stripExtension(posix);
  if (stem.length >= 3 && stem.charCodeAt(stem.length - 3) === 46) {
    const c1 = stem.charCodeAt(stem.length - 2);
    const c2 = stem.charCodeAt(stem.length - 1);
    if ((c1 === 109 || c1 === 77) && (c2 === 100 || c2 === 68)) return posix;
  }
  return stem;
}

function basename(relativePath) {
  const posix = toPosix(relativePath);
  const slash = posix.lastIndexOf('/');
  return stripExtension(slash === -1 ? posix : posix.slice(slash + 1));
}

/**
 * 用户在编辑器里填的笔记路径：可以不写 `.md`，也可以多打一个结尾斜杠或 `./`。
 * 这里补齐成规范的笔记路径；是否安全仍由 isSafeRelativePath 判断。
 */
function withNoteExtension(value) {
  const cleaned = toPosix(String(value ?? '').trim()).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned) return '';
  return cleaned.toLowerCase().endsWith('.md') ? cleaned : cleaned + '.md';
}

/**
 * 能作为一篇笔记打开、保存、删除的路径：安全、以 .md 结尾，而且不在点目录或
 * node_modules 里 —— 索引扫描跳过这些地方，存进去的笔记永远看不到。
 */
function isNotePath(relativePath) {
  const value = String(relativePath ?? '');
  return isSafeRelativePath(value)
    && value.toLowerCase().endsWith('.md')
    && !value.split(/[\\/]/).some(segment => segment.startsWith('.') || segment === 'node_modules');
}

function encodePath(relativePath) {
  return toPosix(relativePath).split('/').map(encodeURIComponent).join('/');
}

module.exports = {
  toPosix,
  toRelative,
  toAbsolute,
  isSafeRelativePath,
  ensureSafeTargetParent,
  ensureSafeFilePath,
  sectionOf,
  stripExtension,
  wikilinkTarget,
  basename,
  withNoteExtension,
  isNotePath,
  encodePath
};
