const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

// 这个库整体是派生数据：删掉它，扫一遍 Markdown 就能重建。
// 所以这里没有数据迁移逻辑——schema 版本对不上就整库重建，比写迁移脚本可靠得多。
// 版本号变了就整库重建。
//
// 不只是「表结构变了」要加，**解析逻辑变了也要加**：索引里存的是解析结果，
// 而增量扫描的快路径靠 mtime 判断，文件没动就不会重新解析。改了标题、标签或
// 分词的算法却不加版本号，旧笔记会一直挂着按旧逻辑算出来的值，直到有人手动
// 重建为止 —— 这种不一致极难察觉。整库是派生数据，重建很便宜，别省这一下。
//
// v2：notes 增加 data_json，把 frontmatter 整体存进索引（日记打点、后续的卡片
//     与实验记录都在 frontmatter 里，一列比每个模块加一张表省事）。
// v3：标题解析改动 —— YAML 把不带引号的 `title: 2026-08-06` 解析成 Date，
//     需要还原成原本的日期字面量。
// v4：新增 tasks 表，从笔记正文的 `- [ ]` 抽取。任务不新建存储，
//     真相是 Markdown 里那一行，这张表只是派生索引。
// v5–v7：文献标注、PDF 分块和大文件对账表（对应功能已在 Mini 中移除）。
// v8：删掉上面那几张表；只保留笔记、全文、标签、双链和待办。
// v9：表结构不变。待办改由 markdown-it 识别（代码块、公式块里的 `- [ ]` 不算），
//     附件嵌入（`![[图.png]]`）不再算双链。重建一次，旧索引里按老规则抽出的条目才会消失。
// v10：双链只去掉最后的 .md，重建含版本号等点分文件名的正向和反向链接。
// v11：重算 Markdown 一级标题和待办日期。
// v12：重算因围栏与行内代码边界变化而受影响的双链。
// v13：旧索引缺少仅用 CR 换行的公式块之后的双链。
// v14：notes 增加整数主键 id，notes_fts 的 rowid 与它对应。按 path 删全文索引行
//      要扫整张 FTS 表（path 列不建索引），全量重建随笔记数平方增长。
// v15：从旧项目的属性原文恢复带前导零的数字标题。
// v16：按阅读页规则重算转义双链与带点笔记名的反向链接。
// v17：支持转义井号（\#）双链，并保留未加引号的无效项目期限原文以便提示修正。
// v18：保存文件标识与纳秒级时间，识别外部保留 mtime 的等长改写。
const SCHEMA_VERSION = 18;

const SCHEMA = `
  -- 每篇笔记一行。body_raw / title_raw 是原文缓存，供 LIKE 兜底和渲染使用；
  -- 它不是第二个真相源，Markdown 文件才是。
  -- id 是 notes_fts 的 rowid：显式声明的整数主键不会被 VACUUM 重新编号。
  CREATE TABLE IF NOT EXISTS notes (
    id          INTEGER PRIMARY KEY,
    path        TEXT NOT NULL UNIQUE,
    section     TEXT NOT NULL DEFAULT '',
    title_raw   TEXT NOT NULL DEFAULT '',
    body_raw    TEXT NOT NULL DEFAULT '',
    data_json   TEXT NOT NULL DEFAULT '{}',
    hash        TEXT NOT NULL,
    size        INTEGER NOT NULL DEFAULT 0,
    mtime_ms    INTEGER NOT NULL DEFAULT 0,
    file_stamp  TEXT NOT NULL DEFAULT '',
    indexed_at  TEXT NOT NULL
  );

  -- 存的是分词后的 token 串，不是原文。索引与查询共用 segment.js 的分词器。
  CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
    path UNINDEXED,
    title,
    body,
    tokenize='unicode61'
  );

  CREATE TABLE IF NOT EXISTS tags (
    path TEXT NOT NULL,
    tag  TEXT NOT NULL,
    PRIMARY KEY (path, tag)
  );

  -- to_target 是笔记里写的原始目标（已去扩展名），to_path 是解析结果。
  -- 解析不到时 to_path 为空串，代表「链到一篇还没写的笔记」，这是正常状态。
  CREATE TABLE IF NOT EXISTS links (
    from_path TEXT NOT NULL,
    to_target TEXT NOT NULL,
    to_path   TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (from_path, to_target)
  );

  -- 任务是从正文里抽出来的派生数据，不是第二个真相源。
  -- 勾掉一个待办的正确做法是改 Markdown，然后重扫。
  CREATE TABLE IF NOT EXISTS tasks (
    path  TEXT NOT NULL,
    line  INTEGER NOT NULL,
    done  INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    due   TEXT,
    PRIMARY KEY (path, line)
  );

  CREATE INDEX IF NOT EXISTS notes_section_idx ON notes(section);
  CREATE INDEX IF NOT EXISTS notes_mtime_path_idx ON notes(mtime_ms DESC, path ASC);
  CREATE INDEX IF NOT EXISTS tasks_due_idx ON tasks(due);
  CREATE INDEX IF NOT EXISTS tasks_done_idx ON tasks(done);
  CREATE INDEX IF NOT EXISTS tasks_done_due_idx ON tasks(done, due);
  CREATE INDEX IF NOT EXISTS tags_tag_idx ON tags(tag);
  CREATE INDEX IF NOT EXISTS links_to_path_idx ON links(to_path);
`;

// 文件本身坏了（不是 SQLite、页损坏）。只认这两类：权限、磁盘满、被别的进程
// 锁住都不是「删掉重建」能解决的，删了反而把现场毁掉。better-sqlite3 报的是
// 扩展错误码（SQLITE_CORRUPT_INDEX 之类），所以按前缀认。
function isCorruption(error) {
  const code = String(error?.code || '');
  return code === 'SQLITE_NOTADB' || code.startsWith('SQLITE_CORRUPT');
}

// 页损坏的库往往能正常打开，要到查询时才报错；那时库正被整个进程共用，没法
// 当场换掉。于是先在旁边留个标记，下次启动时据此删掉重建。
function corruptionMarker(dbPath) {
  return `${dbPath}-corrupt`;
}

function removeDatabaseFiles(dbPath) {
  for (const suffix of ['', '-shm', '-wal']) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

function initializeDatabase(dbPath) {
  let db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');

    // schema 版本变了就重建。因为整库都是派生数据，丢掉没有代价，
    // 而写错的迁移脚本会静默产生坏索引。
    const currentVersion = db.pragma('user_version', { simple: true });
    if (currentVersion !== 0 && currentVersion !== SCHEMA_VERSION) {
      db.close();
      if (dbPath !== ':memory:') removeDatabaseFiles(dbPath);
      db = new Database(dbPath);
      db.pragma('journal_mode = WAL');
      db.pragma('foreign_keys = ON');
    }

    db.exec(SCHEMA);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
    return db;
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
}

function openDatabase(dbPath, { logger = console } = {}) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  // 索引库损坏（断电、云盘同步把 WAL 搅乱）时，用户能做的唯一一件事就是删掉
  // 它重建 —— 而它是派生数据，删掉没有任何代价。与其让应用起不来、再让用户
  // 去找 workstation.db 手工删，不如这里直接做。
  if (dbPath !== ':memory:' && fs.existsSync(corruptionMarker(dbPath))) {
    logger.warn?.(`[db] 上次运行发现索引库损坏，已删除并重建：${dbPath}`);
    removeDatabaseFiles(dbPath);
    fs.rmSync(corruptionMarker(dbPath), { force: true });
  }

  let db;
  try {
    db = initializeDatabase(dbPath);
  } catch (error) {
    if (dbPath === ':memory:' || !isCorruption(error)) throw error;
    logger.warn?.(`[db] 索引库损坏（${error.code}），已删除并重建：${dbPath}`);
    removeDatabaseFiles(dbPath);
    db = initializeDatabase(dbPath);
  }

  const taskSelect = `
    SELECT tasks.path, tasks.line, tasks.done, tasks.title, tasks.due,
           notes.title_raw AS noteTitle, notes.section, notes.hash
    FROM tasks JOIN notes ON notes.path = tasks.path
  `;
  const statements = {
    upsertNote: db.prepare(`
      INSERT INTO notes (path, section, title_raw, body_raw, data_json, hash, size, mtime_ms, file_stamp, indexed_at)
      VALUES (@path, @section, @titleRaw, @bodyRaw, @dataJson, @hash, @size, @mtimeMs, @fileStamp, @indexedAt)
      ON CONFLICT(path) DO UPDATE SET
        section    = excluded.section,
        title_raw  = excluded.title_raw,
        body_raw   = excluded.body_raw,
        data_json  = excluded.data_json,
        hash       = excluded.hash,
        size       = excluded.size,
        mtime_ms   = excluded.mtime_ms,
        file_stamp = excluded.file_stamp,
        indexed_at = excluded.indexed_at
    `),
    touchNote: db.prepare(`UPDATE notes SET mtime_ms = ?, size = ?, indexed_at = ?, file_stamp = ? WHERE path = ?`),
    deleteNote: db.prepare(`DELETE FROM notes WHERE path = ?`),
    noteId: db.prepare(`SELECT id FROM notes WHERE path = ?`).pluck(),
    deleteFts: db.prepare(`DELETE FROM notes_fts WHERE rowid = ?`),
    insertFts: db.prepare(`INSERT INTO notes_fts (rowid, path, title, body) VALUES (?, ?, ?, ?)`),
    deleteTags: db.prepare(`DELETE FROM tags WHERE path = ?`),
    insertTag: db.prepare(`INSERT OR IGNORE INTO tags (path, tag) VALUES (?, ?)`),
    deleteLinks: db.prepare(`DELETE FROM links WHERE from_path = ?`),
    deleteTasks: db.prepare(`DELETE FROM tasks WHERE path = ?`),
    insertTask: db.prepare(`INSERT OR REPLACE INTO tasks (path, line, done, title, due) VALUES (?, ?, ?, ?, ?)`),
    insertLink: db.prepare(`INSERT OR IGNORE INTO links (from_path, to_target, to_path) VALUES (?, ?, ?)`),
    allIndexed: db.prepare(`SELECT path, hash, size, mtime_ms AS mtimeMs, file_stamp AS fileStamp, indexed_at AS indexedAt FROM notes`),
    oneIndexed: db.prepare(`SELECT path, hash, size, mtime_ms AS mtimeMs, file_stamp AS fileStamp FROM notes WHERE path = ?`),
    allPaths: db.prepare(`SELECT path FROM notes ORDER BY path`),
    allPathsPluck: db.prepare(`SELECT path FROM notes ORDER BY path`).pluck(),
    getNote: db.prepare(`SELECT * FROM notes WHERE path = ?`),
    countNotes: db.prepare(`SELECT count(*) AS c FROM notes`),
    localChanges: db.prepare('SELECT total_changes()').pluck(),
    dataVersion: db.prepare('PRAGMA data_version').pluck(),
    listNoteTitles: db.prepare(`SELECT path, title_raw AS title FROM notes`),
    getNoteTitle: db.prepare(`SELECT title_raw FROM notes WHERE path = ?`).pluck(),
    graphNotes: db.prepare(`SELECT path, title_raw AS title, section, mtime_ms AS mtimeMs FROM notes ORDER BY path`),
    graphLinks: db.prepare(`SELECT from_path AS source, to_target AS target, to_path AS resolved FROM links ORDER BY from_path, to_target`),
    graphTags: db.prepare(`SELECT path, tag FROM tags ORDER BY path, tag`),
    linksFrom: db.prepare(`SELECT from_path, to_target, to_path FROM links WHERE from_path = ?`),
    allLinks: db.prepare(`SELECT from_path, to_target, to_path FROM links`),
    updateLinkTarget: db.prepare(`UPDATE links SET to_path = ? WHERE from_path = ? AND to_target = ?`),
    backlinks: db.prepare(`
      SELECT DISTINCT links.from_path AS path, notes.title_raw AS title, notes.section AS section
      FROM links
      JOIN notes ON notes.path = links.from_path
      WHERE links.to_path = ? AND links.from_path != ?
      ORDER BY notes.path
    `),
    backlinksWithBody: db.prepare(`
      SELECT path, title_raw AS title, section, body_raw AS body FROM notes
      WHERE path IN (SELECT from_path FROM links WHERE to_path = ? AND from_path != ?)
      ORDER BY path
    `),
    outboundLinks: db.prepare(`
      SELECT links.to_target AS target, links.to_path AS path, notes.title_raw AS title
      FROM links LEFT JOIN notes ON notes.path = links.to_path
      WHERE links.from_path = ? ORDER BY links.to_target
    `),
    listTasksOpen: db.prepare(`
      ${taskSelect}
      WHERE tasks.done = 0
      ORDER BY tasks.path, tasks.line
    `),
    listTasksAll: db.prepare(`
      ${taskSelect}
      ORDER BY tasks.path, tasks.line
    `),
    todayCounts: db.prepare(`
      SELECT (SELECT count(*) FROM tasks) AS total,
             (SELECT count(*) FROM tasks WHERE done = 0) AS open,
             (SELECT max(due) FROM (
                SELECT due FROM tasks WHERE done = 0 AND due > ? ORDER BY due LIMIT ?
             )) AS upcomingEnd
    `),
    todayTasks: db.prepare(`
      ${taskSelect}
      WHERE tasks.done = 0 AND tasks.due <= ?
      ORDER BY tasks.path, tasks.line
    `),
    calendarTasks: db.prepare(`
      ${taskSelect}
      WHERE tasks.done = 0 AND tasks.due BETWEEN ? AND ?
      ORDER BY tasks.path, tasks.line
    `),
    undatedCount: db.prepare(`SELECT count(*) FROM tasks WHERE done = 0 AND (due IS NULL OR due = '')`).pluck(),
    countOverdueTasks: db.prepare(`SELECT count(*) FROM tasks WHERE done = 0 AND due IS NOT NULL AND due < ?`).pluck(),
    hasAnyTask: db.prepare(`SELECT 1 FROM tasks LIMIT 1`).pluck(),
    hasKnowledgeNote: db.prepare(`SELECT 1 FROM notes WHERE section != 'calendar' LIMIT 1`).pluck(),
    listNotePaths: db.prepare(`SELECT path FROM notes`).pluck(),
    listItems: db.prepare(`
      SELECT path, title_raw AS title, data_json AS dataJson, hash, mtime_ms AS mtimeMs
      FROM notes WHERE section = ? ORDER BY path
    `),
    listTags: db.prepare(`
      SELECT tag, count(*) AS count FROM tags GROUP BY tag ORDER BY count DESC, tag ASC
    `),
    listSections: db.prepare(`
      SELECT section, count(*) AS count
      FROM notes
      WHERE section != ''
      GROUP BY section
      ORDER BY section
    `)
  };

  // 一篇笔记的全部派生行一次性替换。分成多条语句写会在崩溃时留下
  // notes 有行但 notes_fts 没行这类不一致状态。
  function writeNoteRows(record) {
    statements.upsertNote.run({
      path: record.path,
      section: record.section,
      titleRaw: record.title,
      bodyRaw: record.body,
      dataJson: JSON.stringify(record.data || {}),
      hash: record.hash,
      size: record.size,
      mtimeMs: record.mtimeMs,
      fileStamp: record.fileStamp || '',
      indexedAt: record.indexedAt
    });

    const id = statements.noteId.get(record.path);
    statements.deleteFts.run(id);
    statements.insertFts.run(id, record.path, record.titleTokens, record.bodyTokens);

    statements.deleteTags.run(record.path);
    for (const tag of record.tags) statements.insertTag.run(record.path, tag);

    statements.deleteLinks.run(record.path);
    for (const link of record.links) {
      statements.insertLink.run(record.path, link.target, link.toPath || '');
    }

    statements.deleteTasks.run(record.path);
    for (const task of record.tasks || []) {
      statements.insertTask.run(record.path, task.line, task.done ? 1 : 0, task.title, task.due);
    }
  }
  const replaceOne = db.transaction(writeNoteRows);
  const runBatch = db.transaction(operation => operation());

  const removeNote = db.transaction(notePath => {
    const id = statements.noteId.get(notePath);
    statements.deleteNote.run(notePath);
    if (id !== undefined) statements.deleteFts.run(id);
    statements.deleteTags.run(notePath);
    statements.deleteLinks.run(notePath);
    statements.deleteTasks.run(notePath);
    // 指向这篇的链接不删：笔记被删掉后，那些链接变回「待建」状态，
    // 而不是凭空消失。重新解析时 to_path 会被置空。
  });

  // 总改动数覆盖本连接写入，data_version 覆盖其他连接。
  // 事务内可能读到随后回滚的内容，不复用或发布缓存。
  function indexRevision() {
    return db.inTransaction ? null : statements.localChanges.get() + ':' + statements.dataVersion.get();
  }
  let titleSnapshot;
  return {
    raw: db,
    indexRevision,

    /**
     * 调用方遇到数据库错误时报上来。是损坏就留标记，下次启动重建，并返回 true
     * 好让调用方把提示改成「重启即可恢复」。
     */
    reportError(error) {
      if (dbPath === ':memory:' || !isCorruption(error)) return false;
      try {
        fs.writeFileSync(corruptionMarker(dbPath), `${error.code}\n`, 'utf8');
      } catch {}
      return true;
    },

    // 全量扫描已按批包在事务里；逐篇再建 SAVEPOINT 会强制 FTS5 反复刷出小索引段。
    // 单篇写入和未显式加入该批次的调用仍有独立的回滚边界。
    replaceNote(record, { batch = false } = {}) {
      if (batch && db.inTransaction) writeNoteRows(record);
      else replaceOne(record);
    },
    removeNote,

    touchNote(notePath, mtimeMs, size, indexedAt, fileStamp = '') {
      statements.touchNote.run(mtimeMs, size, indexedAt, fileStamp, notePath);
    },

    listIndexed() {
      return statements.allIndexed.all();
    },

    // 单篇的索引元信息。增量扫描只关心少数几个路径，没必要把整张表拉进内存
    // 再建一个 Map —— 全量扫描才需要那样做。
    getIndexed(notePath) {
      return statements.oneIndexed.get(notePath);
    },

    listPaths() {
      return statements.allPathsPluck.all();
    },

    /** 渲染双链时用来把 [[路径]] 显示成笔记标题。 */
    listNoteTitles() {
      const revision = indexRevision();
      if (revision === null) return statements.listNoteTitles.all();
      if (titleSnapshot?.revision === revision) return titleSnapshot.rows;
      titleSnapshot = null;
      const rows = statements.listNoteTitles.all();
      if (rows.length <= 10000 && rows.reduce((n, row) => n + row.path.length + row.title.length, 0) <= 1000000) {
        for (const row of rows) Object.freeze(row);
        titleSnapshot = { revision, rows: Object.freeze(rows) };
      }
      return rows;
    },

    getNoteTitle(notePath) {
      return statements.getNoteTitle.get(notePath);
    },

    // 图谱只读三组窄列；不要把全库正文、frontmatter 或 FTS 数据带进画布快照。
    graphRows() {
      return {
        notes: statements.graphNotes.all(),
        links: statements.graphLinks.all(),
        tags: statements.graphTags.all()
      };
    },

    getNote(notePath) {
      return statements.getNote.get(notePath);
    },

    countNotes() {
      return statements.countNotes.get().c;
    },

    countOverdueTasks(today) {
      return statements.countOverdueTasks.get(today);
    },

    hasAnyTask() {
      return statements.hasAnyTask.get() !== undefined;
    },

    hasKnowledgeNote() {
      return statements.hasKnowledgeNote.get() !== undefined;
    },

    listNotePaths() {
      return statements.listNotePaths.all();
    },

    inTransaction: runBatch,

    /**
     * 只解析指定几篇笔记「射出去」的链接。
     *
     * 笔记内容改了但没有增删文件时，受影响的只有它自己那几条链接：别人指向
     * 它的链接早就解析过了，它的路径也没变。这时候没必要扫全表 —— 一个几千篇
     * 的 vault 里链接有十几万行，每敲一次保存都全量重解析是纯浪费。
     *
     * 有笔记新增或删除时不能用这个函数：那会改变**其它**笔记里「待建链接」的
     * 解析结果，必须走 resolveAllLinks。
     */
    resolveLinksFrom: db.transaction((paths, resolve) => {
      let changed = 0;
      for (const notePath of paths) {
        for (const row of statements.linksFrom.all(notePath)) {
          const resolved = resolve(row.to_target) || '';
          if (resolved !== row.to_path) {
            statements.updateLinkTarget.run(resolved, row.from_path, row.to_target);
            changed += 1;
          }
        }
      }
      return changed;
    }),

    // 新增或删除笔记后，所有链接的解析结果都可能变化：新写的笔记会让
    // 之前的「待建」链接变成有效链接。这一步是纯内存查表，很便宜。
    resolveAllLinks: db.transaction(resolve => {
      let changed = 0;
      for (const row of statements.allLinks.all()) {
        const resolved = resolve(row.to_target) || '';
        if (resolved !== row.to_path) {
          statements.updateLinkTarget.run(resolved, row.from_path, row.to_target);
          changed += 1;
        }
      }
      return changed;
    }),

    backlinks(notePath) {
      // 同一篇笔记用两种写法（[[B]] 和 [[research/B]]）链过来只算一次；自己链自己不算反链。
      return statements.backlinks.all(notePath, notePath);
    },

    backlinksWithBody(notePath) {
      // 先在轻量的路径列上去重，不让 DISTINCT 拷贝整篇正文。
      return statements.backlinksWithBody.all(notePath, notePath);
    },

    outboundLinks(notePath) {
      return statements.outboundLinks.all(notePath);
    },

    listTasks({ includeDone = false } = {}) {
      const rows = (includeDone ? statements.listTasksAll : statements.listTasksOpen).all();
      for (let i = 0; i < rows.length; i += 1) rows[i].done = rows[i].done === 1;
      return rows;
    },

    // 月历只取当前六周的明细。未排期只需一个数，两次查询使用同一份索引快照。
    listCalendarTasks: db.transaction((from, to) => {
      const rows = statements.calendarTasks.all(from, to);
      for (const row of rows) row.done = false;
      return { rows, undatedCount: statements.undatedCount.get() };
    }),

    // 今日页的总数与明细取同一快照。索引只用来确定日期范围，同一天的
    // 待办全部保留，交给原排序比较路径、行号，不能在 SQL 中直接截断。
    listTodayTasks: db.transaction((today, forecastEnd, upcomingLimit) => {
      const { total, open, upcomingEnd } = statements.todayCounts.get(today, upcomingLimit);
      const rows = statements.todayTasks.all(upcomingEnd > forecastEnd ? upcomingEnd : forecastEnd);
      for (const row of rows) row.done = false;
      return { total, open, rows };
    }),

    /** 某个分区里带状态的条目，供 E6 看板使用。 */
    listItems(section) {
      return statements.listItems.all(section);
    },

    listTags() {
      return statements.listTags.all();
    },

    listSections() {
      return statements.listSections.all();
    },

    close() {
      titleSnapshot = null;
      db.close();
    }
  };
}

module.exports = { openDatabase, isCorruption, SCHEMA_VERSION };
