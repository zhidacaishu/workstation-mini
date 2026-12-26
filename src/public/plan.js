(() => {
  const workspace = document.querySelector('[data-plan-view]');
  if (!workspace) return;
  // 上次用的是列表还是月历由服务端用 cookie 记住（见 calendarRoutes）：
  // 内部服务每次启动换端口，localStorage 按端口隔离，重启后就读不到了。

  let pendingUpdates = 0;
  const dates = new Map();
  window.workstationPlan = {
    refreshTasks,
    beginUpdate: () => { pendingUpdates += 1; },
    endUpdate: () => { pendingUpdates = Math.max(0, pendingUpdates - 1); },
    hasUnsavedChanges(exceptForm) {
      for (const [form, { date, baseline }] of dates) {
        if (form !== exceptForm && date.value !== baseline) return true;
      }
      return false;
    },
    revertOtherChanges(exceptForm) {
      for (const [form, entry] of dates) {
        if (form === exceptForm || entry.date.value === entry.baseline) continue;
        entry.date.value = entry.baseline;
        const panel = form.querySelector('.plan-task-reschedule');
        if (panel) panel.open = false;
        refreshDate(form, entry);
      }
    },
    hasPendingUpdate() {
      if (pendingUpdates > 0) return true;
      for (const form of dates.keys()) if (form.dataset.busy === '1') return true;
      return false;
    },
    saved(form) {
      const entry = dates.get(form);
      if (!entry) return;
      entry.baseline = entry.date.value;
      entry.date.defaultValue = entry.baseline;
      form.classList.remove('is-edited');
      form.dataset.busy = '0';
      const reschedule = form.querySelector('.plan-task-reschedule');
      if (reschedule?.open) reschedule.open = false;
    }
  };
  window.addEventListener('beforeunload', event => {
    if (!window.workstationPlan.hasUnsavedChanges() && !window.workstationPlan.hasPendingUpdate()) return;
    if (window.workstationDialog?.mayLeave(event)) return;
    event.preventDefault();
    event.returnValue = '';
  });

  // 只有月历有改期弹层。列表的点击和焦点切换无需逐行查询所有表单。
  if (workspace.dataset.planView === 'calendar') {
    const closeReschedules = event => {
      if (document.querySelector('.message-dialog[open]')) return;
      for (const panel of workspace.querySelectorAll('.plan-task-reschedule[open]')) {
        if (!panel.contains(event.target) && !panel.closest('[data-plan-task]')?.classList.contains('is-edited')) {
          panel.open = false;
        }
      }
    };
    document.addEventListener('click', closeReschedules);
    document.addEventListener('focusin', closeReschedules);
  }

  function refreshDate(form, entry) {
    const edited = entry.date.value !== entry.baseline;
    form.classList.toggle('is-edited', edited);
    const panel = form.querySelector('.plan-task-reschedule');
    if (!panel) return;
    const summary = panel.querySelector('summary');
    const label = edited ? '待保存' : '改期';
    if (summary.textContent !== label) summary.textContent = label;
    // 已编辑的日期不能被原生手风琴折叠。
    if (edited) panel.removeAttribute('name');
    else panel.setAttribute('name', 'task-reschedule');
  }

  function refreshTasks() {
    dates.clear();
    for (const form of workspace.querySelectorAll('[data-plan-task]')) {
      form.classList.add('is-enhanced');
      const date = form.querySelector('[name="due"]');
      // defer 脚本就绪前用户可能已经改过日期，仍以服务端的 value 属性为基线。
      const entry = { date, baseline: date.defaultValue };
      dates.set(form, entry);
      refreshDate(form, entry);
    }
  }

  // 月历切换时替换的是表单，外层工作区不变。委托到工作区只需绑定一次。
  function onEdit(event) {
    const field = event.target;
    const form = field.form;
    const entry = dates.get(form);
    if (!entry) return;
    if (field === entry.date) refreshDate(form, entry);
    else if (event.type === 'change' && field.matches('[data-task-toggle]')) form.requestSubmit();
  }
  workspace.addEventListener('input', onEdit);
  workspace.addEventListener('change', onEdit);
  workspace.addEventListener('click', event => {
    const form = event.target.closest('[data-task-revert]')?.form;
    const entry = dates.get(form);
    if (!entry) return;
    entry.date.value = entry.baseline;
    refreshDate(form, entry);
    const panel = form.querySelector('.plan-task-reschedule');
    if (panel?.open) {
      panel.open = false;
      panel.querySelector('summary').focus();
    } else entry.date.focus();
  });
  workspace.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const panel = event.target.closest('.plan-task-reschedule');
    if (panel?.open) {
      event.preventDefault();
      event.stopPropagation();
      panel.open = false;
      panel.querySelector('summary').focus();
      return;
    }
    const form = event.target.form;
    const entry = dates.get(form);
    if (panel || !entry || event.target !== entry.date || entry.date.value === entry.baseline) return;
    event.preventDefault();
    entry.date.value = entry.baseline;
    refreshDate(form, entry);
  });
  refreshTasks();
})();
