const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

function run(...args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['scripts/run-tests.js', ...args], {
    cwd: path.resolve(__dirname, '..'), env, encoding: 'utf8'
  });
  if (result.error) throw result.error;
  return result;
}

test('Node 选项的独立参数、文件通配符与用例名称可以组合', () => {
  const result = run('--conditions', 'development', '--test-name-pattern', 'parseDate',
    '--test-reporter', 'tap', 'tests/da*.test.js');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ok 1 - parseDate/);
  assert.match(result.stdout, /^# pass 1$/m);
});

test('给桌面开关赋值时报错，核心测试的文件选择只在本套件内匹配', () => {
  const invalid = run('--desktop', '--desktop=true', 'tests/dates.test.js');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /--desktop 是开关/);
  const wrongSuite = run('tests/desktop-ui-*.test.js');
  assert.equal(wrongSuite.status, 1);
  assert.match(wrongSuite.stderr, /不在核心测试集中/);
});
