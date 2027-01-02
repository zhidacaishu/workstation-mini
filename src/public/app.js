(() => {
  async function parseResponse(response) {
    if (typeof response.text === 'function') {
      const text = await response.text();
      if (!text) return {};
      try {
        return JSON.parse(text);
      } catch {
        return { message: response.ok ? '' : text.trim() };
      }
    }
    if (typeof response.json === 'function') {
      try {
        return await response.json();
      } catch {
        return {};
      }
    }
    return {};
  }

  async function requestJson(url, options = {}) {
    const { json, fallbackMessage, ...requestOptions } = options;
    const headers = { Accept: 'application/json', ...(requestOptions.headers || {}) };
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      requestOptions.body = JSON.stringify(json);
    }

    const response = await fetch(url, { ...requestOptions, headers });
    const payload = await parseResponse(response);
    if (!response.ok) {
      const error = new Error(payload.message || fallbackMessage || `请求失败（${response.status}）`);
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return payload;
  }

  const FLASH_KEY = 'workstation-flash';

  function flash(payload) {
    if (!payload) return;
    try {
      window.sessionStorage?.setItem?.(FLASH_KEY, JSON.stringify(payload));
    } catch {}
  }

  function consumeFlash() {
    try {
      const raw = window.sessionStorage?.getItem?.(FLASH_KEY);
      if (!raw) return null;
      window.sessionStorage.removeItem(FLASH_KEY);
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function notify(message, { type = 'success', timeout, action, onClose } = {}) {
    const region = document.getElementById('toast-region');
    if (!region || !message) return () => {};

    const toast = document.createElement('div');
    toast.className = `toast is-${type}`;
    if (type === 'error') toast.setAttribute('role', 'alert');

    const text = document.createElement('p');
    text.textContent = message;
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'toast-close';
    closeButton.setAttribute('aria-label', '关闭通知');
    closeButton.textContent = '×';

    const hasAction = Boolean(action && action.label && typeof action.onClick === 'function');
    let actionButton = null;
    if (hasAction) {
      toast.classList.add('has-action');
      actionButton = document.createElement('button');
      actionButton.type = 'button';
      actionButton.className = 'toast-action';
      actionButton.textContent = action.label;
      toast.append(text, actionButton, closeButton);
    } else {
      toast.append(text, closeButton);
    }

    // 通知从底部进出：其余通知平滑让位或补位，不会突然跳一格。
    const moveOthers = change => {
      const others = [...(region.children || [])].filter(node => node !== toast);
      const motion = window.workstationMotion;
      if (motion?.flip && others.length) motion.flip(others, change, { duration: motion.DUR?.base || 210 });
      else change();
    };
    moveOthers(() => region.append(toast));

    const delay = timeout === undefined ? (type === 'error' ? 8000 : hasAction ? 6500 : 4200) : timeout;
    let timer = 0;
    let remaining = delay;
    let startedAt = 0;
    let hovered = false;
    let focused = false;
    let closed = false;

    const remove = () => moveOthers(() => toast.remove());

    const close = () => {
      if (closed) return;
      closed = true;
      onClose?.();
      if (timer) window.clearTimeout(timer);
      timer = 0;
      const motion = window.workstationMotion;
      const anim = motion?.exit?.(toast, { y: 6, scale: 0.97 });
      if (anim?.finished) {
        toast.style.pointerEvents = 'none';
        anim.finished.then(remove, remove);
      } else {
        remove();
      }
    };

    const startTimer = () => {
      if (closed || hovered || focused || timer || remaining <= 0) return;
      startedAt = Date.now();
      timer = window.setTimeout(close, remaining);
    };
    const pauseTimer = () => {
      if (!timer) return;
      window.clearTimeout(timer);
      timer = 0;
      remaining = Math.max(400, remaining - (Date.now() - startedAt));
    };

    if (actionButton) {
      let acting = false;
      actionButton.addEventListener('click', async () => {
        if (acting || closed) return;
        acting = true;
        actionButton.disabled = true;
        pauseTimer();
        let keepOpen = false;
        try {
          keepOpen = (await action.onClick()) === false;
        } finally {
          if (keepOpen && !closed) {
            acting = false;
            actionButton.disabled = false;
            startTimer();
          } else {
            close();
          }
        }
      });
    }
    closeButton.addEventListener('click', close);
    toast.addEventListener?.('mouseenter', () => { hovered = true; pauseTimer(); });
    toast.addEventListener?.('mouseleave', () => { hovered = false; startTimer(); });
    toast.addEventListener?.('focusin', () => { focused = true; pauseTimer(); });
    toast.addEventListener?.('focusout', event => {
      if (event?.relatedTarget && toast.contains?.(event.relatedTarget)) return;
      focused = false;
      startTimer();
    });
    startTimer();
    return close;
  }

  function hasOpenDialog() {
    return Boolean(document.querySelector('dialog[open]'));
  }

  function isInteractiveTarget(target) {
    const element = target?.nodeType === 3 ? target.parentElement : target;
    if (!element) return false;
    const interactiveSelector = [
      'a[href]', 'button', 'input', 'textarea', 'select', 'summary', 'audio', 'video',
      '[contenteditable="true"]', '[role="button"]', '[role="link"]',
      '[role="checkbox"]', '[role="radio"]', '[role="switch"]',
      '[role="slider"]', '[role="tab"]', '[role="menuitem"]'
    ].join(',');
    return Boolean(element.closest?.(interactiveSelector));
  }

  /**
   * 主修饰键必须分平台，不能「Ctrl 或 Cmd 都认」。
   *
   * macOS 的文本域实现了一整套系统级的 emacs 绑定，其中 Ctrl+K 就是「删到行尾」。
   * 认了 Ctrl 就等于在编辑器里把这个键抢走 —— 用户想删到行尾，结果弹出一个模态
   * 命令面板，而 preventDefault 又把原生行为也吃掉了。反过来在 Windows/Linux 上
   * Meta 是系统键（开始菜单 / Super），同样不该被页面接管。
   *
   * 平台由服务端渲染进 body 的 data-primary-modifier —— HTTP 服务就在 Electron
   * 主进程里，那边的 process.platform 就是用户所在的平台，比嗅探 userAgent 可靠。
   * 读不到时按 control 处理：这是保守方向，Windows/Linux 上照常可用，
   * 而 macOS 顶多是 Cmd+K 不响应，不会去抢系统快捷键。
   */
  const primaryModifier = document.body?.dataset?.primaryModifier === 'meta' ? 'meta' : 'control';

  function isExactPrimaryShortcut(event, key) {
    if (event.key?.toLowerCase() !== key.toLowerCase()) return false;
    if (event.altKey || event.shiftKey) return false;
    return primaryModifier === 'meta'
      ? Boolean(event.metaKey) && !event.ctrlKey
      : Boolean(event.ctrlKey) && !event.metaKey;
  }

  function hasUnsavedWork({ ignoreQuickAdd = false } = {}) {
    if (document.querySelector?.('[data-editor-form], [data-card-editor], #reviewer:not([hidden])')) return true;
    if (window.workstationCalendar?.hasUnsavedChanges?.()) return true;
    if (window.workstationPlan?.hasUnsavedChanges?.() || window.workstationPlan?.hasPendingUpdate?.()) return true;
    return !ignoreQuickAdd && Boolean(window.workstationTasks?.hasQuickDraft?.());
  }

  window.workstationUI = {
    requestJson,
    notify,
    flash,
    hasUnsavedWork,
    hasOpenDialog,
    isInteractiveTarget,
    isExactPrimaryShortcut
  };

  // 关闭函数本身就是这次操作的唯一标识。通知关闭时立即释放关联的节点和回调，
  // 过期的撤销按钮也不能影响同一条目后续的操作。
  function notifyUndo(active, key, message, undo) {
    const close = notify(message, {
      onClose: () => {
        if (active.get(key) === close) active.delete(key);
      },
      action: {
        label: '撤销',
        onClick: () => {
          if (active.get(key) === close) return undo();
        }
      }
    });
    active.set(key, close);
  }

  const boardToastClose = new Map();

  async function updateBoardStatus(select, { targetStatus, expectedHash: explicitHash, restoreFocus = true, isUndo = false } = {}) {
    const form = select.form;
    const card = form?.closest('[data-board-card]');
    const board = form?.closest('[data-board]');
    if (!form || !card || !board) {
      form?.requestSubmit();
      return;
    }

    const oldStatus = card.dataset.status;
    const newStatus = targetStatus !== undefined ? targetStatus : select.value;
    const data = Object.fromEntries(new FormData(form));
    const entityKey = card.dataset.path || data.path || '';
    if (explicitHash && card.dataset.hash && card.dataset.hash !== explicitHash) return;
    if (!oldStatus || oldStatus === newStatus) return;
    select.value = newStatus;
    data.status = newStatus;
    if (explicitHash) data.expectedHash = explicitHash;

    const sourceColumn = card.closest('[data-board-column]');
    const targetColumn = [...board.querySelectorAll('[data-board-column]')]
      .find(column => column.dataset.status === newStatus);
    if (!targetColumn) {
      select.value = oldStatus;
      notify('找不到目标状态列。', { type: 'error' });
      return;
    }

    const updateColumn = column => {
      if (!column) return;
      const items = column.querySelector('[data-board-items]');
      const count = items?.querySelectorAll('[data-board-card]').length || 0;
      const counter = column.querySelector('[data-column-count]');
      if (counter && counter.textContent !== String(count)) {
        counter.textContent = String(count);
        window.workstationMotion?.pulse?.(counter, { scale: 1.08 });
      }
    };

    card.classList.add('is-pending');
    card.setAttribute('aria-busy', 'true');
    select.disabled = true;

    try {
      const result = await requestJson(form.action, {
        method: 'POST',
        json: data,
        fallbackMessage: '状态更新失败'
      });
      const targetItems = targetColumn.querySelector('[data-board-items]');
      if (!targetItems || result.status !== newStatus) throw new Error('服务器没有确认新的状态。');
      boardToastClose.get(entityKey)?.();
      card.dataset.status = newStatus;
      if (result.hash) {
        card.dataset.hash = result.hash;
        const expectedHash = form.querySelector('[name=expectedHash]');
        if (expectedHash) expectedHash.value = result.hash;
      }
      const active = newStatus !== 'done' && newStatus !== 'abandoned';
      const deadline = card.querySelector('[data-board-deadline]');
      if (deadline) {
        deadline.textContent = active ? deadline.dataset.activeLabel : deadline.dataset.inactiveLabel;
        deadline.classList.toggle('is-overdue', active && deadline.dataset.deadlineState === 'overdue');
        deadline.classList.toggle('is-today', active && deadline.dataset.deadlineState === 'today');
      }
      const resultLine = card.querySelector('[data-board-result]');
      const nextLine = card.querySelector('[data-board-next]');
      const showResult = newStatus === 'done' && Boolean(resultLine);
      const affectedCards = [
        ...(sourceColumn?.querySelectorAll?.('[data-board-card]') || []),
        ...(targetColumn?.querySelectorAll?.('[data-board-card]') || [])
      ];
      // 每一栏按路径排序（db.js 的 listItems）：直接放到刷新后的位置，撤销时也就回到原处。
      const following = [...targetItems.querySelectorAll('[data-board-card]')]
        .find(other => other.dataset.path > card.dataset.path);
      const moveCard = () => {
        if (resultLine) resultLine.hidden = !showResult;
        if (nextLine) nextLine.hidden = showResult;
        if (following) following.before(card);
        else targetItems.append(card);
        updateColumn(sourceColumn);
        updateColumn(targetColumn);
      };
      if (window.workstationMotion?.flip) {
        window.workstationMotion.flip(affectedCards, moveCard, { liftElement: card });
      } else {
        moveCard();
      }
      const label = select.selectedOptions[0]?.textContent || newStatus;
      if (isUndo) {
        notify(`已移回「${label}」`);
      } else {
        const undoHash = result.hash || '';
        notifyUndo(boardToastClose, entityKey, `已移到「${label}」`, async () => {
          if (!card.isConnected || select.disabled) return;
          await updateBoardStatus(select, {
            targetStatus: oldStatus,
            expectedHash: undoHash,
            restoreFocus: false,
            isUndo: true
          });
        });
      }
    } catch (error) {
      select.value = oldStatus;
      notify(error.status === 409
        ? (isUndo ? '条目已在别处修改，无法自动撤销。' : '条目已在别处修改，请刷新页面后重试。卡片没有移动。')
        : `状态更新失败：${error.message}`, { type: 'error' });
    } finally {
      card.classList.remove('is-pending');
      card.removeAttribute('aria-busy');
      select.disabled = false;
      // 提交是因为焦点离开了下拉框：不把焦点拽回来。
      const active = document.activeElement;
      if (restoreFocus && (!active || active === document.body || active === select || card.contains(active))) select.focus();
    }
  }

  // 下拉框选中即提交。但用键盘的方向键浏览选项时，每按一下就会触发一次 change：
  // 看板上按两下 ↓，项目状态就被连写两次；筛选按一下就跳页，键盘用户选不到后面的项。
  // 所以方向键带来的改动先等一等：停下来 1.2 秒、按回车，或者离开下拉框时才提交。
  const keyboardSelects = new WeakMap();
  const KEYBOARD_SETTLE_MS = 1200;
  function commitAutoSubmit(select, { restoreFocus = true } = {}) {
    const pending = keyboardSelects.get(select);
    if (pending) clearTimeout(pending.timer);
    keyboardSelects.delete(select);
    if (select.form?.matches('.statusform') && select.closest('[data-board]')) {
      updateBoardStatus(select, { restoreFocus });
      return;
    }
    select.form?.requestSubmit();
  }
  document.addEventListener('keydown', event => {
    const select = event.target?.closest?.('[data-auto-submit]');
    if (!select) return;
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
      const pending = keyboardSelects.get(select) || { dirty: false, timer: 0 };
      keyboardSelects.set(select, pending);
    } else if (event.key === 'Enter' && keyboardSelects.get(select)?.dirty) {
      event.preventDefault();
      commitAutoSubmit(select);
    }
  }, true);
  document.addEventListener('change', event => {
    const select = event.target.closest('[data-auto-submit]');
    if (!select) return;
    const pending = keyboardSelects.get(select);
    if (!pending) {
      commitAutoSubmit(select);
      return;
    }
    pending.dirty = true;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => commitAutoSubmit(select, { restoreFocus: document.activeElement === select }), KEYBOARD_SETTLE_MS);
  });
  document.addEventListener('focusout', event => {
    const select = event.target?.closest?.('[data-auto-submit]');
    const pending = select && keyboardSelects.get(select);
    if (!pending) return;
    if (pending.dirty) commitAutoSubmit(select, { restoreFocus: false });
    else keyboardSelects.delete(select);
  });

  // 更多操作是弹出菜单，和长期展开的帮助内容区别处理。
  function closeNoteMenus(target) {
    if (document.querySelector('.message-dialog[open]')) return;
    for (const menu of document.querySelectorAll('.note-more[open]')) {
      if (!menu.contains(target)) menu.open = false;
    }
  }

  if (document.querySelector('.note-more')) {
    document.addEventListener('click', event => closeNoteMenus(event.target));
    document.addEventListener('focusin', event => closeNoteMenus(event.target));
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing || hasOpenDialog()) return;
      const menu = document.querySelector('.note-more[open]');
      if (!menu) return;
      menu.open = false;
      menu.querySelector('summary')?.focus();
      event.preventDefault();
    });
  }

  function bindEditorSave(form, save) {
    let submitted;
    form.addEventListener('submit', event => {
      submitted = save(event);
      return submitted;
    });
    window.workstationSaveForSessionEnd = () => {
      submitted = null;
      form.requestSubmit();
      return submitted || false;
    };
  }

  function formEntries(source) {
    const entries = [];
    for (const [name, value] of source) entries.push([String(name), String(value)]);
    return entries;
  }

  function setFormEntry(entries, name, value) {
    const text = String(value);
    let updated = false;
    const next = [];
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i][0] === name) {
        if (!updated) {
          next.push([name, text]);
          updated = true;
        }
      } else {
        next.push(entries[i]);
      }
    }
    if (!updated) next.push([name, text]);
    return next;
  }

  // 直接逐项比对 FormData，避免长笔记每次按键都经 URLSearchParams 做全量 UTF-8 百分号编码。
  function isFormDirty(form, baseline) {
    let i = 0;
    for (const [name, value] of new FormData(form)) {
      if (i >= baseline.length || baseline[i][0] !== String(name) || baseline[i][1] !== String(value)) {
        return true;
      }
      i += 1;
    }
    return i !== baseline.length;
  }

  const cardEditor = document.querySelector('[data-card-editor]');
  if (cardEditor) {
    const initial = formEntries(new FormData(cardEditor));
    const errorMessage = cardEditor.querySelector('[data-card-error]');
    const cardStatus = document.querySelector('[data-card-status]');
    const cardSaveButton = document.querySelector('button[type="submit"][form="card-edit-form"]');
    let saving = false;
    let saved = false;
    const renderCardState = (state, text) => {
      if (!cardStatus) return;
      const nextClass = `editor-status${state === 'dirty' ? ' is-dirty' : ''}${state === 'error' ? ' is-error' : ''}`;
      if (cardStatus.className !== nextClass) cardStatus.className = nextClass;
      cardStatus.title = state === 'error' ? text : '';
      if (cardStatus.textContent !== text) cardStatus.textContent = text;
    };
    const refreshCardState = () => {
      if (saving) return;
      const dirty = isFormDirty(cardEditor, initial);
      renderCardState(dirty ? 'dirty' : 'clean', dirty ? '有未保存的更改' : '所有更改均已保存');
    };
    cardEditor.addEventListener('input', refreshCardState);
    cardEditor.addEventListener('change', refreshCardState);
    refreshCardState();
    bindEditorSave(cardEditor, async event => {
      event.preventDefault();
      if (saving) return;
      const body = new URLSearchParams(new FormData(cardEditor));
      const submitter = event.submitter || cardSaveButton;
      saving = true;
      cardEditor.inert = true;
      if (submitter) {
        submitter.disabled = true;
        submitter.setAttribute('aria-busy', 'true');
      }
      errorMessage.hidden = true;
      renderCardState('saving', '正在保存…');
      try {
        const result = await requestJson(cardEditor.action, { method: 'POST', body });
        saved = true;
        renderCardState('clean', '已保存，正在返回…');
        window.location.assign(result.redirect);
        return true;
      } catch (error) {
        saved = false;
        errorMessage.textContent = '保存失败：' + error.message;
        errorMessage.hidden = false;
        renderCardState('error', '保存失败');
        window.workstationMotion?.nudge?.(errorMessage);
      } finally {
        if (!saved) {
          saving = false;
          cardEditor.inert = false;
          if (submitter) {
            submitter.disabled = false;
            submitter.removeAttribute('aria-busy');
          }
        }
      }
    });
    document.addEventListener('keydown', event => {
      if (!isExactPrimaryShortcut(event, 's') || hasOpenDialog()) return;
      event.preventDefault();
      if (!saving) cardEditor.requestSubmit();
    });
    window.addEventListener('beforeunload', event => {
      if (saved || (!saving && !isFormDirty(cardEditor, initial))) return;
      if (window.workstationDialog?.mayLeave(event)) return;
      event.preventDefault();
      event.returnValue = '';
    });
  }

  const approvedForms = new WeakSet();
  document.addEventListener('submit', async event => {
    const form = event.target;
    if (!form.matches('[data-confirm], [data-confirm-delete]') || approvedForms.has(form) || event.defaultPrevented) return;
    event.preventDefault();
    const action = event.submitter?.textContent.trim() || '确认';
    const detail = form.dataset.confirm || '删除前会保存本地版本，可在「历史与草稿」恢复。';
    const danger = form.matches('[data-confirm-delete], [data-confirm-danger]');
    if (!await window.workstationDialog.confirm(action + '？', detail, action, { danger }) || !form.isConnected) return;
    approvedForms.add(form);
    try { form.requestSubmit(event.submitter || undefined); }
    finally { approvedForms.delete(form); }
  });

  document.querySelector('[data-go-back]')?.addEventListener('click', () => {
    if (window.history.length > 1) window.history.back();
    else window.location.href = '/';
  });

  const editorForm = document.querySelector('[data-editor-form]');
  if (editorForm) {
    const status = editorForm.querySelector('[data-editor-status]');
    const saveButton = editorForm.querySelector('[data-editor-save]');
    const isNewInput = editorForm.querySelector('[name="isNew"]');
    // 恢复页的基线也是载入时的内容：没改就能离开。「恢复内容尚未保存」只是提示，
    // 不当成未保存的更改去拦截离开和退出。
    let baseline = formEntries(new FormData(editorForm));
    const recovered = editorForm.dataset?.recovered === '1';
    let saving = false;
    let navigating = false;

    const renderEditorState = (state, message) => {
      if (!status) return;
      const nextClass = `editor-status${state === 'dirty' ? ' is-dirty' : ''}${state === 'error' ? ' is-error' : ''}`;
      if (status.className !== nextClass) status.className = nextClass;
      status.title = state === 'error' ? message : '';
      if (status.textContent !== message) status.textContent = message;
    };
    const refreshEditorState = () => {
      if (saving) return;
      const dirty = isFormDirty(editorForm, baseline);
      const newNote = isNewInput?.value === '1';
      const cleanMessage = recovered ? '已载入恢复内容，保存后才会写入笔记' : newNote ? '新笔记尚未保存' : '所有更改均已保存';
      renderEditorState(dirty ? 'dirty' : 'clean', dirty ? '有未保存的更改' : cleanMessage);
    };

    editorForm.noValidate = true;
    editorForm.addEventListener('input', refreshEditorState);
    editorForm.addEventListener('change', refreshEditorState);
    bindEditorSave(editorForm, async event => {
      event.preventDefault();
      if (saving) return;
      const pathInput = editorForm.querySelector('[name="path"]');
      if (pathInput && !String(pathInput.value || '').trim()) {
        const titleInput = editorForm.querySelector('[data-note-title]');
        renderEditorState('error', titleInput ? '请先填写标题或保存路径' : '请先填写保存路径');
        window.workstationMotion?.nudge?.(status);
        (titleInput || pathInput).focus();
        return false;
      }
      saving = true;
      saveButton.disabled = true;
      saveButton.setAttribute('aria-busy', 'true');
      const pathWasReadOnly = Boolean(pathInput?.readOnly);
      let lockPath = false;
      if (pathInput) pathInput.readOnly = true;

      try {
        renderEditorState('saving', '正在保存…');
        const submitted = new FormData(editorForm);
        const response = await fetch(editorForm.action, {
          method: 'POST',
          headers: { Accept: 'application/json' },
          body: new URLSearchParams(submitted)
        });
        const payload = await parseResponse(response);
        if (!response.ok) {
          throw Object.assign(new Error(payload.message || `保存失败（${response.status}）`), { status: response.status });
        }
        const expectedHash = editorForm.querySelector('[name="expectedHash"]');
        const isNew = editorForm.querySelector('[name="isNew"]');
        const autoPath = editorForm.querySelector('[name="autoPath"]');
        const submittedPath = String(submitted.get('path') || '');
        // 服务端可能补了 .md、或因为重名换成了「标题 2」：路径框跟着改成真正保存的位置，
        // 后面继续编辑、再次保存都落在同一个文件上。
        const savedPath = payload.path || submittedPath;
        // 新笔记第一次保存之后，路径就固定在实际保存的位置，后面的保存都是修改这篇。
        const wasNew = isNew?.value === '1';
        if (pathInput && (wasNew || pathInput.value === submittedPath)) pathInput.value = savedPath;
        const samePath = !pathInput || pathInput.value === savedPath;
        if (samePath && expectedHash && payload.hash) expectedHash.value = payload.hash;
        if (samePath && isNew) isNew.value = '0';
        if (samePath && autoPath) autoPath.value = '0';
        if (samePath) pathInput?.removeAttribute?.('data-auto-path');
        if (samePath && wasNew) {
          lockPath = true;
          document.body.dataset.notePath = savedPath;
        }
        let savedSnapshot = formEntries(submitted);
        savedSnapshot = setFormEntry(savedSnapshot, 'path', savedPath);
        if (payload.hash) savedSnapshot = setFormEntry(savedSnapshot, 'expectedHash', payload.hash);
        savedSnapshot = setFormEntry(savedSnapshot, 'isNew', '0');
        if (autoPath) savedSnapshot = setFormEntry(savedSnapshot, 'autoPath', '0');
        baseline = savedSnapshot;
        await window.workstationDrafts?.saved(submitted, savedPath);
        const dirty = isFormDirty(editorForm, baseline);
        if (dirty) {
          renderEditorState('dirty', '提交时的版本已保存；还有未保存的更改');
          notify('已保存提交时的版本，继续编辑的内容仍待保存。', { type: 'info' });
        } else {
          navigating = true;
          renderEditorState('clean', '已保存，正在打开笔记…');
          window.location.href = payload.redirect || response.url;
          return true;
        }
      } catch (error) {
        renderEditorState('error', `保存失败：${error.message}`);
        window.workstationMotion?.nudge?.(status);
        if (error.status === 409 && editorForm.querySelector('[name="isNew"]')?.value !== '1') {
          // 别处改过这篇笔记：现在的内容先存成本机草稿，再问要不要载入最新版本。
          // 不载入就留在这里，可以把内容复制出来再刷新。
          const draftSaved = await window.workstationDrafts?.flush?.();
          if (draftSaved !== true) {
            renderEditorState('error', '草稿未确认保存，请保留此页面并复制内容备份后再处理冲突。');
            return;
          }
          if (await window.workstationDialog.confirm('载入最新版本？', error.message + ' 当前编辑内容已存为本机草稿，可在「历史与草稿」找回。', '载入最新版本', { danger: true })) {
            navigating = true;
            window.location.reload();
            return;
          }
        } else {
          notify('保存失败，草稿仍保留在编辑器中。', { type: 'error' });
        }
      } finally {
        saving = false;
        saveButton.disabled = false;
        saveButton.removeAttribute('aria-busy');
        if (pathInput) pathInput.readOnly = lockPath || pathWasReadOnly;
      }
    });

    refreshEditorState();
    window.addEventListener('beforeunload', event => {
      if (navigating) return;
      const dirty = isFormDirty(editorForm, baseline);
      if (!saving && !dirty) return;
      // 先把草稿发出去：接下来要是选了「离开」，刚打的几个字也能在「历史与草稿」里找回。
      if (dirty) window.workstationDrafts?.flush?.({ leaving: true });
      if (window.workstationDialog?.mayLeave(event)) return;
      event.preventDefault();
      event.returnValue = '';
    });

    document.addEventListener('keydown', event => {
      if (!isExactPrimaryShortcut(event, 's') || hasOpenDialog()) return;
      event.preventDefault();
      if (!saving) editorForm.requestSubmit();
    });
  }

  function watchIndexStatus() {
    const banner = document.getElementById('index-banner');
    if (!banner) return;
    const message = document.getElementById('index-banner-message') || banner;
    const failures = document.getElementById('index-banner-failures');
    const summary = document.getElementById('index-banner-summary');
    const retry = document.getElementById('index-banner-retry');
    const refresh = document.getElementById('index-banner-refresh');

    let timer = null;
    let generation = 0;
    let wasIncomplete = false;
    let lastPhase = '';
    let paused = false;

    function schedule(delay, token = generation) {
      if (token !== generation) return;
      if (timer) clearTimeout(timer);
      timer = null;
      // 窗口最小化或后台隐藏时暂停轮询，恢复可见时立刻补查一次，降低空闲 CPU 与 IPC 唤醒。
      if (document.hidden === true) {
        paused = true;
        return;
      }
      paused = false;
      timer = setTimeout(() => {
        timer = null;
        poll(token);
      }, delay);
    }

    function renderFailures(status) {
      if (!failures) return;
      failures.replaceChildren();
      for (const failure of status.failures || []) {
        const item = document.createElement('li');
        const path = document.createElement('code');
        path.textContent = failure.path;
        const reason = document.createElement('span');
        reason.textContent = failure.reason;
        // 属性区写坏的笔记照样能打开（阅读页显示原文和「打开编辑器修复」），直接给个入口。
        if (failure.code === 'invalid-frontmatter' && /\.md$/i.test(failure.path || '')) {
          const link = document.createElement('a');
          link.href = '/note/' + String(failure.path).split('/').map(encodeURIComponent).join('/');
          link.append(path);
          item.append(link, reason);
        } else {
          item.append(path, reason);
        }
        failures.append(item);
      }
      failures.hidden = failures.children.length === 0;
      if (summary) {
        const shown = (status.failures || []).length;
        summary.textContent = status.failuresTruncated
          ? `另有 ${Math.max(0, status.failureTotal - shown)} 个失败项未在此列出。`
          : '';
        summary.hidden = !summary.textContent;
      }
    }

    function render(status) {
      lastPhase = status.phase;
      // 后台对账（窗口聚焦、定时轮询、外部改动）和单篇增量只是确认一遍有没有变化，
      // 搜索结果并没有变得不完整。为它们弹横幅只会在打字时冒出「刷新页面」这种误导。
      if (status.phase === 'indexing' && (status.scanKind === 'background' || status.scanKind === 'incremental')) {
        return wasIncomplete ? 1000 : 15000;
      }
      banner.dataset.phase = status.phase;
      banner.removeAttribute('role');
      banner.setAttribute('role', status.phase === 'error' ? 'alert' : 'status');

      if (status.phase === 'indexing') {
        const total = status.total || 0;
        message.textContent = total
          ? `正在建立索引 ${status.done}/${total}，搜索结果暂时不完整…`
          : '正在建立索引，搜索结果暂时不完整…';
        banner.hidden = false;
        wasIncomplete = true;
        renderFailures({ failures: [] });
        if (retry) retry.hidden = true;
        if (refresh) refresh.hidden = true;
        return 1000;
      }

      if (status.phase === 'degraded') {
        message.textContent = `索引已完成，但有 ${status.failureTotal} 篇笔记未能更新；其它 ${status.notes} 篇仍可使用。`;
        banner.hidden = false;
        wasIncomplete = true;
        renderFailures(status);
        if (retry) retry.hidden = false;
        if (refresh) refresh.hidden = true;
        return 9000;
      }

      if (status.phase === 'error') {
        message.textContent = status.fatal?.reason || '索引扫描失败，上一份可用结果仍会保留。';
        banner.hidden = false;
        wasIncomplete = true;
        renderFailures(status);
        // 库已损坏时重试没有用，只能重启重建。
        if (retry) retry.hidden = status.fatal?.retryable === false;
        if (refresh) refresh.hidden = true;
        return 9000;
      }

      renderFailures({ failures: [] });
      if (retry) retry.hidden = true;
      if (wasIncomplete) {
        message.textContent = `索引已恢复，共 ${status.notes} 篇笔记。刷新页面查看完整结果。`;
        banner.hidden = false;
        if (refresh) refresh.hidden = false;
      } else {
        banner.hidden = true;
        if (refresh) refresh.hidden = true;
      }
      return 15000;
    }

    async function poll(token = generation) {
      try {
        const status = await requestJson('/api/index-status');
        if (token !== generation) return;
        const delay = render(status);
        if (delay !== null) schedule(delay, token);
      } catch {
        if (token !== generation) return;
        const delay = lastPhase === 'indexing' ? 1000 : lastPhase === 'degraded' || lastPhase === 'error' ? 9000 : 15000;
        schedule(delay, token);
      }
    }

    retry?.addEventListener('click', async () => {
      if (retry.disabled) return;
      retry.disabled = true;
      banner.setAttribute('aria-busy', 'true');
      generation += 1;
      const token = generation;
      if (timer) clearTimeout(timer);
      timer = null;
      try {
        await requestJson('/api/index-retry', { method: 'POST' });
      } catch (error) {
        notify(`索引重试失败：${error.message}`, { type: 'error' });
      } finally {
        if (token !== generation) return;
        retry.disabled = false;
        banner.removeAttribute('aria-busy');
        poll(token);
      }
    });

    refresh?.addEventListener('click', () => window.location.reload());

    document.addEventListener?.('visibilitychange', () => {
      if (document.hidden === true) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
          paused = true;
        }
      } else if (paused) {
        paused = false;
        poll(generation);
      }
    });

    poll(generation);
  }

  watchIndexStatus();

  // 卡片列表页就地暂停 / 恢复复习：按当前通知与卡组 hash 绑定撤销，防止旧通知执行相反动作。
  const cardToastClose = new Map();

  async function toggleCardSuspend(form, { targetSuspended, expectedHash = '', isUndo = false } = {}) {
    if (form.dataset.busy === '1') return;
    const id = form.querySelector('[name="id"]')?.value;
    const button = form.querySelector('button[name="suspended"]');
    const row = form.closest('.card-row');
    if (!id || !button || !row) return;
    const nextSuspended = targetSuspended !== undefined ? Boolean(targetSuspended) : button.value === '1';
    form.dataset.busy = '1';
    // 在焦点所在的按钮上切换暂停状态，避免键盘操作后浏览器把焦点送回页面开头。
    button.setAttribute('aria-disabled', 'true');
    try {
      const result = await requestJson(form.action, {
        method: 'POST',
        json: { id, suspended: nextSuspended, ...(expectedHash ? { expectedHash } : {}) },
        fallbackMessage: nextSuspended ? '暂停失败' : '恢复失败'
      });
      cardToastClose.get(id)?.();
      const suspended = Boolean(result.suspended);
      const wasSuspended = row.classList.contains('is-suspended');
      row.classList.toggle('is-suspended', suspended);
      const stateEl = row.querySelector('.card-state');
      if (stateEl) {
        if (result.status) {
          stateEl.textContent = result.status.label;
          stateEl.className = `card-state${result.status.tone ? ` ${result.status.tone}` : ''}`;
        } else if (!suspended) {
          stateEl.textContent = '状态待刷新';
          stateEl.className = 'card-state';
        }
      }
      button.value = suspended ? '0' : '1';
      button.textContent = suspended ? '恢复' : '暂停';
      if (suspended !== wasSuspended) {
        window.workstationMotion?.pulse?.(button, { scale: 1.05, duration: 160 });
      }
      const label = button.getAttribute('aria-label') || '';
      if (label) {
        button.setAttribute('aria-label', label.replace(/^(?:暂停|恢复)复习：/, suspended ? '恢复复习：' : '暂停复习：'));
      }
      const meta = document.querySelector('[data-cards-meta]');
      if (meta && suspended !== wasSuspended) {
        const total = meta.dataset.total;
        const paused = Number(meta.dataset.paused) + (suspended ? 1 : -1);
        meta.dataset.paused = String(paused);
        meta.textContent = paused ? `${total} 张 · 已暂停 ${paused} 张` : `${total} 张`;
      }
      const deckReview = document.querySelector('[data-deck-review]');
      if (deckReview && typeof result.deckCanReview === 'boolean') {
        deckReview.hidden = !result.deckCanReview;
      }
      window.workstationReviewCounts?.refresh?.();
      if (isUndo) {
        notify(suspended ? '已撤销，恢复为暂停状态' : '已撤销，恢复正常复习');
      } else {
        const undoHash = result.hash || '';
        notifyUndo(cardToastClose, id, suspended ? '已暂停复习' : '已恢复复习', async () => {
          if (!form.isConnected || form.dataset.busy === '1') return;
          await toggleCardSuspend(form, {
            targetSuspended: !suspended,
            expectedHash: undoHash,
            isUndo: true
          });
        });
      }
    } catch (error) {
      notify(error.status === 409 && isUndo ? '卡组已在别处修改，无法自动撤销。' : error.message, { type: 'error' });
    } finally {
      form.dataset.busy = '0';
      button.removeAttribute('aria-disabled');
    }
  }
  document.addEventListener('submit', event => {
    const form = event.target;
    if (!form?.matches?.('.card-row-action') || event.defaultPrevented) return;
    event.preventDefault();
    toggleCardSuspend(form);
  });

  // 资料库健康页一键重建索引。
  document.addEventListener('click', async event => {
    const button = event.target?.closest?.('[data-health-reindex]');
    if (!button || button.disabled) return;
    const original = button.textContent;
    button.disabled = true;
    button.textContent = '正在扫描…';
    try {
      const stats = await requestJson('/api/reindex', { method: 'POST', fallbackMessage: '重新扫描索引失败' });
      flash({
        message: stats.phase === 'degraded'
          ? `扫描完成，仍有 ${stats.failureTotal} 篇笔记需要处理。`
          : `索引扫描完成：新增 ${stats.added} / 更新 ${stats.updated}`,
        type: stats.phase === 'degraded' ? 'info' : 'success'
      });
      window.location.reload();
    } catch (error) {
      button.disabled = false;
      button.textContent = original;
      notify(`重新扫描索引失败：${error.message}`, { type: 'error' });
    }
  });

  // 资料库搜索框清空按钮与 Esc 共用清空逻辑（IME 组合输入期间不截获 Esc）。
  const librarySearch = document.querySelector('.library-search');
  if (librarySearch) {
    const searchInput = librarySearch.querySelector('input[type="search"]');
    const clearButton = librarySearch.querySelector('[data-search-clear]');
    if (searchInput && clearButton) {
      const syncClear = () => {
        const hasValue = Boolean(searchInput.value);
        librarySearch.classList.toggle('has-value', hasValue);
        clearButton.hidden = !hasValue;
      };
      const clearSearch = () => {
        const hadSubmitted = Boolean(searchInput.defaultValue);
        searchInput.value = '';
        syncClear();
        if (hadSubmitted && searchInput.form) searchInput.form.requestSubmit();
        else searchInput.focus();
      };
      searchInput.addEventListener('input', syncClear);
      searchInput.addEventListener('keydown', event => {
        if (event.isComposing || event.keyCode === 229 || event.key !== 'Escape' || !searchInput.value) return;
        event.preventDefault();
        clearSearch();
      });
      clearButton.addEventListener('click', clearSearch);
      syncClear();
    }
  }

  // 展示确认后的跨页提示：服务端确认的 ws_flash（原生重定向）与已成功 AJAX 的撤销提示。
  function showFlash(item) {
    if (!item) return;
    if (item.kind === 'task-undo' && item.undoToken) {
      notify(item.message || '已更新待办', {
        type: 'success',
        action: {
          label: '撤销',
          onClick: () => window.workstationTasks?.undo?.({
            undoToken: item.undoToken,
            expectedHash: item.expectedHash || ''
          })
        }
      });
    } else if (item.message) {
      notify(item.message, {
        type: item.type || 'success',
        action: item.href && item.actionLabel
          ? { label: item.actionLabel, onClick: () => { window.location.href = item.href; } }
          : undefined
      });
    }
  }

  const toastRegion = document.getElementById('toast-region');
  const rawServerFlash = toastRegion?.dataset?.serverFlash || '';
  if (rawServerFlash && toastRegion?.dataset) delete toastRegion.dataset.serverFlash;
  const pendingFlash = consumeFlash();
  if (!document.querySelector('.error-state')) {
    if (rawServerFlash) {
      try { showFlash(JSON.parse(rawServerFlash)); } catch {}
    }
    showFlash(pendingFlash);
  }

  // 代码块顶部的标题栏：左边是语言，右边是「复制」。按钮常驻在代码上方，横向滚动时也不会盖住代码。
  const CODE_LANGUAGES = {
    py: 'Python', python: 'Python', js: 'JavaScript', javascript: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
    ts: 'TypeScript', typescript: 'TypeScript', jsx: 'JSX', tsx: 'TSX', json: 'JSON', yaml: 'YAML', yml: 'YAML',
    toml: 'TOML', sh: 'Shell', bash: 'Shell', zsh: 'Shell', shell: 'Shell', console: 'Shell', powershell: 'PowerShell',
    ps1: 'PowerShell', c: 'C', h: 'C', cpp: 'C++', 'c++': 'C++', cc: 'C++', cs: 'C#', java: 'Java', go: 'Go',
    rs: 'Rust', rust: 'Rust', rb: 'Ruby', r: 'R', sql: 'SQL', html: 'HTML', xml: 'XML', css: 'CSS', md: 'Markdown',
    markdown: 'Markdown', tex: 'LaTeX', latex: 'LaTeX', matlab: 'MATLAB', julia: 'Julia', lua: 'Lua', swift: 'Swift',
    kotlin: 'Kotlin', kt: 'Kotlin', diff: 'Diff', dockerfile: 'Dockerfile', makefile: 'Makefile', ini: 'INI'
  };
  function codeLanguage(code) {
    const name = String(code.className || '').match(/(?:^|\s)language-([^\s]+)/)?.[1] || '';
    return CODE_LANGUAGES[name.toLowerCase()] || name;
  }
  function decorateCodeBlocks(scope) {
    for (const pre of scope?.querySelectorAll?.('pre') || []) {
      const code = pre.querySelector('code');
      if (!code || pre.closest('.code-block') || !pre.closest('.prose')) continue;
      addCodeBlock(pre, code);
    }
  }
  function addCodeBlock(pre, code) {
    const wrapper = document.createElement('div');
    wrapper.className = 'code-block';
    pre.before(wrapper);
    const head = document.createElement('div');
    head.className = 'code-head';
    const label = document.createElement('span');
    label.className = 'code-lang';
    label.textContent = codeLanguage(code);
    head.append(label);
    wrapper.append(head, pre);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'code-copy';
    button.textContent = '复制';
    button.setAttribute('aria-label', '复制这段代码');
    head.append(button);
    if (!copyTimers) {
      copyTimers = new WeakMap();
      document.addEventListener('click', copyCode);
    }
  }
  // 长文的代码块共享一个点击监听器。仅点击过的按钮需要计时，移除预览后即可回收。
  let copyTimers;
  async function copyCode(event) {
    const button = event.target?.closest?.('button.code-copy');
    const code = button?.closest('.code-block')?.querySelector('pre code');
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code.textContent.replace(/\n$/, ''));
      button.textContent = '已复制';
      button.classList.add('is-done');
      window.workstationMotion?.pulse?.(button, { scale: 1.06 });
    } catch {
      button.classList.remove('is-done');
      button.textContent = '复制失败';
    }
    window.clearTimeout(copyTimers.get(button));
    copyTimers.set(button, window.setTimeout(() => {
      button.textContent = '复制';
      button.classList.remove('is-done');
      copyTimers.delete(button);
    }, 1600));
  }
  decorateCodeBlocks(document);
  // 编辑器的实时预览每次重绘后也加上同样的标题栏，和阅读页一致。
  window.workstationCodeBlocks = decorateCodeBlocks;

  // 挖空只认背面。正面写了 {{…}} 时就地提醒一句，免得保存后才发现题面原样显示括号。
  const CARD_FRONT = '[data-card-form] [name="front"], [data-card-editor] [name="front"]';
  function updateClozeHint(field) {
    const misplaced = /\{\{[^{}]*\S[^{}]*\}\}/.test(field.value || '');
    let hint = field.nextElementSibling?.classList?.contains('cloze-front-hint') ? field.nextElementSibling : null;
    if (!misplaced) { if (hint) hint.hidden = true; return; }
    if (!hint) {
      // 输入框在 <label> 里，提示用 span（label 里不能放段落）。
      hint = document.createElement('span');
      hint.className = 'cloze-front-hint';
      hint.setAttribute('role', 'status');
      hint.textContent = '挖空要写在背面；正面里的 {{ }} 会原样显示。';
      field.after(hint);
    }
    hint.hidden = false;
  }
  document.addEventListener?.('input', event => {
    if (event.target?.matches?.(CARD_FRONT)) updateClozeHint(event.target);
  });
  for (const field of document.querySelectorAll?.(CARD_FRONT) || []) updateClozeHint(field);

  document.addEventListener('keydown', event => {
    if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
    if (hasOpenDialog() || isInteractiveTarget(document.activeElement)) return;

    // 资料库页有自己的搜索框，就聚焦它；其余页面没有输入框，直接唤起命令面板。
    const search = document.querySelector('.library-search input[type="search"]');
    event.preventDefault();
    if (!search) {
      document.querySelector('[data-palette-open]')?.click();
      return;
    }
    search.focus();
    search.select();
  });
})();
