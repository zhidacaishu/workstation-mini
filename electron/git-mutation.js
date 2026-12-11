/**
 * 设置窗口里的 Git 仓库与远端操作（初始化、连接/更新/移除远端）。
 *
 * 这些操作和后台同步共用一条 Git 队列（runtime.sync.runSerialized），不会和推送、拉取同时改 .git。
 * 以前排队等 Git 队列时一直占着重启队列：后台正好在跑一次很慢的推送（SSH 卡住时最长 30 分钟），
 * 退出要先等重启队列，而「20 秒后取消同步」在 runtime.stop() 里，一直轮不到，
 * 应用就卡在「正在退出」；切换资料库、保存设置也被一起挡住。
 *
 * 现在重启队列里只做前置校验、记下当时的运行时和设置版本，随即释放；真正的修改排进 Git 队列，
 * 轮到执行时再复核一次：应用正在退出、运行时已被替换（切换资料库或保存设置时会重启运行时）、
 * 资料库或设置版本变了，就放弃这一次。退出和替换运行时都会先 stop() 旧运行时，stop() 会等 Git 队列排空，
 * 所以已经开始执行的修改总会完整做完，不会和资料库切换交错。
 */
function createGitMutationRunner({ enqueueRestart, assertTarget, snapshot }) {
  return async function runGitMutation(options, task) {
    const plan = await enqueueRestart(async () => {
      await assertTarget(options);
      const state = snapshot();
      const sync = state.runtime?.sync;
      // 没有运行时（例如启动失败）就没有 Git 队列和后台同步，仍在重启队列里直接做完。
      if (typeof sync?.runSerialized !== 'function') {
        return { done: true, value: await task(state.vaultDir) };
      }
      return { done: false, sync, state };
    });
    if (plan.done) return plan.value;

    return plan.sync.runSerialized(async () => {
      const now = snapshot();
      if (now.quitting) throw new Error('应用正在退出，这次 Git 操作已取消。');
      if (now.runtime !== plan.state.runtime
        || now.vaultDir !== plan.state.vaultDir
        || now.revision !== plan.state.revision) {
        throw new Error('等待后台同步期间资料库或设置发生了变化，这次 Git 操作已取消，请重试。');
      }
      return task(plan.state.vaultDir);
    });
  };
}

module.exports = { createGitMutationRunner };
