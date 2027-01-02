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

  // 起始位置按连线关系排：每个节点挨着自己连线最多的邻居；没有更强邻居的节点是簇心，
  // 从画面中央往外排，簇越大越靠里，和最大一片不相连的簇与孤立节点从它外面起步。
  // 不分亲疏排成一张圆盘的话，叶片要穿过别的节点才能回到中心旁边，常常全卡在一侧，
  // 连线也多出许多交叉。这里只补缺少的坐标，已有位置的节点不动。
  function seedPositions(nodes, links, degrees, linkDistance) {
    const count = nodes.length;
    const stronger = (i, j) => degrees[i] > degrees[j] || (degrees[i] === degrees[j] && i < j);
    const placed = Uint8Array.from(nodes, n => Number(Number.isFinite(n.x) && Number.isFinite(n.y)));
    const parent = new Int32Array(count).fill(-1);
    const nearX = new Float64Array(count), nearY = new Float64Array(count), near = new Uint32Array(count);
    const relate = (i, j) => {
      if (stronger(j, i) && (parent[i] < 0 || stronger(j, parent[i]))) parent[i] = j;
      if (placed[j]) { nearX[i] += nodes[j].x; nearY[i] += nodes[j].y; near[i]++; }
    };
    const group = Int32Array.from(nodes, (_, i) => i);
    const find = i => { while (group[i] !== i) i = group[i] = group[group[i]]; return i; };
    for (const { a, b } of links) { relate(a, b); relate(b, a); group[find(a)] = find(b); }
    const members = new Uint32Array(count);
    for (let i = 0; i < count; i++) members[find(i)]++;

    // 父节点总排在子节点前面：倒着累加得到簇的大小，正着摆放时父节点已经就位。
    const order = Array.from(nodes, (_, i) => i).sort((i, j) => degrees[j] - degrees[i] || i - j);
    const size = new Uint32Array(count).fill(1);
    for (let k = count - 1; k >= 0; k--) {
      const i = order[k];
      if (parent[i] >= 0) size[parent[i]] += size[i];
    }
    const place = (i, x, y) => {
      const n = nodes[i];
      if (!Number.isFinite(n.x)) n.x = coord(x);
      if (!Number.isFinite(n.y)) n.y = coord(y);
    };

    const spread = seat => Math.sqrt(1 + seat / 24); // 一圈坐不下时逐渐排到更外圈
    const roots = order.filter(i => parent[i] < 0).sort((i, j) =>
      members[find(j)] - members[find(i)] || find(i) - find(j) || size[j] - size[i] || i - j);
    let area = 0, rim = 0, outside = false;
    roots.forEach((i, k) => {
      const reach = size[i] === 1 ? 0 : (linkDistance + 2 * nodes[i].r) * spread(size[i] - 1);
      if (!outside && find(i) !== find(roots[0])) { outside = true; area = Math.max(area, ((rim + reach) / 15) ** 2); }
      const own = size[i] === 1 ? 1 : size[i] * 4;
      const radius = k ? 15 * Math.sqrt(area + own / 2) : 0;
      area += own;
      rim = Math.max(rim, radius + reach);
      if (near[i]) place(i, nearX[i] / near[i], nearY[i] / near[i]);
      else place(i, radius * Math.cos(k * goldenAngle), radius * Math.sin(k * goldenAngle));
    });

    const seats = new Uint32Array(count);
    for (const i of order) {
      const p = parent[i];
      if (p < 0) continue;
      const seat = seats[p]++, hub = nodes[p], outer = nodes[parent[p]];
      // 簇心的邻居绕满一圈；再往下一层朝外侧展开，不折回上一层。
      const distance = (linkDistance + hub.r + nodes[i].r) * spread(seat);
      const angle = outer
        ? Math.atan2(hub.y - outer.y, hub.x - outer.x) + ((seat * 0.618034 + 0.5) % 1 - 0.5) * 1.2 * Math.PI
        : seat * goldenAngle;
      place(i, hub.x + distance * Math.cos(angle), hub.y + distance * Math.sin(angle));
    }
  }

  function createSimulation(data, edges, initialOptions = {}) {
    const ranked = data.map(n => ({ n, key: String(n.id), hash: hashId(String(n.id)) }))
      .sort((a, b) => a.hash - b.hash || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const nodes = ranked.map(({ n }) => {
      const r = n.r ?? n.radius;
      return { ...n, x: Number.isFinite(n.x) ? coord(n.x) : NaN, y: Number.isFinite(n.y) ? coord(n.y) : NaN, vx: 0, vy: 0,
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
    const [minLink, maxLink] = ranges.linkDistance;
    seedPositions(nodes, links, degrees, Number.isFinite(initialOptions.linkDistance)
      ? clamp(initialOptions.linkDistance, minLink, maxLink) : defaults.linkDistance);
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
    const nodeNext = new Int32Array(count), spatialOrder = new Int32Array(count);

    // 扁平类型数组四叉树池：每帧复写，零堆对象分配，消除 Barnes-Hut 推演期间的 GC 抖动。
    let cap = Math.max(64, count * 2);
    // 求力时每访问一个格子都要读取质心、边长、边界和最大半径。
    // 六个数连续存储，避免分别跳到六块数组，仍全部使用双精度。
    const STRIDE = 6, CX = 0, CY = 1, SIZE = 2, X = 3, Y = 4, MAX_R = 5;
    let geometry = new Float64Array(cap * STRIDE);
    let qMass = new Int32Array(cap), qFirst = new Int32Array(cap), qTail = new Int32Array(cap);
    let qChild = new Int32Array(cap * 4);
    let qNext = new Int32Array(cap);
    let cellCount = 0;

    function growPool() {
      const nextCap = cap * 2;
      const expanded = new Float64Array(nextCap * STRIDE);
      expanded.set(geometry);
      geometry = expanded;
      const resizeI32 = (src, scale = 1) => { const dst = new Int32Array(nextCap * scale); dst.set(src); return dst; };
      qMass = resizeI32(qMass); qFirst = resizeI32(qFirst); qTail = resizeI32(qTail);
      qChild = resizeI32(qChild, 4);
      qNext = new Int32Array(nextCap);
      cap = nextCap;
    }

    function allocCell(x, y, size) {
      if (cellCount >= cap) growPool();
      const id = cellCount++;
      const g = id * STRIDE;
      geometry[g + X] = x; geometry[g + Y] = y; geometry[g + SIZE] = size;
      geometry[g + CX] = 0; geometry[g + CY] = 0; geometry[g + MAX_R] = 0;
      qMass[id] = 0; qFirst[id] = -1; qTail[id] = -1;
      const base = id * 4;
      qChild[base] = -1; qChild[base + 1] = -1; qChild[base + 2] = -1; qChild[base + 3] = -1;
      return id;
    }

    function insertNode(rootId, nodeIndex) {
      let q = rootId;
      const nx = px[nodeIndex], ny = py[nodeIndex], nr = pr[nodeIndex];
      for (;;) {
        const g = q * STRIDE;
        const mass = qMass[q] + 1;
        qMass[q] = mass;
        geometry[g + CX] += (nx - geometry[g + CX]) / mass;
        geometry[g + CY] += (ny - geometry[g + CY]) / mass;
        if (nr > geometry[g + MAX_R]) geometry[g + MAX_R] = nr;

        const first = qFirst[q];
        if (first === -2) {
          const half = geometry[g + SIZE] * 0.5;
          const right = nx >= geometry[g + X] + half ? 1 : 0;
          const bottom = ny >= geometry[g + Y] + half ? 1 : 0;
          const slot = q * 4 + right + bottom * 2;
          let child = qChild[slot];
          if (child === -1) {
            child = allocCell(geometry[g + X] + (right ? half : 0), geometry[g + Y] + (bottom ? half : 0), half);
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
        if (geometry[g + SIZE] < 1e-5 || (nx === px[first] && ny === py[first])) {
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
          const half = geometry[g + SIZE] * 0.5;
          const right = ex >= geometry[g + X] + half ? 1 : 0;
          const bottom = ey >= geometry[g + Y] + half ? 1 : 0;
          const slot = q * 4 + right + bottom * 2;
          let child = qChild[slot];
          if (child === -1) {
            child = allocCell(geometry[g + X] + (right ? half : 0), geometry[g + Y] + (bottom ? half : 0), half);
            qChild[slot] = child;
          }
          insertNode(child, existing);
          existing = next;
        }
        const half = geometry[g + SIZE] * 0.5;
        const right = nx >= geometry[g + X] + half ? 1 : 0;
        const bottom = ny >= geometry[g + Y] + half ? 1 : 0;
        const slot = q * 4 + right + bottom * 2;
        let child = qChild[slot];
        if (child === -1) {
          child = allocCell(geometry[g + X] + (right ? half : 0), geometry[g + Y] + (bottom ? half : 0), half);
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

      // 父格总比孩子先分配。每帧一次写好跳过子树后的下一个格子，
      // 保持 0..3 的遍历和浮点累加顺序，每个节点求力无需再反复压栈。
      qNext[root] = -1;
      for (let q = 0; q < cellCount; q++) {
        if (qFirst[q] !== -2) continue;
        let next = qNext[q];
        for (let i = 3; i >= 0; i--) {
          const child = qChild[q * 4 + i];
          if (child < 0) continue;
          qNext[child] = next;
          next = child;
        }
        qFirst[q] = ~next; // 叶格存第一个节点，分支格用负数存第一个孩子。
      }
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
      // 将可能扩容的池数组绑定到局部变量，避免热循环中反复读取闭包槽位。
      const cells = geometry;
      const lqMass = qMass, lqFirst = qFirst, lqNext = qNext;
      const center = -options.centerStrength * 0.10 * alpha;
      const repelAlpha = alpha * options.repelStrength;
      const alphaOverlap = alpha * 0.42;

      // 同一叶区的节点相邻求力，提高缓存命中。各自只写 ax[i]/ay[i]，受力
      // 只读同一帧的位置快照，单个节点的累加次序不变。
      let cursor = 0;
      for (let cell = root; cell !== -1;) {
        const first = lqFirst[cell];
        if (first < 0) { cell = ~first; continue; }
        for (let j = first; j !== -1; j = nodeNext[j]) spatialOrder[cursor++] = j;
        cell = lqNext[cell];
      }
      for (let at = 0; at < count; at++) {
        const i = spatialOrder[at];
        const p = nodes[i];
        const nix = px[i], niy = py[i], nir = pr[i];
        let fx = nix * center, fy = niy * center;
        if (!pinned(p.fx) || !pinned(p.fy)) {
          let next = root;
          while (next !== -1) {
            const q = next;
            next = lqNext[q];
            const first = lqFirst[q];
            if (first >= 0) {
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
            const g = q * STRIDE;
            const dx = nix - cells[g + CX], dy = niy - cells[g + CY], d2 = dx * dx + dy * dy;
            const size = cells[g + SIZE];
            if (size * size < theta2 * d2) {
              // 只近似足够远的格子。与当前节点的碰撞圆相交的格子必须逐叶处理，
              // 同时保证当前节点不被它自己所在格子的总质量排斥。
              const rx = cells[g + X], ry = cells[g + Y];
              const xGap = nix < rx ? rx - nix : (nix > rx + size ? nix - rx - size : 0);
              const yGap = niy < ry ? ry - niy : (niy > ry + size ? niy - ry - size : 0);
              const rad = cells[g + MAX_R] + nir + padding;
              if (xGap * xGap + yGap * yGap > rad * rad) {
                const denom = d2 > minDist2 ? d2 : minDist2;
                const f = repelAlpha * lqMass[q] / (denom * Math.sqrt(d2));
                fx += dx * f; fy += dy * f;
                continue;
              }
            }
            next = ~first;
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
