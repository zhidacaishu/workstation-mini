const fsp = require('node:fs/promises');
const path = require('node:path');

const { loadAllCards, listCardFiles } = require('./cards');
const { createReviewStore, replay, replaySingleAddition, newCardStateFromIso, State } = require('./review');
const { buildIndexResolver } = require('./vault/wikilink');
const { createCardLinkResolver } = require('./noteContext');
const { buildReviewOverview } = require('./reviewOverview');

// 一次学习会话里最多引入多少张新卡。没有上限的话，新建一批卡片的当天
// 会被几百张新卡淹没，接下来几天的复习量也跟着爆掉。
const DEFAULT_NEW_LIMIT = 20;
const STAT_CONCURRENCY = 32;
const NOTE_LINK_LIMIT = 20000;

function createReviewService({ vaultDir, device, db, now = () => new Date() }) {
  const store = createReviewStore({ vaultDir, device, now });

  // 卡片文件的解析结果缓存。个人卡库就几千张，全量解析是毫秒级，
  // 但每次请求都重读磁盘没必要 —— 用目录里最新的 mtime 做失效判断。
  let cache = { signature: '', cards: [], failures: [] };
  let resolveLinks = createCardLinkResolver();
  const cardNotePaths = (card, resolver) => resolveLinks(card, resolver);

  async function cardsSignature() {
    const dirErrors = [];
    const files = await listCardFiles(vaultDir, {
      onUnreadable: (dir, error) => dirErrors.push(['directory', dir, error.code])
    });
    const fileParts = new Array(files.length);
    for (let offset = 0; offset < files.length; offset += STAT_CONCURRENCY) {
      const chunk = files.slice(offset, offset + STAT_CONCURRENCY);
      await Promise.all(chunk.map(async (file, i) => {
        try {
          const stat = await fsp.lstat(path.join(vaultDir, ...file.split('/')));
          fileParts[offset + i] = [file, stat.mtimeMs, stat.ctimeMs, stat.size, stat.ino];
        } catch (error) {
          fileParts[offset + i] = ['file', file, error.code];
        }
      }));
    }
    return JSON.stringify(dirErrors.length ? [...dirErrors, ...fileParts] : fileParts);
  }

  async function allCards() {
    const signature = await cardsSignature();
    if (signature !== cache.signature || cache.failures.length) {
      const failures = [];
      const cards = await loadAllCards(vaultDir, { onError: failure => failures.push(failure) });
      cache = { signature, cards, failures };
      resolveLinks = createCardLinkResolver();
    }
    return cache.cards;
  }

  function migrateEvents(events, cards) {
    let hasLegacy = false;
    for (let i = 0; i < events.length; i += 1) {
      if (events[i].identityVersion !== 2) { hasLegacy = true; break; }
    }
    if (!hasLegacy) return events;
    const aliases = new Map();
    for (const card of cards) {
      const list = aliases.get(card.legacyId);
      if (list) list.push(card.id);
      else aliases.set(card.legacyId, [card.id]);
    }
    const migrated = [];
    for (const event of events) {
      if (event.identityVersion === 2) {
        migrated.push(event);
        continue;
      }
      const targets = aliases.get(event.cardId);
      // Ambiguous old records remain on disk, but cannot be assigned to either card.
      if (targets?.length > 1) continue;
      migrated.push({ ...event, cardId: targets?.[0] || event.cardId });
    }
    return migrated;
  }

  // 重放结果只取决于日志和卡片集合：两者都没变就直接复用，翻页不再重放几万条事件。
  let replayed = { generation: -1, cards: null, states: null, events: [] };

  async function replayedStates() {
    const [cards, log] = await Promise.all([allCards(), store.snapshot()]);
    if (replayed.generation === log.generation && replayed.cards !== cards
      && replayed.cards.length === cards.length
      && cards.every((card, i) => card.id === replayed.cards[i].id && card.legacyId === replayed.cards[i].legacyId)) {
      // 暂停、改答案等不改变 FSRS 的输入。保留迁移后的事件与状态，但卡片、概况
      // 和双链必须换成新快照，不能把上一次的暂停标记或关联带过来。
      replayed = { generation: log.generation, cards, events: replayed.events, states: replayed.states };
      return replayed;
    }
    if (replayed.generation !== log.generation || replayed.cards !== cards) {
      const events = log.hasLegacy === false ? log.events : migrateEvents(log.events, cards);
      const updated = replayed.cards === cards && replaySingleAddition(replayed, events);
      replayed = {
        generation: log.generation,
        cards,
        events,
        states: updated || replay(events, cards.map(card => card.id), { alreadyActive: true })
      };
    }
    return replayed;
  }

  /** 今日页的复习记录（近半年每天复习了几张、近 30 天概况）和接下来 7 天每天到期多少张。 */
  function overviewFor(current, today) {
    // 概况随本次重放结果释放，连续评分不再额外留着上一次今日页的整份状态。
    if (!current.overview || current.overview.today !== today) {
      current.overview = {
        today,
        value: buildReviewOverview({ events: current.events, cards: current.cards, states: current.states, today })
      };
    }
    return current.overview.value;
  }

  // 连续阅读笔记时，不必每篇都克隆全部卡片并重新解析所有链接。只缓存卡片引用，
  // 评分状态仍取当前快照。卡组替换后重建，旧笔记目录失效后对应的表可被回收。
  function noteCandidates(current, resolver, note) {
    const lookup = current.links ??= new WeakMap();
    if (!lookup.has(resolver)) {
      const byNote = new Map();
      let count = 0;
      for (const card of current.cards) {
        for (const path of cardNotePaths(card, resolver)) {
          if (++count > NOTE_LINK_LIMIT) {
            // 关联过多时，让阅读页照常从完整卡组筛选，不截断结果。
            lookup.set(resolver, null);
            return current.cards;
          }
          if (!byNote.has(path)) byNote.set(path, []);
          byNote.get(path).push(card);
        }
      }
      lookup.set(resolver, byNote);
    }
    const byNote = lookup.get(resolver);
    return byNote ? byNote.get(note) || [] : current.cards;
  }

  /** 卡片本体 + 重放算出的状态。没复习过的卡是「新卡」，立刻可学。 */
  function cardsFor(current, { ids, note, resolver } = {}) {
    const { cards, states } = current;
    const nowIso = now().toISOString();
    const selected = ids ? cards.filter(card => ids.has(card.id))
      : note && resolver ? noteCandidates(current, resolver, note) : cards;
    return selected.map(card => ({
      ...card,
      state: states.get(card.id) || newCardStateFromIso(nowIso)
    }));
  }

  /** 轻量计数：给导航角标、今日概览与定时刷新使用，不克隆卡片对象也不排序。 */
  function countCards(current, nowIso) {
    const { cards, states } = current;
    let due = 0;
    let totalFresh = 0;
    let nextDue = null;
    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i];
      if (card.suspended) continue;
      const state = states.get(card.id);
      if (!state || state.state === State.New) totalFresh += 1;
      else if (state.due <= nowIso) due += 1;
      else if (!nextDue || state.due < nextDue) nextDue = state.due;
    }
    return { at: nowIso, due, totalFresh, nextDue };
  }

  function countsFor(current, { newLimit = DEFAULT_NEW_LIMIT, at = now() } = {}) {
    const nowIso = at.toISOString();
    const cached = current.counts;
    if (!cached || nowIso < cached.at || (cached.nextDue && nowIso >= cached.nextDue)) {
      current.counts = countCards(current, nowIso);
    }
    const { due, totalFresh, nextDue } = current.counts;
    const fresh = Math.min(totalFresh, Math.max(0, newLimit));
    return { due, fresh, totalFresh, total: due + fresh, nextDue };
  }

  // 同一页面的卡片、角标和概况可以共用一次磁盘核验。每次新请求仍会
  // 复核全部文件签名，时钟回拨或跨过下次到期时间时重新计数。
  async function readSnapshot() {
    const current = await replayedStates();
    return current.view ??= Object.freeze({
      withStates: options => cardsFor(current, options),
      counts: options => countsFor(current, options),
      overview: today => overviewFor(current, today),
      cardNotePaths
    });
  }
  const withStates = async options => (await readSnapshot()).withStates(options);
  const counts = async options => (await readSnapshot()).counts(options);
  const overview = async today => (await readSnapshot()).overview(today);

  /**
   * 今天该复习的队列。
   *
   * 到期的排前面（越早到期越靠前），新卡排后面并限量。先还债再学新的，
   * 否则积压会越滚越大。
   */
  async function queue({ deck = '', note = '', mode = '', cardIds, newLimit = DEFAULT_NEW_LIMIT, resolver } = {}) {
    const nowIso = now().toISOString();
    const { cards, states } = await replayedStates();
    const wanted = cardIds == null ? null : new Set(cardIds);
    // 已算好关联集合的页面可传 ID；否则在取队列的同一份快照里解析笔记关联。
    const resolve = note && !wanted ? resolver || buildIndexResolver(db) : null;
    const due = [], newCards = [], upcoming = [];
    let nextDue = null, activeCount = 0;
    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i];
      if (card.suspended || (deck && card.deck !== deck) || (wanted && !wanted.has(card.id))) continue;
      if (resolve && !cardNotePaths(card, resolve).has(note)) continue;
      activeCount++;
      const state = states.get(card.id);
      if (!state || state.state === State.New) {
        newCards.push({ ...card, state: state || newCardStateFromIso(nowIso) });
      } else if (state.due <= nowIso) {
        due.push({ ...card, state });
      } else {
        if (!nextDue || state.due < nextDue) nextDue = state.due;
        if (mode === 'all') upcoming.push({ ...card, state });
      }
    }
    const byId = (a, b) => a.id.localeCompare(b.id);
    const byDue = (a, b) => a.state.due.localeCompare(b.state.due) || byId(a, b);
    due.sort(byDue);
    newCards.sort(byId);
    const fresh = mode === 'all' ? newCards : newCards.slice(0, Math.max(0, newLimit));
    if (mode !== 'all') return { due, fresh, cards: [...due, ...fresh], nextDue, activeCount };

    // FSRS 的稳定性以天为单位；记忆不足一天或已失误多次的卡片值得先于新卡巩固。
    const weak = [], rest = [];
    for (const card of upcoming) {
      (card.state.lapses >= 2 || card.state.stability < 1 ? weak : rest).push(card);
    }
    weak.sort((a, b) => b.state.lapses - a.state.lapses || a.state.stability - b.state.stability || byDue(a, b));
    return { due, fresh, cards: [...due, ...weak, ...fresh, ...rest.sort(byDue)], nextDue, activeCount };
  }

  async function stats() {
    const nowIso = now().toISOString();
    const { cards, states } = await replayedStates();
    const byDeck = new Map();
    const seenLegacy = new Set();
    let ambiguousHistory = false;

    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i];
      if (!ambiguousHistory) {
        if (seenLegacy.has(card.legacyId)) ambiguousHistory = true;
        else seenLegacy.add(card.legacyId);
      }
      let entry = byDeck.get(card.deck);
      if (!entry) {
        entry = { deck: card.deck, total: 0, due: 0, fresh: 0, learned: 0, suspended: 0 };
        byDeck.set(card.deck, entry);
      }
      entry.total += 1;
      const state = states.get(card.id);
      if (card.suspended) {
        entry.suspended += 1;
        if (state && state.state !== State.New) entry.learned += 1;
      } else if (!state || state.state === State.New) {
        entry.fresh += 1;
      } else {
        entry.learned += 1;
        if (state.due <= nowIso) entry.due += 1;
      }
    }

    const decks = [...byDeck.values()].sort((a, b) => b.due - a.due || a.deck.localeCompare(b.deck));
    let due = 0;
    let fresh = 0;
    for (let i = 0; i < decks.length; i += 1) {
      due += decks[i].due;
      fresh += decks[i].fresh;
    }
    return {
      decks,
      failures: cache.failures,
      // 一趟计数，不两两比较：卡多了以后双重循环要好几百毫秒。
      ambiguousHistory,
      total: cards.length,
      due,
      fresh,
      sessionCount: due + Math.min(fresh, DEFAULT_NEW_LIMIT)
    };
  }

  async function answer(cardId, rating, elapsedMs, eventId = '') {
    return store.record(cardId, rating, elapsedMs, eventId, {
      validate: async () => {
        const card = (await allCards()).find(item => item.id === cardId);
        if (!card) {
          const error = new Error('卡片不存在或已被删除。');
          error.status = 404;
          throw error;
        }
        if (card.suspended) {
          const error = new Error('这张卡片已暂停复习，请刷新队列。');
          error.status = 409;
          throw error;
        }
      }
    });
  }

  const service = { allCards, withStates, cardNotePaths, counts, queue, stats, overview, answer, undo: eventId => store.undo(eventId), store };
  // 快照直接调用内建实现。不要让对象展开把它带到自定义服务中，
  // 原地替换读取方法时也应走调用方提供的筛选、计数和概况。
  Object.defineProperty(service, 'readSnapshot', {
    get() {
      return this.withStates === withStates && this.cardNotePaths === cardNotePaths
        && this.counts === counts && this.overview === overview ? readSnapshot : undefined;
    }
  });
  return service;
}

module.exports = { createReviewService, DEFAULT_NEW_LIMIT };
