const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const request = require('supertest');
const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');
const { openDatabase } = require('../src/db');
const { createIndexer } = require('../src/vault/indexer');
const { writeNote } = require('../src/vault/note');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createClassList() {
  const values = new Set();
  return {
    toggle(name, force) {
      if (force) values.add(name);
      else values.delete(name);
    },
    remove(name) { values.delete(name); },
    contains(name) { return values.has(name); }
  };
}

function createElement(document, tagName = 'div') {
  const listeners = new Map();
  const node = {
    tagName: tagName.toUpperCase(),
    className: '',
    dataset: {},
    style: {},
    children: [],
    attributes: {},
    classList: createClassList(),
    textContent: '',
    value: '',
    hidden: false,
    disabled: false,
    isConnected: false,
    offsetHeight: 32,
    offsetWidth: 90,
    addEventListener(type, handler, options = {}) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ handler, once: Boolean(options.once) });
    },
    async dispatch(type, event = {}) {
      const entries = [...(listeners.get(type) || [])];
      for (const entry of entries) {
        await entry.handler({ preventDefault() {}, target: node, ...event });
        if (entry.once) listeners.set(type, (listeners.get(type) || []).filter(item => item !== entry));
      }
    },
    append(...children) {
      this.children.push(...children);
      children.forEach(child => { child.isConnected = true; child.parentNode = this; });
    },
    remove() {
      this.isConnected = false;
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    },
    contains(target) {
      if (target === this) return true;
      return this.children.some(child => child.contains?.(target));
    },
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name]; },
    removeAttribute(name) { delete this.attributes[name]; },
    focus() { document.activeElement = this; this.focusCalls = (this.focusCalls || 0) + 1; },
    select() { this.selectCalls = (this.selectCalls || 0) + 1; }
  };
  return node;
}

function createDialog(document) {
  const dialog = createElement(document, 'dialog');
  const form = createElement(document, 'form');
  const front = createElement(document, 'input');
  const back = createElement(document, 'textarea');
  const deck = createElement(document, 'input');
  const save = createElement(document, 'button');
  const cancel = createElement(document, 'button');
  const status = createElement(document, 'p');
  front.name = 'front';
  back.name = 'back';
  deck.name = 'deckFile';
  deck.value = 'inbox';
  status.className = 'selection-status';
  status.hidden = true;
  form.querySelector = selector => ({
    '[name=front]': front,
    '[name=back]': back,
    '[name=deckFile]': deck,
    '[data-save]': save,
    '[data-cancel]': cancel,
    '.selection-status': status
  }[selector] || null);
  form.querySelectorAll = () => [front, back, deck, save, cancel];
  dialog.querySelector = selector => selector === '[data-card-form]' ? form : null;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => {
    if (!dialog.open) return;
    dialog.open = false;
    dialog.dispatch('close');
  };
  dialog.parts = { form, front, back, deck, save, cancel, status };
  return dialog;
}

async function loadSelectionCard(requestJson, { notePath = 'reading/paper.md', editor = false } = {}) {
  const documentListeners = new Map();
  const body = createElement(null, 'body');
  const document = {
    body,
    activeElement: null,
    addEventListener(type, handler) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(handler);
    },
    createElement(tagName) {
      return tagName === 'dialog' ? createDialog(document) : createElement(document, tagName);
    },
    querySelector(selector) {
      if (selector === '.prose') return prose;
      if (selector === '[data-editor-form]' && editor) return editor;
      return null;
    },
    getElementById(id) { return id === 'main-content' ? main : null; },
    getSelection() { return selection; }
  };
  if (notePath) body.dataset.notePath = notePath;
  body.append = (...children) => {
    body.children.push(...children);
    children.forEach(child => { child.isConnected = true; child.parentNode = body; });
  };

  const prose = createElement(document, 'article');
  const textNode = { nodeType: 3, parentElement: prose };
  prose.contains = target => target === textNode || target === prose;
  const main = createElement(document, 'main');
  const original = createElement(document, 'button');
  original.isConnected = true;
  document.activeElement = original;
  let selectedText = '工具变量';
  const rect = { top: 100, bottom: 120, left: 40, right: 120, width: 80, height: 20 };
  const selection = {
    isCollapsed: false,
    anchorNode: textNode,
    focusNode: textNode,
    toString() { return selectedText; },
    getRangeAt() {
      return { commonAncestorContainer: textNode, getBoundingClientRect: () => rect };
    }
  };

  const notifications = [];
  const windowListeners = new Map();
  const window = {
    addEventListener(type, handler) { windowListeners.set(type, handler); },
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1200, innerHeight: 800,
    getComputedStyle: el => el?.style || { scrollPaddingTop: '56px', scrollPaddingBottom: '58px' },
    workstationUI: {
      requestJson,
      notify(message, options = {}) { notifications.push({ message, options }); }
    }
  };

  const script = await fs.readFile(path.join(__dirname, '..', 'src', 'public', 'selection-card.js'), 'utf8');
  vm.runInNewContext(script, { document, window, JSON, String, Math });

  return {
    document, window, body, prose, main, original, selection, notifications, rect,
    windowEvent(type) { windowListeners.get(type)(); },
    setText(value) { selectedText = value; },
    async selectionChange() {
      for (const handler of documentListeners.get('selectionchange') || []) await handler();
    },
    bubble() { return body.children.find(child => child.className === 'selection-card'); },
    dialog() { return body.children.find(child => child.className === 'selection-form'); }
  };
}

test('划词建卡使用单一原生 dialog，取消后清理并恢复焦点', async () => {
  const ui = await loadSelectionCard(async () => ({}));
  await ui.selectionChange();
  assert.ok(ui.bubble());

  await ui.bubble().children[0].dispatch('click');
  const dialog = ui.dialog();
  assert.ok(dialog);
  assert.equal(dialog.tagName, 'DIALOG');
  assert.equal(dialog.open, true);
  assert.equal(dialog.parts.front.value, '工具变量');
  assert.equal(dialog.parts.front.focusCalls, 1);
  assert.equal(dialog.parts.front.selectCalls, 1);

  await dialog.parts.cancel.dispatch('click');
  assert.equal(ui.dialog(), undefined);
  assert.equal(ui.original.focusCalls, 1);

  ui.setText('第二张');
  await ui.selectionChange();
  await ui.bubble().children[0].dispatch('click');
  const secondDialog = ui.dialog();
  assert.equal(ui.body.children.filter(child => child.className === 'selection-form').length, 1);

  ui.original.isConnected = false;
  secondDialog.close();
  assert.equal(ui.dialog(), undefined);
  assert.equal(ui.main.focusCalls, 1);
});

test('原焦点是 body 时关闭 dialog 回到主内容', async () => {
  const ui = await loadSelectionCard(async () => ({}));
  ui.document.activeElement = ui.body;
  await ui.selectionChange();
  await ui.bubble().children[0].dispatch('click');
  ui.dialog().close();
  assert.equal(ui.main.focusCalls, 1);
  assert.equal(ui.body.focusCalls, undefined);
});

test('划词建卡保持 payload，保存期间防重复提交，成功后关闭并通知', async () => {
  const pending = deferred();
  const calls = [];
  const ui = await loadSelectionCard((url, options) => {
    calls.push({ url, options });
    return pending.promise;
  });
  await ui.selectionChange();
  await ui.bubble().children[0].dispatch('click');
  const dialog = ui.dialog();
  dialog.parts.back.value = '两阶段最小二乘';
  dialog.parts.deck.value = 'econometrics';

  const first = dialog.parts.form.dispatch('submit');
  const second = dialog.parts.form.dispatch('submit');
  assert.equal(calls.length, 1);
  for (const name of ['front', 'back', 'deck', 'save', 'cancel']) {
    assert.equal(dialog.parts[name].disabled, true, `${name} 保存中必须锁定`);
  }
  assert.equal(calls[0].url, '/cards/add');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.fallbackMessage, '保存失败');
  assert.equal(calls[0].options.json.front, '工具变量');
  assert.equal(calls[0].options.json.back, '两阶段最小二乘');
  assert.equal(calls[0].options.json.deckFile, 'econometrics');
  assert.equal(calls[0].options.json.source, 'reading/paper.md');

  pending.resolve({ path: 'cards/econometrics.md' });
  await first;
  await second;
  assert.equal(ui.dialog(), undefined);
  assert.deepEqual(ui.notifications, [{ message: '已存到 cards/econometrics.md', options: {} }]);
});

test('保存期间拒绝取消、Escape、遮罩关闭和新 selection', async () => {
  const request = deferred();
  const ui = await loadSelectionCard(() => request.promise);

  await ui.selectionChange();
  await ui.bubble().children[0].dispatch('click');
  const dialog = ui.dialog();
  const saving = dialog.parts.form.dispatch('submit');

  await dialog.parts.cancel.dispatch('click');
  assert.equal(ui.dialog(), dialog);
  await dialog.dispatch('click', { target: dialog });
  assert.equal(ui.dialog(), dialog);
  let escapePrevented = false;
  await dialog.dispatch('cancel', { preventDefault() { escapePrevented = true; } });
  assert.equal(escapePrevented, true);

  ui.setText('新选区');
  await ui.selectionChange();
  assert.equal(ui.bubble(), undefined);
  assert.equal(ui.dialog(), dialog);

  request.resolve({ path: 'cards/first.md' });
  await saving;
  assert.equal(ui.dialog(), undefined);
});

test('划词建卡空正面不发请求并把焦点留在输入框', async () => {
  let calls = 0;
  const ui = await loadSelectionCard(async () => { calls += 1; return {}; });
  await ui.selectionChange();
  await ui.bubble().children[0].dispatch('click');
  const dialog = ui.dialog();
  dialog.parts.front.value = '   ';

  await dialog.parts.form.dispatch('submit');
  assert.equal(calls, 0);
  assert.equal(dialog.parts.status.textContent, '正面不能为空。');
  assert.equal(dialog.parts.status.classList.contains('is-error'), true);
  assert.equal(dialog.parts.front.focusCalls, 2);
});

test('划词建卡失败时保留 dialog 和输入并恢复保存按钮', async () => {
  const ui = await loadSelectionCard(async () => { throw new Error('磁盘繁忙'); });
  await ui.selectionChange();
  await ui.bubble().children[0].dispatch('click');
  const dialog = ui.dialog();
  dialog.parts.back.value = '不能丢失';

  await dialog.parts.form.dispatch('submit');
  assert.equal(ui.dialog(), dialog);
  assert.equal(dialog.parts.front.value, '工具变量');
  assert.equal(dialog.parts.back.value, '不能丢失');
  for (const name of ['front', 'back', 'deck', 'save', 'cancel']) {
    assert.equal(dialog.parts[name].disabled, false, `${name} 失败后必须解锁`);
  }
  assert.equal(dialog.parts.status.hidden, false);
  assert.match(dialog.parts.status.textContent, /磁盘繁忙/);
  assert.equal(dialog.parts.status.classList.contains('is-error'), true);
});

test('多行选区保留在背面，要求填写具体问题', async () => {
  const ui = await loadSelectionCard(async () => { throw new Error('未填写正面时不应保存'); });
  ui.setText('第一段\n第二段');
  await ui.selectionChange();
  await ui.bubble().children[0].dispatch('click');
  const { form, front, back, status } = ui.dialog().parts;
  assert.equal(front.value || '', '');
  assert.equal(back.value, '第一段\n第二段');
  await form.dispatch('submit');
  assert.equal(status.textContent, '正面不能为空。');
});

test('笔记重新排版后建卡按钮紧邻原选区，打开表单后滚动不会重建按钮', async () => {
  const ui = await loadSelectionCard();
  await ui.selectionChange();
  const bubble = ui.bubble();
  Object.assign(ui.rect, { top: 260, bottom: 280 });
  ui.windowEvent('resize');
  assert.equal(parseFloat(bubble.style.top) + bubble.offsetHeight, 252);
  Object.assign(ui.rect, { top: -40, bottom: -20 });
  ui.windowEvent('scroll');
  assert.equal(bubble.hidden, true);
  Object.assign(ui.rect, { top: -70, bottom: 1845 });
  ui.windowEvent('scroll');
  const visibleTop = parseFloat(bubble.style.top);
  assert.ok(!bubble.hidden && visibleTop >= 56 && visibleTop + bubble.offsetHeight <= 742);
  Object.assign(ui.rect, { top: 110, bottom: 130 });
  ui.windowEvent('scroll');
  assert.equal(bubble.hidden, false);
  await bubble.children[0].dispatch('click');
  assert.ok(ui.dialog()?.open);
  ui.windowEvent('resize');
  assert.equal(ui.bubble(), undefined);
});

test('选中的代码滚出代码块后隐藏建卡按钮，滚回时重新定位', async () => {
  const ui = await loadSelectionCard();
  ui.selection.anchorNode.parentElement = {
    parentElement: ui.prose, style: { overflowX: 'auto', overflowY: 'auto' },
    getBoundingClientRect: () => ({ left: 30, right: 320, top: 90, bottom: 150 })
  };
  await ui.selectionChange();
  const bubble = ui.bubble();
  Object.assign(ui.rect, { left: 340, right: 380 });
  ui.windowEvent('scroll');
  assert.equal(bubble.hidden, true);
  Object.assign(ui.rect, { left: 160, right: 200 });
  ui.windowEvent('scroll');
  assert.equal(bubble.hidden, false);
  assert.equal(parseFloat(bubble.style.left), 160);
});

async function setupNoteApp(t) {
  const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-selection-source-'));
  const config = loadConfig({ vaultDir });
  const db = openDatabase(':memory:');
  t.after(async () => { db.close(); await fs.rm(vaultDir, { recursive: true, force: true }); });
  const indexer = createIndexer({ db, vaultDir: config.notesDir });
  await fs.mkdir(config.notesDir);
  await writeNote(config.notesDir, 'reading/paper.md', { body: '## 方法\n\n划词建卡' });
  await writeNote(config.notesDir, 'source.md', { body: '引用 [[reading/paper]]' });
  await indexer.scan();
  return createApp(config, { db, indexer });
}

test('阅读页与已有笔记编辑页提供真实来源，新建页即使预填路径也没有来源', async t => {
  const app = await setupNoteApp(t);
  for (const route of ['/note/reading/paper.md', '/edit/reading/paper.md', '/new', '/new?path=reading/paper']) {
    const { text } = await request(app).get(route).expect(200);
    const body = text.match(/<body\b[^>]*>/)[0];
    if (route.startsWith('/new')) assert.doesNotMatch(body, /data-note-path/, route);
    else assert.match(body, /data-note-path="reading\/paper\.md"/, route);
  }
});

test('新笔记保留在编辑器时，预览建卡在提交时读取首次保存得到的实际路径', async () => {
  const editor = createElement(null, 'form');
  const fields = {
    path: { value: 'reading/paper' }, isNew: { value: '1' }, expectedHash: { value: '' }, body: { value: '正文' }
  };
  const save = createElement(null, 'button');
  editor.querySelector = selector => selector === '[data-editor-save]' ? save : fields[selector.match(/^\[name="(\w+)"\]$/)?.[1]];
  const sources = [];
  const ui = await loadSelectionCard(async (_url, options) => {
    sources.push(options.json.source);
    return { path: 'cards/inbox.md' };
  }, { notePath: '', editor });
  const response = deferred();
  const script = await fs.readFile(path.join(__dirname, '..', 'src', 'public', 'app.js'), 'utf8');
  vm.runInNewContext(script, {
    window: ui.window, document: ui.document, fetch: () => response.promise, URLSearchParams,
    FormData: class extends URLSearchParams {
      constructor() { super(Object.entries(fields).map(([name, field]) => [name, field.value])); }
    }
  });
  let refreshes = 0;
  ui.window.workstationNoteSidebar = { async refreshLinkedCards() { refreshes++; } };
  await saveSelection(ui);
  const pending = editor.dispatch('submit');
  fields.body.value += '继续输入';
  await ui.selectionChange();
  await ui.bubble().children[0].dispatch('click');
  response.resolve({ ok: true, json: async () => ({ path: 'reading/paper 2.md', hash: 'saved' }) });
  await pending;
  assert.equal(ui.body.dataset.notePath, 'reading/paper 2.md');
  await ui.dialog().parts.form.dispatch('submit');
  assert.deepEqual(sources, ['', 'reading/paper 2.md']);
  assert.equal(refreshes, 0);
});

function sidebarNodes(document, count) {
  const sidebar = createElement(document, 'aside');
  const tabs = ['outline', 'backlinks'].map(name => {
    const tab = createElement(document, 'button');
    tab.dataset.noteTab = name;
    tab.setAttribute('aria-selected', String(name === 'backlinks'));
    return tab;
  });
  const panels = ['outline', 'backlinks'].map(name => {
    const panel = createElement(document);
    panel.dataset.notePanel = name;
    panel.hidden = name === 'outline';
    panel.querySelector = () => null;
    return panel;
  });
  const badge = { textContent: String(count) };
  const cards = createElement(document, 'section');
  cards.parentElement = panels[1];
  panels[1].append(cards);
  cards.replaceWith = replacement => { panels[1].children = [replacement]; };
  sidebar.querySelector = selector => ({
    '[data-linked-cards]': panels[1].children[0],
    '[data-note-tab="backlinks"] .note-sidebar-count': badge,
    '[data-note-panel="outline"]': panels[0]
  })[selector] || null;
  sidebar.querySelectorAll = selector => ({ '[data-note-tab]': tabs, '[data-note-panel]': panels })[selector] || [];
  return { sidebar, tabs, panels, cards, badge };
}

async function loadReadingSidebar(initialSidebar, app) {
  const ui = await loadSelectionCard(app ? async (url, options) => (
    await request(app).post(url).send(options.json).expect(200)
  ).body : async () => ({ path: 'cards/inbox.md' }));
  const { window, document } = ui;
  const previous = initialSidebar ? sidebarNodes(document, 1) : null;
  const fresh = sidebarNodes(document, 2);
  const layout = createElement(document);
  layout.classList.toggle('is-single', !previous);
  if (previous) layout.append(previous.sidebar);
  const meta = createElement(document);
  meta.prepend = node => meta.children.unshift(node);
  meta.querySelector = selector => selector === '.note-navigation-jump' ? meta.children[0] : null;
  const jump = createElement(document, 'a');
  layout.querySelector = selector => selector === '.note-meta' ? meta : null;
  const baseQuery = document.querySelector;
  document.querySelector = selector => {
    if (selector === '[data-note-sidebar]') return layout.children[0];
    if (selector === '.note-layout.is-single') return layout.classList.contains('is-single') ? layout : null;
    return baseQuery(selector);
  };
  const location = { href: 'http://localhost/note/reading/paper.md#L1', hash: '#L1' };
  window.location = location;
  const requests = [];
  const parsed = [];
  const refreshed = deferred();
  const script = await fs.readFile(path.join(__dirname, '..', 'src', 'public', 'note-sidebar.js'), 'utf8');
  vm.runInNewContext(script, {
    document, window, location, clearTimeout,
    fetch: async (url, options) => {
      requests.push([url, options.headers.Accept, options.cache]);
      const html = app ? (await request(app).get(new URL(url).pathname).set('Accept', options.headers.Accept).expect(200)).text : '';
      return { ok: true, text: async () => html };
    },
    DOMParser: class {
      parseFromString(html, type) {
        parsed.push(type);
        if (app) {
          fresh.cards.innerHTML = html.match(/<section[^>]+data-linked-cards[^>]*>([\s\S]*?)<\/section>/)[1];
          fresh.badge.textContent = html.match(/data-note-tab="backlinks"[^>]*>[^<]*<span[^>]*>(\d+)<\/span>/)[1];
        }
        return { querySelector: selector => ({ '[data-note-sidebar]': fresh.sidebar, '.note-navigation-jump': jump })[selector] };
      }
    }
  });
  const refreshLinkedCards = window.workstationNoteSidebar.refreshLinkedCards;
  window.workstationNoteSidebar.refreshLinkedCards = () => {
    const update = refreshLinkedCards();
    refreshed.resolve(update);
    return update;
  };
  return { ui, previous, fresh, layout, meta, jump, requests, parsed, refreshed };
}

async function saveSelection(ui) {
  await ui.selectionChange();
  await ui.bubble().children[0].dispatch('click');
  await ui.dialog().parts.form.dispatch('submit');
  await new Promise(resolve => setImmediate(resolve));
}

test('已有侧栏建卡后显示新的关联列表、计数和复习链接，保留选中的标签和滚动位置', async t => {
  const app = await setupNoteApp(t);
  const { ui, previous, fresh, layout, requests, parsed, refreshed } = await loadReadingSidebar(true, app);
  await previous.tabs[0].dispatch('click');
  previous.panels[0].scrollTop = 120;
  await saveSelection(ui);
  assert.equal(ui.dialog(), undefined);
  await refreshed.promise;
  assert.deepEqual(requests, [[ui.window.location.href, 'text/html', 'no-store']]);
  assert.deepEqual(parsed, ['text/html']);
  assert.deepEqual(layout.children, [previous.sidebar]);
  assert.equal(previous.panels[1].children[0], fresh.cards);
  const linkedHtml = previous.panels[1].children[0].innerHTML;
  assert.match(linkedHtml, /关联卡片\s*<span class="note-sidebar-count">1<\/span>/);
  assert.match(linkedHtml, /class="linked-card-preview"[^>]*>[\s\S]*?工具变量/);
  assert.match(linkedHtml, /class="relation-review" href="\/review\?note=reading%2Fpaper\.md">复习本篇 \(1\)<\/a>/);
  assert.equal(previous.badge.textContent, '2');
  assert.equal(previous.tabs[0].getAttribute('aria-selected'), 'true');
  assert.equal(previous.panels[1].hidden, true);
  assert.equal(previous.panels[0].scrollTop, 120);
  assert.equal(ui.notifications[0].message, '已存到 cards/inbox.md');
});

test('无侧栏笔记建卡后补上跳转入口、侧栏和可操作的标签', async () => {
  const { ui, fresh, layout, meta, jump } = await loadReadingSidebar(false);
  await saveSelection(ui);
  assert.equal(layout.classList.contains('is-single'), false);
  assert.deepEqual(layout.children, [fresh.sidebar]);
  assert.deepEqual(meta.children, [jump]);
  ui.window.workstationNoteSidebar.init();
  await fresh.tabs[1].dispatch('keydown', { key: 'ArrowLeft' });
  assert.equal(fresh.tabs[0].getAttribute('aria-selected'), 'true');
  assert.equal(fresh.panels[0].hidden, false);
  assert.equal(fresh.panels[1].hidden, true);
  assert.equal(ui.document.activeElement, fresh.tabs[0]);
  assert.equal(fresh.tabs[0].focusCalls, 1);
});

test('补上侧栏时保留已有的跳转入口', async () => {
  const { ui, meta, fresh, layout } = await loadReadingSidebar(false);
  const existingJump = createElement(ui.document, 'a');
  meta.prepend(existingJump);
  await saveSelection(ui);
  assert.deepEqual(layout.children, [fresh.sidebar]);
  assert.deepEqual(meta.children, [existingJump]);
});

test('阅读页刷新失败仍关闭已保存的卡片并显示成功提示', async () => {
  const ui = await loadSelectionCard(async () => ({ path: 'cards/inbox.md' }));
  ui.window.workstationNoteSidebar = { async refreshLinkedCards() { throw new Error('读取失败'); } };
  await saveSelection(ui);
  assert.equal(ui.dialog(), undefined);
  assert.deepEqual(ui.notifications, [{ message: '已存到 cards/inbox.md', options: {} }]);
});

test('划词建卡遇到 Markdown 硬换行 <br>\\n 不产生额外空行，同时保留连续硬换行、真段落与代码块', async () => {
  const txt = value => ({ nodeType: 3, textContent: value });
  const el = (name, childNodes = []) => ({
    nodeType: 1,
    nodeName: name.toUpperCase(),
    childNodes,
    querySelectorAll: () => []
  });

  async function extractFragment(fragment) {
    const ui = await loadSelectionCard(async () => ({}));
    ui.prose.closest = () => null;
    ui.selection.getRangeAt = () => ({
      commonAncestorContainer: ui.selection.anchorNode,
      startContainer: ui.selection.anchorNode,
      endContainer: ui.selection.focusNode,
      getBoundingClientRect: () => ui.rect,
      cloneRange() {
        return {
          startContainer: ui.selection.anchorNode,
          endContainer: ui.selection.focusNode,
          cloneContents: () => fragment
        };
      }
    });
    await ui.selectionChange();
    await ui.bubble().children[0].dispatch('click');
    const dialog = ui.dialog();
    return dialog.parts.back.value || dialog.parts.front.value;
  }

  // 单个硬换行：<br> 后紧跟序列化器添加的 \n，只能保留一个换行。
  const singleBr = el('div', [el('p', [txt('第一行'), el('br'), txt('\n第二行'), el('br'), txt('\n第三行')])]);
  assert.equal(await extractFragment(singleBr), '第一行\n第二行\n第三行');

  // 连续两个硬换行：<br>\n<br>\n 保留两个换行。
  const doubleBr = el('div', [el('p', [txt('甲'), el('br'), txt('\n'), el('br'), txt('\n乙')])]);
  assert.equal(await extractFragment(doubleBr), '甲\n\n乙');

  // 真实双段落与代码块内部空行不受影响。
  const paragraphsAndCode = el('div', [
    el('p', [txt('段落一')]),
    el('p', [txt('段落二')]),
    el('pre', [el('code', [txt('line1\n\nline2')])])
  ]);
  assert.equal(await extractFragment(paragraphsAndCode), '段落一\n段落二\nline1\n\nline2');
});

test('关闭建卡表单时焦点立即归位，退场未放完也能再次打开', async () => {
  const ui = await loadSelectionCard(async () => ({}));
  const leaving = [];
  ui.window.workstationMotion = { removeAfterExit: dialog => leaving.push(dialog) };
  await ui.selectionChange();
  await ui.bubble().children[0].dispatch('click');
  const first = ui.dialog();
  await first.parts.cancel.dispatch('click');
  assert.deepEqual(leaving, [first]);
  assert.equal(first.open, false);
  assert.equal(ui.original.focusCalls, 1);

  await ui.selectionChange();
  await ui.bubble().children[0].dispatch('click');
  const dialogs = ui.body.children.filter(child => child.className === 'selection-form');
  assert.deepEqual(dialogs.map(dialog => dialog.open), [false, true]);
});
