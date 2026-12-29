const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { fsrs, createEmptyCard, generatorParameters, Rating, State } = require('ts-fsrs');

const { appendLinesSync } = require('./vault/atomic');
const { fileStamp, mayShareTimestamp } = require('./vault/file-stamp');
const { randomUUID, createHash } = require('node:crypto');
const { enqueueFile } = require('./vault/note-queue');

const REVIEWS_DIR = 'reviews';
// 非标准日期可能按本地时区解析，即使原串以 Z 结尾（如中间有 NUL）。
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const VALID_RATINGS = new Set([Rating.Again, Rating.Hard, Rating.Good, Rating.Easy]);

const RATING_LABELS = [
  { rating: Rating.Again, key: '1', label: '忘了', hint: '完全想不起来' },
  { rating: Rating.Hard, key: '2', label: '勉强', hint: '想起来了但很吃力' },
  { rating: Rating.Good, key: '3', label: '记得', hint: '正常回忆出来' },
  { rating: Rating.Easy, key: '4', label: '太简单', hint: '毫不费力' }
];

// enable_fuzz 会给间隔加一点随机扰动。这里必须关掉：
// 卡片状态是由事件日志重放算出来的，两台设备重放同一批事件必须得到同一个结果。
// 有扰动就不成立了。ts-fsrs 当前默认就是 false，但这条性质太关键，
// 不能依赖库的默认值 —— 哪天上游改了默认值，同步会静默错乱。
// learning_steps / relearning_steps 收敛为单步 10m：新卡答「记得」直接毕业到跨天排期，
// 避免一轮 20 张卡超过 10 分钟后已答对的新卡又回弹；「忘了」的卡由界面本轮末尾重学。
const FSRS_PARAMETERS = generatorParameters({
  enable_fuzz: false,
  learning_steps: ['10m'],
  relearning_steps: ['10m']
});
const FSRS_SCHEDULER = fsrs(FSRS_PARAMETERS);

/** 事件日志文件名：按「年月 + 设备」分文件，不同设备写不同文件，git 合并永不冲突。 */
function reviewLogName(dateString, device) {
  return `${dateString.slice(0, 7)}-${device}.jsonl`;
}

function isUndoEvent(event) {
  return Boolean(event) && event.type === 'undo'
    && typeof event.event_id === 'string' && event.event_id.length > 0 && event.event_id.length <= 128
    && typeof event.undo_event_id === 'string' && event.undo_event_id.length > 0 && event.undo_event_id.length <= 128
    && typeof event.ts === 'string' && !Number.isNaN(Date.parse(event.ts));
}

function activeEvents(events) {
  const cancelled = new Set();
  for (const event of events) if (event.undoOf) cancelled.add(event.undoOf);
  // 调用方可能排序，仍返回独立数组。
  if (!cancelled.size) return events.slice();
  return events.filter(event => !event.undoOf && (!event.eventId || !cancelled.has(event.eventId)));
}

function isValidEvent(event) {
  if (isUndoEvent(event)) return true;
  return Boolean(event)
    && typeof event.card_id === 'string' && event.card_id.length > 0
    && typeof event.ts === 'string' && !Number.isNaN(Date.parse(event.ts))
    && VALID_RATINGS.has(Number(event.rating))
    && (event.event_id === undefined
      || (typeof event.event_id === 'string' && event.event_id.length > 0 && event.event_id.length <= 128));
}

/**
 * 读取全部复习事件。
 *
 * 坏行直接跳过而不是抛错：日志是追加式的，一次崩溃可能留下半行 JSON，
 * 不该让整个复习功能瘫掉。文件名会随事件带出来，用于排序去歧义。
 */
function parseEventLines(file, raw, firstLine, cardIds) {
  const events = [];
  let line = firstLine;
  // 逐行扫描，不为完整日志同时分配所有分行字符串。坏行、空行同样参与物理行号。
  for (let start = 0; start < raw.length; line++) {
    const end = raw.indexOf('\n', start);
    const text = raw.slice(start, end < 0 ? raw.length : end).trim();
    start = end < 0 ? raw.length : end + 1;
    if (!text) continue;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (!isValidEvent(parsed)) continue;
    // 同一次读取的各月日志共享相同题目字符串。临时字典不随缓存跨请求保留。
    let cardId = parsed.card_id;
    if (typeof cardId === 'string') {
      const existing = cardIds.get(cardId);
      if (existing !== undefined) cardId = existing;
      else if (cardIds.size < 20000) cardIds.set(cardId, cardId);
    }
    const event = {
      eventId: parsed.event_id || '',
      cardId,
      identityVersion: parsed.card_id_version || 1,
      ts: parsed.ts,
      rating: Number(parsed.rating),
      elapsedMs: Number(parsed.elapsed_ms) || 0,
      source: file,
      line
    };
    if (isUndoEvent(parsed)) event.undoOf = parsed.undo_event_id;
    events.push(event);
  }
  return { events, nextLine: raw.endsWith('\n') ? line : null };
}

/**
 * 目录项是不是普通文件。Windows 上 readdir 把所有重解析点（包括 OneDrive、Dropbox 的
 * 占位文件）都报成链接，lstat 才分得清：真符号链接仍然不认，占位文件按普通文件处理。
 */
async function isRegularFile(entry, absolute) {
  if (entry.isFile()) return true;
  if (entry.isDirectory()) return false;
  try {
    const stat = await fsp.lstat(absolute);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * 复习日志文件。reviews 目录本身或其中的文件是符号链接时一律不认：
 * 否则一个指向资料库外的链接就能让应用去读写别处的文件。
 */
async function listLogFiles(vaultDir) {
  const directory = path.join(vaultDir, REVIEWS_DIR);
  try {
    if (!(await fsp.lstat(directory)).isDirectory()) return [];
    const names = [];
    for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
      if (!entry.name.endsWith('.jsonl')) continue;
      if (await isRegularFile(entry, path.join(directory, entry.name))) names.push(entry.name);
    }
    return names.sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function assertWritableLog(directory, file) {
  const unsafe = target => {
    try { return fs.lstatSync(target).isSymbolicLink(); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  if (unsafe(directory) || unsafe(file)) {
    throw Object.assign(new Error('复习日志目录或文件是符号链接，为安全起见不写入。'), { status: 409 });
  }
}

async function readEvents(vaultDir) {
  const events = [];
  const cardIds = new Map();
  for (const file of await listLogFiles(vaultDir)) {
    const raw = await fsp.readFile(path.join(vaultDir, REVIEWS_DIR, file), 'utf8');
    for (const event of parseEventLines(file, raw, 0, cardIds).events) events.push(event);
  }
  return activeEvents(events);
}

/**
 * 复习日志的缓存：文件签名稳定后只重读变了的文件。
 *
 * 日志按「年月 + 设备」分文件、只追加，几年下来会有几万条。以前今日、复习、卡组页
 * 每打开一次就把全部文件读一遍、整体重放一遍，评一张卡还要再读一遍来去重。
 * 现在评一张卡只会让本设备当月那一个文件失效；git 拉下别的设备的记录也只重读那几个文件。
 * generation 在任何文件变化时加一，上层据此决定要不要重放。
 */
const LOG_READ_CONCURRENCY = 16;

// 依然读出并核验整个文件。仅当上次在换行处结束、且旧字节前缀完全匹配时
// 才只解析追加部分。截断、补全半行、同步改写都重新解析，缓存不保留原文。
function parseLogFile(name, bytes, cached, cardIds) {
  const hash = createHash('sha256');
  let appended = false;
  if (cached?.nextLine != null && bytes.length > cached.size) {
    hash.update(bytes.subarray(0, cached.size));
    appended = hash.copy().digest('hex') === cached.hash;
    hash.update(bytes.subarray(cached.size));
  } else {
    hash.update(bytes);
  }
  const digest = hash.digest('hex');
  if (digest === cached?.hash) return cached;
  const text = bytes.toString('utf8', appended ? cached.size : 0);
  const { events, nextLine } = parseEventLines(name, text, appended ? cached.nextLine : 0, cardIds);
  // 只从已经按字节核验过的前缀继承标记。改写、截断或补齐半行都会重新统计。
  const hasUndo = (appended && cached.hasUndo) || events.some(event => event.undoOf);
  const hasLegacy = (appended && cached.hasLegacy) || events.some(event => event.identityVersion !== 2);
  const utcOnly = (!appended || cached.utcOnly) && events.every(event => UTC_TIMESTAMP.test(event.ts));
  return { hash: digest, size: bytes.length, nextLine, hasUndo, hasLegacy, utcOnly,
    events: appended ? cached.events.concat(events) : events };
}

function createEventCache(vaultDir) {
  let files = new Map();
  let generation = 0;
  let snapshot = null;

  async function refresh() {
    const directory = path.join(vaultDir, REVIEWS_DIR);
    const names = await listLogFiles(vaultDir);
    // 限制并发打开的文件描述符数量，避免日志按月累积到数百个时触发 EMFILE。
    const entries = new Array(names.length);
    const cardIds = new Map();
    let cursor = 0;
    async function worker() {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= names.length) return;
        const name = names[index];
        let stats;
        try {
          stats = await fsp.stat(path.join(directory, name), { bigint: true });
        } catch (error) {
          if (error.code === 'ENOENT') {
            entries[index] = { name, missing: true };
            continue;
          }
          throw error;
        }
        const key = fileStamp(stats);
        const cached = files.get(name);
        if (cached?.key === key && !cached.recent) {
          entries[index] = { name, entry: cached };
          continue;
        }
        // 上次读取可能和改写在同一时间刻度时，复核内容；签名稳定后恢复快路径。
        const recent = mayShareTimestamp(stats, Date.now());
        const bytes = await fsp.readFile(path.join(directory, name));
        const parsed = parseLogFile(name, bytes, cached, cardIds);
        entries[index] = { name, entry: { ...parsed, key, recent } };
      }
    }
    if (names.length) {
      await Promise.all(Array.from({ length: Math.min(LOG_READ_CONCURRENCY, names.length) }, worker));
    }
    const next = new Map();
    // 并发的角标与评分请求可能在读盘期间完成另一轮刷新。以当前发布的
    // 文件集合为准，避免将旧快照与不同内容的新文件签名一起复用。
    let changed = false;
    for (const item of entries) {
      if (item.missing) continue;
      if (files.get(item.name)?.hash !== item.entry.hash) changed = true;
      next.set(item.name, item.entry);
    }
    if (next.size !== files.size) changed = true;
    files = next;
    if (changed || !snapshot) {
      generation += 1;
      let hasUndo = false, hasLegacy = false, utcOnly = true;
      const chunks = [];
      for (const entry of files.values()) {
        chunks.push(entry.events);
        hasUndo ||= entry.hasUndo;
        hasLegacy ||= entry.hasLegacy;
        utcOnly &&= entry.utcOnly;
      }
      // 批量复制各月日志，避免逐条 push 引起的数组扩容。极多文件时避免展开参数溢出。
      const allEvents = chunks.length < 4096 ? [].concat(...chunks) : chunks.flat();
      snapshot = { generation, hasLegacy, utcOnly, events: hasUndo ? activeEvents(allEvents) : allEvents.slice(), allEvents };
    }
    return snapshot;
  }

  return { refresh };
}

/**
 * 事件排序必须是全序且跨机器一致。
 *
 * 时间戳相同并非不可能（两台设备离线复习同一张卡）。只按 ts 排，
 * 两边的顺序取决于文件读取顺序，重放结果会分叉。加上文件名和行号做
 * 兜底比较键，任何机器上的排序结果都一样。
 */
function compareEvents(left, right) {
  const delta = Date.parse(left.ts) - Date.parse(right.ts);
  if (delta) return delta;
  // Date.parse 截止到毫秒，外部导入的时间戳还可能含微秒或纳秒。
  const a = left.ts.match(/:\d\d\.\d{3}(\d+)/)?.[1] || '';
  const b = right.ts.match(/:\d\d\.\d{3}(\d+)/)?.[1] || '';
  const digits = Math.max(a.length, b.length);
  const fractionA = a.padEnd(digits, '0'), fractionB = b.padEnd(digits, '0');
  if (fractionA !== fractionB) return fractionA < fractionB ? -1 : 1;
  if (left.source !== right.source) return left.source < right.source ? -1 : 1;
  return left.line - right.line;
}

/**
 * 重放事件算出每张卡的 FSRS 状态。
 *
 * 卡片状态不落盘为真相 —— 真相是事件日志。FSRS 本身是顺序状态机，
 * 把事件按时间排好一条条喂给 next() 就是正确答案。这也是多台设备能够
 * 独立复习的前提：各自追加，pull 之后重放即可合并。
 */
function replay(events, cardIds, { alreadyActive = false } = {}) {
  const scheduler = FSRS_SCHEDULER;
  const known = cardIds ? new Set(cardIds) : null;
  const byCard = new Map();
  const seenEventIds = new Set();

  const ordered = (alreadyActive ? events.slice() : activeEvents(events)).sort(compareEvents);
  for (const event of ordered) {
    if (event.eventId) {
      if (seenEventIds.has(event.eventId)) continue;
      seenEventIds.add(event.eventId);
    }
    // 卡片被删掉后，它的历史事件留在日志里（追加式日志不改历史），
    // 重放时跳过即可。
    if (known && !known.has(event.cardId)) continue;
    const at = new Date(event.ts);
    const previous = byCard.get(event.cardId);
    const card = previous ? previous.card : createEmptyCard(at);
    const next = scheduler.next(card, at, event.rating);
    byCard.set(event.cardId, { card: next.card, reviewCount: (previous?.reviewCount || 0) + 1 });
  }

  const states = new Map();
  for (const [id, entry] of byCard) states.set(id, reviewState(entry.card, entry.reviewCount));
  return states;
}

function reviewState(card, reviewCount) {
  const state = {
    due: card.due.toISOString(),
    stability: card.stability,
    difficulty: card.difficulty,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state,
    lastReview: card.last_review ? card.last_review.toISOString() : null,
    reviewCount
  };
  // 不可枚举，序列化和比较状态时都看不到完整的 FSRS 卡片。
  Object.defineProperty(state, 'fsrs', { value: card });
  return state;
}

// 写入前刚查过的 ID，只对那次查询的事件数组有效。换快照、迁移身份或
// 下一次查询都会自然失效，不为每条历史评分另建永久索引。
const absentEventId = new WeakMap();

// 只接受原有有效事件全部不变、且仅多出一条的快照。各设备日志按文件名拼接，
// 新评分可能插在数组中间。改写过的文件会重新解析，不能只比较对象引用。
function replaySingleAddition(previous, events) {
  if (events.length !== previous.events.length + 1) return null;
  let added;
  for (let i = 0; i < events.length; i++) {
    const old = previous.events[added ? i - 1 : i];
    const item = events[i];
    if (old === item || (old && old.source === item.source && old.line === item.line
      && old.eventId === item.eventId && old.cardId === item.cardId
      && old.ts === item.ts && old.rating === item.rating)) continue;
    if (added) return null;
    added = item;
  }
  if (!added || !previous.cards.some(card => card.id === added.cardId)) return null;
  const before = previous.states.get(added.cardId);
  // 去重跨卡片，时序只影响同一张卡。旧事件乱序、撤销或 ID 冲突时交给完整重放。
  // 本地评分已在同一快照查重、且严格晚于该卡最后评分时，无需第二趟扫描。
  // 导入的本地时间在切换时区后可能重新排序，不能只比较上次缓存的 UTC 时间。
  // 毫秒相同仍需核对亚毫秒、来源文件和行号。
  if (!added.eventId || absentEventId.get(previous.events) !== added.eventId
    || (before && !(Date.parse(added.ts) > Date.parse(before.lastReview)))) {
    for (const item of previous.events) {
      if (added.eventId && added.eventId === item.eventId) return null;
      if (item.cardId === added.cardId && compareEvents(item, added) >= 0) return null;
    }
  }
  const at = new Date(added.ts);
  const { card } = FSRS_SCHEDULER.next(before?.fsrs || createEmptyCard(at), at, added.rating);
  const states = new Map(previous.states);
  states.set(added.cardId, reviewState(card, (before?.reviewCount || 0) + 1));
  return states;
}

const PREVIEW_RATINGS = [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy];

/** 评分按钮下的「下次复习」间隔，用最常见的单位：分钟、小时、天、个月、年。 */
function intervalLabel(ms) {
  const minutes = ms / 60_000;
  if (minutes < 1) return '1 分钟内';
  if (minutes < 60) return `${Math.round(minutes)} 分钟`;
  const hours = minutes / 60;
  if (hours < 24) return `${Math.round(hours)} 小时`;
  const days = hours / 24;
  const tenth = value => String(Math.round(value * 10) / 10);
  if (days < 30) return `${Math.round(days)} 天`;
  if (days < 365) return `${tenth(days / 30)} 个月`;
  return `${tenth(days / 365)} 年`;
}

let cachedNewCardPreview = null;

/**
 * 按当前记忆状态预演四种评分，得出各自的下次复习间隔。
 * 「忘了」的卡会在本轮末尾重学，所以也预演一次「忘了」之后再出现时的间隔。
 */
function previewIntervals(state, now = new Date()) {
  if (!state?.fsrs) {
    if (!cachedNewCardPreview) {
      const base = new Date(0);
      const labels = preview => PREVIEW_RATINGS.map(rating => intervalLabel(Math.max(0, preview[rating].card.due.getTime())));
      const first = FSRS_SCHEDULER.repeat(createEmptyCard(base), base);
      cachedNewCardPreview = {
        intervals: labels(first),
        relearnIntervals: labels(FSRS_SCHEDULER.repeat(first[Rating.Again].card, base))
      };
    }
    return {
      intervals: cachedNewCardPreview.intervals.slice(),
      relearnIntervals: cachedNewCardPreview.relearnIntervals.slice()
    };
  }
  const at = now instanceof Date ? now : new Date(now);
  const atMs = at.getTime();
  const labels = preview => PREVIEW_RATINGS.map(rating => intervalLabel(Math.max(0, preview[rating].card.due.getTime() - atMs)));
  const first = FSRS_SCHEDULER.repeat(state.fsrs, at);
  return {
    intervals: labels(first),
    relearnIntervals: labels(FSRS_SCHEDULER.repeat(first[Rating.Again].card, at))
  };
}

/** 没复习过的新卡：立刻到期，state 为 New。 */
function newCardStateFromIso(due) {
  return {
    due,
    stability: 0,
    difficulty: 0,
    reps: 0,
    lapses: 0,
    state: State.New,
    lastReview: null,
    reviewCount: 0
  };
}

function newCardState(now) {
  const date = now instanceof Date ? now : new Date(now ?? Date.now());
  return newCardStateFromIso(date.toISOString());
}

function createReviewStore({ vaultDir, device, now = () => new Date() }) {
  let recordQueue = Promise.resolve();
  const cache = createEventCache(vaultDir);

  function conflict(message) {
    const error = new Error(message);
    error.status = 409;
    return error;
  }

  function record(cardId, rating, elapsedMs = 0, eventId = '', { validate = async () => {} } = {}) {
    const normalized = {
      eventId: String(eventId || '').trim(),
      cardId: String(cardId),
      rating: Number(rating),
      elapsedMs: Math.max(0, Math.round(Number(elapsedMs) || 0))
    };
    const operation = recordQueue.then(async () => {
      if (!VALID_RATINGS.has(normalized.rating)) {
        throw new Error(`Unknown rating: ${rating}`);
      }
      if (normalized.eventId.length > 128) {
        const error = new Error('Event ID is too long.');
        error.status = 400;
        throw error;
      }

      if (normalized.eventId) {
        // 正常评分只查一次 ID，紧接着追加就会使整份快照失效。直接查首条匹配，
        // 包括被撤销的事件，避免每次为所有历史记录重新分配一张哈希表。
        const { allEvents, events, utcOnly } = await cache.refresh();
        let existing;
        for (let i = 0; i < allEvents.length; i++) {
          if (allEvents[i].eventId === normalized.eventId) { existing = allEvents[i]; break; }
        }
        if (existing) {
          if (existing.cardId !== normalized.cardId
            || existing.rating !== normalized.rating
            || existing.elapsedMs !== normalized.elapsedMs) {
            throw conflict('同一事件 ID 对应了不同评分。');
          }
          return {
            eventId: existing.eventId,
            cardId: existing.cardId,
            ts: existing.ts,
            rating: existing.rating,
            duplicate: true
          };
        }
        if (utcOnly) absentEventId.set(events, normalized.eventId);
      }

      await validate();
      const at = now();
      const iso = at.toISOString();
      const dir = path.join(vaultDir, REVIEWS_DIR);
      const event = {
        ...(normalized.eventId ? { event_id: normalized.eventId } : {}),
        card_id: normalized.cardId,
        card_id_version: 2,
        ts: iso,
        rating: normalized.rating,
        elapsed_ms: normalized.elapsedMs
      };
      const local = new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
      const logName = reviewLogName(local, device);
      const logFile = path.join(dir, logName);
      // 和笔记一样过写入闸门：Git 变基改工作区的那一小段时间里，评分等变基结束再落盘。
      // 否则这一行要么让变基失败并留下需要中止的现场，要么在中止时被一起丢掉。
      await enqueueFile(vaultDir, `${REVIEWS_DIR}/${logName}`, async () => {
        assertWritableLog(dir, dir);
        fs.mkdirSync(dir, { recursive: true });
        assertWritableLog(dir, logFile);
        appendLinesSync(logFile, [JSON.stringify(event)]);
      });
      return {
        eventId: normalized.eventId,
        cardId: normalized.cardId,
        ts: iso,
        rating: normalized.rating,
        duplicate: false
      };
    });
    recordQueue = operation.catch(() => {});
    return operation;
  }

  const isLocalLog = name => /^\d{4}-\d{2}-/.test(name) && name.slice(8) === device + '.jsonl';
  // 只找来源文件、物理行号最大的本机评分。避免撤销前的两次核验各自
  // 复制并排序全部历史。即使调用方对返回的事件做过重排，结果也相同。
  function latestLocal({ events }) {
    let latest, source, local;
    for (const event of events) {
      if (source !== event.source) {
        source = event.source;
        local = isLocalLog(source);
      }
      if (!local) continue;
      const order = latest && latest.source !== source ? latest.source.localeCompare(source) : 0;
      if (!latest || order < 0 || (order === 0 && latest.line <= event.line)) latest = event;
    }
    return latest;
  }

  /** 撤销也是追加事件：Git 合并或中止后仍能知道原评分已经作废。 */
  function undo(eventId) {
    const wanted = String(eventId || '').trim();
    const operation = recordQueue.then(async () => {
      if (!wanted || wanted.length > 128) {
        throw Object.assign(new Error('缺少或无效的事件 ID。'), { status: 400 });
      }
      // 响应丢失后重试同一撤销仍成功，但只能认本设备评分及本设备撤销。
      const alreadyUndone = snapshot => snapshot.allEvents.some(event =>
        event.eventId === wanted && !event.undoOf && isLocalLog(event.source))
        && snapshot.allEvents.some(event => event.undoOf === wanted && isLocalLog(event.source));
      const snapshot = await cache.refresh();
      if (alreadyUndone(snapshot)) return { ok: true, eventId: wanted };
      const latest = latestLocal(snapshot);
      if (!latest || latest.eventId !== wanted) throw conflict('只能撤销最后一次评分。');
      await enqueueFile(vaultDir, REVIEWS_DIR + '/' + latest.source, async () => {
        // 等待 Git 写入闸门时日志可能已被换过，落盘前重新校验。
        const refreshed = await cache.refresh();
        if (alreadyUndone(refreshed)) return;
        const current = latestLocal(refreshed);
        if (!current || current.eventId !== wanted) throw conflict('只能撤销最后一次评分。');
        const dir = path.join(vaultDir, REVIEWS_DIR);
        const logFile = path.join(dir, latest.source);
        assertWritableLog(dir, logFile);
        appendLinesSync(logFile, [JSON.stringify({
          type: 'undo', event_id: randomUUID(), undo_event_id: wanted, ts: now().toISOString()
        })]);
      });
      return { ok: true, eventId: wanted };
    });
    recordQueue = operation.catch(() => {});
    return operation;
  }

  async function states(cardIds) {
    return replay((await cache.refresh()).events, cardIds);
  }

  return {
    record,
    undo,
    states,
    latestLocalEventId: async () => latestLocal(await cache.refresh())?.eventId || null,
    /** 当前全部事件（缓存过的）；generation 变了才说明日志有变化。 */
    snapshot: () => cache.refresh(),
    readEvents: async () => (await cache.refresh()).events
  };
}

module.exports = {
  isRegularFile,
  REVIEWS_DIR,
  RATING_LABELS,
  FSRS_PARAMETERS,
  Rating,
  State,
  reviewLogName,
  isValidEvent,
  compareEvents,
  readEvents,
  replay,
  replaySingleAddition,
  newCardState,
  newCardStateFromIso,
  previewIntervals,
  intervalLabel,
  createReviewStore
};
