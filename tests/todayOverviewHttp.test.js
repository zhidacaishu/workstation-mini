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
const { loadAllCards } = require('../src/cards');

// 2026-12-11 周五下午，本机时区。
const FIXED_NOW = new Date(2026, 11, 11, 14, 30);

function at(date, hour = 9) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day, hour).toISOString();
}

async function setup({ cards = {}, notes = {}, reviews = [] } = {}) {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-today-overview-'));
  const notesDir = path.join(vaultDir, 'notes');
  for (const dir of [notesDir, path.join(vaultDir, 'cards'), path.join(vaultDir, 'reviews')]) {
    await fs.mkdir(dir, { recursive: true });
  }
  for (const [name, content] of Object.entries(cards)) {
    await fs.writeFile(path.join(vaultDir, 'cards', name), content, 'utf8');
  }
  for (const [name, content] of Object.entries(notes)) {
    await fs.mkdir(path.dirname(path.join(notesDir, name)), { recursive: true });
    await fs.writeFile(path.join(notesDir, name), content, 'utf8');
  }
  if (reviews.length) {
    const ids = (await loadAllCards(vaultDir)).map(card => card.id);
    const lines = reviews.map(([index, date, rating], line) => JSON.stringify({
      card_id: ids[index], card_id_version: 2, rating, ts: at(date), elapsed_ms: 3000, event_id: `seed-${line}`
    }));
    await fs.writeFile(path.join(vaultDir, 'reviews', '2026-12-desktop.jsonl'), lines.join('\n') + '\n', 'utf8');
  }

  const config = loadConfig({ vaultDir, dbPath: ':memory:', readOnly: false, device: 'desktop' });
  const db = openDatabase(':memory:');
  const indexer = createIndexer({ db, vaultDir: notesDir });
  await indexer.scan();
  const search = createSearch(db);
  const app = createApp(config, { db, indexer, search, now: () => FIXED_NOW });
  return {
    app,
    async cleanup() {
      db.close();
      await fs.rm(vaultDir, { recursive: true, force: true });
    }
  };
}

const DECK = ['---', 'deck: 测试', '---', '', '## 问题一', '', '答案一', '', '## 问题二', '', '答案二', '', '## 问题三', '', '答案三', ''].join('\n');

test('今日页：复习过就显示复习记录热力图和近 30 天概况，接下来 7 天挂上各天截止的待办和项目', async () => {
  const ctx = await setup({
    cards: { 'deck.md': DECK },
    reviews: [[0, '2026-12-10', 3], [0, '2026-12-11', 3], [1, '2026-12-01', 1]],
    notes: {
      'plan/todo.md': '# 待办\n\n- [ ] 提交中期报告 @2026-12-12\n- [ ] <script>alert(1)</script> @2026-12-13\n- [ ] 已经逾期的事 @2026-12-01\n',
      'experiments/exp-1.md': '---\nstatus: running\ndeadline: 2026-12-14\n---\n\n# 消融实验\n'
    }
  });
  try {
    const html = (await request(ctx.app).get('/').expect(200)).text;

    assert.match(html, /class="desk-activity"/);
    assert.equal((html.match(/class="heat-cell/g) || []).length, 26 * 7, '26 周 × 7 天，今天之后的格子留空但占位');
    const tabStops = html.match(/<td class="heat-cell"[^>]*tabindex="0"[^>]*>/g) || [];
    assert.equal(tabStops.length, 1, '整张热力图只有一个 Tab 位');
    assert.match(tabStops[0], /data-day="12月11日 周五"/, 'Tab 位落在今天');
    assert.match(html, /<span class="visually-hidden">12月10日 周四：复习 1 张<\/span>/, '每格的日期和张数写给读屏软件');
    assert.match(html, /近 30 天复习<\/dt><dd>3<small>天<\/small>/);
    assert.match(html, /今天复习<\/dt><dd>1<small>张<\/small>/);
    assert.match(html, /有效复习 1 \/ 20，首次学习不计/, '只统计符合条件的复习样本');
    assert.equal((html.match(/\/static\/review-heatmap\.js/g) || []).length, 1);

    assert.match(html, /class="desk-forecast"/);
    const days = html.split('<li class="forecast-day">').slice(1);
    assert.equal(days.length, 7);
    assert.match(days[0], /明天<\/span><time datetime="2026-12-12">/);
    assert.match(days[0], /<span class="visually-hidden">待办，截止：<\/span>提交中期报告<\/a>/, '「截止」只写给读屏软件');
    assert.match(days[1], /<time datetime="2026-12-13">/);
    assert.match(days[1], /截止：<\/span>&lt;script&gt;alert\(1\)&lt;\/script&gt;/, '截止事项的标题按文本显示');
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/, '截止事项的标题要转义');
    assert.match(days[2], /<time datetime="2026-12-14">[\s\S]*截止：<\/span>消融实验/);
    assert.doesNotMatch(html.slice(html.indexOf('desk-forecast')), /已经逾期的事/, '逾期的不在接下来 7 天里');
  } finally {
    await ctx.cleanup();
  }
});

test('更多截止事项直达对应日期的月历，显示当天全部项目及待办', async t => {
  const notes = { 'todo.md': '- [ ] 复核数据 @2026-12-13\n' };
  for (const name of ['样本分析', '频谱对照', '材料测量']) {
    notes['experiments/' + name + '.md'] = '---\ntitle: ' + name + '\nstatus: running\ndeadline: 2026-12-13\n---\n';
  }
  const ctx = await setup({ notes });
  t.after(ctx.cleanup);
  const html = (await request(ctx.app).get('/').expect(200)).text;
  const href = html.match(/href="([^"]+)">还有 2 项</)[1].replaceAll('&amp;', '&');
  const calendar = (await request(ctx.app).get(href).expect(200)).text;
  assert.match(calendar, /data-calendar-day="2026-12-13"[^>]*aria-current="date"/);
  const detail = calendar.slice(calendar.indexOf('class="plan-day-detail'));
  for (const name of ['样本分析', '频谱对照', '材料测量', '复核数据']) assert.ok(detail.includes(name), name);
});

test('今日页：有卡片但还没复习过只显示接下来 7 天；什么都没有时两块都不出现', async () => {
  const fresh = await setup({ cards: { 'deck.md': DECK } });
  try {
    const html = (await request(fresh.app).get('/').expect(200)).text;
    assert.doesNotMatch(html, /desk-activity/);
    assert.doesNotMatch(html, /review-heatmap\.js/);
    assert.match(html, /class="desk-forecast"/);
    assert.equal((html.match(/<span class="forecast-count visually-hidden">到期复习 0 张<\/span>/g) || []).length, 7, '0 张只念给读屏软件');
    assert.doesNotMatch(html, /class="forecast-bar"/, '没有到期的日子不画条形');
  } finally {
    await fresh.cleanup();
  }

  const empty = await setup();
  try {
    const html = (await request(empty.app).get('/').expect(200)).text;
    assert.doesNotMatch(html, /desk-activity/);
    assert.doesNotMatch(html, /desk-forecast/);
    assert.doesNotMatch(html, /review-heatmap\.js/);
  } finally {
    await empty.cleanup();
  }
});
