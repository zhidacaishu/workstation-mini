const fsp = require('node:fs/promises');
const path = require('node:path');

const { tokenizeToText } = require('../segment');
const { toAbsolute, isSafeRelativePath, toPosix } = require('./paths');
const { listNotes, parseNote, NOTE_EXTENSION } = require('./note');
const { fileStamp, mayShareTimestamp } = require('./file-stamp');
const { parseWikilinks, buildResolver } = require('./wikilink');
const { extractTasks } = require('../tasks');
const { stripMachineDirectives } = require('../machineDirectives');

const FAILURE_LIMIT = 50;
const SCAN_CONCURRENCY = 24;

function sameEntry(left, right) {
  return Boolean(
    left
    && right
    && left.dev === right.dev
    && left.ino === right.ino
    && (left.ino !== 0 && left.ino !== 0n || left.dev !== 0 && left.dev !== 0n)
  );
}

function sameEntries(left, right) {
  return left.length === right.length
    && left.every((entry, index) => sameEntry(entry, right[index]));
}

// 同一篇笔记在打开前后、读完后都要重新核验目录项。只复用通过边界
// 检查的路径字符串，不能复用上一次的 lstat 结果来判断文件身份。
function inspectionPaths(vaultDir, relativePath) {
  const paths = [toAbsolute(vaultDir, relativePath)];
  const relative = toPosix(relativePath);
  for (let i = relative.indexOf('/'); i !== -1; i = relative.indexOf('/', i + 1)) {
    paths.push(path.dirname(paths.at(-1)));
  }
  return paths.reverse();
}

async function inspectRelativePath(fsOps, paths, dirCache = null) {
  const entries = [];
  for (let index = 0; index < paths.length; index += 1) {
    const final = index === paths.length - 1;
    const current = paths[index];
    // 仅缓存已确认有效的祖先目录，不缓存 ENOENT 或异常等负结果，
    // 避免某次瞬时缺失把同目录下后续正常笔记一并误判为已删除。
    if (!final && dirCache) {
      const cached = dirCache.get(current);
      if (cached) {
        entries.push(cached);
        continue;
      }
    }
    let stats;
    try {
      stats = await fsOps.lstat(current, { bigint: true });
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (stats.isSymbolicLink() || (final ? !stats.isFile() : !stats.isDirectory())) return null;
    if (!final && dirCache) dirCache.set(current, stats);
    entries.push(stats);
  }
  return entries;
}

async function openVerifiedFile(fsOps, paths) {
  const before = await inspectRelativePath(fsOps, paths);
  if (!before) return null;

  let handle;
  try {
    handle = await fsOps.open(paths.at(-1), 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  try {
    const [stats, identity] = await Promise.all([
      handle.stat(),
      handle.stat({ bigint: true })
    ]);
    const after = await inspectRelativePath(fsOps, paths);
    if (!stats.isFile() || !after || !sameEntries(before, after) || !sameEntry(identity, after.at(-1))) {
      await handle.close();
      return null;
    }
    return { handle, stats, entries: after };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

function createIndexer({
  db,
  vaultDir,
  now = () => new Date().toISOString(),
  onProgress = null,
  fsOps = fsp,
  listNotesFn = listNotes,
  readOpenedFile = handle => handle.readFile('utf8'),
  platform = process.platform
}) {
  fsOps = { ...fsp, ...fsOps };
  let queue = Promise.resolve();
  let generation = 0;
  let failureMap = new Map();
  let status = {
    phase: 'indexing',
    scanKind: 'initial',
    generation,
    done: 0,
    total: 0,
    failureTotal: 0,
    failures: [],
    failuresTruncated: false,
    fatal: null,
    updatedAt: now()
  };

  function enqueue(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  function publicFailures() {
    const failures = [...failureMap.values()]
      .sort((left, right) => left.path.localeCompare(right.path, 'zh-CN'));
    return {
      failureTotal: failures.length,
      failures: failures.slice(0, FAILURE_LIMIT).map(failure => ({ ...failure })),
      failuresTruncated: failures.length > FAILURE_LIMIT
    };
  }

  function publish(patch) {
    status = {
      ...status,
      ...patch,
      ...publicFailures(),
      updatedAt: now()
    };
    onProgress?.(getStatus());
  }

  function getStatus() {
    return {
      ...status,
      failures: status.failures.map(failure => ({ ...failure })),
      fatal: status.fatal ? { ...status.fatal } : null
    };
  }

  function beginScan(scanKind, total) {
    generation += 1;
    publish({
      phase: 'indexing',
      scanKind,
      generation,
      done: 0,
      total,
      fatal: null
    });
  }

  /**
   * 单个文件出的错只记在这个文件名下，扫描接着往下走。以前只认权限错误和 YAML
   * 错误，其余一律让整轮扫描失败：一个 `---toml` 开头的笔记、一个带冒号的论文
   * 标题文件名，就能让排在后面的笔记都进不了索引、删除也不再生效。
   * 数据库错误不经过这里（写库在 indexOne 的 try 之外），仍按整轮失败处理。
   */
  function classifyFileError(relativePath, error, stage) {
    if (stage === 'name') {
      return {
        path: relativePath,
        code: 'unsafe-name',
        reason: '文件名在 Windows 上不可用（含 : ? * " < > | 等字符、以点或空格结尾，或是 CON、AUX 这类保留名），请改名',
        retryable: false
      };
    }
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
      return {
        path: relativePath,
        code: 'read-denied',
        reason: '文件暂时无法读取',
        retryable: true
      };
    }
    if (stage === 'parse') {
      return {
        path: relativePath,
        code: 'invalid-frontmatter',
        reason: error?.name === 'FrontmatterError' ? error.message : '属性区（frontmatter）格式有误，点路径打开后修复',
        retryable: true
      };
    }
    return {
      path: relativePath,
      code: 'read-failed',
      reason: `文件读取失败（${error?.code || error?.message || '未知错误'}）`,
      retryable: true
    };
  }

  function fatalFor(error) {
    if (db.reportError?.(error)) {
      return {
        code: 'database-corrupt',
        reason: '索引数据库已损坏，重启应用后会自动重建',
        retryable: false
      };
    }
    const database = /sqlite/i.test(String(error?.code || ''))
      || /database|sqlite/i.test(String(error?.message || ''));
    return {
      code: database ? 'database-error' : 'index-system-error',
      reason: database ? '索引数据库操作失败' : '索引扫描遇到系统错误',
      retryable: true
    };
  }

  async function readRecord(relativePath, opened, previous) {
    const indexedAt = now();
    let raw;
    try {
      raw = await readOpenedFile(opened.handle, relativePath);
    } catch (error) {
      error.indexStage = 'read';
      throw error;
    }

    try {
      const note = parseNote(relativePath, raw, opened.stats);
      const stamp = fileStamp(opened.entries.at(-1));
      // 保存后的监听事件、Git 刷新 mtime 或强制重读都可能拿到同一份内容。
      // 保留解析校验和读后路径核验，只跳过不会提交的分词、双链和待办。
      if (previous && note.hash === previous.hash) {
        return { hash: note.hash, size: note.size, mtimeMs: note.mtimeMs, fileStamp: stamp, indexedAt };
      }
      const visibleBody = stripMachineDirectives(note.body);
      const links = parseWikilinks(visibleBody);
      return {
        ...note,
        fileStamp: stamp,
        titleTokens: tokenizeToText(note.title),
        bodyTokens: tokenizeToText([note.title, note.tags.join(' '), visibleBody].join('\n')),
        links: dedupeLinks(links),
        tasks: extractTasks(visibleBody),
        indexedAt
      };
    } catch (error) {
      error.indexStage = 'parse';
      throw error;
    }
  }

  function dedupeLinks(links) {
    const seen = new Map();
    for (const link of links) {
      if (!seen.has(link.target)) seen.set(link.target, { target: link.target, toPath: '' });
    }
    return [...seen.values()];
  }

  async function prepareIndexOne(relativePath, previous, force, dirCache = null, initial = false) {
    if (!isSafeRelativePath(relativePath)) {
      return { kind: 'failed', failure: classifyFileError(relativePath, null, 'name') };
    }
    let opened;
    let record;
    try {
      const paths = inspectionPaths(vaultDir, relativePath);
      // 快路径只用 lstat：周期对账每 30 秒把整个资料库过一遍，绝大多数笔记没变，
      // 不该为了比一下 mtime 就把几千个文件逐个打开。
      if (!force && previous) {
        const entries = await inspectRelativePath(fsOps, paths, dirCache);
        if (!entries) return { kind: 'missing' };
        const stats = entries.at(-1);
        // 离线期间没有文件监听。启动时补读上次索引和写入落在同一刻度的笔记。
        if (fileStamp(stats) === previous.fileStamp
          && !(initial && mayShareTimestamp(stats, Date.parse(previous.indexedAt)))) return { kind: 'unchanged' };
      }
      opened = await openVerifiedFile(fsOps, paths);
      if (!opened) return { kind: 'missing' };
      record = await readRecord(relativePath, opened, previous);
      const currentEntries = await inspectRelativePath(fsOps, paths);
      if (!currentEntries || !sameEntries(opened.entries, currentEntries)) return { kind: 'missing' };
    } catch (error) {
      return { kind: 'failed', failure: classifyFileError(relativePath, error, error.indexStage || 'read') };
    } finally {
      await opened?.handle.close().catch(() => {});
    }

    if (!previous) {
      return { kind: 'added', action: 'replace', record };
    }
    if (record.hash === previous.hash) {
      const { mtimeMs, size, indexedAt, fileStamp } = record;
      return { kind: 'unchanged', action: 'touch', relativePath, mtimeMs, size, indexedAt, fileStamp };
    }
    return { kind: 'updated', action: 'replace', record };
  }

  function commitPrepared(prepared, options) {
    if (prepared.action === 'replace') db.replaceNote(prepared.record, options);
    else if (prepared.action === 'touch') db.touchNote(prepared.relativePath, prepared.mtimeMs, prepared.size, prepared.indexedAt, prepared.fileStamp);
    return prepared;
  }

  async function indexOne(relativePath, previous, force) {
    return commitPrepared(await prepareIndexOne(relativePath, previous, force));
  }

  // 笔记事务和链接解析分开提交。重启或扫描失败后补做解析，文件原文可能完全没变。
  let linksNeedRepair = true;
  function reresolveLinks(stats, touched, force = false) {
    if (linksNeedRepair || force || stats.added || stats.removed) {
      db.resolveAllLinks(buildResolver(db.listPaths()));
      linksNeedRepair = false;
    } else if (stats.updated) {
      db.resolveLinksFrom(touched, buildResolver(db.listPaths()));
    }
  }

  function finishScan(scanKind, done, total, stats) {
    const phase = failureMap.size ? 'degraded' : 'ready';
    publish({ phase, scanKind, done, total, fatal: null });
    return { ...stats, phase, failureTotal: failureMap.size };
  }

  function failScan(scanKind, error) {
    linksNeedRepair = true;
    publish({ phase: 'error', scanKind, fatal: fatalFor(error) });
    throw error;
  }

  async function scanOnce(options = {}) {
    const { force = false, kind = 'full', forcePaths = new Set() } = options;
    const stats = { added: 0, updated: 0, removed: 0, unchanged: 0 };
    try {
      const unreadable = [];
      const onDisk = await listNotesFn(vaultDir, { onUnreadable: directory => unreadable.push(directory) });
      const eligibleSet = new Set();
      const indexed = new Map();
      for (const row of db.listIndexed()) indexed.set(row.path, row);
      const touched = [];
      const nextFailures = new Map();
      // 读不了的子文件夹只记一条失败项，扫描照常往下走；里面已经入库的笔记保留上次的
      // 索引，不能因为这一轮看不见就当成删除。
      for (const directory of unreadable) {
        nextFailures.set(directory, {
          path: directory,
          code: 'folder-read-denied',
          reason: '文件夹暂时无法读取，里面的笔记保留上次的索引',
          retryable: true
        });
        const prefix = `${directory}/`;
        for (const indexedPath of indexed.keys()) {
          if (indexedPath.startsWith(prefix)) eligibleSet.add(indexedPath);
        }
      }
      beginScan(kind, onDisk.length);
      let done = 0;
      const dirCache = new Map();
      const runBatch = typeof db.inTransaction === 'function' ? db.inTransaction : fn => fn();

      for (let offset = 0; offset < onDisk.length; offset += SCAN_CONCURRENCY) {
        const chunk = onDisk.slice(offset, offset + SCAN_CONCURRENCY);
        const prepared = await Promise.all(chunk.map(relativePath => (
          prepareIndexOne(relativePath, indexed.get(relativePath), force || (forcePaths.size > 0 && forcePaths.has(aliasKey(relativePath))), dirCache, kind === 'initial')
        )));
        const hasWrites = prepared.some(item => item.action);
        if (hasWrites) {
          runBatch(() => {
            for (let i = 0; i < prepared.length; i += 1) commitPrepared(prepared[i], { batch: true });
          });
        }
        for (let i = 0; i < chunk.length; i += 1) {
          const relativePath = chunk[i];
          const result = prepared[i];
          if (result.kind === 'failed') {
            eligibleSet.add(relativePath);
            nextFailures.set(relativePath, result.failure);
          } else if (result.kind !== 'missing') {
            eligibleSet.add(relativePath);
            stats[result.kind] += 1;
            if (result.kind === 'added' || result.kind === 'updated') touched.push(relativePath);
          }
          done += 1;
          if (done % 50 === 0 || done === onDisk.length) publish({ done, total: onDisk.length });
        }
      }

      const toRemove = [];
      for (const indexedPath of indexed.keys()) {
        if (!eligibleSet.has(indexedPath)) toRemove.push(indexedPath);
      }
      if (toRemove.length) {
        runBatch(() => {
          for (let i = 0; i < toRemove.length; i += 1) {
            db.removeNote(toRemove[i]);
            stats.removed += 1;
          }
        });
      }

      reresolveLinks(stats, touched, force);
      failureMap = nextFailures;
      return finishScan(kind, onDisk.length, onDisk.length, stats);
    } catch (error) {
      return failScan(kind, error);
    }
  }

  function candidatesFrom(paths) {
    return [...new Set(
      paths
        .map(value => toPosix(value))
        .filter(value => value.toLowerCase().endsWith(NOTE_EXTENSION) && isSafeRelativePath(value))
        .filter(value => !value.split('/').some(segment => segment.startsWith('.') || segment === 'node_modules'))
    )];
  }

  /**
   * 文件名不合规（带冒号、以点结尾……）的失败记录进不了增量扫描的候选：路径本身就
   * 不安全，不能拿去读。但用户把文件改了名以后，旧名字的失败项得能消掉，否则横幅要
   * 挂到下一次全量对账。这里只问一句「还在不在」，不读内容。
   */
  async function dropVanishedFailures(paths, candidates) {
    const safe = new Set(candidates);
    for (const value of paths) {
      const relativePath = toPosix(value);
      if (safe.has(relativePath) || !failureMap.has(relativePath)) continue;
      const segments = relativePath.split('/');
      if (path.isAbsolute(relativePath) || segments.some(segment => !segment || segment === '.' || segment === '..')) continue;
      try {
        await fsOps.lstat(path.join(vaultDir, ...segments));
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') failureMap.delete(relativePath);
      }
    }
  }

  // macOS 默认 APFS 既不区分大小写，也不区分 Unicode 规范化形式（NFC / NFD）；
  // 增量扫描收到删除事件时无法再对缺失路径取 realpath，因此别名键必须同时做 NFC 归一化。
  function aliasKey(value) {
    const text = String(value || '');
    return platform === 'darwin' ? text.normalize('NFC').toLowerCase() : text.toLowerCase();
  }

  async function needsCaseReconciliation(candidates) {
    // Windows 和 macOS 的默认磁盘都不区分大小写。少数区分大小写的卷上多做一次对账
    // 只是多扫一遍，结果不变。
    if ((platform !== 'win32' && platform !== 'darwin') || candidates.length === 0) return false;
    let root;
    try { root = await fsOps.realpath(vaultDir); } catch { return false; }

    // 先检查候选路径在磁盘上的真实拼写；若与传入路径不同，立刻触发对账，无需查库。
    // 对齐的候选统一做完整 Unicode 大小写归一化（macOS 同步做 NFC 归一化），
    // 再仅拉取 path 单列线性核对，避免构造全表 Map 与行对象。
    const lookupKeys = new Map();
    const recordTarget = target => {
      const key = aliasKey(target);
      if (!lookupKeys.has(key)) lookupKeys.set(key, target);
      else if (lookupKeys.get(key) !== target) lookupKeys.set(key, null);
    };
    for (const candidate of candidates) {
      try {
        // 只用实际拼写判断是否需要对账，不把跟随链接的结果直接拿去入库。
        const actual = toPosix(path.relative(root, await fsOps.realpath(toAbsolute(vaultDir, candidate))));
        if (actual !== candidate) return true;
        recordTarget(actual);
      } catch (error) {
        if (error.code === 'ENOENT') recordTarget(candidate);
        // 普通删除只清理该路径；其他大小写或 NFC/NFD 变体的索引行才需要按磁盘拼写对账。
        // 权限等读取错误交给原有逐文件检查，不能把失败误当删除。
      }
    }
    if (lookupKeys.size === 0) return false;

    // 从未成功入库的文件也可能留下失败记录，删除别名时必须一并对账。
    for (const failedPath of failureMap.keys()) {
      const expected = lookupKeys.get(aliasKey(failedPath));
      if (expected !== undefined && (expected === null || failedPath !== expected)) return true;
    }
    const knownPaths = typeof db.listNotePaths === 'function'
      ? db.listNotePaths()
      : db.listIndexed().map(row => row.path);
    for (let i = 0; i < knownPaths.length; i += 1) {
      const knownPath = knownPaths[i];
      const expected = lookupKeys.get(aliasKey(knownPath));
      if (expected !== undefined && (expected === null || knownPath !== expected)) return true;
    }
    return false;
  }

  async function scanPathsOnce(paths, options = {}) {
    const { kind = 'incremental' } = options;
    const stats = { added: 0, updated: 0, removed: 0, unchanged: 0 };
    const touched = [];
    const candidates = candidatesFrom(paths);
    let done = 0;

    try {
      await dropVanishedFailures(paths, candidates);
      if (await needsCaseReconciliation(candidates)) {
        // 核对目录拼写，但只强制读取本批路径；其他笔记保留文件状态快路径。
        return await scanOnce({ kind, forcePaths: new Set([...candidates, ...failureMap.keys()].map(aliasKey)) });
      }
      beginScan(kind, candidates.length);
      for (const relativePath of candidates) {
        const previous = db.getIndexed(relativePath);
        let link;
        try {
          link = await fsOps.lstat(toAbsolute(vaultDir, relativePath));
        } catch (error) {
          if (error.code !== 'ENOENT') {
            failureMap.set(relativePath, classifyFileError(relativePath, error, 'read'));
            done += 1;
            publish({ done, total: candidates.length });
            continue;
          }
        }
        if (link?.isSymbolicLink()) {
          failureMap.delete(relativePath);
          if (previous) {
            db.removeNote(relativePath);
            stats.removed += 1;
          }
          done += 1;
          publish({ done, total: candidates.length });
          continue;
        }

        const result = await indexOne(relativePath, previous, true);
        if (result.kind === 'failed') {
          failureMap.set(relativePath, result.failure);
        } else if (result.kind === 'missing') {
          failureMap.delete(relativePath);
          if (previous) {
            db.removeNote(relativePath);
            stats.removed += 1;
          }
        } else {
          failureMap.delete(relativePath);
          stats[result.kind] += 1;
          if (result.kind === 'added' || result.kind === 'updated') touched.push(relativePath);
        }
        done += 1;
        publish({ done, total: candidates.length });
      }

      reresolveLinks(stats, touched);
      return finishScan(kind, candidates.length, candidates.length, stats);
    } catch (error) {
      return failScan(kind, error);
    }
  }

  // 已经排队、还没开始的那一轮全量扫描。周期对账每 30 秒来一次，盘慢（云盘占位
  // 文件、网络盘）时一轮扫不完，下一轮又排进来；不合并的话队列越排越长，保存时的
  // 增量扫描要等前面所有全量扫描跑完。还没开始的一轮可以直接升级成强制重扫、
  // 换成更显眼的种类，结果对所有请求方都成立。
  let pendingFull = null;

  function scan(options = {}) {
    if (Array.isArray(options.paths)) {
      const { paths, kind = 'incremental' } = options;
      return enqueue(() => scanPathsOnce(paths, { kind }));
    }
    const mergeable = !options.forcePaths;
    if (mergeable && pendingFull) {
      if (options.force) pendingFull.options.force = true;
      if ((options.kind || 'full') !== 'background') pendingFull.options.kind = options.kind || 'full';
      return pendingFull.promise;
    }
    const entry = { options: { ...options } };
    entry.promise = enqueue(() => {
      if (pendingFull === entry) pendingFull = null;
      return scanOnce(entry.options);
    });
    if (mergeable) pendingFull = entry;
    return entry.promise;
  }

  function retry() {
    return enqueue(() => {
      if (status.phase === 'ready') {
        return { skipped: '索引没有失败项', phase: 'ready', failureTotal: 0 };
      }
      // 文件夹级的失败项只能靠重新遍历来确认，增量重试读不到它。
      const folderFailure = [...failureMap.values()].some(failure => failure.code === 'folder-read-denied');
      if (status.phase === 'degraded' && failureMap.size && !folderFailure) {
        return scanPathsOnce([...failureMap.keys()], { kind: 'retry' });
      }
      return scanOnce({ force: true, kind: 'retry' });
    });
  }

  function idle() {
    return queue;
  }

  return { scan, retry, getStatus, idle };
}

module.exports = { createIndexer };
