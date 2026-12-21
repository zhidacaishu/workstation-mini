const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const { extractBacklinkContexts, linkedCardsForNote, cardNotePaths } = require('../src/noteContext');
const { backlinkExcerptHtml } = require('../src/viewHelpers');
const { buildResolver } = require('../src/vault/wikilink');
const { renderMarkdown } = require('../src/markdown');
const { State } = require('../src/review');
const { createReviewService } = require('../src/reviewService');
const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');
const { openDatabase } = require('../src/db');
const { createIndexer } = require('../src/vault/indexer');
const { writeNote } = require('../src/vault/note');

const target = 'research/target.md';
const resolve = buildResolver([target, 'reading/other.md', 'inbox/other.md'], new Map([[target, '目标标题']]));

test('摘录逐源码行去重，跳转与正文共用紧凑列表、引用、表格和多行段落的唯一 DOM 锚', () => {
  const rows = ['# 源文', '<!-- workstation:legacy:v1 [[target]] -->', '## **方法**', '', '引入段落',
    '参见 [[target#结果]]，另见 [[research/target|另一处]]。', '', '- 列表', '  下行 [[target]]', '',
    '> 引用段', '> 含 [[target]]', '', '| 说明 | 来源 |', '| --- | --- |', '| 单元格 | [[target#结果\\|表内别名]] |', '',
    '~~~js', '[[target]]', '~~~', '', '$$', '[[target]]', '$$', '', '`[[target]]` 与 $a + [[target]]$。', '',
    '    [[target]]', '', '[[other]] 和 ![[target.png]]'];
  for (const sep of ['\n', '\r\n', '\r']) {
    const body = rows.join(sep);
    const contexts = extractBacklinkContexts(body, target, resolve, { title: '源文' });
    const rendered = renderMarkdown(body, resolve, { title: '源文' });
    assert.deepEqual(contexts.map(c => [c.line, c.blockLine]), [[6, 5], [9, 8], [12, 11], [16, 14]]);
    for (const ctx of contexts) {
      assert.equal(ctx.heading, '方法');
      assert.equal(rendered.split(`id="L${ctx.blockLine}"`).length, 2);
    }
    const html = contexts.map(c => backlinkExcerptHtml(c.snippet, c.hitTargets));
    assert.match(html[0], /引入段落 参见 <mark class="backlink-hit">目标标题 › 结果<\/mark>，另见 <mark class="backlink-hit">另一处<\/mark>/);
    assert.match(html[3], /<mark class="backlink-hit">表内别名<\/mark>/);
    assert.equal(extractBacklinkContexts(body, target, resolve, { maxOccurrences: 1 }).length, 1);
  }
  assert.equal(extractBacklinkContexts(Array(14).fill('[[target]]').join('\n\n'), target, resolve).length, 12);
});

test('摘录在公式外取窗口、保留 KaTeX、只标记真实双链并转义不可信文本', () => {
  const longMath = '$' + 'x+'.repeat(150) + 'z$';
  const body = `前文 ${longMath} 前有 $\\sqrt{x}$ 与 \`[[target]]\`，同名纯文字 x 。见 [[target|<x> & "]]。 $y$ ${longMath} 后文`;
  const [c] = extractBacklinkContexts(body, target, resolve);
  assert.ok(c.snippet.length <= 180);
  const html = backlinkExcerptHtml(c.snippet, c.hitTargets);
  assert.match(html, /^…/);
  assert.match(html, /…$/);
  assert.match(html, /<mark class="backlink-hit">&lt;x&gt; &amp; &quot;<\/mark>/);
  assert.equal(html.split('<mark').length - 1, 1);
  assert.equal(html.split('class="katex"').length - 1, 2);
  assert.doesNotMatch(html, /\$|x\+x|<x>|\u0000/);
  const blocks = backlinkExcerptHtml('$$\nprivate formula\n$$\n[[target]] <em>\u0000', ['target']);
  assert.match(blocks, /….*<mark class="backlink-hit">target<\/mark> &lt;em&gt;/);
  assert.doesNotMatch(blocks, /private formula|class="katex"|\u0000/);
  const clipped = backlinkExcerptHtml('…tail$ · $$display$$ · $x$ · [[target]] · $head…', ['target']);
  assert.match(clipped, /class="katex"/);
  assert.doesNotMatch(clipped, /tail|head|display|\$/);
});

test('相关卡片按实际解析的正反面双链归属，统计、易忘优先、暂停和本地日期一致', () => {
  const nowIso = new Date(2026, 10, 3, 12).toISOString();
  const later = new Date(2026, 10, 4, 12).toISOString();
  const card = (id, front, back, state, due = nowIso, lapses = 0, suspended = false) => ({ id, front, back, state: { state, lapses, due }, suspended });
  const cards = [card('p', '[[target]]', '来自 [[research/target]]', State.Review, nowIso, 9, true),
    card('fresh', '题目', '来自 [[research/target#结论|源]]', State.New),
    card('due', '见 [[target]]', '', State.Review), card('fragile', '[[target]]', '', State.Review, nowIso, 2),
    card('learned', '', '[[target]]', State.Review, later, 3),
    card('unrelated', '`[[target]]`', '$$\n[[target]]\n$$\n[[other]]', State.New)];
  assert.deepEqual([...cardNotePaths(cards[0], resolve)], [target]);
  const { cards: linked, ...stats } = linkedCardsForNote(cards, target, resolve, { nowIso, today: '2026-11-03' });
  assert.deepEqual(stats, { total: 5, dueCount: 2, freshCount: 1, activeCount: 4, fragileCount: 2 });
  assert.deepEqual(linked.map(c => [c.id, c.status, c.fragile]), [['fragile', 'due', true], ['due', 'due', false], ['fresh', 'new', false], ['learned', 'learned', true], ['p', 'suspended', false]]);
  assert.equal(linked[3].statusLabel, '下次 11/4');
});

test('含井号的来源路径在关联卡片与反链摘录中一致，并兼容旧来源行', () => {
  const note = 'inbox/C# 基础.md';
  const resolve = buildResolver([note]);
  const body = '参考 [[inbox/C\\# 基础#小节]]\n\n来自 [[inbox/C# 基础]]';
  const contexts = extractBacklinkContexts(body, note, resolve);
  assert.deepEqual(contexts.map(c => backlinkExcerptHtml(c.snippet, c.hitTargets)), [
    '参考 <mark class="backlink-hit">C# 基础 › 小节</mark>', '来自 <mark class="backlink-hit">C# 基础</mark>'
  ]);
  const card = (id, back) => ({ id, back, state: { state: State.New } });
  const cards = [card('new', '来自 [[inbox/C\\# 基础]]'), card('legacy', '来自 [[inbox/C# 基础]]')];
  assert.equal(linkedCardsForNote(cards, note, resolve).freshCount, 2);

  // 两篇都存在时，未转义的 # 仍表示小节。
  const both = buildResolver([note, 'inbox/C.md']);
  assert.deepEqual([...cardNotePaths(cards[0], both)], [note]);
  assert.deepEqual([...cardNotePaths(cards[1], both)], ['inbox/C.md']);
});

test('阅读页按来源分组、折叠多余摘录，编辑入口守只读规则但定向复习与局部图谱一直可用', async t => {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-note-context-'));
  const notesDir = path.join(vaultDir, 'notes');
  const db = openDatabase(':memory:');
  t.after(async () => { db.close(); await fs.rm(vaultDir, { force: true, recursive: true }); });
  await fs.mkdir(notesDir);
  await writeNote(notesDir, target, { body: '# 目标\n\n[[target]]' });
  await writeNote(notesDir, 'reading/source.md', { body: '# 来源\n\n## <unsafe>\n\n' + ['一', '二', '三', '四'].map(x => `${x} $x$ [[target|<ref>]]`).join('\n\n') });
  await writeNote(notesDir, 'only-card.md', { body: '正文' });
  const indexer = createIndexer({ db, vaultDir: notesDir });
  await indexer.scan();
  assert.deepEqual(db.backlinks(target), [{ path: 'reading/source.md', title: '来源', section: 'reading' }]);
  assert.equal(db.backlinksWithBody(target).length, 1);
  assert.match(db.backlinksWithBody(target)[0].body, /## <unsafe>/);
  await fs.mkdir(path.join(vaultDir, 'cards'));
  await fs.writeFile(path.join(vaultDir, 'cards', 'questions.md'), '---\ndeck: 研究题\n---\n\n## 计算 $z$ <front>\n\n来自 [[target]] 和 [[only-card]]\n');
  for (const readOnly of [true, false]) {
    const app = createApp(loadConfig({ vaultDir, readOnly }), { indexer, db });
    const page = (await request(app).get('/note/' + target).expect(200)).text;
    assert.match(page, /class="backlink-source-title" href="\/note\/reading\/source.md">来源<\/a>/);
    assert.match(page, /<span class="backlink-heading">&lt;unsafe&gt;<\/span>/);
    assert.match(page, /<mark class="backlink-hit">&lt;ref&gt;<\/mark>/);
    assert.match(page, /aria-expanded="false" aria-controls="backlink-more-0"[^>]*>展开其余 1 处/);
    assert.match(page, /id="backlink-more-0" hidden/);
    assert.match(page, /href="\/note\/reading\/source.md#L11"/);
    assert.match(page, /href="\/graph\?focus=research%2Ftarget.md&amp;depth=1"/);
    assert.match(page, /href="\/review\?note=research%2Ftarget.md">复习本篇 \(1\)/);
    assert.match(page, /class="linked-card-preview">计算 <span class="katex"/);
    assert.doesNotMatch(page, /<front>|<unsafe>|<ref>/);
    assert.equal(page.includes('class="linked-card-edit"'), !readOnly);
    const only = await request(app).get('/note/only-card.md').expect(200);
    assert.match(only.text, /data-note-tab="backlinks"[^>]*aria-selected="true"/);
    assert.doesNotMatch(only.text, /note-layout is-single/);
  }
  const current = new Date('2026-11-03T12:00:00Z');
  const card = { id: 'deck/learned', front: '已学题目', back: '[[target]]', deck: '题目', state: { state: State.Review, lapses: 2, due: '2026-11-08T12:00:00Z' } };
  const review = { withStates: async () => [card], queue: async () => ({ due: [] }) };
  const scoped = createApp(loadConfig({ vaultDir, readOnly: true }), { indexer, db, review, now: () => current });
  const learned = (await request(scoped).get('/note/' + target).expect(200)).text;
  assert.match(learned, /href="\/review\?note=research%2Ftarget.md&amp;mode=all">提前巩固 \(1\)/);
  assert.match(learned, /易忘 2 次/);
  card.suspended = true;
  const paused = (await request(scoped).get('/note/' + target).expect(200)).text;
  assert.match(paused, /class="linked-card is-suspended"/);
  assert.doesNotMatch(paused, /class="relation-review"|易忘 2 次/);
});

test('渲染期间跨过到期时刻，笔记中的唯一关联卡与侧栏到期角标一致', async t => {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-note-due-'));
  const config = loadConfig({ vaultDir, syncEnabled: false });
  const db = openDatabase(':memory:');
  t.after(async () => { db.close(); await fs.rm(vaultDir, { recursive: true, force: true }); });
  await fs.mkdir(path.join(vaultDir, 'cards'));
  await fs.writeFile(path.join(vaultDir, 'cards/demo.md'), '## Q\n[[target]]\n');
  await fs.mkdir(config.notesDir);
  await writeNote(config.notesDir, target, { body: '正文' });
  const indexer = createIndexer({ db, vaultDir: config.notesDir });
  await indexer.scan();
  let clock = Date.parse('2026-04-18T12:00:00Z');
  const now = () => new Date(clock++);
  const review = createReviewService({ vaultDir, db, device: 'pc', now });
  await review.answer('demo/Q', 3, 100, 'q1');
  const due = Date.parse((await review.counts()).nextDue);
  const app = createApp(config, { db, indexer, review, now });
  const states = [];
  for (let offset = -5; offset <= 0; offset++) {
    clock = due + offset;
    const page = (await request(app).get('/note/' + target).expect(200)).text;
    const linkedDue = page.includes('class="linked-card is-due"');
    assert.equal(page.includes('title="1 张到期"'), linkedDue, '到期偏移毫秒 ' + offset);
    states.push(linkedDue);
  }
  assert.equal(states[0], false);
  assert.equal(states.at(-1), true);
});

test('连续阅读时关联卡片跟随重名消歧、卡组改写和评分刷新', async t => {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-card-links-'));
  const config = loadConfig({ vaultDir, syncEnabled: false });
  const db = openDatabase(':memory:');
  t.after(async () => { db.close(); await fs.rm(vaultDir, { recursive: true, force: true }); });
  await fs.mkdir(path.join(vaultDir, 'cards'));
  await fs.mkdir(config.notesDir);
  const indexer = createIndexer({ db, vaultDir: config.notesDir });
  const app = createApp(config, { db, indexer });
  const deck = path.join(vaultDir, 'cards/demo.md');
  await fs.writeFile(deck, '## 关联问题\n\n[[target]]\n');
  await writeNote(config.notesDir, target, { body: '# 原笔记' });
  await indexer.scan();
  const page = async () => (await request(app).get('/note/' + target).expect(200)).text;
  assert.match(await page(), /关联问题/);
  assert.match(await page(), /复习本篇 \(1\)/);
  await request(app).post('/review/answer').send({ cardId: 'demo/关联问题', rating: 3, eventId: 'q1' }).expect(200);
  assert.match(await page(), /提前巩固 \(1\)/);
  await writeNote(config.notesDir, 'other/target.md', { body: '# 同名' });
  await indexer.scan();
  assert.doesNotMatch(await page(), /关联问题/);
  await fs.writeFile(deck, '## 新问题\n\n[[research/target]]\n');
  assert.match(await page(), /新问题/);
});

test('超过两万条笔记关联后重复阅读仍能找到卡组末尾的卡片', async t => {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-many-links-'));
  t.after(() => fs.rm(vaultDir, { recursive: true, force: true }));
  await fs.mkdir(path.join(vaultDir, 'cards'));
  const names = Array.from({ length: 100 }, (_, i) => 'n' + i);
  const links = names.map(name => '[[' + name + ']]').join(' ');
  const deck = Array.from({ length: 200 }, (_, i) => '## 问题 ' + i + '\n\n' + links);
  deck.push('## 末尾问题\n\n[[target]]');
  await fs.writeFile(path.join(vaultDir, 'cards/demo.md'), deck.join('\n\n'));
  const service = createReviewService({ vaultDir, device: 'pc' });
  const resolver = buildResolver([...names.map(name => name + '.md'), target]);
  for (let i = 0; i < 2; i++) {
    const cards = await service.withStates({ note: target, resolver });
    const result = linkedCardsForNote(cards, target, resolver, { pathsFor: service.cardNotePaths });
    assert.deepEqual(result.cards.map(card => card.id), ['demo/末尾问题']);
  }
});
