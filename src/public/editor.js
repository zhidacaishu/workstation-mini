// 写作区的辅助：续列表与缩进、[[ 双链补全、粘贴图片、分栏实时预览。
//
// 写作区仍然是一个普通的 textarea：没有引入编辑器库，文字怎么存就怎么显示。
// 这里所有改动都走 execCommand('insertText')，浏览器自己的撤销栈因此保持完整，
// 也会照常触发 input 事件 —— 「有未保存的更改」和草稿自动保存都靠它。

(() => {
  const areas = [...document.querySelectorAll('textarea[data-md-editor]')];
  if (!areas.length) return;

  const notify = (message, options) => window.workstationUI?.notify?.(message, options);

  /** 把 [start, end) 换成 text，并把光标放到指定位置。 */
  function replaceRange(area, start, end, text, caret = start + text.length, caretEnd = caret) {
    area.focus();
    area.setSelectionRange(start, end);
    let done = false;
    try {
      done = text === '' ? document.execCommand('delete') : document.execCommand('insertText', false, text);
    } catch { /* 下面走兜底。 */ }
    if (!done) {
      area.setRangeText(text, start, end, 'end');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    }
    area.setSelectionRange(caret, caretEnd);
  }

  const lineStartOf = (value, position) => value.lastIndexOf('\n', position - 1) + 1;
  const lineEndOf = (value, position) => {
    const index = value.indexOf('\n', position);
    return index === -1 ? value.length : index;
  };

  // ---------- 续列表与缩进 ----------

  const LIST_ITEM = /^(\s*)(?:([-*+])|(\d{1,9})([.)]))(\s+)(\[[ xX]\]\s+)?/;
  const INDENT = '  ';

  function continueList(area, event) {
    const { selectionStart: start, selectionEnd: end, value } = area;
    if (start !== end) return false;
    const lineStart = lineStartOf(value, start);
    const line = value.slice(lineStart, lineEndOf(value, start));
    const quote = /^([ \t]*(?:>[ \t]?)+)/.exec(line);
    if (quote && start - lineStart >= quote[0].length) {
      event.preventDefault();
      if (!line.slice(quote[0].length).trim()) replaceRange(area, lineStart, lineStart + line.length, '');
      else replaceRange(area, start, end, '\n' + quote[0]);
      return true;
    }
    const match = LIST_ITEM.exec(line);
    // 光标在标记里面（还没到正文）时按普通回车处理。
    if (!match || start - lineStart < match[0].length) return false;
    event.preventDefault();
    if (!line.slice(match[0].length).trim()) {
      // 空的列表项上再按回车：结束列表，把这一行的标记去掉。
      replaceRange(area, lineStart, lineStart + line.length, '');
      return true;
    }
    const [, indent, bullet, number, delimiter, gap, checkbox] = match;
    const marker = bullet || `${Number(number) + 1}${delimiter}`;
    replaceRange(area, start, end, `\n${indent}${marker}${gap}${checkbox ? '[ ] ' : ''}`);
    return true;
  }

  function indentSelection(area, event, outdent) {
    const { selectionStart: start, selectionEnd: end, value } = area;
    const lineStart = lineStartOf(value, start);
    const multiline = value.slice(start, end).includes('\n');
    const inList = LIST_ITEM.test(value.slice(lineStart, lineEndOf(value, start)));
    if (!multiline && !inList && !outdent) {
      event.preventDefault();
      replaceRange(area, start, end, INDENT);
      return;
    }
    event.preventDefault();
    const blockEnd = lineEndOf(value, multiline && value[end - 1] === '\n' ? end - 1 : end);
    const lines = value.slice(lineStart, blockEnd).split('\n');
    let firstDelta = 0;
    let totalDelta = 0;
    const next = lines.map((line, index) => {
      let changed = line;
      if (outdent) changed = line.replace(/^(?: {1,2}|\t)/, '');
      else if (line.trim() || lines.length === 1) changed = INDENT + line;
      const delta = changed.length - line.length;
      if (index === 0) firstDelta = delta;
      totalDelta += delta;
      return changed;
    }).join('\n');
    if (totalDelta === 0) return;
    const caret = Math.max(lineStart, start + firstDelta);
    replaceRange(area, lineStart, blockEnd, next, caret, Math.max(caret, end + totalDelta));
  }

  // ---------- [[ 双链补全 ----------

  let popup = null;
  let suggest = null;
  let caretMirror = null;
  let caretBefore = null;
  let caretMarker = null;

  const MIRROR_STYLE_PROPS = ['boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'fontFamily', 'fontSize',
    'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'tabSize', 'textIndent', 'textTransform', 'wordSpacing'];

  function closeSuggest() {
    if (!suggest) return;
    suggest.controller?.abort();
    suggest.area.removeAttribute('aria-activedescendant');
    if (popup) {
      popup.hidden = true;
      popup.removeAttribute('aria-busy');
    }
    suggest = null;
  }

  /** 光标在 textarea 里的像素位置：复用同一个离屏镜像元素，量完立刻卸载并释放文本。 */
  function measureCaret(area, position) {
    if (!caretMirror) {
      caretMirror = document.createElement('div');
      Object.assign(caretMirror.style, {
        position: 'fixed', visibility: 'hidden', top: '0', left: '-9999px',
        whiteSpace: 'pre-wrap', overflowWrap: 'break-word', overflow: 'hidden', height: 'auto', pointerEvents: 'none'
      });
      caretMirror.setAttribute('aria-hidden', 'true');
      caretBefore = document.createElement('span');
      caretMarker = document.createElement('span');
      caretMarker.textContent = '​';
      caretMirror.append(caretBefore, caretMarker);
    }
    const style = getComputedStyle(area);
    for (let i = 0; i < MIRROR_STYLE_PROPS.length; i += 1) {
      const property = MIRROR_STYLE_PROPS[i];
      const next = style[property];
      if (caretMirror.style[property] !== next) caretMirror.style[property] = next;
    }
    caretBefore.textContent = area.value.slice(0, position);
    document.body.append(caretMirror);
    const point = {
      left: caretMarker.offsetLeft, top: caretMarker.offsetTop,
      height: caretMarker.offsetHeight || parseFloat(style.lineHeight) || 20
    };
    caretBefore.textContent = '';
    caretMirror.remove();
    return point;
  }

  function ensurePopup() {
    if (popup) return popup;
    popup = document.createElement('ul');
    popup.className = 'link-suggest';
    popup.id = 'link-suggest';
    popup.setAttribute('role', 'listbox');
    popup.setAttribute('aria-label', '笔记补全');
    popup.hidden = true;
    // 按下时不让 textarea 失焦，点完还能接着写。
    popup.addEventListener('mousedown', event => {
      event.preventDefault();
      const item = event.target.closest('[data-index]');
      if (item && suggest) acceptSuggest(Number(item.dataset.index));
    });
    document.body.append(popup);
    return popup;
  }

  function renderSuggest() {
    const list = ensurePopup();
    const wasHidden = list.hidden;
    list.removeAttribute('aria-busy');
    list.textContent = '';
    if (!suggest) return;
    if (!suggest.items.length) {
      const empty = document.createElement('li');
      empty.className = 'link-suggest-empty';
      empty.textContent = suggest.query ? '没有匹配的笔记，继续写会留下一个待建的双链' : '还没有笔记';
      list.append(empty);
    }
    suggest.items.forEach((item, index) => {
      const row = document.createElement('li');
      row.id = `link-suggest-${index}`;
      row.dataset.index = String(index);
      row.setAttribute('role', 'option');
      const title = document.createElement('span');
      title.className = 'link-suggest-title';
      title.textContent = item.title;
      const path = document.createElement('span');
      path.className = 'link-suggest-path';
      path.textContent = item.path.replace(/\.md$/i, '');
      row.append(title, path);
      list.append(row);
    });
    markActiveSuggestion();
    list.hidden = false;
    if (!positionSuggest()) return;
    if (wasHidden) {
      window.workstationMotion?.enter?.(list, { y: list.dataset.placement === 'above' ? 5 : -5, scale: 0.98, duration: window.workstationMotion.DUR?.fast });
    }
  }

  function markActiveSuggestion() {
    for (let i = 0; i < suggest.items.length; i++) {
      popup.children[i].setAttribute('aria-selected', String(i === suggest.active));
    }
    if (suggest.items.length) suggest.area.setAttribute('aria-activedescendant', `link-suggest-${suggest.active}`);
    else suggest.area.removeAttribute('aria-activedescendant');
  }

  function positionSuggest() {
    const list = popup;
    if (!suggest || !list || list.hidden) return false;
    // 滚动与上下选项只改变屏幕坐标，不必反复排版光标之前的整段文本。
    const { area } = suggest;
    const box = area.getBoundingClientRect();
    if (suggest.width !== box.width || !suggest.caret) {
      suggest.width = box.width;
      suggest.caret = measureCaret(area, area.selectionStart);
    }
    const point = { top: box.top + suggest.caret.top - area.scrollTop, height: suggest.caret.height,
      left: box.left + suggest.caret.left - area.scrollLeft };
    const viewport = getComputedStyle(document.documentElement);
    const topInset = parseFloat(viewport.scrollPaddingTop) || 0;
    const bottomEdge = window.innerHeight - (parseFloat(viewport.scrollPaddingBottom) || 0);
    if (point.top + point.height <= Math.max(topInset, box.top) ||
        point.top >= Math.min(bottomEdge, box.bottom)) {
      closeSuggest();
      return false;
    }
    list.style.maxHeight = '';
    const width = list.offsetWidth;
    const height = list.offsetHeight;
    const left = Math.max(8, Math.min(point.left, window.innerWidth - width - 8));
    const below = point.top + point.height + 6;
    const roomBelow = bottomEdge - 8 - below;
    const roomAbove = point.top - 6 - topInset - 8;
    const above = roomBelow < height && roomAbove > roomBelow;
    const room = above ? roomAbove : roomBelow;
    if (room < height) list.style.maxHeight = `${Math.max(0, room)}px`;
    const top = above ? Math.max(topInset + 8, point.top - height - 6) : below;
    list.dataset.placement = above ? 'above' : 'below';
    list.style.left = `${left}px`;
    list.style.top = `${top}px`;
    if (suggest.items.length) {
      const active = list.children[suggest.active];
      const bottom = active.offsetTop + active.offsetHeight;
      if (active.offsetTop < list.scrollTop) list.scrollTop = active.offsetTop;
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
    }
    return true;
  }

  function acceptSuggest(index) {
    if (!suggest || !suggest.items[index] || suggestQueryAt(suggest.area) !== suggest.query) return;
    const { area, from } = suggest;
    const end = area.selectionStart;
    // 后面已经有 ]] 就不重复补。
    const closing = area.value.slice(end, end + 2) === ']]' ? '' : ']]';
    const text = `${suggest.items[index].target}${closing}`;
    closeSuggest();
    replaceRange(area, from, end, text, from + text.length + (closing ? 0 : 2));
  }

  // 文件名里的 \# 可以继续补全，小节和别名则已离开文件名部分。
  function inSuggestTarget(typed) {
    return !/[\]\n|#]/.test(typed.replace(/\\[\\#]/g, ''));
  }

  async function updateSuggest(area) {
    const position = area.selectionStart;
    if (position !== area.selectionEnd) { closeSuggest(); return; }
    const before = area.value.slice(Math.max(0, position - 120), position);
    const open = before.lastIndexOf('[[');
    const typed = open === -1 ? null : before.slice(open + 2);
    // 只在「[[ 之后、还没写 ]]、没有换行、还没写别名」时补全。
    if (typed === null || !inSuggestTarget(typed)) { closeSuggest(); return; }
    const from = position - typed.length;
    // 等待新结果时暂时保留原来的弹层位置，但禁止回车或点击写入旧候选。
    suggest?.controller?.abort();
    if (popup && !popup.hidden) popup.setAttribute('aria-busy', 'true');
    area.removeAttribute('aria-activedescendant');
    const current = suggest = { area, from, query: typed, items: [], active: 0, controller: new AbortController() };
    try {
      const response = await fetch(`/api/link-suggest?q=${encodeURIComponent(typed)}`, {
        signal: current.controller.signal, headers: { Accept: 'application/json' }
      });
      if (!response.ok) throw new Error(String(response.status));
      const payload = await response.json();
      // 请求回来时已经继续打了字或关掉了：这一次的结果作废。
      if (suggest !== current) return;
      if (suggestQueryAt(area) !== typed) { closeSuggest(); return; }
      current.controller = null;
      suggest.items = Array.isArray(payload.results) ? payload.results : [];
      renderSuggest();
    } catch {
      if (suggest === current) closeSuggest();
    }
  }

  /**
   * 补全框还对得上光标吗：没有选中文字、光标仍在 [[ 之后，中间也还是一段能补全的文字。
   * 对得上时返回 [[ 到光标之间的文字，否则返回 null。
   */
  function suggestQueryAt(area) {
    if (!suggest || suggest.area !== area) return null;
    const position = area.selectionStart;
    if (position !== area.selectionEnd || position < suggest.from) return null;
    if (area.value.slice(suggest.from - 2, suggest.from) !== '[[') return null;
    const typed = area.value.slice(suggest.from, position);
    return inSuggestTarget(typed) ? typed : null;
  }

  function suggestKey(event) {
    if (!suggest) return false;
    // 补全框弹出后用方向键、Home、End 挪过光标：这一次的补全已经不对了，
    // 回车、Tab 照常起作用，不能把 [[ 到新光标之间的文字整段替换掉。
    if (suggestQueryAt(suggest.area) !== suggest.query) { closeSuggest(); return false; }
    const count = suggest.items.length;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSuggest(); return true; }
    if (!count) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      suggest.active = (suggest.active + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
      markActiveSuggestion();
      positionSuggest();
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      acceptSuggest(suggest.active);
      return true;
    }
    return false;
  }

  // ---------- 粘贴、拖入图片 ----------

  const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

  const areaUploads = new WeakMap();
  let uploadSequence = 0;
  let insertingUpload = null;
  let pendingUploads = 0;
  // 表单捕获阶段拦截，先于笔记/卡片各自的保存逻辑，避免保存临时占位链接。
  document.addEventListener('submit', event => {
    if (!pendingUploads) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    notify('图片正在保存，请完成后再保存。', { type: 'info' });
  }, true);
  window.addEventListener('beforeunload', event => {
    if (!pendingUploads) return;
    if (window.workstationDialog?.mayLeave(event)) return;
    event.preventDefault();
    event.returnValue = '';
  });

  async function uploadImages(area, files) {
    pendingUploads += 1;
    areaUploads.set(area, (areaUploads.get(area) || 0) + 1);
    area.setAttribute('aria-busy', 'true');
    try {
      await performUpload(area, files);
    } finally {
      pendingUploads -= 1;
      const remaining = areaUploads.get(area) - 1;
      areaUploads.set(area, remaining);
      if (!remaining) area.removeAttribute('aria-busy');
    }
  }

  async function performUpload(area, files) {
    const order = ++uploadSequence;
    let from = area.selectionStart, to = area.selectionEnd;
    let previous = area.value;
    let cancelled = false;
    let beforeInput = null;
    const rememberSelection = () => {
      beforeInput = { start: area.selectionStart, end: area.selectionEnd };
    };
    // 临时位置只在内存里。根据 input 后的光标和前后缀定位实际改动；
    // 若用户已经改写选区，保留其编辑。上传失败时正文和草稿天然完整。
    function trackEdit() {
      const value = area.value;
      const delta = value.length - previous.length;
      const selection = insertingUpload || beforeInput;
      beforeInput = null;
      let start, oldEnd;
      // 先用编辑前的真实选区，避免把“将 ABC 替换为 ABCDEF”误判成末尾输入。
      if (selection && value.startsWith(previous.slice(0, selection.start))
          && value.endsWith(previous.slice(selection.end)) && selection.end + delta >= selection.start) {
        start = selection.start;
        oldEnd = selection.end;
      } else {
        // 删除键、撤销、部分程序化编辑会修改选区之外的字符。
        let newEnd = value.length;
        oldEnd = previous.length;
        while (oldEnd && newEnd > area.selectionEnd && previous[oldEnd - 1] === value[newEnd - 1]) {
          oldEnd--; newEnd--;
        }
        start = 0;
        while (start < oldEnd && start < newEnd && previous[start] === value[start]) start++;
      }
      const insertBefore = insertingUpload && insertingUpload.order < order;
      if (insertingUpload && start === from && oldEnd === to) {
        from = to = insertBefore ? oldEnd + delta : start;
      } else if (oldEnd < from || (oldEnd === from && (start < from || from < to || insertBefore))) {
        from += delta;
        to += delta;
      } else if (start < to && oldEnd > from) {
        cancelled = true;
      }
      previous = value;
    }
    area.addEventListener('beforeinput', rememberSelection);
    area.addEventListener('input', trackEdit);
    notify('正在保存图片…', { type: 'info' });
    const links = [];
    try {
      for (const file of files) {
        try {
          const response = await fetch('/api/attachments', { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream', Accept: 'application/json' }, body: file });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok || !payload.markdown) throw new Error(payload.message || '图片保存失败（' + response.status + '）');
          links.push(payload.markdown);
        } catch (error) { notify(error.message, { type: 'error' }); }
      }
    } finally {
      area.removeEventListener('beforeinput', rememberSelection);
      area.removeEventListener('input', trackEdit);
    }
    if (!links.length) return;
    if (cancelled || previous !== area.value) {
      notify('原插入位置已修改。图片已保存在附件目录。', { type: 'info' });
      return;
    }
    const text = links.join('\n');
    const start = area.selectionStart, end = area.selectionEnd;
    const focused = document.activeElement;
    const adjust = position => position < from ? position
      : position >= to ? position + text.length - (to - from) : from + text.length;
    insertingUpload = { order, start: from, end: to };
    try {
      replaceRange(area, from, to, text, adjust(start), adjust(end));
    } finally {
      insertingUpload = null;
      if (focused && focused !== area) focused.focus({ preventScroll: true });
    }
  }

  const imageFiles = list => [...(list || [])].filter(file => IMAGE_TYPES.has(file.type));

  // ---------- 分栏实时预览 ----------

  const PREVIEW_COOKIE = 'editor_preview';
  const wide = window.matchMedia('(min-width: 1180px)');
  const readCookie = name => document.cookie.split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1) || '';

  // 无行锚的预览中，每个顶层块对应一个元素。代码工具栏会包装 pre，仍只有一个根。
  // 当渲染器改了结构或文档特别大时改用完整替换，不一直保留第二份大文档。
  function updatePreviewBlocks(body, previous, blocks) {
    let start = 0, end = blocks.length, oldEnd = previous?.length || 0;
    if (previous && body.childElementCount === oldEnd) {
      while (start < end && start < oldEnd && previous[start] === blocks[start]) start++;
      while (end > start && oldEnd > start && blocks[end - 1] === previous[oldEnd - 1]) {
        end--;
        oldEnd--;
      }
      if (start === end && start === oldEnd) return previous;
    }
    const html = blocks.slice(start, end).join('');
    if (start || end < blocks.length) {
      const range = document.createRange();
      range.selectNodeContents(body);
      if (start === previous.length) range.collapse(false);
      else range.setStartBefore(body.children[start]);
      if (end < blocks.length) range.setEndBefore(body.children[oldEnd]);
      range.deleteContents();
      if (html) range.insertNode(range.createContextualFragment(html));
    } else {
      body.innerHTML = html;
    }
    if (html.includes('<pre')) window.workstationCodeBlocks?.(body);
    return blocks.length <= 5000 && blocks.reduce((n, block) => n + block.length, 0) <= 2_000_000 ? blocks : null;
  }

  function setupPreview(area) {
    const pane = document.querySelector(area.dataset.preview || '');
    const host = area.closest('[data-preview-host]');
    if (!pane || !host) return;
    const toggle = document.querySelector('[data-preview-toggle]');
    const kind = area.dataset.previewKind || 'note';
    const body = pane.querySelector('[data-preview-body]') || pane;
    const heading = pane.querySelector('[data-preview-front]');
    const pathInput = document.querySelector('[data-editor-form] [name="path"]');
    // 没设过偏好时，宽窗口默认打开；窄窗口放不下两栏，始终单栏。
    let wanted = readCookie(PREVIEW_COOKIE) !== '0';
    let timer = 0;
    let request = null;
    let previous = null;
    let lastSent = null;

    const active = () => wanted && wide.matches;

    function cancelPending() {
      window.clearTimeout(timer);
      if (request) {
        request.abort();
        request = null;
        lastSent = null;
      }
    }

    async function refresh() {
      if (!active()) return;
      const raw = area.value;
      const front = kind === 'card' ? (document.querySelector(area.dataset.previewFront || '')?.value || '') : '';
      const path = pathInput?.value || '';
      const key = `${path}\u0000${front}\u0000${raw}`;
      if (key === lastSent) return;
      cancelPending();
      lastSent = key;
      const mine = request = new AbortController();
      try {
        const response = await fetch('/api/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          signal: mine.signal,
          body: JSON.stringify({ raw, kind, path, front, blocks: kind === 'note' })
        });
        const payload = await response.json();
        if (request !== mine) return;
        if (!response.ok) throw new Error(payload.message || String(response.status));
        pane.querySelector('.editor-preview-stale')?.remove();
        if (heading) heading.innerHTML = payload.frontHtml || '';
        if (Array.isArray(payload.blocks) && payload.blocks.length) {
          previous = updatePreviewBlocks(body, previous, payload.blocks);
        } else {
          previous = null;
          if (payload.error || !String(payload.html || '').trim()) {
            const note = document.createElement('p');
            note.className = 'editor-preview-note';
            note.textContent = payload.error || '写点什么，这里会显示排好的样子。';
            body.replaceChildren(note);
          } else {
            body.innerHTML = payload.html;
            window.workstationCodeBlocks?.(body);
          }
        }
        syncScroll();
      } catch {
        if (request !== mine) return;
        lastSent = null;
        if (pane.querySelector('.editor-preview-stale')) return;
        const notice = document.createElement('div');
        notice.className = 'editor-preview-stale';
        notice.setAttribute('role', 'status');
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'button small';
        retry.textContent = '重试';
        retry.addEventListener('click', refresh);
        notice.append('预览暂未更新', retry);
        pane.prepend(notice);
      } finally {
        if (request === mine) request = null;
      }
    }

    function schedule() {
      if (!active()) return;
      cancelPending();
      timer = window.setTimeout(refresh, 220);
    }

    // 预览跟着写作区滚：按滚动比例对齐，不追求逐行对应。
    function syncScroll() {
      if (!active()) return;
      const range = area.scrollHeight - area.clientHeight;
      const target = pane.scrollHeight - pane.clientHeight;
      if (range <= 0 || target <= 0) return;
      pane.scrollTop = (area.scrollTop / range) * target;
    }

    function apply({ animate = false } = {}) {
      const on = active();
      const wasOn = !pane.hidden;
      host.classList.toggle('has-preview', on);
      pane.hidden = !on;
      if (toggle) {
        toggle.hidden = !wide.matches;
        toggle.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
      if (on) {
        if (animate && !wasOn) window.workstationMotion?.enter?.(pane, { x: 8, y: 0 });
        refresh();
      } else {
        cancelPending();
        lastSent = previous = null;
        pane.querySelector('.editor-preview-stale')?.remove();
        body.replaceChildren();
        heading?.replaceChildren();
      }
    }

    toggle?.addEventListener('click', () => {
      wanted = !active();
      document.cookie = `${PREVIEW_COOKIE}=${wanted ? '1' : '0'}; Max-Age=${365 * 86400}; Path=/; SameSite=Strict`;
      apply({ animate: true });
    });
    wide.addEventListener('change', apply);
    area.addEventListener('input', schedule);
    pathInput?.addEventListener('input', schedule);
    pathInput?.addEventListener('change', schedule);
    area.addEventListener('scroll', syncScroll, { passive: true });
    if (kind === 'card') document.querySelector(area.dataset.previewFront || '')?.addEventListener('input', schedule);
    apply();
  }

  // ---------- 接线 ----------

  for (const area of areas) {
    // Tab 用来缩进以后，键盘用户需要一个离开写作区的办法：先按 Esc，下一次 Tab 照常移动焦点。
    let escapeArmed = false;

    area.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (suggestKey(event)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === 'Escape') { escapeArmed = true; return; }
      if (event.key === 'Tab') {
        if (escapeArmed) { escapeArmed = false; return; }
        indentSelection(area, event, event.shiftKey);
        return;
      }
      escapeArmed = false;
      if (event.key === 'Enter' && !event.shiftKey) continueList(area, event);
    });

    area.addEventListener('input', () => updateSuggest(area));
    area.addEventListener('click', () => { if (suggest) updateSuggest(area); });
    // 键盘挪动光标不触发 input：松开按键时看一眼，光标已经不在弹出时那段文字的末尾就关掉
    // （按新位置重算的话，End 会把后面的字也算进查询，回车照样整段替换）。接着打字会重新弹出。
    area.addEventListener('keyup', event => {
      if (!suggest || event.isComposing) return;
      if (suggestQueryAt(area) !== suggest.query) closeSuggest();
    });
    area.addEventListener('blur', closeSuggest);

    if (area.dataset.upload === '1') {
      let dragDepth = 0;
      const hasFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
      const setDropHighlight = on => area.classList?.toggle('is-drop-target', on);
      area.addEventListener('paste', event => {
        const files = imageFiles(event.clipboardData?.files);
        if (!files.length) return;
        event.preventDefault();
        uploadImages(area, files);
      });
      area.addEventListener('dragenter', event => {
        if (!hasFiles(event)) return;
        dragDepth += 1;
        setDropHighlight(true);
      });
      area.addEventListener('dragover', event => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        setDropHighlight(true);
      });
      area.addEventListener('dragleave', () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) setDropHighlight(false);
      });
      area.addEventListener('drop', event => {
        dragDepth = 0;
        setDropHighlight(false);
        const files = imageFiles(event.dataTransfer?.files);
        if (!files.length) return;
        event.preventDefault();
        uploadImages(area, files);
      });
    }

    if (area.dataset.preview) setupPreview(area);
  }

  window.addEventListener('scroll', event => {
    if (event.target !== popup) positionSuggest();
  }, { capture: true, passive: true });
  window.addEventListener('resize', () => {
    if (suggest) suggest.caret = null;
    positionSuggest();
  });
})();
