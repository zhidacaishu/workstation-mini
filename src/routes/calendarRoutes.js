const express = require('express');
const fsp = require('node:fs/promises');
const { ensureSafeTargetParent, toAbsolute } = require('../vault/paths');
const { fileStamp, mayShareTimestamp } = require('../vault/file-stamp');

const { createAggregator } = require('../aggregate');
const {
  addMonths, isValidDateString, isValidMonthString, monthGridDates, weekdayOf,
  WEEKDAYS_MONDAY_FIRST
} = require('../dates');
const { sortTasks, extractTasks, LINE_BREAK } = require('../tasks');
const { toLocalDate } = require('../templates');
const { readNote, writeNote, deleteNote } = require('../vault/note');
const { enqueueNote } = require('../vault/note-queue');
const { blockWhenReadOnly, httpError, writeHandler, setFlash } = require('./http');

const FILTERS = new Set(['all', 'overdue', 'today', 'undated', 'deadlines', 'done']);
const notePathFor = date => 'calendar/' + date + '.md';

// 只清理空属性区或默认标题。检查原文以免丢失 YAML 解析时忽略的注释。
function isDefaultHeader(prefix, title) {
  const header = prefix.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimEnd();
  if (!header) return true;
  const lines = header.split('\n').filter(line => !/^[ \t]*$/.test(line));
  if (lines[0] !== '---' || lines.at(-1) !== '---') return false;
  if (lines.length === 2) return true;
  if (lines.length !== 3) return false;
  const value = lines[1].match(/^title:[ \t]+(.*)$/)?.[1].trimEnd();
  return value === title || value === JSON.stringify(title) || value === "'" + title + "'";
}

async function readDay(notesDir, date) {
  try {
    return await readNote(notesDir, notePathFor(date), { tolerateInvalid: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function taskGroup(key, label, tasks = [], projects = []) {
  return { key, label, tasks, projects };
}

function planGroups({ filter, tasks, projects, today }) {
  const open = tasks.filter(task => !task.done);
  const done = tasks.filter(task => task.done);
  const overdue = open.filter(task => task.due && task.due < today);
  const dueToday = open.filter(task => task.due === today);
  const upcoming = open.filter(task => task.due && task.due > today);
  const undated = open.filter(task => !task.due);

  if (filter === 'overdue') return [taskGroup('overdue', '已逾期', sortTasks(overdue, today))];
  if (filter === 'today') return [taskGroup('today', '今天', sortTasks(dueToday, today))];
  if (filter === 'undated') return [taskGroup('undated', '未安排日期', sortTasks(undated, today))];
  if (filter === 'done') return [taskGroup('done', '已完成', sortTasks(done, today))];

  if (filter === 'deadlines') {
    const dated = new Map();
    const add = (date, type, entry) => {
      if (!dated.has(date)) dated.set(date, { tasks: [], projects: [] });
      dated.get(date)[type].push(entry);
    };
    for (const task of open) if (task.due) add(task.due, 'tasks', task);
    for (const project of projects) add(project.date, 'projects', project);
    return [...dated.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([date, entries]) => (
      taskGroup(date, `${date} ${weekdayOf(date)}`, sortTasks(entries.tasks, today), entries.projects)
    ));
  }

  return [
    taskGroup('overdue', '已逾期', sortTasks(overdue, today)),
    taskGroup('today', '今天', sortTasks(dueToday, today)),
    taskGroup('upcoming', '接下来', sortTasks(upcoming, today)),
    taskGroup('undated', '未安排日期', sortTasks(undated, today))
  ];
}

const PLAN_VIEWS = new Set(['list', 'calendar']);

function monthQuery(month) {
  if (isValidMonthString(month)) return 'month=' + month;
  // 9999 年可按日期访问。再往外没有合法日期，保留箭头位置并禁用它。
  return isValidDateString(month + '-01') ? 'date=' + month + '-01' : null;
}

function createCalendarRoutes({ config, db, indexer, now = () => new Date(), review }) {
  const router = express.Router();
  const aggregate = createAggregator({ config, db, now, review });

  // 只保留最近一屏的文件标记与有无备注。当天正文和保存用的 hash 始终重新读取。
  let markers = new Map();
  async function calendarNotes(dates, selected) {
    const markedDays = new Set();
    const next = new Map();
    let selectedNote = null;
    const { notesDir } = config;
    // 42 个日期共享同一父目录。先校验它，再检查各日的文件签名。正文读取仍走 readNote 的完整校验。
    try {
      await ensureSafeTargetParent(notesDir, toAbsolute(notesDir, notePathFor(selected)));
    } catch (error) {
      if (error.code === 'ENOENT') return { selectedNote, markedDays };
      throw error;
    }
    // 用开始读取的时间判断签名是否稳定，慢读取也可能跨过时间戳保护期。
    const readAt = Date.now();
    await Promise.all(dates.map(async date => {
      const path = toAbsolute(notesDir, notePathFor(date));
      let stats;
      try {
        stats = await fsp.lstat(path, { bigint: true });
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      const stamp = fileStamp(stats);
      let marker = markers.get(date);
      if (date === selected || !stats.isFile() || marker?.stamp !== stamp) {
        const note = await readDay(notesDir, date);
        if (!note) return;
        if (date === selected) selectedNote = note;
        marker = { stamp, marked: Boolean(note.parseError || note.body.trim()) };
      }
      if (marker.marked) markedDays.add(date);
      if (!mayShareTimestamp(stats, readAt)) next.set(date, marker);
    }));
    markers = next;
    return { selectedNote, markedDays };
  }

  function calendarTasks(from, to) {
    if (typeof db.listCalendarTasks === 'function') return db.listCalendarTasks(from, to);
    const tasks = db.listTasks().filter(task => !task.done);
    return {
      rows: tasks.filter(task => task.due >= from && task.due <= to),
      undatedCount: tasks.filter(task => !task.due).length
    };
  }

  async function renderPlan(req, res, { view, filter } = {}) {
    const today = toLocalDate(now());
    const requestedFilter = FILTERS.has(req.query.filter) ? req.query.filter : '';
    // 直接打开 /plan（不带任何参数）时沿用上次的视图。记在 cookie 里：cookie 按主机
    // 而不是端口区分，内部服务每次启动换端口也读得到；localStorage 做不到这一点。
    const remembered = Object.keys(req.query).length === 0 && PLAN_VIEWS.has(req.cookies?.plan_view) ? req.cookies.plan_view : '';
    const resolvedView = view || (PLAN_VIEWS.has(req.query.view) ? req.query.view : remembered || 'list');
    res.cookie('plan_view', resolvedView, { maxAge: 365 * 86_400_000, httpOnly: true, sameSite: 'strict', path: '/' });
    const resolvedFilter = filter || requestedFilter || (req.query.done === '1' ? 'done' : 'all');
    const requestedDate = isValidDateString(req.query.date) ? req.query.date : '';
    const month = isValidMonthString(req.query.month)
      ? req.query.month : (requestedDate || today).slice(0, 7);
    // 三位或五位年份只能占位，不能生成链接或参与日期字符串的范围比较。
    const weeks = monthGridDates(month).map(week => week.map(date => isValidDateString(date) ? date : null));
    const dates = weeks.flat().filter(Boolean);
    const from = dates[0];
    const to = dates.at(-1);
    const selected = requestedDate && requestedDate >= from && requestedDate <= to
      ? requestedDate : today.startsWith(month) ? today : month + '-01';
    const common = { title: '计划', view: resolvedView, filter: resolvedFilter, today, month, selected };
    if (resolvedView === 'list') {
      const tasks = db.listTasks({ includeDone: resolvedFilter === 'done' });
      const projects = resolvedFilter === 'deadlines' ? aggregate.datedEntries(today, { tasks: [] }) : [];
      res.render('plan', {
        ...common,
        groups: planGroups({ filter: resolvedFilter, tasks, projects, today }),
        added: req.query.added === '1'
      });
      return;
    }

    const { selectedNote, markedDays } = await calendarNotes(dates, selected);
    const { rows, undatedCount } = calendarTasks(from, to);
    const dated = aggregate.datedEntries(today, { tasks: rows });
    const entriesByDate = new Map();
    for (const entry of dated) {
      if (entry.date < from || entry.date > to) continue;
      if (!entriesByDate.has(entry.date)) entriesByDate.set(entry.date, []);
      entriesByDate.get(entry.date).push({ ...entry, kind: entry.source === '研究项目' ? 'project' : 'task' });
    }
    res.render('plan', {
      ...common,
      selectedWeekday: weekdayOf(selected),
      weeks,
      weekdays: WEEKDAYS_MONDAY_FIRST,
      markedDays,
      entriesByDate,
      previousMonth: monthQuery(addMonths(month, -1)),
      nextMonth: monthQuery(addMonths(month, 1)),
      selectedNote,
      selectedPath: notePathFor(selected),
      selectedTasks: rows.filter(task => task.due === selected),
      selectedProjects: (entriesByDate.get(selected) || []).filter(entry => entry.kind === 'project'),
      undatedCount
    });
  }

  router.get('/plan', (req, res, next) => {
    renderPlan(req, res).catch(next);
  });

  // 保留旧入口：已有书签和笔记里的链接仍直接得到同一页，而不是一次重定向。
  router.get('/tasks', (req, res, next) => {
    renderPlan(req, res, { view: 'list' }).catch(next);
  });
  router.get('/calendar', (req, res, next) => {
    renderPlan(req, res, { view: 'calendar' }).catch(next);
  });
  router.get('/deadlines', (req, res, next) => {
    renderPlan(req, res, { view: 'list', filter: 'deadlines' }).catch(next);
  });

  const saveCalendarNote = async (req, res, next) => {
    try {
      const date = String(req.body.date || '');
      if (!isValidDateString(date)) throw httpError(400, '请选择有效日期。');
      const text = String(req.body.text ?? '').replace(/\r\n?/g, '\n');
      const expectedHash = String(req.body.expectedHash || '');
      const notePath = notePathFor(date);
      const hash = await enqueueNote(config.notesDir, notePath, async () => {
        const existing = await readDay(config.notesDir, date);
        if (existing?.parseError) throw httpError(409, '备注格式有误，请先在笔记编辑器中修复。');
        if ((existing?.hash || '') !== expectedHash) {
          throw httpError(409, '这天的备注已在其他地方修改，请刷新后合并更改。');
        }
        // 只替换正文，保留从普通笔记编辑器添加的 frontmatter。
        const eol = existing?.raw.includes('\r\n') ? '\r\n' : '\n';
        const prefix = existing ? existing.raw.slice(0, existing.raw.length - existing.body.length) : '';
        const defaults = { title: date + ' 月历备注' };
        if (!text.trim()) {
          if (!existing) return '';
          if (isDefaultHeader(prefix, defaults.title)) {
            await deleteNote(config.notesDir, notePath, { expectedHash: existing.hash });
            return '';
          }
        }
        const separator = prefix && !/[\r\n\uFEFF]$/.test(prefix) ? eol : '';
        const bodyText = existing && eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
        const content = existing
          ? { raw: prefix + separator + bodyText }
          : { data: defaults, body: text };
        const written = await writeNote(config.notesDir, notePath, content, { exclusive: !existing, expectedHash: existing?.hash });
        return written.hash;
      });
      await indexer.scan({ paths: [notePath] });
      if ((req.get('accept') || '').includes('application/json')) {
        res.json({ ok: true, hash });
      } else {
        const month = isValidMonthString(req.body.month) ? req.body.month : date.slice(0, 7);
        res.redirect('/plan?view=calendar&month=' + month + '&date=' + date);
      }
    } catch (error) { next(error); }
  };

  router.post(['/plan/notes', '/calendar/notes'], blockWhenReadOnly(config, '不能修改月历备注。'), writeHandler(saveCalendarNote));

  /**
   * 快速添加待办：不用先打开一篇笔记。写成一行 `- [ ] 文字 @日期`，追加到今天的月历备注里
   * —— 那是「今天随手记的东西」本来就该去的地方，之后照常在笔记里改。
   */
  router.post('/plan/tasks', blockWhenReadOnly(config, '不能添加待办。'), writeHandler(async (req, res, next) => {
    try {
      const text = String(req.body.text ?? '').replace(/\s+/g, ' ').trim();
      if (!text) throw httpError(400, '请先写下待办内容。');
      if (text.length > 500) throw httpError(400, '待办内容太长，请控制在 500 字以内。');
      const date = toLocalDate(now());
      // 今日页提交 due=today：按提交时的日期算，页面开着跨过午夜也不会记成前一天。
      const due = req.body.due === 'today' ? date : String(req.body.due || '');
      if (due && !isValidDateString(due)) throw httpError(400, '请选择有效日期。');
      // 文字里已经手写了 @日期 的，以手写的为准，不再追加第二个。
      let line = `- [ ] ${text}`;
      if (due && !extractTasks(line)[0]?.due) line += ` @${due}`;
      const actualDue = extractTasks(line)[0]?.due || '';
      const notePath = notePathFor(date);
      await enqueueNote(config.notesDir, notePath, async () => {
        const existing = await readDay(config.notesDir, date);
        if (existing?.parseError) throw httpError(409, '今天的月历备注格式有误，请先在笔记编辑器中修复。');
        if (!existing) {
          await writeNote(config.notesDir, notePath, { data: { title: date + ' 月历备注' }, body: line + '\n' }, { exclusive: true });
          return;
        }
        const eol = existing.raw.includes('\r\n') ? '\r\n' : '\n';
        const body = existing.body;
        const prefix = existing.raw.slice(0, existing.raw.length - body.length);
        const lines = body.split(LINE_BREAK);
        const last = lines.at(-1) || lines.at(-2) || '';
        const gap = (body && !body.endsWith('\n') && !body.endsWith('\r') ? eol : '')
          + (last && !/^\s*[-*+]\s/.test(last) ? eol : '');
        let nextBody = body + gap + line + eol;
        // 未闭合的围栏会吞掉追加行。改在正文开头写入，保留原文及属性区。
        const addedLine = nextBody.split(LINE_BREAK).length - 1;
        if (!extractTasks(nextBody).some(task => task.line === addedLine)) nextBody = line + eol + eol + body;
        const separator = prefix && !/[\r\n\uFEFF]$/.test(prefix) ? eol : '';
        await writeNote(config.notesDir, notePath, { raw: prefix + separator + nextBody }, { expectedHash: existing.hash });
      });
      await indexer.scan({ paths: [notePath] });
      if ((req.get('accept') || '').includes('application/json')) {
        res.json({ ok: true, path: notePath });
      } else {
        const returnTo = String(req.body.returnTo || '');
        const target = returnTo === '/' || returnTo.startsWith('/plan?') ? returnTo : '/plan?view=list';
        if (target === '/' && actualDue && actualDue > date) {
          setFlash(res, { message: `已添加到计划（${actualDue}）`, href: '/plan?view=list', actionLabel: '查看计划' });
        } else {
          setFlash(res, { message: '已添加待办' });
        }
        res.redirect(target + (target.includes('?') ? '&' : '?') + 'added=1');
      }
    } catch (error) { next(error); }
  }));

  return router;
}

module.exports = { createCalendarRoutes };
