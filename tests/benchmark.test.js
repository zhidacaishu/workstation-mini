const test = require('node:test');
const assert = require('node:assert/strict');
const { cpuSample } = require('../scripts/benchmark');

test('桌面基准按进程身份计算 CPU 差值，无法比较时标注无效样本', () => {
  const a = { pid: 1, creationTime: 100, seconds: 1 };
  const b = { pid: 2, creationTime: 200, seconds: 4 };
  const next = { ...a, seconds: 1.2 };
  const sample = after => cpuSample([a, b], after, 'idleCpuPct', 100 / 32);
  assert.deepEqual(sample([{ ...b, seconds: 4.12 }, next]), { idleCpuPct: 1 });
  assert.deepEqual(sample([a, b]), { idleCpuPct: 0 });
  for (const after of [
    [next], [next, b, { pid: 3, creationTime: 300, seconds: 0.1 }],
    [next, { ...b, creationTime: 400 }], [next, { ...b, seconds: undefined }],
    [next, { ...b, seconds: 3.9 }]
  ]) {
    const result = sample(after);
    assert.equal(result.idleCpuPct, null);
    assert.ok(result.cpuSampleError);
  }
});
