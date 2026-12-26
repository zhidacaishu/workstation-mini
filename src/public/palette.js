(() => {
  const dialog = document.getElementById('palette');
  const input = dialog?.querySelector('.palette-input');
  const list = dialog?.querySelector('.palette-list');
  const status = dialog?.querySelector('.palette-status');
  const postForm = document.getElementById('palette-post');
  if (!dialog || !input || !list || !postForm) return;

  const readOnly = dialog.dataset.readonly === '1';
  const ui = window.workstationUI || {};
  const notify = ui.notify || (() => {});
  const requestJson = ui.requestJson || (async (url, options = {}) => {
    const response = await fetch(url, {
      ...options,
      headers: { Accept: 'application/json', ...(options.headers || {}) }
    });
    const payload = await response.json().catch(() => ({}));
    if (response.ok === false) throw new Error(payload.message || `请求失败（${response.status}）`);
    return payload;
  });

  let items = [];
  let activeIndex = 0;
  let selectedKey = null;
  let pointer = null;
  let requestToken = 0;
  let opener = null;
  let debounce = 0;
  let requestController = null;
  let composing = false;
  const hasOpenDialog = ui.hasOpenDialog || (except =>
    [...(document.querySelectorAll?.('dialog[open]') || [])].some(candidate => candidate !== except));
  // app.js 正常情况下会提供这个判定；这里的兜底必须和它同样分平台，
  // 否则 app.js 万一没加载，macOS 上的 Ctrl+K 又会把系统的「删到行尾」抢走。
  const isExactPrimaryShortcut = ui.isExactPrimaryShortcut || ((event, key) => {
    if (event.key?.toLowerCase() !== key.toLowerCase()) return false;
    if (event.altKey || event.shiftKey) return false;
    return document.body?.dataset?.primaryModifier === 'meta'
      ? Boolean(event.metaKey) && !event.ctrlKey
      : Boolean(event.ctrlKey) && !event.metaKey;
  });

  function submitPost(action, fields = {}) {
    postForm.action = action;
    postForm.replaceChildren();
    for (const [name, value] of Object.entries(fields)) {
      const field = document.createElement('input');
      field.type = 'hidden';
      field.name = name;
      field.value = value;
      postForm.append(field);
    }
    postForm.submit();
  }

  function navigate(href) {
    window.location.href = href;
  }

  let reindexPending = false;
  let reloadTimer = null;

  function commandCatalog(query) {
    const localGraph = document.getElementById('note-local-graph');
    return [
      {
        // 输入里带斜杠或 .md 的当作路径，其余当作标题：新笔记按标题自动生成路径。
        label: '新建笔记',
        hint: query ? (/[\\/]|\.md$/i.test(query) ? `路径 ${query}` : `标题「${query}」`) : '',
        icon: '写入',
        writes: true,
        fallback: true,
        defaultVisible: true,
        run: () => navigate(query
          ? `/new?${/[\\/]|\.md$/i.test(query) ? 'path' : 'title'}=${encodeURIComponent(query)}`
          : '/new')
      },
      {
        label: '计划',
        hint: '',
        icon: '工具',
        defaultVisible: true,
        run: () => navigate('/plan')
      },
      {
        label: '今日',
        hint: '',
        icon: '页面',
        keywords: ['首页', 'today'],
        run: () => navigate('/')
      },
      {
        label: '全部笔记',
        hint: '',
        icon: '页面',
        keywords: ['笔记', '资料库', 'notes'],
        run: () => navigate('/search')
      },
      {
        label: '研究项目',
        hint: '',
        icon: '页面',
        keywords: ['项目', '看板', 'board'],
        run: () => navigate('/board/experiment')
      },
      {
        label: '新建研究项目',
        hint: '预填项目状态与实验字段',
        icon: '写入',
        writes: true,
        keywords: ['项目', '实验'],
        run: () => navigate('/new?folder=experiments')
      },
      {
        label: '月历',
        hint: '',
        icon: '工具',
        keywords: ['日历', 'calendar'],
        run: () => navigate('/plan?view=calendar')
      },
      {
        label: '截止日期',
        hint: '',
        icon: '工具',
        run: () => navigate('/plan?view=list&filter=deadlines')
      },
      {
        label: '卡组总览',
        hint: '',
        icon: '复习',
        keywords: ['复习', '卡片', 'decks'],
        run: () => navigate('/decks')
      },
      {
        label: '全部卡片',
        hint: '',
        icon: '复习',
        keywords: ['卡片', 'cards'],
        run: () => navigate('/cards')
      },
      {
        label: '开始复习',
        hint: '',
        icon: '复习',
        keywords: ['复习', 'review'],
        run: () => navigate('/review')
      },
      {
        label: '关系图谱', hint: '浏览全库双链与标签', icon: '工具',
        keywords: ['图谱', '双链', 'graph'], run: () => navigate('/graph')
      },
      ...(localGraph ? [{
        label: '在局部图谱中查看当前笔记', hint: '', icon: '工具',
        keywords: ['图谱', '关系图谱', 'graph'],
        run: () => navigate(localGraph.getAttribute('href'))
      }] : []),
      {
        label: '历史与草稿',
        hint: '查看旧版本与未保存草稿',
        icon: '工具',
        keywords: ['版本', '恢复', '草稿', 'history'],
        run: () => navigate('/history')
      },
      {
        label: '资料库健康',
        hint: '检查索引、断链与 Git 状态',
        icon: '工具',
        keywords: ['健康', '断链', '诊断', 'health'],
        run: () => navigate('/health')
      },
      ...(window.workstationDesktop?.openSettings ? [{
        label: '打开设置',
        hint: '资料库、外观与 Git 同步',
        icon: '设置',
        keywords: ['设置', '同步', '外观', '主题', 'settings'],
        run: () => window.workstationDesktop.openSettings()
      }] : []),
      {
        label: '上手指南',
        hint: '上手清单、语法速查与 Git 同步',
        icon: '帮助',
        keywords: ['帮助', '新手', '指引', '导览', '快捷键', 'git', 'help', 'guide'],
        run: () => navigate('/guide')
      },
      {
        label: query ? `全文搜索「${query}」` : '全文搜索',
        hint: '',
        icon: '搜索',
        fallback: true,
        run: () => navigate(`/search?q=${encodeURIComponent(query)}`)
      },
      {
        label: '重新扫描索引',
        hint: reindexPending ? '扫描正在进行' : '保留现有结果并强制重读 Markdown',
        icon: '维护',
        defaultVisible: true,
        run: async () => {
          if (reindexPending) {
            notify('索引扫描正在进行。', { type: 'info' });
            return;
          }
          reindexPending = true;
          try {
            const stats = await requestJson('/api/reindex', { method: 'POST' });
            const summary = stats.phase === 'degraded'
              ? `扫描完成，仍有 ${stats.failureTotal} 篇笔记需要处理。`
              : `索引扫描完成：新增 ${stats.added} / 更新 ${stats.updated}`;
            const tone = stats.phase === 'degraded' ? 'info' : 'success';
            const shouldSkipReload = () => Boolean(
              window.workstationUI?.hasUnsavedWork?.()
              || document.querySelector?.('[data-editor-form], [data-card-editor], #reviewer:not([hidden])')
              || window.workstationCalendar?.hasUnsavedChanges?.()
              || window.workstationPlan?.hasUnsavedChanges?.()
              || window.workstationPlan?.hasPendingUpdate?.()
            );
            if (shouldSkipReload()) {
              notify(summary, {
                ...(stats.phase === 'degraded' ? { type: 'info' } : {}),
                action: { label: '刷新页面', onClick: () => window.location.reload() }
              });
            } else {
              if (stats.phase === 'degraded') notify(summary, { type: 'info' });
              else notify(summary);
              if (reloadTimer) clearTimeout(reloadTimer);
              reloadTimer = setTimeout(() => {
                reloadTimer = null;
                reindexPending = false;
                if (shouldSkipReload()) {
                  notify('索引已更新，当前输入已保留。', {
                    type: 'info',
                    action: { label: '刷新页面', onClick: () => window.location.reload() }
                  });
                  return;
                }
                window.location.reload();
              }, 650);
            }
          } catch (error) {
            notify(`重新扫描索引失败：${error.message}`, { type: 'error' });
          } finally {
            if (!reloadTimer) reindexPending = false;
          }
        }
      }
    ].filter(command => !(readOnly && command.writes));
  }

  function commands(query) {
    const all = commandCatalog(query);
    if (!query) {
      return { matched: [], fallback: all.filter(command => command.defaultVisible) };
    }

    const needle = query.toLowerCase();
    // 输入的就是「新建」「新建笔记」这类命令名的开头：给一个不带标题的「新建笔记」，
    // 排在最前面。否则回车会打开一篇标题里带「新建」的笔记，或者新建一篇叫「新建笔记」的笔记。
    const exactNew = !readOnly && needle.length >= 2 && '新建笔记'.startsWith(needle)
      ? [{ label: '新建笔记', hint: '', icon: '写入', writes: true, run: () => navigate('/new') }]
      : [];
    return {
      matched: [...exactNew, ...all.filter(command => !command.fallback && (
        command.label.toLowerCase().includes(needle)
        // 别名只按词头匹配，而且至少两个字符：单个字母不该把命令顶到笔记前面。
        || (needle.length >= 2 && (command.keywords || []).some(keyword => keyword.startsWith(needle)))
      ))],
      fallback: all.filter(command => command.fallback && !(exactNew.length && command.label === '新建笔记'))
    };
  }

  function setStatus(message, isError = false) {
    if (!status) return;
    status.textContent = message;
    status.classList?.toggle('is-error', isError);
  }

  function updateItemActiveState(item, index) {
    const active = index === activeIndex;
    item.className = `palette-item${active ? ' active' : ''}`;
    item.setAttribute('aria-selected', String(active));
  }

  function updateActiveItem({ scroll = false } = {}) {
    [...list.children].forEach(updateItemActiveState);
    const active = list.children[activeIndex];
    if (!active) {
      input.removeAttribute?.('aria-activedescendant');
      return;
    }
    input.setAttribute('aria-activedescendant', active.id);
    if (scroll) active.scrollIntoView?.({ block: 'nearest' });
  }

  function selectItem(index, scroll = false) {
    activeIndex = index;
    selectedKey = items[index]?.key ?? null;
    updateActiveItem({ scroll });
  }

  function render() {
    list.replaceChildren();
    items.forEach((item, index) => {
      const option = document.createElement('li');
      option.id = `palette-option-${index}`;
      option.setAttribute('role', 'option');
      updateItemActiveState(option, index);

      const icon = document.createElement('span');
      if (item.icon === '笔记') {
        // 结果几乎全是笔记，每行都写「笔记」是重复信息：只放一个淡色的文档图标
        // （样式里画）占住同一列，命令（写入、搜索……）照旧用文字标签。
        icon.className = 'palette-icon is-note';
        icon.setAttribute('aria-hidden', 'true');
      } else {
        icon.className = 'palette-icon';
        icon.textContent = item.icon || '项目';
      }

      const label = document.createElement('span');
      label.className = 'palette-label';
      label.textContent = item.label;

      option.append(icon, label);
      if (item.hint) {
        const hint = document.createElement('span');
        hint.className = 'palette-hint-text';
        hint.title = hint.textContent = item.hint;
        option.append(hint);
      }

      // 异步结果插入鼠标下方时也会触发 mouseenter，原地未移动不算新的选择。
      const pointAt = event => {
        if (pointer && pointer.x === event.clientX && pointer.y === event.clientY) return;
        pointer = { x: event.clientX, y: event.clientY };
        if (selectedKey !== item.key) selectItem(index);
      };
      option.addEventListener('mouseenter', pointAt);
      option.addEventListener('mousemove', pointAt);
      const pendingNote = !fresh && item.icon === '笔记';
      if (pendingNote) option.setAttribute('aria-disabled', 'true');
      option.addEventListener('click', () => {
        if (!list.inert && !pendingNote) choose(index);
      });
      list.append(option);
    });
    updateActiveItem({ scroll: selectedKey !== null });
  }

  // 同名笔记从最近一级父目录开始比较，同一目录下用文件名区分。
  function noteHint(row, results) {
    const section = ({ experiments: '研究项目', research: '研究笔记', calendar: '月历备注', learning: '学习笔记', reading: '阅读笔记', inbox: '收件箱', cards: '卡片' })[row.section] || row.section || '';
    const duplicates = results.filter(other => other !== row && other.title === row.title);
    if (!row.title || !duplicates.length) return section;
    const parts = row.path.split('/');
    const file = parts.pop();
    const others = duplicates.map(other => other.path.split('/').slice(0, -1));
    const sameFolder = others.some(path => path.join('/') === parts.join('/'));
    const suffix = (path, depth) => path.slice(-depth).join('/');
    if (!sameFolder) {
      for (let depth = 1; depth <= parts.length; depth++) {
        const parent = suffix(parts, depth);
        if (!others.some(path => suffix(path, depth) === parent)) {
          return [section, parent].filter(Boolean).join(' · ');
        }
      }
    }
    const hint = duplicates.some(other => other.path.split('/').at(-1) === file) ? row.path : file;
    return [section, hint].filter(Boolean).join(' · ');
  }

  // 当前列表是不是已经对应输入框里的内容。没对上之前按回车，要等搜索结果回来再选，
  // 不能选中上一轮留下的结果，也不能什么都不做。
  let settled = Promise.resolve();
  let fresh = true;

  async function refresh() {
    const query = input.value.trim();
    const token = ++requestToken;
    requestController?.abort();
    requestController = typeof AbortController === 'function' ? new AbortController() : null;
    // 命令是本地的，立刻按新输入排出来；笔记搜索结果到了再补上。
    // 旧结果先留着，列表不会每按一个键就清空再填回、上下跳动。
    const { matched, fallback } = commands(query);
    for (const item of [...matched, ...fallback]) item.key = 'cmd:' + item.label;
    list.inert = false;
    list.setAttribute('aria-busy', 'true');
    items = [...matched, ...items.filter(item => item.icon === '笔记'), ...fallback];
    activeIndex = 0;
    render();
    setStatus(query ? '正在搜索…' : '正在加载最近笔记…');

    let notes = [];
    let searchError = null;
    try {
      const payload = await requestJson(`/api/search?q=${encodeURIComponent(query)}`, {
        signal: requestController?.signal
      });
      const results = (payload.results || []).slice(0, 6);
      notes = results.map(row => ({
        key: 'note:' + row.path,
        label: row.title || row.path,
        hint: noteHint(row, results),
        icon: '笔记',
        run: () => navigate(`/note/${row.path.split('/').map(encodeURIComponent).join('/')}`)
      }));
    } catch (error) {
      if (error.name !== 'AbortError') searchError = error;
    }

    if (token !== requestToken) return;
    requestController = null;

    items = [...matched, ...notes, ...fallback];
    activeIndex = Math.max(0, items.findIndex(item => item.key === selectedKey));
    fresh = true;
    list.removeAttribute('aria-busy');
    render();

    if (searchError) {
      setStatus(`搜索暂时不可用：${searchError.message}。仍可使用下方命令。`, true);
    } else if (query && notes.length === 0 && matched.length === 0) {
      setStatus('没有直接匹配，可继续全文搜索。');
    } else if (!query && notes.length === 0) {
      setStatus('没有最近笔记，可从下面的命令开始。');
    } else {
      setStatus(query ? `找到 ${notes.length} 篇笔记` : `最近 ${notes.length} 篇笔记`);
    }
  }

  function choose(index) {
    const item = items[index];
    if (!item) return;
    dialog.close();
    item.run();
  }

  function open() {
    if (dialog.open || hasOpenDialog(dialog)) return false;
    opener = document.activeElement;
    input.value = '';
    selectedKey = null;
    pointer = null;
    items = [];
    render();
    dialog.showModal();
    input.setAttribute('aria-expanded', 'true');
    input.focus?.();
    fresh = false;
    settled = refresh();
    return true;
  }

  dialog.addEventListener('close', () => {
    if (dialog.open) return; // 关闭事件送达前，快捷键可能已重新打开面板。
    requestToken += 1;
    requestController?.abort();
    requestController = null;
    if (debounce) clearTimeout(debounce);
    debounce = 0;
    input.removeAttribute?.('aria-activedescendant');
    input.setAttribute('aria-expanded', 'false');
    const target = opener && opener !== document.body && opener.isConnected !== false
      ? opener
      : document.getElementById('main-content');
    opener = null;
    if (!hasOpenDialog(dialog)) target?.focus?.({ preventScroll: true });
  });

  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });

  document.addEventListener('keydown', event => {
    if (!isExactPrimaryShortcut(event, 'k')) return;
    if (dialog.open) {
      event.preventDefault();
      dialog.close();
    } else if (open()) {
      event.preventDefault();
    }
  });

  for (const trigger of document.querySelectorAll('[data-palette-open]')) {
    trigger.addEventListener('click', open);
  }

  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => {
    composing = false;
    scheduleRefresh(120);
  });
  function scheduleRefresh(delay) {
    fresh = false;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = 0;
      settled = refresh();
    }, delay);
  }

  input.addEventListener('input', event => {
    selectedKey = null;
    fresh = false;
    list.inert = true;
    list.setAttribute('aria-busy', 'true');
    // 旧查询的请求立刻作废：它的结果到了也不再显示。
    requestToken += 1;
    requestController?.abort();
    requestController = null;
    if (composing || event.isComposing) {
      if (debounce) clearTimeout(debounce);
      return;
    }
    scheduleRefresh(120);
  });

  input.addEventListener('keydown', event => {
    if (composing || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      selectItem((activeIndex + 1) % Math.max(items.length, 1), true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      selectItem((activeIndex - 1 + items.length) % Math.max(items.length, 1), true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (fresh) {
        choose(activeIndex);
        return;
      }
      // 输入后马上回车：先把这次搜索做完，再执行用户选中的项。
      if (debounce) {
        clearTimeout(debounce);
        debounce = 0;
        settled = refresh();
      }
      const token = requestToken;
      settled.then(() => {
        if (token === requestToken && dialog.open) choose(activeIndex);
      });
    }
  });
})();
