const MarkdownIt = require('markdown-it');
const { tex } = require('@mdit/plugin-tex');

function installMathSyntax(md, render = () => '') {
  md.use(tex, { delimiters: 'dollars', mathFence: false, render });
  const inlineRule = md.inline.ruler.__rules__.find(rule => rule.name === 'math_inline_dollar').fn;
  // Inline formulas stay on one source line; multiline TeX belongs in a $$ block.
  md.inline.ruler.at('math_inline_dollar', (state, silent) => {
    const end = state.posMax;
    const newline = state.src.indexOf('\n', state.pos);
    if (newline >= 0) state.posMax = Math.min(end, newline);
    try { return inlineRule(state, silent); }
    finally { state.posMax = end; }
  });
  const rule = md.block.ruler.__rules__.find(rule => rule.name === 'math_block_dollar').fn;
  // An unfinished delimiter must not consume the remainder of the note.
  md.block.ruler.at('math_block_dollar', (state, start, end, silent) => {
    const first = state.src.slice(state.bMarks[start] + state.tShift[start], state.eMarks[start]).trimEnd();
    if (!first.startsWith('$$')) return false;
    let closed = first.length >= 4 && first.endsWith('$$');
    for (let line = start + 1; !closed && line < end; line += 1) {
      if (state.tShift[line] < state.blkIndent && state.bMarks[line] < state.eMarks[line]) break;
      closed = state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]).trimEnd().endsWith('$$');
    }
    return closed && rule(state, start, end, silent);
  }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  return md;
}
const scanner = installMathSyntax(new MarkdownIt({ html: false }));
const scannerInlineRule = scanner.inline.ruler.__rules__.find(rule => rule.name === 'math_inline_dollar').fn;

function blankSpans(value, spans) {
  if (!spans.length) return value;
  let result = '';
  let cursor = 0;
  for (let i = 0; i < spans.length; i += 1) {
    const [start, end] = spans[i];
    if (start < cursor) continue;
    result += value.slice(cursor, start) + value.slice(start, end).replace(/[^\r\n]/g, ' ');
    cursor = end;
  }
  return result + value.slice(cursor);
}

function lineStartOffsets(text) {
  const starts = [0];
  if (!text.includes('\r')) {
    let pos = text.indexOf('\n');
    while (pos !== -1) {
      starts.push(pos + 1);
      pos = text.indexOf('\n', pos + 1);
    }
    return starts;
  }
  for (const match of text.matchAll(/\r\n?|\n/g)) starts.push(match.index + match[0].length);
  return starts;
}

// Input already has code masked. Preserve offsets/newlines for source replacements.
function maskMath(source, collectRanges = null) {
  const text = String(source ?? '');
  if (!text.includes('$')) return text;

  const ranges = [];
  if (text.includes('$$')) {
    const starts = lineStartOffsets(text);
    let normalized = text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
    if (normalized.includes('\0')) normalized = normalized.replaceAll('\0', '\uFFFD');
    const tokens = [];
    scanner.block.parse(normalized, scanner, {}, tokens);
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.type === 'math_block') {
        ranges.push([starts[token.map[0]], starts[token.map[1]] ?? text.length]);
      }
    }
  }

  const blocksMasked = blankSpans(text, ranges);
  const inlineRanges = [];
  if (blocksMasked.includes('$')) {
    const inlineSrc = blocksMasked.includes('\r') ? blocksMasked.replace(/\r/g, '\n') : blocksMasked;
    const state = new scanner.inline.State(inlineSrc, scanner, {}, []);
    while (state.pos < state.posMax) {
      const nextDollar = blocksMasked.indexOf('$', state.pos);
      if (nextDollar < 0 || nextDollar >= state.posMax) break;
      state.pos = nextDollar;
      const start = state.pos;
      let slashes = 0;
      for (let i = start - 1; i >= 0 && blocksMasked.charCodeAt(i) === 92; i -= 1) slashes += 1;
      const count = state.tokens.length;
      if (slashes % 2 === 0 && scannerInlineRule(state, false)) {
        if (state.tokens.length > count && state.tokens[state.tokens.length - 1].type === 'math_inline') {
          inlineRanges.push([start, state.pos]);
        }
      } else {
        state.pos = start + 1;
      }
    }
  }
  if (collectRanges) {
    for (let i = 0; i < ranges.length; i += 1) {
      collectRanges.push({ start: ranges[i][0], end: ranges[i][1], block: true });
    }
    for (let i = 0; i < inlineRanges.length; i += 1) {
      const [start, end] = inlineRanges[i];
      collectRanges.push({ start, end, block: text.startsWith('$$', start) });
    }
    if (ranges.length && inlineRanges.length) collectRanges.sort((a, b) => a.start - b.start);
  }
  return blankSpans(blocksMasked, inlineRanges);
}
module.exports = { installMathSyntax, maskMath };
