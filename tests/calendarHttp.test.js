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

async function setup(t, { readOnly = false } = {}) {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-calendar-'));
  const config = loadConfig({ vaultDir, dbPath: ':memory:', syncEnabled: false, readOnly });
  await fs.mkdir(config.notesDir, { recursive: true });
  const db = openDatabase(':memory:');
  const indexer = createIndexer({ db, vaultDir: config.notesDir });
  const app = createApp(config, {
    db, indexer, search: createSearch(db), now: () => new Date(2026, 9, 24, 9)
  });
  t.after(async () => {
    db.close();
    await fs.rm(vaultDir, { recursive: true, force: true });
  });
  return { app, config, db, indexer };
}

function save(app, date, text, expectedHash = '') {
  return request(app).post('/calendar/notes').set('Accept', 'application/json')
    .send({ date, text, expectedHash });
}

test('按天新增、修改和清空备注，月历与搜索同步更新', async t => {
  const { app, config, db } = await setup(t);
  const created = await save(app, '2026-10-24', '组会准备\n整理实验结果 <draft>').expect(200);
  const note = await readNote(config.notesDir, 'calendar/2026-10-24.md');
  assert.equal(note.body.trim(), '组会准备\n整理实验结果 <draft>');
  const calendar = await request(app).get('/calendar').expect(200);
  assert.match(calendar.text, /2026 年 10 月/);
  assert.match(calendar.text, /整理实验结果 &lt;draft&gt;/);
  const search = await request(app).get('/api/search?q=组会准备').expect(200);
  assert.ok(search.body.results.some(item => item.path === note.path));

  const updated = await save(app, '2026-10-24', '组会材料已整理', created.body.hash).expect(200);
  assert.equal((await readNote(config.notesDir, note.path)).body, '组会材料已整理');
  await save(app, '2026-10-24', '', updated.body.hash).expect(200);
  await assert.rejects(fs.readFile(path.join(config.notesDir, note.path)), { code: 'ENOENT' });
  assert.equal(db.getNote(note.path), undefined);
  await save(app, '2026-10-24', '重新记录').expect(200);
});

test('跨年翻月展示外部 Markdown 备注和截止事项，并保护外部编辑', async t => {
  const { app, config, indexer } = await setup(t);
  const notePath = 'calendar/2027-01-02.md';
  const note = await writeNote(config.notesDir, notePath, {
    data: { title: '新年计划', tags: ['计划'] }, body: '外部编辑器写的备注'
  });
  await writeNote(config.notesDir, 'research/next.md', {
    body: '# 研究任务\n\n- [ ] 提交实验报告 @2027-01-02\n'
  });
  await indexer.scan();
  const page = await request(app).get('/calendar?month=2027-01&date=2027-01-02').expect(200);
  assert.match(page.text, /month=2026-12/);
  assert.match(page.text, /month=2027-02/);
  assert.match(page.text, /外部编辑器写的备注/);
  assert.match(page.text, /提交实验报告/);
  assert.match(page.text, /name="date" value="2027-01-02"/);

  const edited = await writeNote(config.notesDir, notePath, { data: note.data, body: '外部的新版本' });
  await save(app, '2027-01-02', '过期页面的内容', note.hash).expect(409);
  assert.equal((await readNote(config.notesDir, notePath)).hash, edited.hash);
  await save(app, '2027-01-02', '合并后的备注', edited.hash).expect(200);
  assert.deepEqual((await readNote(config.notesDir, notePath)).tags, ['计划']);
});

test('计划排除不存在的项目期限，项目页、看板和今日页都提示原值', async t => {
  const { app, config, indexer } = await setup(t);
  await writeNote(config.notesDir, 'experiments/invalid.md', {
    raw: '---\ntitle: 实验排期\nstatus: running\ndeadline: "2026-02-31"\n---\n'
  });
  await indexer.scan();
  const plan = await request(app).get('/plan?filter=deadlines').expect(200);
  assert.doesNotMatch(plan.text, /2026-02-31|实验排期/);
  for (const url of ['/note/experiments/invalid.md', '/board/experiment', '/']) {
    const page = await request(app).get(url).expect(200);
    assert.match(page.text, /title="请使用有效日期（YYYY-MM-DD）">期限日期无效：2026-02-31<\/span>/, url);
    assert.doesNotMatch(page.text, /datetime="2026-02-31"|截止 2\/31/, url);
  }
});

test('只读模式可浏览备注，无法保存修改', async t => {
  const { app, config } = await setup(t, { readOnly: true });
  await writeNote(config.notesDir, 'calendar/2026-10-24.md', { body: '今天的备忘' });
  const page = await request(app).get('/calendar').expect(200);
  assert.match(page.text, /今天的备忘/);
  assert.doesNotMatch(page.text, /data-calendar-form/);
  await save(app, '2026-10-24', '更改').expect(403);
});

test('清空月历时一并清理空属性区和仅带引号默认标题的文件', async t => {
  const { app, config, db } = await setup(t);
  const date = '2026-10-24';
  const file = 'calendar/' + date + '.md';
  for (const fields of ['', 'title: "2026-10-24 月历备注"\n', "title: '2026-10-24 月历备注'\n"]) {
    const before = await writeNote(config.notesDir, file, { raw: '---\n' + fields + '---\n旧内容' });
    await save(app, date, '', before.hash).expect(200);
    await assert.rejects(fs.readFile(path.join(config.notesDir, file)), { code: 'ENOENT' });
    assert.equal(db.getNote(file), undefined);
  }
});

test('清空月历只移除正文，保留自定义标题、字段和注释，仍可按新版本继续保存', async t => {
  const { app, config, db } = await setup(t);
  const date = '2026-10-24';
  const file = 'calendar/' + date + '.md';
  for (const fields of ['title: 设备交接', 'title: 2026-10-24 月历备注\r\nowner: 设备组', '# 请保留\r\ntitle: 2026-10-24 月历备注']) {
    const prefix = '---\r\n' + fields + '\r\n---\r\n';
    const before = await writeNote(config.notesDir, file, { raw: prefix + '- [ ] 临时提醒' });
    const cleared = await save(app, date, '', before.hash).expect(200);
    const note = await readNote(config.notesDir, file);
    assert.equal(note.raw, prefix);
    assert.equal(cleared.body.hash, note.hash);
    assert.equal(db.getNote(file).hash, note.hash);
    await save(app, date, '冲突', before.hash).expect(409);
    await save(app, date, '下一条', note.hash).expect(200);
    assert.equal((await readNote(config.notesDir, file)).raw, prefix + '下一条');
  }
});

test('frontmatter 结尾无换行时保存月历备注不破坏 YAML 分隔符', async t => {
  const { app, config } = await setup(t);
  const notePath = 'calendar/2026-10-25.md';
  await fs.mkdir(path.join(config.notesDir, 'calendar'), { recursive: true });
  await fs.writeFile(path.join(config.notesDir, notePath), '---\ntitle: 2026-10-25 月历备注\n---');
  const existing = await readNote(config.notesDir, notePath);
  await save(app, '2026-10-25', '新备注内容', existing.hash).expect(200);
  const updated = await readNote(config.notesDir, notePath);
  assert.equal(updated.data.title, '2026-10-25 月历备注');
  assert.equal(updated.body, '新备注内容');
});

test('清空月历备注前外部编辑已写回时返回冲突，保留最新正文', async t => {
  const { app, config } = await setup(t);
  const date = '2026-10-24';
  const file = 'calendar/' + date + '.md';
  const target = path.join(config.notesDir, file);
  const original = await writeNote(config.notesDir, file, { raw: '原稿' });
  const open = fs.open;
  let edited = false;
  t.mock.method(fs, 'open', async (name, ...args) => {
    const handle = await open(name, ...args);
    if (name === target && !edited) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        edited = true;
        await fs.writeFile(target, '刚保存的外部版本');
      };
    }
    return handle;
  });
  await save(app, date, '', original.hash).expect(409);
  assert.equal(await fs.readFile(target, 'utf8'), '刚保存的外部版本');
});

test('异常项目期限只显示前 32 个字符，详情保留完整值', async t => {
  const { app, config, indexer } = await setup(t);
  const deadline = '错误数据'.repeat(30);
  await writeNote(config.notesDir, 'experiments/invalid.md', {
    data: { title: '实验排期', status: 'running', deadline }, body: '测试'
  });
  await indexer.scan();
  for (const url of ['/note/experiments/invalid.md', '/board/experiment', '/']) {
    const { text } = await request(app).get(url).expect(200);
    assert.ok(text.includes('title="' + deadline + ' · 请使用有效日期（YYYY-MM-DD）">期限日期无效：' + deadline.slice(0, 32) + '…</span>'), url);
  }
});
