(() => {
  const workspace = document.querySelector('.plan-calendar-layout');
  if (!workspace) return;
  const plan = window.workstationPlan;
  const noteForm = () => workspace.querySelector('[data-calendar-form]');
  const noteDirty = () => {
    const text = noteForm()?.elements.text;
    return Boolean(text && text.value !== text.defaultValue);
  };
  function syncNoteControls() {
    const form = noteForm();
    if (!form) return;
    const dirty = noteDirty();
    const save = form.querySelector('button[type="submit"]');
    const revert = form.querySelector('[data-calendar-revert]');
    if (save) save.disabled = saving || !dirty;
    if (revert) {
      revert.hidden = !dirty || saving;
      revert.disabled = saving;
    }
  }
  let saving = false;
  let editVersion = 0;
  let pending;
  const navigation = window.navigation;
  let renderedEntry = navigation?.currentEntry;
  const currentDateUrl = () => document.querySelector('.plan-view-switch [aria-current="page"]').href;

  async function readCalendar(url, signal) {
    const response = await fetch(url, { cache: 'no-store', signal });
    if (!response.ok) throw new Error('月历读取失败');
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    const parts = {};
    for (const [name, selector] of Object.entries({
      header: '.plan-header', calendar: '.plan-calendar', detail: '.plan-day-detail',
      tasks: '[aria-labelledby="plan-day-tasks-title"]', badge: '[data-nav="plan"]'
    })) {
      parts[name] = page.querySelector(selector);
      if (!parts[name]) throw new Error('月历内容不完整');
    }
    parts.date = parts.calendar.querySelector('[data-calendar-day][aria-current="date"]')?.dataset.calendarDay;
    if (!parts.date || !parts.calendar.querySelector('.calgrid')) throw new Error('月历内容不完整');
    return parts;
  }

  function render(parts, { keepNote = false, keepTasks = false } = {}) {
    const calendar = workspace.querySelector('.plan-calendar');
    const active = document.activeElement;
    const monthButtons = [...document.querySelectorAll('.plan-month-nav a')];
    const monthButtonIndex = monthButtons.indexOf(active);
    const wasInDay = workspace.contains(active);
    const prevMonth = calendar.dataset.month || '';
    const nextMonth = parts.calendar.dataset.month || '';
    const sameMonth = nextMonth === prevMonth;
    const newDay = parts.date;
    const previousDay = calendar.querySelector('[aria-current="date"]')?.dataset.calendarDay;
    const dayChanged = previousDay !== newDay;
    // 通常同月只有两个格子的选中态变化。保留网格、滚动位置和键盘焦点。
    for (const cell of calendar.querySelectorAll('[aria-current="date"], [data-calendar-day="' + newDay + '"]')) {
      const selected = cell.dataset.calendarDay === newDay;
      cell.classList.toggle('is-selected', selected);
      if (selected) cell.setAttribute('aria-current', 'date');
      else cell.removeAttribute('aria-current');
    }
    if (!calendar.isEqualNode(parts.calendar)) {
      const top = calendar.querySelector('.calgrid').scrollTop;
      calendar.replaceWith(parts.calendar);
      const grid = parts.calendar.querySelector('.calgrid');
      if (sameMonth) grid.scrollTop = top;
      else if (grid && prevMonth && nextMonth) {
        // 只有日期格顺着翻月方向轻移，星期表头不动；从半透明接起，不会整块闪白。
        const shift = nextMonth > prevMonth ? 10 : -10;
        window.workstationMotion?.animate?.(grid.querySelector('.calgrid-body'), [
          { opacity: 0.72, transform: `translateX(${shift}px)` }, { opacity: 1, transform: 'none' }
        ]);
      }
    }
    if (sameMonth && dayChanged) {
      const number = workspace.querySelector('[aria-current="date"] .calday-num');
      window.workstationMotion?.pulse?.(number, { scale: 1.09, duration: 180 });
    }
    const header = document.querySelector('.plan-header');
    // 同月切日时标题和月份按钮不动，保留键盘焦点。
    if (sameMonth) {
      const selector = '.plan-view-switch [aria-current="page"]';
      header.querySelector(selector).href = parts.header.querySelector(selector).getAttribute('href');
    }
    if (!header.isEqualNode(parts.header)) header.replaceWith(parts.header);
    const badge = document.querySelector('[data-nav="plan"]');
    if (!badge.isEqualNode(parts.badge)) badge.replaceChildren(...parts.badge.childNodes);
    if (keepNote || keepTasks) {
      if (!keepTasks) {
        workspace.querySelector('[aria-labelledby="plan-day-tasks-title"]')?.replaceWith(parts.tasks);
      }
    } else {
      workspace.querySelector('.plan-day-detail').replaceWith(parts.detail);
      if (dayChanged) {
        window.workstationMotion?.animate?.(parts.detail, [
          { opacity: 0.72, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }
        ], { duration: 150 });
      }
    }
    if (!keepTasks) plan.refreshTasks();
    syncNoteControls();
    if (!active?.isConnected) {
      const target = monthButtonIndex >= 0 ? document.querySelectorAll('.plan-month-nav a')[monthButtonIndex]
        : wasInDay ? workspace.querySelector('[aria-current="date"]') : null;
      target?.focus({ preventScroll: true });
      if (!sameMonth && target?.matches('[data-calendar-day]')) {
        target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant', container: 'nearest' });
      }
    }
  }

  let returningKey = '';
  function returnToRenderedEntry() {
    if (!navigation?.currentEntry || !renderedEntry) return;
    if (navigation.currentEntry.key !== renderedEntry.key) {
      if (returningKey === renderedEntry.key) return;
      returningKey = renderedEntry.key;
      const targetKey = renderedEntry.key;
      navigation.traverseTo(targetKey).finished
        .catch(() => {})
        .finally(() => { if (returningKey === targetKey) returningKey = ''; });
    }
  }

  async function selectDate(url, traversing) {
    if (traversing && returningKey && navigation?.currentEntry?.key === returningKey) {
      renderedEntry = navigation.currentEntry;
      return;
    }
    pending?.abort();
    const request = new AbortController();
    pending = request;
    if (traversing && (navigation?.currentEntry?.key === renderedEntry.key
      || url.split('#')[0] === renderedEntry.url.split('#')[0])) {
      renderedEntry = navigation.currentEntry;
      return;
    }
    if (!traversing && url === currentDateUrl()) {
      returnToRenderedEntry();
      return;
    }
    const revision = editVersion;
    try {
      if (saving || plan.hasPendingUpdate()) throw new Error('正在保存，请稍后切换日期。');
      const parts = await readCalendar(url, request.signal);
      if (request.signal.aborted) return;
      // “今天”和月份链接由服务端按本机日期解析，同一天的不同地址也不应丢弃输入。
      if (parts.date === workspace.querySelector('[aria-current="date"]').dataset.calendarDay
        && parts.calendar.dataset.month === workspace.querySelector('.plan-calendar').dataset.month) {
        if (traversing) renderedEntry = navigation.currentEntry;
        else returnToRenderedEntry();
        return;
      }
      if (editVersion !== revision || saving || plan.hasPendingUpdate()) throw new Error('当天内容有新修改，已保留在当前日期。');
      if (noteDirty() || plan.hasUnsavedChanges()) {
        const leave = await window.workstationDialog.confirm('放弃未保存的修改？', '切换日期将放弃当天未保存的备注或待办改期。', '切换日期', { danger: true });
        if (request.signal.aborted) return;
        if (!leave) { returnToRenderedEntry(); return; }
      }
      render(parts);
      if (!traversing && url !== location.href) history.pushState(null, '', url);
      renderedEntry = navigation.currentEntry;
      window.workstationNavigation?.remember();
    } catch (error) {
      if (request.signal.aborted) return;
      returnToRenderedEntry();
      window.workstationUI.notify(error.message, { type: 'error' });
    }
  }

  document.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest('[data-calendar-day], .plan-month-nav a[href], .plan-view-switch [aria-current="page"]');
    if (!link || !renderedEntry) return;
    event.preventDefault();
    selectDate(link.href, false);
  });
  window.addEventListener('popstate', () => {
    if (renderedEntry) selectDate(location.href, true);
  });
  window.addEventListener('pagehide', () => pending?.abort());

  workspace.addEventListener('input', event => {
    editVersion++;
    if (event.target.matches('#calendar-note')) {
      noteForm().querySelector('[data-calendar-status]').textContent = noteDirty() ? '有未保存的更改' : '';
      syncNoteControls();
    }
  });
  workspace.addEventListener('click', event => {
    const revert = event.target?.closest?.('[data-calendar-revert]');
    if (!revert || saving) return;
    const form = noteForm();
    if (!form) return;
    form.elements.text.value = form.elements.text.defaultValue;
    form.querySelector('[data-calendar-status]').textContent = '';
    editVersion++;
    syncNoteControls();
    form.elements.text.focus();
  });
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || window.workstationUI?.hasOpenDialog?.()) return;
    if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
      && event.target === noteForm()?.elements.text && !saving && noteDirty()) {
      event.preventDefault();
      noteForm().querySelector('[data-calendar-revert]').click();
      return;
    }
    if (!window.workstationUI?.isExactPrimaryShortcut?.(event, 's')) return;
    const form = noteForm();
    if (!form || (!noteDirty() && document.activeElement !== form.elements.text)) return;
    event.preventDefault();
    if (!saving && noteDirty()) form.requestSubmit();
  });
  workspace.addEventListener('submit', () => { editVersion++; }, true);
  const currentDay = () => workspace.querySelector('[aria-current="date"]')?.dataset.calendarDay || '';
  window.workstationCalendar = {
    hasUnsavedChanges: () => saving || noteDirty(),
    currentDate: currentDay,
    currentEditVersion: () => editVersion,
    refreshAfterTask: async ({ expectedDate, expectedEditVersion, exceptForm } = {}) => {
      const beforeDate = expectedDate || currentDay();
      const beforeVersion = expectedEditVersion ?? editVersion;
      const parts = await readCalendar(currentDateUrl());
      if (beforeDate && currentDay() !== beforeDate) {
        return { staleDate: true, preservedEdits: true };
      }
      const keepNote = saving || noteDirty() || editVersion !== beforeVersion;
      const keepTasks = plan.hasUnsavedChanges(exceptForm);
      render(parts, { keepNote, keepTasks });
      return { staleDate: false, preservedEdits: keepNote || keepTasks };
    }
  };

  workspace.addEventListener('submit', async event => {
    const form = event.target;
    if (!form.matches('[data-calendar-form]')) return;
    event.preventDefault();
    if (saving || plan.hasPendingUpdate()) return;
    const status = form.querySelector('[data-calendar-status]');
    if (plan.hasUnsavedChanges()) {
      status.textContent = '请先还原待办的日期，再保存备注。';
      return;
    }
    const taskSection = workspace.querySelector('[aria-labelledby="plan-day-tasks-title"]');
    const text = form.elements.text;
    const submitted = text.value;
    const save = form.querySelector('button[type="submit"]');
    taskSection.inert = true;
    saving = true;
    syncNoteControls();
    status.textContent = '正在保存…';
    try {
      const result = await window.workstationUI.requestJson(form.action, {
        method: 'POST', body: new URLSearchParams(new FormData(form))
      });
      form.elements.expectedHash.value = result.hash;
      text.defaultValue = submitted;
      workspace.querySelector('[data-calendar-note-link]').hidden = !result.hash;
      try {
        render(await readCalendar(currentDateUrl()), { keepNote: true });
      } catch {
        status.textContent = '备注已保存，事项未能刷新。请重新打开月历。';
        return;
      }
      status.textContent = noteDirty() ? '已保存；还有未保存的更改' : result.hash ? '已保存' : '已清空';
    } catch (error) {
      status.textContent = '保存失败：' + error.message;
    } finally {
      taskSection.inert = false;
      saving = false;
      syncNoteControls();
    }
  });
  syncNoteControls();
  window.addEventListener('beforeunload', event => {
    if (!saving && !noteDirty()) return;
    if (window.workstationDialog?.mayLeave(event)) return;
    event.preventDefault();
    event.returnValue = '';
  });
})();
