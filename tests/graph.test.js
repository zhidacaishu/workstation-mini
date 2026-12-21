const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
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
  assert.match(local, /data-option="nodeSize"[^>]*step="0\.01"/);
  assert.match(local, /aria-label="标题阈值"[^>]*data-option="labelThreshold"/);
  assert.doesNotMatch(local, /有关联卡片|有到期卡片/);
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

async function graphWindow(cookies, storage = new Map(), { wide = true } = {}) {
  function element() {
    const children = new Map();
    return {
      dataset: {}, style: { setProperty() {} }, setAttribute() {}, append() {}, replaceChildren() {},
      addEventListener(name, handler) { this[name] = handler; },
      querySelector(selector) {
        if (!children.has(selector)) children.set(selector, element());
        return children.get(selector);
      }
    };
  }
  const root = element(), select = selector => root.querySelector(selector);
  const tags = Object.assign(element(), { dataset: { filter: 'tags' }, defaultChecked: false });
  const distance = Object.assign(element(), { dataset: { option: 'linkDistance' }, defaultValue: '88', nextElementSibling: {} });
  Object.defineProperty(distance, 'valueAsNumber', { get: () => Number(distance.value) });
  root.querySelectorAll = selector => selector === '[data-filter]' ? [tags] : [distance];
  select('canvas').getContext = () => null;
  const document = {
    hidden: true, querySelector: () => root, createElement: element, createTextNode: text => text, addEventListener() {},
    get cookie() { return [...cookies.values()].map(line => line.split(';')[0]).join('; '); },
    set cookie(line) { cookies.set(line.slice(0, line.indexOf('=')), line); }
  };
  vm.runInNewContext(await fs.readFile(path.join(__dirname, '../src/public/graph.js'), 'utf8'), {
    document, matchMedia: query => ({ matches: !query.includes('min-width') || wide, addEventListener() {} }),
    localStorage: storage && { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
  });
  return { tags, distance, drawer: select('#graph-drawer'), toggle: select('.graph-toggle'), reset: select('[data-graph-reset]') };
}

test('切换端口后图谱仍能恢复筛选、滑块和宽窗抽屉，重置后恢复默认值', async () => {
  const cookies = new Map(), firstPort = new Map();
  const first = await graphWindow(cookies, firstPort);
  assert.equal(first.drawer.hidden, true);
  first.tags.checked = true; first.tags.change();
  first.distance.value = '100'; first.distance.input();
  first.toggle.click();
  assert.equal(JSON.parse(firstPort.get('graph-preferences-v1')).linkDistance, 100);
  assert.equal(firstPort.get('graph-drawer-open'), '1');
  for (const name of ['graph_prefs', 'graph_drawer']) {
    const cookie = cookies.get(name);
    for (const attr of ['Path=/', 'Max-Age=31536000', 'SameSite=Strict']) assert.ok(cookie.split('; ').includes(attr));
    assert.doesNotMatch(cookie, /;\s*Domain=/i);
  }
  const second = await graphWindow(cookies);
  assert.equal(second.tags.checked, true);
  assert.equal(second.distance.valueAsNumber, 100);
  assert.equal(second.drawer.hidden, false);
  second.reset.click(); second.toggle.click();
  const back = await graphWindow(cookies, firstPort);
  assert.equal(back.tags.checked, false);
  assert.equal(back.distance.valueAsNumber, 88);
  assert.equal(back.drawer.hidden, true);
});

test('图谱迁移旧端口的分区偏好，任一存储不可用时仍可读取和保存', async () => {
  const id = '分区; = % 🗂️';
  const legacy = new Map([
    ['graph-preferences-v1', JSON.stringify({ tags: true, excluded: [id] })],
    ['graph-drawer-open', '1']
  ]);
  const cookies = new Map();
  const migrated = await graphWindow(cookies, legacy, { wide: false });
  assert.equal(migrated.drawer.hidden, true, '窄窗也迁移已保存的宽窗抽屉偏好');
  assert.equal(migrated.tags.checked, true);
  const encoded = cookies.get('graph_prefs').split(';')[0].slice('graph_prefs='.length);
  assert.deepEqual(JSON.parse(decodeURIComponent(encoded)).excluded, [id]);
  assert.match(cookies.get('graph_drawer'), /^graph_drawer=1;/);
  const cookieOnly = await graphWindow(cookies, null);
  assert.equal(cookieOnly.tags.checked, true);
  assert.equal(cookieOnly.drawer.hidden, false);
  cookieOnly.reset.click(); cookieOnly.toggle.click();
  assert.equal((await graphWindow(cookies)).tags.checked, false);
  assert.equal((await graphWindow(cookies)).drawer.hidden, true);
  const localOnly = await graphWindow(null, legacy);
  assert.equal(localOnly.tags.checked, true);
  localOnly.reset.click(); localOnly.toggle.click();
  assert.equal(JSON.parse(legacy.get('graph-preferences-v1')).tags, false);
  assert.equal(legacy.get('graph-drawer-open'), '0');
});

test('分区名编码后超过 cookie 容量时仍能保存开关和滑块', async () => {
  const excluded = Array.from({ length: 150 }, (_, i) => '未归档研究资料' + i);
  const local = new Map([['graph-preferences-v1', JSON.stringify({ linkDistance: 113, excluded })]]);
  const cookies = new Map();
  await graphWindow(cookies, local);
  const cookie = cookies.get('graph_prefs');
  assert.ok(Buffer.byteLength(cookie) < 4096);
  const saved = JSON.parse(decodeURIComponent(cookie.split(';')[0].slice('graph_prefs='.length)));
  assert.ok(saved.excluded.length > 0 && saved.excluded.length < excluded.length);
  assert.deepEqual(saved.excluded, excluded.slice(0, saved.excluded.length));
  assert.deepEqual(JSON.parse(local.get('graph-preferences-v1')).excluded, excluded);
  assert.equal((await graphWindow(cookies)).distance.valueAsNumber, 113);
});

test('图谱复用仅限相同索引、卡组、日志和到期集合；事务内和时钟回拨不读过期计数', async t => {
  const { db, add, indexer, config } = await vault(t);
  await add('a.md', '内容');
  await indexer.scan();
  const dir = path.join(config.vaultDir, 'cards');
  await fs.mkdir(dir);
  const file = path.join(dir, 'd.md');
  await fs.writeFile(file, '## A\n[[a]]\n');
  let clock = now();
  const { createReviewService } = require('../src/reviewService');
  const review = createReviewService({ db, vaultDir: config.vaultDir, device: 'pc', now: () => clock });
  const app = createApp(config, { db, review, indexer, now: () => clock });
  const graphRows = t.mock.method(db, 'graphRows');
  async function read() {
    const response = await request(app).get('/api/graph').expect(200)
      .expect('Content-Type', /application\/json; charset=utf-8/).expect('Cache-Control', 'no-store');
    return response.body.nodes.find(node => node.id === 'a.md');
  }
  const first = await read();
  assert.equal(first.activeCardCount, 1);
  assert.deepEqual(await read(), first);
  assert.equal(graphRows.mock.callCount(), 1);
  await review.answer('d/A', 3, 20, 'first');
  assert.equal((await read()).dueCardCount, 0);
  assert.equal(graphRows.mock.callCount(), 2);
  clock = new Date((await review.counts()).nextDue);
  assert.equal((await read()).dueCardCount, 1);
  clock = now();
  assert.equal((await read()).dueCardCount, 0);
  await fs.writeFile(file, '## A\n<!-- workstation:card:v1 {"suspended":true} -->\n[[a]]\n');
  assert.equal((await read()).activeCardCount, 0);
  db.raw.exec('BEGIN');
  try {
    db.raw.prepare('UPDATE notes SET title_raw = ? WHERE path = ?').run('临时标题', 'a.md');
    assert.equal((await read()).title, '临时标题');
  } finally {
    db.raw.exec('ROLLBACK');
  }
  assert.equal((await read()).title, first.title);
});
