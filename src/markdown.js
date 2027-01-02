const posixPath = require('node:path').posix;
const MarkdownIt = require('markdown-it');
const { createRenderCache } = require('./renderCache');
const { installMathSyntax, maskMath } = require('./mathSyntax');

const { maskCode, headingFragment, wikilinkFragment, wikilinkParts, wikilinkMatches, isAttachmentTarget } = require('./vault/wikilink');
const { toPosix, encodePath } = require('./vault/paths');
const { stripMachineDirectives } = require('./machineDirectives');
const { isValidDateString } = require('./dates');
const { toLocalDate } = require('./templates');

// 笔记在 vault 里位于 notes/ 之下，而二进制资源在 attachments/ 和 audio/。
// 要把笔记里的相对路径解析成 vault 相对路径，就得先补回这一层。
const NOTES_PREFIX = 'notes';
const ATTACHMENTS_PREFIX = 'attachments/';
const AUDIO_PREFIX = 'audio/';
const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i;
// 音视频不能放进 <img>：嵌入时渲染成链接，点开由内置播放器播放。
const AV_EXTENSION = /\.(mp3|m4a|wav|ogg|opus|flac|webm|mp4|mov)$/i;
const MEDIA_EXTENSION = /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico|mp3|m4a|wav|ogg|opus|flac|webm|mp4|mov)$/i;

/**
 * 把笔记里写的资源路径解析成应用内的 URL。
 *
 * 只接管落在 `attachments/` 和 `audio/` 里的东西 —— 只有这两个目录有对应的只读路由。
 * 其它路径原样放过：与其猜一个可能是错的地址，不如让它保持原样，至少作者一眼能看出
 * 是自己写错了。
 */
function resolveResourceHref(src, notePath, { encoded = false } = {}) {
  const raw = String(src || '').trim();
  if (!raw) return raw;
  // 带协议的（http:、https:、data:、mailto:）和已经是应用内绝对路径的都不动。
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('/') || raw.startsWith('#')) return raw;

  // 标准 Markdown 的目标已经由 markdown-it 编码。双链传入的则是文件名原文。
  const suffix = encoded ? raw.match(/[?#].*$/)?.[0] || '' : '';
  const resource = suffix ? raw.slice(0, -suffix.length) : raw;
  const urlPath = value => (encoded ? value : encodePath(value)) + suffix;
  const cleaned = toPosix(resource).replace(/^\.\//, '');

  function hrefFor(vaultPath) {
    if (vaultPath.startsWith(ATTACHMENTS_PREFIX)) return `/${urlPath(vaultPath)}`;
    if (vaultPath.startsWith(AUDIO_PREFIX)) return `/media/${urlPath(vaultPath.slice(AUDIO_PREFIX.length))}`;
    return '';
  }

  // 先按「相对 vault 根」理解。
  //
  // 这条要排在前面，因为它才是实际写出来的形状：应用自己插入的是
  // `attachments/…`，Obsidian 的「基于仓库根的绝对路径」也是这个形状。
  // 而按笔记目录算的话，从 notes/reading/book/ 回到根要写三层 `../`，
  // 没人会手写成那样。
  const asVaultPath = hrefFor(cleaned);
  if (asVaultPath) return asVaultPath;

  // 再按「相对笔记所在目录」理解，覆盖真的写了 `../` 的情况。
  const noteDir = posixPath.dirname(posixPath.join(NOTES_PREFIX, toPosix(notePath || 'x.md')));
  const asNoteRelative = hrefFor(posixPath.normalize(posixPath.join(noteDir, cleaned)));
  if (asNoteRelative) return asNoteRelative;

  // 没有目录分隔符的纯文件名按附件找。Obsidian 里 `![[Pasted image.png]]`
  // 就是这个形状，把它指到 attachments/ 比留一个死链有用。
  if (!cleaned.includes('/') && MEDIA_EXTENSION.test(cleaned)) {
    return `/${ATTACHMENTS_PREFIX}${urlPath(cleaned)}`;
  }

  return raw;
}

// html: false —— 笔记正文里的原始 HTML 不渲染：资料库会经 Git 从别的设备同步过来，
// 正文不该有机会在应用里执行脚本。
// 代码高亮在服务端做完，页面上只是带 class 的 span，不需要再跑脚本。
// 只登记科研笔记里常见的语言；按需延迟加载语法定义，降低冷启动耗时和常驻内存。
const HIGHLIGHT_ALIASES = {
  python: ['python', 'py', 'gyp', 'ipython'],
  bash: ['bash', 'sh', 'zsh'],
  shell: ['shell', 'console', 'shellsession'],
  r: ['r'],
  latex: ['latex', 'tex'],
  json: ['json', 'jsonc', 'json5'],
  yaml: ['yaml', 'yml'],
  ini: ['ini', 'toml'],
  javascript: ['javascript', 'js', 'jsx', 'mjs', 'cjs'],
  typescript: ['typescript', 'ts', 'tsx', 'mts', 'cts'],
  c: ['c', 'h'],
  cpp: ['cpp', 'cc', 'c++', 'h++', 'hpp', 'hh', 'hxx', 'cxx'],
  java: ['java', 'jsp'],
  matlab: ['matlab'],
  julia: ['julia'],
  sql: ['sql'],
  rust: ['rust', 'rs'],
  go: ['go', 'golang'],
  xml: ['xml', 'html', 'xhtml', 'rss', 'atom', 'xjb', 'xsd', 'xsl', 'plist', 'wsf', 'svg'],
  markdown: ['markdown', 'md', 'mkdown', 'mkd'],
  diff: ['diff', 'patch']
};
const HIGHLIGHT_DEPS = {
  shell: ['bash'],
  javascript: ['xml'],
  typescript: ['xml'],
  xml: ['javascript'],
  markdown: ['xml']
};
const ALIAS_TO_LANGUAGE = new Map();
for (const [language, aliases] of Object.entries(HIGHLIGHT_ALIASES)) {
  for (const alias of aliases) ALIAS_TO_LANGUAGE.set(alias, language);
}
const loadedLanguages = new Set();
// 首页、索引和纯文本笔记不需要载入排版和代码高亮引擎。
let hljs, katex;

function ensureHighlightLanguage(name) {
  const canonical = ALIAS_TO_LANGUAGE.get(name);
  if (!canonical) return false;
  if (loadedLanguages.has(canonical)) return true;
  hljs ??= require('highlight.js/lib/core');
  loadedLanguages.add(canonical);
  for (const dep of HIGHLIGHT_DEPS[canonical] || []) ensureHighlightLanguage(dep);
  hljs.registerLanguage(canonical, require(`highlight.js/lib/languages/${canonical}`));
  if (canonical === 'ini') hljs.registerAliases(['toml'], { languageName: 'ini' });
  return true;
}

function highlightCode(source, language) {
  const name = String(language || '').trim().toLowerCase();
  if (!name || !ensureHighlightLanguage(name) || !hljs.getLanguage(name)) return '';
  try {
    return hljs.highlight(source, { language: name, ignoreIllegals: true }).value;
  } catch {
    return '';
  }
}

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: false,
  highlight: highlightCode
});

// 有界 LRU 缓存：同一篇笔记预览、卡片复习、重复公式免于反复执行 KaTeX 排版。
// 含宏定义或当前文档已累计自定义宏时跳过缓存，保持跨公式宏语义完全一致。
// 同时限制条数与总字符预算，避免大公式 HTML 堆积占用过多常驻内存。
const katexCache = createRenderCache({ limit: 1536, maxChars: 6_000_000, maxOutput: 65_536 });
const KATEX_MACRO_PATTERN = /\\(?:g?def|[ex]def|let|global|(?:re|provide)?newcommand|DeclareMathOperator)\b/;

installMathSyntax(md, (content, displayMode, env) => {
  const macros = env.mathMacros || (env.mathMacros = {});
  const hasMacros = Object.keys(macros).length > 0;
  const cacheable = !hasMacros && !KATEX_MACRO_PATTERN.test(content);
  const cacheKey = cacheable ? (displayMode ? 'D:' : 'I:') + content : '';
  if (cacheable) {
    const cached = katexCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }

  katex ??= require('katex');
  const source = displayMode ? '$$\n' + content.trim() + '\n$$' : '$' + content + '$';
  let html;
  let ok = false;
  try {
    html = katex.renderToString(content, {
      displayMode, output: 'htmlAndMathml', trust: false, throwOnError: true,
      strict: 'ignore', maxExpand: 1000, maxSize: 20,
      macros
    });
    if (!displayMode) html = '<inline-math>' + html + '</inline-math>';
    ok = true;
  } catch {
    // 语法错误之外，嵌套太深的公式会让 KaTeX 栈溢出（RangeError）：同样只显示源码，
    // 不能让一条公式把整篇笔记变成 500。
    html = '<code class="math-error" title="公式暂无法渲染，请检查语法">' + md.utils.escapeHtml(source) + '</code>';
  }
  const tag = displayMode ? 'div' : 'span';
  const rendered = '<' + tag + ' class="math-source' + (displayMode ? ' math-display' : '') + '" data-math-source="' + md.utils.escapeHtml(source) + '">' + html + '</' + tag + '>';
  if (cacheable && ok && Object.keys(macros).length === 0) katexCache.set(cacheKey, rendered);
  return rendered;
});
const renderMathBlock = md.renderer.rules.math_block;
md.renderer.rules.math_block = (tokens, index, options, env, self) => {
  const id = tokens[index].attrGet('id');
  return (id ? '<span id="' + md.utils.escapeHtml(id) + '" class="heading-anchor" aria-hidden="true"></span>' : '') + renderMathBlock(tokens, index, options, env, self) + '\n';
};

// 给 wikilink 加上样式类：指向已存在笔记的和指向待建笔记的要能看出区别。
const defaultLinkOpen = md.renderer.rules.link_open
  || ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));

md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const href = tokens[idx].attrGet('href') || '';
  if (href.startsWith('/note/')) {
    tokens[idx].attrJoin('class', 'wikilink');
  } else if (href.startsWith('/new?path=')) {
    tokens[idx].attrJoin('class', 'wikilink wikilink-missing');
  } else if (/^https?:\/\//i.test(href)) {
    tokens[idx].attrSet('target', '_blank');
    tokens[idx].attrSet('rel', 'noopener noreferrer');
  } else if (href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('/') && !href.startsWith('#')) {
    // `[原图](attachments/fig.png)` 这类普通链接也指到附件路由，和图片同一套解析。
    const resolved = resolveResourceHref(href, env?.notePath, { encoded: true });
    if ((resolved.startsWith('/attachments/') || resolved.startsWith('/media/')) && MEDIA_EXTENSION.test(href.split(/[?#]/)[0])) {
      tokens[idx].attrSet('href', resolved);
    }
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

// 图片的 src 也要走一遍解析，否则笔记里插的图全是死链 ——
// 附件在 vault 里的位置和笔记页的 URL 层级对不上，浏览器按相对路径去取
// 只会打到 /note/... 上，拿回一个 404 页面。
const defaultImage = md.renderer.rules.image
  || ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));

md.renderer.rules.image = (tokens, idx, options, env, self) => {
  if (env?.images === false) return md.utils.escapeHtml(tokens[idx].content || '');
  const src = tokens[idx].attrGet('src');
  const resolved = resolveResourceHref(src, env?.notePath, { encoded: true });
  if (AV_EXTENSION.test(String(src || '').split(/[?#]/)[0])) {
    const label = md.utils.escapeHtml(tokens[idx].content || String(src).split('/').pop());
    return `<a class="media-link" href="${md.utils.escapeHtml(resolved)}">${label}</a>`;
  }
  tokens[idx].attrSet('src', resolved);
  // 懒加载：一篇长笔记里插十几张图时，不该在打开的瞬间全部拉下来。
  tokens[idx].attrSet('loading', 'lazy');
  return defaultImage(tokens, idx, options, env, self);
};

// 样式让短单元格（数字、型号、日期）不折行，长单元格最窄也留出十个字，放不下时整张表
// 横向滚动。CSS 分不出内容长短，在这里量好标成 is-long，否则窄窗会把整列挤成一个字宽。
const LONG_CELL = 10;
const FULL_WIDTH = /[\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/g;

/** 按汉字宽度估算：西文约半个字多一点，公式源码比排出来长得多，图片总要留出地方。 */
function isLongCell(inline) {
  let width = 0;
  for (const { type, content } of inline?.children || []) {
    if (type === 'image') return true;
    const wide = type === 'math_inline' ? 0 : content.match(FULL_WIDTH)?.length || 0;
    width += wide + (content.length - wide) * (type === 'math_inline' ? 0.3 : 0.55);
    if (width > LONG_CELL) return true;
  }
  return false;
}

md.renderer.rules.th_open = md.renderer.rules.td_open = (tokens, idx, options, env, self) => {
  if (isLongCell(tokens[idx + 1])) tokens[idx].attrJoin('class', 'is-long');
  return self.renderToken(tokens, idx, options);
};

// 待办行 `- [ ] 写引言 @2026-10-26` 在阅读页显示成勾选框和日期标签，而不是原始语法。
//
// 「哪几行是待办」只在这里判断一次：索引抽取（tasks.js 的 extractTasks）也是调用
// listTaskItems 跑同一遍解析。以前抽取用另一套正则，缩进代码块、$$ 公式块里的
// `- [ ]` 被收成待办，一个落单的反引号又会把几段之后的待办整片藏掉，两边对不上。
// 列表项第一行本身必须是 `- [ ] 文本` 的写法（TASK_LINE），写回时才找得到那一行。
const TASK_PREFIX = /^\[( |x|X)\]\s+/;
const TASK_LINE = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.+?)\s*$/;
const TASK_DUE = /@(\d{4}-\d{2}-\d{2})\b/y;

// 在解析器消费源码时记位置。链接目标、代码、转义和公式由各自规则整体消费，
// 不会因显示文本里有相同的日期而在写回时误改另一处。
md.inline.ruler.before('text', 'task_date', (state, silent) => {
  if (state.src[state.pos] !== '@' || state.linkLevel || state.src[state.pos - 1] === '/' || !TASK_PREFIX.test(state.src)) return false;
  TASK_DUE.lastIndex = state.pos;
  const tag = TASK_DUE.exec(state.src);
  if (!tag || !isValidDateString(tag[1])) return false;
  // 无协议的网址由 core linkify 在行内解析之后识别；双链也要保留整个目标。
  if (!state.taskLinks) {
    state.taskLinks = md.linkify.match(state.src) || [];
    if (state.src.includes('[[')) {
      const masked = maskMath(maskCode(state.src));
      for (const { match } of wikilinkMatches(masked)) {
        state.taskLinks.push({ index: match.index, lastIndex: match.index + match[0].length });
      }
    }
  }
  if (state.taskLinks.some(link => link.index <= state.pos && state.pos < link.lastIndex)) return false;
  if (!silent) {
    const token = state.push('task_date', '', 0);
    token.content = tag[1];
    token.meta = { offset: state.pos };
  }
  state.pos += tag[0].length;
  return true;
});
md.renderer.rules.task_date = (tokens, index) => '@' + tokens[index].content;

function plainInlineText(children) {
  return children.filter(child => child.type === 'text' || child.type === 'code_inline')
    .map(child => child.content).join('').replace(/\s+/g, ' ').trim();
}

/** 截止日标签：今年只写月/日，跨年带上年份；没完成且已过期的写明「逾期」。 */
function dueLabel(date, today, done) {
  const [year, month, day] = date.split('-');
  const short = `${Number(month)}/${Number(day)}`;
  const label = year === today.slice(0, 4) ? short : `${year}/${short}`;
  if (done) return { label, tone: '' };
  if (date < today) return { label: `逾期 ${label}`, tone: ' is-overdue' };
  if (date === today) return { label: '今天', tone: ' is-today' };
  return { label, tone: '' };
}

function startsListItem(tokens, index) {
  return tokens[index].type === 'inline' && tokens[index - 1].type === 'paragraph_open'
    && tokens[index - 2].type === 'list_item_open';
}

// 索引只关心列表项的第一个段落。先让整篇完成块解析和引用定义收集，
// 再只对候选段落执行与阅读页相同的行内规则（链接、代码、公式和日期）。
md.core.ruler.before('inline', 'task_candidates', state => {
  if (!state.env.collectTasks) return;
  const tokens = state.tokens;
  const candidates = [];
  for (let i = 2; i < tokens.length; i++) {
    if (startsListItem(tokens, i)) candidates.push(tokens[i - 2], tokens[i - 1], tokens[i]);
  }
  state.tokens = candidates;
});

md.core.ruler.push('task_items', state => {
  const tokens = state.tokens;
  let today = state.env.today || '';
  // markdown-it 已把 \r\n 和单独的 \r 都归一成 \n：行号按这个算，抽取和写回也按
  // /\r\n|\r|\n/ 切行，三处才对得上（以前写回只认 \n，点 A 改到 B）。
  let sourceLines = null;
  const lineOf = number => (sourceLines ||= state.src.split('\n'))[number - 1] ?? '';
  for (let index = 2; index < tokens.length; index += 1) {
    const inline = tokens[index];
    if (!startsListItem(tokens, index)) continue;
    const children = inline.children || [];
    const first = children[0];
    const match = first?.type === 'text' ? first.content.match(TASK_PREFIX) : null;
    if (!match) continue;
    const done = match[1].toLowerCase() === 'x';

    const line = tokens[index - 2].map ? tokens[index - 2].map[0] + 1 : 0;
    const writable = line > 0 && TASK_LINE.test(lineOf(line));
    if (state.env.collectTasks) {
      if (!writable) continue;
      const sourceLine = lineOf(line);
      const start = sourceLine.indexOf('[');
      const firstLineLength = inline.content.split('\n', 1)[0].length;
      const dates = children.filter(child => child.type === 'task_date' && child.meta.offset < firstLineLength)
        .map(child => ({ date: child.content, index: start + child.meta.offset }));
      state.env.collectTasks.push({ line, done, due: dates[0]?.date || null, ...(state.env.includeDates ? { dates } : {}) });
      continue;
    }
    if (!today) today = toLocalDate(new Date());
    first.content = first.content.slice(match[0].length);
    tokens[index - 2].attrJoin('class', done ? 'task-item is-done' : 'task-item');
    const box = new state.Token('html_inline', '', 0);
    if (writable && state.env.taskToggle) {
      const label = md.utils.escapeHtml((done ? '标记为未完成：' : '标记为完成：') + plainInlineText(children));
      box.content = `<input type="checkbox" class="task-box task-toggle${done ? ' is-done' : ''}" data-task-line="${line}"${done ? ' checked' : ''} aria-label="${label}">`;
    } else {
      box.content = `<span class="task-box${done ? ' is-done' : ''}" role="img" aria-label="${done ? '已完成' : '待办'}"></span>`;
    }
    for (const child of children) {
      if (child.type !== 'task_date') continue;
      const date = child.content;
      const { label, tone } = dueLabel(date, today, done);
      child.type = 'html_inline';
      child.content = `<time class="task-due${tone}" datetime="${date}">${label}</time>`;
    }
    inline.children = [box, ...children];
  }
});

// 行锚必须在预解析 token 流上统一分配。嵌套块（blockquote 里的 paragraph、
// list_item 里的 paragraph）经常共享起始源行；若各 renderer 临时加 id，会生成重复
// DOM id。每一行只让最具体、跨度最小的可见 block claim 一次。
const LINE_BLOCK_TYPES = new Set([
  'paragraph_open', 'heading_open', 'list_item_open', 'blockquote_open', 'table_open', 'fence', 'code_block', 'math_block'
]);
const LINE_BLOCK_PRIORITY = new Map([
  ['heading_open', 0], ['paragraph_open', 1], ['fence', 1], ['code_block', 1], ['math_block', 1],
  ['list_item_open', 2], ['table_open', 3], ['blockquote_open', 4]
]);

function assignAnchors(tokens) {
  const claims = new Map();
  for (const [index, token] of tokens.entries()) {
    if (!LINE_BLOCK_TYPES.has(token.type) || !token.map || token.hidden) continue;
    const line = token.map[0];
    const candidate = {
      index,
      span: Math.max(1, token.map[1] - token.map[0]),
      priority: LINE_BLOCK_PRIORITY.get(token.type) ?? 99
    };
    const current = claims.get(line);
    if (!current || candidate.span < current.span
      || (candidate.span === current.span && candidate.priority < current.priority)) {
      claims.set(line, candidate);
    }
  }
  for (const [line, claim] of claims) tokens[claim.index].attrSet('id', `L${line + 1}`);

  const headings = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].type !== 'heading_open') continue;
    const inline = tokens[index + 1];
    if (!inline || inline.type !== 'inline') continue;
    headings.push({ index, base: headingFragment(inline.content) });
  }
  if (!headings.length) return;

  // 每个显式标题 base 都预留给它第一次出现。否则前面的重复 `Foo` 会抢走
  // 后面显式 `Foo-2` 的 H-foo-2，使 [[#Foo-2]] 错跳到重复的 Foo。
  const reservedBases = new Set(headings.map(heading => heading.base));
  const seenBases = new Set();
  const usedAliases = new Set();
  const nextSuffix = new Map();
  for (const { index, base } of headings) {
    let alias = base;
    if (seenBases.has(base)) {
      let suffix = nextSuffix.get(base) || 2;
      do { alias = `${base}-${suffix++}`; } while (reservedBases.has(alias) || usedAliases.has(alias));
      nextSuffix.set(base, suffix);
    } else {
      seenBases.add(base);
      nextSuffix.set(base, 2);
    }
    usedAliases.add(alias);
    tokens[index].meta = { ...(tokens[index].meta || {}), headingAlias: alias };
  }
}

const defaultHeadingOpen = md.renderer.rules.heading_open
  || ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.heading_open = (tokens, idx, options, env, self) => {
  const alias = tokens[idx].meta?.headingAlias;
  return `${alias ? `<span id="${md.utils.escapeHtml(alias)}" class="heading-anchor" aria-hidden="true"></span>` : ''}${defaultHeadingOpen(tokens, idx, options, env, self)}`;
};

// 显示文字要放进 Markdown 的链接语法里，所以得转义 Markdown 的特殊字符，
// 否则一个标题里的 `]` 会把链接语法截断。
// `|` 也要转义：双链放在表格里时，标题里的竖线会把单元格拆开。
function escapeMarkdownText(value) {
  return String(value).replace(/([\\`*_{}[\]()#+\-.!|])/g, '\\$1');
}

// 生成的链接目标里，encodeURIComponent 不编码的括号会提前结束 Markdown 的 (...)。
function markdownDestination(href) {
  return String(href).replace(/[()]/g, character => (character === '(' ? '%28' : '%29'));
}

/**
 * 把 [[wikilink]] 换成标准 Markdown 链接语法，交给 markdown-it 去渲染。
 *
 * 用 maskCode 定位、在原文上按偏移量替换，这样代码块里的 [[ ]] 不会被动到。
 */
function replaceWikilinks(markdown, resolve, notePath = '', { linkMissing = true } = {}) {
  const source = String(markdown ?? '');
  if (!source.includes('[[')) return source;
  const masked = maskMath(maskCode(source));
  const replacements = [];

  for (const { match, isEmbed } of wikilinkMatches(masked)) {
    const { literal, target, heading, display: alias, resolved } = wikilinkParts(match, resolve);
    const display = escapeMarkdownText(alias || literal);

    // 附件嵌入按文件类型渲染，笔记目标交给双链解析器。
    // 嵌入的替换范围连同前面那个 `!` 一起，否则会剩下一个 `!![...]()`，
    // 或者把指向笔记的链接变成一张坏图。
    const start = isEmbed ? match.index - 1 : match.index;
    if (isEmbed && IMAGE_EXTENSION.test(literal)) {
      replacements.push({ start, end: match.index + match[0].length, text: `![${display}](${markdownDestination(resolveResourceHref(literal, notePath))})` });
      continue;
    }
    if (isEmbed && AV_EXTENSION.test(literal)) {
      replacements.push({ start, end: match.index + match[0].length, text: `[${display}](${markdownDestination(resolveResourceHref(literal, notePath))})` });
      continue;
    }
    if (isEmbed && isAttachmentTarget(literal)) {
      // PDF、压缩包等应用不提供的附件：只显示文件名，不生成坏图或死链。
      replacements.push({ start, end: match.index + match[0].length, text: display });
      continue;
    }

    if (!target) continue;

    const fragment = wikilinkFragment(heading);
    // 没写别名的 [[路径]] 显示目标笔记的标题而不是文件路径；指向小节时带上小节名。
    // 属性区里的标题可以是多行字符串（title: |）：换行折成空格，否则插进正文后
    // 后面每一行的行号都错位，阅读页勾选待办会写到别的行上。
    const title = resolved && !alias && typeof resolve.titleOf === 'function'
      ? String(resolve.titleOf(resolved) || '').replace(/\s+/g, ' ').trim()
      : '';
    const label = title ? escapeMarkdownText(heading ? `${title} › ${heading}` : title) : display;
    const href = resolved
      ? `/note/${encodePath(resolved)}${fragment ? `#${encodeURIComponent(fragment)}` : ''}`
      : `/new?path=${encodeURIComponent(target)}`;
    if (!resolved && (!linkMissing || resolve.isAmbiguous?.(target))) {
      // 只读或有多篇同名时只显示文字，不能引导创建同名笔记。
      replacements.push({ start, end: match.index + match[0].length, text: label });
      continue;
    }

    replacements.push({
      start,
      end: match.index + match[0].length,
      text: `[${label}](${markdownDestination(href)})`
    });
  }

  if (replacements.length === 0) return source;

  let result = '';
  let cursor = 0;
  for (const replacement of replacements) {
    result += source.slice(cursor, replacement.start) + replacement.text;
    cursor = replacement.end;
  }
  return result + source.slice(cursor);
}

/**
 * notePath 是笔记相对 notes/ 的路径。给了它才能把 `![](../attachments/x.png)`
 * 这类相对写法解析对；不给也能用，只是相对路径没有基准可算。
 */
/**
 * 阅读页的页头已经显示了标题；正文开头那个一模一样的 `# 标题` 再排一遍就重复了。
 * 只去掉「正文第一个块就是 H1、文字与标题完全相同」的情况，带链接或格式的标题照常显示。
 */
function dropLeadingTitle(tokens, title) {
  const wanted = String(title || '').trim();
  const [open, inline, close] = tokens;
  if (!wanted || open?.type !== 'heading_open' || open.tag !== 'h1' || close?.type !== 'heading_close') return;
  if (inline?.children?.some(child => child.type !== 'text') || inline.content.trim() !== wanted) return;
  tokens.splice(0, 3);
}

function headingText(inline) {
  return (inline.children || []).map(child => {
    if (['text', 'code_inline', 'image', 'math_inline'].includes(child.type)) return child.content;
    return ['softbreak', 'hardbreak'].includes(child.type) ? ' ' : '';
  }).join('').replace(/\s+/g, ' ').trim();
}

// 和正文共用解析结果与锚点，避免代码块伪标题、重复标题或被省略的页标题进入目录。
function collectOutline(tokens, outline) {
  const parents = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index], inline = tokens[index + 1];
    if (token.type !== 'heading_open' || inline?.type !== 'inline' || !token.attrGet('id')) continue;
    const text = headingText(inline);
    if (!text) continue;
    const heading = { id: token.attrGet('id'), level: Number(token.tag.slice(1)), text, children: [] };
    while (parents.length && parents.at(-1).level >= heading.level) parents.pop();
    (parents.at(-1)?.children || outline).push(heading);
    parents.push(heading);
  }
}

function readingTokens(visible, resolve, env, { title, readOnly, anchors = true }) {
  const normalized = visible.includes('\r') ? visible.replace(/\r\n?/g, '\n') : visible;
  const source = replaceWikilinks(normalized, resolve, env.notePath, { linkMissing: !readOnly });
  const tokens = md.parse(source, env);
  if (title) dropLeadingTitle(tokens, title);
  if (anchors) assignAnchors(tokens);
  return tokens;
}

// 先整篇解析，再按顶层块输出。引用定义、列表结构和跨公式宏仍共享同一份上下文，
// 编辑器可以比较前后两份渲染结果，保留没有变化的 DOM。
function renderPreviewBlocks(body, resolve, { notePath, today }) {
  const env = { notePath, images: true, today, taskToggle: false };
  const tokens = readingTokens(stripMachineDirectives(body), resolve, env, { readOnly: true, anchors: false });
  const blocks = [];
  let start = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].level !== 0 || tokens[i].nesting > 0) continue;
    blocks.push(md.renderer.render(tokens.slice(start, i + 1), md.options, env));
    start = i + 1;
  }
  return blocks;
}

// 摘录取正文块的行区间，跳转则用真正获得 id 的元素。紧凑列表段落本身隐藏，
// 继承 li 的锚点；表格单元格没有 map，用 tr 切摘录、用 table 的 id 跳转。
function readingContextBlocks(visible, resolve, { notePath = '', title = '', readOnly = false } = {}) {
  const tokens = readingTokens(visible, resolve, { notePath }, { title, readOnly });
  const blocks = [], parents = [];
  let heading = '';
  for (const [i, token] of tokens.entries()) {
    if (token.nesting < 0) { parents.pop(); continue; }
    if (!token.nesting) continue;
    const anchor = token.attrGet('id') || parents.at(-1);
    parents.push(anchor);
    if (anchor && token.map && ['paragraph_open', 'heading_open', 'tr_open'].includes(token.type)) {
      blocks.push({ first: token.map[0] + 1, last: token.map[1], blockLine: Number(anchor.slice(1)), heading });
    }
    if (token.type === 'heading_open') heading = headingText(tokens[i + 1]);
  }
  return blocks;
}

const SNIPPET_HTML_MAX_INPUT = 2000;
const snippetHtmlCache = createRenderCache({ limit: 1024, maxChars: 2_000_000, maxOutput: 4096 });
const mdBreakOptions = { ...md.options, breaks: true };

function renderMarkdown(body, resolve = () => '', { notePath = '', anchors = true, images = true, today = '', taskToggle = false, title = '', readOnly = false, outline = null, breaks = false } = {}) {
  const visible = stripMachineDirectives(body);
  const renderOptions = breaks ? mdBreakOptions : md.options;
  // 卡片正反面等短文本渲染（无锚点、无目录、无交互待办）：先按实时解析器展开双链，
  // 对不含待办日期依赖的短输出做带字符预算的 LRU 缓存（含大公式的输出已由 katexCache 兜底，避免双份常驻内存）。
  if (!anchors && !taskToggle && !title && !outline && !notePath) {
    const normalized = visible.includes('\r') ? visible.replace(/\r\n?/g, '\n') : visible;
    const source = replaceWikilinks(normalized, resolve, '', { linkMissing: !readOnly });
    const cacheable = source.length <= SNIPPET_HTML_MAX_INPUT && !/\[[ xX]\]/.test(source);
    const cacheKey = cacheable ? `${images ? '1' : '0'}:${breaks ? '1' : '0'}:${source}` : '';
    if (cacheable) {
      const cached = snippetHtmlCache.get(cacheKey);
      if (cached !== undefined) return cached;
    }
    const env = { notePath: '', images, today, taskToggle: false };
    const tokens = md.parse(source, env);
    const html = md.renderer.render(tokens, renderOptions, env);
    if (cacheable) snippetHtmlCache.set(cacheKey, html);
    return html;
  }
  const env = { notePath, images, today, taskToggle };
  const tokens = readingTokens(visible, resolve, env, { title, readOnly, anchors });
  if (outline) collectOutline(tokens, outline);
  return md.renderer.render(tokens, renderOptions, env);
}

/**
 * 正文里哪几行是待办：和阅读页渲染同一遍解析。返回 [{ line, done, due }]，line 从 1 开始、
 * 相对正文（不含 frontmatter）。调用方传入的应是去掉机器指令行之后的正文。
 */
function listTaskItems(body, { includeDates = false } = {}) {
  const env = { collectTasks: [], includeDates, today: '0000-00-00' };
  md.parse(String(body ?? ''), env);
  return env.collectTasks;
}

// 只需要块结构，不解析行内格式。保留标题里的 Markdown 原文。
function firstMarkdownHeading(body) {
  // 首行就是普通 ATX 一级标题时，后面的块不会改变它。含竖线的首行
  // 可能是表头，末尾 # 还需区分文字和闭合标记，均交回原来的块解析。
  const first = body.match(/^ {0,3}#[ \t]([^|\r\n]*)(?:[\r\n]|$)/);
  if (first) {
    const title = first[1].trim();
    if (title && !title.endsWith('#')) return title;
  }
  const tokens = [];
  const normalized = body.includes('\r') ? body.replace(/\r\n?/g, '\n') : body;
  md.block.parse(normalized, md, {}, tokens);
  const index = tokens.findIndex((token, i) => token.type === 'heading_open' && token.tag === 'h1'
    && token.markup === '#' && token.level === 0 && tokens[i + 1].content.trim());
  return index < 0 ? '' : tokens[index + 1].content.trim();
}

module.exports = { firstMarkdownHeading, renderMarkdown, renderPreviewBlocks, readingContextBlocks, replaceWikilinks, escapeMarkdownText, resolveResourceHref, listTaskItems };
