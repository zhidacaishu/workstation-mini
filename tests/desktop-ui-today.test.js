const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright-core');
const { desktopLaunchOptions, waitForApi } = require('./desktop-test-utils');
const { loadAllCards } = require('../src/cards');

function localDate(offset) {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

test('今日页复习记录热力图与接下来 7 天在真实窗口可用', { timeout: 120000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-today-desktop-'));
  const vault = path.join(root, 'vault');
  const userData = path.join(root, 'user');
  let app;
  let page;
  let failed = false;

  async function check(name, fn) {
    await t.test(name, { timeout: 45000 }, async () => {
      try {
        await fn();
      } catch (error) {
        failed = true;
        await page?.screenshot({ path: path.join(root, name + '.png') }).catch(() => {});
        throw error;
      }
    });
  }

  async function resize(width, height = 840) {
    await app.evaluate(({ BrowserWindow }, size) => {
      BrowserWindow.getAllWindows().find(win => win.webContents.getURL().startsWith('http')).setContentSize(size.width, size.height);
    }, { width, height });
    await page.waitForFunction(width => innerWidth === width, width);
  }

  try {
    await fs.mkdir(path.join(vault, 'notes', 'plan'), { recursive: true });
    await fs.mkdir(path.join(vault, 'cards'), { recursive: true });
    await fs.mkdir(path.join(vault, 'reviews'), { recursive: true });
    let deck = '---\ndeck: 测试\n---\n\n';
    for (let i = 0; i < 12; i += 1) deck += `## 问题 ${i}\n\n答案 ${i}\n\n`;
    await fs.writeFile(path.join(vault, 'cards', 'deck.md'), deck);
    await fs.writeFile(path.join(vault, 'notes', 'plan', 'todo.md'), `# 待办\n\n- [ ] 提交中期报告 @${localDate(1)}\n- [ ] 准备组会 @${localDate(3)}\n`);
    // 近 40 天里隔天复习几张卡，最近一次在今天。
    const ids = (await loadAllCards(vault)).map(card => card.id);
    const lines = [];
    for (let back = 40; back >= 0; back -= 2) {
      const day = new Date();
      day.setDate(day.getDate() - back);
      day.setHours(9, 0, 0, 0);
      for (let k = 0; k < 1 + (back % 5); k += 1) {
        const ts = new Date(day.getTime() + k * 60000).toISOString();
        lines.push(JSON.stringify({ card_id: ids[(back + k) % ids.length], card_id_version: 2, rating: 3, ts, elapsed_ms: 3000, event_id: `seed-${back}-${k}` }));
      }
    }
    await fs.writeFile(path.join(vault, 'reviews', `${localDate(0).slice(0, 7)}-pc.jsonl`), lines.join('\n') + '\n');

    await fs.mkdir(path.join(userData, 'workstation-data'), { recursive: true });
    await fs.writeFile(path.join(userData, 'workstation-data', 'settings.json'), JSON.stringify({
      schemaVersion: 5, vaultDir: vault, device: 'pc', theme: 'light', syncEnabled: false
    }));
    await fs.writeFile(path.join(userData, 'workstation-data', 'guide.json'), JSON.stringify({ version: 2, status: 'completed', step: 6, checklist: 'hidden' }));

    app = await electron.launch(desktopLaunchOptions(userData));
    page = await app.firstWindow();
    page.setDefaultTimeout(8000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForSelector('.workspace-sidebar');
    await waitForApi(page, '/api/index-status', status => status.phase === 'ready');
    await resize(1280);
    await page.goto(new URL('/', page.url()).href);
    await page.waitForSelector('[data-review-heatmap]');

    await check('热力图完整显示星期标签，整张表只有一个 Tab 位，方向键逐日移动并显示张数和日期', async () => {
      const labels = await page.evaluate(() => {
        const scroller = document.querySelector('[data-heatmap-scroll]').getBoundingClientRect();
        return [...document.querySelectorAll('.heatmap-weekday')].map(label => {
          const box = label.getBoundingClientRect();
          return { text: label.textContent, inside: box.left >= scroller.left - 0.5 && box.right <= scroller.right + 0.5 };
        });
      });
      assert.deepEqual(labels, [{ text: '一', inside: true }, { text: '三', inside: true }, { text: '五', inside: true }]);
      assert.equal(await page.locator('.heat-cell[tabindex="0"]').count(), 1);

      const tip = page.locator('[data-review-heatmap-tip]');
      const today = page.locator('.heat-cell[tabindex="0"]');
      const todayDay = await today.getAttribute('data-day');
      await today.focus();
      await tip.waitFor({ state: 'visible' });
      assert.match(await tip.textContent(), new RegExp(`张${todayDay}$`));
      assert.match(await tip.textContent(), /^\d+ 张/, '数字在前');

      const row = await today.getAttribute('data-row');
      const col = Number(await today.getAttribute('data-col'));
      await page.keyboard.press('ArrowLeft');
      const previousWeek = page.locator(`.heat-cell[data-row="${row}"][data-col="${col - 1}"]`);
      assert.equal(await previousWeek.evaluate(cell => cell === document.activeElement), true);
      assert.equal(await previousWeek.getAttribute('tabindex'), '0');
      assert.equal(await page.locator('.heat-cell[tabindex="0"]').count(), 1, '焦点移动后仍只有一个 Tab 位');
      assert.ok((await tip.textContent()).endsWith(await previousWeek.getAttribute('data-day')));

      await page.keyboard.press('Home');
      assert.equal(await page.locator(`.heat-cell[data-row="${row}"][data-col="0"]`).evaluate(cell => cell === document.activeElement), true);
      await page.keyboard.press('End');
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.col), String(col));

      await page.locator('.desk-header h1').click();
      await tip.waitFor({ state: 'hidden' });
      await page.hover('.heat-cell[data-row="0"][data-col="10"]');
      await tip.waitFor({ state: 'visible' });
      await page.mouse.move(5, 5);
      await tip.waitFor({ state: 'hidden' });
    });

    await check('接下来 7 天每天一行，条形长度按到期张数等比，截止的待办挂在对应日期下', async () => {
      const rows = await page.locator('.forecast-day').evaluateAll(items => items.map(item => ({
        date: item.querySelector('time').getAttribute('datetime'),
        due: Number(item.querySelector('.forecast-count').textContent.replace(/\D/g, '')),
        bar: item.querySelector('.forecast-bar')?.getBoundingClientRect().width || 0,
        deadlines: [...item.querySelectorAll('.forecast-deadlines a')].map(link => link.textContent.trim())
      })));
      assert.equal(rows.length, 7);
      assert.equal(rows[0].date, localDate(1));
      // 「待办，」是写给读屏软件的来源说明。
      assert.deepEqual(rows[0].deadlines, ['待办，截止：提交中期报告']);
      assert.deepEqual(rows[2].deadlines, ['待办，截止：准备组会']);
      const max = Math.max(...rows.map(row => row.due));
      const widest = Math.max(...rows.map(row => row.bar));
      for (const row of rows) {
        if (!row.due) assert.equal(row.bar, 0);
        else assert.ok(Math.abs(row.bar / widest - row.due / max) < 0.05, `条形长度与张数不成比例：${JSON.stringify(row)}`);
      }
    });

    await check('各种窗口宽度下页面不横向滚动，窄窗口里热力图自己滚到最近几周', async () => {
      for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        for (const width of [360, 900, 1100, 1440]) {
          await resize(width);
          await page.goto(new URL('/', page.url()).href);
          await page.waitForSelector('[data-review-heatmap]');
          const size = await page.evaluate(() => {
            const scroller = document.querySelector('[data-heatmap-scroll]');
            const box = scroller.getBoundingClientRect();
            return {
              page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              overflow: scroller.scrollWidth - scroller.clientWidth,
              atEnd: scroller.scrollWidth - scroller.clientWidth - scroller.scrollLeft,
              labelsVisible: [...document.querySelectorAll('.heatmap-weekday')].every(label => {
                const r = label.getBoundingClientRect();
                return r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
              })
            };
          });
          assert.ok(size.page <= 1, `${colorScheme} ${width}px 页面不能横向滚动：${JSON.stringify(size)}`);
          if (size.overflow > 1) assert.ok(size.atEnd <= 1, `${width}px 热力图应停在最近几周：${JSON.stringify(size)}`);
          assert.equal(size.labelsVisible, true, `${width}px 星期标签始终可见`);
        }
      }
    });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (failed) console.error('[desktop-today] artifacts preserved at ' + root);
    if (app) await app.evaluate(({ app: electronApp }) => electronApp.exit(0)).catch(() => {});
    if (!failed) await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});
