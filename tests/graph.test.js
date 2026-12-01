const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');
const { openDatabase } = require('../src/db');
const { buildGraphData } = require('../src/graph');
const { State } = require('../src/review');
const { createIndexer } = require('../src/vault/indexer');
const { writeNote } = require('../src/vault/note');

const now = () => new Date('2026-11-01T12:00:00Z');
async function vault(t) {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-graph-'));
  const config = loadConfig({ vaultDir, dbPath: ':memory:', readOnly: true, syncEnabled: false });
  await fs.mkdir(config.notesDir);
  const db = openDatabase(':memory:');
  t.after(async () => { db.close(); await fs.rm(vaultDir, { recursive: true, force: true }); });
  const indexer = createIndexer({ db, vaultDir: config.notesDir });
  return { db, indexer, config, add: (file, body, data = {}) => writeNote(config.notesDir, file, { data, body }) };
}

test('图谱按显式、唯一邻居计度；合并双向边，保留待建目标，排除歧义、自链与公式中的伪链接', async t => {
  const { db, add, indexer } = await vault(t);
  await add('research/A.md', '[[B]] [[reading/B|同一目标]] [[A]] [[待补]] [[同名]]\n\n`[[示例]]`', { tags: ['方法'] });
  await add('reading/B.md', '[[A#结论]] [[待补]]', { tags: ['方法'] });
  for (const file of ['calendar/day.md', 'a/同名.md', 'b/同名.md']) await add(file, '无双链');
  await indexer.scan();
  const state = { state: State.Review, due: '2026-11-01T11:00:00.000Z', lapses: 2 };
  // The same card can mention A on both sides without adding two rings to A.
  const cards = [
    { front: '关于 [[A]]', back: '来自 [[research/A]] 和 [[B]]', state },
    { front: '已暂停', back: '[[A]]', suspended: true, state },
    { front: 'example', back: '`[[A]]`\n\n$$\n[[A]]\n$$', state },
    { front: '新卡', back: '[[B]]', state: { ...state, state: State.New, lapses: 0 } }
  ];
  let reads = 0;
  const { nodes, edges, stats, sections } = await buildGraphData({ db, now, reviewService: { withStates() { reads++; return cards; } } });
  assert.equal(reads, 1);
  assert.deepEqual(stats, { notes: 5, links: 1, missing: 1, tags: 1 });
  assert.equal(nodes.length, 7);
  const lookup = id => nodes.find(node => node.id === id);
  assert.ok(!lookup('missing:同名') && !lookup('missing:示例'));
  const a = lookup('research/A.md'), b = lookup('reading/B.md');
  assert.deepEqual([a.degree, a.inDegree, a.outDegree, a.cardCount, a.activeCardCount, a.dueCardCount, a.fragileCardCount], [2, 1, 2, 2, 1, 1, 1]);
  assert.deepEqual([b.cardCount, b.activeCardCount, b.dueCardCount, b.fragileCardCount], [2, 2, 1, 1]);
  assert.deepEqual(a.tags, ['方法']);
  assert.ok(a.mtimeMs > 0);
  assert.equal(lookup('calendar/day.md').isCalendar, true);
  assert.equal(lookup('tag:方法').degree, 2);
  assert.equal(lookup('missing:待补').degree, 2);
  assert.ok(sections.some(row => row.id === 'reading' && row.label === '阅读笔记'));
  const links = edges.filter(edge => edge.type === 'link');
  assert.equal(links.length, 1);
  assert.equal(links[0].bidirectional, true);
  assert.deepEqual(new Set([links[0].source, links[0].target]), new Set([a.id, b.id]));
  for (const type of ['missing', 'tag']) assert.equal(edges.filter(edge => edge.type === type).length, 2);
});

test('只读图谱 HTML 校验局部范围，API 不缓存、不发送笔记正文，并随索引刷新', async t => {
  const { db, add, indexer, config } = await vault(t);
  const app = createApp(config, { db, indexer, now });
  const snapshot = () => request(app).get('/api/graph').expect('Content-Type', /json/).expect('Cache-Control', 'no-store').expect(200);
  assert.deepEqual((await snapshot()).body.nodes, []);
  await add('inbox/a.md', '这段原文不应传入图谱 [[下一篇]]', { title: 'A < B & C' });
  await indexer.scan();
  const first = await snapshot();
  assert.doesNotMatch(first.text, /这段原文/);
  assert.equal(first.body.stats.missing, 1);
  const page = async query => (await request(app).get('/graph').query(query).expect('Content-Security-Policy', /script-src 'self';/).expect(200)).text;
  const local = await page({ focus: 'inbox/a.md', depth: '3' });
  assert.match(local, /class="page page-canvas"/);
  assert.match(local, /data-focus="inbox\/a\.md"/);
  assert.match(local, /data-depth="3"/);
  assert.doesNotMatch(local, /A < B & C|<script(?![^>]*\bsrc=)[^>]*>/i);
  for (const focus of ['../a.md', 'missing.md', ['inbox/a.md', 'missing.md']]) assert.match(await page({ focus }), /data-focus=""/);
  for (const depth of ['0', '4', '1x', ['1', '2']]) assert.match(await page({ focus: 'inbox/a.md', depth }), /data-depth="1"/);
  await add('下一篇.md', '[[inbox/a]]');
  await indexer.scan();
  const second = (await snapshot()).body;
  assert.equal(second.stats.missing, 0);
  assert.equal(second.edges[0].bidirectional, true);
});

test('卡组目录损坏时，笔记正文、反链摘录和图谱连线仍可读取', async t => {
  const { db, add, indexer, config } = await vault(t);
  await add('source.md', '来源 [[target]]');
  await add('target.md', '可以阅读这段正文');
  await indexer.scan();
  await fs.writeFile(path.join(config.vaultDir, 'cards'), '普通文件');
  const app = createApp(config, { db, indexer, now });
  const page = await request(app).get('/note/target.md').expect(200);
  for (const text of ['可以阅读这段正文', 'backlink-snippet', '关联卡片暂时无法读取']) assert.ok(page.text.includes(text));
  const { body } = await request(app).get('/api/graph').expect(200);
  assert.equal(body.cardsAvailable, false);
  assert.equal(body.stats.links, 1);
});

test('阅读页、索引和关联卡片对转义符、笔记嵌入和附件采用同一规则', async t => {
  const { db, add, indexer, config } = await vault(t);
  const source = '转义 \\[[skip]]，成对反斜杠 \\\\[[real]]，笔记 ![[v1.0]]，图片 ![[pic.png]]，文字叹号 \\![[literal]]。';
  await add('source.md', source);
  for (const name of ['skip', 'real', 'v1.0', 'literal']) await add(name + '.md', name);
  await indexer.scan();
  await fs.mkdir(path.join(config.vaultDir, 'cards'));
  await fs.writeFile(path.join(config.vaultDir, 'cards', 'deck.md'), '## 相关卡片\n\n' + source + '\n');
  const app = createApp(config, { db, indexer, now });
  const page = await request(app).get('/note/source.md').expect(200);
  assert.match(page.text, /转义 \[\[skip\]\]/);
  assert.match(page.text, /成对反斜杠 \\<a href="\/note\/real.md"/);
  assert.match(page.text, /笔记 <a href="\/note\/v1\.0.md"/);
  assert.match(page.text, /文字叹号 !<a href="\/note\/literal.md"/);
  const { body } = await request(app).get('/api/graph').expect(200);
  assert.deepEqual([body.stats.links, body.stats.missing], [3, 0]);
  assert.deepEqual(body.nodes.filter(node => node.cardCount === 1).map(node => node.id).sort(),
    ['literal.md', 'real.md', 'v1.0.md']);
  assert.deepEqual(db.backlinks('skip.md'), []);
  assert.deepEqual(db.backlinks('v1.0.md').map(row => row.path), ['source.md']);
});
