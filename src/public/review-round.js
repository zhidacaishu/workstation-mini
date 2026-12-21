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

  async function showResume() {
    const link = document.querySelector('[data-resume-any], [data-resume-deck]');
    if (!link) return;
    link.hidden = true;
    const saved = read();
    if (!saved?.remaining.length || (link.hasAttribute('data-resume-deck') && saved.deck !== link.dataset.resumeDeck)) return;
    try {
      const { cards } = await load(saved, true);
      const counts = new Map(cards.map(card => [card.id, card.reviewCount]));
      if (!saved.remaining.some(item => counts.get(item.id) === item.reviewCount)) return;
      link.href = url(saved);
      link.hidden = false;
    } catch { /* 保留服务端的复习入口。 */ }
  }
  window.addEventListener('pageshow', showResume);
})();
