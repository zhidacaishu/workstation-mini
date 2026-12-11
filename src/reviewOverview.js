const { Rating, State, compareEvents } = require('./review');
const { toLocalDate } = require('./templates');
const { addDays, parseDate, weekdayOf } = require('./dates');

/**
 * 今日页的「复习记录」和「接下来 7 天」。
 *
 * 只做计算，不读文件：复习事件（已去掉撤销）、卡片和重放出的状态由复习服务传进来。
 * 日期一律按本机时区落到 YYYY-MM-DD，和今日页、计划页的「今天」一致。
 */
const HEATMAP_WEEKS = 26;
const RECENT_DAYS = 30;
const FORECAST_DAYS = 7;
// 「当天第一次复习」不到这么多次时不给记住率：样本太少，一两张卡就能让比例大起大落。
const MIN_RETENTION_SAMPLE = 20;
const HEAT_LEVELS = 4;

function localDateOf(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : toLocalDate(date);
}

function monthDay(date) {
  return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;
}

/**
 * 非零日的第 90 百分位（最近秩）。颜色按它分档，而不是按最大值：
 * 偶尔一天复习得特别多，不会把其余日子都压成最浅的一档。
 */
function heatScale(counts) {
  if (!counts.length) return 1;
  const sorted = [...counts].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.9) - 1)];
}

function heatLevel(count, scale) {
  if (!count) return 0;
  return Math.min(HEAT_LEVELS, Math.max(1, Math.ceil((HEAT_LEVELS * count) / scale)));
}

function buildReviewOverview({
  events = [],
  cards = [],
  states = new Map(),
  today,
  weeks = HEATMAP_WEEKS,
  recentDays = RECENT_DAYS,
  forecastDays = FORECAST_DAYS
} = {}) {
  // 热力图按周排，一列一周、周一在上；最后一列是本周，今天之后的格子留空。
  const mondayOffset = (parseDate(today).getDay() + 6) % 7;
  const start = addDays(today, -mondayOffset - 7 * (weeks - 1));
  const recentStart = addDays(today, -(recentDays - 1));
  const windowStart = recentStart < start ? recentStart : start;

  // 每张卡最早的一次复习是新卡第一次学习，不算「记没记住」。
  const firstEver = new Map();
  // 日期 → 当天复习过的卡（同一张卡一天复习几次只算一张）；（卡, 日期）→ 当天第一次复习。
  const cardsByDay = new Map();
  const firstOfDay = new Map();
  for (const event of [...events].sort(compareEvents)) {
    const date = localDateOf(event.ts);
    if (!date) continue;
    if (!firstEver.has(event.cardId)) firstEver.set(event.cardId, event);
    if (date < windowStart || date > today) continue;
    let day = cardsByDay.get(date);
    if (!day) cardsByDay.set(date, (day = new Set()));
    day.add(event.cardId);
    const key = `${event.cardId}\n${date}`;
    if (!firstOfDay.has(key)) firstOfDay.set(key, event);
  }
  const countOn = date => cardsByDay.get(date)?.size || 0;

  const nonZero = [];
  for (let date = start; date <= today; date = addDays(date, 1)) {
    const count = countOn(date);
    if (count) nonZero.push(count);
  }
  const scale = heatScale(nonZero);
  const columns = [];
  for (let week = 0; week < weeks; week += 1) {
    const days = [];
    for (let day = 0; day < 7; day += 1) {
      const date = addDays(start, week * 7 + day);
      if (date > today) {
        days.push({ date, future: true });
        continue;
      }
      const count = countOn(date);
      const dayLabel = `${monthDay(date)} ${weekdayOf(date)}`;
      days.push({
        date,
        count,
        level: heatLevel(count, scale),
        dayLabel,
        label: `${dayLabel}：${count ? `复习 ${count} 张` : '没有复习'}`
      });
    }
    columns.push({ start: days[0].date, days, month: '' });
  }
  // 月份标在这个月的第一列上方。第一列和下一个月份挨得太近（不到 3 列）时只留后者，免得两个字叠在一起。
  const monthStarts = [];
  columns.forEach((column, index) => {
    const month = column.start.slice(0, 7);
    if (index === 0 || month !== columns[index - 1].start.slice(0, 7)) monthStarts.push({ index, month });
  });
  if (monthStarts.length > 1 && monthStarts[1].index - monthStarts[0].index < 3) monthStarts.shift();
  for (const { index, month } of monthStarts) columns[index].month = `${Number(month.slice(5, 7))}月`;

  let activeDays = 0;
  for (let date = recentStart; date <= today; date = addDays(date, 1)) {
    if (countOn(date)) activeDays += 1;
  }
  // 记住率：近 30 天里每张卡每天的第一次复习，答的不是「忘了」就算记得；新卡第一次学习不算。
  let sample = 0;
  let recalled = 0;
  for (const event of firstOfDay.values()) {
    if (localDateOf(event.ts) < recentStart || firstEver.get(event.cardId) === event) continue;
    sample += 1;
    if (event.rating !== Rating.Again) recalled += 1;
  }

  // 接下来几天每天到期多少张：从明天算起，今天的量在「今天需要处理」里已经有了。
  const lastDay = addDays(today, forecastDays);
  const dueByDay = new Map();
  let activeCards = 0;
  for (const card of cards) {
    if (card.suspended) continue;
    activeCards += 1;
    const state = states.get(card.id);
    if (!state || state.state === State.New) continue;
    const date = localDateOf(state.due);
    if (!date || date <= today || date > lastDay) continue;
    dueByDay.set(date, (dueByDay.get(date) || 0) + 1);
  }
  const forecast = [];
  for (let offset = 1; offset <= forecastDays; offset += 1) {
    const date = addDays(today, offset);
    forecast.push({ date, due: dueByDay.get(date) || 0, label: offset === 1 ? '明天' : weekdayOf(date) });
  }

  return {
    hasHistory: firstEver.size > 0,
    hasCards: activeCards > 0,
    heatmap: { start, today, scale, columns },
    recent: {
      days: recentDays,
      activeDays,
      todayCards: countOn(today),
      retention: sample >= MIN_RETENTION_SAMPLE ? { rate: recalled / sample, sample } : { rate: null, sample },
      minSample: MIN_RETENTION_SAMPLE
    },
    forecast
  };
}

module.exports = { buildReviewOverview, HEATMAP_WEEKS, RECENT_DAYS, FORECAST_DAYS, MIN_RETENTION_SAMPLE };
