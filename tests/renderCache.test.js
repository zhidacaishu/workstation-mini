const test = require('node:test');
const assert = require('node:assert/strict');
const { createRenderCache } = require('../src/renderCache');

test('命中刷新最近使用顺序，空输出仍是有效结果', () => {
  const cache = createRenderCache({ limit: 2, maxChars: 100, maxOutput: 10 });
  cache.set('a', '');
  cache.set('b', 'two');
  assert.equal(cache.get('a'), '');
  cache.set('c', 'three');
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), '');
  assert.equal(cache.get('c'), 'three');
});

test('键值共用字符预算，覆盖同一键时释放旧预算，过大的条目不逐出其他结果', () => {
  const cache = createRenderCache({ limit: 10, maxChars: 8, maxOutput: 4 });
  cache.set('abc', '1234');
  cache.set('abc', '1');
  cache.set('xyz', '2');
  cache.set('a', '12345');
  cache.set('12345678', '3');
  assert.equal(cache.get('abc'), '1');
  assert.equal(cache.get('xyz'), '2');
  cache.set('q', '4');
  assert.equal(cache.get('abc'), undefined);
  assert.equal(cache.get('xyz'), '2');
  assert.equal(cache.get('q'), '4');
});

test('复制不改变 UTF-16 码元，包括预览截断处的单个代理项', () => {
  const cache = createRenderCache({ limit: 1, maxChars: 100, maxOutput: 50 });
  const key = '中\ud800';
  const html = '\udc00文😀\u0000\ud800';
  cache.set(key, html);
  assert.equal(cache.get(key), html);
  assert.equal(cache.get('中\ufffd'), undefined);
  const disabled = createRenderCache({ limit: 0, maxChars: 100, maxOutput: 50 });
  disabled.set(key, html);
  assert.equal(disabled.get(key), undefined);
});
