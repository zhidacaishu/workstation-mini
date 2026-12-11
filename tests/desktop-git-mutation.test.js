const test = require('node:test');
const assert = require('node:assert/strict');

const { createGitMutationRunner } = require('../electron/git-mutation');

function deferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

// 与 main.js 的 enqueueRestart、sync.js 的 enqueue 相同的串行队列语义。
function serialQueue() {
  let tail = Promise.resolve();
  return {
    run(operation) {
      const result = tail.then(operation);
      tail = result.catch(() => {});
      return result;
    },
    settled: () => tail
  };
}

function setup() {
  const restart = serialQueue();
  const gitQueue = serialQueue();
  const runtime = { sync: { runSerialized: operation => gitQueue.run(operation) } };
  const state = { runtime, vaultDir: '/vault', revision: 1, quitting: false };
  const runGitMutation = createGitMutationRunner({
    enqueueRestart: operation => restart.run(operation),
    assertTarget: async () => {},
    snapshot: () => ({ ...state })
  });
  return { restart, gitQueue, runtime, state, runGitMutation };
}

async function settledWithin(promise, ms) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), ms); });
  try {
    return await Promise.race([promise.then(() => 'settled'), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

test('Git 队列空闲时在原资料库上执行设置里的 Git 操作并返回结果', async () => {
  const { runGitMutation } = setup();
  const seen = [];
  const result = await runGitMutation({}, async vaultDir => {
    seen.push(vaultDir);
    return 'done';
  });
  assert.equal(result, 'done');
  assert.deepEqual(seen, ['/vault']);
});

test('等待后台同步时不占用重启队列；退出时放弃尚未开始的 Git 操作', async () => {
  const { restart, gitQueue, state, runGitMutation } = setup();
  const slowPush = deferred();
  const push = gitQueue.run(() => slowPush.promise);
  let ran = false;
  const mutation = runGitMutation({}, async () => { ran = true; });

  // 以前这里要等推送跑完：退出流程先等重启队列，runtime.stop() 里的取消永远轮不到。
  assert.equal(await settledWithin(restart.settled(), 200), 'settled');

  state.quitting = true;
  slowPush.resolve();
  await push;
  await assert.rejects(mutation, /应用正在退出/);
  assert.equal(ran, false);
});

test('等待期间运行时被替换、资料库或设置版本变化时放弃这次 Git 操作', async () => {
  for (const change of [
    state => { state.runtime = { sync: state.runtime.sync }; },
    state => { state.vaultDir = '/other'; },
    state => { state.revision += 1; }
  ]) {
    const { gitQueue, state, runGitMutation } = setup();
    const slowPush = deferred();
    gitQueue.run(() => slowPush.promise);
    let ran = false;
    const mutation = runGitMutation({}, async () => { ran = true; });
    await new Promise(resolve => setImmediate(resolve));
    change(state);
    slowPush.resolve();
    await assert.rejects(mutation, /资料库或设置发生了变化/);
    assert.equal(ran, false);
  }
});

test('已经开始执行的 Git 操作不会因随后退出而中断', async () => {
  const { state, runGitMutation } = setup();
  const started = deferred();
  const release = deferred();
  const mutation = runGitMutation({}, async () => {
    started.resolve();
    await release.promise;
    return 'finished';
  });
  await started.promise;
  state.quitting = true;
  release.resolve();
  assert.equal(await mutation, 'finished');
});

test('前置校验失败时不进入 Git 队列；没有运行时时在重启队列里直接执行', async () => {
  const restart = serialQueue();
  let queued = false;
  const runtime = { sync: { runSerialized: () => { queued = true; } } };
  const rejecting = createGitMutationRunner({
    enqueueRestart: operation => restart.run(operation),
    assertTarget: async () => { throw new Error('只读模式下不能修改 Git 仓库或远端配置。'); },
    snapshot: () => ({ runtime, vaultDir: '/vault', revision: 1, quitting: false })
  });
  await assert.rejects(rejecting({}, async () => 'never'), /只读模式/);
  assert.equal(queued, false);

  const withoutRuntime = createGitMutationRunner({
    enqueueRestart: operation => restart.run(operation),
    assertTarget: async () => {},
    snapshot: () => ({ runtime: null, vaultDir: '/vault', revision: 1, quitting: false })
  });
  assert.equal(await withoutRuntime({}, async vaultDir => `ran:${vaultDir}`), 'ran:/vault');
});
