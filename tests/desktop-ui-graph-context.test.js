const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright-core');
const { desktopLaunchOptions, waitForApi } = require('./desktop-test-utils');
const { createReviewService } = require('../src/reviewService');

const target = 'research/attention.md';
const local = '/graph?focus=' + encodeURIComponent(target) + '&depth=1';
const notes = {
  [target]: ['注意力机制', '## 从序列中取回信息\n\n给定一个查询，我们希望模型从输入序列里找出最相关的内容，而不必把所有信息压缩在单一向量里。\n\n## 缩放点积\n\n令 $Q$、$K$ 和 $V$ 分别表示查询、键和值。对点积做缩放后，再沿键的维度归一化。\n\n$$\n\\mathrm{Attention}(Q,K,V) = \\mathrm{softmax}\\!\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right)V\n$$\n\n见 [[softmax|归一化函数]] 和 [[ablation|对照实验]]。', ['Transformer', '序列建模']],
  'reading/transformer.md': ['重读 Transformer', '## 模型结构\n\n编码器不再顺序读取输入。\n每层的 [[attention|注意力]] 直接比较词元之间的关联。\n\n不同的头学习不同关系，见 [[attention#缩放点积|多头注意力]]。\n\n## 尺度与梯度\n\n在 [[attention]] 中，$\\sqrt{d_k}$ 的缩放使梯度保持稳定。\n\n用实验验证 [[attention]] 对长序列的作用。', ['Transformer']],
  'learning/softmax.md': ['Softmax 归一化', '把一组实数变为概率，联系 [[entropy]]。', ['数学基础']],
  'experiments/ablation.md': ['长序列消融实验', '## 评价方法\n\n比较 [[baseline]] 与不同的 [[position]]。', []],
  'research/position.md': ['位置编码', '比较绝对位置与 [[rotary]]。', []],
  'learning/entropy.md': ['交叉熵', '对比 [[likelihood]]。', ['数学基础']],
  'reading/rotary.md': ['旋转位置嵌入', '[[position]] 与 [[relative]] 的区别。', []],
  'research/relative.md': ['相对位置', '[[ablation]]', []],
  'experiments/baseline.md': ['基准模型', '[[metrics]] 和 [[待建对照组]]。', []],
  'inbox/metrics.md': ['评价指标', '[[entropy]]', []],
  'learning/likelihood.md': ['极大似然', '[[entropy]]', []],
  'inbox/idea.md': ['待验证的假设', '尚未整理。', []],
  'calendar/day.md': ['讨论备忘', '[[baseline]]', []]
};

async function launch(t, readOnly, fixture = notes) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-graph-window-'));
  const vault = path.join(root, 'vault'), user = path.join(root, 'user'), settings = path.join(user, 'workstation-data');
  let app;
  t.after(async () => {
    if (app) { await app.evaluate(({ app }) => app.exit(0)).catch(() => {}); await app.close().catch(() => {}); }
    await fs.rm(root, { recursive: true, force: true });
  });
  for (const [id, [title, body, tags]] of Object.entries(fixture)) {
    const file = path.join(vault, 'notes', id);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `---\ntitle: ${title}\ntags: ${JSON.stringify(tags)}\n---\n\n${body}\n`);
  }
  await fs.mkdir(path.join(vault, 'cards'));
  await fs.writeFile(path.join(vault, 'cards', 'sequence.md'), '---\ndeck: 序列建模\n---\n\n## 为什么要除以 $\\sqrt{d_k}$？\n\n控制点积的方差。来自 [[research/attention]]。\n\n## 多头注意力如何组合？\n\n拼接后投影。来自 [[attention]]。\n\n## 何为交叉熵？\n\n来自 [[entropy]]。\n');
  const service = createReviewService({ vaultDir: vault, device: 'test', now: () => new Date('2020-01-01T09:00:00Z') });
  await service.answer((await service.allCards())[0].id, 3, 800, 'fixture-due');
  await fs.mkdir(settings, { recursive: true });
  await fs.writeFile(path.join(settings, 'settings.json'), JSON.stringify({ schemaVersion: 5, vaultDir: vault, readOnly, syncEnabled: false, device: 'graph-test' }));
  await fs.writeFile(path.join(settings, 'guide.json'), JSON.stringify({ version: 2, status: 'completed', step: 6 }));
  app = await electron.launch(desktopLaunchOptions(user));
  const page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  await page.waitForSelector('.workspace-sidebar');
  await waitForApi(page, '/api/index-status', response => response.phase === 'ready');
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const origin = new URL(page.url()).origin;
  const visit = route => page.goto(origin + route);
  const snap = async name => {
    const output = process.env.WORKSTATION_VISUAL_OUTPUT;
    if (!output) return;
    await fs.mkdir(output, { recursive: true });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(output, name + '.png') });
  };
  return { page, visit, snap, errors };
}

async function graphReady(page) {
  await page.waitForFunction(() => /\d/.test(document.querySelector('.graph-count')?.textContent || ''));
  assert.ok(await page.locator('canvas').evaluate(canvas => canvas.width > 0 && canvas.height > 0));
}
async function assertGraphBar(page, height) {
  const heights = await page.locator('.graph-mode, .graph-search, .graph-toggle')
    .evaluateAll(items => items.map(item => item.getBoundingClientRect().height));
  assert.deepEqual(heights, [height, height, height], '标题、搜索框和设置按钮保持等高');
}
async function assertSearchClear(page, height) {
  const search = page.locator('.graph-search input'), clear = page.locator('.graph-search-clear');
  const count = page.locator('.graph-search-count');
  assert.equal(await clear.isHidden(), true);
  await search.fill('注意力机制');
  assert.equal(await count.textContent(), '1 个');
  assert.equal(await clear.isVisible(), true);
  await assertGraphBar(page, height);
  await clear.click();
  assert.equal(await search.inputValue(), '');
  assert.equal(await count.textContent(), '');
  assert.equal(await clear.isHidden(), true);
  assert.equal(await search.evaluate(el => el === document.activeElement), true);
  await assertGraphBar(page, height);
}
async function selectNode(page, title) {
  const search = page.getByRole('searchbox', { name: '搜索节点', exact: true });
  await search.fill(title); await search.press('Enter');
  await page.locator('.graph-selection').waitFor();
  assert.equal(await page.locator('.graph-selection strong').textContent(), title);
}
// Read the painted pixels, not private camera/simulation state. In this fixture the
// selected research note is the only research node with an undimmed blue fill.
async function researchPoint(page) {
  return page.locator('canvas').evaluate(async canvas => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const box = canvas.getBoundingClientRect(), ctx = canvas.getContext('2d');
    const rgb = getComputedStyle(canvas).getPropertyValue('--graph-research').trim().slice(1);
    const [r, g, b] = rgb.match(/../g).map(s => parseInt(s, 16));
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let x = 0, y = 0, count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] === r && data[i + 1] === g && data[i + 2] === b) { x += i / 4 % canvas.width; y += Math.floor(i / 4 / canvas.width); count++; }
    }
    if (!count) throw Error('没有绘出当前主题的研究节点');
    return { x: box.x + x / count * box.width / canvas.width, y: box.y + y / count * box.height / canvas.height };
  });
}
async function assertRail(page, narrow) {
  const geometry = await page.locator('.workspace-sidebar').evaluate((rail, narrow) => {
    const controls = [...rail.querySelectorAll('.workspace-brand, .workspace-search, .workspace-tools a, .workspace-sidebar-footer > *')].filter(el => el.getClientRects().length);
    const boxes = controls.map(el => el.getBoundingClientRect());
    return {
      railFits: rail.scrollHeight <= rail.clientHeight + 1 && rail.scrollWidth <= rail.clientWidth + 1,
      pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      viewport: [innerWidth, innerHeight],
      outside: controls.flatMap((el, i) => {
        const { left, right, top, bottom } = boxes[i];
        if (left >= 0 && right <= innerWidth + 1 && top >= 0 && bottom <= innerHeight && (!narrow || i === 0 || left >= boxes[i - 1].right - 1)) return [];
        return [{ control: el.title || el.className, left, right, top, bottom }];
      }),
      count: controls.length
    };
  }, narrow);
  assert.ok(geometry.railFits && geometry.pageFits && geometry.outside.length === 0, JSON.stringify(geometry));
  if (narrow) assert.equal(geometry.count, 8, '品牌、搜索、三件资料库工具、三个底部入口都可见');
}

test('笔记语境、定向复习与全局/局部图谱在亮暗主题和 360px 窗口可用', { timeout: 90000 }, async t => {
  const { page, visit, snap, errors } = await launch(t, false);
  for (const scheme of ['light', 'dark']) {
    await page.setViewportSize({ width: 1280, height: 840 });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await visit('/note/' + target);
    await page.getByRole('tab', { name: /反向链接/ }).click();
    assert.equal(await page.locator('.backlink-snippet:visible').count(), 3);
    assert.ok(await page.locator('.backlink-snippet .backlink-hit').count() >= 3);
    await snap('context-note-' + scheme);
    const expand = page.getByText(/展开其余/);
    await expand.click();
    assert.equal(await page.locator('.backlink-snippet:visible').count(), 4);
    const extract = page.locator('.backlink-snippet').first();
    await extract.click();
    assert.equal(await page.evaluate(() => document.getElementById(location.hash.slice(1))?.textContent.includes('词元')), true);
    await visit('/note/' + target);
    await page.getByRole('link', { name: '在关系图谱中查看' }).click();
    await graphReady(page);
    assert.equal(await page.getByRole('link', { name: '1 跳' }).getAttribute('aria-current'), 'page');
    await assertGraphBar(page, 48);
    const legend = page.locator('.graph-legend li');
    const sections = ['研究项目', '收件箱', '学习笔记', '阅读笔记', '研究笔记'];
    assert.deepEqual(await legend.allTextContents(), ['研究项目', '学习笔记', '阅读笔记', '研究笔记']);
    assert.deepEqual(await page.locator('#graph-drawer .graph-sections button').allTextContents(), sections);
    const oneHop = await page.locator('.graph-count').textContent();
    await snap('context-local-' + scheme);
    await assertSearchClear(page, 48);
    await page.getByRole('link', { name: '2 跳' }).click(); await graphReady(page);
    assert.notEqual(await page.locator('.graph-count').textContent(), oneHop);
    await page.getByRole('link', { name: '返回全局图谱' }).click(); await graphReady(page);
    await assertGraphBar(page, 48);
    assert.deepEqual(await legend.allTextContents(), [...sections, '待建双链']);
    assert.equal(await page.locator('.graph-legend .is-cards, .graph-legend .is-due').count(), 0);
    const toggle = page.locator('[aria-controls="graph-drawer"]');
    if (await toggle.getAttribute('aria-expanded') !== 'false') await toggle.click();
    await snap('context-global-' + scheme);
    await toggle.click();
    const tags = page.getByRole('checkbox', { name: '标签节点' });
    assert.equal(await tags.isChecked(), false);
    const withoutTags = await page.locator('.graph-count').textContent();
    if (scheme === 'light') {
      const count = async () => Number(await page.locator('[data-graph]').getAttribute('data-node-count'));
      const initial = await count();
      for (const [label, difference] of [['待建双链', -1], ['孤立笔记', -1], ['月历备注', 1]]) {
        const field = page.getByRole('checkbox', { name: label });
        await field.click();
        assert.equal(await count(), initial + difference);
        if (label === '待建双链') assert.deepEqual(await legend.allTextContents(), sections);
        if (label === '月历备注') assert.deepEqual(await legend.allTextContents(), ['月历备注', ...sections, '待建双链']);
        await field.click();
      }
      const size = page.getByRole('slider', { name: '节点大小' });
      const distance = page.getByRole('slider', { name: '连线距离' });
      await size.press('ArrowRight');
      await distance.press('ArrowRight');
      await page.getByRole('checkbox', { name: '连线箭头' }).check();
      for (const chip of await page.locator('.graph-sections button').all()) await chip.click();
      assert.equal(await count(), 0);
      assert.deepEqual(await legend.allTextContents(), []);
      assert.deepEqual(await page.locator('.graph-sections button[aria-pressed="false"]').allTextContents(), sections);
      await page.getByRole('heading', { name: '没有符合筛选的节点' }).waitFor();
      await page.getByRole('button', { name: '重置筛选' }).click();
      assert.equal(await count(), initial);
      assert.deepEqual(await legend.allTextContents(), [...sections, '待建双链']);
      assert.equal(await size.inputValue(), '1.01');
      assert.equal(await distance.inputValue(), '89');
      assert.equal(await page.getByRole('checkbox', { name: '连线箭头' }).isChecked(), true);
      await page.getByRole('button', { name: '重置默认' }).click();
      // A temporarily unavailable index must offer retry, not leave a blank canvas.
      await page.route('**/api/graph', route => route.fulfill({ status: 503, body: '' }));
      await page.getByRole('button', { name: '刷新数据' }).click();
      await page.getByRole('button', { name: '重试', exact: true }).waitFor();
      assert.match(await page.locator('.graph-message.is-banner').innerText(), /上次成功/);
      await page.unroute('**/api/graph');
      await page.getByRole('button', { name: '重试', exact: true }).click(); await graphReady(page);
      await page.locator('.graph-message').waitFor({ state: 'hidden' });
      assert.equal(await count(), initial);
    }
    await tags.check(); assert.notEqual(await page.locator('.graph-count').textContent(), withoutTags);
    assert.deepEqual(await legend.allTextContents(), [...sections, '标签', '待建双链']);
    if (scheme === 'light') {
      assert.equal(await page.locator('.graph-sections button', { hasText: '月历备注' }).count(), 0);
      await selectNode(page, '数学基础');
      const tagLink = page.getByRole('link', { name: '查看标签笔记', exact: true });
      assert.equal(new URL(await tagLink.getAttribute('href'), page.url()).searchParams.get('tag'), '数学基础');
      await page.getByRole('searchbox', { name: '搜索节点', exact: true }).fill('');
      await page.locator('.graph-selection button').click();
    }
    const nodeSizeSlider = page.getByRole('slider', { name: '节点大小' });
    assert.equal(await nodeSizeSlider.getAttribute('step'), '0.01');
    await nodeSizeSlider.focus(); await nodeSizeSlider.press('ArrowRight');
    assert.equal(await nodeSizeSlider.inputValue(), '1.01');
    assert.equal(await nodeSizeSlider.evaluate(el => el.nextElementSibling.value), '1.01');
    const labelThresholdSlider = page.getByRole('slider', { name: '标题阈值' });
    assert.equal(await labelThresholdSlider.getAttribute('data-option'), 'labelThreshold');
    const slider = page.getByRole('slider', { name: '连线距离' });
    await slider.focus(); await slider.press('ArrowRight');
    const distance = await slider.inputValue(); assert.notEqual(distance, '88');
    await snap('context-physics-' + scheme);
    await page.reload(); await graphReady(page);
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    assert.equal(await nodeSizeSlider.inputValue(), '1.01');
    assert.equal(await slider.inputValue(), distance);
    await page.getByRole('button', { name: '重置默认' }).click();
    assert.equal(await nodeSizeSlider.inputValue(), '1');
    await toggle.click();
    await selectNode(page, '注意力机制');
    if (scheme === 'light') {
      await snap('context-selected');
      const node = await researchPoint(page);
      // 确认画布上不再为有到期卡片的节点绘制琥珀色外圈圆环。
      const hasWarnRing = await page.locator('canvas').evaluate(canvas => {
        const ctx = canvas.getContext('2d');
        const hex = getComputedStyle(canvas).getPropertyValue('--warn').trim().slice(1);
        const [r, g, b] = hex.match(/../g).map(s => parseInt(s, 16));
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
        for (let i = 0; i < data.length; i += 4) {
          if (Math.abs(data[i] - r) <= 4 && Math.abs(data[i + 1] - g) <= 4 && Math.abs(data[i + 2] - b) <= 4) return true;
        }
        return false;
      });
      assert.equal(hasWarnRing, false, '节点周围不应再绘制到期卡片外圈圆环');
      await page.mouse.move(node.x, node.y);
      assert.match(await page.getByRole('tooltip').innerText(), /注意力机制[\s\S]*到期 1 张/);
      await snap('context-selected-hover');
      // Zoom anchored at the pointer keeps this node in place, and a drag never opens a note.
      await page.mouse.wheel(0, -120);
      await page.mouse.down(); await page.mouse.move(node.x + 50, node.y + 22, { steps: 3 });
      assert.ok(await page.locator('canvas').evaluate(el => el.classList.contains('is-dragging')));
      await page.mouse.up();
      assert.equal(new URL(page.url()).pathname, '/graph');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.graph-selection').isVisible(), false);
      await page.keyboard.press('0');
      await selectNode(page, '注意力机制');
      await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
      const dark = await researchPoint(page);
      await page.mouse.dblclick(dark.x, dark.y);
      await page.waitForURL('**/note/' + target);
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await visit('/graph'); await graphReady(page);
      await selectNode(page, '待建对照组');
      const create = page.getByRole('link', { name: '创建笔记', exact: true });
      assert.equal(new URL(await create.getAttribute('href'), page.url()).searchParams.get('path'), '待建对照组');
      await selectNode(page, '注意力机制');
    }
    const review = page.locator('.graph-selection a[href^="/review?"]');
    await review.click();
    await page.locator('#review-reveal').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('note'), target);
    await page.reload(); await page.locator('#review-reveal').waitFor();
    await visit('/graph'); await graphReady(page);
    await page.setViewportSize({ width: 900, height: 620 });
    await page.waitForFunction(() => document.querySelector('.workspace-sidebar').clientHeight === 620);
    await assertRail(page, false);
    await page.setViewportSize({ width: 360, height: 620 });
    await visit(local); await graphReady(page);
    await page.evaluate(() => document.documentElement.classList.add('chrome-inset'));
    await assertRail(page, true);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    const title = page.locator('.graph-focus-title'), original = await title.textContent();
    await title.evaluate(el => { el.textContent = '超长研究笔记标题用于验证窄窗单行截断且顶栏严格等高'; });
    await assertSearchClear(page, 44);
    await title.evaluate((el, text) => { el.textContent = text; }, original);
    await snap('context-narrow-' + scheme);
    await toggle.click();
    const box = await page.locator('#graph-drawer').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 361 && box.y + box.height <= 620);
    await selectNode(page, '注意力机制');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false', '定位时临时收起设置');
    await page.locator('.graph-legend summary').click();
    const accessible = await page.evaluate(() => {
      const [selection, legend, tools] = ['.graph-selection', '.graph-legend', '.graph-tools']
        .map(selector => document.querySelector(selector).getBoundingClientRect());
      const controls = document.querySelectorAll('.graph-selection :is(a, button), .graph-legend summary, [data-node-list], .graph-tools button');
      return selection.bottom <= legend.top && legend.bottom <= tools.top && [...controls].every(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      });
    });
    assert.equal(accessible, true, '展开图例、工具栏和选中条互不遮挡');
    // 等待 details 完成布局，ResizeObserver 才能读到选中条最终高度。
    await page.locator('.graph-legend[open]').evaluate(el => new Promise(resolve => {
      const observer = new ResizeObserver(() => { observer.disconnect(); resolve(); });
      observer.observe(el);
    }));
    const point = await researchPoint(page);
    const bar = await page.locator('.graph-selection').evaluate(el => el.getBoundingClientRect().top);
    await snap('context-legend-' + scheme);
    assert.ok(point.y + 18 < bar, '展开图例后，定位节点应完整露在选中条上方 ' + JSON.stringify({ point, bar }));
    await page.locator('[data-node-list]').click();
    assert.equal(await page.locator('.graph-directory input').inputValue(), '注意力机制');
    assert.equal(await page.locator('.graph-directory tbody tr').count(), 1);
    await snap('context-directory-' + scheme);
    await page.locator('[data-list-close]').click();
    await toggle.click();
    await page.keyboard.press('Escape');
    assert.equal(await toggle.evaluate(el => el === document.activeElement), true);
    assert.equal(await page.locator('.graph-selection').isVisible(), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.graph-selection').isVisible(), false);
  }
  assert.deepEqual(errors, []);
});

test('图谱搜索回车优先选中同名笔记，即使待建节点连接更多', { timeout: 30000 }, async t => {
  const { page, visit } = await launch(t, false, {
    'research/a.md': ['研究记录', '实验', []],
    'research/b.md': ['记录乙', '[[研究记录]] 和 [[research/a]]', []],
    'research/c.md': ['记录丙', '[[研究记录]]', []]
  });
  await visit('/graph');
  await graphReady(page);
  const search = page.getByRole('searchbox', { name: '搜索节点', exact: true });
  for (const term of ['研究', '研究记录']) {
    await search.fill(term);
    await search.press('Enter');
    assert.equal(await page.locator('.graph-search-count').textContent(), '2 个');
    const first = page.locator('.graph-selection a').first();
    assert.equal(await first.getAttribute('href'), '/note/research/a.md');
    await search.press('Enter');
    assert.match(await first.getAttribute('href'), /^\/new\?path=/);
    await search.press('Enter');
    assert.equal(await first.getAttribute('href'), '/note/research/a.md');
    await search.press('Escape');
    assert.equal(await search.inputValue(), '');
    assert.equal(await page.locator('.graph-search-clear').isHidden(), true);
    assert.equal(await page.locator('.graph-selection').isVisible(), true);
  }
});

test('只读笔记与图谱均可定向复习，不提供卡片编辑和待建操作', { timeout: 45000 }, async t => {
  const { page, visit, errors } = await launch(t, true);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await visit('/note/' + target);
  await page.getByRole('tab', { name: /反向链接/ }).click();
  assert.equal(await page.locator('.note-layout a[href*="/edit"]').count(), 0);
  await page.locator('#note-panel-backlinks a[href^="/review?"]').click();
  await page.locator('#review-reveal').click();
  await page.locator('[data-rating="4"]').click();
  await page.locator('#review-undo').click();
  await page.locator('#review-undo').waitFor({ state: 'hidden' });
  await page.locator('#review-reveal').waitFor({ state: 'visible' });
  await visit('/graph'); await graphReady(page);
  await selectNode(page, '待验证的假设');
  assert.equal(await page.locator('.graph-selection a[href^="/note/"]').count(), 1);
  await selectNode(page, '待建对照组');
  assert.equal(await page.locator('.graph-selection a[href^="/new"]').count(), 0);
  assert.deepEqual(errors, []);
});

// 默认不画箭头，按描边时的线段数记录合批连线，填充的菱形则是标签节点。
async function recordGraphPaint(page) {
  await page.addInitScript(() => {
    const proto = CanvasRenderingContext2D.prototype;
    for (const name of ['fillRect', 'beginPath', 'lineTo', 'arc', 'stroke', 'fill', 'fillText']) {
      const method = proto[name];
      proto[name] = function (...args) {
        if (this.canvas.matches('.graph-canvas')) {
          if (name === 'fillRect') this.canvas.paint = { nodes: [], titles: [], edges: [] };
          const frame = this.canvas.paint;
          if (name === 'beginPath') frame.segments = 0;
          if (name === 'lineTo') frame.segments++;
          if (name === 'arc') frame.nodes.push({ x: args[0], y: args[1], r: args[2], strokes: 0 });
          if (name === 'stroke') {
            if (frame.nodes.length) frame.nodes.at(-1).strokes++;
            for (let i = 0; i < frame.segments; i++) frame.edges.push({ alpha: this.globalAlpha, color: this.strokeStyle });
          }
          if (name === 'fill') {
            if (frame.segments) frame.nodes.push({ strokes: 0 });
            Object.assign(frame.nodes.at(-1), { alpha: this.globalAlpha, color: this.fillStyle });
          }
          if (name === 'fillText') frame.titles.push({ text: args[0], alpha: this.globalAlpha, font: this.font, color: this.fillStyle });
        }
        return method.apply(this, args);
      };
    }
  });
  const canvas = page.locator('.graph-canvas');
  return async function paint(expected, titles) {
    const frame = await canvas.evaluate(async el => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const style = getComputedStyle(el), { x, y } = el.getBoundingClientRect();
      return { ...el.paint, x, y, research: style.getPropertyValue('--graph-research').trim(), inbox: style.getPropertyValue('--graph-inbox').trim(),
        text: style.getPropertyValue('--text').trim(), edge: style.getPropertyValue('--graph-edge').trim(),
        clean: (style.outlineStyle === 'none' || style.outlineWidth === '0px') && style.boxShadow === 'none' };
    });
    assert.equal(frame.clean, true);
    assert.equal(frame.nodes.length, expected);
    assert.ok(frame.nodes.every(node => node.strokes === 0));
    assert.deepEqual(frame.titles.filter(item => /600 12px/.test(item.font)).map(item => item.text).sort(), [...titles].sort());
    for (const text of titles) {
      const title = frame.titles.find(item => item.text === text);
      assert.equal(title?.alpha, 1, text);
      assert.equal(title.color, frame.text);
    }
    return frame;
  };
}

async function assertOverlayCache(page) {
  const counts = await page.evaluate(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await document.fonts.ready;
    await frame(); await frame();
    const panel = document.querySelector('.graph-mode'), canvas = document.querySelector('.graph-canvas');
    const measure = panel.getBoundingClientRect;
    let reads = 0;
    panel.getBoundingClientRect = function () { reads++; return measure.call(this); };
    try {
      const paints = new Set();
      for (const tool of ['minus', 'plus', 'minus', 'plus']) {
        document.querySelector(`[data-graph-tool="${tool}"]`).click();
        await frame();
        paints.add(canvas.paint);
      }
      const duringZoom = reads;
      document.querySelector('.graph-legend summary').click();
      await frame(); await frame();
      return { paints: paints.size, duringZoom, afterToggle: reads };
    } finally {
      delete panel.getBoundingClientRect;
    }
  });
  assert.equal(counts.paints, 4);
  assert.equal(counts.duringZoom, 0, '连续缩放复用浮层位置');
  assert.ok(counts.afterToggle > 0, '图例开合后重新测量浮层');
}

test('图谱实心节点在各焦点下只画一层，悬停别处保留选中节点，画布无焦点框', { timeout: 30000 }, async t => {
  const { page, visit, errors } = await launch(t, false, {
    [target]: ['甲笔记', '独立笔记', []],
    'reading/b.md': ['乙笔记', '另一篇独立笔记', []]
  });
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const paint = await recordGraphPaint(page), canvas = page.locator('.graph-canvas');
  await visit('/graph'); await graphReady(page);
  assert.deepEqual(await page.locator('.graph-legend li').allTextContents(), ['阅读笔记', '研究笔记']);
  await canvas.focus();
  const frame = await paint(2, []);
  const a = frame.nodes.find(n => n.color === frame.research);
  const b = frame.nodes.find(n => n !== a);
  await page.mouse.move(frame.x + a.x, frame.y + a.y);
  await paint(2, ['甲笔记']);
  await page.mouse.click(frame.x + a.x, frame.y + a.y);
  await paint(2, ['甲笔记']);
  await page.mouse.move(frame.x + b.x, frame.y + b.y);
  const both = await paint(2, ['甲笔记', '乙笔记']);
  assert.ok(both.nodes.every(n => n.alpha === 1));
  assert.equal(await page.locator('.graph-selection strong').innerText(), '甲笔记');
  await page.locator('.graph-selection button').click();
  await paint(2, []);
  await page.locator('.graph-search input').fill('甲笔记');
  await paint(2, ['甲笔记']);
  await visit(local); await graphReady(page);
  await paint(1, ['甲笔记']);
  assert.deepEqual(errors, []);
});

async function largeReducedMotionGraph(page) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const nodes = Array.from({ length: 420 }, (_, i) => ({
    id: 'research/' + i + '.md', type: 'note', title: '笔记' + i, section: 'research',
    inDegree: 1, outDegree: 1, degree: 2
  }));
  const edges = nodes.map((node, i) => ({ source: node.id, target: nodes[(i + 1) % nodes.length].id, type: 'link' }));
  await page.route('**/api/graph', route => route.fulfill({ json: {
    nodes, edges, sections: [{ id: 'research', label: '研究' }], cardsAvailable: false
  } }));
}

test('减少动态效果的大图在后台计算，重排中可以搜索、替换筛选、重新布局', { timeout: 30000 }, async t => {
  const { page, visit, errors } = await launch(t, false, { [target]: ['中心', '正文', []] });
  await largeReducedMotionGraph(page);
  await visit('/graph');
  await graphReady(page);
  const graph = page.locator('[data-graph]');
  await page.waitForFunction(() => !document.querySelector('[data-graph]').hasAttribute('aria-busy'));
  const result = await graph.evaluate(el => {
    const layout = el.querySelector('[data-graph-tool="layout"]');
    const search = el.querySelector('.graph-search input');
    const filter = el.querySelector('.graph-sections button');
    layout.click();
    const queued = el.getAttribute('aria-busy');
    search.value = '笔记11';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    const count = el.querySelector('.graph-search-count').textContent;
    filter.click();
    const empty = [el.dataset.nodeCount, el.hasAttribute('aria-busy')];
    filter.click();
    layout.click();
    return { queued, count, empty, restored: el.dataset.nodeCount };
  });
  assert.deepEqual(result, { queued: 'true', count: '11 个', empty: ['0', false], restored: '420' });
  await page.waitForFunction(() => !document.querySelector('[data-graph]').hasAttribute('aria-busy'));
  await page.locator('.graph-search input').press('Enter');
  assert.equal(await page.locator('.graph-selection strong').innerText(), '笔记11');
  assert.equal(await graph.getAttribute('data-edge-count'), '420');
  assert.deepEqual(errors, []);
});

test('大图重排中按住再拖动仍跟随指针，换图后不保留旧坐标的悬浮提示', { timeout: 30000 }, async t => {
  const { page, visit, errors } = await launch(t, false, { [target]: ['中心', '正文', []] });
  await largeReducedMotionGraph(page);
  await page.setViewportSize({ width: 1180, height: 760 });
  const paint = await recordGraphPaint(page);
  // 让布局任务恰好在按下和第一次移动之间执行，不依赖机器快慢。
  await page.addInitScript(() => {
    const pending = [], post = scheduler.postTask.bind(scheduler);
    scheduler.postTask = (fn, options) => options?.priority === 'background' ? pending.push(fn) : post(fn, options);
    window.flushLayout = () => {
      if (!pending.length) throw new Error('没有排队的后台布局');
      for (let i = 0; pending.length; i++) {
        if (i > 400) throw new Error('布局任务未收敛');
        pending.shift()();
      }
      scheduler.postTask = post;
    };
  });
  const tip = page.locator('.graph-tooltip');
  const hover = async () => {
    await page.mouse.move(5, 5);
    await visit('/graph');
    await graphReady(page);
    const frame = await paint(420, []);
    const node = frame.nodes[145];
    await page.mouse.move(frame.x + node.x, frame.y + node.y);
    await tip.waitFor({ state: 'visible' });
    return { frame, node, title: await tip.locator('strong').innerText() };
  };
  const { frame, node, title } = await hover();
  await page.mouse.down();
  await page.evaluate(() => window.flushLayout());
  await page.mouse.move(frame.x + node.x + 12, frame.y + node.y);
  const moved = (await paint(420, [title])).nodes[145];
  await page.mouse.up();
  const offset = Math.hypot(moved.x - node.x - 12, moved.y - node.y);
  assert.ok(offset < 1, '节点偏离指针 ' + offset + ' px');
  await page.waitForFunction(() => !document.querySelector('[data-graph]').hasAttribute('aria-busy'));
  await hover();
  await page.evaluate(() => window.flushLayout());
  assert.equal(await tip.isHidden(), true);
  const clicked = await hover();
  await page.mouse.down();
  await page.evaluate(() => window.flushLayout());
  await page.mouse.up();
  await page.waitForFunction(() => !document.querySelector('[data-graph]').hasAttribute('aria-busy'));
  assert.equal(await page.locator('.graph-selection strong').innerText(), clicked.title);
  assert.deepEqual(errors, []);
});

test('图谱刷新期间打开节点列表，刷新后选择的节点只绘制一个标题', { timeout: 30000 }, async t => {
  const { page, visit, errors } = await launch(t, false, {
    [target]: ['甲笔记', '独立笔记', []],
    'reading/b.md': ['乙笔记', '另一篇独立笔记', []]
  });
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const paint = await recordGraphPaint(page);
  await visit('/graph'); await graphReady(page);
  await paint(2, []);
  const entry = page.locator('.graph-directory tbody button', { hasText: '甲笔记' });
  async function chooseAfterRefresh(remove) {
    const { promise, resolve } = Promise.withResolvers();
    const graph = remove && await page.evaluate(async () => (await fetch('/api/graph')).json());
    if (remove) graph.nodes = graph.nodes.filter(node => node.id !== target);
    await page.route('**/api/graph', async route => {
      await promise;
      return remove ? route.fulfill({ json: graph }) : route.continue();
    }, { times: 1 });
    try {
      await page.locator('[data-graph-tool="refresh"]').click();
      await page.locator('[data-node-list]').click();
      await entry.waitFor();
    } finally { resolve(); }
    await page.waitForFunction(() => !document.querySelector('[data-graph-tool="refresh"]').disabled);
    await entry.click();
  }
  await chooseAfterRefresh(false);
  assert.equal(await page.locator('.graph-selection strong').innerText(), '甲笔记');
  const frame = await paint(2, ['甲笔记']);
  assert.equal(frame.titles.filter(title => title.text === '甲笔记').length, 1);
  await chooseAfterRefresh(true);
  assert.equal(await page.locator('.graph-selection').isVisible(), false);
  assert.deepEqual(await page.locator('.graph-directory tbody button').allTextContents(), ['乙笔记']);
  assert.equal(await page.locator('.graph-directory input').evaluate(el => el === document.activeElement), true);
  await paint(1, []);
  assert.deepEqual(errors, []);
});

test('局部图谱两跳和三跳默认全亮，仅强调中心标题，搜索清空后恢复', { timeout: 30000 }, async t => {
  const { page, visit, snap, errors } = await launch(t, false, {
    [target]: ['中心笔记', '[[b]]', []],
    'reading/b.md': ['一跳笔记', '[[c]]', ['相关主题']],
    'learning/c.md': ['二跳笔记', '[[d]]', []],
    'inbox/d.md': ['三跳笔记', '链尾', []],
    'outside.md': ['无关笔记', '不在局部图中', []]
  });
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const paint = await recordGraphPaint(page);
  await page.mouse.move(1, 1);
  for (const depth of [2, 3]) {
    await visit('/graph?focus=' + encodeURIComponent(target) + '&depth=' + depth);
    await graphReady(page);
    const frame = await paint(depth + 1, ['中心笔记']);
    assert.equal(frame.titles.length, depth + 1);
    assert.ok(frame.nodes.every(n => n.alpha === 1));
    assert.equal(frame.edges.length, depth);
    assert.ok(frame.edges.every(e => e.alpha === 1 && e.color === frame.edge));
    const sections = ['学习笔记', '阅读笔记', '研究笔记'];
    if (depth === 3) {
      sections.unshift('收件箱');
      // 链首和链尾的度数相同，半径只差中心节点的强调量。
      const center = frame.nodes.find(n => n.color === frame.research), end = frame.nodes.find(n => n.color === frame.inbox);
      assert.ok(Math.abs(center.r - end.r - 1.5) < 0.01);
    }
    assert.deepEqual(await page.locator('.graph-legend li').allTextContents(), sections);
    await snap('context-local-depth-' + depth);
  }
  await page.locator('.graph-search input').fill('三跳笔记');
  const searching = await paint(4, ['中心笔记', '三跳笔记']);
  assert.ok(searching.nodes.some(n => n.alpha < 1));
  assert.equal(searching.edges.filter(e => e.color !== searching.edge).length, 1);
  await page.locator('.graph-search-clear').click();
  const restored = await paint(4, ['中心笔记']);
  assert.ok(restored.nodes.every(n => n.alpha === 1));
  assert.ok(restored.edges.every(e => e.alpha === 1 && e.color === restored.edge));
  await assertOverlayCache(page);
  await page.locator('.graph-toggle').click();
  await page.getByRole('checkbox', { name: '标签节点' }).check();
  const tagged = await paint(5, ['中心笔记']);
  assert.equal(tagged.edges.length, 4);
  assert.ok(tagged.edges.every(e => e.alpha === 1 && e.color === tagged.edge));
  assert.ok(tagged.nodes.every(n => n.alpha === 1));
  assert.deepEqual(await page.locator('.graph-legend li').allTextContents(), ['收件箱', '学习笔记', '阅读笔记', '研究笔记', '标签']);
  assert.deepEqual(errors, []);
});
