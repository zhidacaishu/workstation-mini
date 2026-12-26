const test = require('node:test');
const assert = require('node:assert/strict');

const { buildReviewOverview, MIN_RETENTION_SAMPLE } = require('../src/reviewOverview');
const { State } = require('../src/review');

// 2026-12-11 是周五；26 周的热力图从 2026-06-15（周一）排到本周日 12-13。
const TODAY = '2026-12-11';
let line = 0;

/** 本机时区的某天某时，转成日志里的 ISO 时间。 */
function at(date, hour = 9, minute = 0) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day, hour, minute).toISOString();
}

function review(cardId, date, rating = 3, minute = 0) {
  line += 1;
  return { cardId, rating, ts: at(date, 9, minute), source: '2026-12-pc.jsonl', line };
}

function dayOf(overview, date) {
  for (const column of overview.heatmap.columns) {
    const found = column.days.find(day => day.date === date);
    if (found) return found;
  }
  return null;
}

test('交错的设备日志只取当天第一次评分，微秒、来源和行号仍能打破平局', () => {
  const events = [];
  for (let i = 0; i < MIN_RETENTION_SAMPLE; i++) {
    const cardId = '组\n' + i;
    const same = review(cardId, TODAY, 3);
    const earlier = { ...same, rating: 1 };
    if (i % 3 === 0) same.ts = same.ts.replace('000Z', '000001Z');
    else if (i % 3 === 1) earlier.source = '2026-12-a.jsonl';
    else earlier.line--;
    events.push(same, earlier, review(cardId, '2024-01-01'));
  }
  // 只在今天第一次学习的新卡，即使一天多次也不计入记住率。
  events.push(review('新', TODAY, 1), review('新', TODAY, 3, 1));
  const recent = buildReviewOverview({ events, today: TODAY }).recent;
  assert.deepEqual(recent.retention, { rate: 0, sample: MIN_RETENTION_SAMPLE });
  assert.equal(recent.todayCards, MIN_RETENTION_SAMPLE + 1);
  assert.deepEqual(buildReviewOverview({ events: events.toReversed(), today: TODAY }).recent, recent);
});

test('热力图按本机日期、周一在上排 26 周，同一张卡一天只算一次，今天之后的格子留空', () => {
  const overview = buildReviewOverview({
    today: TODAY,
    events: [
      review('a', '2026-12-10', 1, 0),
      review('a', '2026-12-10', 3, 5),
      review('b', '2026-12-10', 3, 6),
      review('a', '2026-12-11', 3, 1),
      review('z', '2026-06-14', 3)
    ]
  });
  const { heatmap } = overview;
  assert.equal(overview.hasHistory, true);
  assert.equal(heatmap.start, '2026-06-15');
  assert.equal(heatmap.columns.length, 26);
  assert.ok(heatmap.columns.every(column => column.days.length === 7));
  assert.equal(heatmap.columns[0].days[0].date, '2026-06-15', '每列从周一开始');
  assert.equal(heatmap.columns[25].days[0].date, '2026-12-07');
  assert.equal(dayOf(overview, '2026-12-10').count, 2, '同一张卡当天复习两次只算一张');
  assert.equal(dayOf(overview, '2026-12-10').label, '12月10日 周四：复习 2 张');
  assert.equal(dayOf(overview, '2026-12-11').count, 1);
  assert.equal(dayOf(overview, '2026-12-09').label, '12月9日 周三：没有复习');
  assert.deepEqual(heatmap.columns[25].days.slice(5).map(day => [day.date, day.future]), [['2026-12-12', true], ['2026-12-13', true]]);
  assert.equal(dayOf(overview, '2026-06-14'), null, '窗口之前的复习不进热力图');
  assert.deepEqual(
    heatmap.columns.map((column, index) => [index, column.month]).filter(([, month]) => month),
    [[0, '6月'], [3, '7月'], [7, '8月'], [12, '9月'], [16, '10月'], [20, '11月'], [25, '12月']]
  );
});

test('颜色按非零日的第 90 百分位分四档，偶尔一天复习得特别多不会把其余日子压成最浅', () => {
  const events = [];
  const days = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'];
  for (const date of days) for (let i = 0; i < 4; i += 1) events.push(review(`card-${i}`, date, 3, i));
  for (let i = 0; i < 40; i += 1) events.push(review(`burst-${i}`, '2026-12-08', 3, i));
  events.push(review('single', '2026-12-09'));
  events.push(review('pair-1', '2026-12-10'), review('pair-2', '2026-12-10', 3, 1));
  const overview = buildReviewOverview({ today: TODAY, events });
  assert.equal(overview.heatmap.scale, 4);
  assert.equal(dayOf(overview, '2026-12-01').level, 4, '平常的量是最深一档');
  assert.equal(dayOf(overview, '2026-12-08').level, 4, '特别多的一天封顶在最深一档');
  assert.equal(dayOf(overview, '2026-12-09').level, 1);
  assert.equal(dayOf(overview, '2026-12-10').level, 2);
  assert.equal(dayOf(overview, '2026-12-06').level, 0, '没复习的日子是 0 档');
});

test('近 30 天概况：复习天数、今天复习张数，记住率只看每张卡每天第一次复习且不含新卡第一次学习', () => {
  const few = buildReviewOverview({
    today: TODAY,
    events: [
      review('x', '2026-11-01'),
      review('x', '2026-12-01', 1, 0),
      review('x', '2026-12-01', 3, 10),
      review('y', '2026-12-02'),
      review('y', '2026-12-05'),
      review('y', '2026-12-11'),
      review('w', '2026-11-11')
    ]
  });
  assert.equal(few.recent.days, 30);
  assert.equal(few.recent.activeDays, 4, '12-01、12-02、12-05、12-11；11-11 在 30 天之外');
  assert.equal(few.recent.todayCards, 1);
  assert.deepEqual(few.recent.retention, { rate: null, sample: 3 }, '样本太少时不给比例');

  const events = [];
  for (let i = 0; i < MIN_RETENTION_SAMPLE; i += 1) {
    events.push(review(`card-${i}`, '2026-10-20'));
    events.push(review(`card-${i}`, '2026-12-09', i < 16 ? 3 : 1, i));
    events.push(review(`card-${i}`, '2026-12-09', 3, 30 + i));
  }
  const enough = buildReviewOverview({ today: TODAY, events });
  assert.deepEqual(enough.recent.retention, { rate: 0.8, sample: MIN_RETENTION_SAMPLE });
});

test('接下来 7 天从明天算起，只数到期的已学卡片，不算暂停卡、新卡、已逾期和 7 天以外的', () => {
  const cards = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({ id, suspended: id === 'b' }));
  const states = new Map([
    ['a', { state: State.Review, due: at('2026-12-12', 10) }],
    ['b', { state: State.Review, due: at('2026-12-12', 10) }],
    ['c', { state: State.New, due: at('2026-12-12', 10) }],
    ['d', { state: State.Review, due: at('2026-12-18', 23, 30) }],
    ['e', { state: State.Review, due: at('2026-12-19', 0, 30) }],
    ['f', { state: State.Relearning, due: at('2026-12-10', 8) }]
  ]);
  const overview = buildReviewOverview({ today: TODAY, cards, states });
  assert.equal(overview.hasHistory, false);
  assert.equal(overview.hasCards, true);
  assert.deepEqual(overview.forecast.map(day => [day.date, day.label, day.due]), [
    ['2026-12-12', '明天', 1],
    ['2026-12-13', '周日', 0],
    ['2026-12-14', '周一', 0],
    ['2026-12-15', '周二', 0],
    ['2026-12-16', '周三', 0],
    ['2026-12-17', '周四', 0],
    ['2026-12-18', '周五', 1]
  ]);
  assert.equal(buildReviewOverview({ today: TODAY, cards: [{ id: 'b', suspended: true }] }).hasCards, false);
});
