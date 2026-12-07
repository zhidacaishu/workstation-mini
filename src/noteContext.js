const { stripMachineDirectives } = require('./machineDirectives');
const { parseWikilinks, maskCode, wikilinkMatches, wikilinkParts, isAttachmentTarget } = require('./vault/wikilink');
const { maskMath } = require('./mathSyntax');
const { wikilinkTarget } = require('./vault/paths');
const { readingContextBlocks } = require('./markdown');
const { State } = require('./review');
const { toLocalDate } = require('./templates');

// 按条数、单字段长度与总字符预算三重封顶，避免超长卡片文本或切换资料库后常驻过多内存。
const CARD_LINKS_CACHE_LIMIT = 2048;
const CARD_LINKS_MAX_FIELD_CHARS = 4096;
const CARD_LINKS_MAX_TOTAL_CHARS = 1_000_000;
const fieldLinksCache = new Map();
let fieldLinksCacheChars = 0;
const EMPTY_LINKS = Object.freeze([]);

function estimateDescriptorsChars(descriptors) {
  let chars = 0;
  for (let i = 0; i < descriptors.length; i += 1) {
    const item = descriptors[i];
    chars += item.target.length + item.literal.length + item.fullName.length + item.fullTarget.length;
  }
  return chars;
}

function extractFieldLinkDescriptors(field) {
  if (!field || !field.includes('[[')) return EMPTY_LINKS;
  const cacheable = field.length <= CARD_LINKS_MAX_FIELD_CHARS;
  if (cacheable) {
    const cached = fieldLinksCache.get(field);
    if (cached !== undefined) {
      fieldLinksCache.delete(field);
      fieldLinksCache.set(field, cached);
      return cached.value;
    }
  }
  const masked = maskMath(maskCode(stripMachineDirectives(field)));
  const descriptors = [];
  if (masked.includes('[[')) {
    for (const { match, isEmbed } of wikilinkMatches(masked)) {
      const destination = match[2] === undefined ? match[1] : match[1].replace(/\\$/, '');
      const { literal, target, heading } = wikilinkParts(match);
      if (!target) continue;
      const fullName = heading ? destination.replaceAll('\\#', '#').trim() : '';
      const fullTarget = fullName ? wikilinkTarget(fullName) : '';
      if (isEmbed && isAttachmentTarget(literal) && (!fullTarget || isAttachmentTarget(fullName))) continue;
      descriptors.push({ target, literal, isEmbed, fullName, fullTarget });
    }
  }
  const value = descriptors.length ? descriptors : EMPTY_LINKS;
  if (cacheable) {
    const cost = field.length + estimateDescriptorsChars(value);
    while (fieldLinksCache.size >= CARD_LINKS_CACHE_LIMIT || fieldLinksCacheChars + cost > CARD_LINKS_MAX_TOTAL_CHARS) {
      const oldest = fieldLinksCache.entries().next().value;
      if (!oldest) break;
      fieldLinksCache.delete(oldest[0]);
      fieldLinksCacheChars -= oldest[1].cost;
    }
    fieldLinksCache.set(field, { value, cost });
    fieldLinksCacheChars += cost;
  }
  return value;
}

const EXCERPT_LENGTH = 168;

// 阅读正文和浏览双链只需笔记索引；卡组或复习日志暂时不可读时，单独提示卡片状态。
async function readContextCards(review) {
  try { return await review.withStates(); }
  catch { return null; }
}

function extractBacklinkContexts(bodyRaw, targetPath, resolver, { maxOccurrences = 12, ...readingOptions } = {}) {
  const text = stripMachineDirectives(bodyRaw).replace(/\r\n?/g, '\n');
  const math = [];
  const links = parseWikilinks(text, { mathRanges: math, resolve: resolver });
  const hits = links.filter(link => link.resolved === targetPath);
  if (!hits.length || maxOccurrences <= 0) return [];

  const blocks = readingContextBlocks(text, resolver, readingOptions);
  const starts = [0];
  for (const newline of text.matchAll(/\n/g)) starts.push(newline.index + 1);
  // 先识别整篇的公式和链接，再取窗口。切口在公式中间就整条略去，不能让
  // 摘录另一端的 $ 与剩下的半条 TeX 错配，也不能截出半个链接的原始语法。
  const protectedSpans = [...math, ...links.map(({ index: start, end }) => ({ start, end }))];
  const contexts = [];
  let blockIndex = 0, line = 1;
  for (const hit of hits) {
    while (starts[line] <= hit.index) line++;
    if (contexts.at(-1)?.line === line) continue;
    while (blocks[blockIndex]?.last < line) blockIndex++;
    const block = blocks[blockIndex];
    if (!block || block.first > line) continue; // 引用定义等不产生可见 DOM 的源码。

    const first = starts[block.first - 1], last = (starts[block.last] ?? text.length + 1) - 1;
    let start = Math.max(first, hit.index - Math.max(0, (EXCERPT_LENGTH - (hit.end - hit.index)) >> 1));
    let end = Math.min(last, Math.max(hit.end, start + EXCERPT_LENGTH));
    start = Math.max(first, Math.min(start, end - EXCERPT_LENGTH));
    for (const span of protectedSpans) {
      if (span.start < start && start < span.end) start = span.end;
      if (span.start < end && end < span.end) end = span.start;
    }
    // 不在 UTF-16 代理项中间切开字符。
    if (start > first && /[\uDC00-\uDFFF]/.test(text[start] || '')) start++;
    if (end < last && /[\uDC00-\uDFFF]/.test(text[end] || '')) end--;
    const prefix = start > first ? '…' : '';
    const snippet = prefix + text.slice(start, end) + (end < last ? '…' : '');
    const hitTargets = hits.filter(other => other.index >= start && other.end <= end).map(other => ({
      index: other.index - start + prefix.length,
      end: other.end - start + prefix.length,
      label: other.display || [resolver.titleOf?.(targetPath) || other.target.split('/').at(-1), other.heading].filter(Boolean).join(' › ')
    }));
    contexts.push({ line, blockLine: block.blockLine, heading: block.heading, snippet, hitTargets });
    if (contexts.length >= maxOccurrences) break;
  }
  return contexts;
}

// 正反面独立解析：背面的围栏或公式不能与正面未闭合的定界符配对。
function cardNotePaths(card, resolver) {
  const paths = new Set();
  const frontLinks = extractFieldLinkDescriptors(card.front);
  const backLinks = extractFieldLinkDescriptors(card.back);
  for (let listIndex = 0; listIndex < 2; listIndex += 1) {
    const list = listIndex === 0 ? frontLinks : backLinks;
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      let resolved = resolver(entry.target);
      let literal = entry.literal;
      if (!resolved && entry.fullTarget) {
        const fullResolved = resolver(entry.fullTarget);
        if (fullResolved) {
          resolved = fullResolved;
          literal = entry.fullName;
        }
      }
      if (resolved && !(entry.isEmbed && isAttachmentTarget(literal))) paths.add(resolved);
    }
  }
  return paths;
}

function linkedCardsForNote(cardsWithStates, notePath, resolver, { nowIso = new Date().toISOString(), today = toLocalDate(new Date(nowIso)) } = {}) {
  const result = { cards: [], total: 0, dueCount: 0, freshCount: 0, activeCount: 0, fragileCount: 0 };
  for (const card of cardsWithStates) {
    if (!cardNotePaths(card, resolver).has(notePath)) continue;
    const { state } = card;
    const fragile = !card.suspended && state.lapses >= 2;
    const status = card.suspended ? 'suspended' : state.state === State.New ? 'new' : state.due <= nowIso ? 'due' : 'learned';
    let statusLabel = { suspended: '已暂停', new: '新卡', due: '到期' }[status];
    if (status === 'learned') {
      const date = toLocalDate(new Date(state.due));
      const short = `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
      statusLabel = `下次 ${date.slice(0, 4) === today.slice(0, 4) ? short : `${date.slice(0, 4)}/${short}`}`;
    }
    result.cards.push({ ...card, status, statusLabel, fragile });
    result.total++;
    if (!card.suspended) result.activeCount++;
    if (fragile) result.fragileCount++;
    if (status === 'due') result.dueCount++;
    if (status === 'new') result.freshCount++;
  }
  const rank = { due: 0, new: 1, learned: 2, suspended: 3 };
  result.cards.sort((a, b) => rank[a.status] - rank[b.status]
    || (a.status === 'due' && Number(b.fragile) - Number(a.fragile))
    || (['due', 'learned'].includes(a.status) && a.state.due.localeCompare(b.state.due))
    || a.id.localeCompare(b.id));
  return result;
}

module.exports = { extractBacklinkContexts, cardNotePaths, linkedCardsForNote, readContextCards };
