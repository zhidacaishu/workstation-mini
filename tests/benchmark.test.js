const test = require('node:test');
const assert = require('node:assert/strict');
const { cpuSample, idleSample } = require('../scripts/benchmark');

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

test('空闲基准按进程类型汇总毫秒数，集合、类型变化不能当成零消耗', () => {
  const a = { pid: 1, creationTime: 10, type: 'Browser', seconds: 1 };
  const b = { pid: 2, creationTime: 15, type: 'Tab', seconds: 0 };
  const c = { pid: 3, creationTime: 15, type: 'Tab', seconds: 0.2 };
  const sample = (after, detail = true) => idleSample({ cpu: [a, b, c] }, { cpu: after }, 32000, detail);
  const changed = [{ ...c, seconds: 0.23 }, { ...a, seconds: 1.10 }, { ...b, seconds: 0.03 }];
  assert.deepEqual(sample(changed), { idleCpuPct: 0.5, durationMs: 32000, byTypeMs: { Browser: 100, Tab: 60 } });
  assert.deepEqual(sample(changed, false), { idleCpuPct: 0.5 });
  assert.ok(sample([a, b]).cpuSampleError);
  assert.ok(sample([a, b, { ...c, type: 'Utility' }]).cpuSampleError);
});
