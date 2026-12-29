// 长列表延后屏幕外的布局，仍需确保浏览器能查找、键盘可达、表单不会因滚动而重建。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { _electron: electron } = require('playwright-core');
const { desktopLaunchOptions, waitForApi } = require('./desktop-test-utils');

test('长列表的屏幕外操作与窄窗布局', { timeout: 60000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-desktop-lists-'));
  const vault = path.join(root, 'vault');
  const user = path.join(root, 'user');
  const data = path.join(user, 'workstation-data');
  let instance;
  t.after(async () => {
    if (instance) {
      await instance.evaluate(({ app }) => app.exit(0)).catch(() => {});
      await instance.close().catch(() => {});
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  for (const dir of [data, path.join(vault, 'notes'), path.join(vault, 'cards')]) await fs.mkdir(dir, { recursive: true });
  const ids = Array.from({ length: 193 }, (_, i) => String(i).padStart(3, '0'));
  await fs.writeFile(path.join(vault, 'cards', 'list.md'), '---\ndeck: 需要截断的长卡组名称，含标点和数字 012345\n---\n\n'
    + ids.map(id => '## 长列表题目' + id + '\n\n答案' + id + '\n').join('\n'));
  await fs.writeFile(path.join(vault, 'notes', 'plan.md'), ids.map(id => '- [ ] 计划任务' + id).join('\n'));
  await fs.writeFile(path.join(data, 'guide.json'), JSON.stringify({ step: 7, status: 'completed' }));
  await fs.writeFile(path.join(data, 'settings.json'), JSON.stringify({
    schemaVersion: 1, vaultDir: vault, device: 'lists-smoke', syncEnabled: false
  }));
  instance = await electron.launch(desktopLaunchOptions(user));
  const page = await instance.firstWindow();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.waitForSelector('.workspace-sidebar');
  await waitForApi(page, '/api/index-status', status => status.phase === 'ready');
  const origin = new URL(page.url()).origin;
  await page.setViewportSize({ width: 1220, height: 760 });
  await page.goto(origin + '/cards');
  await page.evaluate(() => document.fonts.ready);

  await t.test('搜索面板打开时两个窗口拖动区都暂停，关闭时恢复', async () => {
    await page.evaluate(() => document.documentElement.classList.add('chrome-inset'));
    const regions = () => page.evaluate(() => [
      getComputedStyle(document.querySelector('.workspace-sidebar')).webkitAppRegion,
      getComputedStyle(document.querySelector('.workspace-main'), '::before').webkitAppRegion
    ]);
    assert.deepEqual(await regions(), ['drag', 'drag']);
    await page.locator('[data-palette-open]').first().click();
    await page.waitForSelector('#palette[open]');
    assert.deepEqual(await regions(), ['no-drag', 'no-drag']);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#palette[open]', { state: 'detached' });
    assert.deepEqual(await regions(), ['drag', 'drag']);
  });

  await t.test('原生查找可见最后一张卡，Tab 后暂停保留焦点，撤销后计数恢复', async () => {
    const rows = page.locator('.card-row');
    assert.equal(await rows.count(), ids.length);
    const last = rows.last();
    const title = last.locator('.card-row-front');
    const query = await title.textContent();
    assert.ok(await page.evaluate(text => window.find(text), query));
    await page.waitForFunction(() => scrollY > innerHeight);
    await title.focus();
    await page.keyboard.press('Tab');
    const button = last.locator('button[name="suspended"]');
    assert.ok(await button.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-cards-meta][data-paused="1"]', { state: 'attached' });
    assert.ok(await button.evaluate(el => el === document.activeElement && el.value === '0'));
    await page.locator('.toast-action').last().click();
    await page.waitForSelector('[data-cards-meta][data-paused="0"]', { state: 'attached' });
    assert.equal(await button.textContent(), '暂停');
    assert.equal(await rows.locator('.card-state').count(), ids.length);
  });

  await t.test('窄窗卡组、状态和操作垂直居中且无横向溢出', async () => {
    await page.setViewportSize({ width: 360, height: 720 });
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
    const first = page.locator('.card-row').first();
    const result = await first.evaluate(row => {
      const boxes = ['.card-row-deck', '.card-state', '.card-row-action'].map(s => row.querySelector(s).getBoundingClientRect());
      const centers = boxes.map(box => box.top + box.height / 2);
      return { overflow: document.documentElement.scrollWidth - innerWidth, spread: Math.max(...centers) - Math.min(...centers),
        ordered: boxes[0].right <= boxes[1].left && boxes[1].right <= boxes[2].left && boxes[2].right <= innerWidth };
    });
    assert.ok(result.spread <= 1 && result.overflow <= 0 && result.ordered, JSON.stringify(result));
  });

  await t.test('未保存的日期滚出很远再返回仍可还原', async () => {
    await page.goto(origin + '/plan?view=list');
    const tasks = page.locator('[data-plan-task]');
    assert.equal(await tasks.count(), ids.length);
    const last = tasks.last();
    const field = last.locator('[name="due"]');
    await field.focus();
    await page.waitForFunction(() => scrollY > innerHeight);
    await field.fill('2031-02-03');
    await tasks.first().locator('.plan-checkbox').focus();
    await page.waitForFunction(() => scrollY < innerHeight);
    await field.focus();
    await page.waitForFunction(() => scrollY > innerHeight);
    assert.equal(await field.inputValue(), '2031-02-03');
    assert.ok(await last.locator('[data-task-save]').isVisible());
    await last.locator('[data-task-revert]').click();
    assert.equal(await field.inputValue(), '');
    assert.equal(await page.evaluate(() => window.workstationPlan.hasUnsavedChanges()), false);
  });
  assert.deepEqual(errors, []);
});
