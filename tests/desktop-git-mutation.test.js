const test = require('node:test');
const assert = require('node:assert/strict');

const { createGitMutationRunner } = require('../electron/git-mutation');

// 与主进程和后台同步相同，每次操作都排在上一次操作结束后。
function serialQueue() {
  let tail = Promise.resolve();
  return operation => {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  };
}

function setup(assertTarget = async () => {}) {
  const enqueueRestart = serialQueue();
  const runSerialized = serialQueue();
  const runtime = { sync: { runSerialized } };
  const state = { runtime, vaultDir: '/vault', revision: 1, quitting: false };
  const runGitMutation = createGitMutationRunner({
    enqueueRestart,
    assertTarget,
    snapshot: () => ({ ...state })
  });
  return { enqueueRestart, runSerialized, state, runGitMutation };
}

test('Git 队列空闲时在原资料库上执行设置里的 Git 操作并返回结果', async t => {
  const { runGitMutation } = setup();
  const task = t.mock.fn(async () => 'done');
  assert.equal(await runGitMutation({}, task), 'done');
  assert.deepEqual(task.mock.calls.map(call => call.arguments), [['/vault']]);
});

test('等待后台同步时让出重启队列，退出或目标变化时取消尚未开始的 Git 操作', { timeout: 3000 }, async t => {
  const changed = /资料库或设置发生了变化/;
  for (const [field, change, expected] of [
    ['退出', state => { state.quitting = true; }, /应用正在退出/],
    ['运行时', state => { state.runtime = { sync: state.runtime.sync }; }, changed],
    ['资料库', state => { state.vaultDir = '/other'; }, changed],
    ['设置版本', state => { state.revision += 1; }, changed]
  ]) {
    const { enqueueRestart, runSerialized, state, runGitMutation } = setup();
    const slowPush = Promise.withResolvers();
    runSerialized(() => slowPush.promise);
    const task = t.mock.fn();
    const mutation = runGitMutation({}, task);

    // 推送仍被阻塞时，退出或切换资料库必须能先进入重启队列。
    await enqueueRestart(() => change(state));
    slowPush.resolve();
    await assert.rejects(mutation, expected, field);
    assert.equal(task.mock.callCount(), 0, field);
  }
});

test('已经开始执行的 Git 操作不会因随后退出而中断', async () => {
  const { state, runGitMutation } = setup();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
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

test('前置校验失败时不进入 Git 队列', async t => {
  const { state, runGitMutation } = setup(async () => { throw new Error('只读模式'); });
  const queued = t.mock.method(state.runtime.sync, 'runSerialized');
  await assert.rejects(runGitMutation({}, async () => 'never'), /只读模式/);
  assert.equal(queued.mock.callCount(), 0);
});

test('没有运行时时在重启队列里直接执行', async () => {
  const { state, runGitMutation } = setup();
  state.runtime = null;
  assert.equal(await runGitMutation({}, async vaultDir => vaultDir), '/vault');
});
