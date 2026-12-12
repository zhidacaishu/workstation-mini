(() => {
  const workspace = document.querySelector('[data-plan-view]');
  if (!workspace) return;
  // 上次用的是列表还是月历由服务端用 cookie 记住（见 calendarRoutes）：
  // 内部服务每次启动换端口，localStorage 按端口隔离，重启后就读不到了。

  let tasks = [];
  let pendingUpdates = 0;
  const dates = new Map();
  window.workstationPlan = {
    refreshTasks,
    beginUpdate: () => { pendingUpdates += 1; },
    endUpdate: () => { pendingUpdates = Math.max(0, pendingUpdates - 1); },
    hasUnsavedChanges: exceptForm => tasks.some(form => form !== exceptForm
      && form.querySelector('[name="due"]').value !== dates.get(form)),
    hasPendingUpdate: () => pendingUpdates > 0 || tasks.some(form => form.dataset.busy === '1'),
    saved(form) {
      if (!dates.has(form)) return;
      dates.set(form, form.querySelector('[name="due"]').value);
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

  function refreshTasks() {
    dates.clear();
    tasks = [...document.querySelectorAll('[data-plan-task]')];
    tasks.forEach(enhanceTask);
  }
  function enhanceTask(form) {
    form.classList.add('is-enhanced');
    const date = form.querySelector('[name="due"]');
    const baseline = date.defaultValue;
    const reschedule = form.querySelector('.plan-task-reschedule');
    const summary = reschedule?.querySelector('summary');
    const revertButton = form.querySelector('[data-task-revert]');
    dates.set(form, baseline);
    const refreshDate = () => {
      const edited = date.value !== dates.get(form);
      form.classList.toggle('is-edited', edited);
      if (summary) summary.textContent = edited ? '待保存' : '改期';
      // 去掉已编辑任务的 name 属性，防止切开另一条待办时被原生手风琴强制折叠丢弃未保存日期。
      if (reschedule) {
        if (edited) reschedule.removeAttribute('name');
        else reschedule.setAttribute('name', 'task-reschedule');
      }
    };
    const revertDate = () => {
      date.value = dates.get(form);
      refreshDate();
    };
    if (revertButton) {
      revertButton.addEventListener('click', () => {
        revertDate();
        if (reschedule?.open) {
          reschedule.open = false;
          summary?.focus();
        } else {
          date.focus();
        }
      });
    }
    if (reschedule && summary) {
      reschedule.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !reschedule.open) return;
        event.preventDefault();
        event.stopPropagation();
        reschedule.open = false;
        summary.focus();
      });
    } else {
      date.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || date.value === dates.get(form)) return;
        event.preventDefault();
        revertDate();
      });
    }
    date.addEventListener('input', refreshDate);
    date.addEventListener('change', refreshDate);
    // 用户可能在defer脚本就绪前已编辑日期，服务端value属性才是已保存的基线。
    refreshDate();
    form.querySelector('[data-task-toggle]').addEventListener('change', () => form.requestSubmit());
  }
  refreshTasks();
})();
