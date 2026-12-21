// 每种路径使用独立进程，避免上一组留下的缓存影响读数。
// node --expose-gc scripts/benchmark-render-cache.js [control|card|snippet|math]
const { createHash } = require('node:crypto');
const { renderMarkdown } = require('../src/markdown');
const { cardPreview } = require('../src/viewHelpers');

const mode = process.argv[2];
if (!global.gc || !['control', 'card', 'snippet', 'math'].includes(mode)) {
  throw new Error('请使用 node --expose-gc scripts/benchmark-render-cache.js control|card|snippet|math');
}

function render(i) {
  const formula = '$x_{' + i + '}+y_{' + (i + 152) + '}$';
  const text = (mode === 'control' ? '变量' : formula) + '\n\n' + '论'.repeat(120000);
  if (mode === 'card') return cardPreview(text);
  if (mode === 'snippet') return renderMarkdown(text.slice(0, formula.length), undefined, { anchors: false });
  return renderMarkdown(text);
}

function heap() {
  global.gc();
  global.gc();
  return Math.round(process.memoryUsage().heapUsed / 1048576 * 100) / 100;
}

const digest = createHash('sha256');
for (let i = 0; i < 5; i++) render(i);
const start = heap();
const t = performance.now();
for (let i = 10; i < 210; i++) digest.update(render(i));
const ms = Math.round(performance.now() - t);
console.log(JSON.stringify({ mode, ms, start, end: heap(), rss: Math.round(process.memoryUsage().rss / 1048576),
  hash: digest.digest('hex') }));
