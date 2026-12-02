const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');

const PLAIN_FIELDS = [
  'vaultDir', 'device', 'readOnly', 'syncEnabled', 'syncIntervalMinutes', 'launchAtLogin', 'theme'
];

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeData(overrides = {}) {
  const settings = {
    vaultDir: 'C:/vault',
    device: 'laptop',
    readOnly: false,
    syncEnabled: true,
    syncIntervalMinutes: 15,
    launchAtLogin: false,
    theme: 'system',
    ...overrides
  };
  return {
    revision: Number(overrides.revision || 0),
    settings,
    runtimeRunning: true,
    syncStatus: settings.syncEnabled
      ? { phase: 'idle', operation: '', recovery: null, lastResult: null }
      : { phase: 'disabled', operation: '', recovery: null, lastResult: null },
    capabilities: { launchAtLogin: true }
  };
}

function fakeClassList() {
  const values = new Set();
  return {
    toggle(name, force) {
      if (force) values.add(name);
      else values.delete(name);
    },
    contains(name) { return values.has(name); }
  };
}

function createElement({ id = '', name = '', type = 'button', value = '', checked = false } = {}) {
  const listeners = new Map();
  return {
    id,
    name,
    type,
    value,
    checked,
    disabled: false,
    hidden: false,
    textContent: '',
    dataset: {},
    attributes: {},
    children: [],
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    classList: fakeClassList(),
    addEventListener(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
    },
    async dispatch(event, detail = {}) {
      const payload = { preventDefault() {}, ...detail };
      await Promise.all((listeners.get(event) || []).map(handler => handler(payload)));
      return payload;
    },
    setAttribute(attribute, attributeValue) { this.attributes[attribute] = attributeValue; },
    removeAttribute(attribute) { delete this.attributes[attribute]; }
  };
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
}

async function loadSettings(initial = makeData(), apiOverrides = {}) {
  const fields = new Map();
  for (const name of PLAIN_FIELDS) {
    const checkbox = ['readOnly', 'syncEnabled', 'launchAtLogin'].includes(name);
    const number = name === 'syncIntervalMinutes';
    fields.set(name, createElement({ name, type: checkbox ? 'checkbox' : number ? 'number' : 'text' }));
  }

  const form = createElement({ id: 'settings-form' });
  form.elements = { namedItem: name => fields.get(name) || null };
  const message = createElement({ id: 'message' });
  const save = createElement({ id: 'save' });
  save.disabled = true;
  const reload = createElement({ id: 'reload-settings' });
  reload.hidden = true;
  const runtime = createElement({ id: 'runtime-status' });
  const sync = createElement({ id: 'sync-now' });
  const syncIntervalField = createElement({ id: 'sync-interval-field' });
  const syncStatus = createElement({ id: 'sync-status' });
  const syncStatusTitle = createElement({ id: 'sync-status-title' });
  const syncStatusDetail = createElement({ id: 'sync-status-detail' });
  const abortGit = createElement({ id: 'abort-git-operation' });
  abortGit.hidden = true;
  const conflictPanel = createElement({ id: 'conflict-panel' });
  const conflictList = createElement({ id: 'conflict-list' });
  const conflictProgress = createElement({ id: 'conflict-progress' });
  const resolve = createElement({ id: 'resolve-conflicts' });
  const openVault = createElement({ id: 'open-vault' });
  const openConfig = createElement({ id: 'open-config' });
  const openRecovery = createElement({ id: 'open-recovery' });
  const launchCapability = createElement();
  launchCapability.dataset.capability = 'launchAtLogin';
  launchCapability.querySelectorAll = () => [fields.get('launchAtLogin')];
  const capabilityElements = [launchCapability];
  const controls = [...fields.values(), save, reload, sync, abortGit, resolve, openVault, openConfig, openRecovery];
  form.querySelectorAll = selector => selector === 'input, button' ? controls : [];

  const byId = new Map([
    ['settings-form', form], ['message', message], ['save', save],
    ['reload-settings', reload], ['runtime-status', runtime],
    ['sync-now', sync], ['sync-status', syncStatus], ['sync-status-title', syncStatusTitle],
    ['sync-status-detail', syncStatusDetail], ['abort-git-operation', abortGit],
    ['sync-interval-field', syncIntervalField], ['conflict-panel', conflictPanel], ['conflict-list', conflictList],
    ['conflict-progress', conflictProgress], ['resolve-conflicts', resolve],
    ['open-vault', openVault], ['open-config', openConfig],
    ['open-recovery', openRecovery]
  ]);
  const body = { dataset: {} };
  const document = {
    body,
    createElement: () => createElement(),
    getElementById(id) { return byId.get(id) || null; },
    querySelectorAll(selector) { return selector === '[data-capability]' ? capabilityElements : []; },
    querySelector() { return null; }
  };

  let current = clone(initial);
  let changed;
  let syncStatusChanged;
  let saveImpl = async update => {
    current = makeData(update.settings);
    return clone(current);
  };
  let getCalls = 0;
  const savedUpdates = [];
  const recoveryModes = [];
  const api = {
    async get() { getCalls += 1; return clone(current); },
    async save(update) {
      savedUpdates.push(clone(update));
      const result = await saveImpl(update);
      current = clone(result);
      return result;
    },
    async chooseDirectory() { return ''; },
    async syncNow() { return { ok: true }; },
    async abortGitOperation() { return { ok: true, aborted: 'rebase' }; },
    async openVault() {},
    async openConfigDirectory() {},
    async openRecovery(mode) { recoveryModes.push(mode); },
    onChanged(callback) { changed = callback; return () => {}; },
    onSyncStatusChanged(callback) { syncStatusChanged = callback; return () => {}; },
    ...apiOverrides
  };

  const windowListeners = new Map();
  const window = {
    workstationSettings: api,
    location: { hash: '' },
    workstationDialog: { confirm: async () => true, mayLeave: () => false },
    addEventListener(event, handler) {
      if (!windowListeners.has(event)) windowListeners.set(event, []);
      windowListeners.get(event).push(handler);
    }
  };

  const script = await fs.readFile(path.join(__dirname, '..', 'electron', 'settings', 'settings.js'), 'utf8');
  vm.runInNewContext(script, {
    window, document, JSON, Number, String, Boolean, Object, Map,
    setTimeout, clearTimeout
  });
  await flush();
  await flush();

  return {
    fields, form, message, save, reload, runtime, sync, syncStatus,
    syncIntervalField, conflictPanel, conflictList, conflictProgress, resolve,
    syncStatusTitle, syncStatusDetail, abortGit, openVault, openConfig, openRecovery,
    launchCapability, body, savedUpdates, recoveryModes,
    setSave(implementation) { saveImpl = implementation; },
    setCurrent(data) { current = clone(data); },
    async change() { await changed(); await flush(); },
    async changeSyncStatus(status) { syncStatusChanged(status); await flush(); },
    getCalls: () => getCalls,
    beforeUnload() {
      const event = { prevented: false, returnValue: undefined, preventDefault() { this.prevented = true; } };
      for (const handler of windowListeners.get('beforeunload') || []) handler(event);
      return event;
    }
  };
}

test('macOS capabilities 隐藏不支持项并保留对应设置原值', async () => {
  const initial = makeData({ launchAtLogin: true });
  initial.capabilities = { launchAtLogin: false };
  const ui = await loadSettings(initial);

  assert.equal(ui.launchCapability.hidden, true);
  assert.equal(ui.launchCapability.attributes['aria-hidden'], 'true');
  assert.equal(ui.fields.get('launchAtLogin').disabled, true);

  ui.fields.get('device').value = 'mac';
  await ui.form.dispatch('input');
  ui.setSave(async update => {
    assert.equal(update.settings.launchAtLogin, true);
    const result = makeData(update.settings);
    result.capabilities = initial.capabilities;
    return result;
  });
  await ui.form.dispatch('submit');

  assert.equal(ui.savedUpdates[0].settings.launchAtLogin, true);
  assert.equal(ui.launchCapability.hidden, true);
});

test('设置测试控件与实际页面保持一致', async () => {
  const html = await fs.readFile(path.join(__dirname, '..', 'electron', 'settings', 'index.html'), 'utf8');
  const names = [...new Set([...html.matchAll(/<input\b[^>]*\bname="([^"]+)"/g)].map(match => match[1]))];
  const ui = await loadSettings();
  assert.deepEqual([...ui.fields.keys()].sort(), names.sort());
  assert.match(html, /资料库必须是 Git 工作树的根目录/);
  assert.match(html, /发生 Git 冲突时会停止同步，保留冲突现场/);
  assert.doesNotMatch(html, /冲突副本|不会把冲突标记写进正文/);
});

test('同步状态实时更新，不改变未保存设置', async () => {
  const ui = await loadSettings();
  ui.fields.get('device').value = 'local-draft';
  await ui.form.dispatch('input');
  await ui.changeSyncStatus({ phase: 'running', operation: 'sync' });
  assert.equal(ui.syncStatus.dataset.phase, 'running');
  assert.equal(ui.sync.disabled, true);
  assert.match(ui.syncStatusTitle.textContent, /正在进行/);

  await ui.changeSyncStatus({ phase: 'error', lastResult: { error: '本地测试同步失败' } });
  assert.equal(ui.syncStatus.dataset.phase, 'error');
  assert.equal(ui.sync.disabled, false);
  assert.equal(ui.syncStatusDetail.textContent, '本地测试同步失败');
  assert.equal(ui.body.dataset.settingsState, 'dirty');
  assert.equal(ui.fields.get('device').value, 'local-draft');
});

test('同步卡片和操作提示分别说明仅本地提交、整轮跳过和推送成功', async () => {
  const reason = '没有配置远端';
  let result;
  const ui = await loadSettings(makeData(), { syncNow: async () => result });
  for (const [outcome, title, detail, footer] of [
    [{ committed: true, pushSkipped: reason }, '已保存本地提交', '未推送远端（没有配置远端）。', '已保存本地提交；未推送远端（没有配置远端）。'],
    [{ pushed: { committed: true, pushed: false }, skipped: reason }, '已保存本地提交', '未推送远端（没有配置远端）。', '已保存本地提交；未推送远端（没有配置远端）。'],
    [{ committed: false, skipped: reason }, '上次同步已跳过', reason, '同步跳过：没有配置远端'],
    [{ pushed: { committed: true, pushed: true } }, 'Git 同步就绪', '同步完成。', '同步完成。']
  ]) {
    result = { ok: true, ...outcome };
    await ui.sync.dispatch('click');
    await ui.changeSyncStatus({ phase: 'idle', lastResult: result });
    assert.equal(ui.syncStatusTitle.textContent, title);
    assert.equal(ui.syncStatusDetail.textContent, detail);
    assert.equal(ui.message.textContent, footer);
  }
});

test('只读时仅同步复习日志，手动全库同步和周期间隔不可用', async () => {
  const initial = makeData({ readOnly: true });
  const ui = await loadSettings(initial);
  assert.equal(ui.syncStatusTitle.textContent, '只读模式：仅同步复习记录');
  assert.equal(ui.syncStatusDetail.textContent, '只读模式不会自动提交或同步笔记修改，仅在复习后同步本设备的复习日志。');
  assert.equal(ui.sync.hidden, true);
  assert.equal(ui.sync.disabled, true);
  assert.equal(ui.syncIntervalField.hidden, true);
  assert.equal(ui.fields.get('syncIntervalMinutes').disabled, true);

  // 编辑只读开关可以预设保存后的间隔，手动命令仍取决于正在运行的模式。
  ui.fields.get('readOnly').checked = false;
  await ui.form.dispatch('change');
  assert.equal(ui.syncIntervalField.hidden, false);
  assert.equal(ui.sync.hidden, true);
  ui.fields.get('syncEnabled').checked = false;
  await ui.form.dispatch('change');
  assert.equal(ui.syncStatusTitle.textContent, '自动同步将在保存后关闭');
});

test('设置页按运行时能力切换复习同步状态，并优先展示运行或错误', async () => {
  const ui = await loadSettings();
  const mode = { fullSyncEnabled: false, reviewSyncEnabled: true };
  await ui.changeSyncStatus({ ...mode, phase: 'idle', lastResult: { ok: true } });
  assert.equal(ui.syncStatusTitle.textContent, '只读模式：仅同步复习记录');
  assert.equal(ui.sync.hidden, true);
  assert.equal(ui.sync.disabled, true);
  assert.equal(ui.syncIntervalField.hidden, true);
  assert.equal(ui.fields.get('syncIntervalMinutes').disabled, true);
  await ui.changeSyncStatus({ ...mode, phase: 'running' });
  assert.equal(ui.syncStatusTitle.textContent, 'Git 同步正在进行');
  await ui.changeSyncStatus({ ...mode, phase: 'error', lastResult: { error: '复习同步失败' } });
  assert.equal(ui.syncStatusDetail.textContent, '复习同步失败');
  await ui.changeSyncStatus({ phase: 'idle', fullSyncEnabled: true, reviewSyncEnabled: true });
  assert.equal(ui.sync.hidden, false);
  assert.equal(ui.sync.disabled, false);
  assert.equal(ui.syncIntervalField.hidden, false);
});

function temperatureConflict(local, fingerprint) {
  return {
    path: 'notes/温度.md', remote: true, local: true, current: false, markerLine: 1, fingerprint,
    diff: { added: 1, removed: 1, hunks: [{ type: 'lines', rows: [
      { type: 'del', text: '22℃' }, { type: 'add', text: local }
    ] }] }
  };
}

function descendants(node) {
  return node.children.flatMap(child => [child, ...descendants(child)]);
}

const rebaseStatus = { phase: 'recovery-required', recovery: { kind: 'rebase', abortable: true, unmergedCount: 1 } };

for (const withFingerprint of [true, false]) {
  test(`同一文件再次冲突时重画差异并清除上轮选择（${withFingerprint ? '有' : '无'}指纹）`, async () => {
    let file = temperatureConflict('18℃', withFingerprint ? 'first' : undefined);
    const ui = await loadSettings(makeData(), {
      listGitConflicts: async () => ({ resolvable: true, files: [file] })
    });
    const rows = () => descendants(ui.conflictList).filter(node => node.className === 'diff-text').map(node => node.textContent);
    const radios = () => descendants(ui.conflictList).filter(node => node.type === 'radio');
    await ui.changeSyncStatus(rebaseStatus);
    assert.deepEqual(rows(), ['22℃', '18℃']);
    const remote = radios().find(node => node.value === 'remote');
    remote.checked = true;
    await remote.dispatch('change');
    await ui.changeSyncStatus(rebaseStatus);
    assert.equal(ui.resolve.disabled, false);
    assert.equal(radios().find(node => node.value === 'remote'), remote);

    file = temperatureConflict('23℃', withFingerprint ? 'second' : undefined);
    await ui.changeSyncStatus(rebaseStatus);
    assert.deepEqual(rows(), ['22℃', '23℃']);
    assert.equal(radios().some(node => node.checked), false);
    assert.equal(ui.resolve.disabled, true);
    assert.equal(ui.conflictProgress.textContent, '还有 1 个文件没选');
    const local = radios().find(node => node.value === 'local');
    local.checked = true;
    await local.dispatch('change');
    assert.equal(ui.resolve.disabled, false);
  });
}

test('可见差异未变但指纹改变时，仅清除对应文件的选择', async () => {
  const edited = temperatureConflict('18℃', 'first');
  const other = { ...edited, path: 'notes/另一篇.md' };
  const status = { ...rebaseStatus, recovery: { ...rebaseStatus.recovery, unmergedCount: 2 } };
  const ui = await loadSettings(makeData(), {
    listGitConflicts: async () => ({ resolvable: true, files: [edited, other] })
  });
  const remoteChoices = () => descendants(ui.conflictList).filter(node => node.value === 'remote');
  await ui.changeSyncStatus(status);
  for (const radio of remoteChoices()) {
    radio.checked = true;
    await radio.dispatch('change');
  }
  assert.equal(ui.resolve.disabled, false);
  edited.fingerprint = 'updated-worktree';
  await ui.changeSyncStatus(status);
  assert.deepEqual(remoteChoices().map(radio => radio.checked), [false, true]);
  assert.equal(ui.resolve.disabled, true);
});

test('继续变基遇到更多冲突时，即使内容相同也要重新选边', async () => {
  const file = temperatureConflict('18℃', 'same');
  let listing = { resolvable: true, files: [file] };
  const choices = [];
  const ui = await loadSettings(makeData(), {
    listGitConflicts: async () => listing,
    resolveGitConflicts: async selection => { choices.push(clone(selection)); return { ok: true, more: true }; }
  });
  await ui.changeSyncStatus(rebaseStatus);
  const remote = descendants(ui.conflictList).find(node => node.value === 'remote');
  remote.checked = true;
  await remote.dispatch('change');
  const next = Promise.withResolvers();
  listing = next.promise;
  await ui.resolve.dispatch('click');
  assert.deepEqual(choices, [{ [file.path]: 'remote' }]);
  assert.equal(ui.conflictPanel.hidden, true);
  assert.equal(ui.resolve.disabled, true);
  next.resolve({ resolvable: true, files: [file] });
  await flush();
  assert.equal(ui.conflictPanel.hidden, false);
  assert.equal(descendants(ui.conflictList).some(node => node.checked), false);
  assert.equal(ui.resolve.disabled, true);
});

test('设置表单不依赖已移除的检查器控件，保存时只提交当前字段', async () => {
  const ui = await loadSettings();
  assert.equal(ui.body.dataset.settingsState, 'clean');
  ui.fields.get('device').value = 'desktop';
  await ui.form.dispatch('input');
  await ui.form.dispatch('submit');
  assert.equal(ui.body.dataset.settingsState, 'clean');
  assert.deepEqual(Object.keys(ui.savedUpdates[0].settings).sort(), [
    'device', 'launchAtLogin', 'readOnly', 'syncEnabled', 'syncIntervalMinutes', 'theme', 'vaultDir'
  ]);
});

test('同步恢复状态独立展示，并阻止手工同步', async () => {
  const ui = await loadSettings();
  await ui.changeSyncStatus({
    phase: 'recovery-required',
    operation: '',
    recovery: { kind: 'rebase', abortable: true, unmergedCount: 2 },
    lastResult: null
  });

  assert.equal(ui.syncStatus.dataset.phase, 'recovery-required');
  assert.match(ui.syncStatusTitle.textContent, /rebase/);
  assert.match(ui.syncStatusDetail.textContent, /2 个文件两边都改过/);
  assert.equal(ui.abortGit.hidden, false);
  assert.equal(ui.sync.disabled, true);
  assert.equal(ui.body.dataset.settingsState, 'clean');
});

test('Git 中止入口按照已应用的只读设置禁用', async () => {
  const initial = makeData({ readOnly: true });
  initial.syncStatus = { phase: 'recovery-required', recovery: { kind: 'rebase', abortable: true, unmergedCount: 1 } };
  const ui = await loadSettings(initial);
  assert.equal(ui.abortGit.hidden, false);
  assert.equal(ui.abortGit.disabled, true);
  ui.fields.get('readOnly').checked = false;
  await ui.form.dispatch('input');
  assert.equal(ui.abortGit.disabled, true);
});

test('取消启用同步后保留 dirty 表单，不伪装成已保存', async () => {
  const ui = await loadSettings(makeData({ syncEnabled: false }));
  ui.fields.get('syncEnabled').checked = true;
  await ui.form.dispatch('change');
  ui.setSave(async () => ({ cancelled: true }));

  await ui.form.dispatch('submit');

  assert.equal(ui.body.dataset.settingsState, 'dirty');
  assert.equal(ui.fields.get('syncEnabled').checked, true);
  assert.match(ui.message.textContent, /尚未保存/);
  assert.equal(ui.save.disabled, false);
});

test('恢复入口只打开独立窗口，不改变未保存设置状态', async () => {
  const ui = await loadSettings();
  ui.fields.get('device').value = 'local-draft';
  await ui.form.dispatch('input');

  await ui.openRecovery.dispatch('click');

  assert.deepEqual(ui.recoveryModes, ['restore']);
  assert.equal(ui.body.dataset.settingsState, 'dirty');
  assert.equal(ui.fields.get('device').value, 'local-draft');
});

test('设置页从 clean 进入 dirty，保存失败保留普通字段', async () => {
  const ui = await loadSettings();
  assert.equal(ui.body.dataset.settingsState, 'clean');
  // 工作台正常运行时不挂状态；编辑状态只写在底部的提示里。
  assert.equal(ui.runtime.textContent, '工作台运行中');
  assert.equal(ui.runtime.hidden, true);
  assert.equal(ui.save.disabled, true);

  ui.fields.get('device').value = 'desk';
  await ui.form.dispatch('input');

  assert.equal(ui.body.dataset.settingsState, 'dirty');
  assert.equal(ui.save.disabled, false);
  assert.equal(ui.beforeUnload().prevented, true);

  ui.setSave(async () => { throw new Error('无法写入设置'); });
  await ui.form.dispatch('submit');

  assert.equal(ui.body.dataset.settingsState, 'error');
  assert.equal(ui.message.textContent, '无法写入设置');
  assert.equal(ui.message.classList.contains('is-error'), true);
  assert.equal(ui.fields.get('device').value, 'desk');
  assert.equal(ui.save.disabled, false);
  assert.deepEqual(Object.keys(ui.savedUpdates[0]).sort(), ['expectedRevision', 'settings']);
});

test('保存期间锁定竞争操作并吸收自身变更通知', async () => {
  const ui = await loadSettings();
  let resolveSave;
  ui.setSave(update => new Promise(resolve => {
    resolveSave = () => resolve(makeData(update.settings));
  }));

  ui.fields.get('device').value = 'desktop';
  await ui.form.dispatch('input');
  const saving = ui.form.dispatch('submit');
  await flush();

  assert.equal(ui.body.dataset.settingsState, 'busy');
  assert.equal(ui.message.textContent, '正在保存设置…');
  assert.equal(ui.fields.get('device').disabled, true);
  assert.equal(ui.sync.disabled, true);
  assert.equal(ui.beforeUnload().prevented, true);

  const notification = ui.change();
  resolveSave();
  await saving;
  await notification;
  await flush();

  assert.equal(ui.body.dataset.settingsState, 'clean');
  assert.equal(ui.message.textContent, '设置已保存。');
  assert.equal(ui.fields.get('device').value, 'desktop');
  assert.equal(ui.fields.get('device').disabled, false);
  assert.equal(ui.save.disabled, true);
  assert.ok(ui.getCalls() >= 2);
});

test('外部变化在 clean 时自动刷新，在 dirty 时保留本地值并合并未编辑字段', async () => {
  const ui = await loadSettings(makeData({ revision: 3 }));

  ui.setCurrent(makeData({ revision: 4, device: 'external-clean', syncIntervalMinutes: 30 }));
  await ui.change();
  assert.equal(ui.fields.get('device').value, 'external-clean');
  assert.equal(ui.fields.get('syncIntervalMinutes').value, 30);
  assert.equal(ui.body.dataset.settingsState, 'clean');

  ui.fields.get('device').value = 'local-draft';
  await ui.form.dispatch('input');
  ui.setCurrent(makeData({ revision: 5, device: 'external-two', syncIntervalMinutes: 60 }));
  await ui.change();

  assert.equal(ui.body.dataset.settingsState, 'conflict');
  assert.equal(ui.fields.get('device').value, 'local-draft');
  assert.equal(ui.fields.get('syncIntervalMinutes').value, 30);
  assert.equal(ui.reload.hidden, false);
  assert.match(ui.message.textContent, /没有被覆盖/);

  ui.setSave(async update => makeData({
    revision: 6,
    ...update.settings
  }));
  await ui.form.dispatch('submit');

  assert.equal(ui.savedUpdates.at(-1).expectedRevision, 5);
  assert.equal(ui.savedUpdates.at(-1).settings.device, 'local-draft');
  assert.equal(ui.savedUpdates.at(-1).settings.syncIntervalMinutes, 60);
  assert.equal(ui.body.dataset.settingsState, 'clean');
});

test('revision 冲突保留本地输入并等待显式合并', async () => {
  const ui = await loadSettings(makeData({ revision: 7 }));
  ui.fields.get('device').value = 'local-draft';
  await ui.form.dispatch('input');
  ui.setSave(async update => {
    assert.equal(update.expectedRevision, 7);
    return { conflict: true, latest: makeData({ revision: 8, device: 'external' }) };
  });

  await ui.form.dispatch('submit');

  assert.equal(ui.body.dataset.settingsState, 'conflict');
  assert.equal(ui.fields.get('device').value, 'local-draft');
  assert.match(ui.message.textContent, /没有被覆盖/);
  assert.equal(ui.save.disabled, false);
});
