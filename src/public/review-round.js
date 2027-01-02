// 当前窗口保存最近一轮的位置和评分摘要。卡片内容始终从资料库重新读取。
(() => {
  const key = 'review-round-v1';

  function read() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(key));
      if (typeof saved?.token !== 'string' || typeof saved.deck !== 'string' || !Number.isInteger(saved.steps)
        || !Array.isArray(saved.reviewed) || !Array.isArray(saved.relearned) || !Array.isArray(saved.remaining)) return null;
      // v1 的全库/卡组快照没有 note、mode；它们只属于原范围，不能在一篇笔记的复习中恢复。
      const { note = '', mode = '' } = saved;
      if (typeof note !== 'string' || (note && saved.deck) || (mode !== '' && !(mode === 'all' && note))) return null;
      return { ...saved, note, mode };
    } catch { return null; }
  }

  function write(snapshot) {
    try {
      if (snapshot) sessionStorage.setItem(key, JSON.stringify(snapshot));
      else sessionStorage.removeItem(key);
      return true;
    } catch { return false; } // 存储满时仍可继续本轮，不把未写入的数据当成可恢复进度。
  }

  function url({ deck, note, mode, token }) {
    const params = new URLSearchParams();
    if (deck) params.set('deck', deck);
    if (note) params.set('note', note);
    if (mode) params.set('mode', mode);
    params.set('round', token);
    return '/review?' + params.toString();
  }

  async function load(snapshot, preview = false) {
    const ids = new Set(snapshot.remaining.map(item => item.id));
    if (snapshot.undo) ids.add(snapshot.undo.id);
    const { deck, note, mode } = snapshot;
    return window.workstationUI.requestJson('/api/review-round', {
      method: 'POST', json: { deck, ...(note && { note }), ...(mode && { mode }), ids: [...ids], preview }
    });
  }

  const api = { read, write, url, load };
  window.workstationRound = api;

  const findResumeLink = () => document.querySelector('[data-resume-any], [data-resume-deck]');

  // 先按本窗口的记录决定「继续上轮」显不显示；返回可以继续的那一轮。
  function offerResume(link) {
    const saved = read();
    const resumable = Boolean(saved?.remaining.length)
      && (!link.hasAttribute('data-resume-deck') || saved.deck === link.dataset.resumeDeck);
    if (resumable) link.href = url(saved);
    link.hidden = !resumable;
    return resumable ? saved : null;
  }

  // 再核对资料库：剩下的卡都已经在别处复习过或删除了，就收起入口。
  async function verifyResume() {
    const link = findResumeLink();
    const saved = link && offerResume(link);
    if (!saved) return;
    try {
      const { cards } = await load(saved, true);
      const counts = new Map(cards.map(card => [card.id, card.reviewCount]));
      link.hidden = !saved.remaining.some(item => counts.get(item.id) === item.reviewCount);
    } catch { link.hidden = true; } // 核对不了就只留服务端的复习入口。
  }

  // 卡组页和卡片页在 <head> 里同步加载这个脚本：链接一解析出来就决定显不显示，赶在首次绘制
  // 之前。等整页画完再显示的话，标题栏的按钮会被它挤开，窄窗口还会多折一行。
  if (document.readyState === 'loading') {
    const observer = new MutationObserver(() => {
      const link = findResumeLink();
      if (!link) return;
      observer.disconnect();
      offerResume(link);
    });
    observer.observe(document, { childList: true, subtree: true });
  }
  window.addEventListener('pageshow', verifyResume);
})();
