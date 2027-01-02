(() => {
  let sequence = 0;
  function ask({ message, detail, buttons, defaultId = 0, cancelId = 0, primaryId, dangerId }) {
    if (document.querySelector('.message-dialog[open]')) return Promise.resolve(cancelId);
    const previousFocus = document.activeElement;
    const highlightedId = primaryId ?? (dangerId === undefined ? defaultId : -1);
    const dialog = document.createElement('dialog');
    dialog.className = 'message-dialog';
    dialog.setAttribute('role', 'alertdialog');
    // 上一个确认框退场时，下一个可能已经打开，标题和说明的 id 不能重复。
    sequence += 1;
    dialog.setAttribute('aria-labelledby', `message-heading-${sequence}`);
    const copy = document.createElement('div');
    copy.className = 'message-copy';
    const heading = document.createElement('h2');
    heading.id = `message-heading-${sequence}`;
    heading.textContent = message;
    copy.append(heading);
    if (detail) {
      const description = document.createElement('p');
      description.id = `message-detail-${sequence}`;
      description.textContent = detail;
      dialog.setAttribute('aria-describedby', description.id);
      copy.append(description);
    }
    const actions = document.createElement('div');
    actions.className = 'message-actions';
    buttons.forEach((label, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.autofocus = index === defaultId;
      button.classList.toggle('is-danger', index === dangerId);
      button.classList.toggle('is-primary', index === highlightedId && index !== dangerId);
      button.addEventListener('click', () => dialog.close(String(index)));
      actions.append(button);
    });
    dialog.append(copy, actions);
    document.body.append(dialog);
    const answer = new Promise(resolve => dialog.addEventListener('close', () => {
      const choice = dialog.returnValue;
      (window.workstationMotion?.removeAfterExit || (element => element.remove()))(dialog);
      // close 事件延后派发；用户可能已经点中了另一个输入框。
      if (document.activeElement === document.body && previousFocus !== document.body && previousFocus?.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
      resolve(choice === '' ? cancelId : Number(choice));
    }, { once: true }));
    dialog.showModal();
    return answer;
  }

  const unloadAnswers = new WeakMap();
  function mayLeave(event) {
    // 主进程也会用合成事件查询脏状态；只有真正离开页面时才在这里询问。
    if (event.type !== 'beforeunload' || !event.isTrusted) return false;
    if (!unloadAnswers.has(event)) {
      const desktop = window.workstationDesktop || window.workstationSettings;
      unloadAnswers.set(event, desktop?.confirmLeave?.() === true);
    }
    return unloadAnswers.get(event);
  }

  window.workstationDialog = {
    ask,
    mayLeave,
    alert: async (message, detail, action = '好') => {
      await ask({
        message,
        detail,
        buttons: [action],
        defaultId: 0,
        cancelId: 0
      });
    },
    confirm: async (message, detail, action, options = {}) =>
      await ask({
        message,
        detail,
        buttons: ['取消', action],
        primaryId: options.danger ? undefined : 1,
        dangerId: options.danger ? 1 : undefined
      }) === 1
  };
})();
