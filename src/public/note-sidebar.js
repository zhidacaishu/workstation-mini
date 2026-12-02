(() => {
  // 来源笔记本身可能没有侧栏，行锚落点的提示仍须生效。
  let flashed, clearFlash;
  function flashAnchor() {
    flashed?.classList.remove('is-anchor-flash');
    clearTimeout(clearFlash);
    const id = location.hash.slice(1);
    flashed = /^L[1-9]\d*$/.test(id) ? document.getElementById(id) : null;
    if (!flashed?.closest('.prose')) return;
    flashed.classList.add('is-anchor-flash');
    clearFlash = setTimeout(() => flashed?.classList.remove('is-anchor-flash'), 900);
  }
  window.addEventListener('hashchange', flashAnchor);
  flashAnchor();

  let boundSidebar;
  function initSidebar(sidebar = document.querySelector('[data-note-sidebar]'), initialLoad = false) {
    if (!sidebar || sidebar === boundSidebar) return;
    boundSidebar = sidebar;

    for (const button of sidebar.querySelectorAll('.backlink-toggle')) {
      button.addEventListener('click', () => {
        const extra = document.getElementById(button.getAttribute('aria-controls'));
        const expanded = extra.hidden;
        extra.hidden = !expanded;
        button.setAttribute('aria-expanded', String(expanded));
        button.textContent = expanded ? '收起摘录' : button.dataset.moreLabel;
      });
    }

    const tablist = sidebar.querySelector('.note-sidebar-tabs');
    const tabs = [...sidebar.querySelectorAll('[data-note-tab]')];
    const panels = [...sidebar.querySelectorAll('[data-note-panel]')];
    const syncIndicator = window.workstationMotion?.attachIndicator?.(tablist, {
      selector: '[data-note-tab]',
      isActive: item => item.getAttribute('aria-selected') === 'true'
    });
    function revealCurrent() {
      const panel = sidebar.querySelector('[data-note-panel="outline"]');
      const link = panel.querySelector('[aria-current="location"]');
      if (!link || panel.hidden) return;
      const bounds = panel.getBoundingClientRect(), item = link.getBoundingClientRect();
      if (item.top < bounds.top) panel.scrollTop += item.top - bounds.top;
      else if (item.bottom > bounds.bottom) panel.scrollTop += item.bottom - bounds.bottom;
    }
    function selectTab(tab, focus = false) {
      const prevIndex = tabs.findIndex(item => item.getAttribute('aria-selected') === 'true');
      const nextIndex = tabs.indexOf(tab);
      for (const item of tabs) {
        const selected = item === tab;
        item.setAttribute('aria-selected', String(selected));
        item.tabIndex = selected ? 0 : -1;
      }
      syncIndicator?.();
      let shownPanel = null;
      for (const panel of panels) {
        const show = panel.dataset.notePanel === tab.dataset.noteTab;
        panel.hidden = !show;
        if (show) shownPanel = panel;
      }
      if (shownPanel && prevIndex !== -1 && prevIndex !== nextIndex) {
        window.workstationMotion?.enter?.(shownPanel, { x: nextIndex > prevIndex ? 8 : -8, y: 0, duration: window.workstationMotion.DUR?.fast });
      }
      if (tab.dataset.noteTab === 'outline') revealCurrent();
      if (focus) tab.focus();
    }
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => selectTab(tab));
      tab.addEventListener('keydown', event => {
        let next;
        if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = tabs.length - 1;
        else return;
        event.preventDefault();
        selectTab(tabs[next], true);
      });
    });

    if (initialLoad && location.hash === '#note-panel-backlinks') {
      selectTab(tabs.find(tab => tab.dataset.noteTab === 'backlinks'));
      document.getElementById('note-panel-backlinks').scrollIntoView({ block: 'nearest' });
    }

    const entries = [...sidebar.querySelectorAll('[data-outline-target]')].map(link => ({
      link, heading: document.getElementById(link.dataset.outlineTarget)
    })).filter(entry => entry.heading);
    if (!entries.length) return;

    let current;
    let navigationTarget;
    let handledHash;
    function activate(entry) {
      if (!entry || entry === current) return;
      current?.link.removeAttribute('aria-current');
      entry.link.setAttribute('aria-current', 'location');
      current = entry;
      // 只滚动目录面板，避免跟随当前章节时把正文也带走。
      revealCurrent();
    }
    function updateCurrent() {
      // 短尾部不能把所选标题滚到顶端；保留明确选择，直到用户主动滚动正文。
      if (navigationTarget) { activate(navigationTarget); return; }
      // 标题按正文顺序排列。直接查找越过阅读线的最后一个标题，
      // 图片、字体和窗口改变布局后也无需维护一份容易过期的坐标表。
      let low = 0;
      let high = entries.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (entries[mid].heading.getBoundingClientRect().top <= 64) low = mid + 1;
        else high = mid;
      }
      let active = entries[Math.max(0, low - 1)];
      if (window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2) active = entries.at(-1);
      activate(active);
    }
    let scheduled = false;
    function scheduleUpdate() {
      if (scheduled) return;
      scheduled = true;
      window.requestAnimationFrame(() => { scheduled = false; updateCurrent(); });
    }
    function keepReadingPosition() {
      navigationTarget = current || entries[0];
      activate(navigationTarget);
    }
    function onFragmentClick(link, select) {
      link?.addEventListener('click', event => {
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        handledHash = link.hash;
        select();
      });
    }
    onFragmentClick(document.querySelector('.note-navigation-jump'), keepReadingPosition);
    function selectFragment() {
      const hash = window.location.hash;
      // 目录点击已同步选中该章节。后到的 hashchange 或 load 仍需尊重其间的手动翻页。
      if (hash === handledHash) { scheduleUpdate(); return; }
      handledHash = hash;
      let target;
      try { target = document.getElementById(decodeURIComponent(hash.slice(1))); } catch {}
      if (target === sidebar) { keepReadingPosition(); return; }
      // 兼容已有双链的 H 标题别名和 L 行号锚点。
      if (target?.classList.contains('heading-anchor')) target = target.nextElementSibling;
      const entry = entries.find(item => item.heading === target);
      navigationTarget = entry;
      if (entry) activate(entry);
      else scheduleUpdate();
    }
    function releaseNavigation(event) {
      if (!sidebar.contains(event.target)) navigationTarget = undefined;
    }
    entries.forEach(entry => onFragmentClick(entry.link, () => {
      navigationTarget = entry;
      activate(entry);
    }));
    // 短目录上的滚轮也会连锁滚动正文；独立目录未触发 window scroll 时不会更新高亮。
    const releaseScrollNavigation = () => { navigationTarget = undefined; };
    window.addEventListener('wheel', releaseScrollNavigation, { passive: true });
    window.addEventListener('touchstart', releaseScrollNavigation, { passive: true });
    window.addEventListener('pointerdown', releaseNavigation, { passive: true });
    window.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      // 标签自己消费的方向/Home/End已由defaultPrevented保护；未消费的翻页键仍会滚正文。
      // Space在按钮/标签上用于激活控件，不算正文滚动。
      if (event.key === ' ' && event.target.closest?.('button, [role="tab"]')) return;
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) navigationTarget = undefined;
    });
    window.addEventListener('scroll', scheduleUpdate, { passive: true });
    window.addEventListener('resize', scheduleUpdate);
    window.addEventListener('hashchange', selectFragment);
    window.addEventListener('load', selectFragment, { once: true });
    selectFragment();
  }

  let refreshId = 0;
  async function refreshLinkedCards() {
    const id = ++refreshId;
    const response = await fetch(location.href, { headers: { Accept: 'text/html' }, cache: 'no-store' });
    if (!response.ok) return;
    const html = await response.text();
    if (id !== refreshId) return; // 连续建卡时，只应用最后一次刷新。
    const page = new DOMParser().parseFromString(html, 'text/html');
    const freshSidebar = page.querySelector('[data-note-sidebar]');
    if (!freshSidebar) return;

    const sidebar = document.querySelector('[data-note-sidebar]');
    if (sidebar) {
      const cards = sidebar.querySelector('[data-linked-cards]');
      const freshCards = freshSidebar.querySelector('[data-linked-cards]');
      const badgeSelector = '[data-note-tab="backlinks"] .note-sidebar-count';
      const badge = sidebar.querySelector(badgeSelector);
      const freshBadge = freshSidebar.querySelector(badgeSelector);
      if (!cards || !freshCards || !badge || !freshBadge) return;
      // 只替换关联卡片，保留当前标签、面板滚动位置和已展开的反向链接。
      const panel = cards.parentElement;
      const scrollTop = panel.scrollTop;
      cards.replaceWith(freshCards);
      badge.textContent = freshBadge.textContent;
      if (!panel.hidden) panel.scrollTop = scrollTop;
      return;
    }

    const layout = document.querySelector('.note-layout.is-single');
    const meta = layout?.querySelector('.note-meta');
    const jump = page.querySelector('.note-navigation-jump');
    const existingJump = meta?.querySelector('.note-navigation-jump');
    if (!meta || (!existingJump && !jump)) return;
    layout.classList.remove('is-single');
    if (!existingJump) meta.prepend(jump);
    layout.append(freshSidebar);
    initSidebar(freshSidebar);
  }

  window.workstationNoteSidebar = { init: initSidebar, refreshLinkedCards };
  initSidebar(document.querySelector('[data-note-sidebar]'), true);
})();
