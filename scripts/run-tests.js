const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const root = path.resolve(__dirname, '..');
const testsDir = path.join(root, 'tests');

// 新的真实窗口测试统一命名为 desktop-ui-*.test.js。另有三个早期用例沿用原名。
function opensDesktopWindow(file) {
  return file.startsWith('desktop-ui-') || [
    'desktop-guide.test.js', 'desktop-math.test.js', 'desktop-local-history-smoke.test.js'
  ].includes(file);
}

const args = process.argv.slice(2);
const options = { desktop: { type: 'boolean' } };
// Node 各版本的带值选项不同。只在传了 Node 开关时读取当前运行时的选项及别名。
if (args.some(arg => arg.startsWith('-') && arg !== '--desktop' && arg !== '--')) {
  const help = execFileSync(process.execPath, ['--help'], { encoding: 'utf8' });
  for (const [, names] of help.matchAll(/^  ((?:--?[\w-]+, )*--[\w-]+)=\.\.\./gm)) {
    const aliases = names.split(', ');
    const short = aliases.find(alias => /^-\w$/.test(alias))?.slice(1);
    for (const alias of aliases.filter(alias => alias.startsWith('--'))) {
      options[alias.slice(2)] = short ? { type: 'string', short } : { type: 'string' };
    }
  }
}
const { values, positionals, tokens } = parseArgs({
  args, options, strict: false, tokens: true
});
if (tokens.some(token => token.name === 'desktop' && token.value !== undefined)) {
  console.error('[test] --desktop 是开关，不能带值。');
  process.exit(1);
}
const desktopOnly = values.desktop === true;
const suite = fs.readdirSync(testsDir, { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.test.js') && opensDesktopWindow(entry.name) === desktopOnly)
  .map(entry => path.join('tests', entry.name))
  .sort();
if (!suite.length) throw new Error('没有找到' + (desktopOnly ? '桌面' : '核心') + '测试文件。');
const selected = new Set();
for (const file of positionals) {
  const relative = path.relative(root, path.resolve(root, file));
  const matches = suite.includes(relative) ? [relative] : suite.filter(name => path.matchesGlob(name, relative));
  if (!matches.length) {
    console.error(`[test] ${file} 不在${desktopOnly ? '桌面' : '核心'}测试集中。请检查文件路径和测试命令。`);
    process.exit(1);
  }
  for (const match of matches) selected.add(match);
}
const testFiles = positionals.length ? [...selected] : suite;
const omitted = new Set(tokens.filter(token => token.kind !== 'option' || token.name === 'desktop').map(token => token.index));
const forwarded = args.filter((_, index) => !omitted.has(index));

// 本地缺少编译器时允许继续；依赖原子恢复 helper 的用例会自行跳过。
if (process.platform === 'darwin' || process.platform === 'linux') {
  const helper = spawnSync(process.execPath, [path.join(__dirname, 'build-native-helper.js'), '--optional'], {
    cwd: root,
    stdio: 'inherit'
  });
  if (helper.error) throw helper.error;
  if (helper.status !== 0) process.exit(helper.status ?? 1);
}

function findExecutable(name) {
  for (const directory of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return '';
}

/**
 * 桌面 smoke test 会真开一个 Electron 窗口，没有显示服务器就起不来。
 *
 * 产品发 Windows 和 Apple Silicon macOS，但开发和 CI 都可能在无头 Linux 上跑。
 * 不管的话，那边每次全量测试都固定挂掉 smoke test 这一条 —— 红色一旦成为常态，
 * 测试就不再是信号。所以这里自动套一层 xvfb-run，让无头 Linux 也真的开出窗口。
 *
 * 只在「Linux + 确实没有显示服务器」时介入：有 DISPLAY 就说明外面已经准备好了，
 * 再包一层反而会把测试挪进一块看不见的虚拟屏幕。
 */
function virtualDisplayWrapper() {
  if (process.platform !== 'linux') return null;
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return null;

  const xvfbRun = findExecutable('xvfb-run');
  if (!xvfbRun) {
    console.warn(
      '[test] 无头 Linux 且找不到 xvfb-run，桌面 smoke test 会因为没有 X server 失败。\n'
      + '[test] 装上即可（Debian/Ubuntu：sudo apt-get install -y xvfb），其余测试不受影响。'
    );
    return null;
  }
  // -a 让 xvfb 自己挑一个没被占用的显示号，免得并行跑时撞在同一个上。
  return [xvfbRun, '-a'];
}

const nodeArguments = ['--require', path.join(__dirname, 'http-test-transport.cjs'), '--test', ...(desktopOnly ? ['--test-concurrency=1'] : []), ...forwarded, ...testFiles];
const wrapper = desktopOnly && virtualDisplayWrapper();
const [command, commandArguments] = wrapper
  ? [wrapper[0], [...wrapper.slice(1), process.execPath, ...nodeArguments]]
  : [process.execPath, nodeArguments];

const result = spawnSync(command, commandArguments, {
  cwd: root,
  stdio: 'inherit'
});

if (result.error) throw result.error;
process.exit(result.status ?? 1);
