// 大文件和重复卡片的手动基准。每种场景用独立的 node --expose-gc 进程，避免混用峰值。
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');

const round = n => Math.round(n * 100) / 100;
const mib = bytes => round(bytes / 1048576);

async function measure(name, n, run) {
  const hash = createHash('sha256');
  await run();
  await delay(5);
  global.gc();
  const initial = process.memoryUsage();
  const loop = monitorEventLoopDelay({ resolution: 1 });
  loop.enable();
  const ms = [];
  let cpuUs = 0;
  let result;
  for (let i = 0; i < n; i++) {
    await delay(5);
    const cpu = process.cpuUsage();
    const start = performance.now();
    result = await run();
    ms.push(performance.now() - start);
    const { user, system } = process.cpuUsage(cpu);
    cpuUs += user + system;
    hash.update(JSON.stringify(result));
  }
  await delay(5);
  loop.disable();
  global.gc();
  const end = process.memoryUsage();
  // 保持最后一次结果存活，例如列表摘要不应连带保留整篇笔记。
  assert.ok(JSON.stringify(result).length > 0);
  ms.sort((a, b) => a - b);
  console.log(JSON.stringify({ name, n, p50: round(ms[Math.ceil(n / 2) - 1]), p95: round(ms[Math.ceil(n * 0.95) - 1]),
    cpuMsPerOp: round(cpuUs / n / 1000), loopMaxMs: round(loop.max / 1e6), heapDeltaMiB: mib(end.heapUsed - initial.heapUsed),
    rssMiB: mib(end.rss), peakMiB: round(process.resourceUsage().maxRSS / 1024), sha256: hash.digest('hex') }));
}

async function cards(root, interleaved = false) {
  const { deleteCard, parseCardFile } = require('../src/cards');
  const { hashContent } = require('../src/vault/note');
  const file = 'cards/lecture.md';
  const count = Number(process.argv[3] || 500);
  assert.ok(Number.isSafeInteger(count) && count > 1, '请指定至少两张卡片');
  const raw = Array.from({ length: count }, (_, i) =>
    '## 例题' + (interleaved && i % 2 ? ' ' + i : '') + '\n\n答案 ' + i + '\n\n').join('');
  const previous = parseCardFile(file, raw);
  const expectedHash = hashContent(raw);
  await fs.mkdir(path.join(root, 'cards'));
  await measure(interleaved ? 'interleavedCards' : 'duplicateCards', 5, async () => {
    await fs.writeFile(path.join(root, file), raw);
    await deleteCard(root, { id: previous[0].id, expectedHash });
    const saved = await fs.readFile(path.join(root, file), 'utf8');
    const result = parseCardFile(file, saved);
    assert.equal(result.length, previous.length - 1);
    for (let i = 0; i < result.length; i++) {
      assert.equal(result[i].id, previous[i + 1].id);
      assert.equal(result[i].legacyId, previous[i + 1].legacyId);
      assert.equal(result[i].back, previous[i + 1].back);
    }
    return saved;
  });
}

async function restore(root) {
  const { restoreDeck, parseCardFile } = require('../src/cards');
  const file = 'cards/lecture.md';
  const snapshot = Array.from({ length: 500 }, (_, i) => `## 问题 ${i}\r\n\r\n    答案 ${i}\r\n\r\n`).join('');
  const original = parseCardFile(file, snapshot);
  const moved = original.map(({ id, front }) => `## ${front}\n<!-- workstation:card:v1 ${JSON.stringify({ id })} -->\n\n已移动\n`).join('');
  await fs.mkdir(path.join(root, 'cards'));
  await fs.writeFile(path.join(root, 'cards/other.md'), moved);
  await measure('restoreMovedCards', 5, async () => {
    await fs.rm(path.join(root, file), { force: true });
    await restoreDeck(root, file, snapshot, 'missing');
    const raw = await fs.readFile(path.join(root, file), 'utf8');
    const result = parseCardFile(file, raw);
    assert.equal(result.length, original.length);
    for (const [i, card] of result.entries()) {
      assert.equal(card.id, original[i].id + '-2');
      assert.equal(card.legacyId, card.id);
      assert.equal(card.back, original[i].back);
    }
    assert.equal(await fs.readFile(path.join(root, 'cards/other.md'), 'utf8'), moved);
    return raw;
  });
}

async function peer(root) {
  const { deleteCard, parseCardFile } = require('../src/cards');
  const { hashContent } = require('../src/vault/note');
  const file = 'cards/other.md';
  const raw = Array.from({ length: 500 }, (_, i) => `## 例题\n\n答案 ${i}\n\n`).join('');
  const id = 'other/例题';
  const moved = `## 已移动\n<!-- workstation:card:v1 ${JSON.stringify({ id })} -->\n原卡\n`;
  const previous = parseCardFile(file, raw, { taken: new Set([id]) });
  await fs.mkdir(path.join(root, 'cards'));
  await measure('protectPeers', 5, async () => {
    await fs.writeFile(path.join(root, file), raw);
    await fs.writeFile(path.join(root, 'cards/source.md'), moved);
    await deleteCard(root, { id, expectedHash: hashContent(moved) });
    const saved = await fs.readFile(path.join(root, file), 'utf8');
    const result = parseCardFile(file, saved);
    assert.equal(result.length, previous.length);
    for (const [i, card] of result.entries()) {
      assert.equal(card.id, previous[i].id);
      assert.equal(card.legacyId, previous[i].legacyId);
      assert.equal(card.back, previous[i].back);
    }
    return saved;
  });
}

async function index(root) {
  const { openDatabase } = require('../src/db');
  const { createIndexer } = require('../src/vault/indexer');
  const file = 'research.md';
  const body = '# 研究记录\n\n' + '研究笔记，记录实验结果与误差分析。Model evaluation. [[数据]]\n\n'.repeat(3000)
    + '- [ ] 重新核对 @2026-12-20\n';
  await fs.writeFile(path.join(root, file), body);
  const db = openDatabase(':memory:');
  try {
    const indexer = createIndexer({ vaultDir: root, db });
    assert.equal((await indexer.scan()).added, 1);
    await measure('sameContent', 12, async () => {
      const stats = await indexer.scan({ paths: [file] });
      assert.equal(stats.unchanged, 1);
      return [db.getIndexed(file).hash, db.outboundLinks(file), db.listTasks()];
    });
  } finally { db.close(); }
}

async function tasks() {
  const { extractTasks } = require('../src/tasks');
  const body = Array.from({ length: 1500 }, (_, i) =>
    '第 ' + i + ' 段 **报告**，参考 [图表](https://example.org/' + i + ')、`code` 及公式 $x^2$。\n\n'
    + (i % 25 ? '' : '- [ ] 跟进 ' + i + ' [参考][doc] @2026-12-10\n\n')).join('') + '[doc]: /notes/one.md\n';
  await measure('taskExtraction', 15, () => {
    const items = extractTasks(body, { includeDates: true });
    assert.equal(items.length, 60);
    assert.ok(items.every(item => item.due === '2026-12-10'));
    return items;
  });
}

// 可选的 undo --heap 诊断。在计时与峰值采样之后读取 V8 快照，只统计
// originalLine 字段可达的字符串（含切片的父串），按节点去重，不将快照写到磁盘。
async function undoStringBytes() {
  const { getHeapSnapshot } = require('node:v8');
  const { json } = require('node:stream/consumers');
  const { snapshot, nodes, edges, strings } = await json(getHeapSnapshot());
  const { node_fields: nf, node_types: nt, edge_fields: ef, edge_types: et } = snapshot.meta;
  const type = nf.indexOf('type'), size = nf.indexOf('self_size'), count = nf.indexOf('edge_count');
  const kind = ef.indexOf('type'), name = ef.indexOf('name_or_index'), target = ef.indexOf('to_node');
  const property = et[kind].indexOf('property');
  const offsets = new Uint32Array(nodes.length / nf.length + 1);
  const stack = [];
  for (let i = 0, index = 0; i < nodes.length; i += nf.length, index++) {
    const end = offsets[index] + nodes[i + count] * ef.length;
    offsets[index + 1] = end;
    for (let e = offsets[index]; e < end; e += ef.length) {
      if (edges[e + kind] !== property || strings[edges[e + name]] !== 'originalLine') continue;
      // V8 的对象字面量模板也有这个属性，但值是占位符而非用户字符串。
      const to = edges[e + target];
      if (nt[type][nodes[to + type]].endsWith('string')) stack.push(to);
    }
  }
  const entries = stack.length;
  assert.equal(entries, 64);
  const seen = new Set();
  let bytes = 0, slices = 0;
  while (stack.length) {
    const i = stack.pop();
    if (seen.has(i)) continue;
    seen.add(i);
    bytes += nodes[i + size];
    const tag = nt[type][nodes[i + type]];
    if (tag === 'string') continue;
    assert.ok(tag === 'sliced string' || tag === 'concatenated string', tag);
    if (tag === 'sliced string') slices++;
    const index = i / nf.length;
    for (let e = offsets[index]; e < offsets[index + 1]; e += ef.length) {
      if (['parent', 'first', 'second'].includes(strings[edges[e + name]])) stack.push(edges[e + target]);
    }
  }
  console.log(JSON.stringify({ entries, slices, stringNodes: seen.size, stringBytes: bytes }));
}

async function undo(root) {
  const { updateTask, undoTask } = require('../src/taskActions');
  const { hashContent } = require('../src/vault/note');
  const raw = '# 周报\r\n\r\n- [ ] 核对会议记录 📌 @2026-12-10 与 @2026-12-11\r\n\r\n'
    + ('项目进展与实验记录。'.repeat(50) + '\n').repeat(1000);
  const expectedHash = hashContent(raw);
  const records = [];
  const files = Array.from({ length: 65 }, (_, i) => i + '.md');
  for (const file of files) await fs.writeFile(path.join(root, file), raw);
  await measure('taskUndo', 64, async () => {
    const file = files[records.length];
    const result = await updateTask(root, { path: file, line: 3, expectedHash, done: true, due: '' });
    records.push({ undoToken: result.undoToken, expectedHash: result.hash });
    return result.hash;
  });
  if (process.argv.includes('--heap')) await undoStringBytes();
  // 预热那一项已自然淘汰，其余 64 次撤销仍须逐字还原。
  await assert.rejects(undoTask(root, records[0]), { status: 409 });
  for (let i = 1; i < records.length; i++) {
    assert.equal((await undoTask(root, records[i])).hash, expectedHash);
    assert.equal(await fs.readFile(path.join(root, files[i]), 'utf8'), raw);
  }
}

async function search(root, late = false) {
  const { openDatabase } = require('../src/db');
  const { createSearch } = require('../src/search');
  const { tokenizeToText } = require('../src/segment');
  const db = openDatabase(':memory:');
  try {
    const body = 'Model evaluation.\n\n' + '实验报告结果与误差分析。 '.repeat(6000) + 'Appendix';
    const tokens = tokenizeToText(body);
    for (let i = 0; i < 50; i++) {
      db.replaceNote({ path: i + '.md', title: '笔记', titleTokens: '笔记', body, bodyTokens: tokens,
        hash: 'seed-' + i, section: '', mtimeMs: i, indexedAt: '2026-12-01', size: Buffer.byteLength(body), links: [], tags: [] });
    }
    const engine = createSearch(db);
    await measure(late ? 'lateSearch' : 'longSearch', 10, () => {
      const result = engine.search(late ? 'Appendix' : 'Model');
      assert.equal(result.results.length, 50);
      assert.ok(result.results.every(row => late ? row.snippet.endsWith('Appendix') : row.snippet.startsWith('Model evaluation. ')));
      return result;
    });
  } finally { db.close(); }
}

async function diff() {
  const { compareText } = require('../src/lineDiff');
  const lines = Array.from({ length: 100000 }, (_, i) => '第 ' + i + ' 行');
  const before = lines.join('\n');
  lines[40000] = '已修改';
  const after = lines.join('\n');
  await measure('sparseDiff', 10, () => {
    const result = compareText(before, after);
    assert.equal(result.added, 1);
    assert.equal(result.removed, 1);
    assert.equal(result.hunks[1].rows.length, 8);
    return result;
  });
}

async function log(root, undoLog = false) {
  const { createReviewService } = require('../src/reviewService');
  const { readEvents, replay } = require('../src/review');
  await fs.mkdir(path.join(root, 'cards'));
  await fs.mkdir(path.join(root, 'reviews'));
  const count = 3000;
  const ids = Array.from({ length: count }, (_, i) => 'deck/题目 ' + i);
  const deck = ids.map((_, i) => '## 题目 ' + i + '\n\n答案 ' + i + '\n\n').join('');
  await fs.writeFile(path.join(root, 'cards/deck.md'), deck);
  for (let month = 0; month < 24; month++) {
    const start = Date.UTC(2024, month, 1);
    const lines = Array.from({ length: 5000 }, (_, i) => {
      const index = month * 5000 + i;
      return JSON.stringify({ card_id: ids[index % count], card_id_version: 2, event_id: 'seed-' + index,
        rating: 3, ts: new Date(start + i * 480000).toISOString(), elapsed_ms: 3000 });
    });
    const file = new Date(start).toISOString().slice(0, 7) + '-pc.jsonl';
    await fs.writeFile(path.join(root, 'reviews', file), lines.join('\n') + '\n');
  }
  // 避开粗粒度时间戳的复核窗口，保留每次评分正常的签名与日志内容校验。
  await delay(2100);
  if (undoLog) {
    const { createReviewStore } = require('../src/review');
    const store = createReviewStore({ vaultDir: root, device: 'pc', now: () => new Date('2026-12-27T12:00:00Z') });
    let active = 120000;
    await measure('reviewUndo', 20, async () => {
      const id = 'seed-' + (--active);
      assert.equal(await store.latestLocalEventId(), id);
      const result = await store.undo(id);
      assert.deepEqual(result, { ok: true, eventId: id });
      assert.equal((await store.readEvents()).length, active);
      return result;
    });
    assert.equal((await readEvents(root)).length, active);
    assert.equal(await store.latestLocalEventId(), 'seed-' + (active - 1));
    return;
  }
  let index = 0;
  const now = () => new Date(Date.UTC(2026, 10, 15, 12, 0, index));
  const service = createReviewService({ vaultDir: root, device: 'pc', now });
  global.gc();
  const before = process.memoryUsage().heapUsed;
  const start = performance.now();
  const initial = await service.readSnapshot();
  const loadMs = round(performance.now() - start);
  assert.equal(initial.withStates()[0].state.reviewCount, 40);
  global.gc();
  console.log(JSON.stringify({ name: 'logLoad', loadMs, heapDeltaMiB: mib(process.memoryUsage().heapUsed - before) }));
  await measure('longLog', 40, async () => {
    const id = ids[index++];
    const saved = await service.answer(id, 3, 1000, 'answer-' + index);
    assert.equal(saved.duplicate, false);
    const [updated] = await service.withStates({ ids: new Set([id]) });
    assert.equal(updated.state.reviewCount, 41);
    return updated.state;
  });
  assert.equal(initial.withStates()[0].state.reviewCount, 40);
  const states = replay(await readEvents(root), ids);
  for (const card of await service.withStates()) assert.deepEqual(card.state, states.get(card.id));
}

// 单独计时索引行转图谱的过程。覆盖较长的路径、双向边、重复指向和待建节点。
async function graphData() {
  const { buildGraphData } = require('../src/graph');
  const { createCardLinkResolver } = require('../src/noteContext');
  const { State } = require('../src/review');
  const count = 6000;
  const file = i => 'reading/实验项目一组/参考文献/从理论到实践/参考资料 版本2 ' + i + '.md';
  const notes = Array.from({ length: count }, (_, i) =>
    ({ path: file(i), title: '研究 ' + i, section: 'reading', mtimeMs: i }));
  const tags = notes.map(({ path }) => ({ tag: '测试', path }));
  const links = [];
  for (let i = 0; i < count; i++) {
    const source = file(i);
    function add(delta) {
      const resolved = file((i + delta + count) % count);
      links.push({ source, target: resolved.slice(0, -3), resolved });
    }
    for (let j = 0; j < 10; j++) add(1 + 17 * j);
    if (i % 5 === 0) add(-1);
    if (i % 9 === 0) add(1);
    if (i % 3 === 0) links.push({ source, target: '未创建 ' + i % 100, resolved: '' });
  }
  const db = { graphRows: () => ({ notes, links, tags }) };
  const cards = Array.from({ length: 3000 }, (_, i) => ({
    front: '问题 ' + i, back: '[[' + file(i) + ']]',
    state: { state: State.Review, due: '2026-12-23', lapses: 2 }
  }));
  const reviewService = { withStates: () => cards, cardNotePaths: createCardLinkResolver() };
  const now = new Date('2026-12-27T12:00:00Z');
  await measure('graphData', 20, async () => {
    const result = await buildGraphData({ db, reviewService, now });
    assert.deepEqual(result.stats, { notes: count, links: count * 10, missing: 100, tags: 1 });
    assert.equal(result.nodes[0].dueCardCount, 1);
    return result;
  });
}

async function overview() {
  const { buildReviewOverview } = require('../src/reviewOverview');
  const cards = Array.from({ length: 3000 }, (_, i) => ({ id: 'deck/题目 ' + i }));
  const events = [];
  // 同一月份的两台设备各自有序，合并后交错。保留近期、超过热力图窗口的历史和重复作答。
  for (let m = 0; m < 24; m++) {
    for (const device of [0, 1]) {
      for (let i = 0; i < 2500; i++) {
        const at = m * 5000 + 2 * i + device;
        events.push({ cardId: cards[(at - (at % 10 === 1 ? 1 : 0)) % cards.length].id,
          ts: new Date(Date.UTC(2025, m, 1) + (2 * i + device) * 480000).toISOString(),
          rating: at % 7 === 0 ? 1 : 3, source: m + '-' + device, line: i });
      }
    }
  }
  await measure('reviewOverview', 10, () => {
    const value = buildReviewOverview({ events, cards, today: '2026-12-26' });
    assert.ok(value.hasHistory && value.recent.retention.sample > 1000);
    assert.equal(value.heatmap.columns.length, 26);
    return value;
  });
}

// 跟踪多年积累的已完成、无期限和远期待办。记录今日页实际使用的完整快照。
async function today(root, calendar = false) {
  const { openDatabase } = require('../src/db');
  const { createAggregator } = require('../src/aggregate');
  const db = openDatabase(':memory:');
  const now = () => new Date('2026-12-27T12:00:00');
  const dates = [null, '2026-12-26', '2026-12-27', '2026-12-28', '2027-01-03', '2027-06-30'];
  try {
    db.inTransaction(() => {
      for (let i = 0; i < 1000; i++) {
        const tasks = Array.from({ length: 20 }, (_, line) => ({
          line: line + 1, title: '待办 ' + i + '-' + line,
          done: line < 12, due: line === 19 ? dates[i % dates.length] : line > 11 ? null : '2026-12-01'
        }));
        db.replaceNote({ path: i + '.md', title: '笔记 ' + i, titleTokens: '笔记', body: '', bodyTokens: '',
          hash: 'seed-' + i, section: '', mtimeMs: i, indexedAt: '2026-12-01', size: 0, links: [], tags: [], tasks },
        { batch: true });
      }
    });
    if (calendar) {
      const from = '2026-11-30', to = '2027-01-10';
      const full = () => {
        const tasks = db.listTasks();
        return { rows: tasks.filter(t => t.due >= from && t.due <= to), undatedCount: tasks.filter(t => !t.due).length };
      };
      const select = () => db.listCalendarTasks ? db.listCalendarTasks(from, to) : full();
      assert.deepEqual(select(), full());
      await measure('calendarTasks', 20, select);
      return;
    }
    const aggregate = createAggregator({ config: { notesDir: root, vaultDir: root, device: 'pc' }, db, now });
    await measure('todayTasks', 20, async () => {
      const value = await aggregate.today();
      const { total, open, done, overdue, dueToday, dueNow, upcoming } = value.tasks;
      assert.deepEqual([total, open, done, overdue, dueToday, dueNow.length, upcoming.length],
        [20000, 8000, 12000, 167, 167, 334, 3]);
      assert.equal(value.overview.forecast[0].deadlines.length, 167);
      assert.equal(value.overview.forecast[6].deadlines.length, 166);
      return value;
    });
  } finally { db.close(); }
}

// 独立进程内的模块加载诊断。同时报告首次使用公式、高亮的代价。
function load() {
  global.gc();
  const start = process.memoryUsage();
  const t = performance.now();
  require('../src/runtime');
  const { renderMarkdown } = require('../src/markdown');
  const { cardPreview } = require('../src/viewHelpers');
  const plain = renderMarkdown('# 进展\n\n测试') + cardPreview('普通内容');
  const plainMs = round(performance.now() - t);
  global.gc();
  const memory = process.memoryUsage();
  const next = performance.now();
  const rich = renderMarkdown('公式 $x^2$') + cardPreview('$f(x)$')
    + renderMarkdown('~~~js\nif (true) return 1;\n~~~');
  const richMs = round(performance.now() - next);
  assert.match(rich, /katex-mathml/);
  assert.match(rich, /hljs-keyword/);
  global.gc();
  console.log(JSON.stringify({ name: 'load', plainMs, richMs, plainHeapMiB: mib(memory.heapUsed - start.heapUsed),
    plainRssMiB: mib(memory.rss - start.rss), richHeapMiB: mib(process.memoryUsage().heapUsed - start.heapUsed),
    sha256: createHash('sha256').update(plain + rich).digest('hex') }));
}

const cases = {
  cards, interleaved: root => cards(root, true), restore, peer, index, tasks, undo, search,
  late: () => search(null, true), diff, log, logUndo: root => log(root, true), overview, today, calendar: root => today(root, true), graphData, load
};
async function main() {
  const mode = process.argv[2];
  if (!global.gc || !Object.hasOwn(cases, mode)) throw new Error(`node --expose-gc scripts/benchmark-large.js ${Object.keys(cases).join('|')}`);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-large-'));
  try { await cases[mode](root); }
  finally { await fs.rm(root, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
