const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');
const { openDatabase } = require('../src/db');
const { createIndexer } = require('../src/vault/indexer');
const { createSearch } = require('../src/search');
const { createReviewService } = require('../src/reviewService');
const { previewIntervals } = require('../src/review');
const { writeNote } = require('../src/vault/note');

const FIXED_NOW = new Date(2026, 2, 17, 14, 30);
// 复习页把队列嵌在 data-queue 里；页头不再写「到期 N 张 · 新卡 N 张」，直接数队列。
const queueIn = html => JSON.parse(decodeURIComponent(html.match(/data-queue="([^"]*)"/)[1]));
const freshIn = html => queueIn(html).filter(card => card.state === 0).length;

async function setup({ readOnly = false, cards = {}, now = () => FIXED_NOW } = {}) {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-rev-http-'));
  const notesDir = path.join(vaultDir, 'notes');
  await fs.mkdir(notesDir, { recursive: true });
  await fs.mkdir(path.join(vaultDir, 'cards'), { recursive: true });
  await fs.mkdir(path.join(vaultDir, 'reviews'), { recursive: true });

  for (const [name, content] of Object.entries(cards)) {
    await fs.writeFile(path.join(vaultDir, 'cards', name), content, 'utf8');
  }

  const config = loadConfig({
    vaultDir,
    dbPath: ':memory:',
    readOnly,
    device: readOnly ? 'phone' : 'desktop'
  });

  const db = openDatabase(':memory:');
  const indexer = createIndexer({ db, vaultDir: notesDir });
  const search = createSearch(db);
  const app = createApp(config, { db, indexer, search, now });

  return {
    app, db, indexer, config, vaultDir, notesDir,
    reviewFiles: () => fsSync.readdirSync(path.join(vaultDir, 'reviews')),
    reviewLines: () => fsSync.readdirSync(path.join(vaultDir, 'reviews'))
      .flatMap(f => fsSync.readFileSync(path.join(vaultDir, 'reviews', f), 'utf8')
        .split('\n').filter(Boolean).map(JSON.parse)),
    async cleanup() {
      db.close();
      await fs.rm(vaultDir, { recursive: true, force: true });
    }
  };
}

const ENGLISH_DECK = [
  '---', 'deck: 英语生词', 'type: en-word', '---', '',
  '## heterogeneity', '异质性；个体差异。', '',
  '## endogeneity', '内生性'
].join('\n');

test('卡组页统计到期与新卡数量', async () => {
  const ctx = await setup({ cards: { 'english.md': ENGLISH_DECK } });
  try {
    const response = await request(ctx.app).get('/decks').expect(200);
    assert.match(response.text, /英语生词/);
    assert.match(response.text, /共 2 张/);
    assert.match(response.text, /新卡 2 张/);
  } finally {
    await ctx.cleanup();
  }
});

test('没有卡片时卡组页给出格式说明', async () => {
  const ctx = await setup();
  try {
    const response = await request(ctx.app).get('/decks').expect(200);
    assert.match(response.text, /还没有卡片/);
    assert.match(response.text, /data-card-create=""/);
    assert.match(response.text, /deck: 英语生词/, '应展示卡片文件格式');
  } finally {
    await ctx.cleanup();
  }
});

test('卡组子目录不可读时各页面仍可查看和复习其它卡组', {
  skip: process.platform === 'win32' || process.getuid?.() === 0
}, async () => {
  const ctx = await setup({ cards: { 'inbox.md': '## 可复习的问题\n答案\n' } });
  const archived = path.join(ctx.vaultDir, 'cards', 'archived');
  await fs.mkdir(archived);
  try {
    await request(ctx.app).get('/decks').expect(200);
    await fs.chmod(archived, 0o000);
    await request(ctx.app).get('/').expect(200);
    await request(ctx.app).get('/guide').expect(200);
    assert.match((await request(ctx.app).get('/cards').expect(200)).text, /可复习的问题/);
    const decks = (await request(ctx.app).get('/decks').expect(200)).text;
    assert.match(decks, /部分卡组或目录无法读取/);
    assert.match(decks, /cards\/archived<\/code>：目录无法读取（权限不足）/);
    const review = await request(ctx.app).get('/review').expect(200);
    assert.deepEqual(queueIn(review.text).map(card => card.id), ['inbox/可复习的问题']);
    const choices = await request(ctx.app).get('/api/card-decks').expect(200);
    assert.deepEqual(choices.body, [{ file: 'inbox', deck: 'inbox' }]);
    const health = (await request(ctx.app).get('/health').expect(200)).text;
    assert.match(health, /cards\/archived<\/code><span>目录无法读取，请检查权限/);
    assert.doesNotMatch(health, /查看卡组历史/);
    await fs.chmod(archived, 0o700);
    assert.doesNotMatch((await request(ctx.app).get('/decks').expect(200)).text, /cards\/archived/);
  } finally {
    await fs.chmod(archived, 0o700);
    await ctx.cleanup();
  }
});

test('空卡组按实际文件名建卡，只读页面隐藏新建入口', async t => {
  for (const readOnly of [false, true]) {
    const ctx = await setup({ readOnly, cards: { 'vocabulary.md': '---\ndeck: 英语\n---\n' } });
    t.after(() => ctx.cleanup());
    const decks = await request(ctx.app).get('/api/card-decks').expect(200);
    assert.deepEqual(decks.body, [{ file: 'vocabulary', deck: '英语' }]);
    for (const route of ['/cards', '/review']) {
      const page = await request(ctx.app).get(route).query({ deck: '英语' }).expect(200);
      if (readOnly) assert.doesNotMatch(page.text, /data-card-create=/);
      else assert.match(page.text, /data-card-create="vocabulary"/);
    }
    if (readOnly) assert.doesNotMatch((await request(ctx.app).get('/decks')).text, /data-card-create=/);
  }
});

test('复习页把队列嵌进页面，正反面都渲染成 HTML', async () => {
  const ctx = await setup({ cards: { 'english.md': ENGLISH_DECK } });
  try {
    const response = await request(ctx.app).get('/review').expect(200);
    assert.match(response.text, /data-queue=/);
    assert.match(response.text, /heterogeneity/);
    assert.equal(freshIn(response.text), 2);
    // 页头只有会随答题变化的「剩余」，不再放开场时的到期 / 新卡总数。
    assert.doesNotMatch(response.text, /class="review-totals"/);
  } finally {
    await ctx.cleanup();
  }
});

test('答一次题就往事件日志追加一行', async () => {
  const ctx = await setup({ cards: { 'english.md': ENGLISH_DECK } });
  try {
    await request(ctx.app)
      .post('/review/answer')
      .send({ eventId: 'event-http-1', cardId: 'english/heterogeneity', rating: 3, elapsedMs: 4200 })
      .expect(200);

    const lines = ctx.reviewLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].event_id, 'event-http-1');
    assert.equal(lines[0].card_id, 'english/heterogeneity');
    assert.equal(lines[0].rating, 3);
    assert.equal(lines[0].elapsed_ms, 4200);

    // 文件名按「年月 + 设备」分，不同设备写不同文件才不会 git 冲突。
    assert.deepEqual(ctx.reviewFiles(), ['2026-03-desktop.jsonl']);
  } finally {
    await ctx.cleanup();
  }
});

test('评分响应丢失后，即使卡片已暂停，同 ID 重试仍幂等且冲突载荷返回 409', async () => {
  const ctx = await setup({ cards: { 'english.md': ENGLISH_DECK } });
  const payload = { eventId: 'stable-http-event', cardId: 'english/heterogeneity', rating: 3, elapsedMs: 4200 };
  try {
    const first = await request(ctx.app).post('/review/answer').send(payload).expect(200);
    await request(ctx.app).post('/cards/suspend').send({ id: payload.cardId, suspended: true }).expect(302);
    const retried = await request(ctx.app).post('/review/answer').send(payload).expect(200);
    assert.equal(first.body.duplicate, false);
    assert.equal(retried.body.duplicate, true);
    assert.equal(ctx.reviewLines().length, 1);

    await request(ctx.app).post('/review/answer').send({ ...payload, rating: 4 }).expect(409);
    assert.equal(ctx.reviewLines().length, 1);
  } finally {
    await ctx.cleanup();
  }
});

test('连续两次选「忘了」，评分返回的间隔与恢复同一轮一致', async t => {
  let current = new Date(FIXED_NOW.getTime() - 30 * 86400000);
  const ctx = await setup({ cards: { 'one.md': '## 题目\n答案\n' }, now: () => current });
  t.after(() => ctx.cleanup());
  const cardId = 'one/题目';
  const answer = (eventId, rating) => request(ctx.app).post('/review/answer').send({ eventId, cardId, rating }).expect(200);
  await answer('easy', 4);
  current = FIXED_NOW;
  const [initial] = queueIn((await request(ctx.app).get('/review').expect(200)).text);
  let previous = initial;
  for (const eventId of ['again-1', 'again-2']) {
    const { body } = await answer(eventId, 1);
    assert.deepEqual(body.counts, (await request(ctx.app).get('/api/review-counts').expect(200)).body);
    const restored = await request(ctx.app).post('/api/review-round').send({ ids: [cardId] }).expect(200);
    const [card] = restored.body.cards;
    assert.deepEqual(body.intervals, card.intervals);
    assert.deepEqual(body.relearnIntervals, card.relearnIntervals);
    assert.deepEqual(body.intervals, previous.relearnIntervals);
    previous = body;
  }
  assert.notDeepEqual(previous.intervals, initial.relearnIntervals, '第二次重学的间隔应反映两次「忘了」');
  current = new Date(FIXED_NOW.getTime() + 86400000);
  const retried = await answer('again-2', 1);
  assert.equal(retried.body.duplicate, true);
  assert.deepEqual(retried.body.counts, (await request(ctx.app).get('/api/review-counts').expect(200)).body);
  assert.equal(retried.body.counts.due, 1, '隔天重试取当前角标');
  assert.deepEqual(retried.body.intervals, previous.intervals, '重试沿用落盘时间');
});

test('注入只返回全量卡片的复习服务时，恢复和评分仍按指定 ID 取卡', async t => {
  const ctx = await setup({ cards: { 'demo.md': '## A\n答案 A\n\n## B\n答案 B\n' } });
  t.after(ctx.cleanup);
  const now = () => FIXED_NOW;
  const service = createReviewService({ vaultDir: ctx.vaultDir, device: 'desktop', now });
  const review = { ...service, withStates: () => service.withStates() };
  const app = createApp(ctx.config, { db: ctx.db, indexer: ctx.indexer, now, review });
  const cardId = 'demo/B';
  const { body } = await request(app).post('/review/answer').send({ cardId, rating: 3, eventId: 'score-b' }).expect(200);
  assert.equal(body.counts, undefined);
  const updated = (await review.withStates()).find(card => card.id === cardId);
  const expected = previewIntervals(updated.state, FIXED_NOW);
  assert.deepEqual(body.intervals, expected.intervals);
  assert.deepEqual(body.relearnIntervals, expected.relearnIntervals);
  for (const ids of [[], [cardId]]) {
    for (const preview of [true, false]) {
      const restored = await request(app).post('/api/review-round').send({ ids, preview }).expect(200);
      assert.deepEqual(restored.body.cards.map(card => card.id), ids);
    }
  }
});

test('评分写入后兼容部分复习快照和异步计数，角标读取失败不影响保存确认', async t => {
  const ctx = await setup({ cards: { 'demo.md': '## A\n答案 A\n\n## B\n答案 B\n' } });
  t.after(ctx.cleanup);
  const now = () => FIXED_NOW;
  const service = createReviewService({ vaultDir: ctx.vaultDir, device: 'desktop', now });
  const cardId = 'demo/B';
  const cases = [
    ['no-counts', snap => ({ withStates: snap.withStates })],
    ['async-counts', snap => ({ ...snap, counts: async () => snap.counts() })],
    ['unavailable-counts', snap => ({ ...snap, counts: () => { throw new Error('角标不可用'); } })],
    ['no-states', snap => ({ counts: snap.counts })],
    ['unavailable-snapshot', () => { throw new Error('快照不可用'); }]
  ];
  for (const [eventId, makeSnapshot] of cases) {
    const review = { ...service, readSnapshot: async () => makeSnapshot(await service.readSnapshot()) };
    const app = createApp(ctx.config, { db: ctx.db, indexer: ctx.indexer, now, review });
    const response = await request(app).post('/review/answer').send({ cardId, rating: 3, eventId });
    assert.equal(ctx.reviewLines().filter(line => line.event_id === eventId).length, 1, eventId);
    assert.equal(response.status, 200, eventId);
    assert.equal(response.body.ok, true, eventId);
    const card = (await service.withStates()).find(item => item.id === cardId);
    assert.deepEqual(response.body.intervals, previewIntervals(card.state, FIXED_NOW).intervals, eventId);
    if (eventId === 'async-counts') {
      assert.deepEqual(response.body.counts, (await request(app).get('/api/review-counts').expect(200)).body);
    } else {
      assert.equal(response.body.counts, undefined, eventId);
    }
  }
});

test('不存在的卡片不能写入复习日志', async () => {
  const ctx = await setup({ cards: { 'english.md': ENGLISH_DECK } });
  try {
    await request(ctx.app).post('/review/answer').send({
      eventId: 'missing-card-event', cardId: 'english/deleted', rating: 3
    }).expect(404);
    assert.equal(ctx.reviewFiles().length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('旧复习页提交已暂停卡片的评分返回 409，日志和复习次数不变', async t => {
  const ctx = await setup({ cards: { 'inbox.md': '## 问题\n答案\n' } });
  t.after(() => ctx.cleanup());
  const queue = async () => queueIn((await request(ctx.app).get('/review').expect(200)).text);
  const [card] = await queue();
  const suspend = suspended => request(ctx.app).post('/cards/suspend').send({ id: card.id, suspended }).expect(302);
  await suspend(true);
  const response = await request(ctx.app).post('/review/answer')
    .send({ cardId: card.id, eventId: 'stale', rating: 3 }).expect(409);
  assert.match(response.text, /这张卡片已暂停复习，请刷新队列。/);
  assert.deepEqual(ctx.reviewLines(), []);
  await suspend(false);
  assert.equal((await queue())[0].reviewCount, 0);
});

test('答过的卡不再出现在当天队列里', async () => {
  const ctx = await setup({ cards: { 'english.md': ENGLISH_DECK } });
  try {
    const before = await request(ctx.app).get('/review').expect(200);
    assert.equal(freshIn(before.text), 2);

    await request(ctx.app).post('/review/answer')
      .send({ eventId: 'event-http-basic', cardId: 'english/heterogeneity', rating: 3 }).expect(200);

    const after = await request(ctx.app).get('/review').expect(200);
    assert.equal(freshIn(after.text), 1, '答过的那张应离开新卡队列');
  } finally {
    await ctx.cleanup();
  }
});

test('非法评分被拒绝，日志里不留脏数据', async () => {
  const ctx = await setup({ cards: { 'english.md': ENGLISH_DECK } });
  try {
    await request(ctx.app).post('/review/answer')
      .send({ cardId: 'english/heterogeneity', rating: 99 }).expect(400);
    await request(ctx.app).post('/review/answer')
      .send({ cardId: 'english/heterogeneity', rating: 0 }).expect(400);
    await request(ctx.app).post('/review/answer').send({ rating: 3 }).expect(400);

    assert.equal(ctx.reviewFiles().length, 0);
  } finally {
    await ctx.cleanup();
  }
});

// 只读模式只阻止 Markdown 改动，复习事件仍需落盘。
test('只读模式不能改 Markdown，但可以复习', async () => {
  const ctx = await setup({ readOnly: true, cards: { 'english.md': ENGLISH_DECK } });
  try {
    // 读与复习：全部放行
    await request(ctx.app).get('/decks').expect(200);
    await request(ctx.app).get('/review').expect(200);
    await request(ctx.app).post('/review/answer')
      .send({ eventId: 'event-http-basic', cardId: 'english/heterogeneity', rating: 3 }).expect(200);

    const lines = ctx.reviewLines();
    assert.equal(lines.length, 1, '复习记录必须真的写下来');
    assert.deepEqual(ctx.reviewFiles(), ['2026-03-phone.jsonl'], '每台设备写自己的事件文件');

    // 改 Markdown：一律拒绝
    await request(ctx.app).post('/save').type('form').send({ path: 'a.md', body: 'x' }).expect(403);
    await request(ctx.app).post('/cards/add').send({ front: '新卡' }).expect(403);
    await request(ctx.app).post('/diary/today').type('form').send({ date: '2026-03-17' }).expect(404);

    // 卡片文件确实没被动过
    const cardFile = await fs.readFile(path.join(ctx.vaultDir, 'cards', 'english.md'), 'utf8');
    assert.equal(cardFile, ENGLISH_DECK);
  } finally {
    await ctx.cleanup();
  }
});

test('只读实例使用专用 API 同步复习记录', async () => {
  const ctx = await setup({ readOnly: true, cards: { 'english.md': ENGLISH_DECK } });
  try {
    const calls = [];
    const app = createApp(ctx.config, {
      db: ctx.db,
      indexer: ctx.indexer,
      search: createSearch(ctx.db),
      sync: { syncReviewLogs: async (...args) => {
        calls.push(args);
        return { ok: true, committed: true, pushed: false, changed: false };
      } },
      now: () => FIXED_NOW
    });
    const response = await request(app).post('/review/sync').expect(200);
    assert.equal(response.body.committed, true);
    assert.equal(response.body.disabled, undefined);
    assert.equal(calls[0][0], 'phone');

    // 自己关掉同步时带上标记，复习结束页据此不再提同步。
    const off = createApp({ ...ctx.config, syncEnabled: false }, {
      db: ctx.db, indexer: ctx.indexer, search: createSearch(ctx.db), now: () => FIXED_NOW
    });
    assert.deepEqual((await request(off).post('/review/sync').expect(200)).body,
      { ok: true, skipped: '同步未启用', disabled: true });
  } finally {
    await ctx.cleanup();
  }
});

test('划词建卡把卡片追加到文件末尾，并反链回原笔记', async () => {
  const ctx = await setup();
  try {
    await writeNote(ctx.notesDir, 'reading/econ/ch03.md', { body: '工具变量' });
    await ctx.indexer.scan();

    await request(ctx.app).post('/cards/add').send({
      front: 'heterogeneity',
      back: '异质性',
      deckFile: 'english',
      source: 'reading/econ/ch03.md'
    }).expect(200);

    const content = await fs.readFile(path.join(ctx.vaultDir, 'cards', 'english.md'), 'utf8');
    assert.match(content, /## heterogeneity/);
    assert.match(content, /异质性/);
    assert.match(content, /\[\[reading\/econ\/ch03\]\]/, '应反链回原笔记');

    // 再建一张，不能覆盖前一张
    await request(ctx.app).post('/cards/add')
      .send({ front: 'endogeneity', back: '内生性', deckFile: 'english' }).expect(200);

    const updated = await fs.readFile(path.join(ctx.vaultDir, 'cards', 'english.md'), 'utf8');
    assert.match(updated, /heterogeneity/, '原有卡片必须还在');
    assert.match(updated, /endogeneity/);
  } finally {
    await ctx.cleanup();
  }
});

test('并发建卡不会丢失任何一张', async () => {
  const ctx = await setup();
  try {
    const fronts = Array.from({ length: 20 }, (_, index) => `并发卡片 ${index}`);
    const responses = await Promise.all(fronts.map(front => (
      request(ctx.app).post('/cards/add').send({ front, back: `${front} 的答案`, deckFile: 'parallel' })
    )));
    assert.ok(
      responses.every(response => response.status === 200),
      responses.map(response => `${response.status}: ${response.text}`).join('\n')
    );

    const content = await fs.readFile(path.join(ctx.vaultDir, 'cards', 'parallel.md'), 'utf8');
    for (const front of fronts) {
      assert.equal(content.split(`## ${front}\n`).length - 1, 1, `${front} 应且只应出现一次`);
    }
    assert.equal(content.split('---').length - 1, 2, 'frontmatter 只能有一份');
  } finally {
    await ctx.cleanup();
  }
});

test('建卡拒绝空正面和越界的文件名', async () => {
  const ctx = await setup();
  try {
    await request(ctx.app).post('/cards/add').send({ front: '   ' }).expect(400);
    await request(ctx.app).post('/cards/add')
      .send({ front: 'x', deckFile: '../../escape' }).expect(400);

    assert.equal(fsSync.existsSync(path.join(ctx.vaultDir, 'cards', '..', '..', 'escape.md')), false);
  } finally {
    await ctx.cleanup();
  }
});

test('挖空卡的题面不会把答案泄露到页面上', async () => {
  const ctx = await setup({
    cards: {
      'econ.md': '---\ndeck: 计量\n---\n\n## 工具变量的两个条件\n需要满足 {{相关性}} 和 {{外生性}}。'
    }
  });
  try {
    const response = await request(ctx.app).get('/review').expect(200);
    const queue = JSON.parse(decodeURIComponent(response.text.match(/data-queue="([^"]*)"/)[1]));

    assert.equal(queue.length, 1);
    assert.equal(queue[0].type, 'cloze');
    assert.match(queue[0].question, /＿＿＿＿/);
    assert.ok(!queue[0].question.includes('相关性'), '题面里不能出现答案');
    assert.match(queue[0].back, /相关性/, '答案面才有答案');
  } finally {
    await ctx.cleanup();
  }
});

// 实机渲染时发现的问题：hidden 属性被样式盖掉，四个评分按钮在揭示答案之前
// 就露出来了，人可以不经回忆直接打分 —— 主动回忆这件事就废了。
// 浏览器默认的 [hidden] { display: none } 优先级极低，任何带 display 的类都能盖掉。
test('样式表必须强制 [hidden] 生效，否则复习会提前露出评分按钮', async () => {
  const css = await fs.readFile(path.join(__dirname, '..', 'src', 'public', 'styles.css'), 'utf8');
  assert.match(
    css,
    /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/,
    '缺了这条规则，.rating-row 的 display:flex 会盖掉 hidden 属性'
  );
});

test('复习页在揭示答案前不把答案写进可见区域', async () => {
  const ctx = await setup({ cards: { 'english.md': ENGLISH_DECK } });
  try {
    const response = await request(ctx.app).get('/review').expect(200);
    // 答案确实在页面里（队列是一次性嵌入的），但必须待在 hidden 容器内。
    assert.match(response.text, /id="review-back" hidden/);
    assert.match(response.text, /id="review-ratings" hidden/);
  } finally {
    await ctx.cleanup();
  }
});

test('按卡组筛选复习', async () => {
  const ctx = await setup({
    cards: {
      'english.md': ENGLISH_DECK,
      'econ.md': '---\ndeck: 计量\n---\n\n## 工具变量\n满足相关性与外生性。'
    }
  });
  try {
    const all = await request(ctx.app).get('/review').expect(200);
    assert.equal(freshIn(all.text), 3);

    const scoped = await request(ctx.app)
      .get('/review?deck=' + encodeURIComponent('计量')).expect(200);
    assert.equal(freshIn(scoped.text), 1);
    assert.ok(!scoped.text.includes('heterogeneity'), '别的卡组不该混进来');
  } finally {
    await ctx.cleanup();
  }
});

test('本篇复习在只读模式跨组收集关联卡，空队列可提前复习、评分和撤销', async t => {
  const ctx = await setup({ readOnly: true, cards: {
    'a.md': '## 题目 A\n来自 [[reading/source|来源]]\n\n## 另一篇\n来自 [[elsewhere]]\n',
    'b.md': '## [[source]] 的条件\n答案\n\n## 暂停\n<!-- workstation:card:v1 {"suspended":true} -->\n[[source]]\n'
  } });
  t.after(() => ctx.cleanup());
  const note = 'reading/source.md';
  await writeNote(ctx.notesDir, note, { body: '# 来源 & 方法' });
  await writeNote(ctx.notesDir, 'elsewhere.md', { body: '# 另一篇' });
  await ctx.indexer.scan();
  const page = async mode => (await request(ctx.app).get('/review').query({ note, ...(mode && { mode }) }).expect(200)).text;
  const first = await page();
  const ids = queueIn(first).map(card => card.id);
  assert.equal(ids.length, 2);
  assert.match(first, /本篇复习 · 来源 &amp; 方法/);
  assert.doesNotMatch(first, /id="review-edit"|data-card-create=/);
  for (const [index, id] of ids.entries()) {
    await request(ctx.app).post('/review/answer').send({ eventId: `learn-${index}`, cardId: id, rating: 4 }).expect(200);
  }
  const empty = await page();
  assert.deepEqual(queueIn(empty), []);
  assert.match(empty, /href="\/review\?note=reading%2Fsource.md&amp;mode=all">提前巩固全部 2 张关联卡片/);
  assert.match(empty, /href="\/note\/reading\/source.md">返回笔记/);
  const early = await page('all');
  assert.deepEqual(new Set(queueIn(early).map(card => card.id)), new Set(ids));
  await request(ctx.app).post('/review/answer').send({ eventId: 'early', cardId: ids[0], rating: 3 }).expect(200);
  const restore = async preview => (await request(ctx.app).post('/api/review-round').send({
    note, mode: 'all', ids: [...ids, 'a/另一篇', 'b/暂停'], preview
  }).expect(200)).body;
  assert.equal((await restore(false)).undoId, 'early');
  assert.deepEqual(new Set((await restore(true)).cards.map(card => card.id)), new Set(ids));
  // 编辑卡片后移除了来源双链，即使 ID 和复习次数没变也不能在原笔记的轮次里恢复。
  await fs.writeFile(path.join(ctx.vaultDir, 'cards', 'a.md'), '## 题目 A\n来自 [[elsewhere]]\n');
  assert.equal((await restore(false)).cards.length, 1);
  await request(ctx.app).post('/review/undo').send({ eventId: 'early' }).expect(200);
  assert.deepEqual(ctx.reviewLines().map(line => line.undo_event_id || line.event_id), ['learn-0', 'learn-1', 'early', 'early']);
});

test('定向复习参数不回退到全库，编辑返回地址只接受规范的站内页面', async t => {
  const ctx = await setup({ cards: { 'ml.md': '## 题目\n答案' } });
  t.after(() => ctx.cleanup());
  for (const query of ['note=', 'note=..%2Fbad.md', 'note=a.md&note=b.md', 'mode=all',
    'note=a.md&deck=ml', 'note=a.md&mode=ALL', 'note=a.md&mode=all&mode=all']) {
    await request(ctx.app).get('/review?' + query).expect(400);
  }
  await request(ctx.app).post('/api/review-round').send({ ids: [], note: ['ok.md'] }).expect(400);
  await request(ctx.app).post('/api/review-round').send({ ids: [], note: 'ok.md', mode: 'other' }).expect(400);
  await request(ctx.app).get('/review?note=missing.md').expect(404);
  const edit = async returnTo => (await request(ctx.app).get('/cards/edit').query({ id: 'ml/题目', returnTo }).expect(200)).text;
  for (const value of ['/note/research/a.md', '/review?note=research%2Fa.md&mode=all&round=xyz-123']) {
    assert.ok((await edit(value)).includes('name="returnTo" value="' + value.replaceAll('&', '&amp;') + '"'));
  }
  for (const value of ['//example.invalid', '/note/../ok.md', '/note/%2e%2e/invalid.md', '/cards/../other',
    '/review?note=bad', '/review?mode=all', '/review?note=a.md&note=b.md', '/review?unknown=ok']) {
    assert.match(await edit(value), /name="returnTo" value="\/cards\?deck=ml"/);
  }
});

test('开始复习计数应用全局新卡上限，并保留全部到期卡', async () => {
  const cardBody = (deck, count) => ['---', 'deck: ' + deck, '---', '',
    ...Array.from({ length: count }, (_, index) => '## Question ' + index + '\n\nAnswer\n')].join('\n');
  const ctx = await setup({ cards: {
    'first.md': cardBody('第一组', 15),
    'second.md': cardBody('第二组', 10)
  } });
  try {
    const initial = await request(ctx.app).get('/review').expect(200);
    const queueOf = html => JSON.parse(decodeURIComponent(html.match(/data-queue="([^"]*)"/)[1]));
    const firstCard = queueOf(initial.text)[0];
    await request(ctx.app).post('/review/answer').send({
      cardId: firstCard.id, rating: 1, eventId: 'forgotten-card'
    }).expect(200);

    const logPath = path.join(ctx.vaultDir, 'reviews', ctx.reviewFiles()[0]);
    const event = ctx.reviewLines()[0];
    event.ts = new Date(FIXED_NOW.getTime() - 86400000).toISOString();
    await fs.writeFile(logPath, JSON.stringify(event) + '\n');

    const decks = await request(ctx.app).get('/decks').expect(200);
    const session = await request(ctx.app).get('/review').expect(200);
    const actualQueue = queueOf(session.text);
    const buttonCount = Number(decks.text.match(/>开始复习 (\d+)<\/a>/)[1]);
    assert.equal(buttonCount, 21, '1 张到期卡 + 本轮最多 20 张新卡');
    assert.equal(buttonCount, actualQueue.length);
    assert.match(decks.text, /新卡 24 张/, '全量新卡统计不能被本轮上限截断');
    assert.match(decks.text, /<th scope="col">已学<\/th>/);
    assert.doesNotMatch(decks.text, /已掌握/);
    assert.match(decks.text, /class="deck-progress-label">1 \/ 15/,
      '评分为“忘了”的卡片只计入已学，不应宣称已掌握');

    const home = await request(ctx.app).get('/').expect(200);
    // 今日页「今天需要处理」的第一行就是这一轮要复习的张数。
    assert.match(home.text, /复习 <strong>21<\/strong> 张卡片/);
    const scoped = await request(ctx.app).get('/review?deck=' + encodeURIComponent('第二组')).expect(200);
    assert.equal(queueOf(scoped.text).length, 10, '卡组内不足 20 张时全部载入');
  } finally {
    await ctx.cleanup();
  }
});

test('跨卡组并发保存完全相同的卡片先提示，明确确认或使用不同题面都可以保存', async t => {
  const ctx = await setup();
  t.after(() => ctx.cleanup());
  const draft = { front: '具体问题', back: '同一段正文', source: 'reading/example.md' };
  const add = (deckFile, extra = {}) => request(ctx.app).post('/cards/add').send({ ...draft, deckFile, ...extra });
  const results = await Promise.all([add('a'), add('b')]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const saved = results.find(r => r.status === 200);
  const deck = path.basename(saved.body.path, '.md');
  assert.equal(results.find(r => r.status === 409).body.duplicate, true);
  await add(deck).expect(409);
  await add(deck, { allowDuplicate: true }).expect(200);
  await add(deck, { front: '另一个问题' }).expect(200);
  await add(deck, { source: 'reading/other.md' }).expect(200);
  await add(deck, { back: '不同答案' }).expect(200);
  const queue = queueIn((await request(ctx.app).get('/review')).text);
  assert.equal(new Set(queue.map(card => card.id)).size, 5);
});

test('本轮重学可读到暂未到期的卡，恢复时排除已暂停、跨组移动和删除的卡', async t => {
  const ctx = await setup({ cards: { 'one.md': '## 题目\n答案\n' } });
  t.after(() => ctx.cleanup());
  const [card] = queueIn((await request(ctx.app).get('/review')).text);
  const restore = () => request(ctx.app).post('/api/review-round').send({ ids: [card.id], deck: 'one' });
  await request(ctx.app).post('/review/answer').send({ eventId: 'first', cardId: card.id, rating: 1 }).expect(200);
  const { body } = await restore().expect(200);
  assert.equal(body.cards[0].reviewCount, 1);
  assert.equal(body.undoId, 'first');
  const counts = await request(ctx.app).get('/api/review-counts').expect(200);
  assert.equal(counts.body.due + counts.body.fresh, 0);
  assert.ok(counts.body.nextDue > FIXED_NOW.toISOString());
  const list = await request(ctx.app).get('/cards?deck=one').expect(200);
  assert.doesNotMatch(list.text, /class="button primary" href="\/review/);
  await request(ctx.app).post('/cards/suspend').send({ id: card.id, suspended: true }).expect(302);
  assert.equal((await restore()).body.cards.length, 0);
  await fs.rename(path.join(ctx.vaultDir, 'cards', 'one.md'), path.join(ctx.vaultDir, 'cards', 'two.md'));
  await fs.writeFile(path.join(ctx.vaultDir, 'cards', 'two.md'), `## 题目\n<!-- workstation:card:v1 {"id":${JSON.stringify(card.id)}} -->\n答案\n`);
  assert.equal((await restore()).body.cards.length, 0);
  const global = () => request(ctx.app).post('/api/review-round').send({ ids: [card.id] });
  assert.equal((await global()).body.cards[0].deck, 'two');
  await fs.rm(path.join(ctx.vaultDir, 'cards', 'two.md'));
  assert.equal((await global()).body.cards.length, 0);

  const manual = { front: '手写问题', back: '手写答案', deckFile: 'manual' };
  await request(ctx.app).post('/cards/add').send(manual).expect(200);
  const manualDup = await request(ctx.app).post('/cards/add').send(manual).expect(409);
  assert.equal(manualDup.body.message, '「manual」已经有一张正面和背面相同的卡片。');
  const sourced = { front: '摘录问题', back: '摘录答案', source: 'reading/a.md', deckFile: 'manual' };
  await request(ctx.app).post('/cards/add').send(sourced).expect(200);
  const sourcedDup = await request(ctx.app).post('/cards/add').send(sourced).expect(409);
  assert.equal(sourcedDup.body.message, '「manual」已经有一张正面、背面和来源相同的卡片。');
  const allCardsPage = await request(ctx.app).get('/cards').expect(200);
  assert.match(allCardsPage.text, /data-resume-any hidden/);
  const deckCardsPage = await request(ctx.app).get('/cards?deck=manual').expect(200);
  assert.match(deckCardsPage.text, /data-resume-deck="manual" hidden/);
});

test('卡片列表下次复习日跨年时显示完整年份', async t => {
  const ctx = await setup({
    now: () => new Date(2026, 11, 31, 12), cards: { 'demo.md': '## A\n答案\n' }
  });
  t.after(ctx.cleanup);
  await request(ctx.app).post('/review/answer').send({ cardId: 'demo/A', rating: 4, eventId: 'year-end' }).expect(200);
  const { text } = await request(ctx.app).get('/cards').expect(200);
  assert.match(text, /下次 2027\/1\/\d+/);
});
