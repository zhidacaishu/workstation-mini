(() => {
  const nav = document.querySelector('[data-nav="review"]');
  if (!nav) return;
  const today = document.querySelector('.desk-review');
  if (document.body.dataset.pagePath === '/') {
    const initialClientDate = new Date().toDateString();
    let reloading = false;
    function checkDate() {
      if (document.hidden || reloading || new Date().toDateString() === initialClientDate) return;
      if (window.workstationTasks?.hasQuickDraft?.() || document.querySelector('[data-quick-add] [name="text"]')?.value) return;
      reloading = true;
      window.location.reload();
    }
    window.addEventListener('focus', checkDate);
    document.addEventListener('visibilitychange', checkDate);
  }
  let pending;
  let timer;

  function display(due, fresh) {
    let badge = nav.querySelector('.nav-badge');
    if (!due) badge?.remove();
    else {
      const label = due + ' 张到期';
      let created = false;
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'nav-badge';
        nav.append(badge);
        created = true;
      }
      if (badge.title !== label) {
        const changed = !created && Boolean(badge.title);
        badge.title = label;
        badge.removeAttribute('aria-label');
        // 与服务端一致：两个读屏提示之间只有数字文本。连续评分仍更新
        // 完整数量和动效，显示值同为 99+ 时无需重建节点、触发重新布局。
        const count = due > 99 ? '99+' : String(due);
        const number = badge.childNodes[1];
        if (number?.nodeType === 3) {
          if (number.data !== count) number.data = count;
        } else {
          const comma = document.createElement('span');
          comma.className = 'visually-hidden';
          comma.textContent = '，';
          const suffix = document.createElement('span');
          suffix.className = 'visually-hidden';
          suffix.textContent = ' 张到期';
          badge.replaceChildren(comma, document.createTextNode(count), suffix);
        }
        if (created) window.workstationMotion?.enter?.(badge, { y: 0, scale: 0.84, easing: window.workstationMotion.EASE_SPRING });
        else if (changed) window.workstationMotion?.pulse?.(badge, { scale: 1.08 });
      }
    }
    if (!today) return;
    const totalEl = today.querySelector('strong');
    const nextTotal = String(due + fresh);
    const totalChanged = Boolean(totalEl && totalEl.textContent && totalEl.textContent !== nextTotal);
    if (totalEl) totalEl.textContent = nextTotal;
    today.querySelector('[data-review-due]').textContent = due;
    today.querySelector('[data-review-fresh]').textContent = fresh;
    today.hidden = !due && !fresh;
    if (totalChanged && !today.hidden) window.workstationMotion?.pulse?.(totalEl, { scale: 1.08 });
  }

  function stop() {
    clearTimeout(timer);
    pending?.abort();
    pending = null;
  }

  function schedule(nextDue) {
    const remaining = Date.parse(nextDue) - Date.now();
    const delay = Number.isFinite(remaining) ? Math.max(250, Math.min(60000, remaining)) : 60000;
    timer = setTimeout(refresh, delay);
  }

  // 评分响应比评分前发出的轮询新。取消旧请求和它的计时器，仍在下张卡到期时复核。
  function afterAnswer(counts) {
    if (!Number.isInteger(counts?.due) || !Number.isInteger(counts.fresh)) return refresh();
    stop();
    if (document.hidden) return;
    display(counts.due, counts.fresh);
    schedule(counts.nextDue);
  }

  async function refresh() {
    stop();
    if (document.hidden) return;
    const request = new AbortController();
    pending = request;
    let next;
    try {
      const response = await fetch('/api/review-counts', { signal: request.signal, cache: 'no-store' });
      if (!response.ok) return;
      const { due, fresh, nextDue } = await response.json();
      if (request.signal.aborted) return;
      display(due, fresh);
      next = nextDue;
    } catch { /* 暂时无法读取时保留上次的数字，稍后重试。 */ }
    finally {
      if (pending === request) {
        pending = null;
        if (!document.hidden) schedule(next);
      }
    }
  }

  window.workstationReviewCounts = { refresh, afterAnswer };
  window.addEventListener('pageshow', refresh);
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('pagehide', stop);
})();
