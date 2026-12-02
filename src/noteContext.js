const { stripMachineDirectives } = require('./machineDirectives');
const { parseWikilinks } = require('./vault/wikilink');
const { readingContextBlocks } = require('./markdown');
const { State } = require('./review');
const { toLocalDate } = require('./templates');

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
  for (const field of [card.front, card.back]) {
    if (!field?.includes('[[')) continue;
    for (const link of parseWikilinks(stripMachineDirectives(field), { resolve: resolver })) {
      if (link.resolved) paths.add(link.resolved);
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
