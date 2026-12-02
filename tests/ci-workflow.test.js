const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { desktopLaunchOptions } = require('./desktop-test-utils');

function normalizeLineEndings(value) {
  return String(value).replace(/\r\n?/g, '\n');
}

const workflowSource = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
const workflow = normalizeLineEndings(workflowSource);
const release = normalizeLineEndings(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8'));

function job(name, next, source = workflow) {
  const start = source.indexOf(`  ${name}:\n`);
  assert.notEqual(start, -1, `缺少 ${name} job`);
  const end = next ? source.indexOf(`  ${next}:\n`, start + 1) : source.length;
  assert.notEqual(end, -1, `缺少 ${next} job`);
  return source.slice(start, end);
}

test('日常推送和 PR 只跑 Linux，桌面平台由手动输入选择', () => {
  assert.match(workflow, /^  pull_request:$/m);
  assert.match(workflow, /^  push:\n    branches:\n      - main$/m);
  assert.doesNotMatch(job('regression', 'verify'), /^    if:/m);
  assert.match(job('verify', 'verify-mac'), /^    if: github\.event_name == 'workflow_dispatch' && \(inputs\.verify_windows \|\| inputs\.build_installer\)$/m);
  assert.match(job('verify-mac'), /^    if: github\.event_name == 'workflow_dispatch' && inputs\.verify_macos$/m);
  for (const input of ['verify_windows', 'verify_macos', 'build_installer']) {
    const definition = workflow.match(new RegExp('^      ' + input + ':\\n((?:        [^\\n]+\\n)+)', 'm'));
    assert.ok(definition, '缺少手动输入 ' + input);
    assert.match(definition[1], /^        type: boolean$/m);
    assert.match(definition[1], /^        default: false$/m);
  }
});

test('CI 工作流检查兼容 CRLF checkout', () => {
  const normalized = normalizeLineEndings(workflow.replace(/\n/g, '\r\n'));

  assert.equal(normalized, workflow);
  assert.match(job('regression', 'verify', normalized), /runs-on: ubuntu-24\.04/);
  assert.match(job('verify', 'verify-mac', normalized), /runs-on: windows-latest/);
  assert.match(job('verify-mac', undefined, normalized), /runs-on: macos-15/);
});

test('CI 与发布流程使用受支持的 Apple Silicon runner', () => {
  assert.match(job('verify-mac'), /runs-on: macos-15\s/);
  assert.match(job('macos', 'publish', release), /runs-on: macos-15\s/);
});

test('CI 和发布流程先验证打包的可执行文件，再强制使用它运行桌面测试', () => {
  for (const macos of [job('verify-mac'), job('macos', 'publish', release)]) {
    assert.doesNotMatch(macos, /\becho\b[^\n]*\$\([^)]*verify-mac-package/);
    assert.match(macos, /^\s*exec_path="\$\(npm run --silent verify-mac-package\)"$/m);
    assert.match(macos, /if \[ -z "\$exec_path" \] \|\| \[ ! -x "\$exec_path" \]; then[^]*?exit 1\s+fi/);
    assert.match(macos, /printf 'WORKSTATION_EXECUTABLE=%s\\n' "\$exec_path" >> "\$GITHUB_ENV"/);
    assert.match(macos, /printf 'WORKSTATION_EXPECT_PACKAGED=1\\n' >> "\$GITHUB_ENV"[^]*?run: npm run test:desktop/);
  }
  for (const windows of [job('verify', 'verify-mac'), job('windows', 'macos', release)]) {
    assert.match(windows, /"WORKSTATION_EXECUTABLE=[^\n]+\$env:GITHUB_ENV[^\n]*\n\s*"WORKSTATION_EXPECT_PACKAGED=1"[^\n]+\$env:GITHUB_ENV[^]*?run: npm run test:desktop/);
  }
});

test('桌面测试只在未指定打包模式或可执行路径时启动源码', t => {
  for (const key of ['WORKSTATION_EXECUTABLE', 'WORKSTATION_EXPECT_PACKAGED']) {
    const original = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userDataArg = '--workstation-user-data=' + root;
  const dev = desktopLaunchOptions(root);
  assert.deepEqual(dev.args, [path.resolve(__dirname, '..'), userDataArg]);
  assert.equal(dev.executablePath, undefined);

  process.env.WORKSTATION_EXPECT_PACKAGED = '1';
  assert.throws(() => desktopLaunchOptions(root), /non-empty WORKSTATION_EXECUTABLE/);
  delete process.env.WORKSTATION_EXPECT_PACKAGED;
  process.env.WORKSTATION_EXECUTABLE = '';
  assert.throws(() => desktopLaunchOptions(root), /non-empty WORKSTATION_EXECUTABLE/);
  process.env.WORKSTATION_EXECUTABLE = root;
  assert.throws(() => desktopLaunchOptions(root), /WORKSTATION_EXECUTABLE must point to an existing file/);
  const executable = path.join(root, 'Workstation Mini.exe');
  process.env.WORKSTATION_EXECUTABLE = executable;
  assert.throws(() => desktopLaunchOptions(root), /WORKSTATION_EXECUTABLE must point to an existing file/);
  fs.writeFileSync(executable, '', { mode: 0o600 });
  if (process.platform !== 'win32') {
    assert.throws(() => desktopLaunchOptions(root), /WORKSTATION_EXECUTABLE is not executable/);
    fs.chmodSync(executable, 0o700);
  }
  const packaged = desktopLaunchOptions(root, { timeout: 20000 });
  assert.equal(packaged.executablePath, executable);
  assert.deepEqual(packaged.args, ['--workstation-smoke-test', userDataArg]);
  assert.equal(packaged.timeout, 20000);
});

test('CI 保留跨平台构建与打包态冒烟门禁', () => {
  const regression = job('regression', 'verify');
  const windows = job('verify', 'verify-mac');
  const macos = job('verify-mac');

  assert.match(regression, /run: npm test/);
  assert.match(windows, /run: npm test/);
  assert.match(windows, /run: npm run desktop:dir/);
  assert.match(windows, /WORKSTATION_EXECUTABLE=/);
  assert.match(windows, /run: npm run test:desktop/);
  const windowsBuild = windows.indexOf('run: npm run desktop:dir');
  const windowsPackagedTest = windows.indexOf('run: npm run test:desktop');
  assert.ok(windows.indexOf('run: npm test') < windowsBuild);
  assert.ok(windows.indexOf('WORKSTATION_EXECUTABLE=') < windowsPackagedTest);
  assert.ok(windowsBuild < windowsPackagedTest);
  assert.equal((windows.match(/run: npm run test:desktop/g) || []).length, 1);
  assert.match(macos, /run: npm run desktop:dir:mac/);
  assert.match(macos, /verify-mac-package/);
  assert.match(macos, /run: npm run test:desktop/);
  assert.match(macos, /Assert no macOS update manifest was produced/);
});

test('CI 只缓存依赖，不保存构建 artifact', () => {
  assert.equal((workflow.match(/uses: actions\/setup-node@v6/g) || []).length, 3);
  assert.equal((workflow.match(/cache: npm/g) || []).length, 3);
  assert.doesNotMatch(workflow, /actions\/upload-artifact/);
  assert.doesNotMatch(workflow, /actions\/download-artifact/);
  assert.doesNotMatch(workflow, /retention-days:/);
});

test('NSIS 开发安装器只允许手工明确构建', () => {
  const windows = job('verify', 'verify-mac');
  const build = windows.slice(windows.indexOf('      - name: Build NSIS installer'));

  assert.match(build, /if: github\.event_name == 'workflow_dispatch' && inputs\.build_installer/);
  assert.match(build, /run: npm run desktop:build/);
  assert.doesNotMatch(build, /github\.event_name == 'push'/);
});

test('手动验证和推送回归分属不同并发组，不会互相取消', () => {
  assert.match(workflow, /^concurrency:\n  group: ci-\$\{\{ github\.event_name \}\}-\$\{\{ github\.ref \}\}\n  cancel-in-progress: true$/m);
});

test('macOS 验证和发布都先跑核心回归，macOS 专属路径（renamex_np）有测试覆盖', () => {
  const ciMac = job('verify-mac');
  const releaseMac = job('macos', 'publish', release);
  assert.ok(ciMac.indexOf('run: npm test') > -1, 'CI macOS 作业要跑 npm test');
  assert.ok(ciMac.indexOf('run: npm test') < ciMac.indexOf('run: npm run desktop:dir:mac'));
  assert.ok(releaseMac.indexOf('- run: npm test') > -1, '发布的 macOS 作业要跑 npm test');
  assert.ok(releaseMac.indexOf('- run: npm test') < releaseMac.indexOf('- run: npm run desktop:build:mac'));
});
