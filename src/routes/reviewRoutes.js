const express = require('express');

const { createReviewService } = require('../reviewService');
const { RATING_LABELS, State, previewIntervals } = require('../review');
const { renderMarkdown } = require('../markdown');
const { buildIndexResolver } = require('../vault/wikilink');
const { isSafeRelativePath, isNotePath, basename, encodePath } = require('../vault/paths');
const { cardNotePaths } = require('../noteContext');
const { CARD_TYPES, DEFAULT_TYPE, appendCard, updateCard, deleteCard, listDeckFiles, renderClozeAnswer } = require('../cards');
const { toLocalDate } = require('../templates');
const { shortDate } = require('../viewHelpers');
const { httpError, blockWhenReadOnly, writeHandler, setFlash } = require('./http');

const isTrue = value => value === true || value === 'true' || value === '1' || value === 'on';

const validNote = value => typeof value === 'string' && !value.includes('\\') && isNotePath(value);

function reviewScope({ deck, note, mode }) {
  if (deck !== undefined && typeof deck !== 'string') throw httpError(400, '卡组无效。');
  if (note !== undefined && !validNote(note)) throw httpError(400, '笔记路径不合法。');
  if (deck && note) throw httpError(400, '请选择卡组或笔记中的一种复习范围。');
  if (mode !== undefined && (mode !== 'all' || !note)) throw httpError(400, '复习模式无效。');
  return { deck: deck || '', note: note || '', mode: mode || '' };
}

// 只接收应用实际生成的阅读/复习/卡组入口。先检查原始路径，再按各个入口的参数白名单重建 URL。
function safeReturn(value, fallback) {
  if (typeof value !== 'string' || /[\\\x00-\x1f\x7f]/.test(value)) return fallback;
  try {
    const reading = /^\/note\/([^?#]+)(#(?:note-panel-backlinks|L[1-9]\d*))?$/.exec(value);
    if (reading) {
      const note = decodeURIComponent(reading[1]);
      return validNote(note) ? '/note/' + encodePath(note) + (reading[2] || '') : fallback;
    }
    const match = /^(\/review|\/cards|\/decks)(?:\?([^#]*))?$/.exec(value);
    if (!match) return fallback;
    const params = new URLSearchParams(match[2]);
    const allowed = match[1] === '/review' ? ['deck', 'note', 'mode', 'round'] : match[1] === '/cards' ? ['deck'] : [];
    for (const [name, item] of params) {
      if (!allowed.includes(name) || params.getAll(name).length !== 1 || /[\x00-\x1f\x7f]/.test(item)) return fallback;
    }
    if (match[1] === '/review') reviewScope(Object.fromEntries(params));
    if (params.has('round') && !/^[\w-]{1,128}$/.test(params.get('round'))) return fallback;
    return match[1] + (params.size ? '?' + params.toString() : '');
  } catch { return fallback; }
}

function createReviewRoutes({ config, db, sync, syncReviewNow, indexer, now, review }) {
  const router = express.Router();
  const service = review || createReviewService({ vaultDir: config.vaultDir, device: config.device, db, now });
  const resolver = () => buildIndexResolver(db);

  // 只读模式拦的是「改笔记」，不是「记复习」。
  // 复习事件按设备追加到独立 JSONL，不会改动 Markdown 正文，
  // 所以下面只有 /cards/add 挂这个守卫，答题和同步不挂。
  const blockMarkdownWrite = blockWhenReadOnly(config, '不能修改笔记与卡片。');

  async function defaultDeckFile(deck, cards) {
    if (!deck || config.readOnly) return '';
    if (cards.length) return cards[0].deckFile;
    const files = await listDeckFiles(config.vaultDir);
    return files.find(item => item.deck === deck)?.file || deck;
  }

  router.get('/decks', async (req, res, next) => {
    try {
      const deckStats = await service.stats();
      if (typeof db?.countOverdueTasks === 'function') {
        res.locals.precomputedNavCounts = { overdue: db.countOverdueTasks(res.locals.today), review: deckStats.due };
      }
      res.render('decks', { title: '复习', ...deckStats });
    } catch (error) {
      next(error);
    }
  });

  const LOCAL_FRAGMENT_PATTERN = /(?:]\(\s*<?|\]:\s*<?|\[\[)#/;
  const hasLocalFragmentLink = text => {
    const str = String(text || '');
    return str.includes('#') && LOCAL_FRAGMENT_PATTERN.test(str);
  };

  function renderCards(cards, resolve) {
    if (!cards.length) return [];
    resolve ||= resolver();
    const fastOptions = { anchors: false, readOnly: config.readOnly, breaks: true };
    const anchorOptions = { anchors: true, readOnly: config.readOnly, breaks: true };
    const current = (now || (() => new Date()))();
    return cards.map(card => {
      // 仅在卡片含本地锚点链接（如 [跳转](#H-detail)）时保留标题/行锚点，其余走无锚点缓存快路径。
      const options = hasLocalFragmentLink(card.front) || hasLocalFragmentLink(card.back)
        ? anchorOptions
        : fastOptions;
      return {
        id: card.id,
        deck: card.deck,
        deckFile: card.deckFile,
        type: card.type,
        front: renderMarkdown(card.front, resolve, options),
        // 挖空卡的答案面带高亮标记：翻面时在原位把空填上，不在卡片底部再重复一遍整句。
        back: card.type === 'cloze'
          ? renderClozeAnswer(card.back, text => renderMarkdown(text, resolve, options))
          : renderMarkdown(card.back, resolve, options),
        question: card.type === 'cloze' ? renderMarkdown(card.question, resolve, options) : '',
        state: card.state.state,
        reviewCount: card.state.reviewCount,
        due: card.state.due,
        // 评分按钮下显示的下次复习间隔；「忘了」后本轮重学时换用 relearnIntervals。
        ...previewIntervals(card.state, current)
      };
    });
  }

  router.get('/review', async (req, res, next) => {
    try {
      const { deck, note, mode } = reviewScope(req.query);
      const resolve = note ? resolver() : null;
      if (note && resolve(note) !== note) throw httpError(404, '找不到这篇笔记。');
      const noteTitle = note ? resolve.titleOf(note) || basename(note) : '';
      const { due, cards, activeCount: allLinkedCount } = await service.queue({ deck, note, mode, resolver: resolve });
      const queue = renderCards(cards, resolve);
      res.vary('Accept');
      if (req.accepts(['html', 'json']) === 'json') {
        res.set('Cache-Control', 'no-store').json({ cards: queue, ...(note ? { allLinkedCount } : {}) });
        return;
      }

      if (!deck && !note && typeof db?.countOverdueTasks === 'function') {
        res.locals.precomputedNavCounts = { overdue: db.countOverdueTasks(res.locals.today), review: due.length };
      }
      const noteReviewHref = `/review?note=${encodeURIComponent(note)}`;
      res.render('review', {
        title: noteTitle || deck ? `复习 · ${noteTitle || deck}` : '复习',
        deck, notePath: note, noteTitle, reviewMode: mode, allLinkedCount,
        defaultFile: await defaultDeckFile(deck, cards),
        returnTo: note ? noteReviewHref + (mode ? '&mode=all' : '') : deck ? `/review?deck=${encodeURIComponent(deck)}` : '/review',
        queue,
        ratings: RATING_LABELS
      });
    } catch (error) {
      next(error);
    }
  });

  // 恢复时按 ID 重新读取卡片，包括本轮需要重学、但尚未到下次复习时间的卡。
  router.post('/api/review-round', async (req, res, next) => {
    try {
      const { ids } = req.body;
      const { deck, note } = reviewScope(req.body);
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw httpError(400, '卡片列表无效。');
      const wanted = new Set(ids);
      const resolve = note ? resolver() : null;
      const pathsFor = service.cardNotePaths || cardNotePaths;
      // 兼容仍返回全部卡片的复习服务，路由也按请求的 ID 校验范围。
      const cards = (await service.withStates({ ids: wanted })).filter(card => wanted.has(card.id) && !card.suspended
        && (!deck || card.deck === deck) && (!note || pathsFor(card, resolve).has(note)));
      if (req.body.preview === true) {
        res.json({ cards: cards.map(card => ({ id: card.id, reviewCount: card.state.reviewCount })) });
        return;
      }
      res.json({ cards: renderCards(cards, resolve), undoId: await service.store.latestLocalEventId() });
    } catch (error) { next(error); }
  });

  router.get('/api/review-counts', async (req, res, next) => {
    try {
      const { due, fresh, nextDue } = typeof service.counts === 'function'
        ? await service.counts()
        : await service.queue().then(q => ({ due: q.due.length, fresh: q.fresh.length, nextDue: q.nextDue }));
      res.set('Cache-Control', 'no-store').json({ due, fresh, nextDue });
    } catch (error) { next(error); }
  });

  // 记一次复习。只读模式同样允许。
  router.post('/review/answer', writeHandler(async (req, res, next) => {
    try {
      const eventId = String(req.body.eventId || '').trim();
      const cardId = String(req.body.cardId || '').trim();
      const rating = Number(req.body.rating);
      if (!cardId) throw httpError(400, '缺少 cardId。');

      const recorded = await service.answer(cardId, rating, req.body.elapsedMs, eventId);
      // 间隔和角标优先共用写入后的快照。评分已保存，角标读取失败时由客户端另查。
      const options = { ids: new Set([cardId]) };
      let cards, counts;
      try {
        const snapshot = await service.readSnapshot?.();
        if (typeof snapshot?.withStates === 'function') {
          cards = await snapshot.withStates(options);
          counts = await snapshot.counts?.();
        }
      } catch {
        // 部分自定义服务只支持常规的 withStates，已读到的卡片仍可用于计算间隔。
      }
      cards ??= await service.withStates(options);
      const updated = cards.find(card => card.id === cardId);
      res.json({ ok: true, ...recorded, ...(updated && previewIntervals(updated.state, new Date(recorded.ts))),
        ...(counts && { counts: { due: counts.due, fresh: counts.fresh, nextDue: counts.nextDue } }) });
    } catch (error) {
      if (/Unknown rating/.test(error.message)) {
        next(httpError(400, '评分不合法。'));
        return;
      }
      next(error);
    }
  }));

  /** 撤销刚才那一次评分（只限本机日志的最后一条）。 */
  router.post('/review/undo', writeHandler(async (req, res, next) => {
    try {
      res.json(await service.undo(String(req.body.eventId || '')));
    } catch (error) {
      next(error);
    }
  }));

  /**
   * 一次复习结束后把事件日志提交推送。
   *
   * 只读模式也允许推送 reviews/ 下按设备分隔的追加式文件。
   * 必须先拉再推，避免其它设备的新提交导致 non-fast-forward。
   */
  router.post('/review/sync', writeHandler(async (req, res, next) => {
    try {
      if (!config.syncEnabled) {
        res.json({ ok: true, skipped: '同步未启用', disabled: true });
        return;
      }
      const message = `复习记录 ${new Date().toISOString()}`;
      const result = syncReviewNow
        ? await syncReviewNow(message)
        : await sync.syncReviewLogs(config.device, message);
      // 直接构造 app 的测试没有运行时包装；这种情况下路由负责拉取后的全量重扫。
      if (!syncReviewNow && result.changed && indexer) await indexer.scan();
      res.json(result);
    } catch (error) {
      next(error);
    }
  }));

  router.get('/api/card-decks', async (req, res, next) => {
    try { res.json(await listDeckFiles(config.vaultDir)); }
    catch (error) { next(error); }
  });

  /** 手写与划词建卡都追加到卡组文件，划词建卡额外保留来源。 */
  router.post('/cards/add', blockMarkdownWrite, writeHandler(async (req, res, next) => {
    try {
      const front = String(req.body.front || '').trim();
      const back = String(req.body.back || '');
      const deckFile = String(req.body.deckFile || 'inbox').trim();
      const source = String(req.body.source || '').trim();
      const type = CARD_TYPES.includes(req.body.type) ? req.body.type : DEFAULT_TYPE;

      if (!front) throw httpError(400, '卡片正面不能为空。');

      if (!isSafeRelativePath(`cards/${deckFile}.md`)) throw httpError(400, '卡片文件名不合法。');

      const result = await appendCard(config.vaultDir, {
        deckFile, front, back, source, type, checkDuplicate: req.body.allowDuplicate !== true
      });
      if (result.duplicate) {
        const fields = source ? '正面、背面和来源相同' : '正面和背面相同';
        res.status(409).json({ ok: false, duplicate: true, message: `「${result.deck}」已经有一张${fields}的卡片。` });
        return;
      }
      res.json({ ok: true, ...result });
    } catch (error) {
      next(error);
    }
  }));

  // ---------- 卡片管理 ----------

  const wantsJson = req => (req.get('accept') || '').includes('application/json');

  function stateLabel(card, nowIso, today) {
    if (card.suspended) return { label: '已暂停', tone: 'is-suspended' };
    if (card.state.state === State.New) return { label: '新卡', tone: 'is-new' };
    if (card.state.due <= nowIso) return { label: '到期', tone: 'is-due' };
    const date = toLocalDate(new Date(card.state.due));
    return { label: `下次 ${date === today ? '今天' : shortDate(date, today)}`, tone: '' };
  }

  router.get('/cards', async (req, res, next) => {
    try {
      const deck = String(req.query.deck || '');
      const all = await service.withStates();
      const current = (now || (() => new Date()))();
      const nowIso = current.toISOString();
      const today = toLocalDate(current);
      const cards = all
        .filter(card => !deck || card.deck === deck)
        .map(card => ({ ...card, status: stateLabel(card, nowIso, today) }));
      if (typeof db?.countOverdueTasks === 'function') {
        let totalDue = 0;
        for (let i = 0; i < all.length; i += 1) {
          const card = all[i];
          if (!card.suspended && card.state.state !== State.New && card.state.due <= nowIso) totalDue += 1;
        }
        res.locals.precomputedNavCounts = { overdue: db.countOverdueTasks(res.locals.today), review: totalDue };
      }
      res.render('cards', {
        title: deck ? `卡片 · ${deck}` : '全部卡片',
        deck,
        cards,
        canReview: cards.some(card => !card.suspended && (card.state.state === State.New || card.state.due <= nowIso)),
        defaultFile: await defaultDeckFile(deck, cards),
        decks: [...new Set(all.map(card => card.deck))].sort((a, b) => a.localeCompare(b, 'zh-CN')),
        returnTo: deck ? `/cards?deck=${encodeURIComponent(deck)}` : '/cards'
      });
    } catch (error) { next(error); }
  });

  router.get('/cards/edit', blockMarkdownWrite, async (req, res, next) => {
    try {
      const id = String(req.query.id || '');
      const card = (await service.allCards()).find(item => item.id === id);
      if (!card) throw httpError(404, '卡片不存在或已被删除。');
      res.render('card-edit', {
        title: '编辑卡片',
        card,
        expectedHash: card.sourceHash,
        deckFiles: await listDeckFiles(config.vaultDir),
        returnTo: safeReturn(req.query.returnTo, `/cards?deck=${encodeURIComponent(card.deck)}`)
      });
    } catch (error) { next(error); }
  });

  router.post('/cards/update', blockMarkdownWrite, writeHandler(async (req, res, next) => {
    try {
      const json = req.is('application/json');
      const result = await updateCard(config.vaultDir, {
        id: req.body.id,
        expectedHash: String(req.body.expectedHash || ''),
        front: req.body.front,
        back: req.body.back,
        deckFile: req.body.deckFile,
        // JSON 里不传就保持原样；传了按真假解析（字符串 "false" 不能算真）。
        // 表单里复选框没勾就不出现在请求里，所以表单总是明确设定。
        suspended: json ? (req.body.suspended === undefined ? undefined : isTrue(req.body.suspended)) : isTrue(req.body.suspended)
      });
      const redirect = safeReturn(req.body.returnTo, '/decks');
      if (wantsJson(req)) { res.json({ ok: true, ...result, redirect }); return; }
      res.redirect(redirect);
    } catch (error) { next(error); }
  }));

  // 只切换暂停状态：复习中途和卡片列表里一键操作；撤销时可带 expectedHash 防止覆盖外部修改。
  router.post('/cards/suspend', blockMarkdownWrite, writeHandler(async (req, res, next) => {
    try {
      const suspended = isTrue(req.body.suspended);
      const expectedHash = String(req.body.expectedHash || '');
      const result = await updateCard(config.vaultDir, { id: req.body.id, expectedHash, suspended });
      if (wantsJson(req)) {
        let status = suspended ? { label: '已暂停', tone: 'is-suspended' } : undefined;
        let deckCanReview;
        try {
          const current = (now || (() => new Date()))();
          const nowIso = current.toISOString();
          const all = await service.withStates();
          const found = all.find(item => item.id === req.body.id);
          if (found) {
            status = stateLabel(found, nowIso, toLocalDate(current));
            deckCanReview = all.some(item => item.deck === found.deck && !item.suspended
              && (item.state.state === State.New || item.state.due <= nowIso));
          }
        } catch {
          // 写入已经落盘：附带统计读取失败时不能把成功操作报成失败。
        }
        res.json({
          ok: true,
          suspended,
          ...result,
          ...(status ? { status } : {}),
          ...(typeof deckCanReview === 'boolean' ? { deckCanReview } : {})
        });
        return;
      }
      res.redirect(safeReturn(req.body.returnTo, '/decks'));
    } catch (error) { next(error); }
  }));

  router.post('/cards/delete', blockMarkdownWrite, writeHandler(async (req, res, next) => {
    try {
      const result = await deleteCard(config.vaultDir, { id: req.body.id, expectedHash: String(req.body.expectedHash || '') });
      if (wantsJson(req)) { res.json({ ok: true, ...result }); return; }
      const returnTo = safeReturn(req.body.returnTo, '/decks');
      setFlash(res, { message: '已删除卡片，可在「历史与草稿」恢复。', href: '/history', actionLabel: '查看历史' });
      // 从复习页进来删掉的卡，回到复习页会重新排队，不会再出现。
      res.redirect(returnTo);
    } catch (error) { next(error); }
  }));

  return router;
}

module.exports = { createReviewRoutes };
