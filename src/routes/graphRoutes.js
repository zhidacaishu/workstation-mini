const express = require('express');
const { buildGraphData } = require('../graph');
const { isNotePath } = require('../vault/paths');

function createGraphRoutes({ db, review, now }) {
  const router = express.Router();
  router.get('/graph', (req, res) => {
    const { focus, depth } = req.query;
    const title = typeof focus === 'string' && !focus.includes('\\') && isNotePath(focus) ? db.getNoteTitle(focus) : undefined;
    res.render('graph', { title: '关系图谱', focus: title === undefined ? '' : focus, focusTitle: title ?? '',
      depth: ['1', '2', '3'].includes(depth) ? Number(depth) : 1 });
  });
  router.get('/api/graph', async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await buildGraphData({ db, reviewService: review, now }));
  });
  return router;
}

module.exports = { createGraphRoutes };
