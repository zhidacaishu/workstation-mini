const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');

const { createResourceRoutes } = require('./routes/resourceRoutes');
const { createGraphRoutes } = require('./routes/graphRoutes');
const { createNoteRoutes } = require('./routes/noteRoutes');
const { createHistoryRoutes } = require('./routes/historyRoutes');
const { createHealthRoutes } = require('./routes/healthRoutes');
const { createReviewRoutes } = require('./routes/reviewRoutes');
const { createItemRoutes } = require('./routes/itemRoutes');
const { createTodayRoutes } = require('./routes/todayRoutes');
const { createCalendarRoutes } = require('./routes/calendarRoutes');
const { createGuideRoutes } = require('./routes/guideRoutes');
const { createEditorRoutes } = require('./routes/editorRoutes');
const { encodePath } = require('./vault/paths');
const { toLocalDate } = require('./templates');
const viewHelpers = require('./viewHelpers');
const { createReviewService } = require('./reviewService');

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function wantsJson(req) {
  return req.xhr
    || req.is('application/json')
    || (req.get('accept') || '').includes('application/json');
}

// 编辑器一次提交整篇原文；10MB 足够任何正常的笔记，又不至于把一次误粘贴的巨型内容整个吞进内存。
const BODY_LIMIT = '10mb';

function createApp(config, deps) {
  const app = express();
  app.locals.trackWrite = deps?.trackWrite;
  const noopSync = async () => ({ ok: true, skipped: '同步未配置' });
  const resolved = {
    sync: {
      commitAndPush: noopSync,
      pull: noopSync,
      cycle: noopSync,
      syncReviewLogs: noopSync,
      idle: noopSync
    },
    ...deps
  };
  // 整个应用共用一个复习服务：卡片和复习日志的缓存只建一份，今日、卡组、复习、
  // 侧栏角标看到的是同一份状态。
  resolved.review ||= createReviewService({ vaultDir: config.vaultDir, device: config.device, db: resolved.db, now: resolved.now });

  // 界面跑在 Electron 里，而这个 HTTP 服务就在主进程内，所以 process.platform
  // 就是用户实际所在的平台 —— 前端不必去嗅探 userAgent。可注入是为了让回归测试
  // 能在任意平台上验两端的渲染差异，生产路径不传，走默认值。
  //
  // 主修饰键必须分平台，不能「Ctrl 或 Cmd 都认」：macOS 的 Ctrl+K 是系统级的
  // 文本编辑绑定（删到行尾），认了它就等于在编辑器里把这个键抢走。
  const isMac = (resolved.platform || process.platform) === 'darwin';

  app.disable('x-powered-by');
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));
  // EJS 模板是随应用分发的静态源码，开启缓存避免每次渲染和循环 include 都同步读盘重编译。
  app.set('view cache', true);

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'self'",
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY'
    });
    next();
  });

  if (config.internalToken) {
    app.use((req, res, next) => {
      if (safeEqual(req.get('x-workstation-internal-token'), config.internalToken)) {
        next();
        return;
      }
      res.status(403).type('text/plain').send('Forbidden');
    });
  }

  // 静态资源挂在安全头和令牌校验之后、请求体与模板上下文初始化之前，
  // 避免每个字体、样式、脚本请求都解析 Cookie 和生成草稿 UUID。
  app.use('/static', express.static(path.join(__dirname, 'public'), {
    maxAge: config.isProduction ? '1h' : 0
  }));
  // 打包的界面字体。字体文件按内容切片且版本固定，可以长时间缓存。
  for (const [name, directory] of Object.entries(viewHelpers.fontDirectories())) {
    app.use(`/static/fonts/${name}`, express.static(directory, {
      maxAge: config.isProduction ? '30d' : 0,
      index: false
    }));
  }

  app.use('/static/katex', express.static(path.join(path.dirname(require.resolve('katex/package.json')), 'dist'), {
    index: false, maxAge: config.isProduction ? '30d' : 0
  }));

  function ensureTemplateLocals(req, res) {
    if (res.locals.ui) return;
    res.locals.readOnly = config.readOnly;
    res.locals.currentPath = req.path;
    res.locals.encodePath = encodePath;
    res.locals.isMac = isMac;
    // macOS 桌面壳隐藏了系统标题栏，页面要给红绿灯让位（见 electron/platform-policy.js）。
    res.locals.insetChrome = config.windowChrome === 'inset';
    res.locals.draftId = crypto.randomUUID();
    res.locals.recovered = false;
    res.locals.editorWarning = '';
    res.locals.today = toLocalDate((resolved.now || (() => new Date()))());
    res.locals.ui = viewHelpers;
    res.locals.navCounts = { overdue: 0, review: 0 };
    res.locals.serverFlash = '';
    res.locals.editorPreview = true;
  }

  // 页面模板要用的默认值放在解析请求体之前：请求体解析出错（太大、格式坏）时
  // 直接进错误页，那时后面的中间件都还没跑，模板里缺这些变量就会崩成一页堆栈。
  app.use((req, res, next) => {
    ensureTemplateLocals(req, res);
    next();
  });

  app.use(express.urlencoded({ extended: false, limit: BODY_LIMIT }));
  app.use(express.json({ limit: BODY_LIMIT }));
  // 没有请求体或 Content-Type 不认识时，Express 5 的 req.body 是 undefined；
  // 统一成空对象，交给各路由按「缺字段」返回 400，而不是读属性时崩成 500。
  app.use((req, res, next) => {
    req.body ??= {};
    // 只用到一两个界面偏好（比如计划页上次的视图），不值得为此引入 cookie-parser。
    const rawCookie = req.get('cookie');
    if (!rawCookie) {
      req.cookies = {};
    } else {
      const cookies = {};
      for (const part of rawCookie.split(';')) {
        const index = part.indexOf('=');
        if (index < 0) continue;
        try { cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim()); } catch {}
      }
      req.cookies = cookies;
    }
    // 编辑页直接按上次的选择排成单栏或双栏，不等脚本加载完再跳（见 editor.js）。
    res.locals.editorPreview = req.cookies.editor_preview !== '0';
    next();
  });

  const navCounts = viewHelpers.createNavCounts({ config, db: resolved.db, now: resolved.now, review: resolved.review });

  // 侧栏角标只在真的渲染页面时才算：图片、媒体、JSON 接口和跳转都用不上它。
  // 同时消费写入成功后服务端写下的一次性提示 cookie（错误页不消费也不展示）。
  const SAFE_FLASH_HREF = /^\/(?:$|search|graph|plan|board\/experiment|decks|cards|history|health|guide)(?:[/?#]|$)/;
  app.use((req, res, next) => {
    const render = res.render.bind(res);
    res.render = (view, locals, callback) => {
      if (view !== 'error' && req.cookies?.ws_flash) {
        res.clearCookie('ws_flash', { path: '/' });
        try {
          const parsed = JSON.parse(req.cookies.ws_flash);
          if (parsed && typeof parsed.message === 'string' && parsed.message) {
            const href = typeof parsed.href === 'string' && SAFE_FLASH_HREF.test(parsed.href) ? parsed.href : '';
            res.locals.serverFlash = JSON.stringify({
              message: parsed.message,
              type: ['success', 'info', 'error'].includes(parsed.type) ? parsed.type : 'success',
              href,
              actionLabel: href && typeof parsed.actionLabel === 'string' ? parsed.actionLabel : ''
            });
          }
        } catch {}
      }
      if (res.locals.precomputedNavCounts) {
        res.locals.navCounts = res.locals.precomputedNavCounts;
        render(view, locals, callback);
        return;
      }
      navCounts.get(res.locals.reviewDue)
        .then(counts => { res.locals.navCounts = counts; }, () => {})
        .then(() => render(view, locals, callback));
    };
    next();
  });

  app.use(createResourceRoutes({ config }));
  app.use(createTodayRoutes({ config, ...resolved }));
  app.use(createCalendarRoutes({ config, ...resolved }));
  app.use(createReviewRoutes({ config, ...resolved }));
  app.use(createItemRoutes({ config, ...resolved }));
  app.use(createNoteRoutes({ config, ...resolved }));
  app.use(createGraphRoutes(resolved));
  app.use(createHistoryRoutes({ config, ...resolved }));
  app.use(createHealthRoutes({ config, ...resolved }));
  app.use(createGuideRoutes({ config, ...resolved }));
  app.use(createEditorRoutes({ config, ...resolved }));

  app.use((req, res) => {
    const message = `没有这个地址：${req.path}`;
    if (wantsJson(req)) {
      res.status(404).json({ ok: false, message });
      return;
    }
    res.status(404).render('error', { title: '找不到页面', message });
  });

  app.use((error, req, res, next) => {
    // 响应已经开始发了，不能再渲染错误页（会抛 ERR_HTTP_HEADERS_SENT 打到主进程）；
    // 交给 Express 默认处理，它只断开这个连接。
    if (res.headersSent) {
      next(error);
      return;
    }
    // 请求体解析阶段的错误（body-parser）：给中文说明，不露英文原文。
    if (error.type === 'entity.too.large') {
      error.status = 413;
      // 贴图走单独的 15 MB 上限（editorRoutes），别拿笔记的 10MB 提示去说一张图片。
      error.message = req.path === '/api/attachments'
        ? `图片超过 ${Math.round((error.limit || 0) / 1024 / 1024)} MB，没有保存。请先压缩或缩小后再贴。`
        : '内容超过 10MB，没有保存。请把大段内容拆到几篇笔记里。';
    } else if (error.type === 'entity.parse.failed' || error.type === 'encoding.unsupported' || error.type === 'charset.unsupported') {
      error.status = 400;
      error.message = '请求格式不正确，没有保存。';
    }
    const status = error.status || 500;
    if (status >= 500) console.error(error);
    // 索引库页损坏常常要到某个页面查询时才暴露；记下来，下次启动时重建。
    const corrupt = status >= 500 && Boolean(resolved.db?.reportError?.(error));
    const message = corrupt
      ? '索引数据库已损坏，请重启应用，启动时会自动重建。'
      : error.code === 'HISTORY_WRITE_FAILED' ? '本机历史未能保存，请检查磁盘后重试。'
      : status >= 500 ? '应用内部错误，请稍后重试。' : error.message;

    if (wantsJson(req)) {
      res.status(status).json({
        ok: false,
        message,
        ...(Array.isArray(error.completedOutputs) ? { completedOutputs: error.completedOutputs } : {})
      });
      return;
    }
    // 静态资源中间件转发错误（如 If-Match 412）会跳过普通模板初始化，这里兜底补齐。
    ensureTemplateLocals(req, res);
    res.status(status).render('error', {
      title: status === 404 ? '找不到笔记' : '出错了',
      message
    });
  });

  return app;
}

module.exports = { createApp };
