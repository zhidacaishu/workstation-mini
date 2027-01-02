const api = window.workstationSettings;
const form = document.getElementById('settings-form');
const message = document.getElementById('message');
const saveButton = document.getElementById('save');
const saveAndCloseButton = document.getElementById('save-and-close');
const discardButton = document.getElementById('discard-changes');
const reloadButton = document.getElementById('reload-settings');
const runtimeStatus = document.getElementById('runtime-status');
const syncButton = document.getElementById('sync-now');
const syncIntervalField = document.getElementById('sync-interval-field');
const systemHideNote = document.getElementById('system-hide-note');
const syncStatusPanel = document.getElementById('sync-status');
const syncStatusTitle = document.getElementById('sync-status-title');
const syncStatusDetail = document.getElementById('sync-status-detail');
const abortGitButton = document.getElementById('abort-git-operation');
const gitRepoTitle = document.getElementById('git-repo-title');
const gitRepoDetail = document.getElementById('git-repo-detail');
const gitInitButton = document.getElementById('git-init');
const gitRemoteControls = document.getElementById('git-remote-controls');
const gitRemoteLabel = document.getElementById('git-remote-label');
const gitRemoteUrlInput = document.getElementById('git-remote-url');
const gitTestRemoteButton = document.getElementById('git-test-remote');
const gitSaveRemoteButton = document.getElementById('git-save-remote');
const gitRemoveRemoteButton = document.getElementById('git-remove-remote');
const gitRemoteFeedback = document.getElementById('git-remote-feedback');
const conflictPanel = document.getElementById('conflict-panel');
const conflictList = document.getElementById('conflict-list');
const conflictProgress = document.getElementById('conflict-progress');
const resolveButton = document.getElementById('resolve-conflicts');
const capabilityElements = [...document.querySelectorAll('[data-capability]')];
const themeSwitch = document.querySelector?.('.theme-switch') || null;
const syncThemeIndicator = window.workstationMotion?.attachIndicator?.(themeSwitch, {
  selector: 'label',
  isActive: label => Boolean(label.querySelector?.('input:checked'))
});

const PLAIN_FIELDS = [
  'vaultDir', 'device', 'readOnly', 'syncEnabled', 'syncIntervalMinutes',
  'launchAtLogin', 'theme'
];

let phase = 'loading';
let activeOperation = '';
let baseline = '';
let baselineSettings = {};
let externalData = null;
let loaded = false;
let runtimeRunning = false;
let savedVaultDir = '';
let lastServerSignature = '';
let pendingExternalChange = false;
let loadToken = 0;
let revision = 0;
let disabledBeforeBusy = new Map();
let syncStatus = { phase: 'disabled', operation: '', recovery: null, lastResult: null };
let capabilities = { launchAtLogin: true, isMac: false };
// 同一路径可能在后续提交中再次冲突，只为同一份冲突内容保留选择。
let conflictFiles = [];
const conflictChoices = new Map();
let conflictFingerprints = new Map();
let conflictSignature = '';
let conflictToken = 0;
let gitInfo = null;
let gitInfoToken = 0;
let gitBusy = false;
let lastAppliedRemoteUrl = '';

function field(name) {
  return form.elements.namedItem(name);
}

function setMessage(text, tone = '') {
  message.textContent = text;
  message.classList.toggle('is-error', tone === 'error');
  message.classList.toggle('is-conflict', tone === 'conflict');
}

function readPlainSettings() {
  const settings = {};
  for (const name of PLAIN_FIELDS) {
    const input = field(name);
    if (!input) continue;
    // theme 是一组单选：namedItem 返回 RadioNodeList，直接读写 value 即可。
    settings[name] = input.type === 'checkbox' ? input.checked : input.value;
  }
  const parsedInterval = Number(settings.syncIntervalMinutes);
  if (!formUsesSyncInterval()) {
    // 隐藏的同步间隔不阻止保存其他设置：无效值时回退到最近一次有效的已保存/外部间隔。
    const fallback = Number(externalData?.settings?.syncIntervalMinutes ?? baselineSettings.syncIntervalMinutes ?? 15);
    const validFallback = Number.isInteger(fallback) && fallback >= 1 && fallback <= 1440 ? fallback : 15;
    settings.syncIntervalMinutes = Number.isInteger(parsedInterval) && parsedInterval >= 1 && parsedInterval <= 1440
      ? parsedInterval
      : validFallback;
  } else {
    settings.syncIntervalMinutes = parsedInterval;
  }
  return settings;
}

function snapshot() {
  return JSON.stringify({ settings: readPlainSettings() });
}

function serverSignature(data) {
  const settings = {};
  for (const name of PLAIN_FIELDS) settings[name] = data.settings[name];
  return JSON.stringify({ settings });
}

function isDirty() {
  return loaded && snapshot() !== baseline;
}

function isReviewOnlySync() {
  const applied = externalData?.settings || baselineSettings;
  return syncStatus.phase !== 'disabled' && (
    (syncStatus.fullSyncEnabled === false && syncStatus.reviewSyncEnabled === true)
    || (Boolean(applied.readOnly) && Boolean(baselineSettings.syncEnabled))
  );
}

function formUsesSyncInterval() {
  if (!field('syncEnabled')?.checked || field('readOnly')?.checked) return false;
  // 从只读切回可写时，允许在同一次保存里设好全库同步间隔。
  return baselineSettings.readOnly || !isReviewOnlySync();
}

function hasUnsavedVaultDirChange() {
  if (!loaded) return false;
  const appliedVault = String((externalData?.settings || baselineSettings).vaultDir || savedVaultDir || '').trim();
  const currentVault = String(field('vaultDir')?.value || '').trim();
  return currentVault !== appliedVault;
}

function updateGitRemoteControls() {
  const locked = phase === 'loading' || phase === 'busy' || gitBusy || !savedVaultDir;
  const readOnly = Boolean((externalData?.settings || baselineSettings).readOnly);
  const blockedByVaultChange = hasUnsavedVaultDirChange() || phase === 'conflict';
  const typedUrl = String(gitRemoteUrlInput?.value || '').trim();
  if (gitInitButton) gitInitButton.disabled = locked || readOnly || blockedByVaultChange;
  if (gitRemoteUrlInput) gitRemoteUrlInput.disabled = locked || readOnly || blockedByVaultChange;
  if (gitTestRemoteButton) gitTestRemoteButton.disabled = locked || !typedUrl;
  if (gitSaveRemoteButton) gitSaveRemoteButton.disabled = locked || readOnly || blockedByVaultChange || !typedUrl;
  if (gitRemoveRemoteButton) gitRemoveRemoteButton.disabled = locked || readOnly || blockedByVaultChange;
}

function setGitFeedback(text = '', tone = '') {
  if (!gitRemoteFeedback) return;
  gitRemoteFeedback.textContent = text;
  gitRemoteFeedback.classList?.toggle('is-ok', tone === 'ok');
  gitRemoteFeedback.classList?.toggle('is-error', tone === 'error');
  gitRemoteFeedback.classList?.toggle('is-warn', tone === 'warn');
}

const DEFAULT_REMOTE_PLACEHOLDER = 'https://github.com/user/vault.git 或 git@github.com:user/vault.git';

function renderGitInfo(info) {
  gitInfo = info || null;
  if (!gitRepoTitle || !gitRepoDetail) return;
  if (!savedVaultDir) {
    gitRepoTitle.textContent = '尚未选择资料库';
    gitRepoDetail.textContent = '请先在「工作区」选好资料库目录。';
    if (gitInitButton) gitInitButton.hidden = true;
    if (gitRemoteControls) gitRemoteControls.hidden = true;
    updateGitRemoteControls();
    return;
  }
  if (!info) {
    gitRepoTitle.textContent = '无法读取 Git 仓库状态';
    gitRepoDetail.textContent = '请检查目录权限或稍后重新打开设置。';
    if (gitInitButton) gitInitButton.hidden = true;
    if (gitRemoteControls) gitRemoteControls.hidden = true;
    updateGitRemoteControls();
    return;
  }
  if (!info.gitInstalled) {
    gitRepoTitle.textContent = '未检测到 Git';
    gitRepoDetail.textContent = '请先在本机安装 Git（如 Git for Windows 或 Xcode 命令行工具）。';
    if (gitInitButton) gitInitButton.hidden = true;
    if (gitRemoteControls) gitRemoteControls.hidden = true;
    updateGitRemoteControls();
    return;
  }
  if (info.repoError) {
    const errorCopy = {
      'unsafe-ownership': 'Git 拒绝读取此目录（safe.directory 安全所有权校验未通过），请在终端配置 git config --global --add safe.directory 后重试。',
      permission: '没有权限读取此目录的 Git 状态，请检查文件系统权限。',
      timeout: '读取 Git 仓库状态超时，磁盘可能响应缓慢，请稍后重试。',
      error: '读取 Git 仓库状态失败，请检查资料库目录或 .git 配置。'
    };
    gitRepoTitle.textContent = '无法确认 Git 仓库状态';
    gitRepoDetail.textContent = errorCopy[info.repoError] || errorCopy.error;
    if (gitInitButton) gitInitButton.hidden = true;
    if (gitRemoteControls) gitRemoteControls.hidden = true;
    updateGitRemoteControls();
    return;
  }
  if (!info.isRepo) {
    gitRepoTitle.textContent = '当前资料库还不是 Git 仓库';
    gitRepoDetail.textContent = info.hasIdentity
      ? '初始化 Git 仓库后即可配置远端并启用自动同步。'
      : '初始化后可配置远端；自动提交前还需在终端配置 Git 的 user.name 和 user.email。';
    if (gitInitButton) gitInitButton.hidden = false;
    if (gitRemoteControls) gitRemoteControls.hidden = true;
    updateGitRemoteControls();
    return;
  }

  const branchLabel = info.branch
    ? `分支 ${info.branch}`
    : info.detachedHead
      ? '游离 HEAD'
      : '尚未提交（默认分支待建立）';
  const remoteSummary = info.remoteName
    ? `远端 ${info.remoteName}`
    : info.multipleWithoutOrigin
      ? `多个远端（${info.remotes.map(item => item.name).join('、')}）`
      : '未配置远端';
  gitRepoTitle.textContent = `Git 仓库 · ${branchLabel} · ${remoteSummary}`;

  const details = [];
  if (info.detachedHead) {
    details.push('当前处于游离 HEAD（未在分支上），同步前请先在终端用 git switch 切回分支。');
  } else if (info.upstream) {
    details.push(`上游分支：${info.upstream}。`);
  } else if (info.remoteName) {
    details.push('尚未建立上游分支，首次同步推送时会尝试关联。');
  } else if (info.multipleWithoutOrigin) {
    details.push('检测到多个远端且没有 origin，可在下方添加 origin 或在终端设置上游分支。');
  } else {
    details.push('当前仅在本地提交；填写下方远端地址后，开启同步时会自动拉取并推送。');
  }
  if (info.hasCustomPushUrl && info.pushRemote) {
    const pushList = Array.isArray(info.pushUrls) && info.pushUrls.length ? info.pushUrls.join('、') : info.pushRemote;
    details.push(`实际推送目标：${info.pushRemote}（${pushList}）。`);
  }
  if (info.remoteUrlRedacted && info.remoteDisplayUrl) {
    details.push(`当前配置地址含内嵌凭据已隐藏（${info.remoteDisplayUrl}），如需替换请在下方重新输入。`);
  }
  if (!info.hasIdentity) details.push('未检测到提交身份（user.name / user.email），请先在终端配置。');
  gitRepoDetail.textContent = details.join(' ');

  if (gitInitButton) gitInitButton.hidden = true;
  if (gitRemoteControls) gitRemoteControls.hidden = false;
  if (gitRemoteLabel) {
    gitRemoteLabel.textContent = info.remoteName ? `远端仓库地址（${info.remoteName}）` : '远端仓库地址（origin）';
  }
  const nextUrl = info.remoteUrlRedacted ? '' : (info.remoteUrl || '');
  if (gitRemoteUrlInput) {
    gitRemoteUrlInput.placeholder = info.remoteUrlRedacted
      ? '原地址含内嵌凭据已隐藏，请重新输入 HTTPS 或 SSH 地址以替换'
      : DEFAULT_REMOTE_PLACEHOLDER;
    const untouched = gitRemoteUrlInput.value === lastAppliedRemoteUrl || !gitRemoteUrlInput.value;
    if (untouched) gitRemoteUrlInput.value = nextUrl;
  }
  lastAppliedRemoteUrl = nextUrl;
  if (gitSaveRemoteButton) gitSaveRemoteButton.textContent = (nextUrl || info.remoteUrlRedacted || info.remoteName) ? '更新远端' : '连接远端';
  if (gitRemoveRemoteButton) gitRemoveRemoteButton.hidden = !info.remoteName;
  updateGitRemoteControls();
}

async function refreshGitInfo() {
  if (!gitRepoTitle || typeof api.getGitInfo !== 'function') return;
  const token = ++gitInfoToken;
  try {
    const info = await api.getGitInfo();
    if (token !== gitInfoToken) return;
    renderGitInfo(info);
  } catch {
    if (token === gitInfoToken) renderGitInfo(null);
  }
}

function updateActions() {
  const locked = phase === 'loading' || phase === 'busy';
  const dirty = isDirty();
  saveButton.disabled = locked || !dirty;
  if (saveAndCloseButton) saveAndCloseButton.disabled = locked || !dirty;
  if (discardButton) {
    discardButton.hidden = !dirty || phase === 'conflict' || phase === 'loading';
    discardButton.disabled = locked;
  }
  reloadButton.hidden = phase !== 'conflict' || !externalData;
  syncButton.hidden = syncStatus.phase === 'disabled' || Boolean(syncStatus.recovery) || isReviewOnlySync();
  syncButton.disabled = locked || !runtimeRunning || syncButton.hidden || syncStatus.phase === 'running';
  const usesInterval = formUsesSyncInterval();
  if (syncIntervalField) syncIntervalField.hidden = !usesInterval;
  const intervalInput = field('syncIntervalMinutes');
  if (intervalInput) intervalInput.disabled = locked || !usesInterval;
  const readOnly = Boolean((externalData?.settings || baselineSettings).readOnly);
  abortGitButton.disabled = locked || readOnly || syncStatus.phase === 'running';
  if (resolveButton) resolveButton.disabled = locked || readOnly || syncStatus.phase === 'running' || !conflictsReady();
  document.getElementById('open-vault').disabled = locked || !savedVaultDir;
  document.getElementById('open-config').disabled = locked;
  document.getElementById('open-recovery').disabled = locked;
  updateGitRemoteControls();
}

function localCommitPushSkipReason(result) {
  if (!(result?.committed || result?.pushed?.committed) || result.pushed === true || result.pushed?.pushed) return '';
  return result.pushSkipped || result.skipped || result.pushed?.skipped || result.pulled?.skipped || '';
}

function renderSyncStatusCopy() {
  const recovery = syncStatus.recovery;
  const pushSkipped = localCommitPushSkipReason(syncStatus.lastResult);
  const enabledInForm = loaded && Boolean(field('syncEnabled')?.checked);
  const syncToggleDirty = loaded && enabledInForm !== Boolean(baselineSettings.syncEnabled);
  abortGitButton.hidden = !recovery?.abortable;
  // 没开同步、也没有等着保存的开关时，上面的开关已经说明了，不再多一行「已关闭」。
  syncStatusPanel.hidden = !recovery && syncStatus.phase === 'disabled' && !syncToggleDirty;
  if (recovery) {
    const labels = { rebase: 'rebase', merge: 'merge', 'cherry-pick': 'cherry-pick', revert: 'revert', unmerged: '未合并文件' };
    syncStatusTitle.textContent = recovery.unmergedCount > 0 && recovery.abortable
      ? `同步遇到冲突，等你处理（Git ${labels[recovery.kind] || '操作'}）`
      : `Git ${labels[recovery.kind] || '操作'} 需要恢复`;
    syncStatusDetail.textContent = recovery.abortable
      ? `有 ${recovery.unmergedCount} 个文件两边都改过，同步已暂停。浏览和复习可以继续。可以在下面逐个选保留哪一边；也可以中止，回到同步前的状态（这期间保存的笔记修改会从正文撤掉并存进「历史与草稿」）。`
      : `有 ${recovery.unmergedCount} 个未合并文件，同步已暂停。这种状态应用里无法中止，请用 Git 工具处理后重启应用。`;
  } else if (syncStatus.phase === 'running') {
    syncStatusTitle.textContent = 'Git 同步正在进行';
    syncStatusDetail.textContent = syncStatus.operation === 'abort' ? '正在中止当前 Git 操作…' : syncStatus.operation === 'resolve' ? '正在按选择解决冲突…' : '请稍候，本地内容仍可继续使用。';
  } else if (syncStatus.phase === 'error') {
    syncStatusTitle.textContent = '上次 Git 同步失败';
    syncStatusDetail.textContent = syncStatus.lastResult?.blocked === 'staged-current-review'
      ? '当前设备的复习日志已在 Git 暂存区；请先提交或取消暂存。'
      : syncStatus.lastResult?.error || '可检查网络和远端后重试。';
  } else if (syncToggleDirty && enabledInForm && syncStatus.phase === 'disabled') {
    syncStatusTitle.textContent = '自动同步尚未保存';
    syncStatusDetail.textContent = '点击右下角「保存」或「保存并关闭」并确认后生效。';
  } else if (syncToggleDirty && !enabledInForm && syncStatus.phase !== 'disabled') {
    syncStatusTitle.textContent = '自动同步将在保存后关闭';
    syncStatusDetail.textContent = '点击右下角「保存」或「保存并关闭」生效；本地编辑和索引不受影响。';
  } else if (syncStatus.phase === 'disabled') {
    syncStatusTitle.textContent = '自动同步已关闭';
    syncStatusDetail.textContent = '本地编辑和索引不受影响。';
  } else if (isReviewOnlySync()) {
    syncStatusTitle.textContent = '只读模式：仅同步复习记录';
    syncStatusDetail.textContent = '只读模式不会自动提交或同步笔记修改，仅在复习后同步本设备的复习日志。';
  } else if (pushSkipped) {
    syncStatusTitle.textContent = '已保存本地提交';
    syncStatusDetail.textContent = `未推送远端（${pushSkipped}）。`;
  } else if (syncStatus.lastResult?.pushed === true || syncStatus.lastResult?.pushed?.pushed) {
    syncStatusTitle.textContent = 'Git 同步就绪';
    syncStatusDetail.textContent = '同步完成。';
  } else {
    syncStatusTitle.textContent = syncStatus.lastResult?.skipped ? '上次同步已跳过' : 'Git 同步就绪';
    syncStatusDetail.textContent = syncStatus.lastResult?.skipped || (syncStatus.lastResult?.ok === true ? '上次操作已完成。' : '本地编辑和索引不受影响。');
  }
}

function renderSyncStatus(status = {}) {
  syncStatus = { phase: 'idle', operation: '', recovery: null, lastResult: null, ...status };
  syncStatusPanel.dataset.phase = syncStatus.phase;
  renderSyncStatusCopy();
  refreshConflicts();
  updateActions();
}

function pendingConflicts() {
  return conflictFiles.filter(file => !file.auto && !conflictChoices.has(file.path));
}

function conflictsReady() {
  return conflictFiles.length > 0 && pendingConflicts().length === 0;
}

function hideConflicts() {
  conflictToken += 1;
  conflictFiles = [];
  conflictChoices.clear();
  conflictFingerprints.clear();
  conflictSignature = '';
  if (conflictPanel) conflictPanel.hidden = true;
}

function refreshConflicts() {
  if (!conflictPanel || typeof api.listGitConflicts !== 'function') return;
  if (!syncStatus.recovery) { hideConflicts(); return; }
  // 正在处理时列表先留着不动，结束后状态会再变一次。
  if (syncStatus.phase === 'running') return;
  const token = ++conflictToken;
  api.listGitConflicts().then(result => {
    if (token !== conflictToken) return;
    if (!result || !result.resolvable) { hideConflicts(); updateActions(); return; }
    showConflicts(result.files);
  }).catch(() => {
    if (token === conflictToken) { hideConflicts(); updateActions(); }
  });
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function conflictOption(file, index, value, label) {
  const wrapper = element('label', 'conflict-option');
  const input = element('input');
  input.type = 'radio';
  input.name = `conflict-${index}`;
  input.value = value;
  input.checked = conflictChoices.get(file.path) === value;
  input.addEventListener('change', () => {
    if (!input.checked) return;
    conflictChoices.set(file.path, value);
    updateConflictProgress();
    updateActions();
  });
  wrapper.append(input, element('span', '', label));
  return wrapper;
}

function conflictDiff(diff) {
  const details = element('details', 'conflict-diff');
  details.append(element('summary', '', `看两边差在哪里（本机比远端多 ${diff.added} 行、少 ${diff.removed} 行）`));
  const box = element('div', 'conflict-diff-body');
  for (const hunk of diff.hunks) {
    if (hunk.type === 'skip') { box.append(element('p', 'diff-skip', `两边一样的 ${hunk.count} 行`)); continue; }
    for (const row of hunk.rows) {
      const line = element('div', `diff-row is-${row.type}`);
      line.append(element('span', 'diff-sign', row.type === 'add' ? '+' : row.type === 'del' ? '−' : ''), element('span', 'diff-text', row.text));
      box.append(line);
    }
  }
  if (diff.truncated) box.append(element('p', 'diff-skip', '后面还有，只显示了前一部分'));
  details.append(box, element('p', 'conflict-legend', '－ 只有远端有的行　＋ 只有本机有的行'));
  return details;
}

function showConflicts(files) {
  const nextFingerprints = new Map(files.map(file => [file.path, JSON.stringify([
    file.remote, file.local, file.current, file.markerLine, file.auto,
    file.diff?.added, file.diff?.removed, file.fingerprint ?? file.diff
  ])]));
  for (const path of conflictChoices.keys()) {
    if (nextFingerprints.get(path) !== conflictFingerprints.get(path)) conflictChoices.delete(path);
  }
  conflictFingerprints = nextFingerprints;
  const signature = JSON.stringify([...conflictFingerprints]);
  conflictFiles = files;
  conflictPanel.hidden = false;
  if (signature !== conflictSignature) {
    conflictSignature = signature;
    conflictList.replaceChildren(...files.map((file, index) => {
      const item = element('li', 'conflict-file');
      item.append(element('code', 'conflict-path', file.path));
      if (file.auto) {
        item.append(element('p', 'conflict-auto', '复习记录两边都保留，不用选。'));
        return item;
      }
      const options = element('div', 'conflict-options');
      options.setAttribute('role', 'radiogroup');
      options.setAttribute('aria-label', `${file.path} 保留哪一边`);
      options.append(
        conflictOption(file, index, 'remote', file.remote ? '用远端的' : '跟远端一样删掉'),
        conflictOption(file, index, 'local', file.local ? '用本机的' : '跟本机一样删掉')
      );
      if (file.current) options.append(conflictOption(file, index, 'current', '用现在文件里的内容（已经手工改好）'));
      if (file.markerLine) item.append(element('p', 'conflict-legend', `第 ${file.markerLine} 行还有冲突标记。`));
      item.append(options);
      if (file.diff) item.append(conflictDiff(file.diff));
      return item;
    }));
  }
  updateConflictProgress();
  updateActions();
}

function updateConflictProgress() {
  if (!conflictProgress) return;
  const left = pendingConflicts().length;
  conflictProgress.textContent = left ? `还有 ${left} 个文件没选` : '';
}

function chooseAllConflicts(side) {
  for (const file of conflictFiles) if (!file.auto) conflictChoices.set(file.path, side);
  for (const input of conflictList.querySelectorAll('input[type="radio"]')) input.checked = input.value === side;
  updateConflictProgress();
  updateActions();
}


function applyCapabilities(next = {}) {
  capabilities = {
    launchAtLogin: next.launchAtLogin !== false,
    isMac: next.isMac !== undefined
      ? Boolean(next.isMac)
      : Boolean(document.documentElement?.classList?.contains?.('chrome-inset'))
  };
  if (systemHideNote) {
    systemHideNote.textContent = capabilities.isMac
      ? '关闭主窗口时应用会隐藏，仍可从菜单栏或程序坞恢复。'
      : '关闭主窗口时应用会隐藏，仍可从系统托盘恢复。';
  }
  for (const element of capabilityElements) {
    const supported = Boolean(capabilities[element.dataset.capability]);
    element.hidden = !supported;
    element.setAttribute('aria-hidden', String(!supported));
    for (const control of element.querySelectorAll('input, button')) control.disabled = !supported;
  }
}

function setPhase(next) {
  phase = next;
  document.body.dataset.settingsState = next;
  form.dataset.settingsState = next;
  // 编辑状态（待保存、保存中、外部有变化、出错）都写在底部操作栏的提示里，标题旁不再另挂一个状态胶囊。
  updateActions();
}

function lockControls() {
  disabledBeforeBusy = new Map();
  for (const control of form.querySelectorAll('input, button')) {
    disabledBeforeBusy.set(control, control.disabled);
    control.disabled = true;
  }
  form.setAttribute('aria-busy', 'true');
}

function unlockControls() {
  for (const [control, wasDisabled] of disabledBeforeBusy) control.disabled = wasDisabled;
  disabledBeforeBusy.clear();
  form.removeAttribute('aria-busy');
  applyCapabilities(capabilities);
  updateActions();
}

function beginOperation(name, text) {
  activeOperation = name;
  setPhase('busy');
  lockControls();
  setMessage(text);
}

function settleOperation(text = '') {
  activeOperation = '';
  unlockControls();
  if (externalData && isDirty()) {
    setPhase('conflict');
    setMessage('外部设置已变化；本页未保存内容没有被覆盖。', 'conflict');
  } else {
    setPhase(isDirty() ? 'dirty' : 'clean');
    setMessage(text);
  }
  if (pendingExternalChange) {
    pendingExternalChange = false;
    handleExternalChange();
  }
}

function failOperation(error) {
  activeOperation = '';
  unlockControls();
  setPhase('error');
  setMessage(error.message || String(error), 'error');
  window.workstationMotion?.nudge?.(message);
  if (pendingExternalChange) {
    pendingExternalChange = false;
    handleExternalChange();
  }
}

function fill(data) {
  revision = Number(data.revision || 0);
  applyCapabilities(data.capabilities);
  for (const name of PLAIN_FIELDS) {
    const input = field(name);
    if (!input) continue;
    if (input.type === 'checkbox') input.checked = Boolean(data.settings[name]);
    else input.value = data.settings[name] ?? '';
  }

  runtimeRunning = Boolean(data.runtimeRunning);
  loaded = true;
  baselineSettings = readPlainSettings();
  baseline = snapshot();
  externalData = null;
  renderSyncStatus(data.syncStatus);
  const previousSavedVaultDir = savedVaultDir;
  savedVaultDir = String(data.settings.vaultDir || '');
  if (previousSavedVaultDir && previousSavedVaultDir !== savedVaultDir) {
    lastAppliedRemoteUrl = '';
    if (gitRemoteUrlInput) gitRemoteUrlInput.value = '';
    setGitFeedback('');
  }
  runtimeStatus.textContent = runtimeRunning ? '工作台运行中' : '等待选择资料库';
  // 正常运行时不必说；只有还没选资料库、工作台没跑起来时才挂出来。
  runtimeStatus.hidden = runtimeRunning;
  lastServerSignature = serverSignature(data);
  syncThemeIndicator?.({ immediate: true });
  api.previewTheme?.(null)?.catch?.(() => {});
  revealPathEnds();
}

function collect() {
  const local = readPlainSettings();
  const settings = {};
  for (const name of PLAIN_FIELDS) {
    const localChanged = !Object.is(local[name], baselineSettings[name]);
    settings[name] = externalData && !localChanged
      ? externalData.settings[name]
      : local[name];
  }
  settings.syncIntervalMinutes = Number(settings.syncIntervalMinutes);
  return {
    expectedRevision: Number(externalData?.revision ?? revision),
    settings
  };
}

function updateDirtyState() {
  if (!loaded || phase === 'loading' || phase === 'busy') return;
  renderSyncStatusCopy();
  if (!isDirty() && externalData) {
    const latest = externalData;
    fill(latest);
    setPhase('clean');
    setMessage('已载入外部设置。');
    return;
  }
  if (externalData && isDirty()) {
    setPhase('conflict');
    setMessage('外部设置已变化；本页未保存内容没有被覆盖。', 'conflict');
  } else if (isDirty()) {
    setPhase('dirty');
    setMessage('有未保存的更改。');
  } else {
    setPhase('clean');
    setMessage('');
  }
}

async function load() {
  const token = ++loadToken;
  activeOperation = 'load';
  setPhase('loading');
  lockControls();
  setMessage('正在读取设置…');
  try {
    const data = await api.get();
    if (token !== loadToken) return;
    fill(data);
    activeOperation = '';
    unlockControls();
    setPhase('clean');
    setMessage('');
    if (data.pendingSection) navigateToSection(data.pendingSection);
    // Git 仓库探测单独异步刷新，避免慢盘阻塞与 Git 无关的设置项加载。
    refreshGitInfo();
    if (pendingExternalChange) {
      pendingExternalChange = false;
      handleExternalChange();
    }
  } catch (error) {
    if (token === loadToken) failOperation(error);
  }
}

async function handleExternalChange() {
  if (activeOperation || gitBusy) {
    pendingExternalChange = true;
    return;
  }

  const token = ++loadToken;
  try {
    const data = await api.get();
    if (token !== loadToken) return;
    if (serverSignature(data) === lastServerSignature) return;
    if (isDirty()) {
      externalData = data;
      renderSyncStatusCopy();
      setPhase('conflict');
      setMessage('外部设置已变化；本页未保存内容没有被覆盖。', 'conflict');
    } else {
      fill(data);
      setPhase('clean');
      setMessage('设置已从其它位置更新。');
      refreshGitInfo();
    }
  } catch (error) {
    setPhase('error');
    setMessage(error.message || String(error), 'error');
  }
}

form.addEventListener('input', event => {
  if (event?.target === gitRemoteUrlInput) {
    setGitFeedback('');
    updateGitRemoteControls();
    return;
  }
  updateDirtyState();
});
form.addEventListener('change', event => {
  if (event?.target === gitRemoteUrlInput) {
    updateGitRemoteControls();
    return;
  }
  if (event.target?.name === 'theme') {
    syncThemeIndicator?.();
    api.previewTheme?.(field('theme').value)?.catch?.(() => {});
  }
  updateDirtyState();
});

form.addEventListener('submit', event => {
  event.preventDefault();
  return saveSettings();
});

saveAndCloseButton?.addEventListener('click', async () => {
  if (activeOperation || !isDirty() || form.reportValidity?.() === false) return;
  const saved = await saveSettings();
  if (saved) window.close?.();
});

window.workstationSaveForSessionEnd = () => form.reportValidity() && saveSettings();

async function confirmVaultMigration(update) {
  const currentVaultDir = String((externalData?.settings || baselineSettings).vaultDir || savedVaultDir || '').trim();
  const nextVaultDir = String(update.settings.vaultDir || '').trim();
  if (!nextVaultDir || nextVaultDir === currentVaultDir || typeof api.inspectVaultChange !== 'function') {
    return { proceed: true };
  }
  let info;
  try {
    info = await api.inspectVaultChange(nextVaultDir);
  } catch (error) {
    failOperation(error);
    return { proceed: false, failed: true };
  }
  if (!info?.changed) return { proceed: true };

  if (info.canMigrate && typeof window.workstationDialog?.ask === 'function') {
    const choice = await window.workstationDialog.ask({
      message: '要将当前资料库复制到新目录吗？',
      detail: `旧目录：${info.previousVaultDir}\n新目录：${info.nextVaultDir}\n\n「复制并切换」会把笔记、卡片、复习记录、附件和 Git 仓库完整复制到新目录并切过去，原目录保留不动。\n「仅切换」会直接将新目录作为空白资料库打开。`,
      buttons: ['取消', '仅切换', '复制并切换'],
      defaultId: 2,
      primaryId: 2,
      cancelId: 0
    });
    if (choice === 0) return { proceed: false };
    update.vaultChangeMode = choice === 2 ? 'copy' : 'switch';
    return { proceed: true };
  }

  if (typeof window.workstationDialog?.confirm === 'function') {
    const reason = info.overlapping
      ? '目标目录与原目录存在包含关系，无法复制迁移；本次仅切换到目标目录。'
      : info.isLinkedWorktree
        ? '当前资料库是 Git linked worktree，无法直接复制迁移；本次仅切换到目标目录。'
        : info.gitIncomplete
          ? '当前资料库的 Git 对象库引用了外部路径，无法直接复制迁移；本次仅切换到目标目录。'
          : !info.sourceExists
            ? '原资料库目录当前不可访问，本次仅切换到新目录。'
            : '目标目录已有内容，不会移动或复制旧目录的文件。如需迁移当前资料库，请先选择一个空目录。';
    const confirmed = await window.workstationDialog.confirm(
      '切换到这个资料库目录？',
      `${reason}\n\n切换后旧目录（${info.previousVaultDir || '原目录'}）保留在原处不受影响。`,
      '确认切换'
    );
    if (!confirmed) return { proceed: false };
    update.vaultChangeMode = 'switch';
  }
  return { proceed: true };
}

async function saveSettings() {
  if (!isDirty() || activeOperation) return;

  const update = collect();
  // 从采集快照起即锁定表单，防止异步预检或确认框期间继续修改其他字段导致无声丢失。
  beginOperation('save', '正在检查设置…');
  try {
    const vaultDecision = await confirmVaultMigration(update);
    if (!vaultDecision.proceed) {
      if (!vaultDecision.failed) settleOperation('设置尚未保存。');
      return false;
    }

    const applied = externalData?.settings || baselineSettings;
    const currentSyncEnabled = Boolean(applied.syncEnabled);
    const currentFullSync = Boolean(applied.syncEnabled && !applied.readOnly);
    const nextSyncEnabled = Boolean(update.settings.syncEnabled);
    const nextReadOnly = Boolean(update.settings.readOnly);
    const nextFullSync = nextSyncEnabled && !nextReadOnly;
    const enablingFullSync = !currentFullSync && nextFullSync;
    const enablingReviewOnlySync = !currentSyncEnabled && nextSyncEnabled && nextReadOnly;
    if ((enablingFullSync || enablingReviewOnlySync) && typeof window.workstationDialog?.confirm === 'function') {
      const confirmed = enablingFullSync
        ? await window.workstationDialog.confirm(
          '启用后，科研工作台会修改并同步整个资料库。',
          '每轮同步会先执行 git add -A 并提交本机修改，再拉取、变基（rebase）并推送。git add -A 会包含资料库内所有未被 .gitignore 排除的文件，而不只是应用创建的 Markdown。请先确认远端和忽略规则正确。',
          '确认启用'
        )
        : await window.workstationDialog.confirm(
          '启用后，只读模式仅同步本设备的复习记录。',
          '当前处于只读模式，不会自动提交或修改笔记与卡片，仅在复习后提交并推送本设备的复习日志。关闭只读模式后才会启用全库同步。',
          '确认启用'
        );
      if (!confirmed) {
        settleOperation('设置尚未保存。');
        return false;
      }
      update.syncEnableConfirmed = true;
    }

    setMessage(update.vaultChangeMode === 'copy' ? '正在复制资料库并保存设置…' : '正在保存设置…');
    const result = await api.save(update);
    if (result.conflict) {
      activeOperation = '';
      unlockControls();
      externalData = result.latest;
      renderSyncStatusCopy();
      setPhase('conflict');
      setMessage('设置已在其它位置更新；本页未保存内容没有被覆盖。', 'conflict');
      return false;
    }
    if (result.cancelled) {
      settleOperation(result.reason || '设置尚未保存。');
      return false;
    }
    fill(result);
    activeOperation = '';
    unlockControls();
    setPhase('clean');
    setMessage(update.vaultChangeMode === 'copy' ? '已复制资料库并保存设置。' : '设置已保存。');
    refreshGitInfo();
    if (pendingExternalChange) {
      pendingExternalChange = false;
      handleExternalChange();
    }
    return !isDirty();
  } catch (error) {
    failOperation(error);
    return false;
  }
}

// 路径很长时，框里默认露出的是开头；真正有用的是末尾的资料库目录名。
// 不在编辑时把内容滚到末尾，完整路径放在悬停提示里。
function revealPathEnds() {
  const later = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : run => run();
  later(() => {
    for (const input of document.querySelectorAll?.('.path-control input') || []) {
      input.title = input.value;
      if (document.activeElement !== input) input.scrollLeft = input.scrollWidth;
    }
  });
}
document.addEventListener?.('focusout', event => {
  if (event.target?.closest?.('.path-control')) revealPathEnds();
});
window.addEventListener?.('resize', revealPathEnds);

async function chooseDirectory(button) {
  if (activeOperation) return;
  const name = button.dataset.chooseDir;
  beginOperation('choose', '正在选择路径…');
  try {
    const selected = await api.chooseDirectory(name);
    if (selected) field(name).value = selected;
    revealPathEnds();
    settleOperation(selected ? '路径已选择，保存后生效。' : '');
  } catch (error) {
    failOperation(error);
  }
}

document.querySelectorAll('[data-choose-dir]').forEach(button => {
  button.addEventListener('click', () => chooseDirectory(button));
});

syncButton.addEventListener('click', async () => {
  if (activeOperation) return;
  beginOperation('sync', '正在同步…');
  try {
    const result = await api.syncNow();
    if (result.ok === false) {
      // 撞上冲突时 Git 的原话是一大段英文提示；上面的状态栏和冲突列表已经说清楚该做什么。
      const detail = result.blocked === 'recovery-required' ? 'Git 需要先恢复，未执行同步。'
        : result.recovery ? `同步停在了冲突上：有 ${result.recovery.unmergedCount} 个文件两边都改过，请在上面选保留哪一边。`
        : `同步失败：${result.error || '未知错误'}`;
      throw new Error(detail);
    }
    const pushSkipped = localCommitPushSkipReason(result);
    if (pushSkipped) settleOperation(`已保存本地提交；未推送远端（${pushSkipped}）。`);
    else settleOperation(result.skipped ? `同步跳过：${result.skipped}` : '同步完成。');
    refreshGitInfo();
  } catch (error) {
    failOperation(error);
  }
});

gitRemoteUrlInput?.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!gitSaveRemoteButton?.disabled) gitSaveRemoteButton.click();
});

function finishGitBusy() {
  gitBusy = false;
  updateGitRemoteControls();
  if (pendingExternalChange && !activeOperation) {
    pendingExternalChange = false;
    handleExternalChange();
  }
}

gitInitButton?.addEventListener('click', async () => {
  if (activeOperation || gitBusy || hasUnsavedVaultDirChange() || typeof api.initGitRepo !== 'function') return;
  const expectedRevision = revision;
  const expectedVaultDir = savedVaultDir;
  gitBusy = true;
  setGitFeedback('正在初始化 Git 仓库…');
  updateGitRemoteControls();
  try {
    const info = await api.initGitRepo({ expectedRevision, expectedVaultDir });
    if (savedVaultDir !== expectedVaultDir) return;
    renderGitInfo(info);
    setGitFeedback('已初始化本地 Git 仓库，现在可以在下方填写远端仓库地址。', 'ok');
  } catch (error) {
    setGitFeedback(error.message || String(error), 'error');
  } finally {
    finishGitBusy();
  }
});

gitTestRemoteButton?.addEventListener('click', async () => {
  if (activeOperation || gitBusy || typeof api.testGitRemote !== 'function') return;
  const remoteUrl = String(gitRemoteUrlInput?.value || '').trim();
  if (!remoteUrl) return;
  gitBusy = true;
  setGitFeedback('正在测试远端读取…');
  updateGitRemoteControls();
  try {
    const result = await api.testGitRemote(remoteUrl);
    setGitFeedback(result?.message || '远端可读取。', 'ok');
  } catch (error) {
    setGitFeedback(error.message || String(error), 'error');
  } finally {
    finishGitBusy();
  }
});

gitSaveRemoteButton?.addEventListener('click', async () => {
  if (activeOperation || gitBusy || hasUnsavedVaultDirChange() || typeof api.setGitRemote !== 'function') return;
  const remoteUrl = String(gitRemoteUrlInput?.value || '').trim();
  if (!remoteUrl) return;
  const expectedRevision = revision;
  const expectedVaultDir = savedVaultDir;
  const existingName = gitInfo?.remoteName || '';
  const existingDisplay = gitInfo?.remoteDisplayUrl || gitInfo?.remoteUrl || '';
  const editedRemote = existingName && Array.isArray(gitInfo?.remotes)
    ? gitInfo.remotes.find(item => item.name === existingName)
    : null;
  const editedPushUrls = editedRemote && Array.isArray(editedRemote.pushUrls)
    ? editedRemote.pushUrls
    : (Array.isArray(gitInfo?.pushUrls) ? gitInfo.pushUrls : []);
  const isUpdating = Boolean(existingName);
  const hasSeparatePushConfig = Boolean(editedRemote
    ? (editedRemote.hasExplicitPushUrl || editedRemote.hasMultipleFetchUrls || (!existingDisplay && editedPushUrls.length > 0))
    : (gitInfo?.hasCustomPushUrl || gitInfo?.hasMultipleFetchUrls || (!existingDisplay && editedPushUrls.length > 0)));
  if (isUpdating && !gitInfo?.remoteUrlRedacted && existingDisplay && existingDisplay === remoteUrl && !hasSeparatePushConfig) {
    setGitFeedback('远端地址未变化。');
    return;
  }
  if (isUpdating && (existingDisplay !== remoteUrl || hasSeparatePushConfig || gitInfo?.remoteUrlRedacted) && typeof window.workstationDialog?.confirm === 'function') {
    const editedPushList = editedPushUrls.length ? editedPushUrls.join('、') : '';
    const isUnifyingOnly = !gitInfo?.remoteUrlRedacted && Boolean(existingDisplay) && existingDisplay === remoteUrl && hasSeparatePushConfig;
    const title = isUnifyingOnly
      ? `将远端 ${existingName} 的推送地址统一为当前拉取地址？`
      : `更新远端 ${existingName} 的地址？`;
    const notes = [];
    if (hasSeparatePushConfig && editedPushList) {
      notes.push(`当前远端 ${existingName} 的推送目标：${editedPushList}\n确认后会清除独立的 pushurl 与多余地址，拉取与推送将统一使用：${remoteUrl}。`);
    } else if (!isUnifyingOnly) {
      notes.push('同时会清除旧的独立 pushurl，并解除原上游跟踪，下次同步前会重新校验历史一致性。');
    }
    if (gitInfo?.pushRemote && gitInfo.pushRemote !== existingName) {
      const activePushList = Array.isArray(gitInfo.pushUrls) && gitInfo.pushUrls.length
        ? `（${gitInfo.pushUrls.join('、')}）`
        : '';
      notes.push(`注意：当前仓库的推送配置仍指向远端 ${gitInfo.pushRemote}${activePushList}，如需调整请同时检查本地 Git 配置。`);
    }
    const pushNote = notes.length ? `\n${notes.join('\n')}` : '';
    const existingLabel = existingDisplay || (gitInfo?.remoteUrlRedacted ? '（已隐藏）' : '（未配置拉取地址）');
    const detail = isUnifyingOnly
      ? `拉取地址保持不变：${remoteUrl}${pushNote}`
      : `原地址：${existingLabel}\n新地址：${remoteUrl}${pushNote}`;
    const confirmed = await window.workstationDialog.confirm(title, detail, isUnifyingOnly ? '确认统一' : '更新远端');
    if (!confirmed) return;
  }
  gitBusy = true;
  setGitFeedback('正在保存远端地址…');
  updateGitRemoteControls();
  try {
    const info = await api.setGitRemote({
      remoteUrl,
      remoteName: existingName || 'origin',
      expectedRevision,
      expectedVaultDir
    });
    if (savedVaultDir !== expectedVaultDir) return;
    lastAppliedRemoteUrl = '';
    renderGitInfo(info);
    setGitFeedback(
      isUpdating
        ? '已更新 Git 远端地址；可点「测试连接」验证读取。'
        : '已保存 Git 远端地址；可点「测试连接」验证读取，开启自动同步后将自动拉取与推送。',
      'ok'
    );
  } catch (error) {
    setGitFeedback(error.message || String(error), 'error');
  } finally {
    finishGitBusy();
  }
});

gitRemoveRemoteButton?.addEventListener('click', async () => {
  if (activeOperation || gitBusy || hasUnsavedVaultDirChange() || typeof api.removeGitRemote !== 'function') return;
  const targetName = gitInfo?.remoteName;
  if (!targetName) return;
  const expectedRevision = revision;
  const expectedVaultDir = savedVaultDir;
  const others = Array.isArray(gitInfo?.otherRemotes) ? gitInfo.otherRemotes : [];
  const syncActive = Boolean((externalData?.settings || baselineSettings).syncEnabled);
  let disableSync = false;

  if (others.length > 0 && syncActive && typeof window.workstationDialog?.ask === 'function') {
    const choice = await window.workstationDialog.ask({
      message: `移除 Git 远端 ${targetName}？`,
      detail: `移除后仓库中仍保留远端：${others.join('、')}。\n若保持自动同步开启，后续同步可能会改向剩余远端推送。\n\n如需停止外发，请选择「移除并关闭自动同步」。`,
      buttons: ['取消', '仅移除此远端', '移除并关闭自动同步'],
      defaultId: 0,
      cancelId: 0,
      dangerId: 1,
      primaryId: 2
    });
    if (choice === 0) return;
    disableSync = choice === 2;
  } else if (typeof window.workstationDialog?.confirm === 'function') {
    const detail = others.length > 0
      ? `移除后不会删除本地或远端文件，但仓库中仍保留远端（${others.join('、')}）；若之后开启自动同步，将按 Git 配置向剩余远端推送。`
      : '移除后不会删除任何本地或远端文件，自动同步将只在本地提交，不再拉取或推送。';
    const confirmed = await window.workstationDialog.confirm(
      `移除 Git 远端 ${targetName}？`,
      detail,
      '确认移除',
      { danger: true }
    );
    if (!confirmed) return;
  }
  gitBusy = true;
  setGitFeedback(disableSync ? '正在移除远端并关闭自动同步…' : '正在移除远端…');
  updateGitRemoteControls();
  try {
    const response = await api.removeGitRemote({
      remoteName: targetName,
      disableSync,
      expectedRevision,
      expectedVaultDir
    });
    if (savedVaultDir !== expectedVaultDir) return;
    if (response?.cancelled) {
      setGitFeedback(response.reason ? `已取消：${response.reason}` : '已取消移除远端。', 'warn');
      return;
    }
    const info = response && typeof response === 'object' && 'info' in response ? response.info : response;
    if (response?.state && response.state.settings) {
      if (!isDirty()) {
        fill(response.state);
        setPhase('clean');
      } else {
        // 保留其他未保存字段（如设备名或外观预览），只合并本次关闭的同步状态与 revision。
        const local = readPlainSettings();
        const syncWasDirty = local.syncEnabled !== baselineSettings.syncEnabled;
        revision = Number(response.state.revision || 0);
        runtimeRunning = Boolean(response.state.runtimeRunning);
        applyCapabilities(response.state.capabilities);
        const appliedSync = Boolean(response.state.settings.syncEnabled);
        baselineSettings = { ...baselineSettings, syncEnabled: appliedSync };
        if (!syncWasDirty && field('syncEnabled')) {
          field('syncEnabled').checked = appliedSync;
        }
        baseline = JSON.stringify({ settings: baselineSettings });
        externalData = null;
        lastServerSignature = serverSignature(response.state);
        renderSyncStatus(response.state.syncStatus);
        updateDirtyState();
      }
    }
    lastAppliedRemoteUrl = '';
    if (gitRemoteUrlInput) gitRemoteUrlInput.value = '';
    renderGitInfo(info);
    setGitFeedback(
      disableSync ? `已移除远端 ${targetName} 并关闭自动同步。` : `已移除远端 ${targetName}。`,
      'warn'
    );
  } catch (error) {
    setGitFeedback(error.message || String(error), 'error');
  } finally {
    finishGitBusy();
  }
});

abortGitButton.addEventListener('click', async () => {
  if (activeOperation) return;
  const recovery = syncStatus.recovery;
  const expectedRevision = revision;
  const expectedVaultDir = savedVaultDir;
  const expectedRecovery = recovery ? `${recovery.kind || ''}:${recovery.unmergedCount || 0}` : '';
  let preConfirmed = false;
  if (recovery?.abortable && typeof window.workstationDialog?.confirm === 'function') {
    const labels = { rebase: 'rebase', merge: 'merge', 'cherry-pick': 'cherry-pick', revert: 'revert', unmerged: '未合并文件' };
    const kindLabel = labels[recovery.kind] || 'Git';
    activeOperation = 'confirm-abort';
    let confirmed = false;
    try {
      confirmed = await window.workstationDialog.confirm(
        `确认中止当前 ${kindLabel} 操作？`,
        'Git 会回到该操作开始前的状态，这之后保存过、还没提交的修改会从笔记里撤掉。\n\n撤掉的笔记和卡组内容会先存进「历史与草稿」，复习记录会自动补回。\n\n中止后不会自动重新同步；同一处冲突没解决的话，下次同步还会停在这里。',
        '确认中止',
        { danger: true }
      );
    } finally {
      activeOperation = '';
    }
    if (!confirmed) {
      settleOperation('未中止 Git 操作。');
      return;
    }
    preConfirmed = true;
  }
  beginOperation('abort', '正在中止当前 Git 操作…');
  try {
    const result = await (preConfirmed
      ? api.abortGitOperation({ confirmed: true, expectedRevision, expectedVaultDir, expectedRecovery })
      : api.abortGitOperation());
    if (result.cancelled) settleOperation('未中止 Git 操作。');
    else if (result.ok === false) throw new Error(result.error || 'Git 操作未能安全中止。');
    else {
      const preserved = Array.isArray(result.preserved) ? result.preserved : [];
      const notes = preserved.filter(item => item.kind === 'history').length;
      const reviews = preserved.filter(item => item.kind === 'review').reduce((sum, item) => sum + (item.count || 0), 0);
      const kept = [
        notes ? `${notes} 个文件的未提交修改已存进「历史与草稿」` : '',
        reviews ? `${reviews} 条复习记录已补回` : ''
      ].filter(Boolean).join('，');
      settleOperation(`Git 操作已中止${kept ? `；${kept}` : ''}。请检查资料库后手动同步。`);
    }
  } catch (error) {
    failOperation(error);
  }
});

document.getElementById('conflict-all-remote')?.addEventListener('click', () => chooseAllConflicts('remote'));
document.getElementById('conflict-all-local')?.addEventListener('click', () => chooseAllConflicts('local'));
resolveButton?.addEventListener('click', async () => {
  if (activeOperation || !conflictsReady()) return;
  const choices = Object.fromEntries(conflictChoices);
  beginOperation('resolve', '正在按选择解决冲突…');
  try {
    const result = await api.resolveGitConflicts(choices);
    if (result.ok === false) throw new Error(result.error || '冲突没有解决。');
    if (result.more) {
      hideConflicts();
      refreshConflicts();
    }
    const preserved = result.preserved || [];
    const notes = preserved.filter(item => item.kind === 'history').length;
    const copies = preserved.filter(item => item.kind === 'file');
    const tail = (notes ? `${notes} 个文件的版本已存进「历史与草稿」。` : '')
      + (copies.length ? `现场副本：${copies.map(item => item.backupPath).join('、')}。` : '');
    settleOperation(result.more
      ? `这一处已经解决；后面的本机提交还有冲突，请继续选。${tail}`
      : `冲突已解决，正在把结果同步上去。${tail}`);
  } catch (error) {
    failOperation(error);
  }
});

async function openLocation(name, operation) {
  if (activeOperation) return;
  beginOperation('open', '正在打开…');
  try {
    await operation();
    settleOperation(name);
  } catch (error) {
    failOperation(error);
  }
}

document.getElementById('open-vault').addEventListener('click', () => openLocation('已打开资料库。', api.openVault));
document.getElementById('open-config').addEventListener('click', () => openLocation('已打开配置目录。', api.openConfigDirectory));
document.getElementById('open-recovery').addEventListener('click', () => openLocation('已打开资料库恢复。', () => api.openRecovery('restore')));

discardButton?.addEventListener('click', () => {
  if (activeOperation || !isDirty()) return;
  for (const name of PLAIN_FIELDS) {
    const input = field(name);
    if (!input) continue;
    if (input.type === 'checkbox') input.checked = Boolean(baselineSettings[name]);
    else input.value = baselineSettings[name] ?? '';
  }
  syncThemeIndicator?.();
  api.previewTheme?.(null)?.catch?.(() => {});
  updateDirtyState();
  revealPathEnds();
  setMessage('已放弃未保存的更改。');
});

reloadButton.addEventListener('click', async () => {
  if (!externalData) return;
  const confirmed = await window.workstationDialog.confirm('载入外部设置？', '本页未保存的更改会被放弃。', '载入设置', { danger: true });
  if (!confirmed || !externalData) return;
  const latest = externalData;
  fill(latest);
  setPhase('clean');
  setMessage('已载入外部设置。');
  refreshGitInfo();
});

window.addEventListener('beforeunload', event => {
  if (!isDirty() && activeOperation !== 'save') return;
  if (window.workstationDialog?.mayLeave(event)) return;
  event.preventDefault();
  event.returnValue = '';
});

const navLinks = [...document.querySelectorAll('[data-settings-nav] a')];
const sections = navLinks.map(link => document.querySelector(link.getAttribute('href'))).filter(Boolean);

function activateSection(id) {
  for (const link of navLinks) {
    const active = link.getAttribute('href') === `#${id}`;
    link.classList.toggle('is-active', active);
    if (active) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}

let navigatingSection = null;
let pinnedSection = null;

function activateVisibleSection() {
  if (navigatingSection || pinnedSection) return;
  const marker = Math.min(window.innerHeight * .24, 180);
  let visible = sections[0];
  for (const section of sections) {
    if (section.getBoundingClientRect().top > marker) break;
    visible = section;
  }
  if (visible) activateSection(visible.id);
}

function activateHashSection() {
  pinnedSection = null;
  navigatingSection = window.location.hash.slice(1) || sections[0]?.id;
  activateSection(navigatingSection);
}

for (const link of navLinks) {
  link.addEventListener('click', () => {
    pinnedSection = null;
    navigatingSection = link.hash.slice(1);
    activateSection(navigatingSection);
  });
}
// Keep the chosen section highlighted while smooth anchor scrolling passes other sections.
activateHashSection();
window.addEventListener('hashchange', activateHashSection);
window.addEventListener('scrollend', () => { navigatingSection = null; });
for (const type of ['wheel', 'touchstart']) {
  window.addEventListener(type, () => { navigatingSection = null; pinnedSection = null; }, { passive: true });
}
window.addEventListener('keydown', event => {
  if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
    navigatingSection = null;
    pinnedSection = null;
  }
  if (event.key?.toLowerCase() === 's' && !event.altKey && !event.shiftKey && !document.querySelector?.('dialog[open]')) {
    const primary = capabilities.isMac ? Boolean(event.metaKey) && !event.ctrlKey : Boolean(event.ctrlKey) && !event.metaKey;
    if (primary) {
      event.preventDefault();
      if (isDirty() && !activeOperation && form.reportValidity?.() !== false) saveSettings();
    }
  }
});
window.addEventListener('scroll', activateVisibleSection, { passive: true });
window.addEventListener('resize', () => { navigatingSection = null; pinnedSection = null; activateVisibleSection(); });

function navigateToSection(section) {
  const target = document.getElementById(section);
  if (!target) return;
  navigatingSection = section;
  pinnedSection = section;
  activateSection(section);
  const reduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  target.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
  target.querySelector?.('h2')?.focus?.({ preventScroll: true });
}

api.onChanged(handleExternalChange);
api.onSyncStatusChanged(renderSyncStatus);
api.onNavigateSection?.(navigateToSection);
load();
