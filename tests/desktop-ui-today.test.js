const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright-core');
const { desktopLaunchOptions, waitForApi } = require('./desktop-test-utils');
const ejs = require('ejs');
const ui = require('../src/viewHelpers');
const { encodePath } = require('../src/vault/paths');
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

      const tipNodes = await tip.evaluateHandle(element => [...element.children]);
      const row = await today.getAttribute('data-row');
      const col = Number(await today.getAttribute('data-col'));
      await page.keyboard.press('ArrowLeft');
      const previousWeek = page.locator(`.heat-cell[data-row="${row}"][data-col="${col - 1}"]`);
      assert.equal(await previousWeek.evaluate(cell => cell === document.activeElement), true);
      assert.equal(await previousWeek.getAttribute('tabindex'), '0');
      assert.equal(await page.locator('.heat-cell[tabindex="0"]').count(), 1, '焦点移动后仍只有一个 Tab 位');
      assert.ok((await tip.textContent()).endsWith(await previousWeek.getAttribute('data-day')));
      assert.equal(await tipNodes.evaluate(nodes => nodes.length === 2 && nodes.every(node => node.isConnected)), true);
      await tipNodes.dispose();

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

    await check('直接缩窗保留最近几周，键盘滚动保留提示，手动查看历史不被拉回', async () => {
      const scroll = page.locator('.heatmap-scroll');
      const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await resize(360);
      await frames();
      assert.ok(await scroll.evaluate(el => el.scrollWidth > el.clientWidth && el.scrollWidth - el.clientWidth - el.scrollLeft <= 1));
      await page.locator('.heat-cell[tabindex="0"]').focus();
      for (const key of ['Home', 'End']) {
        await page.keyboard.press(key);
        await frames();
        assert.equal(await page.evaluate(() => {
          const cell = document.activeElement, tip = document.querySelector('.heatmap-tip');
          return !tip.hidden && tip.textContent.endsWith(cell.dataset.day)
            && cell.getBoundingClientRect().left >= document.querySelector('.heatmap tbody th').getBoundingClientRect().right;
        }), true, key);
      }
      await scroll.evaluate(el => { el.scrollLeft = 18; });
      await frames();
      assert.equal(await page.locator('.heatmap-tip').isVisible(), false);
      await resize(380);
      await frames();
      assert.ok(await scroll.evaluate(el => Math.abs(el.scrollLeft - 18) <= 1));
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
    await check('超长待办和错误通知保持按钮可点，正文按类型截断或滚动', async () => {
      await resize(360);
      const metrics = await page.evaluate(async () => {
        const text = 'https://example.org/' + 'a'.repeat(500);
        window.workstationUI.notify(text, { action: { label: '撤销', onClick() {} } });
        window.workstationUI.notify(text, { type: 'error' });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const message = document.querySelector('.toast.has-action p'), error = document.querySelector('.toast.is-error p');
        return {
          lines: Math.round(message.clientHeight / parseFloat(getComputedStyle(message).lineHeight)),
          scrollable: error.clientHeight <= 160 && error.scrollHeight > error.clientHeight,
          clickable: [...document.querySelectorAll('.toast button')].every(el => {
            const r = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
          })
        };
      });
      assert.deepEqual(metrics, { lines: 3, scrollable: true, clickable: true });
      await page.locator('.toast.is-error .toast-close').click();
      await page.locator('.toast.has-action .toast-close').click();
      await page.locator('.toast').first().waitFor({ state: 'hidden' });
    });

    await check('跨年七天共享单行日期列，零张、五位数和无卡片的截止事项对齐', async () => {
      const date = '2026-12-27';
      const forecast = [0, 50000, 99999, 80, 0, 9999, 1].map((due, i) => ({
        date: ui.addDays(date, i + 1), label: ['明天', '周二', '周三', '周四', '周五', '周六', '周日'][i], due,
        deadlines: [{ source: '待办', label: '年度汇报', path: 'todo.md' }]
      }));
      for (const hasCards of [true, false]) {
        const html = await ejs.renderFile(path.join(__dirname, '../src/views/today.ejs'), {
          ui, encodePath, title: '今日', recent: [], readOnly: false, snapshot: { date, overview: { forecast, hasCards } }
        });
        await page.locator('.desk-forecast').evaluate((el, html) => {
          el.replaceWith(new DOMParser().parseFromString(html, 'text/html').querySelector('.desk-forecast'));
        }, html);
        assert.equal(await page.locator('.forecast-date time').nth(4).innerText(), '2027/1/1');
        for (const width of [360, 1041, 1280]) {
          await resize(width);
          const rows = await page.locator('.forecast-day').evaluateAll(days => days.map(day => {
            const rect = selector => day.querySelector(selector)?.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(day.querySelector('.forecast-weekday'));
            const load = rect('.forecast-load'), bar = rect('.forecast-bar'), count = rect('.forecast-count');
            return {
              lines: range.getClientRects().length, date: rect('.forecast-date').left,
              axis: rect('.forecast-deadlines').left, start: (bar || count)?.left,
              bar: bar?.width, fits: !count || count.right <= load.right + 1
            };
          }));
          assert.equal(rows.length, 7);
          const maxBar = rows[2].bar;
          if (hasCards) assert.ok(maxBar > 3);
          for (const [i, row] of rows.entries()) {
            assert.equal(row.lines, 1);
            assert.equal(row.date, rows[0].date);
            assert.equal(row.axis, rows[0].axis);
            if (hasCards) {
              assert.equal(row.start, row.axis);
              assert.ok(row.fits, width + 'px 数字溢出');
              const due = forecast[i].due;
              if (!due) assert.equal(row.bar, undefined, '零张不画条形');
              else {
                const scaled = maxBar * due / 99999;
                assert.ok(row.bar >= 3, `${width}px 下 ${due} 张的条形太窄`);
                assert.ok(Math.abs(row.bar - Math.max(3, scaled)) <= (scaled < 3 ? 0.5 : 0.05),
                  `${width}px 下 ${due} 张的条形宽度为 ${row.bar}px`);
              }
            } else assert.equal(row.start, undefined);
          }
          if (hasCards && process.env.WORKSTATION_VISUAL_OUTPUT) {
            await fs.mkdir(process.env.WORKSTATION_VISUAL_OUTPUT, { recursive: true });
            await page.locator('.desk-forecast').screenshot({ path: path.join(process.env.WORKSTATION_VISUAL_OUTPUT, 'forecast-' + width + '.png') });
          }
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
