const express = require('express');
const { buildGraphData } = require('../graph');
const { isNotePath } = require('../vault/paths');

const MAX_GRAPH_BYTES = 2 * 1024 * 1024;

function createGraphRoutes({ db, review, now }) {
  const router = express.Router();
  const graphs = new WeakMap();
  router.get('/graph', (req, res) => {
    const { focus, depth } = req.query;
    const title = typeof focus === 'string' && !focus.includes('\\') && isNotePath(focus) ? db.getNoteTitle(focus) : undefined;
    res.render('graph', { title: '关系图谱', focus: title === undefined ? '' : focus, focusTitle: title ?? '',
      depth: ['1', '2', '3'].includes(depth) ? Number(depth) : 1 });
  });
  router.get('/api/graph', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const snapshot = review?.readSnapshot ? await review.readSnapshot().catch(() => null) : review;
    const revision = db.indexRevision?.();
    if (revision == null || !snapshot || snapshot === review) {
      return res.json(await buildGraphData({ db, reviewService: snapshot, now }));
    }
    // 每次仍检查索引、卡组和日志。相同快照内每张卡的到期时刻固定，
    // 到期集合随时间单调变化，因此总数相同意味着集合相同（也适用于回拨）。
    const at = typeof now === 'function' ? now() : now ?? new Date();
    const { due } = snapshot.counts({ at });
    const cached = graphs.get(snapshot);
    res.type('application/json');
    if (cached?.revision === revision && cached.due === due) return res.send(cached.body);
    graphs.delete(snapshot);
    const graph = await buildGraphData({ db, reviewService: snapshot, now: at });
    const body = Buffer.from(JSON.stringify(graph));
    // 只保留一份有大小上限的响应，不保留整组节点、边或旧的卡片快照。
    if (graph.cardsAvailable && body.length <= MAX_GRAPH_BYTES) graphs.set(snapshot, { revision, due, body });
    res.send(body);
  });
  return router;
}

module.exports = { createGraphRoutes };
