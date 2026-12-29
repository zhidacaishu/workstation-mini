// 手动测量，不设 CI 时间阈值。只在临时目录里写入合成数据。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const denseGraph = process.argv.includes('--dense-graph') || process.argv.includes('--static-graph');
const calendarDays = process.argv.includes('--calendar') ? 42 : 0;
const notes = denseGraph ? 6000 : 2000, cards = 3000, events = 12000;
const fullQueue = process.argv.includes('--queue') || process.argv.includes('--session');
const cardId = i => 'deck' + Math.floor(i / 100) + '/问题 ' + i;
const round = n => Math.round(n * 100) / 100;
const mib = bytes => round(bytes / 1048576);
function distribution(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  const at = q => round(sorted[Math.ceil(q * sorted.length) - 1]);
  return { n: samples.length, p50: at(0.5), p95: at(0.95) };
}

function seed(vault) {
  for (const dir of ['notes/research', 'cards', 'reviews']) fs.mkdirSync(path.join(vault, dir), { recursive: true });
  if (calendarDays) {
    fs.mkdirSync(path.join(vault, 'notes/calendar'));
    for (let i = 0; i < calendarDays; i++) {
      const date = new Date(Date.UTC(2026, 10, 30 + i)).toISOString().slice(0, 10);
      const body = '# 日志 ' + date + '\n\n' + '会议纪要，讨论样本量、分组方式与预期误差。\n'.repeat(220);
      fs.writeFileSync(path.join(vault, 'notes/calendar', date + '.md'), body);
    }
  }
  for (let i = 0; i < notes - calendarDays; i++) {
    const body = '---\ntags: [实验, 方法' + i % 30 + ']\n---\n# 模型 ' + i + '\n\n'
      + '研究笔记，记录实验结果与误差分析。Model evaluation. '.repeat(6)
      + '\n\n关联 [[n' + (i + 1) % notes + ']] 和 [[n' + (i + 37) % notes + ']]\n'
      + (i % 5 === 0 ? '- [ ] 检查数据 ' + i + '\n' : '');
    fs.writeFileSync(path.join(vault, 'notes/research/n' + i + '.md'), body);
  }
  if (process.argv.includes('--editor')) {
    const blocks = Array.from({ length: 120 }, (_, i) => [
      '## 实验 ' + i,
      '参考 [[n' + (i + 1) + ']]，测量误差与样本量。$x_i = \\frac{1}{n} \\sum_{k=1}^n y_k$',
      '```js\nconst result = compute(' + i + ');\n```',
      i === 60 ? '实验备注 0' : '固定条件，再重复三次。'
    ].join('\n\n'));
    fs.writeFileSync(path.join(vault, 'notes/research/n11.md'), '# 实验记录\n\n' + blocks.join('\n\n'));
  }
  for (let i = 0; i < cards; i += 100) {
    let deck = '';
    for (let j = i; j < i + 100; j++) {
      deck += '## 问题 ' + j + '\n\n答案 ' + j + '，参考 [[n' + j % notes + ']]\n\n';
    }
    fs.writeFileSync(path.join(vault, 'cards/deck' + i / 100 + '.md'), deck);
  }
  const logs = new Map();
  // 键盘用例需要实际到期的卡。单独提前一年的历史，给两版提供相同的 100 张到期卡。
  const logStart = Date.UTC(process.argv.includes('--review') || fullQueue ? 2025 : 2026, 0, 1);
  for (let i = 0; i < events; i++) {
    const ts = new Date(logStart + i * 1440000).toISOString();
    const file = ts.slice(0, 7) + '-pc.jsonl';
    if (!logs.has(file)) logs.set(file, []);
    logs.get(file).push(JSON.stringify({ card_id: cardId(i % cards), card_id_version: 2,
      rating: 3, ts, elapsed_ms: 3000, event_id: 'seed-' + i }));
  }
  for (const [name, lines] of logs) fs.writeFileSync(path.join(vault, 'reviews', name), lines.join('\n') + '\n');
}

async function serverBench(vaultDir) {
  const { loadConfig } = require('../src/config');
  const { startRuntime } = require('../src/runtime');
  const config = loadConfig({ vaultDir, internalToken: 'benchmark', device: 'pc', syncEnabled: false });
  const start = performance.now();
  const runtime = await startRuntime(config, { logger: {} });
  async function request(route, body, accept = '*/*') {
    const headers = { 'x-workstation-internal-token': config.internalToken, accept };
    if (body) headers['content-type'] = 'application/json';
    const response = await fetch(runtime.origin + route, { headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body) });
    const text = await response.text();
    assert.equal(response.status, 200, route + ' ' + text.slice(0, 80));
    return text;
  }
  async function measure(name, times, run) {
    await run(0);
    global.gc?.();
    const loop = monitorEventLoopDelay({ resolution: 1 });
    loop.enable();
    await delay(5);
    const cpu = process.cpuUsage();
    const elapsed = [];
    for (let i = 1; i <= times; i++) {
      const before = performance.now();
      await run(i);
      elapsed.push(performance.now() - before);
    }
    const { user, system } = process.cpuUsage(cpu);
    await delay(5);
    loop.disable();
    global.gc?.();
    console.log(JSON.stringify({ name, ...distribution(elapsed), cpuMsPerOp: round((user + system) / 1000 / times),
      loopMaxMs: round(loop.max / 1e6), heapMiB: mib(process.memoryUsage().heapUsed), rssMiB: mib(process.memoryUsage.rss()) }));
  }
  try {
    const stats = await runtime.indexReady;
    assert.equal(stats.added, notes);
    console.log(JSON.stringify({ indexMs: round(performance.now() - start) }));
    if (calendarDays) {
      let bytes;
      await measure('calendar', 20, async i => {
        const date = '2026-12-' + String(i + 1).padStart(2, '0');
        const html = await request('/plan?view=calendar&date=' + date);
        assert.ok(html.includes('日志 ' + date));
        assert.equal(html.split('，有备注').length - 1, calendarDays);
        bytes = Buffer.byteLength(html);
      });
      console.log(JSON.stringify({ calendarDays, bytes }));
      return;
    }
    if (process.argv.includes('--workflows')) {
      // 单独运行，避免卡组写入和大页面改变原有场景的缓存、内存与输入。
      await measure('allCards', 6, async () => {
        const html = await request('/cards');
        assert.equal(html.split('class="card-row-action"').length - 1, cards);
      });
      await measure('planList', 8, () => request('/plan?view=list'));
      await measure('deckCards', 12, () => request('/cards?deck=deck0'));
      await measure('suspend', 20, async i => {
        const result = JSON.parse(await request('/cards/suspend', {
          id: cardId(i), suspended: true
        }, 'application/json'));
        assert.equal(result.ok, true);
        assert.equal(result.suspended, true);
        assert.equal(result.status.tone, 'is-suspended');
        assert.equal(typeof result.deckCanReview, 'boolean');
      });
      assert.ok((await request('/cards?deck=deck0')).includes('已暂停 21 张'));
      console.log(JSON.stringify({ peakMiB: round(process.resourceUsage().maxRSS / 1024) }));
      return;
    }
    await request('/');
    await measure('today', 12, () => request('/'));
    await measure('note', 20, i => request('/note/research/n' + i + '.md'));
    await measure('graph', 10, () => request('/api/graph'));
    await measure('preview', 40, i => request('/api/preview', { raw: '# 测试\n\n正在编辑 ' + i }));
    await measure('linkedPreview', 40, i => request('/api/preview', { raw: '正在编辑 [[n' + i + ']]' }));
    await measure('suggest', 30, i => request('/api/link-suggest?q=n' + i));
    await measure('search', 20, () => request('/api/search?q=Model'));
    await measure('rescan', 8, async () => assert.equal((await runtime.rescan()).unchanged, notes));
    await measure('answer', 20, async i => {
      const result = JSON.parse(await request('/review/answer', { cardId: cardId(i), rating: 3, eventId: 'answer-' + i }));
      assert.equal(result.duplicate, false);
      assert.equal(result.intervals.length, 4);
    });
    console.log(JSON.stringify({ peakMiB: round(process.resourceUsage().maxRSS / 1024) }));
  } finally {
    await runtime.stop();
  }
}

function initSettings(vaultDir, userData) {
  const dir = path.join(userData, 'workstation-data');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ schemaVersion: 5, vaultDir, device: 'pc', theme: 'light', syncEnabled: false }));
  fs.writeFileSync(path.join(dir, 'guide.json'), JSON.stringify({ version: 2, status: 'completed', step: 6, checklist: 'hidden' }));
}

// 进程退出、新增或 PID 复用都会使两次累计值不可比。保留同轮的内存和延迟数据。
function cpuSample(before, after, metric, scale) {
  const invalid = reason => ({ [metric]: null, cpuSampleError: reason });
  if (!before.length || before.length !== after.length) return invalid('采样期间进程集合变化');
  const previous = new Map(before.map(row => [row.pid, row]));
  let seconds = 0;
  for (const row of after) {
    const old = previous.get(row.pid);
    if (!old || !Number.isFinite(row.creationTime) || old.creationTime !== row.creationTime) {
      return invalid('采样期间进程身份变化或不可用');
    }
    if (!Number.isFinite(old.seconds) || !Number.isFinite(row.seconds) || row.seconds < old.seconds) {
      return invalid('进程累计 CPU 时间缺失或回退');
    }
    previous.delete(row.pid);
    seconds += row.seconds - old.seconds;
  }
  return { [metric]: round(seconds * scale) };
}

function appMetrics(instance) {
  return instance.evaluate(({ app }) => {
    const rows = app.getAppMetrics();
    return { cpu: rows.map(r => ({ pid: r.pid, creationTime: r.creationTime, type: r.type, seconds: r.cpu.cumulativeCPUUsage })),
      main: process.memoryUsage().rss / 1048576, workingSet: rows.reduce((sum, r) => sum + r.memory.workingSetSize, 0) / 1024 };
  });
}

function idleSample(a, b, durationMs, byType = process.argv.includes('--idle')) {
  const total = cpuSample(a.cpu, b.cpu, 'idleCpuPct', 100000 / durationMs);
  if (!byType || total.cpuSampleError) return total;
  const byTypeMs = {};
  for (const type of new Set(a.cpu.map(row => row.type))) {
    const group = row => row.type === type;
    const sample = cpuSample(a.cpu.filter(group), b.cpu.filter(group), 'ms', 1000);
    if (sample.cpuSampleError) return { ...total, cpuSampleError: '采样期间进程类型变化' };
    byTypeMs[type] = sample.ms;
  }
  return { ...total, durationMs: round(durationMs), byTypeMs };
}

async function desktopBench(vaultDir, userData) {
  const { _electron } = require('playwright-core');
  const { desktopLaunchOptions, waitForApi } = require('../tests/desktop-test-utils');
  for (const cold of [true, false]) {
    const start = performance.now();
    const instance = await _electron.launch(desktopLaunchOptions(userData));
    const metrics = () => appMetrics(instance);
    try {
      const page = await instance.firstWindow();
      await page.waitForSelector('.workspace-sidebar');
      const sidebarMs = round(performance.now() - start);
      const status = await waitForApi(page, '/api/index-status', s => s.phase === 'ready', { interval: 25 });
      assert.equal(status.notes, notes);
      const readyMs = round(performance.now() - start);
      await delay(2500);
      const a = await metrics();
      const idleStart = performance.now();
      await delay(cold ? 1000 : 32000);
      let b = await metrics();
      console.log(JSON.stringify({ cold, sidebarMs, readyMs, mainMiB: round(b.main), workingSetMiB: round(b.workingSet),
        ...idleSample(a, b, performance.now() - idleStart) }));
      if (cold) continue;
      if (process.argv.includes('--idle')) {
        // 延长重启后的观察，覆盖多轮 30 秒对账、60 秒到期检查和自然 GC。
        for (let i = 2; i <= 6; i++) {
          const t = performance.now();
          await delay(32000);
          const sample = await metrics();
          console.log(JSON.stringify({ idleWindow: i, mainMiB: round(sample.main), workingSetMiB: round(sample.workingSet),
            ...idleSample(b, sample, performance.now() - t) }));
          b = sample; // 评分只计最后一个空闲窗口结束后的 CPU 时间。
        }
      }
      const answers = await page.evaluate(async ids => {
        const elapsed = [];
        for (const cardId of ids) {
          const t = performance.now();
          const response = await fetch('/review/answer', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cardId, rating: 3, eventId: 'answer-' + cardId }) });
          if (!(await response.json()).ok) throw new Error('评分失败');
          elapsed.push(performance.now() - t);
        }
        return elapsed;
      }, Array.from({ length: 20 }, (_, i) => cardId(i)));
      const c = await metrics();
      console.log(JSON.stringify({ answersMs: distribution(answers), ...cpuSample(b.cpu, c.cpu, 'cpuMsPerAnswer', 1000 / answers.length),
        mainMiB: round(c.main), workingSetMiB: round(c.workingSet) }));
      await page.goto(new URL('/graph', page.url()).href);
      await page.waitForFunction(n => Number(document.querySelector('[data-graph]')?.dataset.nodeCount) >= n, notes);
      const frames = await page.evaluate(async () => {
        const intervals = [];
        let last;
        while (intervals.length < 90) {
          const time = await new Promise(requestAnimationFrame);
          if (last !== undefined) intervals.push(time - last);
          last = time;
        }
        return intervals;
      });
      console.log(JSON.stringify({ graphFrameMs: distribution(frames) }));
    } finally {
      await instance.close();
    }
  }
}

// 连续触发页面上的按钮，逐次等待保存。此用例是压力测试，不代表真实按键节奏。
async function sessionBench(page, client, instance) {
  let confirmed = 0;
  page.on('response', response => {
    if (response.ok() && new URL(response.url()).pathname === '/review/answer') confirmed++;
  });
  const batch = 500;
  for (let n = batch; n <= cards; n += batch) {
    const before = await appMetrics(instance);
    const times = await page.evaluate(async batch => {
      const root = document.querySelector('#reviewer');
      const reveal = document.querySelector('#review-reveal');
      const good = document.querySelector('[data-rating="3"]');
      const times = [];
      for (let i = 0; i < batch; i++) {
        const start = performance.now();
        reveal.click();
        good.click();
        if (!root.hasAttribute('aria-busy')) throw new Error('未发起保存');
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { observer.disconnect(); reject(new Error('保存超时')); }, 10000);
          const observer = new MutationObserver(() => {
            if (root.hasAttribute('aria-busy')) return;
            clearTimeout(timer);
            observer.disconnect();
            resolve();
          });
          observer.observe(root, { attributes: true, attributeFilter: ['aria-busy'] });
        });
        times.push(performance.now() - start);
      }
      return times;
    }, batch);
    const after = await appMetrics(instance);
    assert.equal(await page.evaluate(() => window.workstationRound.read().remaining.length), cards - n);
    assert.equal(confirmed, n);
    await delay(600);
    await client.send('HeapProfiler.collectGarbage');
    const heap = await client.send('Runtime.getHeapUsage');
    console.log(JSON.stringify({ confirmed, perCardMs: distribution(times), heapMiB: mib(heap.usedSize),
      mainMiB: round(after.main), workingSetMiB: round(after.workingSet),
      ...cpuSample(before.cpu, after.cpu, 'cpuMsPerCard', 1000 / batch) }));
  }
}

// 复习先换题、后保存。两个动画帧回调之间有一次绘制机会，不等同于显示器实际呈现时间。
async function reviewBench(page, instance) {
  const start = performance.now();
  await page.goto(new URL(fullQueue ? '/review' : '/review?deck=deck1', page.url()).href);
  await page.waitForSelector('#reviewer');
  if (fullQueue) {
    const readyMs = round(performance.now() - start);
    const count = Number(await page.locator('#review-remaining').textContent());
    assert.equal(count, cards);
    const client = await page.context().newCDPSession(page);
    await client.send('HeapProfiler.collectGarbage');
    const heap = await client.send('Runtime.getHeapUsage');
    const bytes = await page.evaluate(() => performance.getEntriesByType('navigation')[0].decodedBodySize);
    console.log(JSON.stringify({ count, readyMs, bytes, heapMiB: mib(heap.usedSize),
      embedderMiB: mib(heap.embedderHeapUsedSize), backingMiB: mib(heap.backingStorageSize) }));
    if (process.argv.includes('--session')) return sessionBench(page, client, instance);
    await page.evaluate(() => {
      window.revealTimes = [];
      let start;
      window.addEventListener('keydown', event => {
        if (event.key === ' ') start = performance.now();
      }, { capture: true });
      window.addEventListener('keydown', event => {
        if (event.key === ' ') window.revealTimes.push(performance.now() - start);
      });
    });
  }
  const frames = [], saves = [];
  let confirmed = 0;
  page.on('response', response => {
    if (response.ok() && new URL(response.url()).pathname === '/review/answer') confirmed++;
  });
  for (let i = 0; i <= 20; i++) {
    await page.locator('#reviewer').press('Space');
    await page.waitForSelector('#review-ratings');
    await delay(200);
    await page.evaluate(() => {
      const root = document.querySelector('#reviewer');
      const front = document.querySelector('#review-front');
      const prior = front.textContent;
      window.reviewSample = {};
      window.addEventListener('keydown', event => {
        if (event.key !== '3') return;
        const start = performance.now();
        const observer = new MutationObserver(() => {
          if (!root.hasAttribute('aria-busy')) {
            window.reviewSample.saved = performance.now() - start;
            observer.disconnect();
          }
        });
        observer.observe(root, { attributes: true, attributeFilter: ['aria-busy'] });
        requestAnimationFrame(() => {
          if (front.textContent !== prior) requestAnimationFrame(() => { window.reviewSample.frame = performance.now() - start; });
        });
      }, { once: true, capture: true });
    });
    await page.keyboard.press('3');
    await page.waitForFunction(() => window.reviewSample.frame != null && window.reviewSample.saved != null, null, { timeout: 5000 });
    const sample = await page.evaluate(() => window.reviewSample);
    if (i) { frames.push(sample.frame); saves.push(sample.saved); }
    await delay(230);
  }
  assert.equal(confirmed, 21);
  if (fullQueue) {
    const remaining = await page.evaluate(() => window.workstationRound.read().remaining.length);
    assert.equal(remaining, cards - confirmed);
    const reveal = await page.evaluate(() => window.revealTimes.slice(1));
    assert.equal(reveal.length, 20);
    console.log(JSON.stringify({ remaining, revealMs: distribution(reveal) }));
  }
  console.log(JSON.stringify({ keyToFrameMs: distribution(frames), keyToSavedMs: distribution(saves) }));
}

// 减少动态效果时只呈现收敛后的图谱。记录重新布局至稳定的总耗时及最长帧间隔。
async function staticGraphBench(page) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(new URL('/graph', page.url()).href);
  await page.waitForFunction(n => {
    const root = document.querySelector('[data-graph]');
    return Number(root?.dataset.nodeCount) >= n && !root.hasAttribute('aria-busy');
  }, notes);
  await delay(350);
  const sample = await page.evaluate(async () => {
    const root = document.querySelector('[data-graph]');
    const trigger = root.querySelector('[data-graph-tool="layout"]');
    const frames = [], actions = [];
    let longest = 0;
    for (let i = 0; i < 3; i++) {
      await new Promise(requestAnimationFrame);
      const start = performance.now();
      let last = start;
      trigger.click();
      const clickMs = performance.now() - start;
      do {
        await new Promise(requestAnimationFrame);
        const now = performance.now();
        frames.push(now - last);
        longest = Math.max(longest, now - last);
        last = now;
      } while (root.hasAttribute('aria-busy'));
      actions.push({ clickMs, settleMs: performance.now() - start });
    }
    return { actions, longest, frames };
  });
  console.log(JSON.stringify({ notes, clickMs: distribution(sample.actions.map(a => a.clickMs)),
    settleMs: distribution(sample.actions.map(a => a.settleMs)), maxFrameMs: round(sample.longest),
    frames: distribution(sample.frames) }));
}

// 选中一个节点后重新布局，覆盖普通图谱帧基准没有触发的高亮连线分支。
async function graphBench(page, instance) {
  await page.goto(new URL('/graph', page.url()).href);
  await page.waitForFunction(n => Number(document.querySelector('[data-graph]')?.dataset.nodeCount) >= n, notes);
  await page.locator('.graph-search input').fill('n11.md');
  await page.locator('.graph-search input').press('Enter');
  await page.waitForSelector('.graph-selection');
  await page.locator('[data-graph-tool="fit"]').click();
  if (denseGraph) {
    // 额外覆盖所有节点同时高亮、连线及标题密集避让的场景。
    await delay(7200);
    await page.locator('.graph-search input').fill('模型');
    await page.waitForFunction(n => document.querySelector('.graph-search-count').textContent === n + ' 个', notes);
    await delay(650);
  } else await delay(2500);
  const before = await appMetrics(instance);
  const sample = await page.evaluate(async () => {
    const times = [], frames = [];
    const original = window.requestAnimationFrame;
    window.requestAnimationFrame = callback => original.call(window, time => {
      const start = performance.now();
      callback(time);
      if (callback.name === 'draw') times.push(performance.now() - start);
    });
    document.querySelector('[data-graph-tool="layout"]').click();
    let last;
    for (let i = 0; i <= 120; i++) {
      const time = await new Promise(resolve => original.call(window, resolve));
      if (last !== undefined) frames.push(time - last);
      last = time;
    }
    window.requestAnimationFrame = original;
    return { frames, times };
  });
  const after = await appMetrics(instance);
  assert.ok(sample.times.length >= 120);
  console.log(JSON.stringify({ drawMs: distribution(sample.times), selectedFrameMs: distribution(sample.frames),
    ...cpuSample(before.cpu, after.cpu, 'cpuMsPerFrame', 1000 / sample.times.length) }));
}

// 服务端和浏览器分属不同进程，单独量主进程 RSS，避免把客户端响应复制算进去。
async function pagesBench(page, instance) {
  await delay(1500);
  const scripts = await page.evaluate(() => {
    const resources = performance.getEntriesByType('resource').filter(r => r.initiatorType === 'script');
    return { number: resources.length, bytes: resources.reduce((n, r) => n + r.decodedBodySize, 0) };
  });
  const a = await appMetrics(instance);
  const times = [];
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    await page.goto(new URL(i % 2 ? '/' : '/decks', page.url()).href);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    times.push(performance.now() - start);
  }
  const b = await appMetrics(instance);
  await delay(600);
  const before = await appMetrics(instance);
  const data = await page.evaluate(async notes => {
    const elapsed = [];
    for (let i = 0; i < 11; i++) {
      const start = performance.now();
      const response = await fetch('/api/graph', { cache: 'no-store' });
      const graph = await response.json();
      if (graph.stats.notes !== notes || graph.stats.links !== 2 * notes) throw new Error('图谱数据不完整');
      elapsed.push(performance.now() - start);
    }
    return elapsed;
  }, notes);
  const after = await appMetrics(instance);
  const first = data.shift();
  console.log(JSON.stringify({ scripts, nav: distribution(times), ...cpuSample(a.cpu, b.cpu, 'msNav', 1000 / times.length),
    graphCold: round(first), graphWarm: distribution(data),
    ...cpuSample(before.cpu, after.cpu, 'msGraph', 1000 / (data.length + 1)),
    before: round(before.main), after: round(after.main), growth: round(after.main - before.main),
    total: round(after.workingSet) }));
}

// 在长笔记中间改一行。取最后两帧，包含 220ms 输入防抖，另列渲染线程实际用时。
async function editorBench(page) {
  const client = await page.context().newCDPSession(page);
  await client.send('Performance.enable');
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto(new URL('/edit/research/n11.md', page.url()).href);
  const toggle = page.locator('[data-preview-toggle]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await page.waitForFunction(() => document.querySelectorAll('#editor-preview .code-block').length === 120);
  const metrics = async () => Object.fromEntries((await client.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
  async function memory() {
    await delay(450);
    await client.send('HeapProfiler.collectGarbage');
    const dom = await client.send('Memory.getDOMCounters');
    const heap = await client.send('Runtime.getHeapUsage');
    return { ...dom, heapMiB: mib(heap.usedSize), embedderMiB: mib(heap.embedderHeapUsedSize) };
  }
  const open = await memory();
  const times = [], tasks = [], layout = [];
  for (let i = 0; i < 10; i++) {
    const before = await metrics();
    const sample = await page.evaluate(async i => {
      const area = document.querySelector('[data-md-editor]');
      const pane = document.querySelector('#editor-preview');
      const first = pane.querySelector('.code-block'), last = pane.lastElementChild;
      const offset = area.value.indexOf('实验备注 ' + i);
      if (offset === -1) throw new Error('未找到待改段落');
      area.focus();
      area.setSelectionRange(offset + 5, offset + 6);
      const start = performance.now();
      const changed = new Promise((resolve, reject) => {
        const observer = new MutationObserver(() => {
          if (!pane.textContent.includes('实验备注 ' + (i + 1))) return;
          observer.disconnect();
          clearTimeout(timeout);
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        });
        const timeout = setTimeout(() => {
          observer.disconnect();
          reject(new Error('预览未更新'));
        }, 5000);
        observer.observe(pane, { childList: true, subtree: true, characterData: true });
      });
      if (!document.execCommand('insertText', false, String(i + 1))) throw new Error('正文输入失败');
      await changed;
      return { ms: performance.now() - start, reused: first.isConnected && last.isConnected };
    }, i);
    const after = await metrics();
    times.push(sample);
    tasks.push((after.TaskDuration - before.TaskDuration) * 1000);
    layout.push((after.LayoutDuration + after.RecalcStyleDuration - before.LayoutDuration - before.RecalcStyleDuration) * 1000);
  }
  const edited = await memory();
  await toggle.click();
  const closed = await memory();
  console.log(JSON.stringify({ open, edited, closed, reused: times.filter(t => t.reused).length,
    inputToFrameMs: distribution(times.map(t => t.ms)), taskMs: distribution(tasks), styleLayoutMs: distribution(layout) }));
}

// 大列表与通知生命周期。通过真实页面触发事件，用 Chromium 计数器检查回收后的 DOM。
async function cardListBench(page, instance) {
  const client = await page.context().newCDPSession(page);
  await client.send('Performance.enable');
  for (const [route, count] of [['/cards?deck=deck1', 100], ['/cards', cards]]) {
    const before = await appMetrics(instance);
    const start = performance.now();
    await page.goto(new URL(route, page.url()).href);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const readyMs = round(performance.now() - start);
    const after = await appMetrics(instance);
    const perf = Object.fromEntries((await client.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
    assert.equal(await page.locator('.card-row').count(), count);
    const bytes = await page.evaluate(() => performance.getEntriesByType('navigation')[0].decodedBodySize);
    await delay(350);
    await client.send('HeapProfiler.collectGarbage');
    const dom = await client.send('Memory.getDOMCounters');
    const heap = await client.send('Runtime.getHeapUsage');
    const { intervals, scrollPx } = await page.evaluate(async () => {
      const intervals = [];
      const distance = document.documentElement.scrollHeight - innerHeight;
      if (distance <= 0) throw new Error('列表没有可滚动的内容');
      // 连续发起平滑滚动会相互取消。基准逐帧指定位置，并在下一帧验证实际位移。
      const move = top => scrollTo({ top, left: 0, behavior: 'instant' });
      move(0);
      let last = await new Promise(requestAnimationFrame);
      for (let i = 1; i <= 120; i++) {
        const target = distance * i / 120;
        move(target);
        const t = await new Promise(requestAnimationFrame);
        if (Math.abs(scrollY - target) > 1) throw new Error('列表滚动未到达目标位置');
        intervals.push(t - last);
        last = t;
      }
      const scrollPx = scrollY;
      if (Math.abs(scrollPx - (document.documentElement.scrollHeight - innerHeight)) > 1) throw new Error('未到达列表底部');
      move(0);
      return { intervals, scrollPx };
    });
    console.log(JSON.stringify({ route, count, readyMs, bytes, ...cpuSample(before.cpu, after.cpu, 'cpuMs', 1000),
      layoutMs: round(perf.LayoutDuration * 1000), styleMs: round(perf.RecalcStyleDuration * 1000),
      ...dom, heapMiB: mib(heap.usedSize), embedderMiB: mib(heap.embedderHeapUsedSize), scrollPx, scrollMs: distribution(intervals) }));
  }
}

// 单独检查反复换页后的资源生命周期。显式回收仅用于此诊断，不插入启动、空闲和帧计时。
async function navigationMemoryBench(page, instance) {
  const client = await page.context().newCDPSession(page);
  const cyclesToRun = process.argv.includes('--long') ? 30 : 10;
  async function sample(cycles) {
    await delay(600);
    const { mainPrivateMiB, mainHeapMiB, resources } = await instance.evaluate(async () => {
      const { Session } = process.getBuiltinModule('node:inspector');
      const session = new Session();
      session.connect();
      try {
        const { promisify } = process.getBuiltinModule('node:util');
        await promisify(session.post.bind(session))('HeapProfiler.collectGarbage');
      } finally { session.disconnect(); }
      const heap = process.memoryUsage().heapUsed;
      const memory = await process.getProcessMemoryInfo();
      const resources = {};
      for (const name of process.getActiveResourcesInfo()) resources[name] = (resources[name] || 0) + 1;
      return { mainPrivateMiB: memory.private / 1024, mainHeapMiB: heap / 1048576, resources };
    });
    await client.send('HeapProfiler.collectGarbage');
    const dom = await client.send('Memory.getDOMCounters');
    const heap = await client.send('Runtime.getHeapUsage');
    const cjkFontFiles = await page.evaluate(() => performance.getEntriesByType('resource')
      .filter(entry => entry.name.includes('/static/fonts/noto-sans-sc/files/')).length);
    const byType = await instance.evaluate(({ app }) => {
      const result = {};
      for (const { type, memory } of app.getAppMetrics()) {
        result[type] = (result[type] || 0) + memory.workingSetSize / 1024;
      }
      return result;
    });
    const workingSet = Object.values(byType).reduce((sum, value) => sum + value, 0);
    console.log(JSON.stringify({ cycles, mainPrivateMiB: round(mainPrivateMiB), mainHeapMiB: round(mainHeapMiB),
      resources, ...dom, cjkFontFiles, rendererHeapMiB: mib(heap.usedSize), embedderMiB: mib(heap.embedderHeapUsedSize),
      workingSetMiB: round(workingSet), byTypeMiB: Object.fromEntries(Object.entries(byType).map(([type, n]) => [type, round(n)])) }));
  }
  await sample(0);
  for (let i = 1; i <= cyclesToRun; i++) {
    for (const route of ['/cards', '/plan?view=list', '/note/research/n11.md', '/review', '/graph', '/']) {
      const response = await page.goto(new URL(route, page.url()).href);
      assert.equal(response.status(), 200, route);
      if (route === '/cards') assert.equal(await page.locator('.card-row').count(), cards);
      if (route === '/graph') {
        await page.waitForFunction(n => Number(document.querySelector('[data-graph]')?.dataset.nodeCount) >= n, notes);
      }
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
    }
    if ([1, 5, 10, 20, 30].includes(i)) await sample(i);
  }
}

async function uiBench(vaultDir, userData) {
  const { _electron } = require('playwright-core');
  const { desktopLaunchOptions, waitForApi } = require('../tests/desktop-test-utils');
  const instance = await _electron.launch(desktopLaunchOptions(userData));
  try {
    const page = await instance.firstWindow();
    await page.waitForSelector('.workspace-sidebar');
    await waitForApi(page, '/api/index-status', s => s.phase === 'ready' && s.notes === notes);
    if (process.argv.includes('--editor')) return await editorBench(page);
    if (process.argv.includes('--pages')) return await pagesBench(page, instance);
    if (process.argv.includes('--memory')) return await navigationMemoryBench(page, instance);
    if (process.argv.includes('--static-graph')) return await staticGraphBench(page);
    if (process.argv.includes('--graph') || denseGraph) return await graphBench(page, instance);
    if (process.argv.includes('--lists')) return await cardListBench(page, instance);
    if (process.argv.includes('--review') || fullQueue) return await reviewBench(page, instance);
    const client = await page.context().newCDPSession(page);
    const memory = async () => {
      await delay(600);
      await client.send('HeapProfiler.collectGarbage');
      const dom = await client.send('Memory.getDOMCounters');
      const heap = await client.send('Runtime.getHeapUsage');
      return { ...dom, heapMiB: mib(heap.usedSize), embedderMiB: mib(heap.embedderHeapUsedSize) };
    };
    await page.goto(new URL('/plan?view=list', page.url()).href);
    const plan = await memory();
    const focusMs = await page.evaluate(() => {
      const target = document.querySelector('.plan-task-date');
      const samples = [];
      for (let i = 0; i < 21; i++) {
        const t = performance.now();
        for (let j = 0; j < 1000; j++) target.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        if (i) samples.push(performance.now() - t);
      }
      return samples;
    });
    console.log(JSON.stringify({ plan, focus1000Ms: distribution(focusMs) }));
    await page.goto(new URL('/cards?deck=deck0', page.url()).href);
    const before = await memory();
    for (const start of [0, 50]) {
      const changed = await page.evaluate(async offset => {
        const forms = [...document.querySelectorAll('.card-row-action')].slice(offset, offset + 50);
        for (const form of forms) {
          form.requestSubmit();
          const deadline = performance.now() + 5000;
          while (form.dataset.busy === '1' && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
          if (!form.closest('.card-row').classList.contains('is-suspended')) throw new Error('暂停失败');
          document.querySelector('.toast:last-child .toast-close').click();
        }
        return forms.length;
      }, start);
      assert.equal(changed, 50);
      await page.locator('.toast').first().waitFor({ state: 'detached' });
      const after = await memory();
      console.log(JSON.stringify({ changed: start + changed, before, after, retainedNodes: after.nodes - before.nodes,
        retainedListeners: after.jsEventListeners - before.jsEventListeners }));
    }
  } finally {
    if (process.argv.includes('--editor')) await instance.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await instance.close();
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-benchmark-'));
  try {
    const vault = path.join(root, 'vault');
    seed(vault);
    // 让初始文件脱离粗粒度时间戳的两秒复核窗口，避免测量顺序改变缓存命中率。
    await delay(2100);
    const userData = path.join(root, 'user');
    if (['--desktop', '--ui', '--review', '--graph', '--pages', '--lists', '--memory', '--editor'].some(mode => process.argv.includes(mode)) || fullQueue || denseGraph) {
      initSettings(vault, userData);
      if (process.argv.includes('--desktop')) await desktopBench(vault, userData);
      else await uiBench(vault, userData);
    } else await serverBench(vault);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { cpuSample, idleSample };
