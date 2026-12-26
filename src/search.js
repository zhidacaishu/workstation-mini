const { tokenize, toMatchExpression } = require('./segment');
const { detached, decodeUtf8, canTranscode } = require('./strings');

const DEFAULT_LIMIT = 50;
const SNIPPET_RADIUS = 40;
const PREFIX_LENGTH = 1024;

// SQLite LIKE 的通配符要转义，否则用户搜「100%」会变成「以 100 开头的任意内容」。
function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, character => `\\${character}`);
}

function snippetNeedles(query) {
  return [query, ...tokenize(query)].filter(Boolean).map(needle => String(needle).toLowerCase());
}

/** 用原文做摘要，避免显示 FTS5 分词时插入的空格。 */
function buildSnippet(bodyRaw, query, title = '') {
  return snippetFrom(String(bodyRaw || ''), snippetNeedles(query), title);
}

// 只读了开头时，null 表示尚不能确定摘要，需要取全文。不能提前用分词
// 命中替代完整查询词，也不能把截断的标题当作真正的第一行。
function snippetFrom(source, needles, title, partial = false) {
  const long = source.length > PREFIX_LENGTH;
  // 截断点可能恰好落在标题的 CR 和 LF 之间。
  if (partial && source.endsWith('\r')) return null;
  const heading = source.match(/^\s*# [^\r\n]*(?:\r?\n|$)/);
  if (title && heading) {
    if (partial && !heading[0].endsWith('\n')) return null;
    const headingTitle = heading[0].trim().replace(/^#\s+/, '').replace(/\s+#+\s*$/, '').trim();
    if (headingTitle === String(title).trim()) source = source.slice(heading[0].length);
  }
  // 保留单个普通空格，长英文段落不必为每个单词分配一次替换结果。
  const body = source.replace(/ \s+|[^\S ]\s*/g, ' ').trim();
  const lower = needles.length ? body.toLowerCase() : '';
  let position = -1;
  for (const needle of needles) {
    position = lower.indexOf(needle);
    if (position !== -1 || partial) break;
  }
  // Σ 的小写形式受后文影响。其余情况只在匹配和右侧省略号都确定时使用前缀。
  if (partial && (position < 0 || position + Math.max(needles[0].length, SNIPPET_RADIUS * 2) >= body.length
    || body.includes('Σ'))) return null;
  let snippet;
  if (position < 0) snippet = body.slice(0, SNIPPET_RADIUS * 2);
  else {
    const start = Math.max(0, position - SNIPPET_RADIUS);
    const end = Math.min(body.length, position + SNIPPET_RADIUS * 2);
    snippet = (start > 0 ? '…' : '') + body.slice(start, end) + (end < body.length ? '…' : '');
  }
  return long ? detached(snippet) : snippet;
}

function buildFilterClause(filters, params, alias = 'notes') {
  let clause = '';
  if (filters.section) {
    clause += ` AND ${alias}.section = ?`;
    params.push(filters.section);
  }
  if (filters.tag) {
    clause += ` AND EXISTS (SELECT 1 FROM tags WHERE tags.path = ${alias}.path AND tags.tag = ?)`;
    params.push(String(filters.tag).toLowerCase());
  }
  if (filters.excludeSection) {
    clause += ` AND ${alias}.section != ?`;
    params.push(filters.excludeSection);
  }
  return clause;
}

function createSearch(db) {
  // CAST AS BLOB 按库的存储编码返回。非 UTF-8 库仍让 SQLite 直接返回全文。
  const utf8 = db.raw.pragma('encoding', { simple: true }) === 'UTF-8';
  const prepared = new Map();
  function stmt(key, sql) {
    let cached = prepared.get(key);
    if (!cached) {
      cached = db.raw.prepare(sql);
      prepared.set(key, cached);
    }
    return cached;
  }

  /**
   * 搜索笔记。
   *
   * 分两路合并：
   *   1. FTS5 —— 走分词后的 token 串，带 bm25 相关度排序，是主力。
   *   2. LIKE —— 对原文做子串匹配，兜住分词边界对不上的情况。
   *      「计量经济学」被切成「计量 / 经济 / 学的」，所以查「经济学」FTS5 命中不了，
   *      但原文确实包含它。个人笔记量级下全表 LIKE 是毫秒级的。
   *
   * 普通查询按 FTS5 相关度优先；分词会丢掉标点和符号时，先保留原文命中。
   */
  function search(query, options = {}) {
    const text = String(query ?? '').trim();
    const limit = Math.min(Math.max(Number(options.limit) || DEFAULT_LIMIT, 1), 200);
    const filters = { section: options.section || '', tag: options.tag || '' };

    if (!text) return { query: text, results: [], usedFallback: false };

    const results = [];
    const seen = new Set();

    const params = [];
    const clause = buildFilterClause(filters, params);
    const filterKey = (filters.section ? 1 : 0) | (filters.tag ? 2 : 0);
    const matchExpression = toMatchExpression(text);
    const needles = snippetNeedles(text);
    // Intl.Segmenter 有时保留词内标点（如版本号中的点），unicode61 仍会丢掉它。
    const literalFirst = /[^\p{L}\p{N}\p{M}\s]/u.test(text);

    // 先让 SQLite 对短摘要排序，避免将几十篇全文都留在临时表和 JS 堆中。
    // 用字节长度检查前缀是否完整（SQLite 的文本 substr 会在 NUL 处停止）。
    const bodyFields = utf8
      ? `substr(notes.body_raw, 1, ${PREFIX_LENGTH}) AS body, octet_length(notes.body_raw) AS bytes`
      : 'notes.body_raw AS body';
    const fields = `notes.path, notes.title_raw AS title, notes.section, ${bodyFields}`;

    function fullTextRows() {
      if (!matchExpression) return [];
      return stmt(`fts:${filterKey}`, `
        SELECT ${fields},
               'fts' AS via, bm25(notes_fts) AS score
        FROM notes_fts
        JOIN notes ON notes.id = notes_fts.rowid
        WHERE notes_fts MATCH ?${clause}
        ORDER BY score
        LIMIT ?
      `).iterate(matchExpression, ...params, limit);
    }

    function literalRows() {
      const pattern = `%${escapeLike(text)}%`;
      return stmt(`like:${filterKey}`, `
        SELECT ${fields}, 'like' AS via
        FROM notes
        WHERE (notes.body_raw LIKE ? ESCAPE '\\' OR notes.title_raw LIKE ? ESCAPE '\\')${clause}
        ORDER BY (notes.title_raw LIKE ? ESCAPE '\\') DESC, notes.mtime_ms DESC, notes.path
        LIMIT ?
      `).iterate(pattern, pattern, ...params, pattern, limit);
    }

    for (const findRows of literalFirst ? [literalRows, fullTextRows] : [fullTextRows, literalRows]) {
      for (const row of findRows()) {
        if (seen.has(row.path)) continue;
        seen.add(row.path);
        const { path, title, section, via } = row;
        let snippet = snippetFrom(row.body, needles, title, utf8 && Buffer.byteLength(row.body) !== row.bytes);
        if (snippet === null) {
          const body = canTranscode(row.bytes)
            ? decodeUtf8(stmt('bytes', 'SELECT CAST(body_raw AS BLOB) AS bytes FROM notes WHERE path = ?').get(path).bytes)
            : stmt('body', 'SELECT body_raw AS body FROM notes WHERE path = ?').get(path).body;
          snippet = snippetFrom(body, needles, title);
        }
        results.push({ path, title, section, snippet, via });
        if (results.length >= limit) break;
      }
      if (results.length >= limit) break;
    }

    return { query: text, results, usedFallback: results.some(row => row.via === 'like') };
  }

  /**
   * 浏览资料库。空搜索不是「搜不到」，而是按最近修改时间列出可继续阅读的笔记；
   * 分区和标签过滤在这里与全文检索共用同一套语义。
   */
  function browse(options = {}) {
    const limit = Math.min(Math.max(Number(options.limit) || DEFAULT_LIMIT, 1), 200);
    const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
    const includeSnippet = options.includeSnippet !== false;
    const filters = { section: options.section || '', tag: options.tag || '', excludeSection: options.excludeSection || '' };
    const params = [];
    const clause = buildFilterClause(filters, params);
    const filterKey = (filters.section ? 1 : 0) | (filters.tag ? 2 : 0) | (filters.excludeSection ? 4 : 0);
    const rows = stmt(`browse:${includeSnippet ? 1 : 0}:${filterKey}`, `
      SELECT notes.path, notes.title_raw AS title, notes.section,
             notes.mtime_ms${includeSnippet ? ', notes.body_raw AS body' : ''}
      FROM notes
      WHERE 1 = 1${clause}
      ORDER BY notes.mtime_ms DESC, notes.path ASC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    if (!includeSnippet) return rows;

    return rows.map(row => ({
      path: row.path,
      title: row.title,
      section: row.section,
      mtime_ms: row.mtime_ms,
      snippet: buildSnippet(String(row.body)
        .replace(/^#{1,6}\s+.+$/m, '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, label) => label || target)
        .replace(/^[ \t]*[-*+]\s+(?:\[[ xX]\]\s*)?/gm, '')
        .replace(/[*`#]/g, ''), '')
    }));
  }

  function recent(limit = 20, { excludeSection = '', includeSnippet = true } = {}) {
    return browse({ limit, excludeSection, includeSnippet }).map(({ mtime_ms, ...note }) => ({ ...note, mtimeMs: mtime_ms }));
  }

  /** 和 browse 同一套筛选条件下一共有多少篇，供翻页和「共 N 篇」使用。 */
  function count(options = {}) {
    const filters = { section: options.section || '', tag: options.tag || '' };
    const params = [];
    const clause = buildFilterClause(filters, params);
    const filterKey = (filters.section ? 1 : 0) | (filters.tag ? 2 : 0);
    return stmt(`count:${filterKey}`, `SELECT count(*) AS total FROM notes WHERE 1 = 1${clause}`).get(...params).total;
  }

  return { search, browse, count, recent, buildSnippet, PAGE_SIZE: DEFAULT_LIMIT };
}

module.exports = { createSearch, buildSnippet, escapeLike };
