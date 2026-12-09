const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { hostname } = require('node:os');
const { bundledHelperPath, isHelperAvailable } = require('../recovery/rename-exclusive');
const { ensureSafeFilePath, ensureSafeTargetParent, isNotePath, toPosix } = require('./paths');
const { replaceFile, retryRename } = require('./atomic');
const { saveVersion } = require('./history');

const run = promisify(execFile);
const JOURNAL = '.workstation-local/pending-saves';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const noLinks = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EINVAL', 'ENOSYS', 'EMLINK']);
const conflict = () => Object.assign(new Error('笔记已在别处修改，不能直接覆盖。'), { status: 409 });

// 临时目录与正文在同一文件系统。日志在历史目录集中登记，启动时只需检查这一个位置。
function locations(relative, id) {
  const dir = path.posix.join(path.posix.dirname(toPosix(relative)), '.workstation-save-' + id);
  return { dir, captured: dir + '/captured', exchange: dir + '/exchange', ready: dir + '/ready', journal: JOURNAL + '/' + id + '.json' };
}

// 两种安装方法都在一个文件系统操作内发布完整文件，并在目标已存在时拒绝覆盖。
async function moveExclusive(source, target) {
  try {
    if (process.platform === 'win32') {
      await windowsFileOperation('[IO.File]::Move($env:WS_STAGED, $env:WS_TARGET)', source, target);
    } else {
      await run(bundledHelperPath(), [source, target]);
    }
  } catch (error) {
    if (error.code === 73) throw Object.assign(new Error('目标文件已存在。'), { code: 'EEXIST' });
    throw Object.assign(new Error('当前文件系统无法安全地独占移动文件，请检查资料库所在磁盘。', { cause: error }), { status: 409 });
  }
}

async function installExclusive(source, target) {
  try { await fs.link(source, target); return fs.link; }
  catch (error) { if (!noLinks.has(error.code)) throw error; }
  // 先在自己的临时目录验证能力。缺少 helper 或文件系统不支持时，原件仍在原处。
  await moveExclusive(source, target);
  return moveExclusive;
}

async function readIfPresent(root, relative) {
  try { return await require('./note').readNote(root, relative, { tolerateInvalid: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// ReplaceFileW 把实际被替换的文件留在 captured。文件路径只作为环境数据传入。
function windowsFileOperation(operation, source, target, captured = '') {
  const script = [
    'try { ' + operation + '; exit 0 }',
    'catch { $n = $_.Exception.GetBaseException().HResult -band 65535;',
    'if ($n -in 80,183) {exit 73}; if ($n -in 1,50,120) {exit 76}; if ($n -in 2,3) {exit 77};',
    'if ($n -in 5,32,33) {exit 78}; exit 75 }'
  ].join(' ');
  return run(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], {
      // Windows PowerShell 的文件 API 需要扩展长度路径，临时文件和备份也可能超过 MAX_PATH。
      env: {
        ...process.env,
        WS_STAGED: path.toNamespacedPath(source),
        WS_TARGET: path.toNamespacedPath(target),
        WS_CAPTURED: path.toNamespacedPath(captured)
      },
      windowsHide: true
    });
}

async function nativeReplace(temporary, target, files, guard) {
  const windows = process.platform === 'win32';
  if (!windows && !isHelperAvailable()) return false;
  if (!windows) await fs.rename(temporary, files.exchange);
  let invoked = false;
  try {
    await retryRename(async () => {
      invoked = true;
      try {
        if (windows) await windowsFileOperation('[IO.File]::Replace($env:WS_STAGED, $env:WS_TARGET, $env:WS_CAPTURED)', temporary, target, files.captured);
        else await run(bundledHelperPath(), ['--exchange', files.exchange, target]);
      }
      catch (error) {
        if (error.code === 77) throw conflict();
        if (error.code === 78) error.code = 'EBUSY';
        throw error;
      }
    }, async () => { invoked = false; await guard(); });
    return true;
  } catch (error) {
    // 不支持交换的文件系统、没有安装 helper 的开发环境走无覆盖安装。
    const unavailable = error.code === 76 || error.code === 'ENOENT' && invoked;
    // 明确知道交换未执行时取回自己的暂存内容。子进程异常终止时保留现场交给恢复流程。
    if (!windows && (!invoked || unavailable || error.status === 409 || [75, 'EBUSY'].includes(error.code))) {
      await fs.rename(files.exchange, temporary);
    }
    if (unavailable) return false;
    throw error;
  }
}

async function cleanup(root, files) {
  for (const file of [files.captured, files.exchange, files.ready]) {
    try { await fs.unlink(await ensureSafeFilePath(root, file)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  try { await fs.rmdir(path.join(root, files.dir)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await fs.rm(path.join(root, files.journal), { force: true });
}

async function prepareCapture(root, relative, hash, operation) {
  const id = randomUUID();
  const files = locations(relative, id);
  const journal = await ensureSafeFilePath(root, files.journal, { createParents: true, allowMissing: true });
  const pendingJournal = journal + '.tmp-' + id;
  const handle = await fs.open(pendingJournal, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify({ path: relative, hash, pid: process.pid, host: hostname(), operation }));
      await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(pendingJournal, journal);
  } catch (error) {
    await fs.rm(pendingJournal, { force: true });
    throw error;
  }
  try {
    const directory = path.join(root, files.dir);
    await ensureSafeTargetParent(root, directory);
    await fs.mkdir(directory, { mode: 0o700 });
  } catch (error) {
    await fs.rm(journal);
    throw error;
  }
  return files;
}

async function publishNote(root, relative, temporary, previous, replaceNative = nativeReplace) {
  const target = await ensureSafeFilePath(root, relative);
  const guard = async () => {
    const current = await readIfPresent(root, relative);
    if (current?.hash !== previous.hash || current.mode !== previous.mode) throw conflict();
  };
  await guard();
  const files = await prepareCapture(root, relative, previous.hash);
  const capture = path.join(root, files.captured);
  const exchange = path.join(root, files.exchange);
  // 通过已暂存文件的句柄收紧权限，即使此时目标路径又被替换，也不会动到别的文件。
  const staged = process.platform === 'win32' ? null : await fs.open(temporary, 'r');
  let displaced;
  try {
    const native = await replaceNative(temporary, target, { exchange, captured: capture }, guard);
    if (!native) {
      // 没有原子交换时先拿到实际的旧文件，再独占发布。中断或竞争时 journal 指向原件。
      const ready = path.join(root, files.ready);
      const install = await installExclusive(temporary, ready);
      await replaceFile(target, capture, guard);
      try { await install(ready, target); }
      catch (error) {
        try { await install(capture, target); }
        catch (restoreError) { if (restoreError.code !== 'EEXIST') throw restoreError; }
        // 无覆盖发布遇上第三方新文件时，原件已被移出。立即存好实际被移开的版本。
        displaced = await readIfPresent(root, files.captured);
        if (displaced && displaced.hash !== previous.hash) await saveVersion(root, relative, displaced.raw, 'conflict');
        await cleanup(root, files);
        if (error.code === 'EEXIST') throw conflict();
        throw error;
      }
    }
    displaced = await readIfPresent(root, native && process.platform !== 'win32' ? files.exchange : files.captured);
    if (!displaced) throw new Error('保存时无法读取被替换的文件。');
    if (staged && displaced.mode !== previous.mode) {
      const mode = (await staged.stat()).mode & 0o777;
      await staged.chmod(mode & displaced.mode);
      await staged.sync();
    }
    if (displaced.hash !== previous.hash || displaced.mode !== previous.mode) {
      await saveVersion(root, relative, displaced.raw, 'conflict');
      await cleanup(root, files);
      throw Object.assign(new Error('保存时笔记在别处又有修改。应用版本已写入，外部版本已保存在「历史与草稿」中。'), { status: 409 });
    }
    await cleanup(root, files);
  } catch (error) {
    // 完全没有开始替换时可以清理。无法断定文件归属时保留登记和副本，重启后重新核对。
    if (!displaced && !await readIfPresent(root, files.captured) && !await readIfPresent(root, files.exchange)) {
      await cleanup(root, files);
    }
    throw error;
  } finally { await staged?.close(); }
}

async function deleteNote(root, relative, { expectedHash } = {}) {
  const changed = () => Object.assign(new Error('笔记已在别处修改，请刷新后再删除。'), { status: 409 });
  const previous = await require('./note').readNote(root, relative, { tolerateInvalid: true });
  if (expectedHash !== undefined && previous.hash !== expectedHash) throw changed();
  await saveVersion(root, relative, previous.raw, 'delete');

  const target = await ensureSafeFilePath(root, relative, { allowMissing: true });
  const files = await prepareCapture(root, relative, previous.hash, 'delete');
  const capture = path.join(root, files.captured);
  try {
    await replaceFile(target, capture, async () => {
      await ensureSafeTargetParent(root, capture);
      const current = await readIfPresent(root, relative);
      if (current?.hash !== previous.hash) throw changed();
    });
  } catch (error) {
    if (!await readIfPresent(root, files.captured)) await cleanup(root, files);
    if (error.code === 'ENOENT' || error.code === 'ELOOP') throw changed();
    throw error;
  }

  // 校验与改名之间也可能换入新文件。只在实际移出的内容已有副本时才清理。
  const captured = await readIfPresent(root, files.captured);
  if (!captured) throw new Error('删除时无法读取移出的笔记。');
  if (captured.hash !== previous.hash) {
    try {
      await ensureSafeTargetParent(root, target);
      await installExclusive(capture, target);
    } catch {
      // 原路径已被占用，或文件系统不支持独占还原。历史写入失败则保留日志及原件。
      await saveVersion(root, relative, captured.raw, 'delete');
    }
    await cleanup(root, files);
    throw changed();
  }
  await cleanup(root, files);
}

async function recoverInterruptedSaves(root, logger = console, { cardsOnly = false, offlineCopy = false } = {}) {
  let records;
  try {
    await ensureSafeFilePath(root, JOURNAL + '/.probe', { allowMissing: true });
    records = await fs.readdir(path.join(root, JOURNAL));
  } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const name of records) {
    const id = name.replace(/\.json$/, '');
    if (!UUID.test(id) || name !== id + '.json') continue;
    try {
      const record = JSON.parse(await fs.readFile(await ensureSafeFilePath(root, JOURNAL + '/' + name), 'utf8'));
      if (!isNotePath(record.path) || (cardsOnly && !record.path.startsWith('cards/')) || !/^[0-9a-f]{64}$/.test(record.hash)) continue;
      if (!offlineCopy && record.host !== hostname()) continue;
      if (!offlineCopy && Number.isSafeInteger(record.pid) && record.pid > 0) {
        try { process.kill(record.pid, 0); continue; } catch (error) { if (error.code !== 'ESRCH') continue; }
      }
      const files = locations(record.path, id);
      const target = await ensureSafeFilePath(root, record.path, { allowMissing: true });
      const captured = await readIfPresent(root, files.captured);
      if (captured && !await readIfPresent(root, record.path)) {
        try { await installExclusive(path.join(root, files.captured), target); }
        catch (error) {
          // 删除前已存过原版；无法独占还原时，下面先归档不同的捕获内容再清理。
          if (error.code !== 'EEXIST' && record.operation !== 'delete') throw error;
        }
      }
      const saved = captured || await readIfPresent(root, files.exchange);
      if (saved && saved.hash !== record.hash) await saveVersion(root, record.path, saved.raw, 'conflict');
      await cleanup(root, files);
    } catch (error) {
      if (offlineCopy) throw error;
      logger.warn?.('[vault] 未完成保存的副本已保留：' + error.message);
    }
  }
}

module.exports = { publishNote, deleteNote, recoverInterruptedSaves, moveExclusive };
