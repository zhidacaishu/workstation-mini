const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const { checkVaultChange, samePhysicalDir, normalizePathKey } = require('./vault-change');
const { isVaultTemporary } = require('../src/vault/atomic');
const { recoverInterruptedSaves } = require('../src/vault/publish-note');

const run = promisify(execFile);

const SYSTEM_CLUTTER = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.localized']);
const EXCLUDED_ROOT_FILES = new Set([
  'workstation.db',
  'workstation.db-wal',
  'workstation.db-shm',
  'workstation.db-journal',
  'workstation.db-corrupt'
]);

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
 * 只有当目录中除了指定忽略名之外，其余条目全部是普通文件形式的系统杂项时，才视为空目录。
 * 名为 .DS_Store / Thumbs.db 的子目录或符号链接绝不视为空。
 */
async function isDirectoryEmpty(dir, { ignoreEntryName = '' } = {}) {
  const names = await fsp.readdir(dir);
  for (const name of names) {
    if (ignoreEntryName && name === ignoreEntryName) continue;
    if (!SYSTEM_CLUTTER.has(name)) return false;
    const stat = await fsp.lstat(path.join(dir, name)).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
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
  await checkSelfContainedObjectStores(candidateDir, gitDir);

  const execOfflineGit = args => runner('git', ['-C', candidateDir, '-c', 'protocol.ext.allow=never', ...args], {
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
    // 若系统未安装 Git，仅依赖已通过的本地目录与 alternates 检查，不阻断纯文件迁移。
    if (error?.code === 'ENOENT') return { isRepo: true, gitChecked: false };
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
      isLinkedWorktree = await hasLinkedGitFile(previous);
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

/** 清理已证明归属本次操作的目录或文件；失败时不吞错，返回错误供上层报告。 */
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

function isKeySourcePath(relative) {
  return relative.startsWith('notes/') || relative.startsWith('cards/') || relative.startsWith('reviews/');
}

/**
 * 将原资料库完整复制到空目标目录：
 * 1. 先在目标内创建本次独占暂存目录，完成复制、Git 离线完整性检查与离线保存恢复；
 * 2. 校验源/目标目录身份与关键文件未在复制途中变更，且目标仍为空；
 * 3. 再将暂存目录中的顶层项逐一独占移入目标并移除空暂存目录；
 * 4. 任何阶段失败只清理已确权归属本次操作的暂存目录或已发布项，绝不触碰目标原有或并发新出现的任何文件。
 */
async function migrateVaultContents({ sourceDir, targetDir, logger = console, runner = run, beforePublish } = {}) {
  const source = String(sourceDir || '').trim();
  const target = String(targetDir || '').trim();
  if (!source || !target) throw new Error('迁移资料库需要有效的源目录和目标目录。');

  const [sourceStat, targetStat] = await Promise.all([
    fsp.lstat(source).catch(() => null),
    fsp.lstat(target).catch(() => null)
  ]);
  const [sourceRealStat, targetRealStat] = await Promise.all([
    fsp.stat(source).catch(() => null),
    fsp.stat(target).catch(() => null)
  ]);
  if (!sourceRealStat?.isDirectory()) throw new Error(`原资料库目录不存在：${source}`);
  if (!targetRealStat?.isDirectory()) throw new Error(`目标资料库目录不存在：${target}`);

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

  const stagingName = `.workstation-migrate-${crypto.randomUUID()}`;
  const stagingDir = path.join(target, stagingName);
  await fsp.mkdir(stagingDir, { mode: 0o700 });
  const stagingIdentity = await fsp.lstat(stagingDir);

  let copied = 0;
  const dirModes = [];
  const keySnapshots = [];
  const published = [];

  async function walk(from, relative) {
    const entries = await fsp.readdir(from, { withFileTypes: true });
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
        if (SYSTEM_CLUTTER.has(entry.name)) continue;
        if (isVaultTemporary(entry.name)) continue;

        const targetPath = path.join(stagingDir, nextRelative);
        await fsp.copyFile(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
        await fsp.utimes(targetPath, stat.atime, stat.mtime).catch(() => {});
        if (process.platform !== 'win32') {
          await fsp.chmod(targetPath, stat.mode & 0o777).catch(() => {});
        }
        if (isKeySourcePath(nextRelative)) {
          keySnapshots.push({ sourcePath, relative: nextRelative, size: stat.size, mtimeMs: stat.mtimeMs });
        }
        copied += 1;
      } else if (stat.isDirectory()) {
        const targetPath = path.join(stagingDir, nextRelative);
        await fsp.mkdir(targetPath, { mode: 0o700 });
        dirModes.push({ targetPath, mode: stat.mode & 0o777 });
        await walk(sourcePath, nextRelative);
      } else {
        throw new Error(`资料库包含无法安全复制的特殊文件类型：${nextRelative}`);
      }
    }
  }

  try {
    await walk(source, '');

    // 校验复制期间原目录身份与关键文档未发生并发修改。
    const [sourceAfter, targetAfter] = await Promise.all([
      fsp.lstat(source).catch(() => null),
      fsp.lstat(target).catch(() => null)
    ]);
    if (sourceStat && !sameIdentity(sourceStat, sourceAfter)) {
      throw new Error('复制期间原资料库目录发生变化，已中止迁移。');
    }
    if (targetStat && !sameIdentity(targetStat, targetAfter)) {
      throw new Error('复制期间目标目录发生变化，已中止迁移。');
    }
    for (const snap of keySnapshots) {
      const latest = await fsp.lstat(snap.sourcePath).catch(() => null);
      if (!latest || !latest.isFile() || latest.size !== snap.size || latest.mtimeMs !== snap.mtimeMs) {
        throw new Error(`复制期间原资料库文件已变动（${snap.relative}），已中止迁移，请稍后重试。`);
      }
    }

    // 校验 Git 仓库完整且不依赖外部对象库。
    await verifyCopiedGitRepository(stagingDir, { runner });

    // 在独立副本上做离线保存恢复，确保原机中断的原子写能在新库找回。
    const stagedNotes = path.join(stagingDir, 'notes');
    if ((await fsp.lstat(stagedNotes).catch(() => null))?.isDirectory()) {
      await recoverInterruptedSaves(stagedNotes, logger, { offlineCopy: true });
    }
    await recoverInterruptedSaves(stagingDir, logger, { cardsOnly: true, offlineCopy: true });

    // 恢复源子目录权限（逆序，避免父目录先变只读）。
    if (process.platform !== 'win32') {
      for (let i = dirModes.length - 1; i >= 0; i -= 1) {
        await fsp.chmod(dirModes[i].targetPath, dirModes[i].mode).catch(() => {});
      }
    }

    // 测试钩子：允许验证发布前目标被并发写入的场景。
    if (typeof beforePublish === 'function') await beforePublish({ stagingDir, targetDir: target });

    // 发布前再次确认目标仍然为空（仅含本次暂存目录与普通系统杂项文件）。
    if (!(await isDirectoryEmpty(target, { ignoreEntryName: stagingName }))) {
      throw new Error('复制期间目标目录出现了其他文件，已中止迁移，原目标内容保持不变。');
    }

    const topEntries = await fsp.readdir(stagingDir);
    for (const name of topEntries) {
      const from = path.join(stagingDir, name);
      const to = path.join(target, name);
      const existing = await fsp.lstat(to).catch(error => (error?.code === 'ENOENT' ? null : Promise.reject(error)));
      if (existing) {
        throw new Error(`目标目录已存在同名项（${name}），已中止迁移，原内容保持不变。`);
      }
      await fsp.rename(from, to);
      const identity = await fsp.lstat(to);
      published.push({ path: to, identity });
    }

    await removeOwnedEntry(stagingDir, stagingIdentity);
    return { copied };
  } catch (error) {
    const cleanupErrors = [];
    for (let i = published.length - 1; i >= 0; i -= 1) {
      try {
        await removeOwnedEntry(published[i].path, published[i].identity);
      } catch (cleanupError) {
        cleanupErrors.push(`${path.basename(published[i].path)}（${cleanupError.message}）`);
      }
    }
    try {
      await removeOwnedEntry(stagingDir, stagingIdentity);
    } catch (cleanupError) {
      cleanupErrors.push(`${stagingName}（${cleanupError.message}）`);
    }
    if (cleanupErrors.length > 0) {
      error.message += `；另有临时迁移残留未能自动清理：${cleanupErrors.join('、')}`;
    }
    throw error;
  }
}

module.exports = {
  inspectVaultChange,
  migrateVaultContents,
  isDirectoryEmpty,
  SYSTEM_CLUTTER,
  EXCLUDED_ROOT_FILES
};
