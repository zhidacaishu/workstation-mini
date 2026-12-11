const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright-core');
const { desktopLaunchOptions, waitForApi } = require('./desktop-test-utils');

test('设置页外观实时预览、保存并关闭、资料库复制迁移与 Git 远端管理在真实窗口可用', { timeout: 120000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-settings-desktop-'));
  const vault = path.join(root, 'vault-source');
  const emptyTarget = path.join(root, 'vault-migrated');
  const existingTarget = path.join(root, 'vault-existing');
  // 新运行时在这个目录上启动失败（测试钩子），用来验证复制完成之后失败时的撤销。
  const failTarget = path.join(root, 'vault-fail-target');
  const userData = path.join(root, 'user');
  let app;
  let failed = false;

  async function check(name, fn) {
    await t.test(name, { timeout: 45000 }, async () => {
      try {
        await fn();
      } catch (error) {
        failed = true;
        throw error;
      }
    });
  }

  async function openSettingsWindow() {
    const opened = app.waitForEvent('window');
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('show-settings').click());
    const win = await opened;
    win.setDefaultTimeout(8000);
    await win.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
    await win.waitForSelector('body[data-settings-state="clean"]');
    return win;
  }

  try {
    await fs.mkdir(path.join(vault, 'notes'), { recursive: true });
    await fs.mkdir(path.join(vault, 'cards'), { recursive: true });
    await fs.mkdir(path.join(vault, 'attachments'), { recursive: true });
    await fs.writeFile(path.join(vault, 'notes', 'hello.md'), '# 原始笔记\n\n迁移前的内容。\n');
    await fs.writeFile(path.join(vault, 'cards', 'deck.md'), '---\ndeck: 默认\n---\n\n## 问题\n\n答案\n');
    await fs.writeFile(path.join(vault, 'attachments', 'sample.txt'), 'attachment-body');
    await fs.writeFile(path.join(vault, 'workstation.db'), 'stale-derived-index');

    await fs.mkdir(emptyTarget, { recursive: true });
    await fs.mkdir(failTarget, { recursive: true });
    await fs.mkdir(path.join(existingTarget, 'notes'), { recursive: true });
    await fs.writeFile(path.join(existingTarget, 'notes', 'other.md'), '# 另一个资料库\n');

    await fs.mkdir(path.join(userData, 'workstation-data'), { recursive: true });
    const settingsPath = path.join(userData, 'workstation-data', 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({
      schemaVersion: 5,
      vaultDir: vault,
      device: 'pc-initial',
      theme: 'system',
      syncEnabled: false
    }));
    await fs.writeFile(path.join(userData, 'workstation-data', 'guide.json'), JSON.stringify({
      version: 2,
      status: 'completed',
      step: 6
    }));

    app = await electron.launch(desktopLaunchOptions(userData, {
      env: { WORKSTATION_TEST_LEAVE_ANSWER: 'leave', WORKSTATION_TEST_FAIL_RUNTIME_DIR: failTarget }
    }));
    const mainPage = await app.firstWindow();
    mainPage.setDefaultTimeout(8000);
    await mainPage.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
    await mainPage.waitForSelector('.workspace-sidebar');
    await waitForApi(mainPage, '/api/index-status', status => status.phase === 'ready');

    let settings = await openSettingsWindow();

    await check('底栏同时提供保存与保存并关闭按钮，与正文右对齐且不换行', async () => {
      const layout = await settings.evaluate(() => {
        const main = document.querySelector('main');
        const mainRect = main.getBoundingClientRect();
        const style = getComputedStyle(main);
        const contentRight = mainRect.right - parseFloat(style.paddingRight);
        const save = document.querySelector('#save');
        const saveAndClose = document.querySelector('#save-and-close');
        const saveRect = save.getBoundingClientRect();
        const closeRect = saveAndClose.getBoundingClientRect();
        const fits = el => {
          const box = el.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(el);
          return [...range.getClientRects()].every(r => r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1);
        };
        return {
          saveText: save.textContent.trim(),
          closeText: saveAndClose.textContent.trim(),
          aligned: Math.abs(closeRect.right - contentRight) <= 1.5,
          sameRow: Math.abs(saveRect.top - closeRect.top) <= 1 && saveRect.right < closeRect.left,
          saveFits: fits(save),
          closeFits: fits(saveAndClose),
          noOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1
        };
      });
      assert.deepEqual(layout, {
        saveText: '保存',
        closeText: '保存并关闭',
        aligned: true,
        sameRow: true,
        saveFits: true,
        closeFits: true,
        noOverflow: true
      });
    });

    await check('外观切换实时预览，放弃更改或未保存关窗均还原为已保存外观', async () => {
      await settings.locator('.theme-switch label').filter({ has: settings.locator('input[value="dark"]') }).click();
      await settings.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches === true);
      await mainPage.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches === true);
      assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'dark');
      assert.equal(await settings.locator('body').getAttribute('data-settings-state'), 'dirty');

      // 预览期间从菜单修改无关设置（如开机启动）不应把当前主题预览打回原主题。
      const toggledExternal = await app.evaluate(({ Menu }) => {
        const item = Menu.getApplicationMenu().getMenuItemById('launch-at-login');
        if (!item) return false;
        item.click();
        return true;
      });
      if (toggledExternal) {
        await settings.waitForSelector('body[data-settings-state="conflict"]');
        assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'dark');
        await settings.locator('#reload-settings').click();
        const reloadDialog = settings.locator('dialog.message-dialog[open]');
        await reloadDialog.waitFor({ state: 'visible' });
        await reloadDialog.getByRole('button', { name: '载入设置' }).click();
        await reloadDialog.waitFor({ state: 'detached' });
        await settings.waitForSelector('body[data-settings-state="clean"]');
        assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'system');
        await settings.locator('.theme-switch label').filter({ has: settings.locator('input[value="dark"]') }).click();
        await settings.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches === true);
      }

      await settings.locator('#discard-changes').click();
      await settings.waitForSelector('body[data-settings-state="clean"]');
      assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'system');

      // 再次切换预览但不保存，直接关闭设置窗口后应自动还原为 system。
      await settings.locator('.theme-switch label').filter({ has: settings.locator('input[value="light"]') }).click();
      await settings.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches === false);
      assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'light');
      const closed = settings.waitForEvent('close');
      await settings.close();
      await closed;
      const deadline = Date.now() + 4000;
      while (await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource) !== 'system' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'system');
    });

    settings = await openSettingsWindow();

    await check('保存保留设置窗口打开，保存并关闭会落盘并关闭设置窗口', async () => {
      await settings.locator('input[name="device"]').fill('pc-stay');
      await settings.locator('#save').click();
      await settings.waitForFunction(() => document.querySelector('#message').textContent === '设置已保存。');
      assert.equal(settings.isClosed(), false);
      assert.equal(JSON.parse(await fs.readFile(settingsPath, 'utf8')).device, 'pc-stay');

      await settings.locator('input[name="device"]').fill('pc-close');
      const closed = settings.waitForEvent('close');
      await settings.locator('#save-and-close').click();
      await closed;
      assert.equal(settings.isClosed(), true);
      assert.equal(JSON.parse(await fs.readFile(settingsPath, 'utf8')).device, 'pc-close');
    });

    settings = await openSettingsWindow();

    await check('Git 同步区展示仓库状态，支持初始化仓库、连接/更新/移除远端且不污染设置脏状态', async () => {
      await settings.locator('#git-init').waitFor({ state: 'visible' });
      assert.match(await settings.locator('#git-repo-title').textContent(), /还不是 Git 仓库/);
      assert.equal(await settings.locator('#git-remote-controls').isVisible(), false);

      await settings.locator('#git-init').click();
      await settings.locator('#git-remote-controls').waitFor({ state: 'visible' });
      assert.match(await settings.locator('#git-repo-title').textContent(), /未配置远端/);
      assert.equal(await settings.locator('body').getAttribute('data-settings-state'), 'clean');

      await settings.locator('#git-remote-url').fill('https://github.com/example/workstation-demo.git');
      assert.equal(await settings.locator('body').getAttribute('data-settings-state'), 'clean');
      await settings.locator('#git-save-remote').click();
      await settings.waitForFunction(() => /远端 origin/.test(document.querySelector('#git-repo-title').textContent));
      assert.equal(await settings.locator('#git-save-remote').textContent(), '更新远端');
      assert.equal(await settings.locator('#git-remove-remote').isVisible(), true);

      // 更新已有远端会先弹出页内确认。
      await settings.locator('#git-remote-url').fill('git@github.com:example/workstation-demo2.git');
      await settings.locator('#git-save-remote').click();
      const updateDialog = settings.locator('dialog.message-dialog[open]');
      await updateDialog.waitFor({ state: 'visible' });
      if (process.platform === 'darwin') {
        const dragRegions = await settings.evaluate(() => ({
          sidebar: getComputedStyle(document.querySelector('.sidebar')).webkitAppRegion,
          titlebar: getComputedStyle(document.body, '::before').webkitAppRegion
        }));
        assert.deepEqual(dragRegions, { sidebar: 'no-drag', titlebar: 'no-drag' },
          'macOS 设置页弹窗打开时，宽窗侧栏和顶部拖拽区应禁用拖拽');
      }
      await updateDialog.getByRole('button', { name: '更新远端' }).click();
      await updateDialog.waitFor({ state: 'detached' });
      await settings.waitForFunction(() => /已更新 Git 远端地址/.test(document.querySelector('#git-remote-feedback').textContent));

      // 移除远端走危险确认并清空远端状态。
      await settings.locator('#git-remove-remote').click();
      const removeDialog = settings.locator('dialog.message-dialog[open]');
      await removeDialog.waitFor({ state: 'visible' });
      await removeDialog.getByRole('button', { name: '确认移除' }).click();
      await removeDialog.waitFor({ state: 'detached' });
      await settings.waitForFunction(() => /未配置远端/.test(document.querySelector('#git-repo-title').textContent));
    });

    await check('复制并切换在复制完成后失败：撤销副本、设置不变、回到原资料库', async () => {
      await app.evaluate(({ dialog }, target) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
      }, failTarget);
      await settings.locator('[data-choose-dir="vaultDir"]').click();
      await settings.waitForFunction(expected => document.querySelector('input[name="vaultDir"]').value === expected, failTarget);
      const restoredMainPromise = app.waitForEvent('window', win => win.url().startsWith('http'));
      await settings.locator('#save').click();
      const copyDialog = settings.locator('dialog.message-dialog[open]');
      await copyDialog.waitFor({ state: 'visible' });
      await copyDialog.getByRole('button', { name: '复制并切换' }).click();
      await copyDialog.waitFor({ state: 'detached' });

      await settings.waitForFunction(() => /已撤销这次复制/.test(document.querySelector('#message').textContent), null, { timeout: 30000 });
      assert.match(await settings.locator('#message').textContent(), /测试注入/);
      // 新目录恢复为复制前（空），设置仍指向原资料库，这次迁移的记录已清掉。
      assert.deepEqual(await fs.readdir(failTarget), []);
      assert.equal(JSON.parse(await fs.readFile(settingsPath, 'utf8')).vaultDir, vault);
      await assert.rejects(() => fs.stat(path.join(userData, 'workstation-data', 'vault-migration.json')), { code: 'ENOENT' });
      // 原资料库的运行时和主窗口重新起来。
      const restoredMain = await restoredMainPromise;
      await restoredMain.waitForSelector('.workspace-sidebar');
      await waitForApi(restoredMain, '/api/index-status', status => status.phase === 'ready');
    });

    await check('更换为空目录时提供复制并切换，非空目录提示仅切换', async () => {
      // 非空目录只提供仅切换。
      await app.evaluate(({ dialog }, target) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
      }, existingTarget);
      await settings.locator('[data-choose-dir="vaultDir"]').click();
      await settings.waitForFunction(expected => document.querySelector('input[name="vaultDir"]').value === expected, existingTarget);
      await settings.locator('#save').click();
      const switchOnlyDialog = settings.locator('dialog.message-dialog[open]');
      await switchOnlyDialog.waitFor({ state: 'visible' });
      assert.match(await switchOnlyDialog.textContent(), /目标目录已有内容/);
      await switchOnlyDialog.getByRole('button', { name: '取消' }).click();
      await switchOnlyDialog.waitFor({ state: 'detached' });

      // 空目录提供「取消 / 仅切换 / 复制并切换」。
      await app.evaluate(({ dialog }, target) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
      }, emptyTarget);
      await settings.locator('[data-choose-dir="vaultDir"]').click();
      await settings.waitForFunction(expected => document.querySelector('input[name="vaultDir"]').value === expected, emptyTarget);

      const nextMainPromise = app.waitForEvent('window', win => win.url().startsWith('http'));
      await settings.locator('#save').click();
      const migrateDialog = settings.locator('dialog.message-dialog[open]');
      await migrateDialog.waitFor({ state: 'visible' });
      assert.equal(await migrateDialog.getByRole('button', { name: '仅切换' }).isVisible(), true);
      assert.equal(await migrateDialog.getByRole('button', { name: '复制并切换' }).isVisible(), true);
      await migrateDialog.getByRole('button', { name: '复制并切换' }).click();
      await migrateDialog.waitFor({ state: 'detached' });

      await settings.waitForFunction(() => document.querySelector('#message').textContent === '已复制资料库并保存设置。');
      const reloadedMain = await nextMainPromise;
      await reloadedMain.waitForSelector('.workspace-sidebar');
      await waitForApi(reloadedMain, '/api/index-status', status => status.phase === 'ready');

      // 新目录收到完整副本且不含旧派生索引，原目录保留不动。
      assert.equal(await fs.readFile(path.join(emptyTarget, 'notes', 'hello.md'), 'utf8'), '# 原始笔记\n\n迁移前的内容。\n');
      assert.equal(await fs.readFile(path.join(emptyTarget, 'cards', 'deck.md'), 'utf8'), '---\ndeck: 默认\n---\n\n## 问题\n\n答案\n');
      assert.equal(await fs.readFile(path.join(emptyTarget, 'attachments', 'sample.txt'), 'utf8'), 'attachment-body');
      assert.equal((await fs.stat(path.join(emptyTarget, '.git'))).isDirectory(), true);
      await assert.rejects(() => fs.stat(path.join(emptyTarget, 'workstation.db')), { code: 'ENOENT' });
      assert.equal(await fs.readFile(path.join(vault, 'notes', 'hello.md'), 'utf8'), '# 原始笔记\n\n迁移前的内容。\n');
      assert.equal(JSON.parse(await fs.readFile(settingsPath, 'utf8')).vaultDir, emptyTarget);
      // 切换完成后迁移日志已清掉，新目录里也没有残留的暂存目录。
      await assert.rejects(() => fs.stat(path.join(userData, 'workstation-data', 'vault-migration.json')), { code: 'ENOENT' });
      assert.equal((await fs.readdir(emptyTarget)).some(name => name.startsWith('.workstation-migrate-')), false);
      // 迁移后 Git 仓库状态刷新为新目录的仓库。
      await settings.waitForFunction(() => /Git 仓库/.test(document.querySelector('#git-repo-title').textContent));
    });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (failed) console.error('[desktop-settings] artifacts preserved at ' + root);
    if (app) {
      await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
      await app.close().catch(() => {});
    }
    if (!failed) await fs.rm(root, { recursive: true, force: true });
  }
});
