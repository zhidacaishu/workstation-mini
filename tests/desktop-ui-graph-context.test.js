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
    const localBar = await page.evaluate(() => ({
      mode: document.querySelector('.graph-mode').getBoundingClientRect().height,
      search: document.querySelector('.graph-search').getBoundingClientRect().height,
      toggle: document.querySelector('.graph-toggle').getBoundingClientRect().height
    }));
    assert.ok(Math.abs(localBar.mode - localBar.search) <= 1 && Math.abs(localBar.mode - localBar.toggle) <= 1,
      '局部图谱顶栏标题框、搜索框与设置按钮高度一致：' + JSON.stringify(localBar));
    const oneHop = await page.locator('.graph-count').textContent();
    await snap('context-local-' + scheme);
    await page.getByRole('link', { name: '2 跳' }).click(); await graphReady(page);
    assert.notEqual(await page.locator('.graph-count').textContent(), oneHop);
    await page.getByRole('link', { name: '返回全局图谱' }).click(); await graphReady(page);
    const globalBar = await page.evaluate(() => ({
      mode: document.querySelector('.graph-mode').getBoundingClientRect().height,
      search: document.querySelector('.graph-search').getBoundingClientRect().height,
      toggle: document.querySelector('.graph-toggle').getBoundingClientRect().height
    }));
    assert.ok(Math.abs(globalBar.mode - globalBar.search) <= 1 && Math.abs(globalBar.mode - globalBar.toggle) <= 1,
      '全局图谱顶栏标题框、搜索框与设置按钮高度一致：' + JSON.stringify(globalBar));
    const legendState = await page.evaluate(() => {
      const items = [...document.querySelectorAll('.graph-legend li')].map(li => li.textContent.trim());
      const ringDots = document.querySelectorAll('.graph-legend .is-cards, .graph-legend .is-due').length;
      return { items, ringDots };
    });
    assert.equal(legendState.ringDots, 0, '图例不再包含卡片外圈圆环');
    assert.ok(!legendState.items.includes('有关联卡片') && !legendState.items.includes('有到期卡片'),
      '图例不包含有关联卡片或有到期卡片：' + JSON.stringify(legendState));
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
        await field.click(); assert.equal(await count(), initial + difference); await field.click();
      }
      for (const chip of await page.locator('.graph-sections button').all()) await chip.click();
      await page.getByRole('heading', { name: '没有符合筛选的节点' }).waitFor();
      await page.getByRole('button', { name: '重置筛选' }).click();
      assert.equal(await count(), initial);
      // A temporarily unavailable index must offer retry, not leave a blank canvas.
      await page.route('**/api/graph', route => route.fulfill({ status: 503, body: '' }));
      await page.getByRole('button', { name: '刷新数据' }).click();
      await page.getByRole('button', { name: '重试', exact: true }).waitFor();
      await page.unroute('**/api/graph');
      await page.getByRole('button', { name: '重试', exact: true }).click(); await graphReady(page);
      assert.equal(await count(), initial);
    }
    await tags.check(); assert.notEqual(await page.locator('.graph-count').textContent(), withoutTags);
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
    const narrowBar = await page.evaluate(() => {
      const titleEl = document.querySelector('.graph-focus-title');
      const original = titleEl.textContent;
      titleEl.textContent = '超长研究笔记标题用于验证窄窗单行截断且顶栏严格等高';
      const sizes = {
        mode: document.querySelector('.graph-mode').getBoundingClientRect().height,
        search: document.querySelector('.graph-search').getBoundingClientRect().height,
        toggle: document.querySelector('.graph-toggle').getBoundingClientRect().height
      };
      titleEl.textContent = original;
      return sizes;
    });
    assert.ok(Math.abs(narrowBar.mode - 44) <= 1
      && Math.abs(narrowBar.search - 44) <= 1
      && Math.abs(narrowBar.toggle - 44) <= 1,
      '360px 窄窗局部图谱长标题下三块顶栏控件仍保持 44px 等高：' + JSON.stringify(narrowBar));
    await snap('context-narrow-' + scheme);
    await toggle.click();
    const box = await page.locator('#graph-drawer').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 361 && box.y + box.height <= 620);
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
    assert.equal(await page.locator('.graph-selection a').first().getAttribute('href'), '/note/research/a.md');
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
