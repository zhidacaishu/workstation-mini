// 今日页「复习记录」热力图：悬停或键盘聚焦某一天时显示张数和日期（数字在前），
// 整张表只占一个 Tab 位，方向键逐日移动，Home / End 到这一行的头尾。
// 每格的完整说明也写在格子里给读屏软件，提示框只是给眼睛看的。
(() => {
  const grid = document.querySelector('[data-review-heatmap]');
  const tip = document.querySelector('[data-review-heatmap-tip]');
  const panel = document.querySelector('[data-review-activity]');
  if (!grid || !tip || !panel) return;

  // 窄窗口放不下半年时横向滚动，默认停在最近几周；放得下就不动，免得把左边的星期标签挤出去。
  const scroller = grid.closest('[data-heatmap-scroll]');
  let atEnd = true;
  let keyboardCell = null;
  let keyboardScroll = 0;
  if (scroller) {
    const followLatest = () => {
      if (atEnd) scroller.scrollLeft = scroller.scrollWidth;
      if (keyboardCell) {
        keyboardScroll = scroller.scrollLeft;
        show(keyboardCell);
      }
    };
    followLatest();
    const observer = new ResizeObserver(followLatest);
    observer.observe(scroller);
    observer.observe(grid);
    scroller.addEventListener('scroll', () => {
      atEnd = scroller.scrollWidth - scroller.clientWidth - scroller.scrollLeft <= 1;
      if (!keyboardCell || scroller.scrollLeft !== keyboardScroll) hide();
    }, { passive: true });
  }

  const dayCell = target => (target instanceof Element ? target.closest('td[data-row]') : null);

  // 提示框跟随格子，文字节点和进场动效只创建一次，连续经过格子不反复闪烁。
  const value = document.createElement('strong');
  const day = document.createElement('span');
  tip.append(value, day);
  let shown = null;
  function show(cell) {
    const entering = tip.hidden;
    if (shown !== cell) {
      const count = Number(cell.dataset.count) || 0;
      const label = count ? `${count} 张` : '没有复习';
      if (value.textContent !== label) value.textContent = label;
      day.textContent = cell.dataset.day || '';
      shown = cell;
    }
    if (entering) tip.hidden = false;
    const box = panel.getBoundingClientRect();
    const rect = cell.getBoundingClientRect();
    const width = tip.offsetWidth, height = tip.offsetHeight;
    const center = rect.left + rect.width / 2 - box.left;
    const x = Math.max(8, Math.min(center - width / 2, box.width - width - 8));
    const below = rect.top - height - 6 < (parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0);
    const y = (below ? rect.bottom + 6 : rect.top - height - 6) - box.top;
    tip.style.translate = `${Math.round(x)}px ${Math.round(y)}px`;
    if (entering) window.workstationMotion?.enter?.(tip, { y: below ? -3 : 3, duration: 120 });
  }

  function hide() {
    keyboardCell = null;
    tip.hidden = true;
  }

  // 格子之间有几像素空隙：指针经过空隙时不收起提示，离开整张表才收起，免得一闪一闪。
  grid.addEventListener('pointerover', event => {
    const cell = dayCell(event.target);
    if (cell) { keyboardCell = null; if (cell !== shown || tip.hidden) show(cell); }
  });
  grid.addEventListener('pointerleave', () => { if (!keyboardCell) hide(); });
  grid.addEventListener('focusin', event => {
    const cell = dayCell(event.target);
    if (!cell) return;
    keyboardCell = cell;
    keyboardScroll = scroller?.scrollLeft || 0;
    show(cell);
    // 原生聚焦会先横向滚动。等滚动位置确定后再校准提示框。
    requestAnimationFrame(() => {
      if (keyboardCell === cell && document.activeElement === cell) show(cell);
    });
  });
  grid.addEventListener('focusout', event => {
    if (!grid.contains(event.relatedTarget)) hide();
  });

  const STEPS = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] };
  grid.addEventListener('keydown', event => {
    const cell = dayCell(event.target);
    if (!cell || event.altKey || event.ctrlKey || event.metaKey) return;
    const row = Number(cell.dataset.row);
    const col = Number(cell.dataset.col);
    let target;
    if (STEPS[event.key]) {
      const [down, right] = STEPS[event.key];
      target = grid.querySelector(`td[data-row="${row + down}"][data-col="${col + right}"]`);
    } else if (event.key === 'Home' || event.key === 'End') {
      const inRow = grid.querySelectorAll(`td[data-row="${row}"]`);
      target = event.key === 'Home' ? inRow[0] : inRow[inRow.length - 1];
    } else {
      return;
    }
    event.preventDefault();
    if (!target || target === cell) return;
    cell.tabIndex = -1;
    target.tabIndex = 0;
    target.focus();
    if (scroller) {
      const rect = target.getBoundingClientRect();
      const left = grid.querySelector('tbody th').getBoundingClientRect().right + 3;
      const right = scroller.getBoundingClientRect().right - 3;
      if (rect.left < left) scroller.scrollLeft += rect.left - left;
      else if (rect.right > right) scroller.scrollLeft += rect.right - right;
      keyboardScroll = scroller.scrollLeft;
    }
  });
})();
