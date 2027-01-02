const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');
const { openDatabase } = require('../src/db');
const { createIndexer } = require('../src/vault/indexer');
const { createSearch } = require('../src/search');
const { readNote, writeNote } = require('../src/vault/note');

const NOW = new Date(2026, 9, 24, 9, 0);
const TODAY = '2026-10-24';

async function setup(t, { readOnly = false } = {}) {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-plan-'));
  const config = loadConfig({ vaultDir, dbPath: ':memory:', syncEnabled: false, readOnly });
  await fs.mkdir(config.notesDir, { recursive: true });
  const db = openDatabase(':memory:');
  const indexer = createIndexer({ db, vaultDir: config.notesDir });
  const app = createApp(config, {
    db, indexer, search: createSearch(db), now: () => NOW
  });
  t.after(async () => {
    db.close();
    await fs.rm(vaultDir, { recursive: true, force: true });
  });
  return { app, config, db, indexer };
}

async function seedTasks(ctx) {
  await writeNote(ctx.config.notesDir, 'work.md', {
    body: [
      '- [ ] 已逾期的任务 @2026-10-23',
      '- [ ] 今天的任务 @2026-10-24',
      '- [ ] 未安排的任务',
      '- [x] 已完成的任务 @2026-10-20',
      '- [x] 没排过日期的已完成任务'
    ].join('\n')
  });
  await ctx.indexer.scan();
}

test('计划默认显示未完成任务，过滤器分别显示未安排、完成与日期任务', async t => {
  const ctx = await setup(t);
  await seedTasks(ctx);

  const all = await request(ctx.app).get('/plan').expect(200);
  assert.match(all.text, /计划/);
  assert.match(all.text, /已逾期的任务/);
  assert.match(all.text, /今天的任务/);
  assert.match(all.text, /未安排的任务/);
  assert.doesNotMatch(all.text, /已完成的任务/);

  const undated = await request(ctx.app).get('/plan?filter=undated').expect(200);
  assert.match(undated.text, /未安排的任务/);
  assert.doesNotMatch(undated.text, /今天的任务/);

  const done = await request(ctx.app).get('/plan?filter=done').expect(200);
  assert.match(done.text, /已完成的任务/);
  assert.doesNotMatch(done.text, /未安排的任务/);
  assert.doesNotMatch(done.text, /设日期/, '已经完成的待办不再提示设日期');
  assert.doesNotMatch(done.text, /plan-group is-undated/, '有一条带日期，日期列照常排在前面');

  const overdue = await request(ctx.app).get('/plan?filter=overdue').expect(200);
  assert.match(overdue.text, /已逾期的任务/);
  assert.doesNotMatch(overdue.text, /今天的任务/);

  const dueToday = await request(ctx.app).get('/plan?filter=today').expect(200);
  assert.match(dueToday.text, /今天的任务/);
  assert.doesNotMatch(dueToday.text, /已逾期的任务/);
});

test('月历详情支持跨月，并把任务和项目期限分开提供', async t => {
  const ctx = await setup(t);
  await writeNote(ctx.config.notesDir, 'work.md', { body: '- [ ] 日历任务 @2027-01-02' });
  await writeNote(ctx.config.notesDir, 'experiments/project.md', {
    data: { title: '独立项目期限', deadline: '2027-01-02', status: 'running' }, body: '项目正文'
  });
  await ctx.indexer.scan();

  const calendar = await request(ctx.app)
    .get('/plan?view=calendar&month=2027-01&date=2027-01-02').expect(200);
  assert.match(calendar.text, /2027/);
  assert.match(calendar.text, /日历任务/);
  assert.match(calendar.text, /独立项目期限/);
  assert.match(calendar.text, /month=2026-12/);
  assert.match(calendar.text, /month=2027-02/);

  const deadlines = await request(ctx.app).get('/plan?filter=deadlines').expect(200);
  assert.match(deadlines.text, /日历任务/);
  assert.match(deadlines.text, /独立项目期限/);
  assert.match(deadlines.text, /id="plan-group-2027-01-02">2027-01-02 周六<\/h2><\/div>/, '按日期分组时不再逐组写条数');
});

test('已完成的待办都没有日期时，空的日期列让到右边', async t => {
  const ctx = await setup(t);
  await writeNote(ctx.config.notesDir, 'work.md', { body: '- [x] 整理数据字典\n- [ ] 还没做的事\n' });
  await ctx.indexer.scan();
  assert.match((await request(ctx.app).get('/plan?filter=done').expect(200)).text, /class="plan-group is-undated"/);
  const undated = (await request(ctx.app).get('/plan?filter=undated').expect(200)).text;
  assert.doesNotMatch(undated, /is-undated"/);
  assert.match(undated, /设日期/);
});

test('计划中的任务仍使用原更新接口改日期与完成状态', async t => {
  const ctx = await setup(t);
  const note = await writeNote(ctx.config.notesDir, 'task.md', { body: '- [ ] 改期并完成 @2026-10-25' });
  await ctx.indexer.scan();
  const task = ctx.db.listTasks()[0];

  const changed = await request(ctx.app).post('/tasks/update').set('Accept', 'application/json').send({
    path: task.path, line: task.line, expectedHash: note.hash, due: '2026-10-30', done: true
  }).expect(200);
  const updated = await readNote(ctx.config.notesDir, task.path);
  assert.match(updated.body, /- \[x\] 改期并完成 @2026-10-30/);

  const done = await request(ctx.app).get('/plan?filter=done').expect(200);
  assert.match(done.text, /改期并完成/);
  await request(ctx.app).post('/tasks/update').set('Accept', 'application/json').send({
    path: task.path, line: task.line, expectedHash: changed.body.hash, due: '', done: false
  }).expect(200);
  const undated = await request(ctx.app).get('/plan?filter=undated').expect(200);
  assert.match(undated.text, /改期并完成/);
});

test('旧入口直接渲染统一计划页，月历备注保留版本保护', async t => {
  const ctx = await setup(t);
  await seedTasks(ctx);
  for (const [legacy, unified] of [
    ['/tasks', '/plan'],
    ['/calendar', '/plan?view=calendar'],
    ['/deadlines', '/plan?filter=deadlines']
  ]) {
    const response = await request(ctx.app).get(legacy).expect(200);
    const current = await request(ctx.app).get(unified).expect(200);
    const withoutPagePath = html => html.replace(/data-page-path="[^"]*"/, 'data-page-path="/plan"');
    assert.equal(withoutPagePath(response.text), withoutPagePath(current.text));
  }

  const created = await request(ctx.app).post('/plan/notes').set('Accept', 'application/json').send({
    date: TODAY, text: '计划备注', expectedHash: ''
  }).expect(200);
  const htmlSave = await request(ctx.app).post('/calendar/notes').type('form').send({
    date: TODAY, month: '2026-10', text: '计划备注已更新', expectedHash: created.body.hash
  }).expect(302);
  assert.equal(htmlSave.headers.location, '/plan?view=calendar&month=2026-10&date=2026-10-24');

  const current = await readNote(ctx.config.notesDir, 'calendar/2026-10-24.md');
  await writeNote(ctx.config.notesDir, current.path, { data: current.data, body: '外部版本' });
  await request(ctx.app).post('/plan/notes').set('Accept', 'application/json').send({
    date: TODAY, text: '过期保存', expectedHash: current.hash
  }).expect(409);
});

test('计划列表不依赖当月备注文件是否可解析', async t => {
  const ctx = await setup(t);
  await seedTasks(ctx);
  await fs.mkdir(path.join(ctx.config.notesDir, 'calendar'));
  await fs.writeFile(path.join(ctx.config.notesDir, 'calendar', TODAY + '.md'), '---\ntags: [broken\n---\n备注');
  const response = await request(ctx.app).get('/plan?view=list').expect(200);
  assert.match(response.text, /今天的任务/);
});

test('损坏的单日备注不阻断月历，修复前禁止内联覆盖', async t => {
  const ctx = await setup(t);
  await seedTasks(ctx);
  const relative = 'calendar/' + TODAY + '.md';
  const absolute = path.join(ctx.config.notesDir, relative);
  const broken = '---\ntags: [broken\n---\n备注';
  await fs.mkdir(path.dirname(absolute));
  await fs.writeFile(absolute, broken);
  for (const url of ['/plan?view=calendar', '/calendar']) {
    const page = await request(ctx.app).get(url).expect(200);
    assert.match(page.text, /今天的任务/);
    assert.match(page.text, /需修复/);
    assert.match(page.text, /href="\/edit\/calendar\/2026-10-24.md"/);
    assert.doesNotMatch(page.text, /data-calendar-form/);
  }
  const otherDay = await request(ctx.app).get('/plan?view=calendar&date=2026-10-25').expect(200);
  assert.match(otherDay.text, /data-calendar-form/);
  const current = await readNote(ctx.config.notesDir, relative, { tolerateInvalid: true });
  await request(ctx.app).post('/plan/notes').send({ date: TODAY, text: '', expectedHash: current.hash }).expect(409);
  assert.equal(await fs.readFile(absolute, 'utf8'), broken);
  const editor = await request(ctx.app).get('/edit/' + relative).expect(200);
  assert.match(editor.text, /笔记格式有误/);
  await request(ctx.app).post('/save').send({ path: relative, body: '# 修复后的备注', expectedHash: current.hash, isNew: '0' }).expect(302);
  const repaired = await request(ctx.app).get('/plan?view=calendar').expect(200);
  assert.match(repaired.text, /data-calendar-form/);
  assert.match(repaired.text, /修复后的备注/);
});

test('只读月历遇到损坏备注仍可浏览，但不提供编辑入口', async t => {
  const ctx = await setup(t, { readOnly: true });
  const absolute = path.join(ctx.config.notesDir, 'calendar', TODAY + '.md');
  await fs.mkdir(path.dirname(absolute));
  await fs.writeFile(absolute, '---\ntags: [broken\n---\n备注');
  const page = await request(ctx.app).get('/plan?view=calendar').expect(200);
  assert.match(page.text, /需修复/);
  assert.doesNotMatch(page.text, /href="\/edit\/|data-calendar-form/);
});

test('只读模式可浏览计划但拒绝任务与月历备注写入', async t => {
  const ctx = await setup(t, { readOnly: true });
  await writeNote(ctx.config.notesDir, 'readonly.md', { body: '- [ ] 只读任务' });
  await ctx.indexer.scan();

  await request(ctx.app).get('/plan').expect(200);
  await request(ctx.app).post('/plan/notes').send({ date: TODAY, text: '不应写入' }).expect(403);
  await request(ctx.app).post('/tasks/update').send({}).expect(403);
});

test('计划页记住上次的视图：直接打开 /plan 时沿用，显式参数优先', async t => {
  const ctx = await setup(t);
  const first = await request(ctx.app).get('/plan?view=calendar').expect(200);
  const cookie = first.headers['set-cookie'].find(value => value.startsWith('plan_view='));
  assert.match(cookie, /plan_view=calendar/);
  assert.match(cookie, /HttpOnly/);
  const again = await request(ctx.app).get('/plan').set('Cookie', 'plan_view=calendar').expect(200);
  assert.match(again.text, /data-plan-view="calendar"/);
  const explicit = await request(ctx.app).get('/plan?view=list&filter=undated').set('Cookie', 'plan_view=calendar').expect(200);
  assert.match(explicit.text, /data-plan-view="list"/);
});

test('未闭围栏内的快速添加仍可索引，保留原文且只用有效日期排期', async t => {
  const { app, config, db } = await setup(t);
  const prefix = '\uFEFF---\r\ntitle: 备注\r\n---\r\n';
  const body = '记录  \r\n\r\n```python\r\nprint(1)  ';
  const file = 'calendar/' + TODAY + '.md';
  await writeNote(config.notesDir, file, { raw: prefix + body });
  await request(app).post('/plan/tasks').set('Accept', 'application/json').send({ text: '复核 @2026-02-31', due: TODAY }).expect(200);
  assert.equal((await readNote(config.notesDir, file)).raw, prefix + '- [ ] 复核 @2026-02-31 @' + TODAY + '\r\n\r\n' + body);
  assert.deepEqual(db.listTasks().map(t => [t.title, t.due]), [['复核 @2026-02-31', TODAY]]);
});

test('今日页开着跨过午夜：快速添加的待办记在提交那天，不是打开页面那天', async t => {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-plan-'));
  const config = loadConfig({ vaultDir, dbPath: ':memory:', syncEnabled: false });
  await fs.mkdir(config.notesDir, { recursive: true });
  const db = openDatabase(':memory:');
  const indexer = createIndexer({ db, vaultDir: config.notesDir });
  let clock = new Date(2026, 9, 24, 23, 50);
  const app = createApp(config, { db, indexer, search: createSearch(db), now: () => clock });
  t.after(async () => {
    db.close();
    await fs.rm(vaultDir, { recursive: true, force: true });
  });

  const page = (await request(app).get('/').expect(200)).text;
  const form = page.match(/<form class="plan-quick-add[^>]*>([\s\S]*?)<\/form>/)[1];
  const fields = Object.fromEntries([...form.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(match => [match[1], match[2]]));

  clock = new Date(2026, 9, 25, 8, 0);
  await request(app).post('/plan/tasks').type('form').send({ ...fields, text: '早上要做的事' }).expect(302);
  assert.deepEqual(db.listTasks().map(task => [task.title, task.due, task.path]), [['早上要做的事', '2026-10-25', 'calendar/2026-10-25.md']]);
});

test('计划页显式选的日期照旧按所选的写', async t => {
  const { app, db } = await setup(t);
  await request(app).post('/plan/tasks').type('form').send({ text: '下周的事', due: '2026-10-31', returnTo: '/plan?view=list' }).expect(302);
  assert.deepEqual(db.listTasks().map(task => [task.title, task.due]), [['下周的事', '2026-10-31']]);
});

test('月历只发送选中日备注，标记跟随外部改写和删除，始终读取最新保存凭据', async t => {
  const { app, config } = await setup(t);
  const dir = path.join(config.notesDir, 'calendar');
  await fs.mkdir(dir, { recursive: true });
  const file = day => path.join(dir, '2026-10-' + day + '.md');
  const write = (day, text) => fs.writeFile(file(day), text);
  const month = async () => (await request(app).get('/plan?view=calendar&date=' + TODAY).expect(200)).text;
  const marked = html => [...html.matchAll(/aria-label="2026-10-(\d\d)，有备注/g)].map(match => match[1]);
  await write(23, '邻日正文不应出现在月历里');
  await write(24, '当天的正文');
  await write(25, '---\ntitle: 仅有标题\n---\n  \n');
  await write(26, '---\ntitle: [\n---\n');
  await write(27, ' \n\t');
  const first = await month();
  assert.deepEqual(marked(first), ['23', '24', '26']);
  assert.match(first, /当天的正文/);
  assert.doesNotMatch(first, /邻日正文不应出现在月历里|仅有标题/);
  await fs.rm(file(23));
  await write(24, '修改的正文');
  await write(25, '新增的正文');
  await write(26, '\n');
  const next = await month();
  assert.deepEqual(marked(next), ['24', '25']);
  assert.match(next, /修改的正文/);
  assert.doesNotMatch(next, /新增的正文|当天的正文/);
  const note = await readNote(config.notesDir, 'calendar/' + TODAY + '.md');
  assert.equal(next.match(/name="expectedHash" value="([^"]+)"/)[1], note.hash);
  assert.ok(!first.includes(note.hash));
});

test('慢读取跨过时间戳保护期，仍会复查同一时间刻度内改写的邻日备注，稳定后才复用标记', async t => {
  const { app, config } = await setup(t);
  const file = path.join(config.notesDir, 'calendar', '2026-10-23.md');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, 'a');
  const { lstat, open } = fs;
  const stamp = await lstat(file, { bigint: true });
  let now = Number(stamp.ctimeNs / 1000000n);
  let reads = 0;
  t.mock.method(Date, 'now', () => now);
  // 模拟时间戳只有秒级精度的卷。外部等长改写没有改变文件签名。
  t.mock.method(fs, 'lstat', async (name, options) => name === file && options?.bigint ? stamp : lstat(name, options));
  t.mock.method(fs, 'open', async (name, ...args) => {
    const handle = await open(name, ...args);
    if (name === file && ++reads === 1) {
      const readFile = handle.readFile.bind(handle);
      handle.readFile = async (...params) => {
        const content = await readFile(...params);
        await fs.writeFile(file, ' ');
        now += 3000;
        return content;
      };
    }
    return handle;
  });
  const month = async () => (await request(app).get('/plan?view=calendar&date=' + TODAY).expect(200)).text;
  assert.match(await month(), /2026-10-23，有备注/);
  assert.doesNotMatch(await month(), /2026-10-23，有备注/);
  assert.doesNotMatch(await month(), /2026-10-23，有备注/);
  assert.equal(reads, 2);
});

test('月历只取选中六周的未完成待办，含首尾两日，顺序、来源及未排期数量与全量筛选一致', async t => {
  const { config, db, indexer, app } = await setup(t);
  const from = '2026-11-30', to = '2027-01-10';
  for (const name of ['b', 'a']) {
    await writeNote(config.notesDir, name + '.md', { body: [
      '- [ ] 更早 @2026-11-29', '- [ ] 首日 @' + from, '- [ ] 同日第二项 @' + from, '- [ ] 末日 @' + to,
      '- [ ] 更晚 @2027-01-11', '- [ ] 待安排', '- [x] 已完成', '- [x] 已完成的首日事项 @' + from
    ].join('\n') });
  }
  await indexer.scan();
  const rows = db.listTasks().filter(task => task.due >= from && task.due <= to);
  assert.equal(rows.length, 6);
  assert.deepEqual(db.listCalendarTasks(from, to), { rows, undatedCount: 2 });
  const html = (await request(app).get('/plan?view=calendar&month=2026-12&date=' + from).expect(200)).text;
  assert.match(html, /另有 2 项未安排日期/);
  assert.match(html, /2026-11-30，4 个截止事项/);
  assert.match(html, /2027-01-10，2 个截止事项/);
  assert.doesNotMatch(html, /已完成的首日事项|更早|更晚/);
});

test('首尾年份的六周网格跨出四位年份时，仍能选中当月日期并看到待办和项目', async t => {
  const { config, app, indexer } = await setup(t);
  const dates = ['1000-01-01', '1000-01-23', '9999-12-01', '9999-12-31'];
  await writeNote(config.notesDir, 'work.md', {
    body: dates.map(date => `- [ ] 任务${date} @${date}`).join('\n')
  });
  for (const date of dates) {
    await writeNote(config.notesDir, `experiments/${date}.md`, {
      data: { title: '项目' + date, deadline: date, status: 'running' }, body: '项目正文'
    });
  }
  await indexer.scan();
  for (const date of dates) {
    const { text } = await request(app).get('/plan?view=calendar&date=' + date).expect(200);
    assert.equal(text.match(/class="calday[ "]/g).length, 42);
    const days = [...text.matchAll(/data-calendar-day="([^"]+)"/g)].map(match => match[1]);
    assert.equal(days.length, date.startsWith('1000') ? 40 : 33);
    assert.ok(days.every(day => /^\d{4}-\d{2}-\d{2}$/.test(day)));
    assert.ok(text.includes(`aria-label="${date}，2 个截止事项" aria-current="date"`), date);
    const detail = text.slice(text.indexOf('<aside class="plan-day-detail'));
    assert.ok(detail.includes('任务' + date), date);
    assert.ok(detail.includes('项目' + date), date);
    assert.ok(detail.includes(`name="date" value="${date}"`), date);
  }
});

test('仅支持 listTasks 的数据库也能读取月历的未完成待办和未排期数量', async t => {
  const ctx = await setup(t);
  await seedTasks(ctx);
  const db = { ...ctx.db, listCalendarTasks: undefined };
  const app = createApp(ctx.config, { db, indexer: ctx.indexer, now: () => NOW });
  const route = '/plan?view=calendar&date=' + TODAY;
  const expected = (await request(ctx.app).get(route).expect(200)).text;
  const actual = (await request(app).get(route).expect(200)).text;
  assert.equal(actual, expected);
  assert.match(actual, /另有 1 项未安排日期/);
  assert.doesNotMatch(actual, /已完成的任务/);
});
