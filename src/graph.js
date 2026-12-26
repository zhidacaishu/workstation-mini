const { buildResolver } = require('./vault/wikilink');
const { cardNotePaths, readContextCards } = require('./noteContext');
const { State } = require('./review');
const { sectionName } = require('./viewHelpers');

/** A read-only snapshot. Only explicit links contribute to a note's degree: turning
 * tag display on or off must not turn an otherwise isolated note into a hub. */
async function buildGraphData({ db, reviewService, now = () => new Date() }) {
  const cards = await readContextCards(reviewService);
  const nowIso = (typeof now === 'function' ? now() : now).toISOString();
  const rows = db.graphRows();
  const nodes = new Map();
  const sections = new Set();
  const edges = [];
  const stats = { notes: rows.notes.length, links: 0, missing: 0, tags: 0 };
  for (const { path, title, section, mtimeMs } of rows.notes) {
    sections.add(section);
    nodes.set(path, { id: path, type: 'note', title: title || path, section, mtimeMs,
      isCalendar: section === 'calendar', tags: [], degree: 0, inDegree: 0, outDegree: 0,
      cardCount: 0, activeCardCount: 0, dueCardCount: 0, fragileCardCount: 0 });
  }
  // Use the exact same filename ambiguity rules as the reader, without a second SQL scan.
  const resolve = buildResolver(nodes.keys());
  const pathsFor = reviewService?.cardNotePaths || cardNotePaths;
  for (const card of cards || []) {
    for (const id of pathsFor(card, resolve)) {
      const node = nodes.get(id);
      node.cardCount++;
      if (!card.suspended) node.activeCardCount++;
      if (!card.suspended && card.state.state !== State.New && card.state.due <= nowIso) node.dueCardCount++;
      if (!card.suspended && card.state.lapses >= 2) node.fragileCardCount++;
    }
  }

  const pairs = new Map();
  for (const { source, target, resolved } of rows.links) {
    const from = nodes.get(source);
    if (!from || resolved === source) continue;
    if (!resolved) {
      if (resolve.isAmbiguous(target)) continue;
      const id = 'missing:' + target;
      if (!nodes.has(id)) {
        nodes.set(id, { id, type: 'missing', title: target, degree: 0 });
        stats.missing++;
      }
      edges.push({ type: 'missing', source, target: id });
      nodes.get(id).degree++;
      from.outDegree++;
      from.degree++;
      continue;
    }
    const to = nodes.get(resolved);
    if (!to) continue;
    // 无向边按端点对象查重，不为每条边复制路径并序列化。
    const left = source < resolved ? from : to;
    const right = left === from ? to : from;
    let targets = pairs.get(left);
    if (!targets) pairs.set(left, (targets = new Map()));
    const prior = targets.get(right);
    if (prior) {
      // A basename and an explicit path may both resolve to the same endpoint.
      if (prior.source === source || prior.bidirectional) continue;
      prior.bidirectional = true;
    } else {
      const edge = { type: 'link', source, target: resolved, bidirectional: false };
      targets.set(right, edge);
      edges.push(edge);
      from.degree++;
      to.degree++;
      stats.links++;
    }
    from.outDegree++;
    to.inDegree++;
  }
  for (const { path, tag } of rows.tags) {
    const note = nodes.get(path);
    if (!note) continue;
    note.tags.push(tag);
    const id = 'tag:' + tag;
    if (!nodes.has(id)) {
      nodes.set(id, { id, type: 'tag', title: tag, degree: 0 });
      stats.tags++;
    }
    nodes.get(id).degree++;
    edges.push({ type: 'tag', source: path, target: id });
  }
  return { nodes: [...nodes.values()], edges, sections: [...sections].sort().map(id => ({ id, label: sectionName(id) })), stats, cardsAvailable: cards !== null };
}

module.exports = { buildGraphData };
