(() => {
  'use strict';
  const root = document.querySelector('[data-graph]');
  if (!root) return;
  const $ = s => root.querySelector(s);
  const canvas = $('canvas'), ctx = canvas.getContext('2d');
  const search = $('.graph-search input'), drawer = $('#graph-drawer'), toggle = $('.graph-toggle');
  const tip = $('.graph-tooltip'), selection = $('.graph-selection'), legend = $('.graph-legend');
  const message = $('.graph-message'), directory = $('.graph-directory');
  const focus = root.dataset.focus, depth = Number(root.dataset.depth), readOnly = root.dataset.readonly === '1';
  const motion = matchMedia('(prefers-reduced-motion: reduce)'), wide = matchMedia('(min-width: 1080px)');
  const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
  const create = (tag, text) => { const el = document.createElement(tag); if (text != null) el.textContent = text; return el; };
  const filterFields = [...root.querySelectorAll('[data-filter]')];
  const sliders = [...root.querySelectorAll('[data-option]')];
  const sectionKeys = ['research', 'experiments', 'reading', 'learning', 'inbox', 'calendar'];
  const options = {}, flags = {}, prefsKey = 'graph-preferences-v1';
  // 桌面服务每次启动可能换端口。cookie 按主机共享，旧端口里的偏好在可读时迁移。
  function readCookie(name) {
    try {
      const pair = document.cookie.split(';').map(part => part.trim()).find(part => part.startsWith(name + '='));
      return pair ? decodeURIComponent(pair.slice(name.length + 1)) : null;
    } catch { return null; }
  }
  function writeCookie(name, value) {
    try { document.cookie = name + '=' + encodeURIComponent(value) + '; Path=/; Max-Age=31536000; SameSite=Strict'; }
    catch { /* 禁用 cookie 时仍可使用当前端口的偏好。 */ }
  }
  function readLocal(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }
  function writeLocal(key, value) {
    try { localStorage.setItem(key, value); } catch { /* 本地存储不可用时仍写 cookie。 */ }
  }
  let excluded = new Set();
  function preferences(saved = {}) {
    for (const input of filterFields) {
      const key = input.dataset.filter;
      flags[key] = input.checked = typeof saved[key] === 'boolean' ? saved[key] : input.defaultChecked;
    }
    for (const input of sliders) {
      const key = input.dataset.option;
      input.value = Number.isFinite(saved[key]) ? saved[key] : input.defaultValue;
      options[key] = input.valueAsNumber;
      input.nextElementSibling.value = input.value;
    }
    excluded = new Set(Array.isArray(saved.excluded) ? saved.excluded.filter(s => typeof s === 'string') : []);
  }
  function save() {
    const saved = { ...flags, ...options, excluded: [...excluded] };
    writeLocal(prefsKey, JSON.stringify(saved));
    // 分区名可能包含中文。按编码后的长度给 cookie 留出头部空间，本地仍保存完整列表。
    saved.excluded = [];
    let length = encodeURIComponent(JSON.stringify(saved)).length;
    for (const id of excluded) {
      const extra = encodeURIComponent(JSON.stringify(id)).length + (saved.excluded.length ? 3 : 0);
      if (length + extra > 3800) continue;
      saved.excluded.push(id); length += extra;
    }
    writeCookie('graph_prefs', JSON.stringify(saved));
  }
  function parsePreferences(value) {
    try {
      const saved = JSON.parse(value);
      return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : null;
    } catch { return null; }
  }
  const cookiePrefs = parsePreferences(readCookie('graph_prefs'));
  const legacyPrefs = cookiePrefs ? null : parsePreferences(readLocal(prefsKey));
  preferences(cookiePrefs || legacyPrefs || {});
  if (legacyPrefs) save();

  let snapshot, sim, nodes = new Map(), edges = [], neighbors = new Map(), sections = new Map();
  let selected = null, hovered = null, matches = new Set(), ranked = [];
  let width = 0, height = 0, dpr = 1, scale = 1, scalePow = 1, tx = 0, ty = 0, autoFit = true;
  let frame = 0, lastFrame = 0, drag = null, pinch = null;
  let tipWidth = 0, tipHeight = 0;
  const pointers = new Map();
  let theme, dots;
  const gridMatrix = typeof DOMMatrix === 'function' ? new DOMMatrix() : null;
  const sectionColor = id => sectionKeys.includes(id) ? id : 'inbox';
  const colorKey = n => n.type === 'note' ? sectionColor(n.section) : n.type;
  const sectionLabel = n => n.type === 'tag' ? '标签' : n.type === 'missing' ? '待建双链' : sections.get(n.section) || n.section || '根目录';
  const radius = n => (n.type === 'tag' ? 4.2 : clamp(4.8 + 1.55 * Math.sqrt(n.degree || 0), 4.8, 14.5)) * options.nodeSize;
  const visualRadius = n => clamp(n.r * scalePow, 1.8, 17 * options.nodeSize);
  const nodeUrl = n => n.type === 'note' ? '/note/' + n.id.split('/').map(encodeURIComponent).join('/')
    : n.type === 'tag' ? '/search?tag=' + encodeURIComponent(n.title)
    : n.type === 'missing' && !readOnly ? '/new?path=' + encodeURIComponent(n.id.slice('missing:'.length)) : null;
  function neighborsFor(list) {
    const map = new Map();
    for (const { source: a, target: b } of list) {
      if (!map.has(a)) map.set(a, new Set());
      if (!map.has(b)) map.set(b, new Set());
      map.get(a).add(b); map.get(b).add(a);
    }
    return map;
  }
  function visibleGraph() {
    let visible = snapshot.nodes.filter(n => n.id === focus || (n.type === 'missing' ? flags.missing : n.type === 'tag' ? flags.tags
      : !excluded.has(n.section) && (!n.isCalendar || flags.calendar)));
    const ids = new Set(visible.map(n => n.id));
    const links = snapshot.edges.filter(e => ids.has(e.source) && ids.has(e.target));
    const adj = neighborsFor(links);
    if (focus) {
      const visited = new Set([focus]);
      let frontier = [focus];
      for (let hop = 0; hop < depth && frontier.length; hop++) {
        const next = [];
        for (const id of frontier) for (const neighbor of adj.get(id) || []) {
          if (!visited.has(neighbor)) { visited.add(neighbor); next.push(neighbor); }
        }
        frontier = next;
      }
      visible = visible.filter(n => visited.has(n.id));
    }
    visible = visible.filter(n => n.id === focus || adj.has(n.id) || (n.type === 'note' && flags.isolates));
    // 全局模式这里只会删掉没有边的点，连线和邻接表已经是最终结果。
    if (!focus) return { visible, links, adjacent: adj };
    const kept = new Set(visible.map(n => n.id));
    const scoped = links.filter(e => kept.has(e.source) && kept.has(e.target));
    return { visible, links: scoped, adjacent: neighborsFor(scoped) };
  }

  function graphMessage(title, text, { label, href, action } = {}) {
    message.hidden = !title;
    message.querySelector('h2').textContent = title || '';
    message.querySelector('p').textContent = text || '';
    const a = message.querySelector('a'), button = message.querySelector('button');
    a.hidden = !href; button.hidden = !action; button.onclick = action || null;
    if (href) { a.href = href; a.textContent = label; }
    if (action) button.textContent = label;
  }
  function rebuild() {
    if (!snapshot) return;
    cancelGesture();
    const { visible, links, adjacent } = visibleGraph();
    const data = visible.map(n => {
      const old = nodes.get(n.id);
      return { ...n, r: radius(n), ...(old && { x: old.x, y: old.y }) };
    });
    sim = window.workstationGraphPhysics.createSimulation(data, links, options);
    nodes = new Map(sim.nodes.map(n => [n.id, n]));
    edges = links.map(e => ({ ...e, a: nodes.get(e.source), b: nodes.get(e.target), opacity: 1 }));
    neighbors = adjacent;
    ranked = [...sim.nodes].sort((a, b) => b.degree - a.degree || a.title.localeCompare(b.title, 'zh-CN'));
    root.dataset.nodeCount = String(nodes.size); root.dataset.edgeCount = String(edges.length);
    $('.graph-count').textContent = `${nodes.size} 个节点 · ${edges.length} 条连线` + (snapshot.cardsAvailable ? '' : ' · 关联卡片暂时无法读取');
    setHover(null); select(nodes.get(selected?.id)); updateSearch();
    if (!snapshot.nodes.length) {
      graphMessage('图谱里还没有笔记', '笔记中的 [[双链]] 会在这里连接成图。', readOnly ? {} : { label: '新建笔记', href: '/new' });
    } else if (!nodes.size) {
      graphMessage('没有符合筛选的节点', '调整分区或节点类型，再看看其他关系。', { label: '重置筛选', action: reset });
    } else graphMessage('');
    sim.settle(motion.matches ? 200 : (data.length > 300 ? 6 : 40));
    fit(); requestDraw();
  }
  function reset() { preferences(); save(); refreshSections(); rebuild(); }
  function makeDot(key, cls) {
    const dot = create('i'); dot.className = 'graph-dot' + (cls ? ' ' + cls : '');
    dot.style.setProperty('--dot-color', `var(--graph-${key})`); dot.setAttribute('aria-hidden', 'true'); return dot;
  }
  function refreshSections() {
    const chips = $('.graph-sections'), list = legend.querySelector('ul'); chips.replaceChildren(); list.replaceChildren();
    const addLegend = (key, label, cls) => { const li = create('li'); li.append(makeDot(key, cls), document.createTextNode(label)); list.append(li); };
    for (const [id, label] of sections) {
      if (id === 'calendar') {
        if (flags.calendar) addLegend('calendar', label);
        continue;
      }
      const key = sectionColor(id), chip = create('button'); chip.type = 'button'; chip.className = 'graph-chip';
      chip.setAttribute('aria-pressed', String(!excluded.has(id))); chip.append(makeDot(key), document.createTextNode(label));
      chip.addEventListener('click', () => {
        if (excluded.has(id)) excluded.delete(id); else excluded.add(id);
        chip.setAttribute('aria-pressed', String(!excluded.has(id))); save(); rebuild();
      });
      chips.append(chip); addLegend(key, label);
    }
    if (flags.tags) addLegend('tag', '标签', 'is-tag');
    if (flags.missing) addLegend('missing', '待建双链', 'is-missing');
  }
  let loading = false;
  async function load() {
    if (loading) return;
    loading = true; $('[data-graph-tool="refresh"]').disabled = true;
    try {
      const response = await fetch('/api/graph', { cache: 'no-store' });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (focus && !data.nodes.some(n => n.id === focus)) { location.replace('/graph'); return; }
      snapshot = data; sections = new Map(data.sections.map(s => [s.id, s.label || s.id || '根目录']));
      refreshSections(); rebuild();
    } catch {
      $('.graph-count').textContent = '图谱数据未能载入';
      graphMessage('暂时无法读取图谱', '可以重新获取资料库中的关系。', { label: '重试', action: load });
    } finally { loading = false; $('[data-graph-tool="refresh"]').disabled = false; }
  }

  // World coordinates stay with the simulation. The camera and hit testing use CSS pixels,
  // not backing-store pixels, so dragging and labels agree on Retina screens.
  function viewport() {
    const reserve = !drawer.hidden && wide.matches ? drawer.offsetWidth + 38 : 0;
    const top = $('.graph-top').offsetHeight + 36, bottom = 65;
    const w = Math.max(40, width - reserve - 52), h = Math.max(40, height - top - bottom);
    return { x: (width - reserve) / 2, y: top + h / 2, w, h };
  }
  function fit() {
    autoFit = true;
    if (!sim?.nodes.length || !width || !height) return;
    const v = viewport(); let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const n of sim.nodes) {
      left = Math.min(left, n.x - n.r); right = Math.max(right, n.x + n.r);
      top = Math.min(top, n.y - n.r); bottom = Math.max(bottom, n.y + n.r);
    }
    const center = nodes.get(focus), x = center?.x ?? (left + right) / 2, y = center?.y ?? (top + bottom) / 2;
    // 节点少时允许放得更大一些，小图不再缩在画布中央。
    scale = clamp(Math.min(v.w / (2 * Math.max(x-left, right-x) + 72), v.h / (2 * Math.max(y-top, bottom-y) + 56)), 0.035, 2);
    scalePow = Math.pow(scale, 0.72);
    tx = v.x - x * scale; ty = v.y - y * scale; requestDraw();
  }
  function zoom(factor, x, y) {
    const next = clamp(scale * factor, 0.035, 5.5);
    tx = x - (x - tx) * next / scale; ty = y - (y - ty) * next / scale;
    autoFit = false; scale = next; scalePow = Math.pow(scale, 0.72); requestDraw();
  }
  function centerOn(n) {
    select(n); const v = viewport(); zoom(Math.max(1, 1.65 / scale), v.x, v.y);
    tx = v.x - n.x * scale; ty = v.y - n.y * scale; requestDraw();
  }
  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight, ratio = window.devicePixelRatio || 1;
    if (w === width && h === height && ratio === dpr) return;
    tx += (w - width)/2; ty += (h - height)/2; width = w; height = h; dpr = ratio;
    canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio);
    if (autoFit) fit(); requestDraw();
  }
  function colors() {
    const style = getComputedStyle(root), token = name => style.getPropertyValue('--' + name).trim();
    theme = Object.fromEntries(['grid','edge','label','tag','missing',...sectionKeys].map(k => [k, token('graph-' + k)]));
    for (const k of ['bg','accent','font-sans']) theme[k] = token(k);
    const tile = create('canvas'); tile.width = tile.height = 48;
    const pen = tile.getContext('2d'); pen.fillStyle = theme.grid; pen.beginPath(); pen.arc(24,24,1.4,0,Math.PI*2); pen.fill();
    dots = ctx.createPattern(tile, 'repeat'); requestDraw();
  }
  function requestDraw() { if (!frame && !document.hidden) frame = requestAnimationFrame(draw); }
  const circle = (x, y, r) => { ctx.beginPath(); ctx.arc(x, y, r, 0, 2 * Math.PI); };
  function arrow(x, y, ux, uy) {
    ctx.moveTo(x - ux * 5 - uy * 2.6, y - uy * 5 + ux * 2.6); ctx.lineTo(x, y);
    ctx.lineTo(x - ux * 5 + uy * 2.6, y - uy * 5 - ux * 2.6);
  }
  // 悬停或选中节点时，它的连线换成这个节点的分区色（半透明），一眼看出它连向哪里。
  function drawEdge(e, active, style) {
    const ax = tx + e.a.x * scale, ay = ty + e.a.y * scale, bx = tx + e.b.x * scale, by = ty + e.b.y * scale;
    if (Math.min(ax, bx) > width || Math.max(ax, bx) < 0 || Math.min(ay, by) > height || Math.max(ay, by) < 0) return;
    // 相邻连线常有相同样式。仍按原来的顺序逐条描边，保留交叉处的透明度叠加。
    if (style.active !== active || style.type !== e.type || style.opacity !== e.opacity) {
      ctx.strokeStyle = active ? theme[colorKey(active)] : theme.edge; ctx.lineWidth = active ? 1.6 : 1.1;
      ctx.globalAlpha = e.opacity * (active ? 0.62 : e.type === 'tag' ? 0.6 : 1);
      ctx.setLineDash(e.type === 'missing' ? [3,4] : []);
      style.active = active; style.type = e.type; style.opacity = e.opacity;
    }
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    if (!flags.arrows || e.type !== 'link') return;
    const d = Math.hypot(bx - ax, by - ay);
    const ra = visualRadius(e.a), rb = visualRadius(e.b);
    if (d < ra + rb + 14) return;
    const ux = (bx - ax) / d, uy = (by - ay) / d;
    ctx.beginPath(); arrow(bx - ux*(rb+2), by - uy*(rb+2), ux, uy);
    if (e.bidirectional) arrow(ax + ux*(ra+2), ay + uy*(ra+2), -ux, -uy);
    ctx.stroke();
  }
  function drawNode(n, emphasized) {
    const x = n.sx = tx + n.x * scale, y = n.sy = ty + n.y * scale, r = visualRadius(n);
    if (x < -r || y < -r || x > width+r || y > height+r) return;
    ctx.globalAlpha = n.opacity; const ink = theme[colorKey(n)];
    // 光晕和描边都用节点自己的分区色：选中谁就亮谁，不再统一套强调蓝。
    if (n.id === focus || emphasized) {
      circle(x,y,r+6); ctx.fillStyle = ink; ctx.globalAlpha *= 0.18; ctx.fill(); ctx.globalAlpha = n.opacity;
      ctx.strokeStyle = ink; ctx.lineWidth = 1.2; if (emphasized) ctx.stroke();
    }
    // 一圈底色把节点和穿过它的连线隔开，节点边缘更干净。
    if (n.type !== 'missing') { circle(x,y,r+1.5); ctx.fillStyle = theme.bg; ctx.fill(); }
    ctx.fillStyle = ink;
    if (n.type === 'tag') {
      ctx.beginPath(); ctx.moveTo(x,y-r); ctx.lineTo(x+r,y); ctx.lineTo(x,y+r); ctx.lineTo(x-r,y); ctx.closePath(); ctx.fill();
    } else {
      circle(x,y,r); if (n.type === 'missing') {
        ctx.fillStyle = theme.bg; ctx.fill(); ctx.strokeStyle = ink; ctx.lineWidth = 1.4; ctx.setLineDash([3,2]); ctx.stroke(); ctx.setLineDash([]);
      } else ctx.fill();
    }
  }
  // Index screen-space rectangles in tiles. Test the actual bounds within a tile:
  // two close labels need not collide just because they touched the same tile.
  const labelGrid = new Map();
  let labelCap = 256;
  let boxLeft = new Float64Array(labelCap), boxRight = new Float64Array(labelCap);
  let boxTop = new Float64Array(labelCap), boxBottom = new Float64Array(labelCap);
  let boxCount = 0;
  function resetLabelGrid() {
    labelGrid.clear();
    boxCount = 0;
  }
  function reserveBox(left, right, top, bottom) {
    if (boxCount >= labelCap) {
      labelCap *= 2;
      const grow = src => { const dst = new Float64Array(labelCap); dst.set(src); return dst; };
      boxLeft = grow(boxLeft); boxRight = grow(boxRight); boxTop = grow(boxTop); boxBottom = grow(boxBottom);
    }
    const id = boxCount++;
    boxLeft[id] = left; boxRight[id] = right; boxTop[id] = top; boxBottom[id] = bottom;
    const r0 = Math.floor(top / 32), r1 = Math.floor(bottom / 32);
    const c0 = Math.floor(left / 32), c1 = Math.floor(right / 32);
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const key = row * 65536 + col, bucket = labelGrid.get(key);
        if (bucket) bucket.push(id); else labelGrid.set(key, [id]);
      }
    }
  }
  function overlapsBox(left, right, top, bottom) {
    const r0 = Math.floor(top / 32), r1 = Math.floor(bottom / 32);
    const c0 = Math.floor(left / 32), c1 = Math.floor(right / 32);
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const bucket = labelGrid.get(row * 65536 + col);
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const id = bucket[i];
          if (left < boxRight[id] && right > boxLeft[id] && top < boxBottom[id] && bottom > boxTop[id]) return true;
        }
      }
    }
    return false;
  }
  const labelDone = new Set();
  const candX = new Float64Array(8), candY = new Float64Array(8);
  function labels(active, adjacent) {
    resetLabelGrid(); labelDone.clear();
    ctx.font = `12px ${theme['font-sans']}`; ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.lineJoin = 'round';
    ctx.strokeStyle = theme.bg; ctx.lineWidth = 3.5; ctx.fillStyle = theme.label;
    for (const n of nodes.values()) {
      const r = visualRadius(n) + 1;
      if (n.sx + r >= 0 && n.sx - r < width && n.sy + r >= 0 && n.sy - r < height) {
        reserveBox(n.sx - r, n.sx + r, n.sy - r, n.sy + r);
      }
    }
    function place(n, priority) {
      if (!n || labelDone.has(n.id)) return;
      // 排名列表中每个节点恰好出现一次，只需记住提前放置过的节点。
      if (priority) labelDone.add(n.id);
      const alpha = priority ? 1 : clamp((scale + Math.min(0.9, Math.sqrt(n.degree || 0)/5) - options.labelThreshold) / 0.42, 0, 1);
      if (alpha < 0.05 || n.sx < 0 || n.sx > width || n.sy < 0 || n.sy > height) return;
      const text = n.shortTitle ??= n.title.length > 22 ? [...n.title].slice(0,21).join('') + '…' : n.title;
      const half = (n.labelWidth ??= ctx.measureText(text).width) / 2 + 2;
      const gap = visualRadius(n) + (n.id === focus || priority ? 9 : 5);
      const { sx, sy } = n;
      candX[0] = sx; candY[0] = sy + gap;
      candX[1] = sx; candY[1] = sy - gap - 15;
      candX[2] = sx + gap + half; candY[2] = sy - 7;
      candX[3] = sx - gap - half; candY[3] = sy - 7;
      candX[4] = sx + half; candY[4] = sy + gap;
      candX[5] = sx - half; candY[5] = sy + gap;
      candX[6] = sx + half; candY[6] = sy - gap - 15;
      candX[7] = sx - half; candY[7] = sy - gap - 15;
      for (let i = 0; i < 8; i++) {
        const x = candX[i], y = candY[i];
        const left = x - half, right = x + half, top = y - 1, bottom = y + 14;
        if (left < 0 || right > width || top < 0 || bottom > height || overlapsBox(left, right, top, bottom)) continue;
        reserveBox(left, right, top, bottom);
        ctx.globalAlpha = n.opacity * alpha; ctx.strokeText(text, x, y); ctx.fillText(text, x, y);
        return;
      }
    }
    place(active,true); place(nodes.get(focus),true);
    for (const n of matches) place(n,true);
    if (adjacent) for (const id of adjacent) place(nodes.get(id),true);
    for (const n of ranked) place(n,false);
  }
  function draw(now) {
    frame = 0; if (!ctx || !theme || !width || !height) return;
    scalePow = Math.pow(scale, 0.72);
    const busy = !motion.matches && sim?.tick();
    // When a sleeping graph wakes, the idle time isn't part of the hover transition.
    const increment = motion.matches ? 1 : clamp((now - lastFrame) / 140, 0.025, 0.20); lastFrame = now;
    let fading = false;
    const fade = (item, target) => {
      const current = item.opacity ?? 1;
      item.opacity = current + clamp(target-current, -increment, increment);
      if (Math.abs(item.opacity-target) > 0.002) fading = true;
    };
    ctx.setTransform(dpr,0,0,dpr,0,0); ctx.globalAlpha = 1; ctx.fillStyle = theme.bg; ctx.fillRect(0,0,width,height);
    // Octaves keep the grid legible at both a vault overview and close range.
    if (dots) {
      const unit = 0.5 * 2 ** (Math.log2(scale) - Math.floor(Math.log2(scale)));
      if (gridMatrix) {
        gridMatrix.a = unit; gridMatrix.b = 0; gridMatrix.c = 0; gridMatrix.d = unit;
        gridMatrix.e = tx; gridMatrix.f = ty;
        dots.setTransform(gridMatrix);
      } else {
        dots.setTransform(new DOMMatrix().translate(tx,ty).scale(unit));
      }
      ctx.fillStyle = dots; ctx.fillRect(0,0,width,height);
    }
    const active = drag?.moved && drag.node || hovered || selected, adjacent = active && neighbors.get(active.id);
    // 无悬停高亮且全部边不透明时，按样式批量合批绘制以大幅减少 Canvas 状态切换与 stroke 调用。
    let canBatchEdges = !active;
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      const hit = active && (e.a === active || e.b === active);
      fade(e, active && !hit ? 0.12 : 1);
      if (canBatchEdges && e.opacity !== 1) canBatchEdges = false;
    }
    if (canBatchEdges) {
      ctx.strokeStyle = theme.edge; ctx.lineWidth = 1.1;
      let hasTag = false, hasMissing = false, hasArrows = false;
      ctx.setLineDash([]); ctx.globalAlpha = 1; ctx.beginPath();
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        const ax = tx + e.a.x * scale, ay = ty + e.a.y * scale, bx = tx + e.b.x * scale, by = ty + e.b.y * scale;
        if (Math.min(ax, bx) > width || Math.max(ax, bx) < 0 || Math.min(ay, by) > height || Math.max(ay, by) < 0) continue;
        if (e.type === 'tag') { hasTag = true; continue; }
        if (e.type === 'missing') { hasMissing = true; continue; }
        ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
        if (flags.arrows) hasArrows = true;
      }
      ctx.stroke();
      if (hasArrows) {
        ctx.beginPath();
        for (let i = 0; i < edges.length; i++) {
          const e = edges[i];
          if (e.type !== 'link') continue;
          const ax = tx + e.a.x * scale, ay = ty + e.a.y * scale, bx = tx + e.b.x * scale, by = ty + e.b.y * scale;
          if (Math.min(ax, bx) > width || Math.max(ax, bx) < 0 || Math.min(ay, by) > height || Math.max(ay, by) < 0) continue;
          const d = Math.hypot(bx - ax, by - ay);
          const ra = visualRadius(e.a), rb = visualRadius(e.b);
          if (d < ra + rb + 14) continue;
          const ux = (bx - ax) / d, uy = (by - ay) / d;
          arrow(bx - ux*(rb+2), by - uy*(rb+2), ux, uy);
          if (e.bidirectional) arrow(ax + ux*(ra+2), ay + uy*(ra+2), -ux, -uy);
        }
        ctx.stroke();
      }
      if (hasTag) {
        ctx.globalAlpha = 0.6; ctx.beginPath();
        for (let i = 0; i < edges.length; i++) {
          const e = edges[i];
          if (e.type !== 'tag') continue;
          const ax = tx + e.a.x * scale, ay = ty + e.a.y * scale, bx = tx + e.b.x * scale, by = ty + e.b.y * scale;
          if (Math.min(ax, bx) > width || Math.max(ax, bx) < 0 || Math.min(ay, by) > height || Math.max(ay, by) < 0) continue;
          ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
        }
        ctx.stroke();
      }
      if (hasMissing) {
        ctx.globalAlpha = 1; ctx.setLineDash([3, 4]); ctx.beginPath();
        for (let i = 0; i < edges.length; i++) {
          const e = edges[i];
          if (e.type !== 'missing') continue;
          const ax = tx + e.a.x * scale, ay = ty + e.a.y * scale, bx = tx + e.b.x * scale, by = ty + e.b.y * scale;
          if (Math.min(ax, bx) > width || Math.max(ax, bx) < 0 || Math.min(ay, by) > height || Math.max(ay, by) < 0) continue;
          ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
        }
        ctx.stroke();
      }
    } else {
      const style = {};
      for (const e of edges) {
        const hit = active && (e.a === active || e.b === active);
        drawEdge(e, hit ? active : null, style);
      }
    }
    ctx.setLineDash([]);
    for (const n of nodes.values()) {
      const match = matches.has(n); fade(n, active && n !== active && !adjacent?.has(n.id) && !match ? 0.12 : 1);
      drawNode(n,n === active || match);
    }
    labels(active,adjacent); ctx.globalAlpha = 1;
    if (busy || fading) requestDraw();
  }

  function updateSearch() {
    const term = search.value.trim().toLocaleLowerCase();
    matches = new Set(term ? ranked.filter(n => n.title.toLocaleLowerCase().includes(term) || n.id.toLocaleLowerCase().includes(term)) : []);
    $('.graph-search-count').textContent = term ? (matches.size ? `${matches.size} 个` : '无匹配') : ''; requestDraw();
  }
  function select(n) {
    selected = n || null; selection.hidden = !n;
    if (n) {
      selection.querySelector('strong').textContent = n.title; selection.querySelector('span').textContent = sectionLabel(n);
      const nav = selection.querySelector('nav'); nav.replaceChildren();
      const link = (label,href) => { const a = create('a',label); a.className = 'button small'; a.href = href; nav.append(a); };
      if (n.type === 'note') {
        link('打开笔记',nodeUrl(n)); link('看局部图谱','/graph?focus=' + encodeURIComponent(n.id) + '&depth=1');
        if (n.activeCardCount) link('复习相关卡','/review?note=' + encodeURIComponent(n.id));
      } else if (n.type === 'tag') {
        link('查看标签笔记',nodeUrl(n));
      } else if (nodeUrl(n)) link('创建笔记',nodeUrl(n));
    }
    requestDraw();
  }
  function setHover(n, p) {
    canvas.classList.toggle('is-pointing', Boolean(n));
    if (hovered !== n) {
      hovered = n; tip.hidden = !n;
      if (n) {
        tip.querySelector('strong').textContent = n.title;
        const [links, cards] = tip.querySelectorAll('p');
        links.textContent = n.type === 'note' ? `${sectionLabel(n)} · ${n.inDegree} 入链 / ${n.outDegree} 出链` : `${sectionLabel(n)} · ${n.degree} 条连接`;
        cards.textContent = n.type === 'note' && snapshot.cardsAvailable ? `关联卡片 ${n.cardCount} 张 · 到期 ${n.dueCardCount} 张` : '';
        tipWidth = tip.offsetWidth;
        tipHeight = tip.offsetHeight;
      }
      requestDraw();
    }
    if (n && p) {
      const w = tipWidth || tip.offsetWidth, h = tipHeight || tip.offsetHeight;
      const x = p.x + w + 18 < width ? p.x + 15 : p.x - w - 15;
      const y = p.y + h + 18 < height ? p.y + 15 : p.y - h - 15;
      tip.style.transform = `translate(${clamp(x,4,Math.max(4,width-w-4))}px,${clamp(y,4,Math.max(4,height-h-4))}px)`;
    }
  }
  function point(event) { const box = canvas.getBoundingClientRect(); return { x: event.clientX-box.left, y: event.clientY-box.top }; }
  function hit(p) {
    let closest = null, bestD2 = Infinity;
    for (const n of nodes.values()) {
      const dx = p.x - tx - n.x * scale, dy = p.y - ty - n.y * scale;
      const d2 = dx * dx + dy * dy;
      const threshold = Math.max(10, visualRadius(n) + 3);
      if (d2 < threshold * threshold && d2 < bestD2) { closest = n; bestD2 = d2; }
    }
    return closest;
  }
  function wake() {
    if (motion.matches && !drag?.node) sim?.settle(200);
    requestDraw();
  }
  function releaseNode() {
    if (drag?.node) { delete drag.node.fx; delete drag.node.fy; sim.setAlphaTarget(0); }
  }
  function cancelGesture() { releaseNode(); drag = pinch = null; pointers.clear(); canvas.classList.remove('is-dragging'); }
  function pair() {
    const [a,b] = pointers.values(); return { x:(a.x+b.x)/2,y:(a.y+b.y)/2,d:Math.max(1,Math.hypot(a.x-b.x,a.y-b.y)) };
  }
  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || pointers.size >= 2) return;
    const p = point(event); canvas.setPointerCapture(event.pointerId); canvas.focus({preventScroll:true});
    pointers.set(event.pointerId,p); setHover(null);
    if (pointers.size === 2) { releaseNode(); drag = null; pinch = pair(); return; }
    drag = { start:p, prev:p, node:hit(p), moved:false };
  });
  canvas.addEventListener('pointermove', event => {
    const p = point(event);
    if (!pointers.has(event.pointerId)) { if (!drag && !pinch && event.pointerType !== 'touch') setHover(hit(p),p); return; }
    pointers.set(event.pointerId,p);
    if (pinch && pointers.size === 2) {
      const next = pair(); zoom(next.d/pinch.d,pinch.x,pinch.y); tx += next.x-pinch.x; ty += next.y-pinch.y; pinch = next; return;
    }
    if (!drag) return;
    if (!drag.moved && Math.hypot(p.x-drag.start.x,p.y-drag.start.y) < 4) return;
    autoFit = false; canvas.classList.add('is-dragging');
    if (drag.node) {
      const n = drag.node;
      if (!drag.moved) { n.fx = n.x; n.fy = n.y; sim.setAlphaTarget(0.30); sim.reheat(0.3); }
      n.x = n.fx += (p.x-drag.prev.x)/scale; n.y = n.fy += (p.y-drag.prev.y)/scale;
      if (motion.matches) sim.tick();
    } else { tx += p.x-drag.prev.x; ty += p.y-drag.prev.y; }
    drag.moved = true; drag.prev = p; requestDraw();
  });
  function endPointer(event, cancelled) {
    if (!pointers.delete(event.pointerId)) return;
    const click = !cancelled && !pinch && drag && !drag.moved;
    const n = drag?.node; releaseNode(); drag = null; if (!pointers.size) pinch = null;
    canvas.classList.remove('is-dragging'); if (click) select(n);
    wake();
  }
  canvas.addEventListener('pointerup', e => endPointer(e,false));
  for (const name of ['pointercancel','lostpointercapture']) canvas.addEventListener(name, e => endPointer(e,true));
  canvas.addEventListener('pointerleave', () => setHover(null));
  canvas.addEventListener('dblclick', event => { const n = hit(point(event)); if (n && nodeUrl(n)) location.assign(nodeUrl(n)); });
  canvas.addEventListener('wheel', event => {
    event.preventDefault(); const p = point(event), delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1);
    zoom(Math.exp(-clamp(delta,-400,400)*0.0025),p.x,p.y); setHover(null);
  }, { passive:false });

  let listPage = 0;
  function renderList() {
    const term = directory.querySelector('input').value.trim().toLocaleLowerCase();
    const entries = ranked.filter(n => !term || n.title.toLocaleLowerCase().includes(term) || n.id.toLocaleLowerCase().includes(term));
    const size = 30, pages = Math.max(1,Math.ceil(entries.length/size)), tbody = directory.querySelector('tbody');
    listPage = clamp(listPage,0,pages-1); tbody.replaceChildren();
    for (const n of entries.slice(listPage*size,(listPage+1)*size)) {
      const tr = create('tr'), cell = create('td'), btn = create('button',n.title);
      btn.type = 'button'; btn.addEventListener('click', () => { directory.close(); centerOn(n); selection.querySelector('a,button')?.focus(); });
      cell.append(btn); tr.append(cell,create('td',sectionLabel(n)),create('td',n.type === 'note' ? `${n.inDegree} / ${n.outDegree}` : '—'),create('td',n.type === 'note' && snapshot.cardsAvailable ? `${n.cardCount} / ${n.dueCardCount}` : '—')); tbody.append(tr);
    }
    directory.querySelector('footer span').textContent = entries.length ? `${listPage+1} / ${pages}` : '无匹配节点';
    $('[data-list-prev]').disabled = !listPage; $('[data-list-next]').disabled = listPage+1 >= pages;
  }
  $('[data-node-list]').addEventListener('click', () => { listPage = 0; directory.querySelector('input').value = ''; renderList(); directory.showModal(); directory.querySelector('input').focus(); });
  $('[data-list-close]').addEventListener('click', () => directory.close());
  $('[data-list-prev]').addEventListener('click', () => { listPage--; renderList(); });
  $('[data-list-next]').addEventListener('click', () => { listPage++; renderList(); });
  directory.querySelector('input').addEventListener('input', () => { listPage = 0; renderList(); });
  search.addEventListener('input',updateSearch);
  search.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing || !matches.size) return;
    e.preventDefault();
    // 同名待建双链的连接数可能更多。优先打开已存在的同名笔记，保留其他匹配的原有排名。
    const term = search.value.trim().toLocaleLowerCase();
    let target = matches.values().next().value;
    for (const node of matches) {
      if (node.type !== 'note') continue;
      if (node.title.toLocaleLowerCase() === term) { target = node; break; }
      if (target.type === 'missing' && node.title === target.title) target = node;
    }
    centerOn(target);
  });
  selection.querySelector('button').addEventListener('click', () => { select(null); canvas.focus(); });
  for (const input of filterFields) input.addEventListener('change', () => {
    flags[input.dataset.filter] = input.checked; save();
    if (input.dataset.filter === 'arrows') requestDraw(); else { refreshSections(); rebuild(); }
  });
  for (const input of sliders) input.addEventListener('input', () => {
    const key = input.dataset.option; options[key] = input.valueAsNumber; input.nextElementSibling.value = input.value; save();
    if (key === 'nodeSize') { for (const n of nodes.values()) n.r = radius(n); sim?.reheat(0.36); }
    else if (key !== 'labelThreshold') sim?.setOptions({ [key]:options[key] });
    wake();
  });
  $('[data-graph-reset]').addEventListener('click', reset);
  // 设置面板默认收起，画布完整可见；用户在宽窗里打开过就记住，下次照旧展开。
  const drawerKey = 'graph-drawer-open';
  function drawerWanted() {
    const saved = readCookie('graph_drawer');
    if (saved === '0' || saved === '1') return saved === '1';
    const legacy = readLocal(drawerKey);
    if (legacy === '0' || legacy === '1') writeCookie('graph_drawer', legacy);
    return legacy === '1';
  }
  function setDrawer(open, remember) {
    drawer.hidden = !open; toggle.setAttribute('aria-expanded', String(open));
    if (remember && wide.matches) {
      const value = open ? '1' : '0';
      writeLocal(drawerKey, value); writeCookie('graph_drawer', value);
    }
    if (autoFit) fit();
  }
  setDrawer(drawerWanted() && wide.matches); legend.open = wide.matches;
  toggle.addEventListener('click', () => setDrawer(drawer.hidden, true));
  wide.addEventListener('change', () => { setDrawer(wide.matches && drawerWanted()); legend.open = wide.matches; });
  root.addEventListener('click', event => {
    const tool = event.target.closest('[data-graph-tool]')?.dataset.graphTool;
    if (tool === 'plus' || tool === 'minus') { const v = viewport(); zoom(tool === 'plus' ? 1.25 : 0.8,v.x,v.y); }
    else if (tool === 'fit') fit();
    else if (tool === 'layout' && sim) {
      // A small impulse unsticks a tight cluster without discarding its mental map.
      sim.nodes.forEach((n, i) => {
        n.vx += 7 * Math.cos(i * 2.39996); n.vy += 7 * Math.sin(i * 2.39996);
      });
      sim.reheat(0.72); wake();
    }
    else if (tool === 'refresh') load();
  });
  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') { setHover(null); select(null); if (!drawer.hidden) { setDrawer(false, true); toggle.focus(); } return; }
    if (e.target.closest('input,textarea,select,[contenteditable="true"]')) return;
    if (['+', '=', '-', '0'].includes(e.key)) {
      e.preventDefault(); const v = viewport(); if (e.key === '0') fit(); else zoom(e.key === '-' ? 0.8 : 1.25,v.x,v.y);
    }
  });
  if (!ctx || !window.workstationGraphPhysics) { graphMessage('无法显示图谱','请重新打开页面再试。'); return; }
  new ResizeObserver(resize).observe(canvas); window.addEventListener('resize',resize);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) requestDraw(); });
  motion.addEventListener('change', () => { if (motion.matches) { cancelGesture(); sim?.settle(200); } requestDraw(); });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change',colors);
  document.fonts?.ready.then(() => { for (const n of nodes.values()) delete n.labelWidth; requestDraw(); });
  resize(); colors(); load();
})();
