const fsp = require('node:fs/promises');
const path = require('node:path');

const { loadAllCards, listCardFiles } = require('./cards');
const { createReviewStore, replay, newCardState, State } = require('./review');
const { buildIndexResolver } = require('./vault/wikilink');
const { cardNotePaths } = require('./noteContext');

// 一次学习会话里最多引入多少张新卡。没有上限的话，新建一批卡片的当天
// 会被几百张新卡淹没，接下来几天的复习量也跟着爆掉。
const DEFAULT_NEW_LIMIT = 20;

function createReviewService({ vaultDir, device, db, now = () => new Date() }) {
  const store = createReviewStore({ vaultDir, device, now });

  // 卡片文件的解析结果缓存。个人卡库就几千张，全量解析是毫秒级，
  // 但每次请求都重读磁盘没必要 —— 用目录里最新的 mtime 做失效判断。
  let cache = { signature: '', cards: [], failures: [] };

  async function cardsSignature() {
    const parts = [];
    const files = await listCardFiles(vaultDir, {
      onUnreadable: (dir, error) => parts.push(['directory', dir, error.code])
    });
    for (const file of files) {
      try {
        const stat = await fsp.lstat(path.join(vaultDir, ...file.split('/')));
        parts.push([file, stat.mtimeMs, stat.ctimeMs, stat.size, stat.ino]);
      } catch (error) {
        parts.push(['file', file, error.code]);
      }
    }
    return JSON.stringify(parts);
  }

  async function allCards() {
    const signature = await cardsSignature();
    if (signature !== cache.signature || cache.failures.length) {
      const failures = [];
      const cards = await loadAllCards(vaultDir, { onError: failure => failures.push(failure) });
      cache = { signature, cards, failures };
    }
    return cache.cards;
  }

  function migrateEvents(events, cards) {
    const aliases = new Map();
    for (const card of cards) {
      const list = aliases.get(card.legacyId) || [];
      list.push(card.id);
      aliases.set(card.legacyId, list);
    }
    return events.flatMap(event => {
      if (event.identityVersion === 2) return [event];
      const targets = aliases.get(event.cardId);
      // Ambiguous old records remain on disk, but cannot be assigned to either card.
      if (targets?.length > 1) return [];
      return [{ ...event, cardId: targets?.[0] || event.cardId }];
    });
  }

  // 重放结果只取决于日志和卡片集合：两者都没变就直接复用，翻页不再重放几万条事件。
  let replayed = { generation: -1, cards: null, states: null };

  /** 卡片本体 + 重放算出的状态。没复习过的卡是「新卡」，立刻可学。 */
  async function withStates() {
    const cards = await allCards();
    const log = await store.snapshot();
    if (replayed.generation !== log.generation || replayed.cards !== cards) {
      replayed = {
        generation: log.generation,
        cards,
        states: replay(migrateEvents(log.events, cards), cards.map(card => card.id))
      };
    }
    const { states } = replayed;
    const current = now();
    return cards.map(card => ({
      ...card,
      state: states.get(card.id) || newCardState(current)
    }));
  }

  /**
   * 今天该复习的队列。
   *
   * 到期的排前面（越早到期越靠前），新卡排后面并限量。先还债再学新的，
   * 否则积压会越滚越大。
   */
  async function queue({ deck = '', note = '', mode = '', cardIds, newLimit = DEFAULT_NEW_LIMIT, resolver } = {}) {
    const nowIso = now().toISOString();
    const all = await withStates();
    const wanted = cardIds == null ? null : new Set(cardIds);
    // 已算好关联集合的页面可传 ID；否则在取队列的同一份快照里解析笔记关联。
    const resolve = note && !wanted ? resolver || buildIndexResolver(db) : null;
    const due = [], newCards = [], upcoming = [];
    let nextDue = null, activeCount = 0;
    for (const card of all) {
      if (card.suspended || (deck && card.deck !== deck) || (wanted && !wanted.has(card.id))) continue;
      if (resolve && !cardNotePaths(card, resolve).has(note)) continue;
      activeCount++;
      if (card.state.state === State.New) newCards.push(card);
      else if (card.state.due <= nowIso) due.push(card);
      else {
        if (!nextDue || card.state.due < nextDue) nextDue = card.state.due;
        if (mode === 'all') upcoming.push(card);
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
    const all = await withStates();
    const byDeck = new Map();

    for (const card of all) {
      const entry = byDeck.get(card.deck) || { deck: card.deck, total: 0, due: 0, fresh: 0, learned: 0, suspended: 0 };
      entry.total += 1;
      if (card.suspended) {
        entry.suspended += 1;
        if (card.state.state !== State.New) entry.learned += 1;
      } else if (card.state.state === State.New) entry.fresh += 1;
      else {
        entry.learned += 1;
        if (card.state.due <= nowIso) entry.due += 1;
      }
      byDeck.set(card.deck, entry);
    }

    const decks = [...byDeck.values()].sort((a, b) => b.due - a.due || a.deck.localeCompare(b.deck));
    const due = decks.reduce((sum, deck) => sum + deck.due, 0);
    const fresh = decks.reduce((sum, deck) => sum + deck.fresh, 0);
    return {
      decks,
      failures: cache.failures,
      // 一趟计数，不两两比较：卡多了以后双重循环要好几百毫秒。
      ambiguousHistory: new Set(all.map(card => card.legacyId)).size !== all.length,
      total: all.length,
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

  return { allCards, withStates, queue, stats, answer, undo: eventId => store.undo(eventId), store };
}

module.exports = { createReviewService, DEFAULT_NEW_LIMIT };
