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
  const saveAndClose = createElement({ id: 'save-and-close' });
  saveAndClose.disabled = true;
  const discard = createElement({ id: 'discard-changes' });
  discard.hidden = true;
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
  const gitRepoTitle = createElement({ id: 'git-repo-title' });
  const gitRepoDetail = createElement({ id: 'git-repo-detail' });
  const gitInit = createElement({ id: 'git-init' });
  gitInit.hidden = true;
  const gitRemoteControls = createElement({ id: 'git-remote-controls' });
  gitRemoteControls.hidden = true;
  const gitRemoteLabel = createElement({ id: 'git-remote-label' });
  const gitRemoteUrl = createElement({ id: 'git-remote-url', type: 'text' });
  const gitTestRemote = createElement({ id: 'git-test-remote' });
  const gitSaveRemote = createElement({ id: 'git-save-remote' });
  const gitRemoveRemote = createElement({ id: 'git-remove-remote' });
  gitRemoveRemote.hidden = true;
  const gitRemoteFeedback = createElement({ id: 'git-remote-feedback' });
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
  const controls = [...fields.values(), save, saveAndClose, discard, reload, sync, abortGit, gitInit, gitRemoteUrl, gitTestRemote, gitSaveRemote, gitRemoveRemote, resolve, openVault, openConfig, openRecovery];
  form.querySelectorAll = selector => selector === 'input, button' ? controls : [];

  const byId = new Map([
    ['settings-form', form], ['message', message], ['save', save], ['save-and-close', saveAndClose],
    ['discard-changes', discard], ['reload-settings', reload], ['runtime-status', runtime],
    ['sync-now', sync], ['sync-status', syncStatus], ['sync-status-title', syncStatusTitle],
    ['sync-status-detail', syncStatusDetail], ['abort-git-operation', abortGit],
    ['git-repo-title', gitRepoTitle], ['git-repo-detail', gitRepoDetail], ['git-init', gitInit],
    ['git-remote-controls', gitRemoteControls], ['git-remote-label', gitRemoteLabel],
    ['git-remote-url', gitRemoteUrl], ['git-test-remote', gitTestRemote],
    ['git-save-remote', gitSaveRemote], ['git-remove-remote', gitRemoveRemote],
    ['git-remote-feedback', gitRemoteFeedback],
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
  const previewedThemes = [];
  const api = {
    async get() { getCalls += 1; return clone(current); },
    async save(update) {
      savedUpdates.push(clone(update));
      const result = await saveImpl(update);
      current = clone(result);
      return result;
    },
    async previewTheme(theme) { previewedThemes.push(theme); return { ok: true, theme }; },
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

  let confirmImpl = async () => true;
  let askImpl = async () => 0;
  let closeCalls = 0;
  const confirmCalls = [];
  const askCalls = [];
  const windowListeners = new Map();
  const window = {
    workstationSettings: api,
    location: { hash: '' },
    close() { closeCalls += 1; },
    workstationDialog: {
      async confirm(...args) { confirmCalls.push(clone(args)); return confirmImpl(...args); },
      async ask(...args) { askCalls.push(clone(args)); return askImpl(...args); },
      mayLeave: () => false
    },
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
    fields, form, message, save, saveAndClose, discard, reload, runtime, sync, syncStatus,
    syncIntervalField, conflictPanel, conflictList, conflictProgress, resolve,
    syncStatusTitle, syncStatusDetail, abortGit, openVault, openConfig, openRecovery,
    gitRepoTitle, gitRepoDetail, gitInit, gitRemoteControls, gitRemoteLabel, gitRemoteUrl,
    gitTestRemote, gitSaveRemote, gitRemoveRemote, gitRemoteFeedback,
    launchCapability, body, savedUpdates, recoveryModes, confirmCalls, askCalls, previewedThemes,
    getCloseCalls: () => closeCalls,
    setSave(implementation) { saveImpl = implementation; },
    setConfirm(implementation) { confirmImpl = implementation; },
    setAsk(implementation) { askImpl = implementation; },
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
  ui.setConfirm(async () => false);

  await ui.form.dispatch('submit');

  assert.equal(ui.confirmCalls.length, 1);
  assert.match(ui.confirmCalls[0][0], /修改并同步整个资料库/);
  assert.equal(ui.savedUpdates.length, 0);
  assert.equal(ui.body.dataset.settingsState, 'dirty');
  assert.equal(ui.fields.get('syncEnabled').checked, true);
  assert.match(ui.message.textContent, /尚未保存/);
  assert.equal(ui.save.disabled, false);

  ui.setConfirm(async () => true);
  ui.setSave(async () => ({ cancelled: true }));
  await ui.form.dispatch('submit');

  assert.equal(ui.savedUpdates.length, 1);
  assert.equal(ui.savedUpdates[0].syncEnableConfirmed, true);
  assert.equal(ui.body.dataset.settingsState, 'dirty');
  assert.match(ui.message.textContent, /尚未保存/);
});

test('中止当前 Git 操作使用页内确认框，取消时不调用接口', async () => {
  const calls = [];
  const ui = await loadSettings(makeData(), {
    abortGitOperation: async options => { calls.push(clone(options)); return { ok: true, aborted: 'rebase' }; }
  });
  await ui.changeSyncStatus(rebaseStatus);
  ui.setConfirm(async () => false);

  await ui.abortGit.dispatch('click');
  assert.equal(ui.confirmCalls.length, 1);
  assert.match(ui.confirmCalls[0][0], /确认中止当前 rebase 操作/);
  assert.deepEqual(ui.confirmCalls[0][3], { danger: true });
  assert.equal(calls.length, 0);
  assert.match(ui.message.textContent, /未中止/);

  ui.setConfirm(async () => true);
  await ui.abortGit.dispatch('click');
  assert.deepEqual(calls, [{
    confirmed: true,
    expectedRevision: 0,
    expectedVaultDir: 'C:/vault',
    expectedRecovery: 'rebase:1'
  }]);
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

test('切换外观立即预览，放弃更改恢复原外观，保存并关闭在成功后关闭窗口', async () => {
  const ui = await loadSettings(makeData({ theme: 'light' }));
  assert.equal(ui.saveAndClose.disabled, true);

  ui.fields.get('theme').value = 'dark';
  await ui.form.dispatch('change', { target: ui.fields.get('theme') });
  assert.equal(ui.previewedThemes.at(-1), 'dark');
  assert.equal(ui.saveAndClose.disabled, false);

  await ui.discard.dispatch('click');
  assert.equal(ui.fields.get('theme').value, 'light');
  assert.equal(ui.previewedThemes.at(-1), null);
  assert.equal(ui.saveAndClose.disabled, true);

  ui.fields.get('theme').value = 'dark';
  await ui.form.dispatch('change', { target: ui.fields.get('theme') });
  ui.setSave(async () => ({ cancelled: true }));
  await ui.saveAndClose.dispatch('click');
  assert.equal(ui.getCloseCalls(), 0, '保存未完成时不能关闭窗口');

  ui.setSave(async update => makeData(update.settings));
  await ui.saveAndClose.dispatch('click');
  assert.equal(ui.getCloseCalls(), 1, '保存并关闭在成功后关闭设置窗口');
});

test('更改资料库为空目录时询问复制迁移或仅切换，并按选择传递模式', async () => {
  const ui = await loadSettings(makeData({ vaultDir: 'C:/old-vault' }), {
    inspectVaultChange: async nextVaultDir => ({
      changed: true,
      previousVaultDir: 'C:/old-vault',
      nextVaultDir,
      sourceExists: true,
      targetEmpty: true,
      overlapping: false,
      isLinkedWorktree: false,
      canMigrate: true
    })
  });

  ui.fields.get('vaultDir').value = 'C:/new-vault';
  await ui.form.dispatch('input');
  ui.setAsk(async () => 0);
  await ui.form.dispatch('submit');
  assert.equal(ui.savedUpdates.length, 0);
  assert.equal(ui.body.dataset.settingsState, 'dirty');

  ui.setAsk(async () => 2);
  await ui.form.dispatch('submit');
  assert.equal(ui.savedUpdates.length, 1);
  assert.equal(ui.savedUpdates[0].vaultChangeMode, 'copy');
  assert.match(ui.message.textContent, /已复制资料库/);
});

test('Git 同步面板显示仓库状态，并支持初始化、测试连接、连接和移除远端', async () => {
  let repo = {
    gitInstalled: true, isRepo: false, hasIdentity: true,
    branch: '', upstream: '', remotes: [], remoteName: '', remoteUrl: '', multipleWithoutOrigin: false
  };
  const ui = await loadSettings(makeData(), {
    getGitInfo: async () => clone(repo),
    initGitRepo: async () => {
      repo = { ...repo, isRepo: true, branch: 'main' };
      return clone(repo);
    },
    testGitRemote: async url => ({ ok: true, empty: true, message: `可连接：${url}` }),
    setGitRemote: async ({ remoteUrl }) => {
      repo = { ...repo, remotes: [{ name: 'origin', url: remoteUrl }], remoteName: 'origin', remoteUrl };
      return clone(repo);
    },
    removeGitRemote: async () => {
      repo = { ...repo, remotes: [], remoteName: '', remoteUrl: '' };
      return clone(repo);
    }
  });

  assert.match(ui.gitRepoTitle.textContent, /还不是 Git 仓库/);
  assert.equal(ui.gitInit.hidden, false);
  assert.equal(ui.gitRemoteControls.hidden, true);

  await ui.gitInit.dispatch('click');
  assert.match(ui.gitRepoTitle.textContent, /分支 main/);
  assert.equal(ui.gitInit.hidden, true);
  assert.equal(ui.gitRemoteControls.hidden, false);

  ui.gitRemoteUrl.value = 'https://github.com/example/vault.git';
  await ui.form.dispatch('input', { target: ui.gitRemoteUrl });
  assert.equal(ui.body.dataset.settingsState, 'clean', '填写远端地址不应把设置表单标成未保存');

  await ui.gitTestRemote.dispatch('click');
  assert.match(ui.gitRemoteFeedback.textContent, /可连接/);

  await ui.gitSaveRemote.dispatch('click');
  assert.match(ui.gitRepoTitle.textContent, /远端 origin/);
  assert.equal(ui.gitSaveRemote.textContent, '更新远端');
  assert.equal(ui.gitRemoveRemote.hidden, false);

  await ui.gitRemoveRemote.dispatch('click');
  assert.match(ui.gitRepoTitle.textContent, /未配置远端/);
  assert.equal(ui.gitRemoveRemote.hidden, true);
});

test('目录预检期间锁定表单防丢输入；资料库未保存改动禁用 Git 写操作', async () => {
  let resolveInspect;
  const ui = await loadSettings(makeData({ vaultDir: 'C:/old-vault', device: 'first' }), {
    getGitInfo: async () => ({
      gitInstalled: true, isRepo: true, repoError: '', hasIdentity: true,
      branch: 'main', detachedHead: false, upstream: '',
      remotes: [{ name: 'origin', url: 'https://github.com/a/b.git', displayUrl: 'https://github.com/a/b.git', pushUrls: ['https://github.com/a/b.git'] }],
      remoteName: 'origin', remoteUrl: 'https://github.com/a/b.git', remoteDisplayUrl: 'https://github.com/a/b.git',
      remoteUrlRedacted: false, fetchRemote: 'origin', fetchUrl: 'https://github.com/a/b.git',
      pushRemote: 'origin', pushUrls: ['https://github.com/a/b.git'], hasCustomPushUrl: false, otherRemotes: []
    }),
    inspectVaultChange: () => new Promise(resolve => {
      resolveInspect = () => resolve({
        changed: true, previousVaultDir: 'C:/old-vault', nextVaultDir: 'C:/new-vault',
        sourceExists: true, targetEmpty: true, overlapping: false, isLinkedWorktree: false, canMigrate: true
      });
    })
  });

  ui.fields.get('vaultDir').value = 'C:/new-vault';
  await ui.form.dispatch('input');
  assert.equal(ui.gitSaveRemote.disabled, true, '资料库路径未保存改动时禁用 Git 写操作');
  assert.equal(ui.gitRemoveRemote.disabled, true);

  ui.setAsk(async () => 0);
  const submitting = ui.form.dispatch('submit');
  await flush();
  assert.equal(ui.fields.get('device').disabled, true, '预检期间必须锁定其他表单项防止静默丢失');
  resolveInspect();
  await submitting;
  assert.equal(ui.fields.get('device').disabled, false);
});

test('移除远端且另有剩余远端并开启同步时提供「移除并关闭自动同步」；只读切可写同样确认全库同步', async () => {
  const removeCalls = [];
  const ui = await loadSettings(makeData({ syncEnabled: true, readOnly: false }), {
    getGitInfo: async () => ({
      gitInstalled: true, isRepo: true, repoError: '', hasIdentity: true,
      branch: 'main', detachedHead: false, upstream: 'origin/main',
      remotes: [
        { name: 'origin', url: 'https://github.com/a/b.git', displayUrl: 'https://github.com/a/b.git', pushUrls: ['https://github.com/a/b.git'] },
        { name: 'team', url: 'https://github.com/a/team.git', displayUrl: 'https://github.com/a/team.git', pushUrls: ['https://github.com/a/team.git'] }
      ],
      remoteName: 'origin', remoteUrl: 'https://github.com/a/b.git', remoteDisplayUrl: 'https://github.com/a/b.git',
      remoteUrlRedacted: false, fetchRemote: 'origin', fetchUrl: 'https://github.com/a/b.git',
      pushRemote: 'origin', pushUrls: ['https://github.com/a/b.git'], hasCustomPushUrl: false, otherRemotes: ['team']
    }),
    removeGitRemote: async opts => {
      removeCalls.push(clone(opts));
      return {
        info: {
          gitInstalled: true, isRepo: true, repoError: '', hasIdentity: true,
          branch: 'main', detachedHead: false, upstream: '',
          remotes: [{ name: 'team', url: 'https://github.com/a/team.git', displayUrl: 'https://github.com/a/team.git', pushUrls: ['https://github.com/a/team.git'] }],
          remoteName: 'team', remoteUrl: 'https://github.com/a/team.git', remoteDisplayUrl: 'https://github.com/a/team.git',
          remoteUrlRedacted: false, fetchRemote: 'team', fetchUrl: 'https://github.com/a/team.git',
          pushRemote: 'team', pushUrls: ['https://github.com/a/team.git'], hasCustomPushUrl: false, otherRemotes: []
        },
        state: makeData({ syncEnabled: false, readOnly: false, revision: 2 })
      };
    }
  });

  ui.setAsk(async opts => {
    assert.deepEqual(clone(opts.buttons), ['取消', '仅移除此远端', '移除并关闭自动同步']);
    return 2;
  });
  await ui.gitRemoveRemote.dispatch('click');
  assert.equal(removeCalls.length, 1);
  assert.equal(removeCalls[0].remoteName, 'origin');
  assert.equal(removeCalls[0].disableSync, true);
  assert.equal(ui.fields.get('syncEnabled').checked, false);

  // 只读模式启用同步 -> 复习同步确认；从已启用同步的只读模式切回可写 -> 全库同步确认。
  const roUi = await loadSettings(makeData({ syncEnabled: false, readOnly: true }));
  roUi.fields.get('syncEnabled').checked = true;
  await roUi.form.dispatch('change');
  roUi.setConfirm(async () => true);
  roUi.setSave(async update => makeData({ ...update.settings, revision: 2 }));
  await roUi.form.dispatch('submit');
  assert.match(roUi.confirmCalls[0][0], /仅同步本设备的复习记录/);

  roUi.fields.get('readOnly').checked = false;
  await roUi.form.dispatch('change');
  await roUi.form.dispatch('submit');
  assert.match(roUi.confirmCalls[1][0], /修改并同步整个资料库/);
  assert.match(roUi.confirmCalls[1][1], /先执行 git add -A/);
});

test('存在独立 pushurl 时原样点更新远端需明确确认；移除并关闭同步取消不报错且成功时保留其他未保存改动', async () => {
  const setCalls = [];
  const ui = await loadSettings(makeData({ syncEnabled: true, readOnly: false, device: 'laptop' }), {
    getGitInfo: async () => ({
      gitInstalled: true, isRepo: true, repoError: '', hasIdentity: true,
      branch: 'main', detachedHead: false, upstream: 'origin/main',
      remotes: [
        { name: 'origin', url: 'https://github.com/a/fetch.git', displayUrl: 'https://github.com/a/fetch.git', pushUrls: ['https://github.com/a/push.git'], hasExplicitPushUrl: true },
        { name: 'team', url: 'https://github.com/a/team.git', displayUrl: 'https://github.com/a/team.git', pushUrls: ['https://github.com/a/team.git'] }
      ],
      remoteName: 'origin', remoteUrl: 'https://github.com/a/fetch.git', remoteDisplayUrl: 'https://github.com/a/fetch.git',
      remoteUrlRedacted: false, fetchRemote: 'origin', fetchUrl: 'https://github.com/a/fetch.git',
      pushRemote: 'origin', pushUrls: ['https://github.com/a/push.git'], hasCustomPushUrl: true, hasMultipleFetchUrls: false, otherRemotes: ['team']
    }),
    setGitRemote: async opts => {
      setCalls.push(clone(opts));
      return {
        gitInstalled: true, isRepo: true, repoError: '', hasIdentity: true,
        branch: 'main', detachedHead: false, upstream: 'origin/main',
        remotes: [
          { name: 'origin', url: opts.remoteUrl, displayUrl: opts.remoteUrl, pushUrls: [opts.remoteUrl] },
          { name: 'team', url: 'https://github.com/a/team.git', displayUrl: 'https://github.com/a/team.git', pushUrls: ['https://github.com/a/team.git'] }
        ],
        remoteName: 'origin', remoteUrl: opts.remoteUrl, remoteDisplayUrl: opts.remoteUrl,
        remoteUrlRedacted: false, fetchRemote: 'origin', fetchUrl: opts.remoteUrl,
        pushRemote: 'origin', pushUrls: [opts.remoteUrl], hasCustomPushUrl: false, hasMultipleFetchUrls: false, otherRemotes: ['team']
      };
    },
    removeGitRemote: async opts => {
      if (ui._cancelRemove) return { cancelled: true, reason: '主窗口有未保存的编辑或附件任务。' };
      return {
        info: {
          gitInstalled: true, isRepo: true, repoError: '', hasIdentity: true,
          branch: 'main', detachedHead: false, upstream: '',
          remotes: [{ name: 'team', url: 'https://github.com/a/team.git', displayUrl: 'https://github.com/a/team.git', pushUrls: ['https://github.com/a/team.git'] }],
          remoteName: 'team', remoteUrl: 'https://github.com/a/team.git', remoteDisplayUrl: 'https://github.com/a/team.git',
          remoteUrlRedacted: false, fetchRemote: 'team', fetchUrl: 'https://github.com/a/team.git',
          pushRemote: 'team', pushUrls: ['https://github.com/a/team.git'], hasCustomPushUrl: false, hasMultipleFetchUrls: false, otherRemotes: []
        },
        state: makeData({ syncEnabled: false, readOnly: false, device: 'laptop', revision: 2 })
      };
    }
  });

  // 1. 保持拉取地址不变直接点「更新远端」时，因存在独立 pushurl 必须先弹窗确认；取消则不提交。
  ui.setConfirm(async () => false);
  await ui.gitSaveRemote.dispatch('click');
  assert.equal(ui.confirmCalls.length, 1);
  assert.match(ui.confirmCalls[0][1], /https:\/\/github\.com\/a\/push\.git/);
  assert.equal(setCalls.length, 0);

  // 2. 确认后统一更新，再次保持不变点击则为无操作，不再调用后端。
  ui.setConfirm(async () => true);
  await ui.gitSaveRemote.dispatch('click');
  assert.equal(setCalls.length, 1);
  await ui.gitSaveRemote.dispatch('click');
  assert.equal(setCalls.length, 1);
  assert.match(ui.gitRemoteFeedback.textContent, /未变化/);

  // 3. 修改其他设置项（device）后执行「移除并关闭自动同步」：取消时优雅提示，不报错也不丢脏状态。
  ui.fields.get('device').value = 'draft-device';
  await ui.form.dispatch('input');
  assert.equal(ui.body.dataset.settingsState, 'dirty');
  ui.setAsk(async () => 2);
  ui._cancelRemove = true;
  await ui.gitRemoveRemote.dispatch('click');
  assert.match(ui.gitRemoteFeedback.textContent, /已取消/);
  assert.equal(ui.fields.get('device').value, 'draft-device');
  assert.equal(ui.fields.get('syncEnabled').checked, true);

  // 4. 成功执行「移除并关闭自动同步」后，合并关闭的 syncEnabled，但保留未保存的 device 改动。
  ui._cancelRemove = false;
  await ui.gitRemoveRemote.dispatch('click');
  assert.equal(ui.fields.get('syncEnabled').checked, false);
  assert.equal(ui.fields.get('device').value, 'draft-device', '不得清空其他未保存字段');
  assert.equal(ui.body.dataset.settingsState, 'dirty');

  // 5. 仅配置了 pushurl（无拉取 url）的已有远端：按钮显示「更新远端」，保存前必须弹窗列出旧推送目标。
  const pushOnlySetCalls = [];
  const pushOnlyUi = await loadSettings(makeData({ syncEnabled: false }), {
    getGitInfo: async () => ({
      gitInstalled: true, isRepo: true, repoError: '', hasIdentity: true,
      branch: 'main', detachedHead: false, upstream: '',
      remotes: [
        { name: 'origin', url: '', displayUrl: '', pushUrls: ['https://github.com/a/push-only.git'], hasExplicitPushUrl: true }
      ],
      remoteName: 'origin', remoteUrl: '', remoteDisplayUrl: '',
      remoteUrlRedacted: false, fetchRemote: 'origin', fetchUrl: '',
      pushRemote: 'origin', pushUrls: ['https://github.com/a/push-only.git'], hasCustomPushUrl: true, hasMultipleFetchUrls: false, otherRemotes: []
    }),
    setGitRemote: async opts => {
      pushOnlySetCalls.push(clone(opts));
      return {};
    }
  });
  assert.equal(pushOnlyUi.gitSaveRemote.textContent, '更新远端');
  pushOnlyUi.gitRemoteUrl.value = 'https://github.com/a/unified.git';
  await pushOnlyUi.form.dispatch('input');
  pushOnlyUi.setConfirm(async () => false);
  await pushOnlyUi.gitSaveRemote.dispatch('click');
  assert.equal(pushOnlyUi.confirmCalls.length, 1);
  assert.match(pushOnlyUi.confirmCalls[0][0], /更新远端 origin/);
  assert.match(pushOnlyUi.confirmCalls[0][1], /未配置拉取地址/);
  assert.match(pushOnlyUi.confirmCalls[0][1], /https:\/\/github\.com\/a\/push-only\.git/);
  assert.equal(pushOnlySetCalls.length, 0);

  // 6. 正在编辑带独立 pushurl 的 origin，而分支推送配置指向另一远端 team：确认框必须同时列出 origin 将被清除的 pushurl 和当前有效推送远端 team。
  const splitPushUi = await loadSettings(makeData({ syncEnabled: false }), {
    getGitInfo: async () => ({
      gitInstalled: true, isRepo: true, repoError: '', hasIdentity: true,
      branch: 'main', detachedHead: false, upstream: 'origin/main',
      remotes: [
        { name: 'origin', url: 'https://github.com/a/origin.git', displayUrl: 'https://github.com/a/origin.git', pushUrls: ['https://github.com/a/origin-push.git'], hasExplicitPushUrl: true, hasMultipleFetchUrls: false },
        { name: 'team', url: 'https://github.com/a/team.git', displayUrl: 'https://github.com/a/team.git', pushUrls: ['https://github.com/a/team.git'], hasExplicitPushUrl: false, hasMultipleFetchUrls: false }
      ],
      remoteName: 'origin', remoteUrl: 'https://github.com/a/origin.git', remoteDisplayUrl: 'https://github.com/a/origin.git',
      remoteUrlRedacted: false, fetchRemote: 'origin', fetchUrl: 'https://github.com/a/origin.git',
      pushRemote: 'team', pushUrls: ['https://github.com/a/team.git'], hasCustomPushUrl: true, hasMultipleFetchUrls: false, otherRemotes: ['team']
    }),
    setGitRemote: async () => ({})
  });
  splitPushUi.setConfirm(async () => false);
  await splitPushUi.gitSaveRemote.dispatch('click');
  assert.equal(splitPushUi.confirmCalls.length, 1);
  assert.match(splitPushUi.confirmCalls[0][1], /https:\/\/github\.com\/a\/origin-push\.git/);
  assert.match(splitPushUi.confirmCalls[0][1], /远端 team（https:\/\/github\.com\/a\/team\.git）/);
});

test('设置窗口远端地址输入法确认选词时不触发保存', async () => {
  const ui = await loadSettings(makeData());
  let clicks = 0;
  ui.gitSaveRemote.disabled = false;
  ui.gitSaveRemote.click = () => clicks++;
  await ui.gitRemoteUrl.dispatch('keydown', { key: 'Enter', isComposing: true });
  await ui.gitRemoteUrl.dispatch('keydown', { key: 'Enter', keyCode: 229 });
  assert.equal(clicks, 0);
  await ui.gitRemoteUrl.dispatch('keydown', { key: 'Enter' });
  assert.equal(clicks, 1);
});
