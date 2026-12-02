const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

function desktopLaunchOptions(userData, extra = {}) {
  const env = { ...process.env, ...extra.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const userDataArg = '--workstation-user-data=' + userData;
  if (process.env.WORKSTATION_EXPECT_PACKAGED === '1' || Object.hasOwn(process.env, 'WORKSTATION_EXECUTABLE')) {
    const executablePath = process.env.WORKSTATION_EXECUTABLE;
    if (!executablePath?.trim()) {
      throw new Error('Packaged desktop tests require a non-empty WORKSTATION_EXECUTABLE.');
    }
    if (!fs.statSync(executablePath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('WORKSTATION_EXECUTABLE must point to an existing file: ' + executablePath);
    }
    try {
      fs.accessSync(executablePath, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    } catch (cause) {
      throw new Error('WORKSTATION_EXECUTABLE is not executable: ' + executablePath, { cause });
    }
    return { ...extra, executablePath, args: ['--workstation-smoke-test', userDataArg], env };
  }
  return { ...extra, args: [path.resolve(__dirname, '..'), userDataArg], env };
}

// waitForFunction 检查返回值的真值，async 谓词的 Promise 会立即被当成成功。
// 请求条件必须在测试进程中等待响应，再决定是否继续轮询。
async function waitForApi(page, endpoint, condition, { timeout = 30000, interval = 100 } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  let failure;
  while (Date.now() < deadline) {
    try {
      last = await page.evaluate(async url => {
        const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
      }, endpoint);
      if (await condition(last)) return last;
      failure = null;
    } catch (error) {
      if (page.isClosed()) throw error;
      failure = error;
    }
    await delay(interval);
  }
  throw new Error('等待 ' + endpoint + ' 超时：' + (failure?.message || JSON.stringify(last)));
}

module.exports = { desktopLaunchOptions, waitForApi };
