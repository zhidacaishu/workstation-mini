(() => {
  'use strict';
  const root = document.querySelector('[data-graph]');
  if (!root) return;
  const $ = s => root.querySelector(s);
  const canvas = $('canvas'), ctx = canvas.getContext('2d');
  const search = $('.graph-search input'), searchClear = $('.graph-search-clear');
  const drawer = $('#graph-drawer'), toggle = $('.graph-toggle');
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
  let centered = false;
  let searchOrder = [], searchIndex = -1;
  const pointers = new Map();
  let theme, dots;
  const gridMatrix = typeof DOMMatrix === 'function' ? new DOMMatrix() : null;
  const sectionColor = id => sectionKeys.includes(id) ? id : 'inbox';
  const colorKey = n => n.type === 'note' ? sectionColor(n.section) : n.type;
  const sectionLabel = n => n.type === 'tag' ? '标签' : n.type === 'missing' ? '待建双链' : sections.get(n.section) || n.section || '根目录';
  const radius = n => (n.type === 'tag' ? 4.2 : clamp(4.8 + 1.55 * Math.sqrt(n.degree || 0), 4.8, 14.5)) * options.nodeSize;
  const visualRadius = n => clamp(n.r * scalePow, 1.8, 17 * options.nodeSize)
    + (n === selected || n.id === focus ? 1.5 : n === hovered || matches.has(n) ? 1 : 0);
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

  function graphMessage(title, text, { label, href, action, banner = false } = {}) {
    message.className = banner ? 'graph-message is-banner' : 'graph-message';
    message.hidden = !title;
    message.querySelector('h2').textContent = title || '';
    message.querySelector('p').textContent = text || '';
    const a = message.querySelector('a'), button = message.querySelector('button');
    a.hidden = !href; button.hidden = !action; button.onclick = action || null;
    if (href) { a.href = href; a.textContent = label; }
    if (action) button.textContent = label;
    invalidateOverlays();
  }
  function rebuild() {
    if (!snapshot) return;
    cancelGesture();
    const { visible, links, adjacent } = visibleGraph();
    const data = visible.map(n => {
      const old = nodes.get(n.id);
      return { ...n, r: radius(n), ...(old && { x: viewX(old), y: viewY(old) }) };
    });
    finishLayout();
    sim = window.workstationGraphPhysics.createSimulation(data, links, options);
    nodes = new Map(sim.nodes.map(n => [n.id, n]));
    refreshLegend();
    edges = links.map(e => ({ ...e, a: nodes.get(e.source), b: nodes.get(e.target), opacity: 1 }));
    neighbors = adjacent;
    ranked = [...sim.nodes].sort((a, b) => b.degree - a.degree || a.title.localeCompare(b.title, 'zh-CN'));
    root.dataset.nodeCount = String(nodes.size); root.dataset.edgeCount = String(edges.length);
    const count = $('.graph-count');
    count.title = count.textContent = `${nodes.size} 个节点 · ${edges.length} 条连线` + (snapshot.cardsAvailable ? '' : ' · 关联卡片暂时无法读取');
    setHover(null); select(nodes.get(selected?.id)); updateSearch();
    if (!snapshot.nodes.length) {
      graphMessage('图谱里还没有笔记', '笔记中的 [[双链]] 会在这里连接成图。', readOnly ? {} : { label: '新建笔记', href: '/new' });
    } else if (!nodes.size) {
      graphMessage('没有符合筛选的节点', '调整分区或节点类型，再看看其他关系。', { label: '重置筛选', action: resetFilters });
    } else if (stale) showStaleBanner();
    else graphMessage('');
    if (!motion.matches) sim.settle(data.length > 300 ? 6 : 40);
    wake();
    fit();
  }
  function resetFilters() {
    for (const field of filterFields) {
      if (field.dataset.filter !== 'arrows') flags[field.dataset.filter] = field.checked = field.defaultChecked;
    }
    excluded.clear(); save(); refreshSections(); rebuild();
  }
  function reset() { preferences(); save(); refreshSections(); rebuild(); }
  function makeDot(key, cls) {
    const dot = create('i'); dot.className = 'graph-dot' + (cls ? ' ' + cls : '');
    dot.style.setProperty('--dot-color', `var(--graph-${key})`); dot.setAttribute('aria-hidden', 'true'); return dot;
  }
  function refreshSections() {
    const chips = $('.graph-sections');
    chips.replaceChildren();
    for (const [id, label] of sections) {
      if (id === 'calendar') continue;
      const key = sectionColor(id), chip = create('button'); chip.type = 'button'; chip.className = 'graph-chip';
      chip.setAttribute('aria-pressed', String(!excluded.has(id))); chip.append(makeDot(key), document.createTextNode(label));
      chip.addEventListener('click', () => {
        if (excluded.has(id)) excluded.delete(id); else excluded.add(id);
        chip.setAttribute('aria-pressed', String(!excluded.has(id))); save(); rebuild();
      });
      chips.append(chip);
    }
  }
  function refreshLegend() {
    const visibleSections = new Set(), types = new Set();
    for (const n of nodes.values()) {
      if (n.type === 'note') visibleSections.add(n.section);
      else types.add(n.type);
    }
    const list = legend.querySelector('ul');
    list.replaceChildren();
    function add(key, label, cls) {
      const li = create('li');
      li.append(makeDot(key, cls), document.createTextNode(label));
      list.append(li);
    }
    for (const [id, label] of sections) {
      if (visibleSections.has(id)) add(sectionColor(id), label);
    }
    if (types.has('tag')) add('tag', '标签', 'is-tag');
    if (types.has('missing')) add('missing', '待建双链', 'is-missing');
  }
  let loading = false, stale = false;
  function showStaleBanner() {
    graphMessage('图谱刷新失败', '当前显示上次成功载入的数据。', { label: '重试', action: load, banner: true });
  }
  async function load() {
    if (loading) return;
    loading = true; $('[data-graph-tool="refresh"]').disabled = true;
    try {
      const response = await fetch('/api/graph', { cache: 'no-store' });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (focus && !data.nodes.some(n => n.id === focus)) { location.replace('/graph'); return; }
      stale = false; snapshot = data; sections = new Map(data.sections.map(s => [s.id, s.label || s.id || '根目录']));
      refreshSections(); rebuild();
    } catch {
      if (snapshot) {
        stale = true; showStaleBanner();
      } else {
        const count = $('.graph-count');
        count.title = count.textContent = '图谱数据未能载入';
        graphMessage('暂时无法读取图谱', '可以重新获取资料库中的关系。', { label: '重试', action: load });
      }
    } finally { loading = false; $('[data-graph-tool="refresh"]').disabled = false; }
  }

  // World coordinates stay with the simulation. The camera and hit testing use CSS pixels,
  // not backing-store pixels, so dragging and labels agree on Retina screens.
  function viewport() {
    if (cachedViewport) return cachedViewport;
    const reserve = !drawer.hidden && wide.matches ? drawer.offsetWidth + 38 : 0;
    const top = $('.graph-top').offsetHeight + 36;
    const bottom = Math.max(65, $('.graph-bottom').offsetHeight + 20);
    const w = Math.max(40, width - reserve - 52), h = Math.max(40, height - top - bottom);
    cachedViewport = { x: (width - reserve) / 2, y: top + h / 2, w, h };
    return cachedViewport;
  }
  function fit() {
    centered = false; autoFit = true;
    if (!sim?.nodes.length || !width || !height) return;
    const v = viewport(); let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const n of sim.nodes) {
      const x = viewX(n), y = viewY(n);
      left = Math.min(left, x - n.r); right = Math.max(right, x + n.r);
      top = Math.min(top, y - n.r); bottom = Math.max(bottom, y + n.r);
    }
    const center = nodes.get(focus), x = center ? viewX(center) : (left + right) / 2, y = center ? viewY(center) : (top + bottom) / 2;
    // 节点少时允许放得更大一些，小图不再缩在画布中央。
    scale = clamp(Math.min(v.w / (2 * Math.max(x-left, right-x) + 72), v.h / (2 * Math.max(y-top, bottom-y) + 56)), 0.035, 2);
    scalePow = Math.pow(scale, 0.72);
    tx = v.x - x * scale; ty = v.y - y * scale; requestDraw();
  }
  function zoom(factor, x, y) {
    const next = clamp(scale * factor, 0.035, 5.5);
    tx = x - (x - tx) * next / scale; ty = y - (y - ty) * next / scale;
    centered = false; autoFit = false; scale = next; scalePow = Math.pow(scale, 0.72); requestDraw();
  }
  function centerOn(n) {
    if (!wide.matches && !drawer.hidden) setDrawer(false, false);
    setHover(null); select(n);
    scale = Math.max(1.65, scale);
    autoFit = false;
    centered = true;
    requestDraw();
  }
  function resize() {
    invalidateOverlays();
    const w = canvas.clientWidth, h = canvas.clientHeight, ratio = window.devicePixelRatio || 1;
    if (w === width && h === height && ratio === dpr) return;
    tx += (w - width)/2; ty += (h - height)/2; width = w; height = h; dpr = ratio;
    canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio);
    if (autoFit) fit();
  }
  function colors() {
    const style = getComputedStyle(root), token = name => style.getPropertyValue('--' + name).trim();
    theme = Object.fromEntries(['grid','edge','label','tag','missing',...sectionKeys].map(k => [k, token('graph-' + k)]));
    for (const k of ['bg','text','font-sans']) theme[k] = token(k);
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
  // 合批和单边使用同一段裁切逻辑，半径已经包含选中、悬停和缩放的变化。
  function traceEdge({ a, b, type, bidirectional }, separate = false) {
    const ax = a.sx, ay = a.sy, bx = b.sx, by = b.sy;
    if (Math.min(ax, bx) > width || Math.max(ax, bx) < 0 || Math.min(ay, by) > height || Math.max(ay, by) < 0) return;
    const dx = bx - ax, dy = by - ay, d = Math.sqrt(dx * dx + dy * dy);
    const ra = a.sr + 1.5, rb = b.sr + 1.5;
    if (d <= ra + rb) return;
    const ux = dx / d, uy = dy / d;
    const x1 = ax + ux * ra, y1 = ay + uy * ra, x2 = bx - ux * rb, y2 = by - uy * rb;
    if (separate) ctx.beginPath();
    ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
    if (flags.arrows && type === 'link' && d >= ra + rb + 12) {
      arrow(x2, y2, ux, uy);
      if (bidirectional) arrow(x1, y1, -ux, -uy);
    }
    return true;
  }
  // 仅全局图谱弱化标签连线，局部图谱的各跳连线保持同样清晰。
  const edgeAlpha = (type, opacity) => !focus && type === 'tag' ? Math.min(opacity, 0.6) : opacity;
  function drawEdge(e, active, style) {
    if (!traceEdge(e, true)) return;
    const color = active ? colorKey(active) : 'edge';
    if (style.color !== color || style.type !== e.type || style.opacity !== e.opacity) {
      ctx.strokeStyle = theme[color]; ctx.lineWidth = active ? 1.65 : 1.1;
      ctx.globalAlpha = active ? e.opacity * 0.78 : edgeAlpha(e.type, e.opacity);
      ctx.setLineDash(e.type === 'missing' ? [3,4] : []);
      style.color = color; style.type = e.type; style.opacity = e.opacity;
    }
    ctx.stroke();
  }
  function drawNode(n) {
    const { sx: x, sy: y, sr: r } = n;
    if (x < -r || y < -r || x > width+r || y > height+r) return;
    ctx.globalAlpha = n.opacity; const ink = theme[colorKey(n)];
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
  // 每格只存链表头，0 表示空。slots 连续存放矩形编号和下一项下标，
  // 只在容量不够时扩容。相交检测仅返回布尔值，不改变标题尝试和绘制顺序。
  const tileSize = 16;
  let cols = 0, rows = 0;
  let grid = new Int32Array(0);
  let slots = new Int32Array(1024), nextSlot = 1;
  let labelCap = 256;
  let boxLeft = new Float64Array(labelCap), boxRight = new Float64Array(labelCap);
  let boxTop = new Float64Array(labelCap), boxBottom = new Float64Array(labelCap);
  let boxCount = 0;
  function resetLabelGrid() {
    cols = Math.floor(width / tileSize) + 1;
    rows = Math.floor(height / tileSize) + 1;
    if (grid.length !== cols * rows) grid = new Int32Array(cols * rows);
    else grid.fill(0);
    nextSlot = 1;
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
    const r0 = Math.max(0, Math.floor(top / tileSize)), r1 = Math.min(rows - 1, Math.floor(bottom / tileSize));
    const c0 = Math.max(0, Math.floor(left / tileSize)), c1 = Math.min(cols - 1, Math.floor(right / tileSize));
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const key = row * cols + col;
        if (nextSlot + 1 >= slots.length) {
          const grown = new Int32Array(slots.length * 2);
          grown.set(slots);
          slots = grown;
        }
        slots[nextSlot] = id;
        slots[nextSlot + 1] = grid[key];
        grid[key] = nextSlot;
        nextSlot += 2;
      }
    }
  }
  function overlapsBox(left, right, top, bottom, skipFrom = 0, skipTo = 0) {
    const r0 = Math.floor(top / tileSize), r1 = Math.floor(bottom / tileSize);
    const c0 = Math.floor(left / tileSize), c1 = Math.floor(right / tileSize);
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        for (let i = grid[row * cols + col]; i; i = slots[i + 1]) {
          const id = slots[i];
          if (id >= skipFrom && id < skipTo) continue;
          if (left < boxRight[id] && right > boxLeft[id] && top < boxBottom[id] && bottom > boxTop[id]) return true;
        }
      }
    }
    return false;
  }
  const candX = new Float64Array(8), candY = new Float64Array(8);
  function labels(emphasized, adjacent, panels) {
    resetLabelGrid();
    const font = `12px ${theme['font-sans']}`;
    for (const box of panels) reserveBox(box.left, box.right, box.top, box.bottom);
    ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.lineJoin = 'round';
    ctx.strokeStyle = theme.bg; ctx.lineWidth = 3.5; ctx.fillStyle = theme.label;
    function reserveNode(n) {
      const r = n.sr + 1;
      if (n.sx + r >= 0 && n.sx - r < width && n.sy + r >= 0 && n.sy - r < height) {
        reserveBox(n.sx - r, n.sx + r, n.sy - r, n.sy + r);
      }
    }
    for (const n of emphasized) reserveNode(n);
    const ordinaryStart = boxCount;
    if (emphasized.size < nodes.size) {
      for (const n of nodes.values()) if (!emphasized.has(n)) reserveNode(n);
    }
    const ordinaryEnd = boxCount;
    function place(n, priority, highlighted) {
      const alpha = priority ? 1 : clamp((scale + Math.min(0.9, Math.sqrt(n.degree || 0)/5) - options.labelThreshold) / 0.42, 0, 1);
      if (alpha < 0.05 || n.sx < 0 || n.sx > width || n.sy < 0 || n.sy > height) return;
      const text = n.shortTitle ??= n.title.length > 22 ? [...n.title].slice(0,21).join('') + '…' : n.title;
      const widthKey = highlighted ? 'boldWidth' : 'labelWidth';
      const half = (n[widthKey] ??= ctx.measureText(text).width) / 2 + 2;
      const gap = n.sr + (priority ? 8 : 5);
      const { sx, sy } = n;
      candX[0] = sx; candY[0] = sy + gap;
      candX[1] = sx; candY[1] = sy - gap - 15;
      candX[2] = sx + gap + half; candY[2] = sy - 7;
      candX[3] = sx - gap - half; candY[3] = sy - 7;
      candX[4] = sx + half; candY[4] = sy + gap;
      candX[5] = sx - half; candY[5] = sy + gap;
      candX[6] = sx + half; candY[6] = sy - gap - 15;
      candX[7] = sx - half; candY[7] = sy - gap - 15;
      // 高亮标题先避让全部节点。在密集区域优先保证标题可读，仍避让浮层、其他标题和高亮节点。
      const passes = highlighted && ordinaryStart !== ordinaryEnd ? 2 : 1;
      for (let pass = 0; pass < passes; pass++) {
        for (let i = 0; i < (highlighted ? 16 : 8); i++) {
          const x = highlighted ? clamp(i < 8 ? candX[i] : sx, half, width - half) : candX[i];
          const offset = (Math.floor(i / 2) - 3) * 16;
          const y = i < 8 ? candY[i] : i % 2 ? sy - gap - 15 - offset : sy + gap + offset;
          const left = x - half, right = x + half, top = y - 1, bottom = y + 14;
          if (left < 0 || right > width || top < 0 || bottom > height) continue;
          if (overlapsBox(left, right, top, bottom, ordinaryStart, pass ? ordinaryEnd : ordinaryStart)) continue;
          reserveBox(left, right, top, bottom);
          ctx.globalAlpha = n.opacity * alpha; ctx.strokeText(text, x, y); ctx.fillText(text, x, y);
          return;
        }
      }
    }
    ctx.fillStyle = theme.text; ctx.font = '600 ' + font;
    for (const n of emphasized) place(n, true, true);
    ctx.fillStyle = theme.label; ctx.font = font;
    if (emphasized.size === nodes.size) return;
    for (const id of adjacent) {
      const n = nodes.get(id);
      if (n && !emphasized.has(n)) place(n, true, false);
    }
    for (const n of ranked) {
      if (!emphasized.has(n) && !adjacent.has(n.id)) place(n, false, false);
    }
  }

  // 物理推演只改变坐标。只有交互对象或搜索结果变化时才重新查邻居和连线。
  // rebuild 也会替换 matches，始终只保留当前这组高亮。
  let highlights;
  function currentHighlights() {
    const dragged = drag?.moved && drag.node;
    if (highlights && highlights.dragged === dragged && highlights.hovered === hovered
      && highlights.selected === selected && highlights.matches === matches) return highlights;
    const active = new Set([dragged, hovered, selected].filter(Boolean));
    for (const n of matches) active.add(n);
    for (const e of edges) e.highlight = active.has(e.a) ? e.a : active.has(e.b) ? e.b : null;
    // 局部中心始终醒目，只有交互节点会淡化其他分支或给连线上色。
    const focusNode = nodes.get(focus);
    const emphasized = focusNode ? new Set(active).add(focusNode) : active;
    const adjacent = new Set();
    if (emphasized.size < nodes.size) {
      for (const n of active) {
        for (const id of neighbors.get(n.id) || []) adjacent.add(id);
      }
    }
    highlights = { dragged, hovered, selected, matches, active, emphasized, adjacent };
    return highlights;
  }

  function draw(now) {
    frame = 0; if (!ctx || !theme || !width || !height) return;
    scalePow = Math.pow(scale, 0.72);
    const busy = !motion.matches && sim?.tick();
    // 定位后图例开合、搜索框折行或力学布局收敛时，目标跟随可见区域的中心。
    // 手动平移或缩放立即交还相机控制权。
    if (centered && selected) {
      const v = viewport();
      tx = v.x - viewX(selected) * scale;
      ty = v.y - viewY(selected) * scale;
    }
    // When a sleeping graph wakes, the idle time isn't part of the hover transition.
    const increment = motion.matches ? 1 : clamp((now - lastFrame) / 140, 0.025, 0.20); lastFrame = now;
    let fading = false;
    const fade = (item, target) => {
      const current = item.opacity ?? 1;
      if (Math.abs(target - current) <= increment) { item.opacity = target; return; }
      item.opacity = current + Math.sign(target - current) * increment;
      fading = true;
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
    const { active, emphasized, adjacent } = currentHighlights();
    for (const n of nodes.values()) {
      n.sx = tx + viewX(n) * scale; n.sy = ty + viewY(n) * scale; n.sr = visualRadius(n);
      if (emphasized.has(n)) n.opacity = 1;
      else fade(n, active.size && !adjacent.has(n.id) ? 0.26 : 1);
    }
    let canBatchEdges = !active.size;
    for (const e of edges) {
      fade(e, active.size && !e.highlight ? 0.18 : 1);
      if (e.opacity !== 1) canBatchEdges = false;
    }
    if (canBatchEdges) {
      ctx.strokeStyle = theme.edge; ctx.lineWidth = 1.1;
      for (const type of ['link', 'tag', 'missing']) {
        ctx.globalAlpha = edgeAlpha(type, 1);
        ctx.setLineDash(type === 'missing' ? [3, 4] : []); ctx.beginPath();
        for (const e of edges) if (e.type === type) traceEdge(e);
        ctx.stroke();
      }
    } else {
      const style = {};
      for (const e of edges) drawEdge(e, e.highlight, style);
    }
    ctx.setLineDash([]);
    for (const n of nodes.values()) drawNode(n);
    const panels = overlayBoxes();
    // 提示框跟随节点移动，只参与当前帧的标题避让。
    labels(emphasized, adjacent, hovered ? panels.concat(placeTooltip(hovered, panels)) : panels);
    ctx.globalAlpha = 1;
    if (busy || fading) requestDraw();
  }

  function updateSearch() {
    searchClear.hidden = !search.value;
    const term = search.value.trim().toLocaleLowerCase();
    matches = new Set(term ? ranked.filter(n => n.title.toLocaleLowerCase().includes(term) || n.id.toLocaleLowerCase().includes(term)) : []);
    // 同名待建双链的连接数可能更多。优先打开已存在的同名笔记，保留其他匹配的原有排名。
    let target = matches.values().next().value;
    for (const node of matches) {
      if (node.type !== 'note') continue;
      if (node.title.toLocaleLowerCase() === term) { target = node; break; }
      if (target.type === 'missing' && node.title === target.title) target = node;
    }
    searchOrder = [...matches];
    if (target && target !== searchOrder[0]) {
      searchOrder.splice(searchOrder.indexOf(target), 1);
      searchOrder.unshift(target);
    }
    searchIndex = -1;
    const count = $('.graph-search-count');
    count.title = matches.size > 1 ? '回车切换匹配节点' : '';
    count.textContent = term ? (matches.size ? `${matches.size} 个` : '无匹配') : ''; requestDraw();
  }
  function select(n) {
    centered = false; selected = n || null; selection.hidden = !n;
    if (n) {
      const title = selection.querySelector('strong'), section = selection.querySelector('span');
      title.title = title.textContent = n.title;
      section.title = section.textContent = sectionLabel(n);
      const nav = selection.querySelector('nav'); nav.replaceChildren();
      const link = (label,href) => { const a = create('a',label); a.className = 'button small'; a.href = href; nav.append(a); };
      if (n.type === 'note') {
        link('打开笔记',nodeUrl(n)); link('看局部图谱','/graph?focus=' + encodeURIComponent(n.id) + '&depth=1');
        if (n.activeCardCount) link('复习相关卡','/review?note=' + encodeURIComponent(n.id));
      } else if (n.type === 'tag') {
        link('查看标签笔记',nodeUrl(n));
      } else if (nodeUrl(n)) link('创建笔记',nodeUrl(n));
    }
    invalidateOverlays();
  }
  function setHover(n) {
    if (hovered !== n) {
      canvas.classList.toggle('is-pointing', Boolean(n));
      hovered = n; tip.hidden = !n; tooltipSize = null;
      if (n) {
        tip.querySelector('strong').textContent = n.title;
        const [links, cards] = tip.querySelectorAll('p');
        links.title = links.textContent = n.type === 'note' ? `${sectionLabel(n)} · ${n.inDegree} 入链 / ${n.outDegree} 出链` : `${sectionLabel(n)} · ${n.degree} 条连接`;
        cards.title = cards.textContent = n.type === 'note' && snapshot.cardsAvailable ? `关联卡片 ${n.cardCount} 张 · 到期 ${n.dueCardCount} 张` : '';
      }
      requestDraw();
    }
  }

  // 平移、缩放和力学动画不改变面板布局。只在布局变化后重新测量。
  const overlays = [...root.querySelectorAll('.graph-top > *, .graph-controls > *, .graph-legend, .graph-tools, .graph-selection, .graph-message')];
  let cachedOverlayBoxes = [], overlaysDirty = true, cachedViewport = null, tooltipSize = null;
  function invalidateOverlays() {
    overlaysDirty = true;
    cachedViewport = tooltipSize = null;
    requestDraw();
  }
  function overlayBoxes() {
    if (!overlaysDirty) return cachedOverlayBoxes;
    const origin = canvas.getBoundingClientRect(), boxes = [];
    for (const el of overlays) {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      boxes.push({ left: box.left - origin.left - 4, right: box.right - origin.left + 4,
        top: box.top - origin.top - 4, bottom: box.bottom - origin.top + 4 });
    }
    cachedOverlayBoxes = boxes;
    overlaysDirty = false;
    return cachedOverlayBoxes;
  }
  function placeTooltip({ sx: x0, sy: y0, sr }, panels) {
    tooltipSize ??= { w: tip.offsetWidth, h: tip.offsetHeight };
    const { w, h } = tooltipSize, gap = Math.max(15, Math.ceil(sr) + 5);
    const maxLeft = Math.max(4, width - w - 4), maxTop = Math.max(4, height - h - 4);
    const xs = [x0 + gap, x0 - w - gap, x0 - w / 2];
    const ys = [y0 + gap, y0 - h - gap, y0 - h / 2];
    for (const box of panels) {
      xs.push(box.left - w, box.right);
      ys.push(box.top - h, box.bottom);
    }
    // 四角都拥挤时，沿浮层边缘寻找离指针最近、遮挡最少的位置。
    const protectedNodes = [selected, nodes.get(focus)].filter(n => n && n !== hovered);
    let best, score = Infinity;
    for (const x of xs) for (const y of ys) {
      const left = clamp(x, 4, maxLeft), top = clamp(y, 4, maxTop);
      const right = left + w, bottom = top + h;
      const dx = Math.max(0, left - x0, x0 - right);
      const dy = Math.max(0, top - y0, y0 - bottom);
      let cost = Math.round(Math.hypot(dx, dy)) + (dx < gap - 0.5 || dy < gap - 0.5 ? 30 : 0);
      if (dx < gap - 0.5 && dy < gap - 0.5) cost += 10000;
      for (const box of panels) {
        const dx = Math.min(right, box.right) - Math.max(left, box.left);
        const dy = Math.min(bottom, box.bottom) - Math.max(top, box.top);
        if (dx > 0 && dy > 0) cost += 10000 + dx * dy;
      }
      // 悬停其他节点时，提示也不能盖住已选中节点或局部中心。
      for (const n of protectedNodes) {
        if (n.sx + n.sr > left && n.sx - n.sr < right && n.sy + n.sr > top && n.sy - n.sr < bottom) cost += 1000;
      }
      if (cost < score) { best = { left, right, top, bottom }; score = cost; }
    }
    tip.style.transform = `translate(${best.left}px,${best.top}px)`;
    return best;
  }
  function point(event) { const box = canvas.getBoundingClientRect(); return { x: event.clientX-box.left, y: event.clientY-box.top }; }
  function hit(p) {
    let closest = null, bestD2 = Math.max(10, 17 * options.nodeSize + 4.5) ** 2;
    for (const n of nodes.values()) {
      const dx = p.x - tx - viewX(n) * scale, dy = p.y - ty - viewY(n) * scale;
      const d2 = dx * dx + dy * dy;
      if (d2 >= bestD2) continue;
      const threshold = Math.max(10, visualRadius(n) + 3);
      if (d2 < threshold * threshold) { closest = n; bestD2 = d2; }
    }
    return closest;
  }
  // 减少动态效果时，大图同步推演近 200 步会阻塞输入。只在收敛后提交坐标，
  // 期间缩放、悬停和命中测试仍使用最后一幅静态图。筛选或拖动可替换尚未完成的布局。
  const syncLayoutLimit = 200;
  let frozen = false, layoutPending = false;
  const viewX = n => frozen ? n.heldX : n.x;
  const viewY = n => frozen ? n.heldY : n.y;
  function finishLayout() {
    frozen = false;
    root.removeAttribute('aria-busy');
  }
  function queueLayout() {
    if (!frozen || layoutPending || document.hidden) return;
    layoutPending = true;
    if (window.scheduler?.postTask) window.scheduler.postTask(computeLayout, { priority: 'background' });
    else requestAnimationFrame(computeLayout);
  }
  function computeLayout() {
    layoutPending = false;
    // 按下节点到越过拖动阈值之间必须保持命中时的坐标。松开时 wake 会继续推演。
    if (!frozen || document.hidden || drag?.node) return;
    const end = performance.now() + 4;
    while (sim.tick() && performance.now() < end) { /* 至少一步，其余留给下一次空闲。 */ }
    if (sim.alpha) return queueLayout();
    finishLayout();
    setHover(null);
    if (autoFit) fit();
    requestDraw();
  }
  function wake() {
    if (motion.matches && sim?.alpha && !drag?.node) {
      if (sim.nodes.length <= syncLayoutLimit) sim.settle();
      else {
        if (!frozen) {
          for (const n of sim.nodes) { n.heldX = n.x; n.heldY = n.y; }
          frozen = true;
          root.setAttribute('aria-busy', 'true');
        }
        queueLayout();
      }
    }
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
    if (!pointers.has(event.pointerId)) { if (!drag && !pinch && event.pointerType !== 'touch') setHover(hit(p)); return; }
    pointers.set(event.pointerId,p);
    if (pinch && pointers.size === 2) {
      const next = pair(); zoom(next.d/pinch.d,pinch.x,pinch.y); tx += next.x-pinch.x; ty += next.y-pinch.y; pinch = next; return;
    }
    if (!drag) return;
    if (!drag.moved && Math.hypot(p.x-drag.start.x,p.y-drag.start.y) < 4) return;
    centered = false; autoFit = false; canvas.classList.add('is-dragging');
    if (drag.node) {
      const n = drag.node;
      if (!drag.moved) {
        if (frozen) {
          for (const node of sim.nodes) { node.x = node.heldX; node.y = node.heldY; node.vx = node.vy = 0; }
          finishLayout();
        }
        n.fx = n.x; n.fy = n.y; sim.setAlphaTarget(0.30); sim.reheat(0.3);
      }
      n.x = n.fx += (p.x-drag.prev.x)/scale; n.y = n.fy += (p.y-drag.prev.y)/scale;
      if (motion.matches && sim.nodes.length <= syncLayoutLimit) sim.tick();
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
      // 弹窗打开期间，刷新可能已替换整批节点。只用当前图谱的对象定位和高亮。
      const id = n.id;
      btn.type = 'button';
      btn.addEventListener('click', () => {
        const current = nodes.get(id);
        if (!current) { renderList(); directory.querySelector('input').focus(); return; }
        directory.close(); centerOn(current); selection.querySelector('a,button')?.focus();
      });
      cell.append(btn); tr.append(cell,create('td',sectionLabel(n)),create('td',n.type === 'note' ? `${n.inDegree} / ${n.outDegree}` : '—'),create('td',n.type === 'note' && snapshot.cardsAvailable ? `${n.cardCount} / ${n.dueCardCount}` : '—')); tbody.append(tr);
    }
    directory.querySelector('footer span').textContent = entries.length ? `${listPage+1} / ${pages}` : '无匹配节点';
    $('[data-list-prev]').disabled = !listPage; $('[data-list-next]').disabled = listPage+1 >= pages;
  }
  $('[data-node-list]').addEventListener('click', () => { listPage = 0; directory.querySelector('input').value = search.value; renderList(); directory.showModal(); directory.querySelector('input').focus(); });
  $('[data-list-close]').addEventListener('click', () => directory.close());
  $('[data-list-prev]').addEventListener('click', () => { listPage--; renderList(); });
  $('[data-list-next]').addEventListener('click', () => { listPage++; renderList(); });
  directory.querySelector('input').addEventListener('input', () => { listPage = 0; renderList(); });
  search.addEventListener('input',updateSearch);
  searchClear.addEventListener('click', () => {
    search.value = '';
    updateSearch();
    search.focus({ preventScroll: true });
  });
  search.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || !matches.size) return;
    e.preventDefault();
    searchIndex = (searchIndex + 1) % searchOrder.length;
    $('.graph-search-count').title = `第 ${searchIndex + 1} / ${matches.size} 个，回车切换`;
    centerOn(searchOrder[searchIndex]);
  });
  selection.querySelector('button').addEventListener('click', () => { select(null); canvas.focus(); });
  for (const input of filterFields) input.addEventListener('change', () => {
    flags[input.dataset.filter] = input.checked; save();
    if (input.dataset.filter === 'arrows') requestDraw(); else rebuild();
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
    invalidateOverlays();
    if (autoFit) fit();
  }
  setDrawer(drawerWanted() && wide.matches); legend.open = wide.matches;
  legend.addEventListener('toggle', invalidateOverlays);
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
    if (e.key === 'Escape') {
      e.preventDefault();
      if (e.target === search) {
        search.value = ''; updateSearch(); canvas.focus({ preventScroll: true });
      } else if (!drawer.hidden) {
        setDrawer(false, false); toggle.focus();
      } else {
        setHover(null); select(null);
      }
      return;
    }
    if (e.target.closest('input,textarea,select,[contenteditable="true"]')) return;
    if (['+', '=', '-', '0'].includes(e.key)) {
      e.preventDefault(); const v = viewport(); if (e.key === '0') fit(); else zoom(e.key === '-' ? 0.8 : 1.25,v.x,v.y);
    }
  });
  if (!ctx || !window.workstationGraphPhysics) { graphMessage('无法显示图谱','请重新打开页面再试。'); return; }
  const panelObserver = new ResizeObserver(() => {
    root.style.setProperty('--graph-top-height', $('.graph-top').offsetHeight + 'px');
    invalidateOverlays();
  });
  for (const panel of [...overlays, $('.graph-top'), $('.graph-bottom'), tip]) panelObserver.observe(panel);
  new ResizeObserver(resize).observe(canvas); window.addEventListener('resize',resize);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    queueLayout();
    requestDraw();
  });
  motion.addEventListener('change', () => {
    if (motion.matches) cancelGesture();
    else finishLayout();
    wake();
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change',colors);
  document.fonts?.ready.then(() => { for (const n of nodes.values()) { delete n.labelWidth; delete n.boldWidth; } requestDraw(); });
  resize(); colors(); load();
})();
