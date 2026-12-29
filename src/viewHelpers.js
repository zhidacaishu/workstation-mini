const path = require('node:path');
const { createRenderCache } = require('./renderCache');

const { toLocalDate } = require('./templates');
const { addDays, isValidDateString, weekdayOf } = require('./dates');
const { createReviewService } = require('./reviewService');
const { parseWikilinks, maskCode, WIKILINK_PATTERN, wikilinkParts } = require('./vault/wikilink');

// 界面字体随应用打包，不依赖在线字体服务。中文用思源黑体（Noto Sans SC）的
// 可变字体，按 unicode-range 切成小块，浏览器只取页面实际用到的字。
const FONT_PACKAGES = {
  geist: '@fontsource-variable/geist',
  'geist-mono': '@fontsource-variable/geist-mono',
  'noto-sans-sc': '@fontsource-variable/noto-sans-sc'
};

function fontDirectories() {
  const directories = {};
  for (const [name, pkg] of Object.entries(FONT_PACKAGES)) {
    try {
      directories[name] = path.dirname(require.resolve(`${pkg}/package.json`));
    } catch {
      // 字体缺失只影响观感：样式表里的字体栈会退回系统字体。
    }
  }
  return directories;
}

const SECTION_NAMES = {
  experiments: '研究项目',
  research: '研究笔记',
  calendar: '月历备注',
  learning: '学习笔记',
  reading: '阅读笔记',
  inbox: '收件箱',
  cards: '卡片'
};

const PROJECT_STATUS = {
  planned: '计划中',
  running: '进行中',
  done: '已完成',
  abandoned: '已放弃'
};

const CARD_TYPES = {
  'en-word': '生词',
  'en-phrase': '短语',
  concept: '概念',
  formula: '公式',
  cloze: '挖空'
};

function sectionName(value) {
  return Object.hasOwn(SECTION_NAMES, value) ? SECTION_NAMES[value] : value || '未分区';
}

/** frontmatter 里的日期可能被 YAML 解析成 Date，也可能是字符串。 */
function toDateString(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) value = value.toISOString();
  if (typeof value !== 'string') return '';
  const date = value.trim().match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
  return isValidDateString(date) ? date : '';
}

/** 把 frontmatter 字段值转成一行可读文本：日期、列表、键值对都能显示。 */
function fieldText(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return toDateString(value);
  if (Array.isArray(value)) return value.map(fieldText).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    return Object.entries(value).map(([key, item]) => `${key} ${fieldText(item)}`).join(' · ');
  }
  return String(value).trim();
}

function invalidDateValue(value) {
  if (value == null || toDateString(value)) return '';
  return fieldText(value) || String(value).trim();
}

function dayDiff(from, to) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return Math.round((end - start) / 86400000);
}

/** 「10/24」这样的短日期；跨年时带上年份。 */
function shortDate(value, today = toLocalDate()) {
  const date = toDateString(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
  const label = `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
  return date.slice(0, 4) === String(today).slice(0, 4) ? label : `${date.slice(0, 4)}/${label}`;
}

/** 截止日相对今天：「今天」「明天」「5 天后」「逾期 2 天」。 */
function dueRelative(value, today = toLocalDate()) {
  const diff = dayDiff(today, toDateString(value));
  if (diff === null) return '';
  if (diff === 0) return '今天';
  if (diff === 1) return '明天';
  if (diff > 1) return `${diff} 天后`;
  return `逾期 ${-diff} 天`;
}

/**
 * 计划列表的日期列：离今天近的用说法（逾期 3 天、今天、明天、后天、周二），
 * 一周以外才写日期。完整日期放在 title 里。
 */
function dueLabel(value, today = toLocalDate()) {
  const date = toDateString(value);
  const diff = dayDiff(today, date);
  if (diff === null) return '';
  if (diff < 0) return `逾期 ${-diff} 天`;
  if (diff === 0) return '今天';
  if (diff === 1) return '明天';
  if (diff === 2) return '后天';
  if (diff <= 6) return weekdayOf(date);
  return shortDate(date, today);
}

/** 修改时间：今天、昨天，其余用短日期。 */
function modifiedLabel(ms, today = toLocalDate()) {
  const time = Number(ms);
  if (!Number.isFinite(time) || time <= 0) return '';
  const date = toLocalDate(new Date(time));
  const diff = dayDiff(date, today);
  if (diff === 0) return '今天';
  if (diff === 1) return '昨天';
  return shortDate(date, today);
}

/**
 * 列表摘要里去掉 Markdown 记号：[[双链]] 只留显示文字，行首的列表、待办、标题、
 * 引用符号不再露出来。只影响展示，不影响检索。
 */
function plainSnippet(value) {
  let text = String(value || '');
  if (!text) return '';
  // 嵌入的图片、音频在摘要里没有可读的内容。
  if (text.includes('![[')) text = text.replace(/!\[\[[^\]]*\]\]/g, '');
  // [[inbox/笔记名#小节]] 只留笔记名：路径和锚点是给解析器看的。
  if (text.includes('[[')) {
    text = text.replace(WIKILINK_PATTERN, (...match) => {
      const { literal, display } = wikilinkParts(match);
      return display || literal.split('/').pop() || match[0];
    });
  }
  // 待办的日期标记（@2026-11-14）。
  if (text.includes('@')) text = text.replace(/(^|\s)@\d{4}-\d{2}-\d{2}(?=\s|$)/g, '$1');
  if (text.includes('[')) text = text.replace(/(^|\s)(?:[-*+]\s+)?\[(?: |x|X)\]\s+/g, '$1');
  if (/[#>+*_-]/.test(text)) text = text.replace(/(^|\s)(?:#{1,6}|>|[-*+])\s+/g, '$1');
  if (text.includes('*')) text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  if (text.includes('*') || text.includes('_')) text = text.replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, '$1$2');
  if (text.includes('`')) text = text.replace(/`([^`]+)`/g, '$1');
  if (/\s{2,}/.test(text)) text = text.replace(/\s{2,}/g, ' ');
  return text.trim();
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const HTML_ESCAPE_TEST = /[&<>"']/;
const escapeHtml = value => {
  const str = String(value);
  return HTML_ESCAPE_TEST.test(str) ? str.replace(/[&<>"']/g, char => HTML_ESCAPES[char]) : str;
};
const PREVIEW_MATH = /\$\$([^$]+?)\$\$|\$([^$\n]+?)\$/g;
const previewKatexCache = createRenderCache({ limit: 1536, maxChars: 6_000_000, maxOutput: 32_768 });
let katex;
function previewFormula(tex) {
  const cached = previewKatexCache.get(tex);
  if (cached !== undefined) return cached;
  katex ??= require('katex');
  let html;
  try {
    html = katex.renderToString(tex, { output: 'html', trust: false, throwOnError: false, strict: 'ignore', maxExpand: 1000, maxSize: 20 });
  } catch {
    html = escapeHtml(tex);
  }
  previewKatexCache.set(tex, html);
  return html;
}

/**
 * 搜索结果摘要：去掉 Markdown 记号、行内公式排成 KaTeX、块公式省略，并把查询词标出来。
 * 重复的一级标题由 buildSnippet 在原文还保留行边界时移除。
 */
function excerptHtml(value, query = '') {
  const formulas = [];
  let raw = String(value || '').replace(/\u0000/g, '').replace(/\s+/g, ' ').trim();
  // 摘要窗口可能从公式中间截断：开头多出来的半个公式（落单的 $ 或 $$）连同它前面的 TeX 一起去掉，
  // 结尾同理，否则后面的 $ 会全部错位配对。
  const unpaired = text => ((text.match(/\$\$/g) || []).length % 2) + ((text.replace(/\$\$/g, '').match(/\$/g) || []).length % 2);
  if (raw.startsWith('…') && unpaired(raw)) raw = '…' + raw.slice(raw.search(/\$(?!\$)|\$\$/) + (raw.includes('$$') && raw.indexOf('$$') === raw.indexOf('$') ? 2 : 1));
  if (raw.endsWith('…') && unpaired(raw)) raw = raw.slice(0, raw.lastIndexOf('$')).replace(/\$$/, '') + '…';
  let text = raw
    .replace(/\$\$[^$]*\$\$/g, ' … ')
    .replace(PREVIEW_MATH, (match, block, inline) => `\u0000${formulas.push(block ?? inline) - 1}\u0000`)
    .replace(/\$/g, '');
  text = plainSnippet(text);
  const needle = String(query || '').trim();
  const pattern = needle ? new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi') : null;
  function highlightText(value) {
    if (!pattern) return escapeHtml(value);
    let html = '';
    let offset = 0;
    for (const match of value.matchAll(pattern)) {
      html += escapeHtml(value.slice(offset, match.index)) + `<mark>${escapeHtml(match[0])}</mark>`;
      offset = match.index + match[0].length;
    }
    return html + escapeHtml(value.slice(offset));
  }
  // 先按公式占位符分段，再只对普通文本高亮；避免数字查询改坏占位符或 HTML 实体。
  return text.split(/\u0000(\d+)\u0000/g).map((part, index) => index % 2 === 0
    ? highlightText(part)
    : formulas[part] === undefined ? '' : previewFormula(formulas[part])).join('');
}

/** 摘录不是可执行 Markdown：只允许可信的公式渲染和原文确实命中的双链标记。 */
function backlinkExcerptHtml(snippet, hitTargets = []) {
  const source = String(snippet ?? '').replace(/\u0000/g, '�');
  const mathRanges = [];
  const links = parseWikilinks(source, { mathRanges });
  const spans = mathRanges.map(({ start, end, block }) => ({ start, end, html: block ? ' … ' : previewFormula(source.slice(start + 1, end - 1)) }));
  const masked = maskCode(source);
  const overlaps = (start, end) => spans.some(s => s.start < end && start < s.end);
  // 单行 $$...$$ 也省略，代码里的美元符不参与配对。
  for (const match of masked.matchAll(/\$\$[^$]+?\$\$/g)) {
    const end = match.index + match[0].length;
    if (!overlaps(match.index, end)) spans.push({ start: match.index, end, html: ' … ' });
  }
  const targets = new Set(hitTargets);
  const exact = new Map([...targets].filter(hit => typeof hit === 'object').map(hit => [hit.index, hit]));
  // 摘录窗口可能从跨行代码中间开始。优先用整篇扫描确认的偏移，不按同名普通文字着色。
  for (const hit of exact.values()) spans.push({ start: hit.index, end: hit.end, html: `<mark class="backlink-hit">${escapeHtml(hit.label)}</mark>` });
  for (const { index, end, target, display, heading } of links) {
    if (exact.has(index)) continue;
    const label = escapeHtml(display || [target.split('/').at(-1), heading].filter(Boolean).join(' › '));
    spans.push({ start: index, end, html: targets.has(target) ? `<mark class="backlink-hit">${label}</mark>` : label });
  }
  // 也容许调用方传入已经截断的摘录：只丢弃省略号与孤立定界符之间的残片，
  // 不跨越已经识别的链接/公式，也不移动上面按原文记录的位置。
  if (source.startsWith('…') || source.endsWith('…')) {
    const stray = [...masked.matchAll(/(?<!\\)\${1,2}/g)].filter(m => !overlaps(m.index, m.index + m[0].length));
    const first = stray[0], last = stray.at(-1);
    if (first && source.startsWith('…') && !overlaps(0, first.index + first[0].length)) spans.push({ start: 0, end: first.index + first[0].length, html: '…' });
    if (last && source.endsWith('…') && !overlaps(last.index, source.length)) spans.push({ start: last.index, end: source.length, html: '…' });
  }
  const fragments = [];
  let raw = '', cursor = 0;
  for (const { start, end, html } of spans.sort((a, b) => a.start - b.start)) {
    if (start < cursor) continue;
    raw += source.slice(cursor, start) + `\u0000${fragments.push(html) - 1}\u0000`;
    cursor = end;
  }
  // 尚未闭合的源码不是公式，保持纯文本。占位符先过转义再还原，不会高亮到 HTML 实体里。
  return escapeHtml(plainSnippet((raw + source.slice(cursor)).replace(/\s+/g, ' ')))
    .replace(/\u0000(\d+)\u0000/g, (_, i) => fragments[i]);
}

/**
 * 卡片列表里的一行预览：文字去掉 Markdown 记号，公式用 KaTeX 排出来，
 * 研究笔记里的卡大多带公式，只显示 TeX 源码很难一眼认出是哪张。
 * 先把公式换成占位符再处理文字，免得 `$\hat y - y$` 里的减号被当成列表符号吃掉。
 */
function cardPreview(value, limit = 240) {
  let raw = String(value || '');
  if (!raw) return '';
  if (raw.includes('\u0000')) raw = raw.replace(/\u0000/g, '');
  raw = /[\r\n\t]| {2}/.test(raw) ? raw.replace(/\s+/g, ' ').trim() : raw.trim();
  if (raw.length > limit) raw = raw.slice(0, limit);
  if (!raw.includes('$')) return escapeHtml(plainSnippet(raw));
  const formulas = [];
  // 占位符用 \u0000 包住编号；原文里自带的 \u0000 先去掉，免得被当成占位符。
  const text = raw.replace(PREVIEW_MATH, (match, block, inline) => `\u0000${formulas.push(block ?? inline) - 1}\u0000`);
  if (!formulas.length) return escapeHtml(plainSnippet(text));
  return escapeHtml(plainSnippet(text)).replace(/\u0000(\d+)\u0000/g, (match, index) => formulas[index] === undefined ? '' : previewFormula(formulas[index]));
}

/** 待办标题等单行文字：公式排出来，Markdown 记号去掉。 */
function inlineTitle(value) {
  return cardPreview(value, 400);
}

/** 本地时间的「2026-10-25 14:20」。 */
function dateTimeLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value || '');
  const pad = number => String(number).padStart(2, '0');
  return `${toLocalDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// 复习服务已缓存卡片解析和日志重放；到期时间应按请求时刻判断。
function createNavCounts({ config, db, now = () => new Date(), review: shared = null }) {
  let review = shared;

  function reviewService() {
    if (review || !config?.vaultDir) return review;
    try {
      review = createReviewService({ vaultDir: config.vaultDir, device: config.device, now });
    } catch {
      review = null;
    }
    return review;
  }

  async function get(reviewDue) {
    const today = toLocalDate(now());
    const value = { overdue: 0, review: 0 };
    // 逾期数每次现查：一条 SQL，很便宜；缓存的话，外部编辑、首次建索引和 Git 拉取
    // 之后角标会和今日页的数字对不上，最长 30 秒。
    try {
      value.overdue = typeof db?.countOverdueTasks === 'function'
        ? db.countOverdueTasks(today)
        : (db?.listTasks?.() || []).filter(task => task.due && task.due < today).length;
    } catch {}
    if (reviewDue !== undefined) return { ...value, review: reviewDue };
    try {
      const svc = reviewService();
      if (typeof svc?.counts === 'function') {
        value.review = (await svc.counts()).due;
      } else {
        const queue = await svc?.queue({});
        value.review = queue?.due?.length || 0;
      }
    } catch {}
    return value;
  }

  return { get };
}

// 长列表按屏幕附近的几组排版。仍输出所有行，保留原生查找、键盘访问和表单状态。
function* listBatches(items) {
  const size = 24;
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

// 列表一次可能有数千行。只拼接实际元素，避免标签间的缩进在每行生成 14 个文本节点。
// cardPreview 返回已转义的 HTML，其他动态文本和属性在这里统一转义。
function cardRows(cards, { deck, readOnly, returnTo }) {
  const returnUrl = escapeHtml(returnTo);
  const encodedReturnTo = escapeHtml(encodeURIComponent(returnTo));
  const rows = [];
  for (const card of cards) {
    const front = cardPreview(card.front);
    const back = cardPreview(card.type === 'cloze' ? card.question : card.back) || '（背面为空）';
    const heading = readOnly
      ? `<span class="card-row-front">${front}</span>`
      : `<a class="card-row-front" href="/cards/edit?id=${escapeHtml(encodeURIComponent(card.id))}&returnTo=${encodedReturnTo}">${front}</a>`;
    let action = '';
    if (!readOnly) {
      const label = card.suspended ? '恢复' : '暂停';
      const text = String(card.front || '');
      const plain = plainSnippet(text.includes('$') ? text.replace(/\$\$?([^$]+)\$\$?/g, '$1') : text);
      action = '<form class="card-row-action" action="/cards/suspend" method="post">'
        + `<input type="hidden" name="id" value="${escapeHtml(card.id)}">`
        + `<input type="hidden" name="returnTo" value="${returnUrl}">`
        + `<button class="button small quiet" type="submit" name="suspended" value="${card.suspended ? '0' : '1'}" aria-label="${label}复习：${escapeHtml(plain)}">${label}</button></form>`;
    }
    rows.push(`<li role="listitem" class="card-row${card.suspended ? ' is-suspended' : ''}">`
      + `<div class="card-row-main">${heading}<span class="card-row-back">${back}</span></div>`
      + (deck ? '' : `<span class="card-row-deck">${escapeHtml(card.deck)}</span>`)
      + `<span class="card-state ${escapeHtml(card.status.tone)}">${escapeHtml(card.status.label)}</span>`
      + action + '</li>');
  }
  return rows.join('');
}

// 侧栏图标的路径。导航本身、首次启动导览和上手指南共用同一套，
// 说明里画出来的图标和侧栏上看到的一模一样。
const NAV_ICONS = {
  today: '<path d="m3 10 9-7 9 7v10H3Z"/><path d="M9 20v-7h6v7"/>',
  notes: '<path d="M6 3h9l4 4v14H6Z"/><path d="M14 3v5h5M9 12h7M9 16h5"/>',
  projects: '<path d="M9 3h6M10 3v6l-6 10a1 1 0 0 0 1 2h14a1 1 0 0 0 1-2L14 9V3"/><path d="M8 15h8"/>',
  plan: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4M17 3v4M3 11h18M8 15h2M14 15h2"/>',
  review: '<rect x="5" y="7" width="15" height="14" rx="2"/><path d="M3 16V4a1 1 0 0 1 1-1h12M10 14l2 2 4-4"/>',
  graph: '<path d="m7 7 9 3M6 9l3 7m3 1 5-5"/><circle cx="5" cy="6" r="2.5"/><circle cx="18" cy="10" r="3"/><circle cx="10" cy="18" r="2.5"/>',
  history: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  health: '<path d="M3 12h4l2-5 4 10 2-5h6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  guide: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 0 1 5 .5c0 1.5-2.5 2-2.5 3.5M12 16v1"/>',
  settings: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>',
  create: '<path d="M12 5v14M5 12h14"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'
};

module.exports = {
  NAV_ICONS,
  fontDirectories,
  createNavCounts,
  sectionName,
  toDateString,
  invalidDateValue,
  fieldText,
  shortDate,
  dueRelative,
  dueLabel,
  modifiedLabel,
  dateTimeLabel,
  plainSnippet,
  inlineTitle,
  excerptHtml,
  backlinkExcerptHtml,
  cardPreview,
  cardRows,
  listBatches,
  dayDiff,
  addDays,
  SECTION_NAMES,
  PROJECT_STATUS,
  CARD_TYPES
};
