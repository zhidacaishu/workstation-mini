// 无 DOM、无时钟。浏览器按需驱动 tick，减弱动态效果与测试用 settle 同步推演。
(function expose(factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.workstationGraphPhysics = api;
})(function graphPhysics() {
  'use strict';

  const defaults = Object.freeze({ centerStrength: 0.06, repelStrength: 260, linkStrength: 0.35, linkDistance: 88 });
  const ranges = { centerStrength: [0, 0.30], repelStrength: [50, 800], linkStrength: [0.05, 1], linkDistance: [30, 220] };
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const theta2 = 0.8 ** 2;
  const halfDamping = Math.sqrt(0.80);
  const alphaMin = 0.001;
  const padding = 3;
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const coord = v => clamp(v, -1e7, 1e7);
  const pinned = v => Number.isFinite(v);

  function hashId(id) {
    let h = 2166136261;
    for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
    return h >>> 0;
  }

  // 同点或浮点精度耗尽时保留一个叶桶，不再递归平分（否则构树会栈溢出）。
  function cell(x, y, size) {
    return { x, y, size, mass: 0, cx: 0, cy: 0, maxR: 0, children: null, first: -1, rest: null };
  }

  function buildTree(nodes) {
    if (!nodes.length) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of nodes) {
      minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
    }
    const root = cell(minX, minY, Math.max(1, maxX - minX, maxY - minY) + 1);

    function addChild(q, index) {
      const p = nodes[index], half = q.size / 2;
      const right = p.x >= q.x + half, bottom = p.y >= q.y + half;
      const quadrant = Number(right) + 2 * Number(bottom);
      const child = q.children[quadrant] ??= cell(q.x + (right ? half : 0), q.y + (bottom ? half : 0), half);
      insert(child, index);
    }

    function insert(q, index) {
      const p = nodes[index];
      q.mass++;
      q.cx += (p.x - q.cx) / q.mass;
      q.cy += (p.y - q.cy) / q.mass;
      q.maxR = Math.max(q.maxR, p.r);
      if (q.children) return addChild(q, index);
      if (q.first < 0) { q.first = index; return; }
      const first = nodes[q.first];
      if (q.size < 1e-5 || (p.x === first.x && p.y === first.y)) {
        (q.rest ??= []).push(index);
        return;
      }
      q.children = new Array(4);
      addChild(q, q.first);
      if (q.rest) for (const i of q.rest) addChild(q, i);
      q.first = -1; q.rest = null;
      addChild(q, index);
    }

    for (let i = 0; i < nodes.length; i++) insert(root, i);
    return root;
  }

  function createSimulation(data, edges, initialOptions = {}) {
    const ranked = data.map(n => ({ n, key: String(n.id), hash: hashId(String(n.id)) }))
      .sort((a, b) => a.hash - b.hash || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const nodes = ranked.map(({ n }, i) => {
      const radius = 15 * Math.sqrt(i + 0.5), angle = i * goldenAngle;
      const r = n.r ?? n.radius;
      return { ...n, x: Number.isFinite(n.x) ? coord(n.x) : radius * Math.cos(angle),
        y: Number.isFinite(n.y) ? coord(n.y) : radius * Math.sin(angle), vx: 0, vy: 0,
        r: Number.isFinite(r) ? clamp(r, 1, 100) : clamp(5 + Math.sqrt(Math.max(0, Number(n.degree) || 0)), 5, 16) };
    });
    const index = new Map(nodes.map((p, i) => [p.id, i]));
    const links = [];
    const degrees = new Uint32Array(nodes.length);
    for (const { source, target } of edges) {
      const a = index.get(source), b = index.get(target);
      if (a == null || b == null || a === b) continue;
      links.push({ a, b });
      degrees[a]++; degrees[b]++;
    }
    links.sort((l, r) => l.a - r.a || l.b - r.b);
    for (const l of links) {
      // 高度节点分摊更多弹簧，不把星状网络的中心当作与每片叶子等重。
      l.bias = degrees[l.b] / (degrees[l.a] + degrees[l.b]);
      l.weight = 1 / Math.min(degrees[l.a], degrees[l.b]);
    }
    const options = { ...defaults };
    const minDist = Number.isFinite(initialOptions.minDist) ? clamp(initialOptions.minDist, 1, 100) : 8;
    const ax = new Float64Array(nodes.length), ay = new Float64Array(nodes.length);
    let alpha = nodes.length ? 1 : 0, target = 0, initialized = false;

    // 对称的确定性微扰：即使很多节点在同一位置，仍有方向、无净漂移，不需要 Math.random。
    function pairAngle(i, j) {
      const h = (Math.imul(Math.min(i, j) + 1, 2654435761) ^ Math.imul(Math.max(i, j) + 1, 1597334677)) >>> 0;
      return (h / 0x100000000) * 2 * Math.PI + (i < j ? 0 : Math.PI);
    }

    function repelPair(i, j) {
      if (i === j) return;
      const p = nodes[i], other = nodes[j];
      let dx = p.x - other.x, dy = p.y - other.y;
      let d = Math.sqrt(dx * dx + dy * dy);
      if (d < 1e-6) {
        const a = pairAngle(i, j);
        d = 1e-6; dx = d * Math.cos(a); dy = d * Math.sin(a);
      }
      const overlap = Math.max(0, p.r + other.r + padding - d);
      const f = alpha * (options.repelStrength / Math.max(d * d, minDist * minDist) + 0.42 * overlap) / d;
      ax[i] += dx * f; ay[i] += dy * f;
    }

    function visit(i, q) {
      if (!q.children) {
        repelPair(i, q.first);
        if (q.rest) for (const j of q.rest) repelPair(i, j);
        return;
      }
      const p = nodes[i], dx = p.x - q.cx, dy = p.y - q.cy, d2 = dx * dx + dy * dy;
      if (q.size * q.size < theta2 * d2) {
        // 只近似足够远的格子。与当前节点的碰撞圆相交的格子必须逐叶处理，
        // 同时保证当前节点不被它自己所在格子的总质量排斥。
        const xGap = Math.max(q.x - p.x, 0, p.x - q.x - q.size);
        const yGap = Math.max(q.y - p.y, 0, p.y - q.y - q.size);
        if (xGap * xGap + yGap * yGap > (q.maxR + p.r + padding) ** 2) {
          const f = alpha * options.repelStrength * q.mass / (Math.max(d2, minDist * minDist) * Math.sqrt(d2));
          ax[i] += dx * f; ay[i] += dy * f;
          return;
        }
      }
      for (let k = 0; k < 4; k++) if (q.children[k]) visit(i, q.children[k]);
    }

    function forces() {
      const root = buildTree(nodes);
      for (let i = 0; i < nodes.length; i++) {
        const p = nodes[i], center = -options.centerStrength * 0.10 * alpha;
        ax[i] = p.x * center; ay[i] = p.y * center;
        if (!pinned(p.fx) || !pinned(p.fy)) visit(i, root);
      }
      for (const l of links) {
        const a = nodes[l.a], b = nodes[l.b];
        let dx = b.x - a.x, dy = b.y - a.y;
        let d = Math.sqrt(dx * dx + dy * dy);
        if (d < 1e-6) {
          const angle = pairAngle(l.b, l.a);
          d = 1e-6; dx = d * Math.cos(angle); dy = d * Math.sin(angle);
        }
        const rest = options.linkDistance + a.r + b.r;
        const f = alpha * options.linkStrength * l.weight * (d - rest) / d;
        ax[l.a] += dx * f * l.bias; ay[l.a] += dy * f * l.bias;
        ax[l.b] -= dx * f * (1 - l.bias); ay[l.b] -= dy * f * (1 - l.bias);
      }
    }

    // 带阻尼的 velocity Verlet：两次半步冲量夹住移动。缓存上一步的末端力，
    // 之后每帧只构建一棵四叉树。钉住的轴先同步到指针，再计算邻居受力。
    function tick() {
      if (!alpha && !target) return false;
      for (const p of nodes) {
        if (pinned(p.fx)) { p.x = coord(p.fx); p.vx = 0; }
        if (pinned(p.fy)) { p.y = coord(p.fy); p.vy = 0; }
      }
      if (!initialized) { forces(); initialized = true; }
      for (let i = 0; i < nodes.length; i++) {
        const p = nodes[i];
        if (!pinned(p.fx)) { p.vx = clamp(p.vx * halfDamping + 0.5 * ax[i], -80, 80); p.x = coord(p.x + p.vx); }
        if (!pinned(p.fy)) { p.vy = clamp(p.vy * halfDamping + 0.5 * ay[i], -80, 80); p.y = coord(p.y + p.vy); }
      }
      alpha += (target - alpha) * 0.035;
      forces();
      for (let i = 0; i < nodes.length; i++) {
        const p = nodes[i];
        if (!pinned(p.fx)) p.vx = (p.vx + 0.5 * ax[i]) * halfDamping;
        if (!pinned(p.fy)) p.vy = (p.vy + 0.5 * ay[i]) * halfDamping;
      }
      if (target === 0 && alpha < alphaMin) {
        alpha = 0;
        for (const p of nodes) { p.vx = 0; p.vy = 0; }
      }
      return alpha > 0;
    }

    const sim = {
      nodes, tick,
      get alpha() { return alpha; },
      get alphaTarget() { return target; },
      get options() { return { ...options }; },
      settle(ticks = 200) {
        const count = Number.isFinite(ticks) ? Math.max(0, Math.floor(ticks)) : 0;
        for (let i = 0; i < count && tick(); i++) { /* 同步推演，不申请 RAF。 */ }
        return sim;
      },
      reheat(value = 0.65) {
        if (nodes.length && Number.isFinite(value)) alpha = Math.max(alpha, clamp(value, 0, 1));
        initialized = false;
        return sim;
      },
      setAlphaTarget(value) {
        if (Number.isFinite(value)) target = nodes.length ? clamp(value, 0, 1) : 0;
        if (!alpha && target) sim.reheat(target);
        return sim;
      },
      setOptions(patch) {
        for (const [key, [low, high]] of Object.entries(ranges)) {
          if (Number.isFinite(patch?.[key])) options[key] = clamp(patch[key], low, high);
        }
        return sim.reheat(0.55);
      }
    };
    return sim.setOptions(initialOptions);
  }

  return { defaults, createSimulation };
});
