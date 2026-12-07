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
    const count = nodes.length;
    const index = new Map(nodes.map((p, i) => [p.id, i]));
    const links = [];
    const degrees = new Uint32Array(count);
    for (const { source, target } of edges) {
      const a = index.get(source), b = index.get(target);
      if (a == null || b == null || a === b) continue;
      links.push({ a, b });
      degrees[a]++; degrees[b]++;
    }
    links.sort((l, r) => l.a - r.a || l.b - r.b);
    const linkCount = links.length;
    const linkA = new Int32Array(linkCount);
    const linkB = new Int32Array(linkCount);
    const linkBias = new Float64Array(linkCount);
    const linkWeight = new Float64Array(linkCount);
    for (let i = 0; i < linkCount; i++) {
      const l = links[i];
      linkA[i] = l.a;
      linkB[i] = l.b;
      // 高度节点分摊更多弹簧，不把星状网络的中心当作与每片叶子等重。
      linkBias[i] = degrees[l.b] / (degrees[l.a] + degrees[l.b]);
      linkWeight[i] = 1 / Math.min(degrees[l.a], degrees[l.b]);
    }
    const options = { ...defaults };
    const minDist = Number.isFinite(initialOptions.minDist) ? clamp(initialOptions.minDist, 1, 100) : 8;
    const minDist2 = minDist * minDist;
    const px = new Float64Array(count), py = new Float64Array(count), pr = new Float64Array(count);
    const ax = new Float64Array(count), ay = new Float64Array(count);
    const nodeNext = new Int32Array(count);

    // 扁平类型数组四叉树池：每帧复写，零堆对象分配，消除 Barnes-Hut 推演期间的 GC 抖动。
    let cap = Math.max(64, count * 4);
    let qx = new Float64Array(cap), qy = new Float64Array(cap), qSize = new Float64Array(cap);
    let qCx = new Float64Array(cap), qCy = new Float64Array(cap), qMaxR = new Float64Array(cap);
    let qMass = new Int32Array(cap), qFirst = new Int32Array(cap), qTail = new Int32Array(cap);
    let qChild = new Int32Array(cap * 4);
    let visitStack = new Int32Array(Math.max(256, cap));
    let cellCount = 0;

    function growPool() {
      const nextCap = cap * 2;
      const resizeF64 = src => { const dst = new Float64Array(nextCap); dst.set(src); return dst; };
      const resizeI32 = (src, scale = 1) => { const dst = new Int32Array(nextCap * scale); dst.set(src); return dst; };
      qx = resizeF64(qx); qy = resizeF64(qy); qSize = resizeF64(qSize);
      qCx = resizeF64(qCx); qCy = resizeF64(qCy); qMaxR = resizeF64(qMaxR);
      qMass = resizeI32(qMass); qFirst = resizeI32(qFirst); qTail = resizeI32(qTail);
      qChild = resizeI32(qChild, 4);
      if (visitStack.length < nextCap) visitStack = new Int32Array(nextCap);
      cap = nextCap;
    }

    function allocCell(x, y, size) {
      if (cellCount >= cap) growPool();
      const id = cellCount++;
      qx[id] = x; qy[id] = y; qSize[id] = size;
      qCx[id] = 0; qCy[id] = 0; qMaxR[id] = 0;
      qMass[id] = 0; qFirst[id] = -1; qTail[id] = -1;
      const base = id * 4;
      qChild[base] = -1; qChild[base + 1] = -1; qChild[base + 2] = -1; qChild[base + 3] = -1;
      return id;
    }

    function insertNode(rootId, nodeIndex) {
      let q = rootId;
      const nx = px[nodeIndex], ny = py[nodeIndex], nr = pr[nodeIndex];
      for (;;) {
        const mass = qMass[q] + 1;
        qMass[q] = mass;
        qCx[q] += (nx - qCx[q]) / mass;
        qCy[q] += (ny - qCy[q]) / mass;
        if (nr > qMaxR[q]) qMaxR[q] = nr;

        const first = qFirst[q];
        if (first === -2) {
          const half = qSize[q] * 0.5;
          const right = nx >= qx[q] + half ? 1 : 0;
          const bottom = ny >= qy[q] + half ? 1 : 0;
          const slot = q * 4 + right + bottom * 2;
          let child = qChild[slot];
          if (child === -1) {
            child = allocCell(qx[q] + (right ? half : 0), qy[q] + (bottom ? half : 0), half);
            qChild[slot] = child;
          }
          q = child;
          continue;
        }
        if (first === -1) {
          qFirst[q] = nodeIndex;
          qTail[q] = nodeIndex;
          nodeNext[nodeIndex] = -1;
          return;
        }
        // 同点或浮点精度耗尽时保留一个叶桶，不再递归平分（否则构树会栈溢出）。
        if (qSize[q] < 1e-5 || (nx === px[first] && ny === py[first])) {
          nodeNext[qTail[q]] = nodeIndex;
          qTail[q] = nodeIndex;
          nodeNext[nodeIndex] = -1;
          return;
        }
        // 分裂当前叶节点：把原有桶内节点依次下沉到对应象限。
        qFirst[q] = -2;
        qTail[q] = -1;
        let existing = first;
        while (existing !== -1) {
          const next = nodeNext[existing];
          nodeNext[existing] = -1;
          const ex = px[existing], ey = py[existing];
          const half = qSize[q] * 0.5;
          const right = ex >= qx[q] + half ? 1 : 0;
          const bottom = ey >= qy[q] + half ? 1 : 0;
          const slot = q * 4 + right + bottom * 2;
          let child = qChild[slot];
          if (child === -1) {
            child = allocCell(qx[q] + (right ? half : 0), qy[q] + (bottom ? half : 0), half);
            qChild[slot] = child;
          }
          insertNode(child, existing);
          existing = next;
        }
        const half = qSize[q] * 0.5;
        const right = nx >= qx[q] + half ? 1 : 0;
        const bottom = ny >= qy[q] + half ? 1 : 0;
        const slot = q * 4 + right + bottom * 2;
        let child = qChild[slot];
        if (child === -1) {
          child = allocCell(qx[q] + (right ? half : 0), qy[q] + (bottom ? half : 0), half);
          qChild[slot] = child;
        }
        q = child;
      }
    }

    function buildTree() {
      if (!count) return -1;
      cellCount = 0;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i < count; i++) {
        const x = px[i], y = py[i];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      const span = Math.max(1, maxX - minX, maxY - minY) + 1;
      const root = allocCell(minX, minY, span);
      for (let i = 0; i < count; i++) insertNode(root, i);
      return root;
    }

    let alpha = count ? 1 : 0, target = 0, initialized = false;

    // 对称的确定性微扰：即使很多节点在同一位置，仍有方向、无净漂移，不需要 Math.random。
    function pairAngle(i, j) {
      const h = (Math.imul(Math.min(i, j) + 1, 2654435761) ^ Math.imul(Math.max(i, j) + 1, 1597334677)) >>> 0;
      return (h / 0x100000000) * 2 * Math.PI + (i < j ? 0 : Math.PI);
    }

    function forces() {
      for (let i = 0; i < count; i++) {
        const p = nodes[i];
        px[i] = p.x; py[i] = p.y; pr[i] = p.r;
      }
      const root = buildTree();
      if (visitStack.length < cellCount + 4) {
        visitStack = new Int32Array(Math.max(visitStack.length * 2, cellCount + 4));
      }
      // 将可能扩容的池数组绑定到局部变量，避免热循环中反复读取闭包槽位。
      const lqx = qx, lqy = qy, lqSize = qSize;
      const lqCx = qCx, lqCy = qCy, lqMaxR = qMaxR;
      const lqMass = qMass, lqFirst = qFirst, lqChild = qChild;
      const lStack = visitStack;
      const center = -options.centerStrength * 0.10 * alpha;
      const repelAlpha = alpha * options.repelStrength;
      const alphaOverlap = alpha * 0.42;

      for (let i = 0; i < count; i++) {
        const p = nodes[i];
        const nix = px[i], niy = py[i], nir = pr[i];
        let fx = nix * center, fy = niy * center;
        if (root >= 0 && (!pinned(p.fx) || !pinned(p.fy))) {
          let sp = 0;
          lStack[sp++] = root;
          while (sp > 0) {
            const q = lStack[--sp];
            const first = lqFirst[q];
            if (first !== -2) {
              for (let j = first; j !== -1; j = nodeNext[j]) {
                if (i === j) continue;
                let dx = nix - px[j], dy = niy - py[j];
                let d2 = dx * dx + dy * dy;
                let d = Math.sqrt(d2);
                if (d < 1e-6) {
                  const a = pairAngle(i, j);
                  d = 1e-6; d2 = 1e-12;
                  dx = d * Math.cos(a); dy = d * Math.sin(a);
                }
                const overlap = nir + pr[j] + padding - d;
                const denom = d2 > minDist2 ? d2 : minDist2;
                const f = (repelAlpha / denom + (overlap > 0 ? alphaOverlap * overlap : 0)) / d;
                fx += dx * f; fy += dy * f;
              }
              continue;
            }
            const dx = nix - lqCx[q], dy = niy - lqCy[q], d2 = dx * dx + dy * dy;
            const size = lqSize[q];
            if (size * size < theta2 * d2) {
              // 只近似足够远的格子。与当前节点的碰撞圆相交的格子必须逐叶处理，
              // 同时保证当前节点不被它自己所在格子的总质量排斥。
              const rx = lqx[q], ry = lqy[q];
              const xGap = nix < rx ? rx - nix : (nix > rx + size ? nix - rx - size : 0);
              const yGap = niy < ry ? ry - niy : (niy > ry + size ? niy - ry - size : 0);
              const rad = lqMaxR[q] + nir + padding;
              if (xGap * xGap + yGap * yGap > rad * rad) {
                const denom = d2 > minDist2 ? d2 : minDist2;
                const f = repelAlpha * lqMass[q] / (denom * Math.sqrt(d2));
                fx += dx * f; fy += dy * f;
                continue;
              }
            }
            const base = q << 2;
            // 倒序入栈以保持与 0..3 顺序遍历完全一致的浮点累加次序。
            const c3 = lqChild[base + 3]; if (c3 !== -1) lStack[sp++] = c3;
            const c2 = lqChild[base + 2]; if (c2 !== -1) lStack[sp++] = c2;
            const c1 = lqChild[base + 1]; if (c1 !== -1) lStack[sp++] = c1;
            const c0 = lqChild[base];     if (c0 !== -1) lStack[sp++] = c0;
          }
        }
        ax[i] = fx; ay[i] = fy;
      }

      const linkAlpha = alpha * options.linkStrength;
      const linkDist = options.linkDistance;
      for (let i = 0; i < linkCount; i++) {
        const a = linkA[i], b = linkB[i];
        let dx = px[b] - px[a], dy = py[b] - py[a];
        let d = Math.sqrt(dx * dx + dy * dy);
        if (d < 1e-6) {
          const angle = pairAngle(b, a);
          d = 1e-6; dx = d * Math.cos(angle); dy = d * Math.sin(angle);
        }
        const rest = linkDist + pr[a] + pr[b];
        const f = linkAlpha * linkWeight[i] * (d - rest) / d;
        const bias = linkBias[i];
        const fx = dx * f, fy = dy * f;
        ax[a] += fx * bias; ay[a] += fy * bias;
        ax[b] -= fx * (1 - bias); ay[b] -= fy * (1 - bias);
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
