const { toLocalDate } = require('./templates');
const { createReviewService } = require('./reviewService');
const { createItems } = require('./items');
const { sortTasks, summarize } = require('./tasks');
const { toDateString } = require('./viewHelpers');

// 已完成、已放弃的研究项目不再有截止压力：看板和阅读页都按非活跃处理，
// 计划页和月历也不该再把它们的期限标成逾期。
const INACTIVE_PROJECT = new Set(['done', 'abandoned']);
const UPCOMING_LIMIT = 3;

function createAggregator({ config, db, now = () => new Date(), review: shared }) {
  const review = shared || createReviewService({ vaultDir: config.vaultDir, device: config.device, now });
  const items = createItems({ db, notesDir: config.notesDir });

  /**
   * 有日期的事：进行中项目的截止日 + 未完成待办的截止日。
   * 调用方已经查过待办时传进来，同一个请求里不重复读整张表。
   */
  function datedEntries(today = toLocalDate(now()), { tasks = db.listTasks(), projects = items.list('experiment') } = {}) {
    const entries = [];
    for (const item of projects) {
      if (INACTIVE_PROJECT.has(item.status)) continue;
      const date = toDateString(item.data.deadline);
      if (!date) continue;
      entries.push({ date, label: item.title, detail: item.data.dataset ? String(item.data.dataset) : '研究项目', source: '研究项目', path: item.path, overdue: date < today });
    }
    for (const task of tasks) {
      if (!task.due || task.done) continue;
      entries.push({ date: task.due, label: task.title, detail: task.noteTitle, source: '待办', path: task.path, overdue: task.due < today });
    }
    return entries.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.label.localeCompare(b.label)));
  }

  function attention(projects = items.list('experiment')) {
    return {
      plannedProjects: projects.filter(item => item.status === 'planned'),
      runningExperiments: projects.filter(item => item.status === 'running')
    };
  }

  /**
   * 「接下来 7 天」每天挂上当天截止的待办和研究项目。复习服务缓存着概况，这里不改它，只做浅拷贝。
   */
  function withDeadlines(overview, today, tasks, projects) {
    const last = overview.forecast[overview.forecast.length - 1]?.date || today;
    const byDate = new Map();
    for (const entry of datedEntries(today, { tasks, projects })) {
      if (entry.date <= today || entry.date > last) continue;
      if (!byDate.has(entry.date)) byDate.set(entry.date, []);
      byDate.get(entry.date).push(entry);
    }
    return { ...overview, forecast: overview.forecast.map(day => ({ ...day, deadlines: byDate.get(day.date) || [] })) };
  }

  async function today() {
    const date = toLocalDate(now());
    const snapshot = review.readSnapshot ? await review.readSnapshot() : review;
    const reviewSummary = typeof snapshot.counts === 'function'
      ? await snapshot.counts()
      : await snapshot.queue({}).then(q => ({ due: q.due.length, fresh: q.fresh.length, total: q.cards.length }));
    const overview = typeof snapshot.overview === 'function' ? await snapshot.overview(date) : null;
    const last = overview?.forecast.at(-1)?.date || date;
    const selection = db.listTodayTasks?.(date, last, UPCOMING_LIMIT);
    const rows = selection?.rows ?? db.listTasks({ includeDone: true });
    const summary = summarize(rows, date);
    if (selection) {
      summary.total = selection.total;
      summary.open = selection.open;
      summary.done = selection.total - selection.open;
    }
    const allTasks = sortTasks(rows.filter(task => !task.done && task.due), date);
    const projects = items.list('experiment');
    return {
      date,
      weekday: new Intl.DateTimeFormat('zh-CN', { weekday: 'short' }).format(now()),
      review: { due: reviewSummary.due, fresh: reviewSummary.fresh, total: reviewSummary.total },
      // 「今天需要处理」只放逾期和今天到期的；都没有时才给出最近几条有截止日的，
      // 未排期的待办留在计划页，不冒充今天的事。
      tasks: {
        ...summary,
        dueNow: allTasks.filter(task => task.due <= date),
        upcoming: allTasks.filter(task => task.due > date).slice(0, UPCOMING_LIMIT)
      },
      attention: attention(projects),
      overview: overview && withDeadlines(overview, date, rows, projects)
    };
  }

  return { review, today, datedEntries, attention };
}

module.exports = { createAggregator };
