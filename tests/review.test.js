const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cards = require('../src/cards');
const review = require('../src/review');
const { createReviewService } = require('../src/reviewService');
const { Rating } = require('ts-fsrs');

async function makeVault() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-rev-'));
  await fs.mkdir(path.join(dir, 'cards'), { recursive: true });
  await fs.mkdir(path.join(dir, 'reviews'), { recursive: true });
  return dir;
}

function writeLog(vaultDir, filename, events) {
  fsSync.writeFileSync(
    path.join(vaultDir, 'reviews', filename),
    events.map(e => JSON.stringify(e)).join('\n') + '\n',
    'utf8'
  );
}

// ── 卡片解析 ──────────────────────────────────────────

test('同一物理卡组的路径别名串行追加且不覆盖卡片', async () => {
  const vaultDir = await makeVault();
  try {
    const probe = path.join(vaultDir, 'cards', 'Alias.md');
    await fs.writeFile(probe, 'probe');
    const alias = path.join(vaultDir, 'cards', 'alias.md');
    const sameFile = await Promise.all([fs.stat(probe), fs.stat(alias).catch(() => null)])
      .then(([left, right]) => Boolean(right && left.dev === right.dev && left.ino === right.ino));
    await fs.rm(probe);
    if (!sameFile) return;

    await Promise.all([
      cards.appendCard(vaultDir, { deckFile: 'Alias', front: '问题', back: '答案' }),
      cards.appendCard(vaultDir, { deckFile: 'alias', front: '问题', back: '答案' })
    ]);

    const raw = await fs.readFile(path.join(vaultDir, 'cards', 'Alias.md'), 'utf8');
    assert.equal((raw.match(/^---$/gm) || []).length, 2);
    assert.equal(cards.parseCardFile('cards/Alias.md', raw).length, 2);
  } finally {
    await fs.rm(vaultDir, { recursive: true, force: true });
  }
});

test('## 标题是正面，到下一个 ## 之前是背面', () => {
  const parsed = cards.parseCardFile('cards/english.md', [
    '---', 'deck: 英语生词', 'type: en-word', '---', '',
    '## heterogeneity', '异质性；个体差异。', '',
    '## endogeneity', '内生性'
  ].join('\n'));

  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].front, 'heterogeneity');
  assert.equal(parsed[0].back, '异质性；个体差异。');
  assert.equal(parsed[0].deck, '英语生词');
  assert.equal(parsed[0].type, 'en-word');
  assert.equal(parsed[1].front, 'endogeneity');
});

test('代码块里的 ## 不是卡片分隔符', () => {
  const parsed = cards.parseCardFile('cards/code.md', [
    '## 真卡片',
    '```python',
    '## 这是注释，不是卡片',
    'x = 1',
    '```',
    '正文继续'
  ].join('\n'));

  assert.equal(parsed.length, 1);
  assert.match(parsed[0].back, /这是注释/, '代码块内容应留在背面里');
});

test('{{挖空}} 生成题面与答案面', () => {
  const parsed = cards.parseCardFile('cards/econ.md',
    '## 工具变量的两个条件\n需要满足 {{相关性}} 和 {{外生性}}。');

  assert.equal(parsed[0].type, 'cloze', '含挖空就是挖空卡');
  assert.match(parsed[0].question, /＿＿＿＿/);
  assert.ok(!parsed[0].question.includes('相关性'), '题面不能露答案');
  assert.match(parsed[0].answer, /需要满足 相关性 和 外生性。/);
});

// 卡片 ID 会被永久写进事件日志，必须稳定。
test('卡片 ID 由文件路径和正面文字决定，与行号无关', () => {
  const before = cards.parseCardFile('cards/english.md', '## heterogeneity\n异质性');
  const after = cards.parseCardFile('cards/english.md',
    '## 新插在前面的卡\n内容\n\n## heterogeneity\n异质性');

  const target = after.find(card => card.front === 'heterogeneity');
  assert.equal(before[0].id, 'english/heterogeneity');
  assert.equal(target.id, before[0].id, '前面插了一张卡，ID 不该变');
});

test('同一文件里正面重复时确定性地区分，不抢同一个 ID', () => {
  const parsed = cards.parseCardFile('cards/a.md', '## 重复\n甲\n\n## 重复\n乙');
  assert.equal(parsed[0].id, 'a/重复');
  assert.equal(parsed[1].id, 'a/重复-2');

  // 确定性很关键：两台机器算出的 ID 必须一样，否则事件日志对不上。
  const again = cards.parseCardFile('cards/a.md', '## 重复\n甲\n\n## 重复\n乙');
  assert.deepEqual(again.map(c => c.id), parsed.map(c => c.id));
});

// 加后缀这件事必须避开文件里已经显式存在的名字。只记「加后缀前的名字」的话，
// `## A / ## A / ## A-2` 会让第二个 A 排成 A-2，跟真正的 A-2 撞成同一个 ID ——
// 而 ID 一撞，replay 就把两张卡的复习历史喂进同一个 FSRS 状态机，排期直接算错。
test('后缀不会撞上文件里已经存在的同名标题', () => {
  const parsed = cards.parseCardFile('cards/a.md', '## A\n1\n\n## A\n2\n\n## A-2\n3');
  const ids = parsed.map(card => card.id);
  assert.equal(new Set(ids).size, ids.length, `ID 必须互不相同，实际是 ${JSON.stringify(ids)}`);
  assert.equal(ids[0], 'a/A');
  assert.equal(ids[2], 'a/A-2', '显式写出来的 A-2 应保住它自己的 ID');

  const again = cards.parseCardFile('cards/a.md', '## A\n1\n\n## A\n2\n\n## A-2\n3');
  assert.deepEqual(again.map(card => card.id), ids, '仍然必须是确定性的');
});

test('正面结尾紧贴的 # 属于文字本身，ID 沿用旧算法不让复习历史断档', () => {
  const parsed = cards.parseCardFile('cards/lang.md', '## C#\n语言\n\n## F# 入门 ##\n乙\n\n## 标题 ###\n丙');
  assert.deepEqual(parsed.map(card => card.front), ['C#', 'F# 入门', '标题']);
  // 旧版本把 `## C#` 读成「C」并以 lang/C 记进了复习日志。
  assert.deepEqual(parsed.map(card => card.id), ['lang/C', 'lang/F# 入门', 'lang/标题']);
});

test('背面里的二级标题不会被拆成另一张卡，代码块内原样保留', async () => {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-card-back-'));
  try {
    await cards.appendCard(vaultDir, {
      deckFile: 'inbox',
      front: '这段方法的要点',
      back: '## 方法\n工具变量\n\n```md\n## 代码里的标题\n```\n# 一级标题'
    });
    const loaded = await cards.loadAllCards(vaultDir);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].front, '这段方法的要点');
    assert.match(loaded[0].back, /^### 方法/);
    assert.match(loaded[0].back, /```md\n## 代码里的标题\n```/);
    assert.match(loaded[0].back, /\n# 一级标题$/);
  } finally {
    await fs.rm(vaultDir, { recursive: true, force: true });
  }
});

test('背面里没闭合的代码围栏不会吞掉之后追加的卡', async () => {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-card-fence-'));
  try {
    await cards.appendCard(vaultDir, { deckFile: 'd', front: 'Q1', back: '看这段：\n```python\nx = 1' });
    await cards.appendCard(vaultDir, { deckFile: 'd', front: 'Q2', back: 'A2' });
    // 只选到了结束围栏的那一半。
    await cards.appendCard(vaultDir, { deckFile: 'd', front: 'P1', back: 'y = 2\n```\n## 方法\n内容' });
    await cards.appendCard(vaultDir, { deckFile: 'd', front: 'P2', back: 'B2' });

    const loaded = await cards.loadAllCards(vaultDir);
    assert.deepEqual(loaded.map(card => card.front), ['Q1', 'Q2', 'P1', 'P2']);
    assert.equal(loaded[1].back, 'A2');
    assert.equal(loaded[3].back, 'B2');
  } finally {
    await fs.rm(vaultDir, { recursive: true, force: true });
  }
});

test('卡组文件名不合法时 appendCard 直接拒绝', async () => {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-deck-'));
  try {
    for (const deckFile of ['con', 'aux', '/etc/passwd', 'a//b', '../escape']) {
      await assert.rejects(
        () => cards.appendCard(vaultDir, { deckFile, front: '正面' }),
        error => error.status === 400 && /卡组文件名不合法/.test(error.message),
        `${deckFile} 应被拒绝`
      );
    }
    // 正常名字不受影响。
    const ok = await cards.appendCard(vaultDir, { deckFile: 'inbox', front: '正面' });
    assert.equal(ok.path, 'cards/inbox.md');
  } finally {
    await fs.rm(vaultDir, { recursive: true, force: true });
  }
});

// ── 事件日志 ──────────────────────────────────────────

test('复习事件按「年月 + 设备」分文件写入', async () => {
  const vault = await makeVault();
  try {
    const store = review.createReviewStore({
      vaultDir: vault, device: 'desktop', now: () => new Date(2026, 7, 6, 14, 0)
    });
    await store.record('english/heterogeneity', Rating.Good, 4200, 'event-1');

    const files = await fs.readdir(path.join(vault, 'reviews'));
    assert.deepEqual(files, ['2026-08-desktop.jsonl']);

    const line = JSON.parse(fsSync.readFileSync(path.join(vault, 'reviews', files[0]), 'utf8').trim());
    assert.equal(line.event_id, 'event-1');
    assert.equal(line.card_id, 'english/heterogeneity');
    assert.equal(line.rating, Rating.Good);
    assert.equal(line.elapsed_ms, 4200);
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});

test('事件只追加不改写，历史不会被覆盖', async () => {
  const vault = await makeVault();
  try {
    const store = review.createReviewStore({
      vaultDir: vault, device: 'desktop', now: () => new Date(2026, 7, 6, 14, 0)
    });
    await store.record('a', Rating.Good);
    await store.record('b', Rating.Again);
    await store.record('a', Rating.Easy);

    const events = await store.readEvents();
    assert.equal(events.length, 3, '三条都要在');
    assert.deepEqual(events.map(e => e.cardId), ['a', 'b', 'a']);
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});

test('相同事件 ID 的重试只追加一次，冲突载荷返回 409', async () => {
  const vault = await makeVault();
  try {
    const store = review.createReviewStore({
      vaultDir: vault, device: 'desktop', now: () => new Date('2026-08-06T14:00:00.000Z')
    });
    const [first, duplicate] = await Promise.all([
      store.record('a', Rating.Good, 4200, 'stable-event'),
      store.record('a', Rating.Good, 4200, 'stable-event')
    ]);
    assert.equal(first.duplicate, false);
    assert.equal(duplicate.duplicate, true);
    assert.equal((await store.readEvents()).length, 1);
    await assert.rejects(
      store.record('a', Rating.Easy, 4200, 'stable-event'),
      error => error.status === 409
    );
    assert.equal((await store.readEvents()).length, 1);
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});

test('重放按稳定事件 ID 去重，旧事件仍各自保留', () => {
  const events = [
    { eventId: 'same', cardId: 'a', ts: '2026-08-01T09:00:00.000Z', rating: Rating.Good, source: 'a.jsonl', line: 0 },
    { eventId: 'same', cardId: 'a', ts: '2026-08-01T09:00:01.000Z', rating: Rating.Good, source: 'b.jsonl', line: 0 },
    { eventId: '', cardId: 'a', ts: '2026-08-01T09:00:02.000Z', rating: Rating.Good, source: 'a.jsonl', line: 1 },
    { eventId: '', cardId: 'a', ts: '2026-08-01T09:00:03.000Z', rating: Rating.Good, source: 'a.jsonl', line: 2 }
  ];
  assert.equal(review.replay(events).get('a').reviewCount, 3);
});

test('坏行被跳过，不让半行 JSON 拖垮整个复习功能', async () => {
  const vault = await makeVault();
  try {
    fsSync.writeFileSync(path.join(vault, 'reviews', '2026-08-desktop.jsonl'), [
      JSON.stringify({ card_id: 'a', ts: '2026-08-06T00:00:00.000Z', rating: 3 }),
      '{"card_id":"半行',                                     // 崩溃留下的残行
      '',                                                     // 空行
      JSON.stringify({ card_id: 'b', ts: '不是时间', rating: 3 }),
      JSON.stringify({ card_id: 'c', ts: '2026-08-06T01:00:00.000Z', rating: 99 }), // 非法评分
      JSON.stringify({ card_id: 'd', ts: '2026-08-06T02:00:00.000Z', rating: 4 })
    ].join('\n'), 'utf8');

    const events = await review.readEvents(vault);
    assert.deepEqual(events.map(e => e.cardId), ['a', 'd'], '只保留合法事件');
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});

test('崩溃留下的半行不会吞掉之后追加的评分', async () => {
  const vault = await makeVault();
  try {
    const logPath = path.join(vault, 'reviews', '2026-09-desktop.jsonl');
    fsSync.writeFileSync(logPath, '{"card_id":"a","ts":"2026-09-01T00:00:00Z","rat', 'utf8');
    const store = review.createReviewStore({
      vaultDir: vault,
      device: 'desktop',
      now: () => new Date('2026-09-02T12:00:00Z')
    });
    await store.record('deck/q', Rating.Good, 100, 'event-1');

    const events = await review.readEvents(vault);
    assert.deepEqual(events.map(e => e.cardId), ['deck/q']);
    assert.match(fsSync.readFileSync(logPath, 'utf8'), /"rat\n\{"event_id":"event-1"/);
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});

test('本篇队列只取指定 ID，提前巩固按到期、易忘/低稳定性、新卡、已学排序', async t => {
  const vaultDir = await makeVault();
  t.after(() => fs.rm(vaultDir, { recursive: true, force: true }));
  const service = createReviewService({ vaultDir, device: 'test', db: { listPaths: () => ['example.md'] }, now: () => new Date('2026-03-17T00:00:00Z') });
  const names = ['stable', 'new-b', 'low', 'fragile', 'new-a', 'suspended', 'overdue'];
  const raw = names.map(name => `## ${name}\n${name === 'suspended' ? '<!-- workstation:card:v1 {"suspended":true} -->\n' : ''}来自 [[example]]\n`);
  await fs.writeFile(path.join(vaultDir, 'cards', 'd.md'), raw.join('\n') + '\n## unrelated\n[[other]]\n');
  const at = '2026-03-17T00:00:00Z';
  const answers = [['fragile', '2026-03-01', 4], ['fragile', '2026-03-08', 1], ['fragile', '2026-03-09', 4],
    ['fragile', at, 1], ['low', at, 1], ['stable', at, 4], ['overdue', '2026-03-01', 2]];
  writeLog(vaultDir, '2026-03-test.jsonl', answers.map(([name, ts, rating]) => ({ card_id: 'd/' + name, rating, ts })));
  const cardIds = names.map(name => 'd/' + name);
  const load = async opts => (await service.queue(opts)).cards.map(c => c.id.slice(2));
  assert.deepEqual(await load({ cardIds, newLimit: 1 }), ['overdue', 'new-a']);
  const expected = ['overdue', 'fragile', 'low', 'new-a', 'new-b', 'stable'];
  assert.deepEqual(await load({ mode: 'all', newLimit: 1, cardIds: new Set(cardIds) }), expected);
  assert.deepEqual(await load({ mode: 'all', note: 'example.md' }), expected);
  assert.deepEqual(await load({ cardIds: [] }), []);
});

test('扫描时单个卡组丢失或不可访问，其它卡片仍可复习', async t => {
  const vaultDir = await makeVault();
  t.after(() => fs.rm(vaultDir, { recursive: true, force: true }));
  const failures = new Map([['gone.md', 'ENOENT'], ['locked.md', 'EACCES']]);
  for (const file of ['inbox.md', ...failures.keys()]) {
    await fs.writeFile(path.join(vaultDir, 'cards', file), '## 问题\n答案\n');
  }
  const service = createReviewService({ vaultDir, device: 'test' });
  assert.equal((await service.allCards()).length, 3);
  const lstat = fs.lstat;
  t.mock.method(fs, 'lstat', (file, ...args) => {
    const code = failures.get(path.basename(file));
    if (code) throw Object.assign(new Error(code), { code });
    return lstat(file, ...args);
  });
  const stats = await service.stats();
  assert.deepEqual(stats.failures.map(failure => failure.path), ['cards/gone.md', 'cards/locked.md']);
  assert.deepEqual((await service.queue()).cards.map(card => card.id), ['inbox/问题']);
});

test('暂停后拒绝陈旧队列评分，暂停前已记录的评分仍可幂等重试', async t => {
  const vaultDir = await makeVault();
  t.after(() => fs.rm(vaultDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(vaultDir, 'cards', 'd.md'), '## A\n答案\n## B\n答案\n');
  const service = createReviewService({ vaultDir, device: 'test' });
  const [fresh, reviewed] = (await service.queue()).cards;
  const rate = (card, eventId) => service.answer(card.id, Rating.Good, 100, eventId);
  assert.equal((await rate(reviewed, 'saved')).duplicate, false);
  for (const card of [fresh, reviewed]) await cards.updateCard(vaultDir, { id: card.id, suspended: true });
  await assert.rejects(rate(fresh, 'stale'), { status: 409, message: '这张卡片已暂停复习，请刷新队列。' });
  assert.equal((await rate(reviewed, 'saved')).duplicate, true);
  assert.deepEqual((await service.withStates()).map(card => card.state.reviewCount), [0, 1]);
  assert.deepEqual((await review.readEvents(vaultDir)).map(event => event.eventId), ['saved']);
});

// ── 重放 ──────────────────────────────────────────────

// 这是整个同步方案能成立的核心断言。
test('两台设备交叉复习，重放结果与单设备顺序执行完全一致', async () => {
  const twoDevices = await makeVault();
  const oneDevice = await makeVault();
  try {
    const timeline = [
      { ts: '2026-08-01T09:00:00.000Z', rating: Rating.Good, device: 'desktop' },
      { ts: '2026-08-02T21:00:00.000Z', rating: Rating.Again, device: 'phone' },
      { ts: '2026-08-04T08:00:00.000Z', rating: Rating.Good, device: 'phone' },
      { ts: '2026-08-07T10:00:00.000Z', rating: Rating.Hard, device: 'desktop' },
      { ts: '2026-08-11T22:00:00.000Z', rating: Rating.Easy, device: 'phone' },
      { ts: '2026-08-20T09:00:00.000Z', rating: Rating.Good, device: 'desktop' }
    ].map(e => ({ card_id: 'english/heterogeneity', ts: e.ts, rating: e.rating, device: e.device }));

    // 两设备：各写各的文件，时间上交叉。
    writeLog(twoDevices, '2026-08-desktop.jsonl',
      timeline.filter(e => e.device === 'desktop').map(({ device, ...rest }) => rest));
    writeLog(twoDevices, '2026-08-phone.jsonl',
      timeline.filter(e => e.device === 'phone').map(({ device, ...rest }) => rest));

    // 单设备：同样的事件，同一个文件，顺序执行。
    writeLog(oneDevice, '2026-08-desktop.jsonl',
      timeline.map(({ device, ...rest }) => rest));

    const crossed = await review.replay(await review.readEvents(twoDevices));
    const sequential = await review.replay(await review.readEvents(oneDevice));

    assert.deepEqual(
      crossed.get('english/heterogeneity'),
      sequential.get('english/heterogeneity'),
      '交叉复习必须和顺序复习算出同一个状态，否则不同设备会各算各的'
    );
    assert.equal(crossed.get('english/heterogeneity').reps, 6);
  } finally {
    for (const dir of [twoDevices, oneDevice]) await fs.rm(dir, { recursive: true, force: true });
  }
});

test('复习日志等长原地改写后恢复 mtime，运行中的服务仍能刷新评分', async t => {
  const vault = await makeVault();
  t.after(() => fs.rm(vault, { recursive: true, force: true }));
  const file = '2026-12-pc.jsonl';
  const stamp = new Date('2026-12-11T01:00:00Z');
  const store = review.createReviewStore({ vaultDir: vault, device: 'pc' });
  const stat = fs.stat;
  const sameSecond = BigInt(Math.floor(Date.now() / 1000)) * 1000000000n;
  t.mock.method(fs, 'stat', async (name, options) => {
    const stats = await stat(name, options);
    if (options?.bigint && name === path.join(vault, 'reviews', file)) stats.ctimeNs = sameSecond;
    return stats;
  });
  for (const rating of [Rating.Again, Rating.Easy]) {
    writeLog(vault, file, [{ card_id: 'x', ts: stamp.toISOString(), rating }]);
    await fs.utimes(path.join(vault, 'reviews', file), stamp, stamp);
    assert.equal((await store.readEvents())[0].rating, rating);
  }
});

test('事件按实际时刻重放，不同时区表示的同一时刻仍按来源和行号排序', () => {
  const events = [
    { cardId: 'x', ts: '2026-12-11T23:30:00+08:00', rating: Rating.Again, source: 'a', line: 0 },
    { cardId: 'x', ts: '2026-12-11T18:30:00Z', rating: Rating.Easy, source: 'b', line: 0 }
  ];
  const utc = events.map(event => ({ ...event, ts: new Date(event.ts).toISOString() }));
  assert.deepEqual(review.replay(events), review.replay(utc));
  assert.equal(review.compareEvents(events[0], utc[0]), 0);
  assert.ok(review.compareEvents(events[0], { ...utc[0], source: 'b' }) < 0);
  assert.ok(review.compareEvents(events[0], { ...utc[0], line: 1 }) < 0);
  const later = { ...events[0], ts: '2026-12-11T23:30:00.123900+08:00' };
  const earlier = { ...events[1], ts: '2026-12-11T15:30:00.1231Z' };
  assert.ok(review.compareEvents(earlier, later) < 0);
  assert.equal(review.compareEvents(later, { ...later, ts: '2026-12-11T15:30:00.1239Z' }), 0);
});

test('时间戳相同的事件排序确定，不依赖文件读取顺序', async () => {
  const vault = await makeVault();
  try {
    const sameMoment = '2026-08-06T12:00:00.000Z';
    writeLog(vault, '2026-08-desktop.jsonl', [{ card_id: 'x', ts: sameMoment, rating: Rating.Again }]);
    writeLog(vault, '2026-08-phone.jsonl', [{ card_id: 'x', ts: sameMoment, rating: Rating.Easy }]);

    // 连跑多次，结果必须完全一致。
    const runs = [];
    for (let i = 0; i < 5; i += 1) {
      runs.push(JSON.stringify((await review.replay(await review.readEvents(vault))).get('x')));
    }
    assert.equal(new Set(runs).size, 1, '同一批事件重放多次必须得到同一结果');
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});

test('重放是纯函数：同样的事件反复重放结果不变', async () => {
  const vault = await makeVault();
  try {
    writeLog(vault, '2026-08-desktop.jsonl', [
      { card_id: 'a', ts: '2026-08-01T09:00:00.000Z', rating: Rating.Good },
      { card_id: 'a', ts: '2026-08-05T09:00:00.000Z', rating: Rating.Good },
      { card_id: 'a', ts: '2026-08-20T09:00:00.000Z', rating: Rating.Easy }
    ]);
    const events = await review.readEvents(vault);
    assert.deepEqual(review.replay(events).get('a'), review.replay(events).get('a'));

    // 打乱输入顺序也不影响结果 —— 重放内部会按全序排好。
    const shuffled = [events[2], events[0], events[1]];
    assert.deepEqual(review.replay(shuffled).get('a'), review.replay(events).get('a'));
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});

test('卡片被删掉后，它的历史事件不会让重放崩掉', async () => {
  const vault = await makeVault();
  try {
    writeLog(vault, '2026-08-desktop.jsonl', [
      { card_id: '还在的卡', ts: '2026-08-01T09:00:00.000Z', rating: Rating.Good },
      { card_id: '已删除的卡', ts: '2026-08-02T09:00:00.000Z', rating: Rating.Good }
    ]);
    const states = review.replay(await review.readEvents(vault), ['还在的卡']);
    assert.equal(states.size, 1);
    assert.ok(states.has('还在的卡'));
    assert.ok(!states.has('已删除的卡'), '已删卡片的历史留在日志里，但不产出状态');
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});

test('FSRS 关闭了间隔扰动，否则两台设备算出的到期日会不一样', () => {
  assert.equal(review.FSRS_PARAMETERS.enable_fuzz, false);
});

test('FSRS 单步 10 分钟学习步：新卡点记得直接进入跨天复习，忘了后重答记得次日到期', () => {
  assert.deepEqual(review.FSRS_PARAMETERS.learning_steps, ['10m']);
  assert.deepEqual(review.FSRS_PARAMETERS.relearning_steps, ['10m']);

  const start = new Date('2026-12-08T10:00:00Z');
  const preview = review.previewIntervals(null, start);
  assert.deepEqual(preview.intervals, ['10 分钟', '15 分钟', '2 天', '8 天']);
  assert.equal(preview.relearnIntervals[0], '10 分钟');
  assert.equal(preview.relearnIntervals[2], '1 天');

  // 新卡首次答「记得」立即毕业进入 Review，15 分钟后不会再次到期。
  const afterGood = review.replay([
    { cardId: 'c1', ts: start.toISOString(), rating: Rating.Good, source: 'a.jsonl', line: 0 }
  ], ['c1']).get('c1');
  assert.equal(afterGood.state, review.State.Review);
  assert.ok(Date.parse(afterGood.due) - start.getTime() >= 24 * 3600 * 1000);

  // 新卡先「忘了」，5 分钟后本轮末尾重答「记得」进入跨天 Review。
  const relearnTime = new Date(start.getTime() + 5 * 60 * 1000);
  const afterAgainThenGood = review.replay([
    { cardId: 'c1', ts: start.toISOString(), rating: Rating.Again, source: 'a.jsonl', line: 0 },
    { cardId: 'c1', ts: relearnTime.toISOString(), rating: Rating.Good, source: 'a.jsonl', line: 1 }
  ], ['c1']).get('c1');
  assert.equal(afterAgainThenGood.state, review.State.Review);
  assert.ok(Date.parse(afterAgainThenGood.due) - relearnTime.getTime() >= 18 * 3600 * 1000);
});

test('非法评分被拒绝，不写进日志', async () => {
  const vault = await makeVault();
  try {
    const store = review.createReviewStore({ vaultDir: vault, device: 'desktop' });
    await assert.rejects(store.record('a', 0), /Unknown rating/, 'Manual 不是有效的复习评分');
    await assert.rejects(store.record('a', 99), /Unknown rating/);
    assert.equal((await fs.readdir(path.join(vault, 'reviews'))).length, 0, '不该产生日志文件');
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});

test('卡片正面压成一行，多行内容不会漏进背面', async () => {
  const vault = await makeVault();
  try {
    // 卡片格式里正面就是那行 `## 标题`，只有第一行算正面，剩下的会被
    // splitCards 当成背面 —— 于是要考的那句话在翻开答案之前根本看不到。
    await cards.appendCard(vault, {
      deckFile: 'writing',
      front: '冗余表达：下面这句话问题在哪？\n\nIt should be noted that the results are significant.',
      back: '删掉 It should be noted that。'
    });

    const raw = await fs.readFile(path.join(vault, 'cards', 'writing.md'), 'utf8');
    const parsed = cards.parseCardFile('cards/writing.md', raw);

    assert.equal(parsed.length, 1);
    assert.ok(parsed[0].front.includes('It should be noted that'), '要考的句子必须留在正面');
    assert.ok(!parsed[0].front.includes('\n'), '正面只能是一行');
    assert.equal(parsed[0].back, '删掉 It should be noted that。', '背面只放答案');
    // 写进文件的标题和算出来的 ID 要对得上（cardId 也做同样的空白归一）。
    assert.equal(parsed[0].id, cards.cardId('cards/writing.md', parsed[0].front));
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});

test('撤销事件跨月和重读生效，旧评分重试不会恢复它，也不会撤销名称后缀相同的别的设备', async () => {
  const vault = await makeVault();
  try {
    const at = new Date('2026-11-14T09:00:00Z');
    const store = review.createReviewStore({ vaultDir: vault, device: 'desk', now: () => at });
    await store.record('card', 3, 10, 'e1');
    writeLog(vault, '2026-12-other-desk.jsonl', [{ event_id: 'other', card_id: 'card', ts: at.toISOString(), rating: 3 }]);
    await store.undo('e1');
    const retry = await store.record('card', 3, 10, 'e1');
    assert.equal(retry.duplicate, true);
    assert.deepEqual((await store.readEvents()).map(event => event.eventId), ['other']);
    assert.deepEqual((await review.readEvents(vault)).map(event => event.eventId), ['other']);
    assert.equal((await review.createReviewStore({ vaultDir: vault, device: 'desk' }).states(['card'])).get('card').reviewCount, 1);
    const raw = await fs.readFile(path.join(vault, 'reviews/2026-11-desk.jsonl'), 'utf8');
    assert.deepEqual(raw.trim().split('\n').map(JSON.parse).map(event => event.type || 'answer'), ['answer', 'undo']);
  } finally { await fs.rm(vault, { recursive: true, force: true }); }
});

test('本机最后评分只看本机来源和物理行序，忽略时钟回拨、异机同后缀和调用方重排', async t => {
  const vaultDir = await makeVault();
  t.after(() => fs.rm(vaultDir, { recursive: true, force: true }));
  const event = (event_id, ts) => ({ card_id: 'a', rating: 3, event_id, ts });
  writeLog(vaultDir, '2026-08-desk.jsonl', [event('earlier', '2026-09-01T00:00:00Z')]);
  writeLog(vaultDir, '2026-09-desk.jsonl', [
    event('first', '2026-09-20T00:00:00Z'), event('last', '2026-09-19T00:00:00Z')
  ]);
  writeLog(vaultDir, '2026-12-other-desk.jsonl', [event('foreign', '2026-12-01T00:00:00Z')]);
  const store = review.createReviewStore({ vaultDir, device: 'desk' });
  (await store.readEvents()).reverse();
  assert.equal(await store.latestLocalEventId(), 'last');
  await assert.rejects(store.undo('first'), { status: 409 });
  await assert.rejects(store.undo('foreign'), { status: 409 });
  await store.undo('last');
  assert.equal(await store.latestLocalEventId(), 'first');
  await store.undo('first');
  assert.equal(await store.latestLocalEventId(), 'earlier');
  await store.undo('earlier');
  assert.equal(await store.latestLocalEventId(), null);
});

test('撤销响应丢失后的重试幂等成功，不追加第二个撤销，也不影响新评分', async () => {
  const vault = await makeVault();
  try {
    const store = review.createReviewStore({ vaultDir: vault, device: 'desk' });
    await store.record('card', 1, 10, 'e1');
    await store.undo('e1');
    await store.record('card', 3, 20, 'e2');
    assert.deepEqual(await store.undo('e1'), { ok: true, eventId: 'e1' });
    const reopened = review.createReviewStore({ vaultDir: vault, device: 'desk' });
    assert.deepEqual(await reopened.undo('e1'), { ok: true, eventId: 'e1' });
    assert.deepEqual((await reopened.readEvents()).map(event => event.eventId), ['e2']);
    const rawEvents = (await reopened.snapshot()).allEvents;
    assert.equal(rawEvents.filter(event => event.undoOf === 'e1').length, 1);
    const other = review.createReviewStore({ vaultDir: vault, device: 'other' });
    await assert.rejects(other.undo('e1'), /只能撤销最后一次评分/);
  } finally { await fs.rm(vault, { recursive: true, force: true }); }
});

test('连续评分、跨设备插入、改写和撤销后的状态及间隔与完整重放一致', async t => {
  const vaultDir = await makeVault();
  t.after(() => fs.rm(vaultDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(vaultDir, 'cards', 'deck.md'), '## A\na\n\n## B\nb\n');
  const now = () => new Date('2026-10-09T12:00:00.000Z');
  const service = createReviewService({ vaultDir, device: 'pc', now });
  const remote = [];
  const event = (id, day, card = 'A', rating = 3) => ({
    card_id: 'deck/' + card, card_id_version: 2, rating, event_id: id, ts: '2026-10-0' + day + 'T12:00:00.000Z'
  });
  async function compare() {
    const all = await service.withStates();
    const full = review.replay(await review.readEvents(vaultDir), all.map(card => card.id));
    for (const card of all) {
      const state = full.get(card.id) || review.newCardState(now());
      assert.deepEqual(card.state, state);
      assert.deepEqual(card.state.fsrs, state.fsrs);
      assert.deepEqual(review.previewIntervals(card.state, now()), review.previewIntervals(state, now()));
    }
    const fresh = createReviewService({ vaultDir, device: 'pc', now });
    assert.deepEqual(await service.overview('2026-10-06'), await fresh.overview('2026-10-06'));
  }
  async function publish(next) {
    remote.push(next);
    writeLog(vaultDir, '2026-10-remote.jsonl', remote);
    await compare();
  }

  await publish(event('first', 1));
  await publish(event('second', 4));
  // pc 的文件排在 remote 前面。连续评分同毫秒，按行号排序。
  await service.answer('deck/A', 1, 100, 'local-1');
  await compare();
  await service.answer('deck/A', 3, 100, 'local-2');
  await compare();
  await service.undo('local-2');
  await compare();
  await publish(event('late', 2));
  await publish(event('first', 5, 'B'));
  remote[0].rating = 1;
  await publish(event('last', 7, 'B'));
  await publish(event('later', 8, 'C'));
  await fs.appendFile(path.join(vaultDir, 'cards', 'deck.md'), '\n## C\nc\n');
  await compare();
});

test('评分查重只复用查询时的事件快照，时钟回拨、跨文件重复和撤销均与完整重放一致', async t => {
  const vaultDir = await makeVault();
  t.after(() => fs.rm(vaultDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(vaultDir, 'cards', 'deck.md'), '## A\n一\n## B\n二\n');
  let at = new Date('2026-10-10T12:00:00Z');
  const service = createReviewService({ vaultDir, device: 'pc', now: () => at });
  const compare = async () => {
    const actual = await service.withStates();
    const reference = review.replay(await review.readEvents(vaultDir), actual.map(card => card.id));
    for (const card of actual) assert.deepEqual(card.state, reference.get(card.id) || review.newCardState(at));
  };
  await service.answer('deck/A', 3, 100, 'a');
  const first = await service.readSnapshot();
  at = new Date('2026-10-11T12:00:00Z');
  await service.answer('deck/A', 4, 100, 'b');
  await compare();
  at = new Date('2026-10-10T16:00:00Z');
  await service.answer('deck/A', 1, 100, 'c');
  await compare();
  await service.undo('c');
  await compare();
  assert.equal((await service.answer('deck/A', 1, 100, 'c')).duplicate, true);
  // 外部文件重复使用同一个 ID，且按时间排在首条本地评分之前。
  writeLog(vaultDir, '2026-10-other.jsonl', [
    { card_id: 'deck/B', card_id_version: 2, rating: 2, event_id: 'a', ts: '2026-10-01T00:00:00Z' }
  ]);
  await compare();
  await assert.rejects(service.answer('deck/A', 3, 100, 'a'), { status: 409 });
  assert.equal(first.withStates()[0].state.reviewCount, 1);
  assert.equal(first.withStates()[1].state.reviewCount, 0);
});

test('无时区导入记录在切换时区后追加评分，顺序与完整重放一致', async t => {
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const local = '2026-12-21T12:00:00';
  for (const ts of [local, local + '\0Z']) {
    const vaultDir = await makeVault();
    t.after(() => fs.rm(vaultDir, { recursive: true, force: true }));
    process.env.TZ = 'Asia/Shanghai';
    await fs.writeFile(path.join(vaultDir, 'cards', 'd.md'), '## x\n答案\n');
    writeLog(vaultDir, 'import.jsonl', [
      { event_id: 'old', card_id: 'd/x', card_id_version: 2, ts, rating: 3 }
    ]);
    const config = { vaultDir, device: 'pc', now: () => new Date('2026-12-21T06:00:00Z') };
    const service = createReviewService(config);
    const [initial] = await service.withStates();
    if (ts === local) assert.equal(initial.state.lastReview, '2026-12-21T04:00:00.000Z');
    process.env.TZ = 'America/Los_Angeles';
    await service.answer('d/x', 1, 23, 'next-answer');
    const [actual] = await service.withStates();
    const [fresh] = await createReviewService(config).withStates();
    if (ts === local) assert.equal(actual.state.lastReview, '2026-12-21T20:00:00.000Z');
    assert.deepEqual(actual.state, fresh.state);
  }
});

test('卡组改写只在评分与新旧身份都不变时复用重放，概况和笔记关联仍随卡组更新', async t => {
  const vaultDir = await makeVault();
  t.after(() => fs.rm(vaultDir, { recursive: true, force: true }));
  const deck = path.join(vaultDir, 'cards', 'd.md');
  const save = (meta, link) => fs.writeFile(deck,
    '## A\n<!-- workstation:card:v1 ' + JSON.stringify({ id: 'fixed', ...meta }) + ' -->\n[[' + link + ']]\n');
  const now = () => new Date('2026-10-02T12:00:00Z');
  const old = { card_id: 'd/legacy', ts: '2026-10-01T12:00:00Z', rating: 3 };
  await save({ legacy: 'd/legacy' }, 'first');
  writeLog(vaultDir, '2026-10-pc.jsonl', [old]);
  const service = createReviewService({ vaultDir, device: 'pc', now });
  const resolver = target => target + '.md';
  const linked = note => service.withStates({ note, resolver });
  const [first] = await linked('first.md');
  assert.equal(first.state.reviewCount, 1);
  assert.equal((await service.overview('2026-10-02')).hasCards, true);

  await save({ legacy: 'd/legacy', suspended: true }, 'second');
  assert.deepEqual(await linked('first.md'), []);
  const [edited] = await linked('second.md');
  assert.equal(edited.state, first.state);
  assert.equal(edited.suspended, true);
  assert.equal(first.suspended, false);
  assert.equal((await service.overview('2026-10-02')).hasCards, false);

  await save({ legacy: 'd/other' }, 'second');
  assert.equal((await service.withStates())[0].state.reviewCount, 0);
  await save({ legacy: 'd/other' }, 'third');
  writeLog(vaultDir, '2026-10-pc.jsonl', [old, { ...old, card_id: 'fixed', card_id_version: 2 }]);
  assert.equal((await service.withStates())[0].state.reviewCount, 1);
});

test('追加评分只复用经核验的完整前缀，坏行、半行、截断、同步改写与重新读取一致', async t => {
  const vaultDir = await makeVault();
  t.after(() => fs.rm(vaultDir, { recursive: true, force: true }));
  const file = path.join(vaultDir, 'reviews', '2026-12-pc.jsonl');
  const store = review.createReviewStore({ vaultDir, device: 'pc' });
  const ts = '2026-12-01T00:00:00.000Z';
  const line = id => JSON.stringify({ card_id: '卡片/🌱', ts, event_id: id, rating: 3 });
  async function check() {
    const snapshot = await store.snapshot();
    const fresh = await review.createReviewStore({ vaultDir, device: 'pc' }).snapshot();
    assert.deepEqual(snapshot.allEvents, fresh.allEvents);
    assert.deepEqual(snapshot.events, await review.readEvents(vaultDir));
    return snapshot;
  }
  await fs.writeFile(file, line('a') + '\r\n\nbad\n');
  const initial = await check();
  await fs.appendFile(file, line('b') + '\n');
  const added = await check();
  assert.equal(added.events[0], initial.events[0]);
  assert.deepEqual(added.events.map(e => e.line), [0, 3]);
  assert.equal(initial.allEvents.length, 1);
  await fs.appendFile(file, line('c').slice(0, -1));
  await check();
  await fs.appendFile(file, '}\n' + JSON.stringify({ type: 'undo', event_id: 'undo', undo_event_id: 'b', ts }) + '\n');
  assert.deepEqual((await check()).events.map(e => e.eventId), ['a', 'c']);
  await fs.writeFile(file, [line('x'), line('b'), line('c'), line('d'), line('e'), ''].join('\n'));
  assert.equal((await check()).events[0].eventId, 'x');
  await fs.truncate(file);
  assert.equal((await check()).events.length, 0);
});

test('同一快照计数响应到期边界、时钟回拨和新卡上限，新请求看见外部改动', async t => {
  const vaultDir = await makeVault();
  t.after(() => fs.rm(vaultDir, { recursive: true, force: true }));
  const file = path.join(vaultDir, 'cards', 'deck.md');
  await fs.writeFile(file, '## A\na\n## B\nb\n## C\nc\n');
  let at = new Date('2026-12-01T00:00:00Z');
  const service = createReviewService({ vaultDir, device: 'pc', now: () => at });
  await service.answer('deck/A', 3, 0, 'rated');
  const snapshot = await service.readSnapshot();
  const { nextDue } = snapshot.counts();
  assert.ok(nextDue);
  at = new Date(Date.parse(nextDue) - 1);
  assert.equal(snapshot.counts({ newLimit: 1 }).total, 1);
  assert.equal(snapshot.counts().total, 2);
  at = new Date(nextDue);
  assert.equal(snapshot.counts().due, 1);
  assert.equal(snapshot.counts().nextDue, null);
  at = new Date(at.getTime() - 1000);
  assert.equal(snapshot.counts().due, 0);
  await fs.appendFile(file, '## D\nd\n');
  assert.equal((await service.counts()).totalFresh, 3);
  assert.equal(snapshot.counts().totalFresh, 2);
});
