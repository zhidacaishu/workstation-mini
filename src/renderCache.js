// V8 的子串和拼接串可能引用整篇原文。只在入缓存时复制实际需要的
// UTF-16 码元，保留代理项（包括被预览长度上限截开的字符）。
function detached(text) {
  return Buffer.from(text, 'utf16le').toString('utf16le');
}

function createRenderCache({ limit, maxChars, maxOutput }) {
  const entries = new Map();
  let chars = 0;

  function get(key) {
    const entry = entries.get(key);
    if (!entry) return undefined;
    // 刷新 LRU 时用原来的独立字符串，不能重新保留这次查找传来的切片。
    entries.delete(key);
    entries.set(entry.key, entry);
    return entry.html;
  }

  function remove(entry) {
    entries.delete(entry.key);
    chars -= entry.key.length + entry.html.length;
  }

  function set(key, html) {
    const cost = key.length + html.length;
    if (limit <= 0 || html.length > maxOutput || cost > maxChars) return;
    const previous = entries.get(key);
    if (previous) remove(previous);
    while (entries.size >= limit || chars + cost > maxChars) {
      remove(entries.values().next().value);
    }
    const entry = { key: detached(key), html: detached(html) };
    entries.set(entry.key, entry);
    chars += cost;
  }

  return { get, set };
}

module.exports = { createRenderCache };
