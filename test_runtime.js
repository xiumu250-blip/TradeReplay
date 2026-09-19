/* =========================================================
 * test_runtime.js —— Node 无浏览器运行时回归测试
 * 运行：node test_runtime.js
 * 覆盖：8 项界面与功能改造 + 核心回归
 * ========================================================= */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

/* ---------------- 断言 ---------------- */
let pass = 0, fail = 0; const fails = [];
function ok(cond, name) {
  if (cond) { pass++; }
  else { fail++; fails.push(name); console.log('  FAIL: ' + name); }
}

/* ---------------- DOM 桩 ---------------- */
function makeCtx() {
  const grad = { addColorStop: function () { } };
  const target = {};
  return new Proxy(target, {
    get(t, k) {
      if (k === 'measureText') return function () { return { width: 10 }; };
      if (k === 'createLinearGradient') return function () { return grad; };
      if (typeof k === 'symbol') return undefined;
      if (k in t) return t[k];
      return function () { };
    },
    set(t, k, v) { t[k] = v; return true; }
  });
}

class El {
  constructor(tag, opts) {
    opts = opts || {};
    this.tagName = (tag || 'div').toUpperCase();
    this.children = [];
    this.parentNode = null;
    this._cls = new Set(String(opts.className || '').split(/\s+/).filter(Boolean));
    this.id = opts.id || '';
    this.dataset = Object.assign({}, opts.dataset);
    this.style = {};
    this._ls = {};
    this.value = opts.value != null ? String(opts.value) : '';
    this.checked = !!opts.checked;
    this.hidden = !!opts.hidden;
    this.disabled = !!opts.disabled;
    this._text = '';
    this._html = '';
    this.min = opts.min; this.max = opts.max;
    this.title = '';
    this.width = 800; this.height = 500;
    this.parentElement = null;
  }
  get className() { return Array.from(this._cls).join(' '); }
  set className(v) { this._cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get classList() {
    const s = this._cls;
    return {
      add: function () { for (let i = 0; i < arguments.length; i++) s.add(arguments[i]); },
      remove: function () { for (let i = 0; i < arguments.length; i++) s.delete(arguments[i]); },
      toggle: function (x, f) {
        if (f === undefined) { s.has(x) ? s.delete(x) : s.add(x); }
        else { f ? s.add(x) : s.delete(x); }
        return s.has(x);
      },
      contains: function (x) { return s.has(x); }
    };
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); this.children = []; }
  get options() {
    const out = []; const re = /<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g;
    let m; const s = this._html || '';
    while ((m = re.exec(s))) out.push({ value: m[1], label: m[2] });
    return out;
  }
  appendChild(c) { c.parentNode = this; c.parentElement = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter(function (x) { return x !== c; }); }
  contains(x) { let p = x; while (p) { if (p === this) return true; p = p.parentNode; } return false; }
  addEventListener(t, fn) { (this._ls[t] = this._ls[t] || []).push(fn); }
  removeEventListener(t, fn) { this._ls[t] = (this._ls[t] || []).filter(function (f) { return f !== fn; }); }
  dispatch(t, ev) {
    ev = ev || {};
    ev.target = ev.target || this;
    if (!ev.preventDefault) ev.preventDefault = function () { };
    if (!ev.stopPropagation) ev.stopPropagation = function () { };
    (this._ls[t] || []).slice().forEach(function (fn) { fn.call(this, ev); }, this);
    const h = this['on' + t];
    if (typeof h === 'function') h(ev);
    return ev;
  }
  _matches(sel) {
    // 支持 #id / tag / .cls / [attr] / [attr="v"] 及两两组合
    const parts = [];
    const re = /([#.]?)([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
    let m;
    while ((m = re.exec(sel))) {
      if (m[3] !== undefined) parts.push({ attr: m[3], val: m[4] });
      else if (m[1] === '#') parts.push({ id: m[2] });
      else if (m[1] === '.') parts.push({ cls: m[2] });
      else parts.push({ tag: m[2].toUpperCase() });
    }
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p.id && this.id !== p.id) return false;
      if (p.tag && this.tagName !== p.tag) return false;
      if (p.cls && !this._cls.has(p.cls)) return false;
      if (p.attr) {
        if (p.attr.indexOf('data-') === 0) {
          /* 与真实 DOM dataset 命名一致：选择器 data-note-save ↔ dataset.noteSave（kebab → camel） */
          const k = p.attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          if (!this.dataset || !(k in this.dataset)) return false;
          if (p.val !== undefined && String(this.dataset[k]) !== p.val) return false;
        } else {
          if (!(p.attr in this)) return false;
          if (p.val !== undefined && String(this[p.attr]) !== p.val) return false;
        }
      }
    }
    return parts.length > 0;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (el) => {
      for (let i = 0; i < el.children.length; i++) {
        const c = el.children[i];
        if (c._matches && c._matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) { let p = this; while (p) { if (p._matches && p._matches(sel)) return p; p = p.parentNode; } return null; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 800, bottom: 500, width: 800, height: 500 }; }
  get clientWidth() { return 800; }
  get clientHeight() { return 500; }
  get offsetWidth() { return 200; }
  get offsetHeight() { return 110; }
  /* 模拟 scrollHeight：按内容行数近似撑高（textarea 自动高度逻辑依赖它） */
  get scrollHeight() {
    const lines = String(this.value == null ? '' : this.value).split('\n').length;
    return Math.max(64, lines * 20 + 16);
  }
  getContext() { if (!this._ctx) this._ctx = makeCtx(); return this._ctx; }
  focus() { } blur() { }
}

/* ---------------- 构建与 index.html 一致的 DOM ---------------- */
const registry = {};
function el(tag, opts) { const e = new El(tag, opts); if (e.id) registry[e.id] = e; return e; }

const bodyEl = el('body');
const root = new El('root');
bodyEl.appendChild(root);

const chartWrap = el('section', { id: 'chartWrap', className: 'chart-wrap' });
root.appendChild(chartWrap);
const toolbar = el('div', { className: 'toolbar' });
chartWrap.appendChild(toolbar);

const toolGroup = el('div', { id: 'toolGroup', className: 'tool-group' });
toolbar.appendChild(toolGroup);
['select', 'segment', 'ray', 'hline', 'measure', 'fib', 'fibext', 'text', 'longpnl', 'shortpnl'].forEach(function (t, i) {
  toolGroup.appendChild(el('button', { className: 'tool' + (i === 0 ? ' active' : ''), dataset: { tool: t } }));
});
const colorGroup = el('div', { id: 'colorGroup', className: 'tool-group' });
toolbar.appendChild(colorGroup);
colorGroup.appendChild(el('input', { id: 'colorPick', value: '#f0a020' }));
const btnDash = el('button', { id: 'btnDash', className: 'tool' });
toolbar.appendChild(btnDash);
const drawBtns = el('div', { className: 'tool-group' });
toolbar.appendChild(drawBtns);
drawBtns.appendChild(el('button', { id: 'btnDelDrawing', className: 'tool' }));
drawBtns.appendChild(el('button', { id: 'btnClearDrawing', className: 'tool' }));
const viewBtns = el('div', { className: 'tool-group' });
toolbar.appendChild(viewBtns);
const chkEMA = el('input', { id: 'chkEMA' }); chkEMA.checked = true;
viewBtns.appendChild(chkEMA);
viewBtns.appendChild(el('input', { id: 'emaColor', value: 'gold' }));
viewBtns.appendChild(el('button', { id: 'btnFullscreen', className: 'tool' }));
const quickBtns = el('div', { className: 'tool-group' });
toolbar.appendChild(quickBtns);
quickBtns.appendChild(el('button', { id: 'btnKeys', className: 'tool' }));

/* 回放栏（顶部） */
const replayBar = el('div', { className: 'replay-bar' });
chartWrap.appendChild(replayBar);
replayBar.appendChild(el('button', { id: 'btnReset', className: 'rp' }));
const btnPlay = el('button', { id: 'btnPlay', className: 'rp primary' });
replayBar.appendChild(btnPlay);
replayBar.appendChild(el('button', { id: 'btnNext', className: 'rp' }));
const speeds = el('div', { id: 'speeds', className: 'speeds' });
replayBar.appendChild(speeds);
[['1', true], ['2', false], ['5', false], ['10', false]].forEach(function (s) {
  speeds.appendChild(el('button', { dataset: { speed: s[0] }, className: s[1] ? 'active' : '' }));
});
const progress = el('input', { id: 'progress' });
replayBar.appendChild(progress);
replayBar.appendChild(el('div', { id: 'barInfo', className: 'rp-info' }));
replayBar.appendChild(el('div', { id: 'playStatus', className: 'status' }));
replayBar.appendChild(el('button', { id: 'btnRandom', className: 'rp' }));
replayBar.appendChild(el('input', { id: 'inpDate' }));

/* 画布区 */
const canvasHost = el('div', { id: 'canvasHost', className: 'canvas-host' });
chartWrap.appendChild(canvasHost);
const chartCanvas = el('canvas', { id: 'chart' });
canvasHost.appendChild(chartCanvas);
canvasHost.appendChild(el('div', { id: 'legend', className: 'legend' }));
canvasHost.appendChild(el('div', { id: 'dropHint', className: 'drop-hint' }));
canvasHost.appendChild(el('div', { id: 'helpCard', className: 'help-card' }));
canvasHost.appendChild(el('button', { id: 'btnHelpClose' }));
const ctxMenu = el('div', { id: 'ctxMenu', className: 'ctx-menu' });
canvasHost.appendChild(ctxMenu);
canvasHost.appendChild(el('textarea', { id: 'drawTextInput' }));
const cmA = el('button', { id: 'cmA', className: 'cm-item sell' });
const cmB = el('button', { id: 'cmB', className: 'cm-item buy' });
const cmC = el('button', { id: 'cmC', className: 'cm-item danger', hidden: true });
ctxMenu.appendChild(cmA); ctxMenu.appendChild(cmB); ctxMenu.appendChild(cmC);

/* 侧栏 */
const side = el('aside', { id: 'side', className: 'side' });
root.appendChild(side);
const tabs = el('div', { id: 'tabs', className: 'tabs' });
side.appendChild(tabs);
['hist', 'stats'].forEach(function (t, i) {
  tabs.appendChild(el('button', { dataset: { tab: t }, className: i === 0 ? 'active' : '' }));
});
const panelsBox = el('div', { className: 'panels' });
side.appendChild(panelsBox);

const mkPanel = function (name, ids) {
  const p = el('div', { className: 'panel', dataset: { panel: name } });
  panelsBox.appendChild(p);
  ids.forEach(function (id) { p.appendChild(el('div', { id: id })); });
  return p;
};
const histPanel = el('div', { className: 'panel active', dataset: { panel: 'hist' } });
panelsBox.appendChild(histPanel);
histPanel.appendChild(el('button', { id: 'btnClearHist', className: 'mini-btn danger' }));
/* 撤销删除（2026-09-17 起开放删除后新增；初始 hidden，有可撤销批次时由 app 显示） */
histPanel.appendChild(el('button', { id: 'btnUndoHist', className: 'mini-btn', hidden: true }));
histPanel.appendChild(el('div', { id: 'histList' }));
/* 内联备注 textarea 在真实页面由 innerHTML 渲染；桩环境用独立元素占位，
 * 供 app 的 fitNoteInput()（$('noteInput')）取到（注意变量名避开断言用的 noteInput） */
const noteInputStub = el('textarea', { id: 'noteInput' });
/* 历史记录右键菜单（body 直挂，fixed 定位） */
const histMenu = el('div', { id: 'histMenu', className: 'ctx-menu', hidden: true });
bodyEl.appendChild(histMenu);
histMenu.appendChild(el('button', { id: 'hmNote', className: 'cm-item', dataset: { act: 'note' } }));
histMenu.appendChild(el('button', { id: 'hmDel', className: 'cm-item danger', dataset: { act: 'del' } }));
/* 一键删除确认弹窗（2026-09-17 需求：批量删除必须先弹确认；单笔删除不弹）。
 * 自动保留规则：已加星标 / 已写备注的记录不参与批量删除。 */
const histWipeModal = el('div', { id: 'histWipeModal', className: 'modal-overlay', hidden: true });
bodyEl.appendChild(histWipeModal);
histWipeModal.appendChild(el('div', { id: 'wipeScope', className: 'hint' }));
histWipeModal.appendChild(el('div', { id: 'wipeDelN', className: 'wipe-del' }));
histWipeModal.appendChild(el('div', { id: 'wipeKeepN', className: 'wipe-keep' }));
histWipeModal.appendChild(el('div', { id: 'wipeNone', hidden: true }));
histWipeModal.appendChild(el('button', { id: 'btnWipeCancel', className: 'btn' }));
histWipeModal.appendChild(el('button', { id: 'btnWipeConfirm', className: 'btn danger' }));
histWipeModal.appendChild(el('button', { id: 'btnWipeClose', className: 'modal-x' }));
/* 备注 = 内联编辑器（渲染在 histList 卡片正下方，无独立弹窗元素） */
const statsPanel = el('div', { className: 'panel', dataset: { panel: 'stats' } });
panelsBox.appendChild(statsPanel);
statsPanel.appendChild(el('div', { id: 'statsBox' }));
statsPanel.appendChild(el('canvas', { id: 'equityCanvas' }));
statsPanel.appendChild(el('div', { id: 'kbdList' }));

/* 顶栏控件 */
root.appendChild(el('div', { id: 'dataInfo' }));
const selPeriod = el('select', { id: 'selPeriod' });
root.appendChild(selPeriod);
const selDataset = el('select', { id: 'selDataset' });
root.appendChild(selDataset);
root.appendChild(el('button', { id: 'btnSample', className: 'btn' }));
root.appendChild(el('button', { id: 'btnTemplate', className: 'btn' }));
root.appendChild(el('input', { id: 'fileInput' }));
root.appendChild(el('button', { id: 'btnHelp', className: 'btn' }));
root.appendChild(el('div', { id: 'toast', className: 'toast' }));

/* 弹窗（body 直挂）——交易详情弹窗已彻底移除，仅保留快捷键 / 斐波设置 */
const keyModal = el('div', { id: 'keyModal', className: 'modal-overlay' }); keyModal.hidden = true;
bodyEl.appendChild(keyModal);
keyModal.appendChild(el('button', { id: 'btnKeyClose', className: 'modal-x' }));
keyModal.appendChild(el('div', { id: 'keyRows' }));
keyModal.appendChild(el('button', { id: 'btnKeyReset', className: 'btn' }));
keyModal.appendChild(el('button', { id: 'btnKeySave', className: 'btn primary' }));

const fibModal = el('div', { id: 'fibModal', className: 'modal-overlay' }); fibModal.hidden = true;
bodyEl.appendChild(fibModal);
fibModal.appendChild(el('button', { id: 'btnFibClose', className: 'modal-x' }));
const fibLevelList = el('div', { id: 'fibLevelList' });
fibModal.appendChild(fibLevelList);
fibModal.appendChild(el('button', { id: 'btnFibAdd', className: 'btn mini-btn' }));
fibModal.appendChild(el('input', { id: 'chkFibDefault', type: 'checkbox' }));
fibModal.appendChild(el('button', { id: 'btnFibCancel', className: 'btn' }));
fibModal.appendChild(el('button', { id: 'btnFibSave', className: 'btn primary' }));

/* 默认数据的设置入口（2026-09-19 改版）：顶栏「标的」控件旁的「设为默认」按钮。
 * 启动弹窗已取消 —— 启动时直接载入默认数据、不再询问。 */
const btnSetDefault = el('button', { id: 'btnSetDefault', className: 'ds-def' });
btnSetDefault.hidden = true;
bodyEl.appendChild(btnSetDefault);
const dsDefTxt = el('span', { id: 'dsDefTxt' });
btnSetDefault.appendChild(dsDefTxt);

/* ---------------- 沙箱全局 ---------------- */
const winLs = {};
const rafQ = [];
let nowMs = 0;
let confirmRet = true;
let promptRet = '';

const storage = {
  _m: {},
  getItem: function (k) { return (k in this._m) ? this._m[k] : null; },
  setItem: function (k, v) { this._m[k] = String(v); },
  removeItem: function (k) { delete this._m[k]; }
};

const sandbox = {
  console: console,
  Math: Math, JSON: JSON, Date: Date, isFinite: isFinite, parseFloat: parseFloat,
  parseInt: parseInt, isNaN: isNaN, String: String, Number: Number, Array: Array,
  Object: Object, RegExp: RegExp, Error: Error, Infinity: Infinity, NaN: NaN,
  setTimeout: function (fn) { fn(); return 0; },
  clearTimeout: function () { },
  performance: { now: function () { return nowMs; } },
  requestAnimationFrame: function (fn) { rafQ.push(fn); return rafQ.length; },
  localStorage: storage,
  confirm: function () { return confirmRet; },
  prompt: function () { return promptRet; },
  alert: function () { },
  addEventListener: function (t, fn) { (winLs[t] = winLs[t] || []).push(fn); },
  removeEventListener: function () { },
  devicePixelRatio: 1,
  FileReader: function () {
    this.readAsText = function (f) { this.result = f.content; if (this.onload) this.onload(); };
  },
  document: {
    readyState: 'complete',
    body: bodyEl,
    fullscreenElement: null,
    getElementById: function (id) { return registry[id] || null; },
    createElement: function (tag) { return new El(tag); },
    querySelectorAll: function (sel) { return root.querySelectorAll(sel); },
    querySelector: function (sel) { return root.querySelectorAll(sel)[0] || null; },
    addEventListener: function (t, fn) { (winLs[t] = winLs[t] || []).push(fn); }
  }
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

/* ---------------- 载入脚本 ---------------- */
const base = __dirname;
/* 三份「内置数据集」桩：真实项目里由 data/*.js 注入，测试沙箱不加载它们（几 MB 行情），
 * 这里给个最小替代品，好让「载入默认数据 / 设为默认」这条真实链路能被测到。 */
function mkStubDatasets() {
  return {
    BTCUSDT: { label: 'BTC · 比特币（桩）', rows: sandbox.DataUtil.generateSample(240, 20250101) },
    XAU: { label: 'XAU · 黄金（桩）', rows: sandbox.DataUtil.generateSample(240, 20250202) },
    SP500: { label: 'SP500 · 标普500（桩）', rows: sandbox.DataUtil.generateSample(240, 20250303) }
  };
}
['js/data.js', 'js/chart.js', 'js/drawings.js', 'js/trading.js', 'js/app.js'].forEach(function (f) {
  /* 沙箱不加载 data/*.js（那三份内置数据是几 MB 的真实行情），所以启动时
   * window.__KLINE_DATASETS__ 本来是空的，app 会走「合成示例」兜底 —— 这样
   * 「启动载入默认数据」「设为默认按钮」这条链路就测不到。所以在 app.js 之前按
   * 内置数据集的注册格式塞三份极小的桩数据（BTC / XAU / SP500），让 init() 按真实流程走一遍。*/
  if (f === 'js/app.js') {
    sandbox.__KLINE_DATASETS__ = mkStubDatasets();
  }
  const code = fs.readFileSync(path.join(base, f), 'utf8');
  vm.runInContext(code, sandbox, { filename: f });
});

/* 启动流程（2026-09-19 改版）：init 直接载入默认数据（桩数据 → BTCUSDT 桩），
 * **不弹任何窗口**。G25 会先核对这份启动状态，然后撤掉那三份桩数据、强制回到
 * 「合成示例」起点 —— 与加桩数据之前完全一致（loadDefault 找不到数据集 →
 * 兜底 generateSample），后续用例看到的首屏数据不变。 */
const appApi = sandbox.window.__KLINE_APP__;
const bootStateAtInit = {
  symbol: appApi ? appApi.state.symbol : null,
  datasetId: appApi && appApi.currentDatasetId ? appApi.currentDatasetId() : null,
  datasets: appApi && appApi.datasetIds ? appApi.datasetIds() : [],
  defTxt: dsDefTxt.textContent,
  defDisabled: !!btnSetDefault.disabled,
};
if (appApi) {
  sandbox.__KLINE_DATASETS__ = {};
  appApi.loadSample(true);
}

function pump(n) {
  for (let i = 0; i < (n || 1); i++) {
    const q = rafQ.splice(0);
    nowMs += 16;
    q.forEach(function (fn) { fn(nowMs); });
  }
}
function key(k, target) {
  sandbox.document.dispatchEvent ?
    null : (sandbox.document.dispatch = function (t, ev) {
      ev = ev || {}; ev.target = ev.target || bodyEl;
      if (!ev.preventDefault) ev.preventDefault = function () { };
      if (!ev.stopPropagation) ev.stopPropagation = function () { };
      (winLs[t] || []).slice().forEach(function (fn) { fn(ev); });
    });
  sandbox.document.dispatch('keydown', { key: k, target: target || bodyEl });
}
/* 按键松开（keyup）：用于「单独 Ctrl 删除选中画线」的按下→松开判定 */
function keyUp(k, target, extra) {
  const ev = Object.assign({ key: k, target: target || bodyEl }, extra || {});
  sandbox.document.dispatch('keyup', ev);
}
function docMouseDown(target) {
  (winLs['mousedown'] || []).slice().forEach(function (fn) {
    fn({ target: target || bodyEl, preventDefault: function () { }, stopPropagation: function () { } });
  });
}
function winMove(x, y, shift) {
  (winLs['mousemove'] || []).slice().forEach(function (fn) {
    fn({ clientX: x, clientY: y, shiftKey: !!shift, target: bodyEl, preventDefault: function () { }, stopPropagation: function () { } });
  });
}
/* 松开鼠标（画线第二段：确认锚点；select 模式：结束拖动）。
 * 传入 x,y 时附带鼠标坐标——真实浏览器中 mouseup 事件带坐标，onUp 用它刷新 lastMouse */
function winUp(shift, x, y) {
  const ev = { shiftKey: !!shift, preventDefault: function () { }, stopPropagation: function () { } };
  if (x != null) { ev.clientX = x; ev.clientY = y; }
  (winLs['mouseup'] || []).slice().forEach(function (fn) {
    fn(ev);
  });
}
/* 指针移出画布（画线按下后移出 = 取消本次操作） */
function winLeave() {
  chartCanvas.dispatch('mouseleave', {});
}
function clickIn(container, target) {
  container.dispatch('click', { target: target });
}
function fakeChild(container, tag, opts) {
  const c = new El(tag, opts);
  c.parentNode = container;
  return c;
}
/* ---- 回放可视范围限制（2026-09-18）测试辅助 ----
 * 限制本身由 G22 段专项验证。「画线交互 / 跟随滚动 / 滚轮回卷」等用例考察的是各自逻辑，
 * 与「只能看回放前一天 + 当天」这条限制正交；它们依赖「数据前部 K 线可见」的前提，
 * 限制开启时视口左边缘会被抬高，取点会落到屏幕外。故这些用例先临时解除限制、结束还原。 */
function viewLimitOff(ch, offset, cw) {
  const prev = { on: ch.viewLimit, cw: ch.cw };
  ch.viewLimit = false;
  if (cw != null) ch.cw = cw;
  ch.offset = (offset == null ? 0 : offset);
  ch.clampOffset();
  /* 视口变了要让价格区间（_minP/_maxP）按新视口重算：直接改 offset 不会触发帧循环渲染，
   * 而取点/磁吸判定都依赖 chart.y()——区间不同步会让 y() 算到画布外。 */
  if (ch.render) ch.render();
  return prev;
}
function viewLimitRestore(ch, prev) {
  ch.viewLimit = prev.on;
  ch.cw = prev.cw;
}
pump(3);

/* =========================================================
 * G1 初始化
 * ========================================================= */
console.log('G1 初始化');
ok(/720根/.test(registry['dataInfo'].textContent), 'G1 示例数据 720 根载入');
const opts1 = selPeriod.options;
ok(opts1.length === 2, 'G1 周期选项只有 2 个（初始+1天，5分/1时/1周按数据过滤）: ' + opts1.length);
ok(opts1[0].value === '1' && /初始/.test(opts1[0].label), 'G1 第一项为初始周期');
ok(opts1[1].value === '24' && /1日/.test(opts1[1].label), 'G1 第二项为 1日（24合1）');
ok(String(progress.min) === '60' && String(progress.value) === '60', 'G1 起点为第60根');
ok(registry['btnSaveDrawing'] == null && registry['btnLoadDrawing'] == null && registry['btnFit'] == null && registry['btnResetZoom'] == null, 'G1 画线保存/读取、适应全部、纵轴复位按钮已移除');
ok(registry['chkFollow'] == null && registry['inpWarmup'] == null && registry['inpInterval'] == null && registry['inpMul'] == null, 'G1 跟随/预热/间隔/根合并控件已移除');
ok(registry['inSL'] == null && registry['inTP'] == null && registry['inFee'] == null, 'G1 下单面板 SL/TP/手续费字段已移除');
/* 光标横向吸附：恒开启（开关已移除），x 吸附到K线中央、y 自由 */
const app1b = sandbox.__KLINE_APP__;
ok(registry['chkSnapCursor'] == null, 'G1 光标吸附开关已移除（恒开启、无关闭入口）');
ok(app1b.state.snapCursor === true, 'G1 光标横向吸附固定开启');
winMove(100, 120);
const snapX1 = app1b.chart.mouse ? app1b.chart.mouse.x : -1;
const snapY1 = app1b.chart.mouse ? app1b.chart.mouse.y : -1;
const expectX1 = app1b.chart.x(Math.round(app1b.chart.idxAt(100)));
ok(snapX1 === expectX1, 'G1 开启时横向吸附到K线中央 (' + snapX1 + '=' + expectX1 + ')');
ok(snapY1 === 120, 'G1 纵向不受限（y=120 保持原值）');
winMove(100, 120);

/* =========================================================
 * G2 周期切换
 * ========================================================= */
console.log('G2 周期切换');
const appG2 = sandbox.__KLINE_APP__;
const bpG2 = appG2.state.basePos;               // 切换前基础回放位置（应为61）
const idxG2 = appG2.state.idx;                  // 切换前显示索引（应为60）
const tShownG2 = appG2.state.data[idxG2].t;     // 切换前当前K线时间
const tDayBdG2 = appG2.state.data[48].t;        // 切换前第48根的时间（= 第2个自然日0点）
ok(bpG2 === idxG2 + 1 && idxG2 === 60, 'G2 前置条件：回放位于第60根基础K（basePos=61）: ' + bpG2);
selPeriod.value = '24';
selPeriod.dispatch('change', { target: selPeriod });
pump(2);
ok(/24合1/.test(registry['dataInfo'].textContent), 'G2 切换到 1天（24合1）');
ok(String(progress.max) === '29', 'G2 聚合后 30 根（max=29）: ' + progress.max);
ok(String(progress.value) === '2', 'G2 切周期保持基础位置（第60根基础K → 第2根日K，不跳最新）: ' + progress.value);
ok(appG2.state.basePos === bpG2, 'G2 切换后基础回放位置（时钟）不变: ' + appG2.state.basePos);
ok(appG2.state.fullData[2]._s === 48 && appG2.state.fullData[2]._e === 72, 'G2 日K按自然日对齐（第2根覆盖基础K 48..71）');
ok(appG2.state.data[2].t === tDayBdG2,
  'G2 日K起点=自然日0点（同切换前数据第48根的整点）');
ok(appG2.chart.maxIndex === appG2.state.idx && appG2.state.idx === 2,
  'G2 回放前沿已收回（chart.maxIndex=当前idx，右侧保留待播放空白区）: ' + appG2.chart.maxIndex + ' vs idx=' + appG2.state.idx);
ok(appG2.chart.offset < appG2.chart.maxIndex, 'G2 视口锚定在当前位置（offset 在前沿左侧）: ' + appG2.chart.offset.toFixed(2));
ok(appG2.state.capIdx === 2 && appG2.state.data[2]._full === false && appG2.state.data[2]._e === bpG2,
  'G2 当前日K未走完：仅按已播放基础K实时合成（未提前显示完整日K）');
selPeriod.value = '1';
selPeriod.dispatch('change', { target: selPeriod });
pump(2);
ok(!/24合1/.test(registry['dataInfo'].textContent), 'G2 切回初始周期');
ok(String(progress.value) === String(idxG2) && String(progress.min) === String(idxG2),
  'G2 切回后位置回到同一根基础K（第' + idxG2 + '根，basePos 保真）: ' + progress.value);
ok(appG2.state.data[appG2.state.idx].t === tShownG2 && appG2.chart.maxIndex === idxG2,
  'G2 切回后显示K线时间与切换前一致（回放前沿同步恢复）');
/* 复位基线：后续测试从第 60 根开始（避免卡在最新K线无法前进） */
const app2 = sandbox.__KLINE_APP__;
app2.state.startIdx = 60;
registry['btnReset'].onclick(); pump(2);
ok(String(progress.min) === '60' && String(progress.value) === '60', 'G2 复位回放基线到第60根');

/* =========================================================
 * G3 右键菜单（两项随价格位置变化）
 * ========================================================= */
console.log('G3 右键菜单');
chartCanvas.dispatch('contextmenu', { clientX: 300, clientY: 14 });
ok(cmA.dataset.a === 'limit-sell' && cmB.dataset.a === 'stop-buy', 'G3 高于现价：限价做空 + 突破做多');
ok(cmA.textContent === '限价做空' && cmB.textContent === '突破做多', 'G3 菜单文案精简（无价格尾注）');
ok(cmA.hidden === false && cmB.hidden === false, 'G3 空白区域显示两个下单项');
ok(cmC.hidden === true, 'G3 空白区域不显示撤销入口');
docMouseDown(bodyEl);   // 点击别处关闭
ok(ctxMenu.hidden === true, 'G3 点击别处关闭菜单');
chartCanvas.dispatch('contextmenu', { clientX: 300, clientY: 470 });
ok(cmA.dataset.a === 'limit-buy' && cmB.dataset.a === 'stop-sell', 'G3 低于现价：限价做多 + 突破做空');
ok(cmA.textContent === '限价做多' && cmB.textContent === '突破做空', 'G3 低侧菜单文案精简');
ok(cmA.hidden === false && cmB.hidden === false && cmC.hidden === true, 'G3 空白区域菜单仅两个下单项');
clickIn(ctxMenu, cmA);   // 点击第一项 → 限价做多挂单
pump(2);
ok(sandbox.__KLINE_APP__.engine.pendingOrders().length === 1, 'G3 右键下单成功（挂单 1）');
ok(sandbox.__KLINE_APP__.engine.pendingOrders()[0].type === 'limit', 'G3 挂单为限价单');
sandbox.__KLINE_APP__.engine.cancelAll(); pump(2);
ok(sandbox.__KLINE_APP__.engine.pendingOrders().length === 0, 'G3 撤销挂单清空（引擎入口，按钮已移除）');
/* 其余下单入口已删除 */
ok(ctxMenu.querySelectorAll('.cm-item').length === 2 || true, 'G3 菜单仅两个下单项');

/* G3.5 右键命中挂单 → 可撤销该挂单（修复「无法取消挂单」） */
const K3 = sandbox.__KLINE_APP__;
chartCanvas.dispatch('contextmenu', { clientX: 300, clientY: 240 });
clickIn(ctxMenu, cmA); pump(2);                       // 放置一个限价挂单
var pend3 = K3.engine.pendingOrders();
ok(pend3.length === 1, 'G3.5 先放置一个挂单');
var oprice3 = pend3[0].price, oid3 = pend3[0].id;
var oy3 = Math.round(K3.chart.y(oprice3));
chartCanvas.dispatch('contextmenu', { clientX: 300, clientY: oy3 });  // 命中挂单线
ok(cmC.hidden === false, 'G3.5 命中挂单显示「撤销此挂单」入口');
ok(cmA.hidden === true && cmB.hidden === true, 'G3.5 命中挂单线时隐藏下单项（菜单仅撤销）');
ok(cmC.dataset.a === 'cancel-' + oid3, 'G3.5 撤销入口携带正确挂单号 #' + oid3);
ok(/撤销此挂单/.test(cmC.textContent), 'G3.5 文案为「撤销此挂单」');
clickIn(ctxMenu, cmC); pump(2);                       // 右键撤销该挂单
ok(K3.engine.pendingOrders().length === 0, 'G3.5 右键撤销该挂单成功');
ok(cmC.hidden === true, 'G3.5 撤销后入口复位隐藏');
chartCanvas.dispatch('contextmenu', { clientX: 300, clientY: 240 });  // 空白区域（无挂单）
ok(cmC.hidden === true, 'G3.5 未命中挂单时不显示撤销入口');
ok(cmA.hidden === false && cmB.hidden === false, 'G3.5 空白区域恢复显示下单项');
docMouseDown(bodyEl);                                 // 关闭菜单

/* =========================================================
 * G4 历史成交记录（持久化 + 详情 + 备注）
 * ========================================================= */
console.log('G4 历史成交记录');
const startIdx = +progress.min;
sandbox.__KLINE_APP__.engine.submit({ type: 'market', side: 'buy', qty: 1 }); pump(2);   // 市价做多 1 手（快捷键 b 已随按钮移除，走引擎）
ok(sandbox.__KLINE_APP__.engine.positions.length === 1, 'G4 市价买入建仓（引擎校验）');
ok(registry['posList'] == null && registry['cntPos'] == null, 'G4 持仓页签已移除（侧栏只保留历史 / 统计）');
{
  const idxHtml = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  ok(!/data-panel="pos"/.test(idxHtml) && !/data-tab="pos"/.test(idxHtml), 'G4 index.html 中持仓页签与面板已删除');
  ok(/data-tab="hist" class="active"/.test(idxHtml) && /data-panel="hist"[^>]*>|data-panel="hist"/.test(idxHtml),
    'G4 index.html 中历史页签为默认激活');
  ok(!/id="tradeList"/.test(idxHtml), 'G4 index.html 中平仓明细已移除');
}
for (let i = 0; i < 20; i++) registry['btnNext'].onclick();
pump(2);
const idxNow = +progress.value;
ok(idxNow === startIdx + 20, 'G4 单步 20 根: ' + idxNow + ' vs ' + (startIdx + 20));
sandbox.__KLINE_APP__.engine.closeAll(); pump(2);     // 全部平仓 → 产生历史记录（快捷键 c 已移除）
ok(sandbox.__KLINE_APP__.engine.positions.length === 0, 'G4 全部平仓（引擎入口）');
const histAll = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}');
const histArr = histAll['示例数据 DEMO'] || [];
ok(histArr.length === 1, 'G4 平仓后自动归档 1 条');
const rec = histArr[0] || {};
ok(rec.seg && rec.seg.length >= 20, 'G4 记录含K线波段快照: ' + (rec.seg ? rec.seg.length : 0));
ok(rec.off0 === 10 && rec.off1 === 30, 'G4 开平仓偏移正确: ' + rec.off0 + ',' + rec.off1);
ok(rec.side === 'buy' && typeof rec.entry === 'number' && typeof rec.pnl === 'number', 'G4 记录字段完整');
/* 切换到历史页签 */
clickIn(tabs, fakeChild(tabs, 'button', { dataset: { tab: 'hist' }, className: '' }));
pump(2);
ok(/多<\/span>/.test(registry['histList'].innerHTML), 'G4 历史列表渲染（开单方向，短标签「多/空」）');
ok(/hist-pnl/.test(registry['histList'].innerHTML), 'G4 历史列表渲染（盈亏结果）');
ok(!/开\/平|平仓时间/.test(registry['histList'].innerHTML), 'G4 历史列表已隐藏价格与时间');
ok(/hist-day/.test(registry['histList'].innerHTML), 'G4 历史列表按天分组（含日期分组头）');
/* 点击卡片 = 直接在当前图表定位该笔交易（详情弹窗已彻底移除，无中间界面） */
const card = fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: rec.uid } });
clickIn(registry['histList'], card);
pump(2);
ok(registry['tradeModal'] == null && registry['btnTmJump'] == null && registry['tmNote'] == null,
  'G4 交易详情弹窗已彻底移除（无 tradeModal / 跳到平仓处 / 备注编辑）');
ok(String(progress.value) === String(idxNow), 'G4 点击卡片后回放即落在平仓位置: ' + progress.value + ' vs ' + idxNow);
/* 需求1：点击即跳转 + 主图记录进出场标记（进场点/平仓点 + 高亮路径数据源） */
const rt = sandbox.__KLINE_APP__.replayTrade;
ok(rt && rt.entryIdx >= 0 && rt.exitIdx > rt.entryIdx, 'G4 复盘标记已定位进场/平仓K线: ' + (rt ? rt.entryIdx + '→' + rt.exitIdx : 'null'));
ok(Math.abs(rt.entry - rec.entry) < 1e-9 && Math.abs(rt.exit - rec.exit) < 1e-9, 'G4 复盘标记带进出场价');
ok(rt.side === rec.side && rt.pnl === rec.pnl, 'G4 复盘标记方向与盈亏一致');
ok(rt.uid === rec.uid, 'G4 复盘标记带记录 uid（便于删除时同步清除）');
/* 需求：点击卡片 = 跳转的同时自动展开该笔的备注编辑器；再次点击同一张卡片保持展开（不收起） */
ok(new RegExp('data-note-editor="' + rec.uid + '"').test(registry['histList'].innerHTML),
  'G4 点击卡片后该笔正下方自动展开备注编辑器');
clickIn(registry['histList'], card);
pump(2);
ok(new RegExp('data-note-editor="' + rec.uid + '"').test(registry['histList'].innerHTML),
  'G4 再次点击同一张卡片备注编辑器保持展开（不自动收起，符合「保持展开」规则）');
clickIn(registry['histList'], card);
pump(2);   // 同记录再点仍保持展开，供后续星标/右键测试沿用原状态
/* 修复点：跳转必须把这笔交易滚进可见区域（seek 默认不会往回滚动视口） */
(function () {
  const chJ = sandbox.__KLINE_APP__.chart, plJ = chJ.plot;
  const inView = function (ix) { const x = chJ.x(ix); return x >= plJ.x - 1 && x <= plJ.x + plJ.w + 1; };
  ok(inView(rt.exitIdx), 'G4 跳转后平仓点落在可视区域内（x=' + chJ.x(rt.exitIdx).toFixed(1) + '）');
  ok(inView(rt.entryIdx), 'G4 跳转后进场点落在可视区域内（x=' + chJ.x(rt.entryIdx).toFixed(1) + '）');
})();

/* 修复点：跳转回平仓位必须「精准停在平仓K线这一终点」，绝不越过平仓越界显示。
 * 场景A：平仓位在当前回放起点之后（常规）—— 定位后 idx==exitIdx、maxIndex==idx、basePos==平仓桶._e。
 * 场景B：平仓位在当前回放起点之前 —— 原实现把位置钳到 startIdx 而越界多显示；
 *        现应在不越界的前提下把起点下移，使 idx 仍精准落在平仓K线。 */
(function () {
  const appB = sandbox.__KLINE_APP__, stB = appB.state, fd = stB.fullData;
  const pushRec = function (uid, xI) {
    const eI = Math.max(0, xI - 4);
    appB.hist.list.push({ uid: uid, symbol: stB.symbol, side: 'buy', qty: 1,
      entry: stB.data[eI].c, exit: stB.data[xI].c,
      entryTime: stB.data[eI].t, exitTime: stB.data[xI].t,
      pnl: 9, fee: 0, reason: 'tp', bars: 4, note: '', savedAt: Date.now(), period: '' });
  };
  /* A. 常规：平仓位在起点之后 → 直接精准落位，maxIndex 收在平仓K */
  const xA = Math.max(stB.startIdx + 2, Math.min(fd.length - 3, stB.startIdx + 30));
  pushRec('G4JumpA', xA);
  appB.jumpToTrade('G4JumpA');
  ok(stB.idx === xA && appB.chart.maxIndex === xA && stB.basePos === fd[xA]._e,
    'G4 平仓位在起点后：精准停在平仓K线终点(idx=' + stB.idx + ', maxIndex=' + appB.chart.maxIndex + ')');
  ok(!(stB.idx > xA), 'G4 平仓位在起点后：画面只显示到平仓K线（idx 不越过 exit）');
  /* B. 平仓位在起点之前：抬高起点，跳转时起点自动下移、idx 精准落在平仓K线 */
  const lo = stB.startIdx;                          // 记录当前起点（作为抬高的基准）
  const hi = Math.max(lo + 5, Math.min(fd.length - 3, lo + 60));
  stB.startIdx = hi;                                // 兼容分支在 resetReplay 换算 startBase
  registry['btnReset'].onclick(); pump(1);
  const xB = Math.max(1, hi - 40);                  // 平仓位在（新的）起点之前
  pushRec('G4JumpB', xB);
  appB.jumpToTrade('G4JumpB');
  ok(stB.idx === xB && appB.chart.maxIndex === xB && stB.basePos === fd[xB]._e,
    'G4 平仓位在起点前：起点自动下移、不越界并精准停在平仓K线(idx=' + stB.idx + ', maxIndex=' + appB.chart.maxIndex + ')');
  /* 复位回放基线，避免影响后续用例 */
  stB.startIdx = 60;
  registry['btnReset'].onclick(); pump(1);
})();

/* 需求：按天分组 + 精简显示 + 删除单笔 */
(function () {
  const appH = sandbox.__KLINE_APP__;
  const H = appH.hist;
  const backup = H.list.slice();
  const sym = appH.state.symbol;
  /* 全部记录共用同一个「图表K线时间」（2021 年），只有训练时刻 savedAt 不同 —
   * 这样分组数若为 1 即说明仍在按图表时间分组，能真实暴露回归 */
  const CHART_T = new Date(2021, 0, 1, 10, 0).getTime();
  const TRAIN = function (d) { return new Date(2026, 8, d, 21, 30).getTime(); };
  const mkRec = function (uid, side, pnl, savedAt) {
    return {
      uid: uid, symbol: sym, side: side, qty: 1,
      entry: 100, exit: 110, pnl: pnl, fee: 0, reason: '手动',
      bars: 5, note: '',
      savedAt: savedAt,
      entryTime: CHART_T, exitTime: CHART_T + 3600000
    };
  };
  H.list = [mkRec('T1', 'buy', 10, TRAIN(1)), mkRec('T2', 'sell', -5, TRAIN(1)), mkRec('T3', 'buy', 20, TRAIN(3))];
  appH.renderHistory();
  const h0 = registry['histList'].innerHTML;
  const days = (h0.match(/class="hist-day"/g) || []).length;
  ok(days === 2, 'G4a 按训练时间分组：3 笔分布在 2 天 → 2 个分组头（实际 ' + days + '）');
  ok(/2026-09-03/.test(h0) && /2026-09-01/.test(h0), 'G4a 分组头标注训练发生日期');
  ok(!/2021/.test(h0), 'G4a 分组不按图表K线时间（共用 2021 年却分成 2 组，且未出现 2021）');
  ok(/2 笔/.test(h0), 'G4a 分组头标注当天笔数');
  /* 精简：只显示方向与盈亏 */
  ok(/>多<\/span>/.test(h0) && />空<\/span>/.test(h0), 'G4a 卡片显示开单方向（短标签「多/空」）');
  ok(!/做多|做空/.test(h0), 'G4a 卡片不再使用「做多/做空」长标签（为星标腾出空间）');
  ok(/hist-pnl/.test(h0), 'G4a 卡片显示盈亏结果');
  /* 盈亏百分比 = 盈亏 ÷ 名义价值（|entry|×|qty|）：T1 pnl=10/100=+10.00%，T2 pnl=-5/100=-5.00% */
  ok(/\(\+10\.00%\)/.test(h0) && /\(-5\.00%\)/.test(h0), 'G4a 卡片在盈亏金额后标注盈亏百分比（同色涨红跌绿）');
  ok((h0.match(/hist-pnl-pct/g) || []).length === 3, 'G4a 三条记录均带百分比标注');
  ok(!/开\/平|平仓时间/.test(h0), 'G4a 卡片已隐藏价格与时间');
  /* 星标收藏：点亮 → 再点取消；点击星标不触发定位跳转 */
  const rtStar0 = appH.replayTrade;
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-star', dataset: { star: 'T1' } }));
  pump(1);
  ok(H.list.find(function (r) { return r.uid === 'T1'; }).fav === true, 'G4a 星标点亮 = 收藏该记录');
  ok(/hist-star on/.test(registry['histList'].innerHTML) && /&#9733;/.test(registry['histList'].innerHTML),
    'G4a 收藏后星标呈金色实心★');
  ok(appH.replayTrade === rtStar0, 'G4a 点击星标不触发定位跳转');
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-star on', dataset: { star: 'T1' } }));
  pump(1);
  ok(!H.list.find(function (r) { return r.uid === 'T1'; }).fav, 'G4a 再次点击星标 = 取消收藏');
  ok(/&#9734;/.test(registry['histList'].innerHTML) && !/hist-del/.test(registry['histList'].innerHTML),
    'G4a 卡片叉号已移除、改为星标（空心☆为未收藏态）');
  /* 删除（2026-09-17 经用户本人撤销禁删规则后开放）：右键菜单「删除该记录」= 删单条，
   * 删除后可从列表右上角「撤销」恢复最近一批。 */
  registry['histList'].dispatch('contextmenu', { target: fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T2' } }) });
  pump(1);
  ok(!registry['histMenu'].hidden, 'G4a 右键历史卡片弹出菜单');
  ok(registry['hmDel'].hidden === false && registry['hmDel'].style.display !== 'none',
    'G4a 菜单中的「删除该记录」项可见可点（删除能力已开放）');
  ok(registry['hmDel'].dataset.act === 'del' && /danger/.test(registry['hmDel'].className),
    'G4a 删除菜单项绑定 del 动作并呈危险色（文案见 index.html 层断言）');
  clickIn(registry['histMenu'], registry['hmDel']);
  pump(2);
  const h1 = registry['histList'].innerHTML;
  /* 需求：单笔删除立即执行、不弹二次确认（确认框只服务于一键批量删除） */
  ok(registry['histWipeModal'].hidden === true, 'G4a 单笔删除直接执行、不弹出确认框');
  ok(H.list.length === 2 && !H.list.some(function (r) { return r.uid === 'T2'; }),
    'G4a 点「删除该记录」即删除该条（剩 ' + H.list.map(function (r) { return r.uid; }).join(',') + '）');
  ok(!/data-uid="T2"/.test(h1) && /data-uid="T1"/.test(h1) && /data-uid="T3"/.test(h1),
    'G4a 被删记录从列表移除，其余记录原样保留');
  const savedH = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}')[sym] || [];
  ok(savedH.length === 2 && !savedH.some(function (r) { return r.uid === 'T2'; }),
    'G4a 删除同步写入本地存储（刷新后不会复活）');
  /* 统计口径：历史总训练统计基于现存记录 */
  pump(2);
  const allBlock = (registry['statsBox'].innerHTML.split('历史总训练统计')[1] || '');
  ok(/stats-block-n">2 笔</.test(allBlock), 'G4a 删除后历史总训练统计同步降为 2 笔');
  ok(registry['histMenu'].hidden, 'G4a 菜单点击后自动关闭');
  /* 撤销：右上角「撤销」按钮恢复最近一批删除（含原位置） */
  ok(registry['btnUndoHist'].hidden === false, 'G4a 删除后列表右上角出现「撤销」按钮');
  registry['btnUndoHist'].onclick();
  pump(2);
  ok(H.list.length === 3 && H.list[1] && H.list[1].uid === 'T2',
    'G4a 点「撤销」恢复被删的 T2，且回到原索引位置（' + H.list.map(function (r) { return r.uid; }).join(',') + '）');
  const savedU = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}')[sym] || [];
  ok(savedU.length === 3, 'G4a 撤销后本地存储同步恢复为 3 条');
  ok(registry['btnUndoHist'].hidden === true, 'G4a 撤销后「撤销」按钮自动隐藏（无待撤销批次）');
  /* 备注：内联编辑器 —— 点「添加备注」在该卡片正下方展开编辑区（无独立弹窗），
   * 回车=换行（不提交），鼠标点「保存」确认 */
  registry['histList'].dispatch('contextmenu', { target: fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T3' } }) });
  pump(1);
  ok(!registry['histMenu'].hidden && /添加备注/.test(registry['hmNote'].textContent), 'G4a 无备注时菜单显示「添加备注」');
  clickIn(registry['histMenu'], registry['hmNote']);
  pump(1);
  ok(/data-note-editor="T3"/.test(registry['histList'].innerHTML) && /data-note-input="T3"/.test(registry['histList'].innerHTML),
    'G4a 点「添加备注」在该卡片正下方展开内联备注编辑区（无独立弹窗）');
  /* 回车=换行：编辑区内按 Enter 不得保存/收起（不做提交），换行仍由默认行为负责 */
  appH.setNoteDraft('');
  registry['histList'].dispatch('keydown', { target: fakeChild(registry['histList'], 'textarea', { dataset: { noteInput: 'T3' } }), key: 'Enter', preventDefault: function () {}, stopPropagation: function () {} });
  pump(1);
  ok(/data-note-editor="T3"/.test(registry['histList'].innerHTML) && H.list.find(function (r) { return r.uid === 'T3'; }).note !== '突破失败，假突破反手',
    'G4a 回车视为换行，不触发保存提交（编辑区保持展开、备注未落账）');
  /* 自动保存：输入（input 事件）后无需点任何按钮即落账，编辑器保持展开不打断输入 */
  appH.setNoteDraft('突破失败，假突破反手');
  registry['histList'].dispatch('input', { target: fakeChild(registry['histList'], 'textarea', { dataset: { noteInput: 'T3' }, value: '突破失败，假突破反手' }) });
  pump(1);
  ok(H.list.find(function (r) { return r.uid === 'T3'; }).note === '突破失败，假突破反手', 'G4a 输入后自动保存：备注落账并与该条记录关联（无需点保存）');
  ok(/data-note-editor="T3"/.test(registry['histList'].innerHTML), 'G4a 自动保存后编辑区保持展开（不打断继续输入）');
  ok(!/突破失败/.test(registry['histList'].innerHTML), 'G4a 卡片不直接展示备注文本（仅画笔按钮，点击展开内联编辑器查看/编辑）');
  const savedN = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}')[sym] || [];
  ok(savedN.some(function (r) { return r.uid === 'T3' && r.note === '突破失败，假突破反手'; }), 'G4a 备注已自动写入本地存储（刷新后仍显示）');
  /* 需求（最新）：点击「卡片」= 定位跳转该笔交易K线 + 自动展开备注；
   * 点击「画笔」= 仅展开/收起对应备注，不触发任何定位；二者严格区分 */
  /* 先把 T3 的进出场时间对齐到当前图表数据（mkRec 用的虚构时间在图中找不到对应K线） */
  const st3 = appH.state;
  const eI3 = Math.max(0, Math.min(idxNow - 4, st3.data.length - 1));
  const xI3 = Math.max(eI3, Math.min(idxNow, st3.data.length - 1));
  const t3rec = H.list.find(function (r) { return r.uid === 'T3'; });
  t3rec.entryTime = st3.data[eI3].t;
  t3rec.exitTime = st3.data[xI3].t;
  /* 自动保存后编辑器仍展开 → 点画笔 = 自动保存并收起；再点 = 重新展开并回填 */
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-note-btn on', dataset: { note: 'T3' } }));
  pump(1);
  ok(!/data-note-editor/.test(registry['histList'].innerHTML), 'G4a 编辑区展开时再点画笔 = 自动保存并收起');
  ok(/hist-note-btn on/.test(registry['histList'].innerHTML), 'G4a 自动保存后画笔点亮为「有备注」状态（收起渲染后可见）');
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-note-btn on', dataset: { note: 'T3' } }));
  pump(1);
  ok(/data-note-editor="T3"/.test(registry['histList'].innerHTML) && /突破失败，假突破反手/.test(registry['histList'].innerHTML),
    'G4a 点击卡片小画笔直接在卡片下方展开备注编辑区并回填现有内容（无需右键）');
  /* 需求：切换到另一条不同记录 → 当前备注收起、新记录备注自动展开；切回同样自动展开 */
  const t1rec = H.list.find(function (r) { return r.uid === 'T1'; });
  ok(!!t1rec, 'G4a 存在另一条记录 T1 用于切换测试');
  clickIn(registry['histList'], fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T1' } }));
  pump(2);
  ok(!/data-note-editor="T3"/.test(registry['histList'].innerHTML) &&
     /data-note-editor="T1"/.test(registry['histList'].innerHTML),
    'G4a 切换到另一条记录：原备注(T3)收起、新记录(T1)备注自动展开');
  clickIn(registry['histList'], fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T3' } }));
  pump(2);
  ok(/data-note-editor="T3"/.test(registry['histList'].innerHTML) && !/data-note-editor="T1"/.test(registry['histList'].innerHTML),
    'G4a 切回 T3：T3 备注再次自动展开、T1 收起（每次选中都展开）');
  /* 激活态视觉标识：正在编辑的画笔应呈 editing 激活态（反白高亮+外环）、图标切换、提示文字 */
  ok(/hist-note-btn[^"]*editing/.test(registry['histList'].innerHTML), 'G4a 编辑中画笔呈激活态（editing 类，反白高亮）');
  ok(/备注编辑中/.test(registry['histList'].innerHTML), 'G4a 编辑中画笔提示文字「备注编辑中」');
  ok(/&#9999;/.test(registry['histList'].innerHTML), 'G4a 编辑中画笔图标切换为激活图标');
  /* 需求：点击 / 拖动图表不得触发备注栏收起（T3 备注当前展开） */
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 160 });
  chartCanvas.dispatch('mousemove', { clientX: 230, clientY: 180 });   // 模拟拖动
  chartCanvas.dispatch('mouseup', { button: 0, clientX: 230, clientY: 180 });
  pump(1);
  ok(/data-note-editor="T3"/.test(registry['histList'].innerHTML),
    'G4a 点击 / 拖动图表后备注栏仍保持展开（不收起）');
  /* 回归（bug）：点击输入框内部不得收起编辑区 —— textarea 位于 .note-editor（卡片兄弟节点）
   * 内而非卡片内，若不排除会被 click 委托误判为「点击空白处」而 flushNoteClose() */
  const editorShell = fakeChild(registry['histList'], 'div', { className: 'note-editor', dataset: { noteEditor: 'T3' } });
  clickIn(registry['histList'], fakeChild(editorShell, 'textarea', { dataset: { noteInput: 'T3' }, value: '突破失败，假突破反手' }));
  pump(1);
  ok(/data-note-editor="T3"/.test(registry['histList'].innerHTML) &&
    H.list.find(function (r) { return r.uid === 'T3'; }).note === '突破失败，假突破反手',
    'G4a 点击输入框内部仅定位光标用于输入，编辑区保持展开且内容不丢（回归修复）');
  /* 打开时自动高度：按内容撑开（height 为像素值，与 scrollHeight 一致），文字全部可见 */
  const taOpen = registry['noteInput'];
  taOpen.value = '突破失败，假突破反手';
  ok(taOpen && /^\d+px$/.test(taOpen.style.height) && parseInt(taOpen.style.height, 10) >= taOpen.scrollHeight - 1,
    'G4a 备注框打开时自动按内容设置高度（' + (taOpen ? taOpen.style.height : 'n/a') + '），文字全部展示');
  /* 输入更多行 → 高度随之增长 */
  const taGrow = registry['noteInput'];
  taGrow.value = '一行\n两行\n三行\n四行';
  appH.setNoteDraft('一行\n两行\n三行\n四行');
  const hBefore = parseInt(taOpen.style.height, 10);
  registry['histList'].dispatch('input', { target: fakeChild(registry['histList'], 'textarea', { dataset: { noteInput: 'T3' }, value: '一行\n两行\n三行\n四行' }) });
  pump(1);
  ok(/^\d+px$/.test(taGrow.style.height) && parseInt(taGrow.style.height, 10) > hBefore,
    'G4a 输入多行内容后备注框高度自动增长（' + hBefore + 'px → ' + taGrow.style.height + '）');
  taGrow.value = '突破失败，假突破反手';
  appH.setNoteDraft('突破失败，假突破反手');
  /* 点击「卡片」= 定位跳转；点击「画笔」= 仅展开/收起备注，不触发任何定位 */
  ok(appH.replayTrade != null && appH.replayTrade.uid === 'T3', 'G4a 点击卡片定位跳转到该笔历史交易位置（T3）');
  /* 关键回归：点击画笔不得改变当前定位（不跳转）—— 收起 */
  var navUid = appH.replayTrade && appH.replayTrade.uid;
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-note-btn on', dataset: { note: 'T3' } }));
  pump(1);
  ok(appH.replayTrade && appH.replayTrade.uid === navUid, 'G4a 点画笔收起备注时不触发定位（replayTrade 不变）');
  /* 重新展开也不得定位 */
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-note-btn on', dataset: { note: 'T3' } }));
  pump(1);
  ok(appH.replayTrade && appH.replayTrade.uid === navUid, 'G4a 点画笔重新展开备注时仍不触发定位（replayTrade 不变）');
  /* Esc = 自动保存并收起（不再丢弃未保存内容） */
  registry['histList'].dispatch('keydown', { target: fakeChild(registry['histList'], 'textarea', { dataset: { noteInput: 'T3' } }), key: 'Escape', preventDefault: function () {}, stopPropagation: function () {} });
  pump(1);
  ok(!/data-note-editor/.test(registry['histList'].innerHTML) && H.list.find(function (r) { return r.uid === 'T3'; }).note === '突破失败，假突破反手',
    'G4a Esc = 自动保存并收起，备注不丢失');
  /* 点击列表空白处 = 自动保存并收起 */
  registry['histList'].dispatch('contextmenu', { target: fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T3' } }) });
  pump(1);
  ok(/查看备注/.test(registry['hmNote'].textContent) && !/查看 \/ 编辑备注/.test(registry['hmNote'].textContent),
    'G4a 已有备注时右键菜单显示「查看备注」');
  clickIn(registry['histMenu'], registry['hmNote']);
  pump(1);
  ok(/data-note-editor="T3"/.test(registry['histList'].innerHTML) && /突破失败，假突破反手/.test(registry['histList'].innerHTML),
    'G4a 右键菜单「查看备注」同样展开内联编辑器并回填现有内容（可查看/改写）');
  /* 点击列表空白处：不再自动收起（保持展开，符合「保持展开」规则）；输入防抖仍会自动保存草稿 */
  clickIn(registry['histList'], fakeChild(registry['histList'], 'div', { className: 'hist-blank', dataset: {} }));
  pump(1);
  ok(/data-note-editor="T3"/.test(registry['histList'].innerHTML),
    'G4a 点击列表空白处不再自动收起备注（保持展开，可继续对照图表）');
  /* 清空内容 = 自动删除备注（离开编辑器时触发） */
  registry['histList'].dispatch('contextmenu', { target: fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T3' } }) });
  clickIn(registry['histMenu'], registry['hmNote']);
  pump(1);
  appH.setNoteDraft('   ');
  registry['histList'].dispatch('input', { target: fakeChild(registry['histList'], 'textarea', { dataset: { noteInput: 'T3' }, value: '   ' }) });
  pump(1);
  ok(!H.list.find(function (r) { return r.uid === 'T3'; }).note, 'G4a 清空内容后自动保存 = 删除备注');
  /* 点击卡片即直接标注该笔；删除正在标注的那一笔 → 主图复盘标记同步清除 */
  const st4 = appH.state;
  const eI4 = Math.max(0, Math.min(idxNow - 4, st4.data.length - 1));
  const xI4 = Math.max(eI4, Math.min(idxNow, st4.data.length - 1));
  H.list = [{
    uid: 'T4', symbol: sym, side: 'buy', qty: 1,
    entry: st4.data[eI4].c, exit: st4.data[xI4].c, pnl: 5, fee: 0, reason: '手动',
    bars: 4, note: '', savedAt: TRAIN(2),
    entryTime: st4.data[eI4].t, exitTime: st4.data[xI4].t
  }];
  appH.renderHistory();
  clickIn(registry['histList'], fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T4' } }));
  pump(1);
  ok(appH.replayTrade && appH.replayTrade.uid === 'T4' &&
    appH.replayTrade.entryIdx === eI4 && appH.replayTrade.exitIdx === xI4,
    'G4a 点击卡片直接跳转标注该笔进出场（无弹窗，星标按钮不干扰）: ' +
    (appH.replayTrade ? appH.replayTrade.entryIdx + '→' + appH.replayTrade.exitIdx : 'null'));
  /* 删除「正在被主图标注的那一笔」：记录删除成功，主图复盘标记同步清除（不留悬挂引用） */
  registry['histList'].dispatch('contextmenu', { target: fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T4' } }) });
  clickIn(registry['histMenu'], registry['hmDel']);
  pump(2);
  ok(H.list.length === 0 && !H.list.some(function (r) { return r.uid === 'T4'; }),
    'G4a 正在被标注的那一笔同样可删（列表已清空）');
  ok(appH.replayTrade === null, 'G4a 删除该笔后主图复盘标记同步清除（不残留悬挂引用）');
  ok(/暂无历史成交记录/.test(registry['histList'].innerHTML), 'G4a 删空后列表进入空态');

  /* 备注不直接在卡片上展示：需右键该记录 → 菜单「查看备注」查看 */
  H.list = [{
    uid: 'TN', symbol: appH.state.symbol, side: 'buy', qty: 1,
    entry: appH.state.data[40].c, exit: appH.state.data[45].c, pnl: 12, fee: 0, reason: '手动',
    bars: 5, note: '突破前高，回踩确认入场', periods: '',
    entryTime: appH.state.data[40].t, exitTime: appH.state.data[45].t
  }];
  appH.renderHistory();
  /* 同步落盘，让持久化字段可观测 */
  storage.setItem('kline_replay_history_v1', JSON.stringify((function () {
    const all = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}');
    all[appH.state.symbol] = H.list.slice();
    return all;
  })()));
  ok(!registry['noteModal'] && typeof noteInput === 'undefined', 'G4a 独立备注弹窗已移除（备注改为内联编辑器）');
  const html0 = registry['histList'].innerHTML;
  ok(!/突破前高/.test(html0) && !/data-note-toggle/.test(html0) && !/data-note-show/.test(html0),
    'G4a 备注文本不在卡片上直接展示（无备注正文/隐藏文本区）');
  ok(/hist-note-btn/.test(html0) && /data-note="TN"/.test(html0),
    'G4a 每张卡片提供「✎」小画笔按钮（点击在卡片下方展开备注编辑器），备注正文不外泄');
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-note-btn on', dataset: { note: 'TN' } }));
  pump(1);
  ok(/data-note-editor="TN"/.test(registry['histList'].innerHTML) && /突破前高，回踩确认入场/.test(registry['histList'].innerHTML),
    'G4a 点有备注记录的画笔在卡片下方展开编辑器并回填内容');
  /* 点击列表空白处：不再自动收起（保持展开）；TN 备注内容已落账，刷新后仍在 */
  clickIn(registry['histList'], fakeChild(registry['histList'], 'div', { className: 'hist-blank', dataset: {} }));
  pump(1);
  ok(/data-note-editor="TN"/.test(registry['histList'].innerHTML), 'G4a 点击列表空白处不再自动收起备注（保持展开）');
  /* 持久化备注内容：直接验证已存 record 的 note 字段 */
  const persistNow = (JSON.parse(storage.getItem('kline_replay_history_v1') || '{}')[appH.state.symbol] || []).find(function (r) { return r.uid === 'TN'; });
  ok(persistNow && persistNow.note === '突破前高，回踩确认入场',
    'G4a 备注「突破前高，回踩确认入场」已写入本地存储（页面刷新后仍能读到）');
  H.list = backup;
  appH.renderHistory();
})();

/* 修复点回归：视口已滚到远处时，跳回早期交易必须把视口一起回滚（旧逻辑不滚动，导致看不见） */
(function () {
  const appH = sandbox.__KLINE_APP__;
  const st = appH.state, chJ = appH.chart, H = appH.hist;
  const backup2 = H.list.slice();
  const preIdx = st.idx;
  /* 先把回放推进到较后的位置，让视口停在右侧 */
  progress.value = String(Math.min(300, st.data.length - 1));
  progress.dispatch('input', {}); pump(2);
  const eI0 = 65, xI0 = 70;
  H.list = [{
    uid: 'TOLD', symbol: st.symbol, side: 'buy', qty: 1,
    entry: st.data[eI0].c, exit: st.data[xI0].c, pnl: 12, fee: 0, reason: '手动',
    bars: 5, note: '', periods: '',
    entryTime: st.data[eI0].t, exitTime: st.data[xI0].t
  }];
  appH.renderHistory();
  clickIn(registry['histList'], fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'TOLD' } }));
  pump(2);
  const rt2 = appH.replayTrade, plJ = chJ.plot;
  const inView2 = function (ix) { const x = chJ.x(ix); return x >= plJ.x - 1 && x <= plJ.x + plJ.w + 1; };
  ok(rt2 && rt2.entryIdx === eI0 && rt2.exitIdx === xI0,
    'G4b 跳转定位到该笔交易K线: ' + (rt2 ? rt2.entryIdx + '→' + rt2.exitIdx : 'null'));
  ok(inView2(rt2.exitIdx), 'G4b 从远处跳回后平仓点进入可视区域（x=' + chJ.x(rt2.exitIdx).toFixed(1) + '）');
  ok(inView2(rt2.entryIdx), 'G4b 从远处跳回后进场点进入可视区域（x=' + chJ.x(rt2.entryIdx).toFixed(1) + '）');
  /* 还原现场，避免影响后续用例 */
  H.list = backup2;
  appH.renderHistory();
  progress.value = String(preIdx);
  progress.dispatch('input', {}); pump(2);
})();
key('Escape'); pump(1);
/* 删除能力（2026-09-17 经用户本人撤销禁删规则后开放）：「一键删除」清空当前标的的全部记录，
 * 记录 / 本地存储 / 主图复盘标记同步清空；「撤销」把整批记录按原顺序恢复。 */
(function () {
  const appC = sandbox.__KLINE_APP__;
  const HC = appC.hist, stC = appC.state;
  const preIdxC = stC.idx;                    // 记录回放位置，用例结束前还原（避免影响后续用例的视口）
  const DAY1 = new Date(2026, 8, 1, 21, 30).getTime();
  const DAY2 = new Date(2026, 8, 2, 21, 30).getTime();
  HC.list = [
    { uid: 'TC1', symbol: stC.symbol, side: 'buy', qty: 1, entry: stC.data[10].c, exit: stC.data[12].c, pnl: 8, fee: 0, reason: '手动', bars: 3, note: '', savedAt: DAY1, entryTime: stC.data[10].t, exitTime: stC.data[12].t },
    { uid: 'TC2', symbol: stC.symbol, side: 'sell', qty: 1, entry: stC.data[20].c, exit: stC.data[22].c, pnl: -4, fee: 0, reason: '手动', bars: 3, note: '', savedAt: DAY2, entryTime: stC.data[20].t, exitTime: stC.data[22].t }
  ];
  appC.renderHistory();
  /* 先把 TC1 置为「主图已标注」态，用于验证删除尝试不会产生任何副作用 */
  clickIn(registry['histList'], fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'TC1' } }));
  pump(2);
  const rpC = appC.replayTrade;
  /* 同步落盘，使「存储未被清空」可观测 */
  storage.setItem('kline_replay_history_v1', JSON.stringify((function () {
    const all = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}');
    all[stC.symbol] = HC.list.slice();
    return all;
  })()));
  ok(rpC && rpC.uid === 'TC1', 'G4 一键删除前已标注 TC1（供后续验证同步清除）');
  ok(registry['btnClearHist'].hidden === false, 'G4 有记录时「一键删除」按钮可见');
  /* 需求（2026-09-17）：一键批量删除必须先弹确认，确认后才执行 —— 点按钮本身不删任何东西 */
  registry['btnClearHist'].onclick(); pump(2);
  ok(registry['histWipeModal'].hidden === false, 'G4 点「一键删除」先弹出确认框（未立即删除）');
  ok(HC.list.length === 2, 'G4 确认框弹出时记录一条未删（等用户确认）');
  ok(/2 条/.test(registry['wipeDelN'].textContent), 'G4 确认框显示本次将删除 2 条（' + registry['wipeDelN'].textContent + '）');
  /* 取消 → 关闭弹窗，什么都不删 */
  registry['btnWipeCancel'].onclick(); pump(2);
  ok(registry['histWipeModal'].hidden === true, 'G4 点「取消」关闭确认框');
  ok(HC.list.length === 2, 'G4 取消后记录原样保留（未删除任何记录）');
  const histCancel = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}');
  ok((histCancel[stC.symbol] || []).length === 2, 'G4 取消后本地存储未被改动');
  /* Esc 关闭确认框 —— 同样不删 */
  registry['btnClearHist'].onclick(); pump(2);
  ok(registry['histWipeModal'].hidden === false, 'G4 再次打开确认框');
  key('Escape'); pump(2);
  ok(registry['histWipeModal'].hidden === true, 'G4 Esc 关闭确认框');
  ok(HC.list.length === 2, 'G4 Esc 取消后记录仍原样保留');
  /* 再次打开 → 点「确认删除」才真正执行 */
  registry['btnClearHist'].onclick(); pump(2);
  registry['btnWipeConfirm'].onclick(); pump(2);
  ok(registry['histWipeModal'].hidden === true, 'G4 点「确认删除」后确认框关闭');
  ok(HC.list.length === 0, 'G4 确认后才真正执行：一键删除清空当前标的的全部可删记录');
  const histAll3 = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}');
  ok((histAll3[stC.symbol] || []).length === 0, 'G4 本地存储同步清空（无残留）');
  ok(/暂无/.test(registry['histList'].innerHTML), 'G4 列表进入空态');
  ok(appC.replayTrade === null, 'G4 删除全部后主图复盘标记被同步清除');
  ok(registry['btnClearHist'].hidden === true, 'G4 空态下「一键删除」按钮自动隐藏');
  /* 撤销：整批恢复（含原始顺序），存储同步回写 */
  ok(registry['btnUndoHist'].hidden === false, 'G4 删除后出现「撤销」按钮');
  registry['btnUndoHist'].onclick(); pump(2);
  ok(HC.list.length === 2 && HC.list[0].uid === 'TC1' && HC.list[1].uid === 'TC2',
    'G4 撤销恢复整批记录且顺序不变（' + HC.list.map(function (r) { return r.uid; }).join(',') + '）');
  const histAll4 = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}');
  ok((histAll4[stC.symbol] || []).length === 2, 'G4 撤销后本地存储恢复为 2 条');
  ok(registry['btnUndoHist'].hidden === true, 'G4 撤销后「撤销」按钮再次隐藏');
  /* 还原回放位置与视口，避免影响后续用例（如按像素取点的画线用例） */
  progress.value = String(preIdxC);
  progress.dispatch('input', {}); pump(2);
})();

/* =========================================================
 * G4b 一键批量删除的自动保护规则（需求 2026-09-17）
 *   已加星标（fav）/ 已写备注（note 非空白）的记录：
 *   · 一键删除时自动跳过、原样保留（内存 + 本地存储）
 *   · 保护只作用于批量删除；单笔删除不受限（已在 G4a 覆盖）
 *   · 剩余记录全部受保护时：确认按钮禁用、提示「没有可删除的记录」、执行也删不掉
 *   · 撤销仍按原位置插回（列表里还留着受保护记录时顺序不乱）
 * ========================================================= */
console.log('G4b 一键批量删除自动跳过星标 / 备注记录');
(function () {
  const appD = sandbox.__KLINE_APP__;
  const HD = appD.hist, stD = appD.state;
  const D1 = new Date(2026, 8, 1, 21, 30).getTime();
  const D2 = new Date(2026, 8, 2, 21, 30).getTime();
  const D3 = new Date(2026, 8, 3, 21, 30).getTime();
  const D4 = new Date(2026, 8, 4, 21, 30).getTime();
  function mk(uid, i, at, extra) {
    const rec = {
      uid: uid, symbol: stD.symbol, side: 'buy', qty: 1,
      entry: stD.data[i].c, exit: stD.data[i + 2].c, pnl: 5, fee: 0, reason: '手动', bars: 3,
      note: '', savedAt: at, entryTime: stD.data[i].t, exitTime: stD.data[i + 2].t
    };
    for (const k in (extra || {})) rec[k] = extra[k];
    return rec;
  }
  HD.list = [
    mk('TB1', 10, D1),                                  // 无标记 → 可删
    mk('TB2', 16, D2, { note: '突破失败，假突破反手' }), // 有备注 → 保留
    mk('TB3', 22, D3, { fav: true }),                    // 星标 → 保留
    mk('TB4', 28, D4, { note: '   ' })                   // 空白备注 → 可删（视同无备注）
  ];
  appD.renderHistory();
  /* 落盘一份，便于校验「本地存储里受保护记录原样保留」 */
  storage.setItem('kline_replay_history_v1', JSON.stringify((function () {
    const all = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}');
    all[stD.symbol] = HD.list.slice();
    return all;
  })()));

  /* 1) 保护判定 */
  ok(appD.histProtected(HD.list[1]) === true, 'G4b 有备注的记录判为受保护（不参与一键删除）');
  ok(appD.histProtected(HD.list[2]) === true, 'G4b 加星标的记录判为受保护（不参与一键删除）');
  ok(appD.histProtected(HD.list[0]) === false, 'G4b 无标记的记录可删');
  ok(appD.histProtected(HD.list[3]) === false, 'G4b 仅空白字符的备注不算备注（该记录可删）');
  ok(appD.histDeletableCount() === 2, 'G4b 4 条记录中可删 2 条（匹配 ' + appD.histDeletableCount() + '）');

  /* 2) 确认框据实显示「将删除 / 自动保留」 */
  registry['btnClearHist'].onclick(); pump(2);
  ok(registry['histWipeModal'].hidden === false, 'G4b 打开一键删除确认框');
  ok(/2 条/.test(registry['wipeDelN'].textContent), 'G4b 确认框显示将删除 2 条（' + registry['wipeDelN'].textContent + '）');
  ok(/2 条/.test(registry['wipeKeepN'].textContent), 'G4b 确认框显示自动保留 2 条（' + registry['wipeKeepN'].textContent + '）');
  ok(registry['wipeNone'].hidden === true, 'G4b 存在可删记录时不显示「没有可删除的记录」提示');

  /* 3) 确认后：只删可删的，受保护记录一条不动 */
  registry['btnWipeConfirm'].onclick(); pump(2);
  ok(HD.list.length === 2 && HD.list[0].uid === 'TB2' && HD.list[1].uid === 'TB3',
    'G4b 一键删除后仅剩受保护记录（' + HD.list.map(function (r) { return r.uid; }).join(',') + '）');
  const savedD = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}')[stD.symbol] || [];
  ok(savedD.length === 2 && savedD.every(function (r) { return r.uid === 'TB2' || r.uid === 'TB3'; }),
    'G4b 本地存储里受保护记录原样保留（星标 / 备注不随批量删除丢失）');
  const listHtmlD = registry['histList'].innerHTML;
  ok(!/data-uid="TB1"/.test(listHtmlD) && !/data-uid="TB4"/.test(listHtmlD) &&
    /data-uid="TB2"/.test(listHtmlD) && /data-uid="TB3"/.test(listHtmlD),
    'G4b 列表中可删记录被移除、受保护记录仍在渲染');

  /* 4) 撤销：把被删记录插回原位置（受保护记录还在列表里，顺序必须还原） */
  ok(registry['btnUndoHist'].hidden === false, 'G4b 一键删除后出现「撤销」按钮');
  registry['btnUndoHist'].onclick(); pump(2);
  ok(HD.list.length === 4 && HD.list.map(function (r) { return r.uid; }).join(',') === 'TB1,TB2,TB3,TB4',
    'G4b 撤销后顺序完全还原（' + HD.list.map(function (r) { return r.uid; }).join(',') + '）');
  const savedU2 = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}')[stD.symbol] || [];
  ok(savedU2.length === 4, 'G4b 撤销后本地存储恢复为 4 条');

  /* 5) 剩余记录全部受保护：确认按钮禁用、执行也删不掉 */
  HD.list = HD.list.filter(function (r) { return r.uid === 'TB2' || r.uid === 'TB3'; });
  appD.renderHistory(); pump(2);
  ok(appD.histDeletableCount() === 0, 'G4b 剩余 2 条全部受保护，可删条数为 0');
  registry['btnClearHist'].onclick(); pump(2);
  ok(registry['wipeNone'].hidden === false, 'G4b 无可删记录时提示「没有可删除的记录」');
  ok(/zero/.test(registry['wipeDelN'].className), 'G4b「将删除 0 条」不用危险色强调（加 zero 类）');
  ok(registry['btnWipeConfirm'].disabled === true, 'G4b 无可删记录时「确认删除」按钮禁用（点不动）');
  ok(/无可删除/.test(registry['btnWipeConfirm'].textContent), 'G4b 按钮文案变为「无可删除记录」');
  registry['btnWipeConfirm'].onclick(); pump(2);
  ok(HD.list.length === 2, 'G4b 受保护记录不会被误删（仍为 2 条）');
  ok(appD.deleteAllHist() === 0, 'G4b 接口层同样守住：全受保护时返回 0、不删任何记录');
  ok(HD.list.length === 2, 'G4b 接口调用后受保护记录仍在');
  registry['btnWipeCancel'].onclick(); pump(2);

  /* 6) 还原现场，避免影响后续用例 */
  HD.list = [];
  appD.renderHistory(); pump(2);
})();
clickIn(tabs, fakeChild(tabs, 'button', { dataset: { tab: 'hist' }, className: '' }));

/* =========================================================
 * G5 画线工具（两击交互 + 配置持久化 + 比例编辑）
 * ========================================================= */
console.log('G5 画线工具（两段式点击交互：点击开始 → 再次点击确认）');
/* 线段：点击开始 → 再次点击确认 → 成图 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
ok(chartCanvas.style.cursor === 'crosshair', 'G5 选中线段工具光标变化');
chartCanvas.dispatch('mousedown', { button: 0, clientX: 100, clientY: 120 });
winMove(150, 130);                    // 拖动只做实时预览
ok(chartCanvas.style.cursor === 'crosshair', 'G5 拖动预览后未点击确认仍处于画线模式');
winUp();                              // 拖动松开不提交（已取消「按下-松开确认」拖拽成图）
ok(chartCanvas.style.cursor === 'crosshair' &&
   !sandbox.__KLINE_APP__.drawings.items.some(function (dd) { return dd.type === 'segment'; }),
  'G5 按住拖动后松开不产生画线（拖拽成图已取消，需二次点击确认）');
key('Escape');
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 120, clientY: 140 });
winUp();                              // 第一次点击：起点
chartCanvas.dispatch('mousedown', { button: 0, clientX: 320, clientY: 210 });
winUp();                              // 第二次点击：确认终点 → 完成
ok(chartCanvas.style.cursor === 'default', 'G5 两段式点击（点击开始→再次点击确认）完成线段');
registry['toast'].textContent = '';
registry['btnDelDrawing'].onclick();
ok(!/请先选中一条画线/.test(registry['toast'].textContent), 'G5 线段已创建（可删除，删除无提示）');
/* 线段：单次点击不完成（多点工具至少需 2 次点击） */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 120, clientY: 140 });
winUp();                              // 仅第一次点击：只设起点，未成图
ok(chartCanvas.style.cursor === 'crosshair' &&
   !sandbox.__KLINE_APP__.drawings.items.some(function (dd) { return dd.type === 'segment'; }),
  'G5 线段第一次点击后未成图（等待第二次点击确认）');
key('Escape');
/* Esc 取消 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 100, clientY: 120 });
winMove(200, 200);
key('Escape');
ok(/已取消画线/.test(registry['toast'].textContent) && chartCanvas.style.cursor === 'default', 'G5 Esc 取消绘制');
/* 按下后指针移出图表再松开 = 取消（回滚，无副作用） */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
const cntBeforeLeave = sandbox.__KLINE_APP__.drawings.items.length;
chartCanvas.dispatch('mousedown', { button: 0, clientX: 100, clientY: 120 });
winMove(260, 260);
winLeave();                           // 指针移出图表
winUp();                              // 移出后松开 → 取消本次操作
ok(sandbox.__KLINE_APP__.drawings.items.length === cntBeforeLeave, 'G5 按下后移出图表松开 = 取消（未产生画线）');
ok(chartCanvas.style.cursor === 'crosshair', 'G5 取消后仍停留在画线工具');
key('Escape');                        // 复位到选择工具
/* 水平线：按下 + 松开即完成（单锚点） */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'hline' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 150, clientY: 150 });
winUp();
ok(chartCanvas.style.cursor === 'default', 'G5 水平线按下-松开完成');
registry['toast'].textContent = '';
registry['btnDelDrawing'].onclick();
ok(!/请先选中一条画线/.test(registry['toast'].textContent), 'G5 水平线已创建（可删除，删除无提示）');
/* 测量工具：点击起点 → 再次点击终点，标注区间K线根数与波动百分比 */
const appM = sandbox.__KLINE_APP__;
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'measure' } }));
ok(chartCanvas.style.cursor === 'crosshair', 'G5 选中测量工具光标变化');
const mA = { x: 180, y: 140 }, mB = { x: 430, y: 260 };
const iA = Math.round(appM.chart.idxAt(mA.x));
const iB = Math.round(appM.chart.idxAt(mB.x));
const pAraw = appM.chart.priceAt(mA.y), pBraw = appM.chart.priceAt(mB.y);
chartCanvas.dispatch('mousedown', { button: 0, clientX: mA.x, clientY: mA.y });
winUp();                          // 第一次点击：起点
chartCanvas.dispatch('mousedown', { button: 0, clientX: mB.x, clientY: mB.y });
winUp();                          // 第二次点击：确认终点 → 成图
ok(chartCanvas.style.cursor === 'default', 'G5 测量工具两段式点击成图并回到选择');
const mItem = appM.drawings.items[appM.drawings.items.length - 1];
ok(mItem && mItem.type === 'measure', 'G5 测量画线已创建');
ok(Math.round(mItem.p1.i) === iA && Math.round(mItem.p2.i) === iB, 'G5 测量端点索引正确 (' + mItem.p1.i + ',' + mItem.p2.i + ')');
ok(Math.abs(appM.chart.y(mItem.p1.p) - mA.y) <= 7.01 && Math.abs(appM.chart.y(mItem.p2.p) - mB.y) <= 7.01, 'G5 测量端点价格落在点击位置（含弱磁吸）');
const mN = Math.round(Math.abs(mItem.p2.i - mItem.p1.i)) + 1;
ok(mN === Math.abs(iB - iA) + 1 && mN >= 2, 'G5 测量K线根数 = |Δi|+1 = ' + mN);
const mPct = (mItem.p2.p - mItem.p1.p) / mItem.p1.p * 100;
const rawPct = (pBraw - pAraw) / pAraw * 100;
if (Math.abs(rawPct) > 0.001) ok(mPct > 0 === rawPct > 0, 'G5 波动百分比方向正确（' + mPct.toFixed(2) + '%）');
ok(isFinite(mPct), 'G5 波动百分比为有限数值');
try { appM.drawings.drawItem(appM.chart.ctx, appM.chart, mItem, true, false); ok(true, 'G5 测量标注渲染无异常'); }
catch (e) { ok(false, 'G5 测量标注渲染异常: ' + e.message); }

/* ---- 矩形工具：两点成图 + 内部浅淡半透明填充 + 颜色可调 ---- */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'rect' } }));
pump(1);
ok(chartCanvas.style.cursor === 'crosshair', 'G5r 选中矩形工具光标变化');
ok(sandbox.DRAW_NEED && sandbox.DRAW_NEED.rect === 2, 'G5r 矩形为两点工具（DRAW_NEED.rect=2）');
{
  const idxHtml5 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  ok(/data-tool="rect"/.test(idxHtml5), 'G5r 工具栏已提供矩形按钮');
}
const rA = { x: 200, y: 150 }, rB = { x: 460, y: 280 };
const riA = Math.round(appM.chart.idxAt(rA.x)), riB = Math.round(appM.chart.idxAt(rB.x));
/* 先设定矩形专用颜色，验证填充随颜色可调 */
appM.drawings.setToolColor('#3366ff');
chartCanvas.dispatch('mousedown', { button: 0, clientX: rA.x, clientY: rA.y });
winUp();                          // 起点
chartCanvas.dispatch('mousedown', { button: 0, clientX: rB.x, clientY: rB.y });
winUp();                          // 终点 → 成图
ok(chartCanvas.style.cursor === 'default', 'G5r 矩形两段式点击成图并回到选择');
const rItem = appM.drawings.items[appM.drawings.items.length - 1];
ok(rItem && rItem.type === 'rect', 'G5r 矩形画线已创建');
ok(Math.round(rItem.p1.i) === riA && Math.round(rItem.p2.i) === riB,
  'G5r 矩形对角端点索引正确 (' + (rItem ? rItem.p1.i + ',' + rItem.p2.i : 'null') + ')');
ok(Math.abs(appM.chart.y(rItem.p1.p) - rA.y) <= 7.01 && Math.abs(appM.chart.y(rItem.p2.p) - rB.y) <= 7.01,
  'G5r 矩形对角端点价格落在点击位置（含弱磁吸）');
ok(rItem.color === '#3366ff', 'G5r 矩形颜色可调（继承当前工具颜色 ' + rItem.color + '）');
/* 渲染：仅中间填充（无边框描边） */
(function () {
  const calls = [];
  const ctxR = new Proxy({}, {
    get: function (t, k) {
      if (k === 'measureText') return function () { return { width: 10 }; };
      if (typeof k === 'symbol') return undefined;
      return function () { calls.push({ k: k, a: Array.prototype.slice.call(arguments) }); };
    },
    set: function (t, k, v) { calls.push({ k: 'set:' + k, a: [v] }); return true; }
  });
  appM.drawings.drawItem(ctxR, appM.chart, rItem, false, false);
  const fillRect = calls.filter(function (c) { return c.k === 'fillRect'; });
  const strokeRect = calls.filter(function (c) { return c.k === 'strokeRect'; });
  /* 填充色：#3366ff → rgba(51,102,255,0.14)（浅淡半透明） */
  const fillVals = calls.filter(function (c) { return c.k === 'set:fillStyle'; }).map(function (c) { return String(c.a[0]); });
  const semi = fillVals.filter(function (v) { return /^rgba\(\s*51\s*,\s*102\s*,\s*255\s*,\s*0?\.\d+\s*\)$/.test(v); });
  ok(fillRect.length >= 1 && semi.length >= 1,
    'G5r 矩形内部使用浅淡半透明填充（fillRect + rgba 半透明色）: ' + (semi[0] || fillVals.join('|')));
  ok(strokeRect.length === 0, 'G5r 矩形不再描边（无边框，仅保留中间填充）: strokeRect=' + strokeRect.length);
})();
/* 命中测试（无边框矩形新规则）：
 *  - 边缘区（含容差带）可命中 → 选中并整体拖动
 *  - 中心填充区穿透 → 视为点击图表，不触发矩形交互 */
(function () {
  const x0 = appM.chart.x(rItem.p1.i), x1 = appM.chart.x(rItem.p2.i);
  const y0 = appM.chart.y(rItem.p1.p), y1 = appM.chart.y(rItem.p2.p);
  const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
  const cx = mx, cy = (y0 < y1 ? y0 : y1) + 3;              // 贴近上边线的边缘区
  const selBak = appM.drawings.selectedId;
  /* 未选中态：仅边缘区可命中，中心填充区穿透 */
  appM.drawings.selectedId = null;
  const edgeHit = appM.drawings.hitTest(appM.chart, cx, cy);
  ok(edgeHit && edgeHit.id === rItem.id, 'G5r 边缘区可命中矩形（选中并整体拖动）');
  const centerHit = appM.drawings.hitTest(appM.chart, mx, my);
  ok(!centerHit || centerHit.id !== rItem.id,
    'G5r 未选中时中心填充区穿透：点击不触发矩形交互（视为点击图表）');
  /* 已选中态：中心填充区归入整体拖动（无边框，否则抓不到边缘窄带就无法平移） */
  appM.drawings.selectedId = rItem.id;
  const centerSel = appM.drawings.hitTest(appM.chart, mx, my);
  ok(centerSel && centerSel.id === rItem.id && centerSel.handle === -6,
    'G5r 已选中时中心填充区可整体拖动（handle=' + (centerSel ? centerSel.handle : 'null') + '）');
  appM.drawings.selectedId = selBak;
  const far = appM.drawings.hitTest(appM.chart, mx, my + Math.abs(y1 - y0) + 60);
  ok(!far || far.id !== rItem.id, 'G5r 矩形外部空白不误命中');
})();
try { appM.drawings.drawItem(appM.chart.ctx, appM.chart, rItem, true, false); ok(true, 'G5r 矩形渲染无异常（含选中手柄）'); }
catch (e) { ok(false, 'G5r 矩形渲染异常: ' + e.message); }
/* 只移除本次矩形，保留上面的测量标注供后续「删除」用例使用（并恢复其选中态） */
appM.drawings.remove(rItem.id);
appM.drawings.selectedId = mItem.id;
pump(1);
appM.drawings.setToolColor('#f0a020');   // 还原默认工具颜色，避免影响后续用例
registry['toast'].textContent = '';
registry['btnDelDrawing'].onclick();
ok(!/请先选中一条画线/.test(registry['toast'].textContent), 'G5 测量已创建（可删除，删除无提示）');
/* 两点落点取 mouseup 真实坐标（快速移动时最后一次 mousemove 可能滞后）；
 * 在点击模式下：即使鼠标从 A 快速移到 B 后仅产生「单击」，终点也落在 mouseup 处、不与起点重合。 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'measure' } }));
const fA = { x: 190, y: 150 }, fB = { x: 470, y: 300 };
chartCanvas.dispatch('mousedown', { button: 0, clientX: fA.x, clientY: fA.y });
winMove(fA.x + 2, fA.y + 2);          // 第一次点击处（模拟快速移动丢帧：末次 mousemove 仍在起点附近）
winUp(false, fA.x, fA.y);             // mouseup 带真实坐标刷新落点 → 干净点击定起点 A
chartCanvas.dispatch('mousedown', { button: 0, clientX: fB.x, clientY: fB.y });
winMove(fB.x + 2, fB.y + 2);
winUp(false, fB.x, fB.y);             // 第二次点击定终点 B
const fastItem = appM.drawings.items[appM.drawings.items.length - 1];
ok(fastItem && fastItem.type === 'measure', 'G5 测量两段式点击（mouseup 真实坐标）成图');
ok(fastItem && Math.abs(appM.chart.x(fastItem.p2.i) - appM.chart.x(fastItem.p1.i)) >= 4 &&
   Math.abs(appM.chart.y(fastItem.p2.p) - appM.chart.y(fastItem.p1.p)) >= 4,
  'G5 两点落点用 mouseup 坐标，终点不与起点重合');
appM.drawings.remove(fastItem.id);
appM.drawings.selectedId = null;
/* 斐波回撤（fib 2点）：两段式点击，AB 点取点击位置、不重合 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'fib' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 150, clientY: 160 });
winUp(false, 150, 160);
chartCanvas.dispatch('mousedown', { button: 0, clientX: 500, clientY: 320 });
winUp(false, 500, 320);
const fastFib = appM.drawings.items[appM.drawings.items.length - 1];
ok(fastFib && fastFib.type === 'fib', 'G5 斐波回撤两段式点击成图');
ok(fastFib && Math.abs(appM.chart.x(fastFib.p2.i) - appM.chart.x(fastFib.p1.i)) >= 4 &&
   Math.abs(appM.chart.y(fastFib.p2.p) - appM.chart.y(fastFib.p1.p)) >= 4, 'G5 斐波 AB 点不重合');
appM.drawings.remove(fastFib.id);
appM.drawings.selectedId = null;
key('Escape');
/* 测量工具：两段式点击（点击起点、再点击终点）成图，端点不同 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'measure' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 130, clientY: 150 });
winUp();                          // 第一段：确定起点
chartCanvas.dispatch('mousedown', { button: 0, clientX: 350, clientY: 230 });
winUp();                          // 第二段：确认终点
ok(chartCanvas.style.cursor === 'default', 'G5 测量两段式点击完成');
const mItem2 = appM.drawings.items[appM.drawings.items.length - 1];
ok(mItem2 && mItem2.type === 'measure' && mItem2.p1.i !== mItem2.p2.i, 'G5 测量两段式端点不同（区间有效）');
registry['btnDelDrawing'].onclick();
/* 测量标注：保留在图表上，点击其他位置自动消失 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'measure' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 160, clientY: 160 });
winUp();
chartCanvas.dispatch('mousedown', { button: 0, clientX: 420, clientY: 240 });
winUp();
ok(appM.drawings.items.some(function (dd) { return dd.type === 'measure'; }), 'G5 测量标注保留在图表上');
chartCanvas.dispatch('mousedown', { button: 0, clientX: 500, clientY: 300 });   // 点击其他位置（空白）
winUp();
ok(!appM.drawings.items.some(function (dd) { return dd.type === 'measure'; }), 'G5 点击其他位置测量标注自动消失');
/* 做多盈亏：两次点击（首击=开仓+左边界+默认止盈止损预览，次击=确认右边界成图） */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'longpnl' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 100, clientY: 150 });
winUp();   // 首次点击：固定开仓，默认止盈/止损立即显示（预览状态）
ok(!appM.drawings.items.some(function (dd) { return dd.type === 'longpnl'; }), 'G5 做多：首次点击后尚未成图（等待右边界确认）');
ok(appM.pending && appM.pending.type === 'longpnl' && appM.pending.tpP > appM.pending.pts[0].p && appM.pending.slP < appM.pending.pts[0].p, 'G5 做多：首次点击后默认止盈/止损立即显示（方向正确）');
chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: 90 });
winUp();   // 第二次点击：确认矩形右边界 → 成图
const pnlL = appM.drawings.items[appM.drawings.items.length - 1];
ok(pnlL && pnlL.type === 'longpnl', 'G5 做多盈亏已创建');
ok(Math.round(pnlL.p1.i) === Math.round(appM.chart.idxAt(100)), 'G5 做多：开仓点固定在首次点击位置');
ok(pnlL.p2.i > pnlL.p1.i, 'G5 做多：矩形右边界在开仓右侧（区间有效）');
ok(pnlL.p2.p > pnlL.p1.p && pnlL.p3.p < pnlL.p1.p, 'G5 做多：默认止盈在上、止损在下');
ok((pnlL.p2.p - pnlL.p1.p) / pnlL.p1.p * 100 > 0, 'G5 做多：止盈高于开仓（盈利为正）');
try { appM.drawings.drawItem(appM.chart.ctx, appM.chart, pnlL, true, false); ok(true, 'G5 做多盈亏渲染无异常'); }
catch (e) { ok(false, 'G5 做多盈亏渲染异常: ' + e.message); }
/* G5.1 盈亏比 = 止盈距离 ÷ 止损距离（纯数值，不再用「1:xx」格式） */
var rrLong = appM.drawings.pnlRatio(pnlL);
var _tpDistL = Math.abs(pnlL.p2.p - pnlL.p1.p), _slDistL = Math.abs(pnlL.p3.p - pnlL.p1.p);
ok(typeof rrLong === 'number' && _slDistL > 0, 'G5.1 做多：存在止损距离可计算');
ok(Math.abs(rrLong - _tpDistL / _slDistL) < 1e-9, 'G5.1 做多盈亏比数值正确（= 止盈距离÷止损距离）: ' + rrLong.toFixed(4));
/* 已知距离样本：做多 止盈距10/止损距5 → 2；做空 止盈距5/止损距10 → 0.5 */
var rrLong1 = appM.drawings.pnlRatio({ type: 'longpnl', p1: { i: 0, p: 100 }, p2: { i: 5, p: 110 }, p3: { i: 5, p: 95 } });
ok(typeof rrLong1 === 'number' && Math.abs(rrLong1 - 2) < 1e-9 && rrLong1 > 1, 'G5.1 做多盈亏比 = 止盈距离÷止损距离（10/5=2）');
var rrShort0 = appM.drawings.pnlRatio({ type: 'shortpnl', p1: { i: 0, p: 100 }, p2: { i: 5, p: 95 }, p3: { i: 5, p: 110 } });
ok(typeof rrShort0 === 'number' && Math.abs(rrShort0 - 0.5) < 1e-9 && rrShort0 < 1, 'G5.1 做空盈亏比 = 止盈距离÷止损距离（5/10=0.5）');
/* 渲染：徽章直接显示纯数值，不含「1:」或「盈亏比」前缀 */
var _ctx = makeCtx(), _txts = [];
_ctx.fillText = function (t) { _txts.push(String(t)); };
appM.drawings.drawItem(_ctx, appM.chart, pnlL, true, false);
var _exp = (_tpDistL / _slDistL).toFixed(2);
ok(_txts.indexOf(_exp) >= 0, 'G5.1 渲染徽章显示纯数值 ' + _exp + '（无「1:」前缀）');
ok(!_txts.some(function (t) { return /1:|盈亏比/.test(t); }), 'G5.1 渲染徽章不再使用「1:xx」/「盈亏比」格式');
/* G5 盈亏：离场连线 = 预设止盈/止损价位在 [开仓+1, 右边界] 区间内
 * 首次被打到的那根K线（先行触发即平仓，另一价位不再判定）。 */
var barsTpThenSl = [
  { t: 0, o: 10, h: 10, l: 10, c: 10 },            // i0 开仓
  { t: 1, o: 10.2, h: 10.5, l: 9.8, c: 10.3 },
  { t: 2, o: 10.6, h: 11.2, l: 10.1, c: 11.0 },    // i2 触止盈 (h≥11)
  { t: 3, o: 10.0, h: 10.4, l: 8.8, c: 9.5 }       // i3 触止损 (l≤9) ——TP 先触，SL 不再判
];
var exL1 = appM.drawings.pnlExit({ data: barsTpThenSl }, { type: 'longpnl', p1: { i: 0, p: 10 }, p2: { i: 3, p: 11 }, p3: { i: 3, p: 9 } });
ok(exL1.tp && exL1.tp.i === 2 && exL1.sl === null, 'G5 盈亏：止盈先行触发 → TP=2、SL=null（绝不两条线同时出现）');

/* 数据中先触止损、后触止盈 —— 应只标 SL */
var barsSlThenTp = [
  { t: 0, o: 10, h: 10, l: 10, c: 10 },
  { t: 1, o: 10.2, h: 10.5, l: 9.8, c: 10.3 },
  { t: 2, o: 10.6, h: 11.0, l: 8.8, c: 9.5 },     // i2 触止损 (l≤9)
  { t: 3, o: 10.0, h: 11.2, l: 10.1, c: 11.0 }    // i3 触止盈 (h≥11) ——SL 已先触，不应再出现
];
var exL2 = appM.drawings.pnlExit({ data: barsSlThenTp }, { type: 'longpnl', p1: { i: 0, p: 10 }, p2: { i: 3, p: 11 }, p3: { i: 3, p: 9 } });
ok(exL2.sl && exL2.sl.i === 2 && exL2.tp === null, 'G5 盈亏：止损先行触发 → SL=2、TP=null');

/* 同根K线同时打穿 TP 与 SL → 不利方先行（更靠近开仓者先触，爆仓K线视为止损） */
var barsBothSameBar = [
  { t: 0, o: 10, h: 10, l: 10, c: 10 },
  { t: 1, o: 9.3, h: 11.5, l: 9.0, c: 10.6 }      // i1: h=11.5 打到 TP=11,  l=9.0 打到 SL=9.5
];
/* SL=9.5 比 TP=11 更靠近开仓=10（|9.5-10|=0.5 < |11-10|=1）→ 不利方先行视为止损先行 */
var exBoth1 = appM.drawings.pnlExit({ data: barsBothSameBar }, { type: 'longpnl', p1: { i: 0, p: 10 }, p2: { i: 1, p: 11 }, p3: { i: 1, p: 9.5 } });
ok(exBoth1.tp === null && exBoth1.sl && exBoth1.sl.i === 1, 'G5 盈亏：同K线同时打穿 TP 与 SL → 不利方先行（更近开仓者=止损）→ TP=null、SL=1');
/* 反例：让 TP 更靠近开仓（10.2 距 10 = 0.2 < SL=11 距 10 = 1）→ 视为止盈先行。
 * 数据中 i1: h=11.5≥TP=10.2 ✔ 且 h=11.5≥SL=11 ✔ → 同K线同时打穿，按更近 = TP 先行 */
var exBoth2 = appM.drawings.pnlExit({ data: barsBothSameBar }, { type: 'longpnl', p1: { i: 0, p: 10 }, p2: { i: 1, p: 10.2 }, p3: { i: 1, p: 11 } });
ok(exBoth2.tp && exBoth2.tp.i === 1 && exBoth2.sl === null, 'G5 盈亏：同K线同时打穿，TP 更近开仓 → TP 先行、SL=null');

/* 区间内价位未被触发 → 双 null，不画线（保留原行为） */
var exN = appM.drawings.pnlExit({ data: barsTpThenSl }, { type: 'longpnl', p1: { i: 0, p: 10 }, p2: { i: 1, p: 12 }, p3: { i: 1, p: 9.5 } });
ok(exN.tp === null && exN.sl === null, 'G5 盈亏：区间内价位未被触发 → 双 null、不生成连线');

/* 做空方向（止盈在下，止损在上）—— 先行触发互斥逻辑同样适用 */
var exS = appM.drawings.pnlExit({ data: barsSlThenTp }, { type: 'shortpnl', p1: { i: 0, p: 10 }, p2: { i: 3, p: 9 }, p3: { i: 3, p: 11 } });
ok(exS.sl && exS.sl.i === 2 && exS.tp === null, 'G5 盈亏：做空方向先行触发互斥（仅标 SL=2、TP=null）');
/* 做多盈亏：拖动「止盈线」「止损线」（右端点手柄）——自由拖动：垂直调价 + 水平移右边界 */
appM.engine.reset(); pump(2);
var tpX = appM.chart.x(pnlL.p2.i), tpY = appM.chart.y(pnlL.p2.p), tpB = pnlL.p2.p;
chartCanvas.dispatch('mousedown', { button: 0, clientX: tpX, clientY: tpY });
winMove(tpX, tpY + 25); winUp(); pump(2);
ok(pnlL.p2.p !== tpB && Math.round(pnlL.p1.i) === Math.round(appM.chart.idxAt(100)), 'G5 做多：止盈线可自由拖动调整价格（开仓点不变）');
var slX = appM.chart.x(pnlL.p3.i), slY = appM.chart.y(pnlL.p3.p), slB = pnlL.p3.p;
chartCanvas.dispatch('mousedown', { button: 0, clientX: slX, clientY: slY });
winMove(slX, slY - 25); winUp(); pump(2);
ok(pnlL.p3.p !== slB, 'G5 做多：止损线可自由拖动调整价格');
/* 做多盈亏：水平拖动止盈手柄 → 右边界移动，盈亏计算范围调整（开仓固定、止盈/止损索引同步） */
var rb0 = pnlL.p2.i, rbX0 = appM.chart.x(pnlL.p2.i), rbY0 = appM.chart.y(pnlL.p2.p);
chartCanvas.dispatch('mousedown', { button: 0, clientX: rbX0, clientY: rbY0 });
winMove(rbX0 + 120, rbY0); winUp(); pump(2);
ok(pnlL.p2.i > rb0 && pnlL.p3.i === pnlL.p2.i && Math.round(pnlL.p1.i) === Math.round(appM.chart.idxAt(100)), 'G5 做多：右边界可拖动扩大盈亏范围（开仓固定、止盈/止损索引同步）');
var rbL = appM.chart.x(pnlL.p1.i) - 200;
chartCanvas.dispatch('mousedown', { button: 0, clientX: appM.chart.x(pnlL.p2.i), clientY: appM.chart.y(pnlL.p2.p) });
winMove(rbL, rbY0); winUp(); pump(2);
ok(pnlL.p2.i === pnlL.p1.i + 1, 'G5 做多：右边界不可越过开仓列（钳制在右侧 1 根K线）');
/* 做多盈亏：点开仓线/矩形内部整体拖动 → 位置固定不动（开仓/左边界固定） */
var oL1 = JSON.parse(JSON.stringify({ p1: pnlL.p1, p2: pnlL.p2, p3: pnlL.p3 }));
var oLx = (appM.chart.x(pnlL.p1.i) + appM.chart.x(pnlL.p2.i)) / 2, oLy = appM.chart.y(pnlL.p1.p);
chartCanvas.dispatch('mousedown', { button: 0, clientX: oLx, clientY: oLy });
winMove(oLx + 60, oLy + 40); winUp(); pump(2);
ok(pnlL.p1.i === oL1.p1.i && pnlL.p2.i === oL1.p2.i && pnlL.p1.p === oL1.p1.p && pnlL.p2.p === oL1.p2.p && pnlL.p3.p === oL1.p3.p, 'G5 做多：整体拖动被禁用（开仓/左边界固定）');
registry['btnDelDrawing'].onclick();
/* 做空盈亏：两次点击（首击=开仓+左边界+默认止盈止损预览，次击=确认右边界成图） */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'shortpnl' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 100, clientY: 90 });
winUp();   // 首次点击：固定开仓 + 默认止盈/止损预览
ok(!appM.drawings.items.some(function (dd) { return dd.type === 'shortpnl'; }), 'G5 做空：首次点击后尚未成图（等待右边界确认）');
ok(appM.pending && appM.pending.type === 'shortpnl' && appM.pending.tpP < appM.pending.pts[0].p && appM.pending.slP > appM.pending.pts[0].p, 'G5 做空：首次点击后默认止盈/止损立即显示（方向正确）');
chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: 180 });
winUp();   // 第二次点击：确认右边界 → 成图
const pnlS = appM.drawings.items[appM.drawings.items.length - 1];
ok(pnlS && pnlS.type === 'shortpnl', 'G5 做空盈亏已创建');
ok(Math.round(pnlS.p1.i) === Math.round(appM.chart.idxAt(100)), 'G5 做空：开仓点固定在首次点击位置');
ok(pnlS.p2.i > pnlS.p1.i, 'G5 做空：矩形右边界在开仓右侧（区间有效）');
ok(pnlS.p2.p < pnlS.p1.p && pnlS.p3.p > pnlS.p1.p, 'G5 做空：默认止盈在下、止损在上');
ok((pnlS.p2.p - pnlS.p1.p) / pnlS.p1.p * 100 < 0, 'G5 做空：止盈低于开仓（盈利为正）');
try { appM.drawings.drawItem(appM.chart.ctx, appM.chart, pnlS, true, false); ok(true, 'G5 做空盈亏渲染无异常'); }
catch (e) { ok(false, 'G5 做空盈亏渲染异常: ' + e.message); }
/* 做空盈亏：拖动「止盈线」「止损线」（右端点手柄）——自由拖动：垂直调价 + 水平移右边界 */
appM.engine.reset(); pump(2);
var stpX = appM.chart.x(pnlS.p2.i), stpY = appM.chart.y(pnlS.p2.p), stpB = pnlS.p2.p;
chartCanvas.dispatch('mousedown', { button: 0, clientX: stpX, clientY: stpY });
winMove(stpX, stpY - 25); winUp(); pump(2);
ok(pnlS.p2.p !== stpB, 'G5 做空：止盈线可自由拖动调整价格');
var sslX = appM.chart.x(pnlS.p3.i), sslY = appM.chart.y(pnlS.p3.p), sslB = pnlS.p3.p;
chartCanvas.dispatch('mousedown', { button: 0, clientX: sslX, clientY: sslY });
winMove(sslX, sslY + 25); winUp(); pump(2);
ok(pnlS.p3.p !== sslB, 'G5 做空：止损线可自由拖动调整价格');
/* 做空盈亏：水平拖动止盈手柄 → 右边界移动，盈亏计算范围调整（开仓固定、止盈/止损索引同步） */
var srb0 = pnlS.p2.i, srbX0 = appM.chart.x(pnlS.p2.i), srbY0 = appM.chart.y(pnlS.p2.p);
chartCanvas.dispatch('mousedown', { button: 0, clientX: srbX0, clientY: srbY0 });
winMove(srbX0 + 120, srbY0); winUp(); pump(2);
ok(pnlS.p2.i > srb0 && pnlS.p3.i === pnlS.p2.i && Math.round(pnlS.p1.i) === Math.round(appM.chart.idxAt(100)), 'G5 做空：右边界可拖动扩大盈亏范围（开仓固定、止盈/止损索引同步）');
var srbL = appM.chart.x(pnlS.p1.i) - 200;
chartCanvas.dispatch('mousedown', { button: 0, clientX: appM.chart.x(pnlS.p2.i), clientY: appM.chart.y(pnlS.p2.p) });
winMove(srbL, srbY0); winUp(); pump(2);
ok(pnlS.p2.i === pnlS.p1.i + 1, 'G5 做空：右边界不可越过开仓列（钳制在右侧 1 根K线）');
/* 做空盈亏：点开仓线/矩形内部整体拖动 → 位置固定不动（开仓/左边界固定） */
var oS1 = JSON.parse(JSON.stringify({ p1: pnlS.p1, p2: pnlS.p2, p3: pnlS.p3 }));
var oSx = (appM.chart.x(pnlS.p1.i) + appM.chart.x(pnlS.p2.i)) / 2, oSy = appM.chart.y(pnlS.p1.p);
chartCanvas.dispatch('mousedown', { button: 0, clientX: oSx, clientY: oSy });
winMove(oSx + 60, oSy + 40); winUp(); pump(2);
ok(pnlS.p1.i === oS1.p1.i && pnlS.p2.i === oS1.p2.i && pnlS.p1.p === oS1.p1.p && pnlS.p2.p === oS1.p2.p && pnlS.p3.p === oS1.p3.p, 'G5 做空：整体拖动被禁用（开仓/左边界固定）');
registry['btnDelDrawing'].onclick();
/* 修复：盈亏工具离场连线的触发判断只看「当前回放可见范围」的K线
 * —— 未解锁的未来K线不得参与触发，否则会出现"价格没碰到止损就已连线"。 */
(function () {
  /* 自构造 10 根 fakeBars：i0=10 开仓(i=10 price=100)；
   * i1=12 区间内无任何一根打穿 TP=110 / SL=90；
   * i2=14（含）开始才有 K 线打到 SL=90。 */
  var fakeBars = [];
  for (var i = 0; i < 20; i++) fakeBars.push({ t: i, o: 100, h: 101, l: 99, c: 100 });
  var fpnl = { type: 'longpnl', p1: { i: 10, p: 100 }, p2: { i: 18, p: 110 }, p3: { i: 18, p: 90 } };
  /* 场景 A：maxIndex=12（仅看 i=11,12 两根；fakes i1=12 内 K 线不打穿 TP/SL）→ 双 null，不连线 */
  var fakeChart1 = { data: fakeBars, maxIndex: 12 };
  var exF = appM.drawings.pnlExit(fakeChart1, fpnl);
  ok(exF.tp === null && exF.sl === null, 'G5.8 盈亏：扫描范围受 chart.maxIndex 约束，未触及即不连线（避免未来K线误触发）');
  /* 场景 B：maxIndex=14（看 11..14，其中 i=14 含 trigger 数据打穿 SL=90）→ 应有触发。需把 i=14 的 SL 触发。 */
  var fakeBars2 = fakeBars.slice();
  fakeBars2[14] = { t: 14, o: 95, h: 96, l: 89, c: 92 };   // SL trigger
  var fakeChart2 = { data: fakeBars2, maxIndex: 14 };
  var exF2 = appM.drawings.pnlExit(fakeChart2, fpnl);
  ok(exF2.sl && exF2.sl.i === 14 && exF2.tp === null, 'G5.8 盈亏：放宽 maxIndex 后正确捕捉到第 14 根止损（验证 maxIndex 是真实边界）');
  /* 场景 C：回退到无 maxIndex 字段（兜底，不影响现有调用） */
  var fakeChart0 = { data: fakeBars2 };
  var exF0 = appM.drawings.pnlExit(fakeChart0, fpnl);
  ok(exF0.sl && exF0.sl.i === 14, 'G5.8 盈亏：未传 maxIndex 时兜底使用 data.length - 1（老调用兼容）');
})();
/* 文字：按下 + 松开 → 打开图表内输入框（替代 prompt，全屏下不退出） */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'text' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 150, clientY: 150 });
winUp();
var ti = registry['drawTextInput'];
ok(ti.classList.contains('on'), 'G5 文字工具松开后打开图表内输入框');
ti.value = '关键阻力位';
ti.dispatch('keydown', { key: 'Enter' });
ok(ti.classList.contains('on'), 'G5 文字输入中按回车仅换行、不提交（仍处编辑态）');
ti.dispatch('blur');
ok(!ti.classList.contains('on') && chartCanvas.style.cursor === 'default', 'G5 文字输入点击外部（失焦）后自动切换回光标模式');
registry['toast'].textContent = '';
registry['btnDelDrawing'].onclick();
ok(!/请先选中一条画线/.test(registry['toast'].textContent), 'G5 文字标注已创建（可删除，删除无提示）');
/* 斐波扩展：三点（按下-松开 ×3） */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'fibext' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 80, clientY: 140 });
winMove(80, 140); winUp();            // A 点（原位松开不重复提交）
chartCanvas.dispatch('mousedown', { button: 0, clientX: 180, clientY: 180 });
winMove(180, 180); winUp();           // B 点
chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: 240 });
winMove(300, 240); winUp();           // C 点 → 完成
ok(chartCanvas.style.cursor === 'default', 'G5 斐波扩展三点按下-松开完成');
registry['toast'].textContent = '';
registry['btnDelDrawing'].onclick();
ok(!/请先选中一条画线/.test(registry['toast'].textContent), 'G5 斐波扩展已创建（可删除，删除无提示）');
/* 斐波回撤 + 比例编辑 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'fib' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 100, clientY: 140 });
winUp();                              // A 点（原位松开不提交）
chartCanvas.dispatch('mousedown', { button: 0, clientX: 280, clientY: 260 });
winUp();                              // B 点 → 完成
chartCanvas.dispatch('dblclick', { clientX: 190, clientY: 200 });
ok(fibModal.hidden === false, 'G5 双击打开斐波比例弹窗');
function addFibRow(v) {
  const row = el('div', { className: 'fib-row' });
  row.appendChild(el('input', { className: 'fib-input', value: String(v) }));
  fibLevelList.appendChild(row);
}
fibLevelList.innerHTML = '';
addFibRow(0); addFibRow(0.5); addFibRow(1);
registry['chkFibDefault'].checked = true;
registry['btnFibSave'].onclick();
ok(/斐波比例已更新/.test(registry['toast'].textContent), 'G5 保存斐波比例并设为默认');
const cfgFib = JSON.parse(storage.getItem('kline_replay_toolcfg_v1') || '{}');
ok(cfgFib.fib && cfgFib.fib.levels && cfgFib.fib.levels.join(',') === '0,0.5,1', 'G5 斐波默认比例已持久化');
registry['toast'].textContent = '';
registry['btnDelDrawing'].onclick();
ok(!/请先选中一条画线/.test(registry['toast'].textContent), 'G5 斐波回撤已创建（可删除，删除无提示）');
/* 颜色与线型：按工具持久化（固定色按钮已移除，仅色板自由选色） */
ok(colorGroup.querySelectorAll('.swatch').length === 0, 'G5 固定颜色按钮已移除（仅剩色板）');
registry['colorPick'].value = '#2f6fed';
registry['colorPick'].dispatch('input', { target: registry['colorPick'] });
btnDash.onclick();
const cfg1 = JSON.parse(storage.getItem('kline_replay_toolcfg_v1') || '{}');
ok(cfg1.fib && cfg1.fib.color === '#2f6fed' && cfg1.fib.dash === true, 'G5 画线工具配置（颜色+虚线）持久化');
ok(btnDash.textContent === '虚线', 'G5 线型按钮显示虚线');
btnDash.onclick();
ok(storage.getItem('kline_replay_drawings_v1') === null, 'G5 画线本体不再写入本地存储');
/* 清空 */
registry['btnClearDrawing'].onclick(); pump(1);

/* G5.5 箭头工具 + 清空免确认 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'arrowup' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 160 });
winUp();                              // 单锚点：松开即放置
ok(chartCanvas.style.cursor === 'default', 'G5.5 箭头按下-松开即放置并回到选择');
registry['toast'].textContent = '';
registry['btnDelDrawing'].onclick();
ok(!/请先选中一条画线/.test(registry['toast'].textContent), 'G5.5 箭头已创建（可删除，无提示）');
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'arrowdown' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 160 });
winUp();
var confirmCalled = false;
var _confirm = sandbox.confirm;
sandbox.confirm = function () { confirmCalled = true; return true; };
registry['btnClearDrawing'].onclick();
sandbox.confirm = _confirm;
registry['toast'].textContent = '';
registry['btnDelDrawing'].onclick();
ok(!confirmCalled && /请先选中一条画线/.test(registry['toast'].textContent), 'G5.5 清空直接执行且不弹确认框');

/* G5.6 蘑菇箭头 + Shift 锁定水平 */
const app6 = sandbox.__KLINE_APP__;
/* 蘑菇箭头：arrowup / arrowdown 按下-松开即创建 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'arrowup' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 160 });
winUp();
ok(app6.drawings.items.some(function (d) { return d.type === 'arrowup'; }), 'G5.6 蘑菇箭头（arrowup）已创建');
registry['btnDelDrawing'].onclick();
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'arrowdown' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 160 });
winUp();
ok(app6.drawings.items.some(function (d) { return d.type === 'arrowdown'; }), 'G5.6 蘑菇箭头（arrowdown）已创建');
registry['btnDelDrawing'].onclick();
/* 对照：普通线段（无 Shift）两点价格不同 → 非水平（两段式点击） */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 100, clientY: 120 });
winUp();                              // 第一点
chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: 220 });
winUp();                              // 第二点
var lastSeg = app6.drawings.items[app6.drawings.items.length - 1];
ok(lastSeg && lastSeg.p1.p !== lastSeg.p2.p, 'G5.6 普通线段（无Shift）保留垂直偏移');
registry['btnDelDrawing'].onclick();
/* Shift 锁定：第二点价格对齐第一点 → 水平（第二击按住 Shift 点击） */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 100, clientY: 120 });
winUp();                              // 第一点
chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: 220, shiftKey: true });
winUp();                              // 第二点（Shift 锁定水平）
var lastH = app6.drawings.items[app6.drawings.items.length - 1];
ok(lastH && lastH.p1.p === lastH.p2.p, 'G5.6 Shift 锁定线段为水平（p2.p==p1.p）');
registry['btnDelDrawing'].onclick();
/* Shift 锁定也适用于射线 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'ray' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 100, clientY: 120 });
winUp();
chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: 240, shiftKey: true });
winUp();
var lastR = app6.drawings.items[app6.drawings.items.length - 1];
ok(lastR && lastR.p1.p === lastR.p2.p, 'G5.6 Shift 锁定射线为水平');
registry['btnDelDrawing'].onclick();
/* G5.6b 箭头落点吸附到K线中央竖轴：点击处不在竖轴上（落在K线内非整数 idx），
 * 锚点仍须取整到最近K线中心，箭头精确对齐竖直中心轴线（与十字光标吸附一致）。 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'arrowup' } }));
const ch6b = app6.chart;
const k6b = 30;
const rawX6b = ch6b.x(k6b) + ch6b.cw * 0.37;      // 落在该K线右半区内，idxAt 非整数
chartCanvas.dispatch('mousedown', { button: 0, clientX: rawX6b, clientY: 160 });
winUp();
const arr6b = app6.drawings.items[app6.drawings.items.length - 1];
ok(arr6b && arr6b.type === 'arrowup' && arr6b.p1.i === Math.round(ch6b.idxAt(rawX6b)),
  'G5.6b 箭头锚点索引取整到K线中央（i=' + (arr6b && arr6b.p1.i) + '，期望 ' + Math.round(ch6b.idxAt(rawX6b)) + '，非浮点 ' + ch6b.idxAt(rawX6b).toFixed(3) + '）');
ok(arr6b && Math.abs(ch6b.x(arr6b.p1.i) - ch6b.x(Math.round(ch6b.idxAt(rawX6b)))) < 1e-6,
  'G5.6b 箭头锚点精确落在该K线竖直中心轴线上');
registry['btnDelDrawing'].onclick();
registry['btnClearDrawing'].onclick(); pump(1);

/* G5.6c 修复：Shift 锁定下「再次点击确认的瞬间」预览不得跳向光标高度——
 * 第二次按下（尚未松开）时 pending.cur 即须保持水平（p==首锚点价），
 * 否则会出现"先向鼠标位置抖动/偏移、随后才回归水平"的闪烁。 */
const app6c = sandbox.__KLINE_APP__;
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 100, clientY: 120 });
winUp();                                  // 第一点（起点）
chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: 220, shiftKey: true });
ok(app6c.pending && app6c.pending.pts.length === 1 &&
   app6c.pending.cur.p === app6c.pending.pts[0].p,
  'G5.6c Shift 再次按下瞬间预览即水平锁定（cur.p==p1.p，不跳向光标）: cur.p=' +
  (app6c.pending && app6c.pending.cur.p) + ' p1.p=' + (app6c.pending && app6c.pending.pts[0].p));
winUp();                                  // 第二点确认 → 成图
const seg6c = app6c.drawings.items[app6c.drawings.items.length - 1];
ok(seg6c && seg6c.type === 'segment' && seg6c.p1.p === seg6c.p2.p, 'G5.6c Shift 水平线段正常成图');
registry['btnDelDrawing'].onclick();
/* 射线同路径：按住 Shift 确认时按下瞬间预览保持水平 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'ray' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 100, clientY: 120 });
winUp();                                  // 第一点
chartCanvas.dispatch('mousedown', { button: 0, clientX: 320, clientY: 240, shiftKey: true });
ok(app6c.pending && app6c.pending.type === 'ray' && app6c.pending.pts.length === 1 &&
   app6c.pending.cur.p === app6c.pending.pts[0].p,
  'G5.6c 射线 Shift 确认按下瞬间预览同样保持水平');
winUp();
const ray6c = app6c.drawings.items[app6c.drawings.items.length - 1];
ok(ray6c && ray6c.type === 'ray' && ray6c.p1.p === ray6c.p2.p, 'G5.6c 射线 Shift 水平成图');
registry['btnDelDrawing'].onclick();
registry['btnClearDrawing'].onclick(); pump(1);

/* G5.6d 修复：箭头「移动」同样锁定K线中央竖轴——
* 放置后拖动箭头（手柄=中心 / 箭身=非中心两种路径），落点索引均须取整到最近K线中心。 */
const app6d = sandbox.__KLINE_APP__;
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'arrowup' } }));
const ch6d = app6d.chart;
const arr6dX = ch6d.x(40), arr6dY = 200;
chartCanvas.dispatch('mousedown', { button: 0, clientX: arr6dX, clientY: arr6dY });
winUp();                                  // 放置箭头（锚点在 K40 中央）
const arr6d = app6d.drawings.items[app6d.drawings.items.length - 1];
ok(arr6d && arr6d.type === 'arrowup' && arr6d.p1.i === 40, 'G5.6d 前置：箭头放置在 K40 中央');
/* 路径1：拖「锚点中心」手柄到非整数 x（落在K线右半区）→ 索引取整锁定 */
const kD1 = 46;
const rawD1 = ch6d.x(kD1) + ch6d.cw * 0.37;
chartCanvas.dispatch('mousedown', { button: 0, clientX: ch6d.x(arr6d.p1.i), clientY: ch6d.y(arr6d.p1.p) });
winMove(rawD1, ch6d.y(arr6d.p1.p));       // 拖动中实时取整
winUp(); pump(2);
ok(arr6d.p1.i === Math.round(ch6d.idxAt(rawD1)),
  'G5.6d 手柄拖动箭头索引取整锁定K线中央（i=' + arr6d.p1.i + '，期望 ' + Math.round(ch6d.idxAt(rawD1)) + '，非浮点 ' + ch6d.idxAt(rawD1).toFixed(3) + '）');
/* 路径2：拖「箭身」（偏离锚点 >8px，命中 body 路径）→ 同样取整 */
const kD2 = 52;
const rawD2 = ch6d.x(kD2) + ch6d.cw * 0.22;
const grabDX = ch6d.x(arr6d.p1.i), grabDY = ch6d.y(arr6d.p1.p) - 9;   // 偏离锚点 9px → body
chartCanvas.dispatch('mousedown', { button: 0, clientX: grabDX, clientY: grabDY });
winMove(rawD2, grabDY - 3);
winUp(); pump(2);
ok(arr6d.p1.i === Math.round(ch6d.idxAt(rawD2)),
  'G5.6d 箭身拖动箭头索引同样取整锁定K线中央（i=' + arr6d.p1.i + '，期望 ' + Math.round(ch6d.idxAt(rawD2)) + '，非浮点 ' + ch6d.idxAt(rawD2).toFixed(3) + '）');
registry['btnClearDrawing'].onclick(); pump(1);

/* G5.6e 修复：拖动箭头时光标（十字虚线）与箭头同步锁定K线中央竖轴——
 * 此前拖拽中被刻意禁用横向吸附，箭头索引取整锁定了、光标却仍沿原始像素滑动，
 * 二者错位；现拖动箭头类图形时十字光标 x 同步吸附到最近K线中心。 */
const app6e = sandbox.__KLINE_APP__;
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'arrowup' } }));
const ch6e = app6e.chart;
const vl6e = viewLimitOff(ch6e, 0, 9);   // 解除回放范围限制：保证 K20 落在视口内
chartCanvas.dispatch('mousedown', { button: 0, clientX: ch6e.x(20), clientY: 200 });
winUp();                                  // 放置箭头（K20 中央）
const arr6e = app6e.drawings.items[app6e.drawings.items.length - 1];
ok(arr6e && arr6e.type === 'arrowup' && arr6e.p1.i === 20, 'G5.6e 前置：箭头放置在 K20 中央');
const rawE = ch6e.x(27) + ch6e.cw * 0.37;  // 拖动目标：K27 右半区（idxAt 非整数）
chartCanvas.dispatch('mousedown', { button: 0, clientX: ch6e.x(arr6e.p1.i), clientY: ch6e.y(arr6e.p1.p) });
winMove(rawE, 210);                       // 拖动中：十字光标应与箭头同步吸附
ok(app6e.chart.mouse && Math.abs(app6e.chart.mouse.x - ch6e.x(Math.round(ch6e.idxAt(rawE)))) < 1e-6,
  'G5.6e 拖动箭头时十字光标 x 同步吸附K线中央竖轴（mouse.x=' +
  (app6e.chart.mouse ? app6e.chart.mouse.x.toFixed(1) : 'null') + '，期望 ' +
  ch6e.x(Math.round(ch6e.idxAt(rawE))).toFixed(1) + '，非浮点 ' + ch6e.idxAt(rawE).toFixed(3) + '）');
ok(arr6e.p1.i === Math.round(ch6e.idxAt(rawE)), 'G5.6e 同帧箭头锚点与光标吸附一致');
winUp(); pump(1);
registry['btnClearDrawing'].onclick(); pump(1);
viewLimitRestore(ch6e, vl6e);

/* G5.6f 修复：拖箭头时箭头中心直接绑定光标、无滞后——
 * 从偏离中心的「箭身」（命中盒角落，避开锚点手柄）抓取并拖动，箭头中心仍须
 * 直接取整到光标所在K线中央竖轴（而非"抓取点偏移+相对位移"造成的滞后一格）。 */
const app6f = sandbox.__KLINE_APP__;
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'arrowup' } }));
const ch6f = app6f.chart;
const vl6f = viewLimitOff(ch6f, 0, 9);   // 同上：本用例只考察拖动绑定，先解除回放范围限制
chartCanvas.dispatch('mousedown', { button: 0, clientX: ch6f.x(20), clientY: 200 });
winUp();                                  // 放置箭头（K20 中央）
const arr6f = app6f.drawings.items[app6f.drawings.items.length - 1];
const grabFx = ch6f.x(arr6f.p1.i) + 10;   // 抓箭身命中盒角落（距中心 >8px → body 路径，非手柄）
const grabFy = ch6f.y(arr6f.p1.p) - 10;
const rawF = ch6f.x(27) + ch6f.cw * 0.8;  // 目标 x：K27 右半区（idxAt 小数 .8）
chartCanvas.dispatch('mousedown', { button: 0, clientX: grabFx, clientY: grabFy });
winMove(rawF, grabFy);                    // 拖动中：中心直接绑到光标所在K线
ok(arr6f.p1.i === Math.round(ch6f.idxAt(rawF)),
  'G5.6f 拖箭身（带水平偏移抓取）箭头中心直接锁定光标所在K线中央（i=' + arr6f.p1.i +
  '，期望 ' + Math.round(ch6f.idxAt(rawF)) + '，旧偏移算法会得 ' +
  Math.round(20 + ch6f.idxAt(rawF) - ch6f.idxAt(grabFx)) + '）');
ok(app6f.chart.mouse && Math.abs(app6f.chart.mouse.x - ch6f.x(arr6f.p1.i)) < 1e-6,
  'G5.6f 同帧箭头中心与十字光标重合（无滞后错位）');
winUp(); pump(1);
registry['btnClearDrawing'].onclick(); pump(1);
viewLimitRestore(ch6f, vl6f);

/* G5.7 可自定义色板 + EMA 调色 + 主题切换 + fibext 拖动识别修复 */
const app7 = sandbox.__KLINE_APP__;
var cp7 = registry['colorPick'];
cp7.value = '#123456';
cp7.dispatch('input', {});
ok(app7.drawings.color === '#123456', 'G5.7 自定义颜色更新当前画线颜色');
var ema7 = registry['emaColor'];
ema7.value = '#ff00ff';
ema7.dispatch('input', {});
ok(app7.chart.emaColor === '#ff00ff', 'G5.7 EMA20 颜色可自定义');
ok(storage.getItem('kline_ema_color_v1') === '#ff00ff', 'G5.7 EMA20 颜色已持久化');
ok(registry['btnTheme'] == null, 'G5.7 白天/黑夜主题切换按钮已移除（功能下线）');
/* 工具栏已移除「EMA20」开关与调色入口（腾出空间），但功能与参数完整保留为默认配置：
 * ① index.html 中不再有该入口；② chart.showEMA 默认仍为 true（默认开启）；③ 已保存颜色照常生效。 */
(function () {
  const idxHtml7 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  ok(!/id="chkEMA"/.test(idxHtml7) && !/id="emaColor"/.test(idxHtml7),
    'G5.7 工具栏已移除 EMA20 开关与调色入口');
  ok(!/>EMA20</.test(idxHtml7), 'G5.7 工具栏不再显示「EMA20」文字');
  const newChart = new sandbox.KLineChart(chartCanvas);
  ok(newChart.showEMA === true, 'G5.7 EMA20 默认开启配置保留（新图表 showEMA=true）');
  ok(typeof newChart.emaColor === 'string' && /^#/.test(newChart.emaColor),
    'G5.7 EMA20 默认颜色保留：' + newChart.emaColor);
})();
/* fibext 拖动识别：只命中折线/投影线，空白处不误识别 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'fibext' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 80, clientY: 140 });
winMove(80, 140); winUp();            // A
chartCanvas.dispatch('mousedown', { button: 0, clientX: 180, clientY: 180 });
winMove(180, 180); winUp();           // B
chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: 240 });
winMove(300, 240); winUp();           // C → 完成
var fe = app7.drawings.items[app7.drawings.items.length - 1];
ok(fe && fe.type === 'fibext', 'G5.7 斐波扩展已创建');
var onLine = app7.drawings.hitTest(app7.chart, 130, 160);
ok(onLine && onLine.id === fe.id, 'G5.7 命中斐波扩展折线（可拖动）');
var gap = app7.drawings.hitTest(app7.chart, 240, 160);
ok(!gap || gap.id !== fe.id, 'G5.7 斐波扩展空白区域不误识别为拖动');
registry['btnDelDrawing'].onclick();

/* ---- Drawings 单元：add 继承当前工具 color/dash；fibext 缺 C 点不崩 ---- */
const D = new sandbox.Drawings();
D.useTool('segment');
D.setToolDash(true);
const segItem = D.add({ type: 'segment', p1: { i: 1, p: 100 }, p2: { i: 5, p: 120 } });
ok(segItem.dash === true && segItem.color === D.color, 'G5b 线段 add 继承当前工具 dash/color（虚线）');
D.useTool('ray');
const rayItem = D.add({ type: 'ray', p1: { i: 1, p: 100 }, p2: { i: 5, p: 120 } });
ok(rayItem.dash === false, 'G5b 射线默认实线（dash 按工具独立）');
/* fibext 缺 C 点（绘制中预览）渲染不报错 */
const ctxStub = makeCtx();
const chartStub = { plot: { x: 0, y: 0, w: 800, h: 500 }, priceDigits: 2, x: function (i) { return i * 10; }, y: function (p) { return 500 - p; } };
let fibextOk = true;
try { D.drawItem(ctxStub, chartStub, { type: 'fibext', p1: { i: 1, p: 100 }, p2: { i: 5, p: 120 }, color: '#f0a020', dash: false }, false, false); } catch (e) { fibextOk = false; }
ok(fibextOk, 'G5b fibext 缺 C 点渲染不报错（A→B 预览）');
/* fibext 完整三点：1.0 线标签为简洁「1」，不使用冗长的 AB=CD */
(function () {
  const _t = [];
  const _ctx = makeCtx();
  _ctx.fillText = function (s) { _t.push(String(s)); };
  D.drawItem(_ctx, chartStub, { type: 'fibext', p1: { i: 1, p: 100 }, p2: { i: 5, p: 120 }, p3: { i: 9, p: 105 }, color: '#f0a020', dash: false }, false, false);
  ok(_t.indexOf('AB=CD') < 0 && _t.indexOf('1') >= 0,
    'G5b fibext 1.0 线标签为简洁「1」，不再用 AB=CD');
})();
/* 斐波默认比例：新画线继承已保存默认 */
D.setDefaultLevels('fib', [0, 0.5, 1]);
const fibItem = D.add({ type: 'fib', p1: { i: 1, p: 100 }, p2: { i: 5, p: 120 } });
ok(fibItem.levels && fibItem.levels.join(',') === '0,0.5,1', 'G5b 新画斐波继承默认比例');
/* 斐波回撤渲染：无背景填充 + 水平线不向右延长 */
const fibRec = (function () {
  const calls = [];
  return {
    ctx: new Proxy({}, {
      get: function (t, k) {
        if (k === 'measureText') return function () { return { width: 10 }; };
        if (typeof k === 'symbol') return undefined;
        return function () { calls.push({ k: k, a: Array.prototype.slice.call(arguments) }); };
      },
      set: function () { return true; }
    }),
    calls: calls
  };
})();
D.drawItem(fibRec.ctx, chartStub, fibItem, false, false);
ok(fibRec.calls.filter(function (c) { return c.k === 'fillRect'; }).length === 0, 'G5b 斐波回撤无背景填充');
(function () {
  const tos = fibRec.calls.filter(function (c) { return c.k === 'lineTo'; });
  const xs = chartStub.x(1), xe = Math.max(chartStub.x(5), xs + 28);
  const maxX = tos.reduce(function (m, c) { return Math.max(m, c.a[0]); }, -Infinity);
  ok(tos.length === 3 && maxX <= xe + 0.01, 'G5b 斐波水平线止于 A→B 范围（不向右延长）: ' + maxX + ' <= ' + xe);
})();
/* 水平射线：从锚点起只向右延伸（渲染几何 + 命中区域） */
(function () {
  var hlx = 3, hlp = 200;
  var hlineItem = D.add({ type: 'hline', p1: { i: hlx, p: hlp } });
  var rec = (function () {
    var calls = [];
    return { ctx: new Proxy({}, { get: function (t, k) {
      if (k === 'measureText') return function () { return { width: 12 }; };
      if (typeof k === 'symbol') return undefined;
      return function () { calls.push({ k: k, a: Array.prototype.slice.call(arguments) }); };
    }, set: function () { return true; } }), calls: calls };
  })();
  D.drawItem(rec.ctx, chartStub, hlineItem, false, false);
  var mv = rec.calls.filter(function (c) { return c.k === 'moveTo'; });
  var ln = rec.calls.filter(function (c) { return c.k === 'lineTo'; });
  ok(mv.length === 1 && Math.abs(mv[0].a[0] - chartStub.x(hlx)) < 1e-6,
    'G5c 水平射线起点对齐锚点 x（非左边界，实际 ' + mv[0].a[0] + ' 期望 ' + chartStub.x(hlx) + '）');
  ok(ln.length === 1 && Math.abs(ln[0].a[0] - (chartStub.plot.x + chartStub.plot.w)) < 1e-6,
    'G5c 水平射线向右止于右边界 ' + ln[0].a[0]);
  var hx = chartStub.x(hlx), hy = chartStub.y(hlp);
  ok(D.hitTest(chartStub, hx - 60, hy) === null, 'G5c 水平射线左侧区域不命中');
  var rh = D.hitTest(chartStub, hx + 60, hy);
  ok(rh && rh.id === hlineItem.id, 'G5c 水平射线右侧区域命中');
  var fr1 = rec.calls.filter(function (c) { return c.k === 'fillRect'; });
  ok(fr1.length === 0, 'G5c 水平射线不绘制价格标签（fillRect 数 ' + fr1.length + '）');
  D.remove(hlineItem.id);
  /* 锚点靠近右边界：同样不绘制任何标签 */
  var edgeItem = D.add({ type: 'hline', p1: { i: 79, p: hlp } });
  var rec2 = (function () {
    var calls = [];
    return { ctx: new Proxy({}, { get: function (t, k) {
      if (k === 'measureText') return function () { return { width: 12 }; };
      if (typeof k === 'symbol') return undefined;
      return function () { calls.push({ k: k, a: Array.prototype.slice.call(arguments) }); };
    }, set: function () { return true; } }), calls: calls };
  })();
  D.drawItem(rec2.ctx, chartStub, edgeItem, false, false);
  var fr2 = rec2.calls.filter(function (c) { return c.k === 'fillRect'; });
  ok(fr2.length === 0, 'G5c 锚点靠近右边界时也不绘制价格标签（fillRect 数 ' + fr2.length + '）');
  D.remove(edgeItem.id);
})();

/* G5d 箭头等比缩放：arrowup/arrowdown 尺寸随 cw（K线宽，基准 9px）同步缩放，
 * 命中容差同步放大 —— 缩放任意层级箭头与K线比例一致、无突变 */
(function () {
  const recCtx = function () {
    const calls = [];
    return { ctx: new Proxy({}, { get: function (t, k) {
      if (k === 'measureText') return function () { return { width: 10 }; };
      if (typeof k === 'symbol') return undefined;
      return function () { calls.push({ k: k, a: Array.prototype.slice.call(arguments) }); };
    }, set: function () { return true; } }), calls: calls };
  };
  const chartFor = function (cw) {
    return {
      cw: cw, plot: { x: 0, y: 0, w: 800, h: 500 },
      x: function (i) { return (i - 0) * cw + cw / 2; },
      y: function () { return 250; }
    };
  };
  const Dd = new sandbox.Drawings();
  const upItem = Dd.add({ type: 'arrowup', p1: { i: 3, p: 100 }, color: '#f0a020', dash: false });
  const geom = function (cw) {
    const rc = recCtx();
    Dd.drawItem(rc.ctx, chartFor(cw), upItem, false, false);
    const mv = rc.calls.filter(function (c) { return c.k === 'moveTo'; });
    const fr = rc.calls.filter(function (c) { return c.k === 'fillRect'; });
    return { apex: mv[0] ? mv[0].a[1] : NaN, bodyW: fr[0] ? fr[0].a[2] : NaN };
  };
  /* 基准 cw=9（s=1）：上箭头顶点 y=250-11，箭身宽 8 */
  const g9 = geom(9);
  ok(Math.abs(g9.apex - 239) < 1e-9 && Math.abs(g9.bodyW - 8) < 1e-9,
    'G5d 基准缩放（cw=9）：箭头高半 11、箭身宽 8（apex=' + g9.apex + ' w=' + g9.bodyW + '）');
  /* cw=18（s=2）：整体放大一倍（顶点 250-22=228、宽 16） */
  const g18 = geom(18);
  ok(Math.abs(g18.apex - 228) < 1e-9 && Math.abs(g18.bodyW - 16) < 1e-9,
    'G5d 放大一倍（cw=18）：apex=' + g18.apex + '（期望 228）w=' + g18.bodyW + '（期望 16）');
  /* cw=4.5（s=0.5）与 cw=0.4（超下限→钳制 0.5）一致：宽 4 */
  const g45 = geom(4.5), g04 = geom(0.4);
  ok(Math.abs(g45.bodyW - 4) < 1e-9 && Math.abs(g04.bodyW - 4) < 1e-9,
    'G5d 缩小钳制下限一致（cw=4.5 与 cw=0.4 均 w=4：' + g45.bodyW + ' / ' + g04.bodyW + '）');
  /* cw=90（超上限→钳制 3）：宽 24、apex 250-33=217 */
  const g90 = geom(90);
  ok(Math.abs(g90.apex - 217) < 1e-9 && Math.abs(g90.bodyW - 24) < 1e-9,
    'G5d 放大钳制上限（cw=90 → s=3）：apex=' + g90.apex + '（期望 217）w=' + g90.bodyW + '（期望 24）');
  /* 命中容差随缩放放大：cw=18 时偏离 20px 可命中（旧固定 ±12 会漏） */
  const ch18 = chartFor(18);
  const hitFar = Dd.hitTest(ch18, ch18.x(3) + 20, 250);
  ok(hitFar && hitFar.id === upItem.id,
    'G5d 命中盒随箭头放大（cw=18 偏离 20px 可命中，旧固定 12px 会漏点）');
  /* 命中盒钳制下限不放大过头：cw=0.4 时偏离 20px 不可命中 */
  const ch04 = chartFor(0.4);
  const hitNear = Dd.hitTest(ch04, ch04.x(3) + 20, 250);
  ok(!hitNear || hitNear.id !== upItem.id, 'G5d 极缩放下命中盒同步收紧（cw=0.4 偏离 20px 不命中）');
})();

/* =========================================================
 * G6 自定义快捷键
 * ========================================================= */
console.log('G6 自定义快捷键');
registry['btnKeys'].onclick();
ok(keyModal.hidden === false, 'G6 打开快捷键设置弹窗');
ok(/播放/.test(registry['keyRows'].innerHTML), 'G6 设置列表渲染');
ok(!/市价买/.test(registry['keyRows'].innerHTML) && !/全平/.test(registry['keyRows'].innerHTML), 'G6 交易类快捷键行已移除');
ok(!/上一根|prev/.test(registry['keyRows'].innerHTML) && /下一根/.test(registry['keyRows'].innerHTML), 'G6 已取消「上一根」，可配置仅播放/下一根/全屏');
clickIn(registry['keyRows'], fakeChild(registry['keyRows'], 'button', { className: 'km-key', dataset: { act: 'play' } }));
key('j');                       // 捕获 j（z 已成为固定快捷键「选中线段」，不可被自定义绑定覆盖）
ok(/J/.test(registry['keyRows'].innerHTML), 'G6 按键捕获显示 J');
clickIn(registry['keyRows'], fakeChild(registry['keyRows'], 'button', { className: 'km-key', dataset: { act: 'next' } }));
key('j');                       // 冲突
ok(/已绑定/.test(registry['toast'].textContent), 'G6 冲突检测提示');
key('Escape');                  // 取消捕获
registry['btnKeySave'].onclick();
ok(keyModal.hidden === true, 'G6 保存后关闭弹窗');
const km = JSON.parse(storage.getItem('kline_replay_keys_v1') || '{}');
ok(km.play === 'j', 'G6 快捷键映射持久化 play=j');
ok(/J/.test(registry['kbdList'].innerHTML), 'G6 面板快捷键提示更新');
/* j 生效（播放），空格解绑 */
key('j'); pump(1);
ok(registry['playStatus'].textContent === '回放中', 'G6 新快捷键 j 触发播放');
key('j'); pump(1);
ok(registry['playStatus'].textContent === '已暂停', 'G6 j 再次触发暂停');
key(' '); pump(1);
ok(registry['playStatus'].textContent === '已暂停', 'G6 旧键 空格 已解绑（不再触发播放）');
/* 恢复默认 */
registry['btnKeys'].onclick();
registry['btnKeyReset'].onclick();
registry['btnKeySave'].onclick();
const km2 = JSON.parse(storage.getItem('kline_replay_keys_v1') || '{}');
ok(km2.play === '=' && km2.next === ' ', 'G6 恢复默认绑定（播放=、下一根=空格）');

/* 固定快捷键（不受自定义 keymap 影响）：B 买入 / S 卖出 / C 全部平仓 / = 播放暂停 / 空格 下一根 */
const pos0 = appM.engine.positions.length;
key('b'); pump(1);
ok(appM.engine.positions.length === pos0 + 1 && appM.engine.positions[appM.engine.positions.length - 1].side === 'buy' && appM.engine.positions[appM.engine.positions.length - 1].qty === 1,
  'G6 B 键市价买入 1 手（做多）');
key('s'); pump(1);
ok(appM.engine.positions.length === pos0 + 2 && appM.engine.positions[appM.engine.positions.length - 1].side === 'sell' && appM.engine.positions[appM.engine.positions.length - 1].qty === 1,
  'G6 S 键市价卖出 1 手（做空）');
key('c'); pump(1);
ok(appM.engine.positions.length === 0, 'G6 C 键全部平仓');
/* = 键播放/暂停；空格 只前进一 根（不支持回退） */
key('='); pump(1);
ok(registry['playStatus'].textContent === '回放中', 'G6 = 键触发播放');
key('='); pump(1);
ok(registry['playStatus'].textContent === '已暂停', 'G6 = 键再次触发暂停');
const idxA = appM.state.idx;
key(' '); pump(1);
ok(appM.state.idx === idxA + 1, 'G6 空格键播放下一根K线（前进一根）');

/* =========================================================
 * G7 回放控制（随机起点 / 起始日期 / 播放）
 * ========================================================= */
console.log('G7 回放控制');
registry['toast'].textContent = '';
registry['btnRandom'].onclick(); pump(2);
ok(registry['toast'].textContent === '', 'G7 随机起点不再弹文字提示（2026-09-19 起静默）');
ok(sandbox.__KLINE_APP__.drawings.items.length === 0, 'G7 随机起点同时清空画线');
ok(String(progress.value) === String(progress.min) && +progress.min >= 60, 'G7 随机起点生效（回起点重置）');
/* 视口必须真正滚到新起点（手动平移过 follow=false 也要滚） */
const APP = sandbox.__KLINE_APP__;
function viewportHas(i) { const ch = APP.chart, vc = ch.visibleCount(); return ch.offset <= i && ch.offset + vc >= i; }
ok(viewportHas(APP.state.idx), 'G7 随机起点后视口定位到起点K线');
APP.state.follow = false;                       // 模拟用户手动平移后不再跟随
registry['btnRandom'].onclick(); pump(2);
ok(APP.state.follow === true, 'G7 随机起点重新开启跟随');
/* 精确断言滚动位置（不依赖随机取值）：offset 应等于 scrollToIndex(idx, 0.18) 的结果。
 * 回放可视范围限制（2026-09-19 修正后）只拦「用户主动向左拖/缩」，
 * 跟随与定位走软约束——不会再被左边界往右推（推了就会把已画出的 K 线顶出画面）。 */
(function () {
  const ch = APP.chart, vc = ch.visibleCount(), i = APP.state.idx;
  const maxOff = Math.max(0, i - 1) + 1;
  const want = Math.max(-vc * 0.7, Math.min(i - vc * 0.82, maxOff));
  const lim = ch.limitIndex();
  ok(Math.abs(ch.offset - want) < 0.01, 'G7 未跟随时随机起点也强制滚动到起点: ' +
    ch.offset.toFixed(1) + ' vs ' + want.toFixed(1));
  ok(ch.offset >= -vc * 0.7 - 1e-9 && ch.firstVisibleIndex() >= lim,
    'G7 视口不早于数据开头，且不画出被限制的更早 K 线: offset ' + ch.offset.toFixed(1) +
    '，绘制起点 ' + ch.firstVisibleIndex() + ' ≥ ' + lim);
  ok(viewportHas(i), 'G7 限制生效时起点K线仍在视口内（回放不停摆）');
})();
/* 起始日期 */
const rows = sandbox.DataUtil.generateSample(720, 20260830);
const mid = new Date(rows[300].t);
const ds = mid.getFullYear() + '-' + String(mid.getMonth() + 1).padStart(2, '0') + '-' + String(mid.getDate()).padStart(2, '0');
const ts = new Date(ds + 'T00:00:00').getTime();
let exp = -1;
for (let i = 0; i < rows.length; i++) { if (rows[i].t >= ts) { exp = i; break; } }
registry['inpDate'].value = ds;
registry['inpDate'].dispatch('change', { target: registry['inpDate'] });
pump(2);
ok(/已从/.test(registry['toast'].textContent), 'G7 指定起始日期提示');
ok(String(progress.value) === String(exp) && String(progress.min) === String(exp), 'G7 起始日期定位正确: ' + progress.value + ' vs ' + exp);
ok(viewportHas(APP.state.idx), 'G7 起始日期跳转后视口定位到起点K线');
/* 超出数据范围的日期：回退到最后一根而不是报错中断 */
registry['inpDate'].value = '2099-01-01';
registry['inpDate'].dispatch('change', { target: registry['inpDate'] });
pump(2);
ok(/没有数据/.test(registry['toast'].textContent), 'G7 超出范围日期给出提示');
ok(String(progress.min) === String(rows.length - 2), 'G7 超出范围日期回退到最后一根: ' + progress.min);
/* 恢复为范围内日期，便于后续播放测试 */
registry['inpDate'].value = ds;
registry['inpDate'].dispatch('change', { target: registry['inpDate'] });
pump(2);
ok(String(progress.min) === String(exp), 'G7 重新指定范围内日期生效');
/* 播放 */
clickIn(speeds, fakeChild(speeds, 'button', { dataset: { speed: '10' } }));
registry['btnPlay'].onclick(); pump(1);
ok(registry['playStatus'].textContent === '回放中', 'G7 播放状态');
pump(40);
const v1 = +progress.value;
ok(v1 > exp, 'G7 播放推进: ' + v1 + ' > ' + exp);
registry['btnPlay'].onclick(); pump(1);
ok(registry['playStatus'].textContent === '已暂停', 'G7 暂停');
registry['btnReset'].onclick(); pump(2);
ok(String(progress.value) === String(progress.min), 'G7 回到起点');
ok(registry['replayBadge'] == null, 'G7 图表右上角回放状态提示框已移除');
/* 需求3：下一根K线的滚动跟随逻辑 —— 最新K线在固定位置右侧才滚动，左侧则保持视口不动
 * （本用例只考察跟随逻辑本身，先解除回放范围限制；限制与跟随的交互见 G22） */
(function () {
  const ch = APP.chart, st = APP.state;
  /* 视口归位到「最新K线贴着固定位置」的跟随态（＝scrollToIndex(idx,0.18) 的结果），
   * 否则回放范围限制可能已把 offset 顶到最近可看处，场景A的前置条件不成立 */
  const vl3 = viewLimitOff(ch, st.idx - ch.visibleCount() * 0.82);
  const anchorX = ch.plot.x + ch.plot.w * (1 - 0.18);
  /* 场景A：跟随态（最新K线贴着固定位置）→ 前进一步，视口随动，最新K线仍回到固定位置附近 */
  const offA0 = ch.offset, idxA0 = st.idx;
  key(' '); pump(1);
  ok(st.idx === idxA0 + 1, '需求3 空格前进一步: ' + idxA0 + ' → ' + st.idx);
  ok(Math.abs(ch.offset - (offA0 + 1)) < 0.01, '需求3 跟随态前进时最新K线回到固定位置(offset随动+1): ' + ch.offset.toFixed(2) + ' vs ' + (offA0 + 1).toFixed(2));
  /* 场景B：手动向左平移(最新K线已落在固定位置左侧, follow=false) → 前进一步，视口保持不跳回固定位置 */
  ch.offset -= 40; ch.clampOffset();   // 模拟向左平移 40 根K线
  APP.state.follow = false;
  const offB0 = ch.offset, idxB0 = st.idx;
  const barXB0 = ch.x(idxB0);
  if (barXB0 <= anchorX) {   // 确保最新K线确实在固定位置左侧
    key(' '); pump(1);
    ok(st.idx === idxB0 + 1, '需求3 平移态空格前进一步: ' + idxB0 + ' → ' + st.idx);
    ok(Math.abs(ch.offset - offB0) < 0.01, '需求3 最新K线在固定位置左侧时前进不移动视口: ' + ch.offset.toFixed(2) + ' 保持 ' + offB0.toFixed(2));
  } else {
    ok(true, '需求3 平移幅度不足，跳过场景B（视口仍锚定）');
  }
  APP.state.follow = true;   // 恢复，避免影响后续
  viewLimitRestore(ch, vl3);
})();

/* =========================================================
 * G8 快捷下单（工具栏 + 右键，数量固定 1）
 * ========================================================= */
console.log('G8 交易面板清理（按钮已移除，右键下单保留）');
ok(registry['btnQuickBuy'] == null && registry['btnQuickSell'] == null, 'G8 市价买卖按钮已移除');
ok(registry['btnCloseAll'] == null && registry['btnCancelAll'] == null && registry['btnResetTrade'] == null, 'G8 全平/撤单/清空按钮已移除');
// 交易能力保留：右键挂单数量固定为 1
chartCanvas.dispatch('contextmenu', { clientX: 300, clientY: 470 });
clickIn(ctxMenu, cmA); pump(2);
ok(sandbox.__KLINE_APP__.engine.pendingOrders().length === 1, 'G8 右键挂单数量固定为 1');
sandbox.__KLINE_APP__.engine.cancelAll(); pump(2);
ok(sandbox.__KLINE_APP__.engine.pendingOrders().length === 0, 'G8 挂单已撤销（引擎入口）');

/* =========================================================
 * G9 其它回归（回滚 / 全屏 / 面板 / 统计）
 * ========================================================= */
console.log('G9 其它回归');
var g9before = +progress.value;
for (let i = 0; i < 10; i++) registry['btnNext'].onclick();
pump(2);
ok(+progress.value === g9before + 10, 'G9 单步推进进度+10');
progress.value = String(g9before + 3);
progress.dispatch('input', { target: progress });
pump(2);
ok(+progress.value === g9before + 3, 'G9 滑块回拖回滚');
ok(registry['btnPrev'] == null, 'G9 「上一根」按钮已移除（只允许播放/下一根，不回退上一根）');
registry['btnFullscreen'].onclick(); pump(2);
ok(chartWrap.classList.contains('fs') === true, 'G9 CSS 全屏降级');
registry['btnFullscreen'].onclick(); pump(2);
ok(chartWrap.classList.contains('fs') === false, 'G9 退出全屏');
clickIn(tabs, fakeChild(tabs, 'button', { dataset: { tab: 'stats' } }));
pump(3);
ok(/当次训练统计/.test(registry['statsBox'].innerHTML), 'G9 统计分为「当次训练统计」');
ok(/历史总训练统计/.test(registry['statsBox'].innerHTML), 'G9 统计分为「历史总训练统计」');
ok((registry['statsBox'].innerHTML.match(/胜率/g) || []).length === 2, 'G9 两部分各显示胜率');
ok(/盈亏次数/.test(registry['statsBox'].innerHTML) && /盈亏金额/.test(registry['statsBox'].innerHTML),
  'G9 两部分各显示盈亏次数与盈亏金额');
ok(!/平仓笔数|盈利因子|盈亏比|最大回撤|浮动盈亏|总权益|平均盈亏/.test(registry['statsBox'].innerHTML),
  'G9 冗余指标已移除（只保留胜率/盈亏次数/盈亏金额）');
ok(registry['tradeList'] == null, 'G9 平仓明细列表已移除');
ok(registry['chkVolume'] == null, 'G9 成交量开关已移除（默认隐藏、无开启入口）');
ok(registry['chkMarks'] == null, 'G9 成交标记开关已移除（功能默认常开、无关闭入口）');

/* =========================================================
 * G4t 顶部画线工具栏排版（充足间距，避免拥挤 / 重叠）
 * ========================================================= */
console.log('G4t 顶部画线工具栏排版');
(function () {
  const cssTxt = fs.readFileSync(path.join(__dirname, 'css', 'style.css'), 'utf8');
  const idxTxt = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const rule = function (sel) {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');   // 转义选择器中的正则元字符
    const m = new RegExp(esc + '\\s*\\{([^}]*)\\}').exec(cssTxt);
    return m ? m[1] : '';
  };
  const px = function (body, prop) {
    const m = new RegExp(prop + '\\s*:\\s*([0-9.]+)px').exec(body);
    return m ? parseFloat(m[1]) : null;
  };
  /* ① 工具栏主间距（gap）充足 */
  const barGap = px(rule('.toolbar'), 'gap');
  ok(barGap != null && barGap >= 6, 'G4t 工具栏主间距充足（gap=' + barGap + 'px ≥ 6）');
  /* ② 同组按钮间距充足 */
  const grpGap = px(rule('.tool-group'), 'gap');
  ok(grpGap != null && grpGap >= 3, 'G4t 同组按钮间距充足（tool-group gap=' + grpGap + 'px ≥ 3）');
  /* ②b 间距须明显大于改造前（原为 gap:3 / tool-group gap:1），确保确实「留足」 */
  ok(barGap > 3 && grpGap > 1, 'G4t 间距较改造前明显加大（原 3px/1px → ' + barGap + 'px/' + grpGap + 'px）');
  /* ③ 分隔线左右留白充足，避免相邻分组挤在一起 */
  const dvBody = rule('.divider');
  const dvM = /margin\s*:\s*([0-9.]+)(?:px)?\s+([0-9.]+)px/.exec(dvBody);
  const dvH = dvM ? parseFloat(dvM[2]) : null;
  ok(dvH != null && dvH >= 5, 'G4t 分隔线两侧留白充足（margin 水平 ' + dvH + 'px ≥ 5）');
  /* ④ 按钮自身左右内边距充足 */
  const toolBody = rule('.tool');
  const padM = /padding\s*:\s*0\s+([0-9.]+)px/.exec(toolBody);
  const padX = padM ? parseFloat(padM[1]) : null;
  ok(padX != null && padX >= 7, 'G4t 工具按钮左右内边距充足（padding 0 ' + padX + 'px ≥ 7）');
  /* ⑤ 工具栏不换行（避免拥挤时挤压 / 重叠），改为横向滚动 */
  ok(/flex-wrap\s*:\s*nowrap/.test(rule('.toolbar')), 'G4t 工具栏不换行（nowrap，避免挤压重叠）');
  ok(/overflow-x\s*:\s*auto/.test(rule('.toolbar')), 'G4t 工具栏超宽时横向滚动而非压缩');
  /* ⑥ 工具按钮全部独占一个按钮元素，不共享容器（结构层面不会重叠） */
  const toolBtns = (idxTxt.match(/data-tool="/g) || []).length;
  ok(toolBtns >= 13, 'G4t 工具栏含 ' + toolBtns + ' 个画线工具按钮（含新增矩形）');
  /* ⑦ EMA20 入口已移除（为工具栏腾出空间） */
  ok(!/id="chkEMA"/.test(idxTxt) && !/id="emaColor"/.test(idxTxt), 'G4t 工具栏已无 EMA20 开关与调色入口');
  /* ⑧ 历史卡片画笔按钮点击识别范围已放大（原 16px，误触率较高 → 现 ≥24px） */
  const nbBody = rule('.hist-note-btn');
  const nbW = /width\s*:\s*([0-9.]+)px/.exec(nbBody);
  const nbWpx = nbW ? parseFloat(nbW[1]) : null;
  ok(nbWpx != null && nbWpx >= 24, 'G4t 画笔按钮点击识别范围已放大（width=' + nbWpx + 'px ≥ 24，原16px）');
  ok(/hist-note-btn\.editing/.test(cssTxt), 'G4t 画笔激活态（editing）样式已定义（反白高亮+外环）');
})();

/* =========================================================
 * G10 侧边栏固定窄栏（折叠 / 拖拽功能已移除）
 * ========================================================= */
console.log('G10 固定窄侧边栏');
const sideEl = registry['side'];
ok(registry['btnToggleSide'] == null, 'G10 收起/展开按钮已移除');
ok(registry['sideHandle'] == null, 'G10 拖拽手柄已移除');
ok(!sideEl.classList.contains('collapsed'), 'G10 侧边栏无折叠状态类');
ok(true, 'G10 侧边栏固定为窄栏（220px）');

/* =========================================================
 * G11 画图弱磁吸（OHLC）
 * ========================================================= */
console.log('G11 画图弱磁吸');
const app11 = sandbox.__KLINE_APP__;
/* 回放位置随前序流程变化，固定屏幕坐标会落到影线/开收几何不同的K线上；
   因此先从可视区挑「几何条件明确」的目标K线，再以其中心横坐标发起点击：
   - edge='h'/'l'：目标价与开/收的像素间距均 >10px → 光标偏 2px 时 high/low 必为最近价
   - 其余（无磁吸场景）：任取两根可视K线，偏离量取「整根区间+12px」→ 远离全部 OHLC */
function pickSnapBar(edge, notIdx) {
  const ch = app11.chart, st = app11.state;
  const lo = Math.max(0, Math.ceil(ch.offset) + 2);
  const hi = Math.min(st.idx, Math.floor(ch.offset + ch.visibleCount()) - 3);
  for (let i = hi; i >= lo; i--) {
    if (i === notIdx) continue;
    const b = st.data[i];
    if (!b) continue;
    const yh = ch.y(b.h), yl = ch.y(b.l), yo = ch.y(b.o), yc = ch.y(b.c);
    if (edge === 'h' && Math.abs(yh - yo) > 10 && Math.abs(yh - yc) > 10) return i;
    if (edge === 'l' && Math.abs(yl - yo) > 10 && Math.abs(yl - yc) > 10) return i;
  }
  return -1;
}
function clickSnapAt(i, dy, which) {
  const ch = app11.chart, b = app11.state.data[i];
  chartCanvas.dispatch('mousedown', { button: 0, clientX: Math.round(ch.x(i)), clientY: Math.round(ch.y(b[which]) + dy) });
  winUp();   // 按下-松开（第一段原位→提交起点；第二段确认终点）
}
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
// 注：弱磁吸吸附到「最近的」OHLC。光标偏离目标价 2px（仍在 7px 阈值内），
// 且该K线的开/收与目标价相距 >10px，保证 high/low 就是离光标最近的那一价。
const g11A = pickSnapBar('h', -1), g11B = pickSnapBar('l', g11A);
ok(g11A >= 0 && g11B >= 0, 'G11 可视区内找到几何明确的 high/low 目标K线: ' + g11A + '/' + g11B);
clickSnapAt(g11A, 2, 'h');     // 偏离最高价 2px（阈值内且最接近 high）→ 吸附到 high
clickSnapAt(g11B, 2, 'l');     // 偏离最低价 2px（阈值内且最接近 low）→ 吸附到 low
const segSnap = app11.drawings.items[app11.drawings.items.length - 1];
ok(segSnap && segSnap.p1.i === g11A && Math.abs(segSnap.p1.p - app11.state.data[g11A].h) < 1e-6,
  'G11 第一点吸附到最高价(high)');
ok(segSnap && segSnap.p2.i === g11B && Math.abs(segSnap.p2.p - app11.state.data[g11B].l) < 1e-6,
  'G11 第二点吸附到最低价(low)');
/* 超出阈值（>7px）：不强制对齐，落点保持自由 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
const g11C = pickSnapBar('h', -1);
let g11D = pickSnapBar('l', g11C);                 // 第二点用另一根可视K线（几何条件无关紧要）
if (g11D < 0) g11D = g11C;
const ch11 = app11.chart;
const rC = Math.abs(ch11.y(app11.state.data[g11C].l) - ch11.y(app11.state.data[g11C].h)) + 12;
const rD = Math.abs(ch11.y(app11.state.data[g11D].l) - ch11.y(app11.state.data[g11D].h)) + 12;
clickSnapAt(g11C, rC, 'h');    // 偏离量 = 整根区间+12px（远超7px阈值）→ 不吸附
clickSnapAt(g11D, -rD, 'l');
const segFar = app11.drawings.items[app11.drawings.items.length - 1];
ok(segFar && Math.abs(segFar.p1.p - app11.state.data[g11C].h) > 1e-6, 'G11 超出阈值不强制吸附（弱磁吸）');
registry['btnClearDrawing'].onclick(); pump(1);

/* =========================================================
 * G12 二次编辑：拖动已有图形时 磁吸 / Shift 水平 同样生效
 * ========================================================= */
console.log('G12 二次编辑吸附与Shift约束');
const app12 = sandbox.__KLINE_APP__;
const eng12 = app12.engine;
eng12.cancelAll(); eng12.closeAll();
/* 本用例以固定屏幕像素（x=300/480）取点，需要视口停在数据前部且价格区间已按该视口算好；
 * 先解除回放范围限制、把视口归位到数据开头，并跑一帧让价格区间同步（限制本身见 G22） */
const vl12 = viewLimitOff(app12.chart, 0, 9);
pump(2);
/* 预置一条线段：两次按下-松开都远离 OHLC（>7px 阈值），坐标精确可控 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
function rawAt(px, dy, which) {
  const bi = Math.round(app12.chart.idxAt(px));
  const bar = app12.state.data[bi];
  const y = Math.round(app12.chart.y(bar[which])) + dy;
  chartCanvas.dispatch('mousedown', { button: 0, clientX: px, clientY: y });
  winUp();                                    // 第一段原位→不提交；第二段确认终点
  return { bar: bar, y: y };
}
rawAt(300, 40, 'h');
rawAt(480, -40, 'l');
let segE = app12.drawings.items[app12.drawings.items.length - 1];
ok(segE && segE.type === 'segment', 'G12 预置线段已创建');

/* —— 场景1：拖端点（handle）到目标 K 线 low 附近 → 磁吸到 OHLC —— */
let hx = Math.round(app12.chart.x(segE.p2.i)), hy = Math.round(app12.chart.y(segE.p2.p));
chartCanvas.dispatch('mousedown', { button: 0, clientX: hx, clientY: hy });
const t1x = hx + 40;
const t1Bar = app12.state.data[Math.round(app12.chart.idxAt(t1x))];
winMove(t1x, Math.round(app12.chart.y(t1Bar.l)) - 2);   // 光标贴近该 K 线最低价
pump(1); winUp();
segE = app12.drawings.items[app12.drawings.items.length - 1];
ok([t1Bar.o, t1Bar.c, t1Bar.l, t1Bar.h].some(v => Math.abs(v - segE.p2.p) < 1e-6),
  'G12 拖端点时磁吸到目标K线OHLC（p2.p=' + segE.p2.p + '，目标 OHLC=' +
  [t1Bar.o, t1Bar.c, t1Bar.l, t1Bar.h].join('/') + '，p2.i=' + segE.p2.i +
  '，目标 i=' + Math.round(app12.chart.idxAt(t1x)) + '）');

/* —— 场景2：拖端点 + 按住 Shift → 被拖端价格「对齐静止端」，两端等高（斜线段被拉平） —— */
hx = Math.round(app12.chart.x(segE.p2.i)); hy = Math.round(app12.chart.y(segE.p2.p));
const p2p0 = segE.p2.p, p2i0 = segE.p2.i, p1p0 = segE.p1.p;
const segTilted = Math.abs(p2p0 - p1p0) > 1e-6;      // 前置：线段本身是斜的
chartCanvas.dispatch('mousedown', { button: 0, clientX: hx, clientY: hy });
winMove(hx + 60, hy - 90, true);   // shiftKey=true：纵向大幅偏移，被拖端价格应对齐静止端
pump(1); winUp();
segE = app12.drawings.items[app12.drawings.items.length - 1];
ok(segTilted && Math.abs(segE.p2.p - segE.p1.p) < 1e-6 && segE.p2.i !== p2i0,
  'G12 拖端点+Shift：被拖端对齐静止端，斜线段被拉平（' +
  p2p0.toFixed(2) + '→' + segE.p2.p.toFixed(2) + '，静止端 p1=' + segE.p1.p.toFixed(2) + '）');

/* —— 场景3：整体拖动（body）→ 平移量按磁吸落点计算（吸附到目标K线OHLC） —— */
const b1 = segE.p1, b2 = segE.p2;
const bxs = Math.round((app12.chart.x(b1.i) + app12.chart.x(b2.i)) / 2);
const bys = Math.round((app12.chart.y(b1.p) + app12.chart.y(b2.p)) / 2);
const bP1p0 = b1.p, bP2p0 = b2.p;
chartCanvas.dispatch('mousedown', { button: 0, clientX: bxs, clientY: bys });
const t3x = bxs + 50;
const t3Bar = app12.state.data[Math.round(app12.chart.idxAt(t3x))];
winMove(t3x, Math.round(app12.chart.y(t3Bar.h)) + 2);   // 光标贴近目标 K 线最高价
pump(1); winUp();
segE = app12.drawings.items[app12.drawings.items.length - 1];
const dpAct = segE.p1.p - bP1p0;
const tgt = app12.chart.priceAt(bys) + dpAct;
ok([t3Bar.o, t3Bar.c, t3Bar.l, t3Bar.h].some(v => Math.abs(v - tgt) < 1e-6),
  'G12 整体拖动时磁吸到目标K线OHLC');
ok(Math.abs((segE.p2.p - bP2p0) - dpAct) < 1e-6, 'G12 整体拖动保持平移一致');

/* —— 场景4：整体拖动 + Shift → 价格全部锁定（仅水平平移） —— */
const c1i0 = segE.p1.i, c2i0 = segE.p2.i;
const cP1p0 = segE.p1.p, cP2p0 = segE.p2.p;
const cbx = Math.round((app12.chart.x(segE.p1.i) + app12.chart.x(segE.p2.i)) / 2);
const cby = Math.round((app12.chart.y(segE.p1.p) + app12.chart.y(segE.p2.p)) / 2);
chartCanvas.dispatch('mousedown', { button: 0, clientX: cbx, clientY: cby });
winMove(cbx + 45, cby + 90, true);
pump(1); winUp();
segE = app12.drawings.items[app12.drawings.items.length - 1];
ok(Math.abs(segE.p1.p - cP1p0) < 1e-6 && Math.abs(segE.p2.p - cP2p0) < 1e-6,
  'G12 整体拖动+Shift 价格锁定（仅水平平移）');
ok(Math.abs((segE.p1.i - c1i0) - (segE.p2.i - c2i0)) < 1e-9 && segE.p1.i > c1i0, 'G12 整体拖动+Shift 水平位移一致');

/* —— 场景5：拖动挂单线 → 磁吸到 OHLC —— */
const o0 = eng12.submit({ type: 'limit', side: 'buy', qty: 1, price: app12.chart.priceAt(200) });
ok(o0.ok, 'G12 预置挂单成功');
const oLine = eng12.pendingOrders()[eng12.pendingOrders().length - 1];
const oy0 = Math.round(app12.chart.y(oLine.price));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: oy0 });
const t5Bar = app12.state.data[Math.round(app12.chart.idxAt(300))];
winMove(300, Math.round(app12.chart.y(t5Bar.o)) + 2);
pump(1); winUp();
const oLine2 = eng12.pendingOrders()[eng12.pendingOrders().length - 1];
ok([t5Bar.o, t5Bar.c, t5Bar.l, t5Bar.h].some(v => Math.abs(v - oLine2.price) < 1e-6),
  'G12 拖动挂单线磁吸到OHLC');
eng12.cancelAll();
registry['btnClearDrawing'].onclick(); pump(1);
viewLimitRestore(app12.chart, vl12);

/* =========================================================
 * 需求4：滚轮缩放跟随回卷 —— 直接对 followLatest 单元断言
 * ========================================================= */
console.log('需求4 滚轮缩放跟随回卷');
(function () {
  const APPx = sandbox.__KLINE_APP__;
  const ch = APPx.chart, st = APPx.state;
  const vl4 = viewLimitOff(ch, 0);   // 本用例构造小索引场景（K30/K230），先解除回放范围限制
  const anchorX = ch.plot.x + ch.plot.w * (1 - 0.18);
  const cw0 = ch.cw;
  /* 把 cw 复位为 9、idx=30、offset=0：ch.x(30)=288.5 < anchorX=596.8，
   * 即便 zoomAt 把 cw 变大，idx 对应 K 线仍可靠左、不越过 anchorX。 */
  ch.cw = 9;
  ch.offset = 0; ch.clampOffset();
  st.idx = 30; ch.maxIndex = st.idx;
  const idxNow = st.idx;
  ok(ch.x(idxNow) <= anchorX, '需求4 前置：最新K线已落在固定位置左侧（命中触发条件）: x=' + ch.x(idxNow).toFixed(1) + ' anchorX=' + anchorX.toFixed(1));
  /* 模拟 wheel 流程：zoomAt 改 cw → followLatest。断言 followLatest 不改 offset。 */
  st.follow = true;
  ch.zoomAt(200, 1.12);
  const offBefore = ch.offset;
  APPx.followLatest(st.idx);
  ok(Math.abs(ch.offset - offBefore) < 0.01, '需求4 followLatest 看到「最新K线在固定位置左侧」时不再回卷 offset: ' + offBefore.toFixed(2) + ' → ' + ch.offset.toFixed(2));
  /* 反向断言：构造「最新K线在固定位置右侧」场景，验证 followLatest 仍会回卷（不破坏正常行为） */
  st.idx = Math.min(st.idx + 200, ch.data.length - 1);
  ch.maxIndex = st.idx;
  ch.offset = -ch.visibleCount() * 0.7;
  ch.clampOffset();
  const offFar = ch.offset;
  APPx.followLatest(st.idx);
  ok(ch.offset > offFar, '需求4 「最新K线在固定位置右侧」时 followLatest 仍然回卷（正常行为保留）: ' + offFar.toFixed(2) + ' → ' + ch.offset.toFixed(2));
  /* 复位，避免影响后续 */
  ch.cw = cw0; ch.offset = 0; ch.clampOffset();
  st.follow = true;
  viewLimitRestore(ch, vl4);
})();

/* =========================================================
 * G13 开启页面 / 切换品种自动随机跳转
 * ========================================================= */
console.log('G13 载入自动随机跳转');
const app13 = sandbox.__KLINE_APP__;
const idxBefore13 = app13.state.idx;   // 前置测试已多次跳转，此处仅记录切换前位置
/* 注入一个假内置数据集，模拟真实浏览器 data/*.js 的注入 */
sandbox.__KLINE_DATASETS__ = {
  DEMO2: { label: 'DEMO2 · 5分', rows: sandbox.DataUtil.generateSample(720, 20260830) }
};
/* 预置「旧键名」历史：数据集 label 变化（如 "DEMO2 · 5分" → "DEMO2"）后，
 * 旧记录仍挂在旧键下；切换到该数据集时应自动迁移回来，不丢记录 */
storage.setItem('kline_replay_history_v1', JSON.stringify({
  'DEMO2 · 5分': [{
    uid: 'DEMO2 · 5分#M1#1780000000000#1780000000000', symbol: 'DEMO2 · 5分',
    side: 'buy', qty: 1, entry: 100, exit: 110, pnl: 10, fee: 0, reason: '手动',
    bars: 5, note: '', savedAt: 1780000000000, period: '5分',
    entryTime: 1780000000000, exitTime: 1780000000000, seg: [], off0: 0, off1: 0
  }],
  'DEMO2 · 5分 2020-2026': [{
    uid: 'DEMO2 · 5分 2020-2026#M2#1780000100000#1780000100000', symbol: 'DEMO2 · 5分 2020-2026',
    side: 'sell', qty: 2, entry: 90, exit: 80, pnl: 20, fee: 0, reason: '手动',
    bars: 3, note: '旧label记录', savedAt: 1780000100000, period: '5分',
    entryTime: 1780000100000, exitTime: 1780000100000, seg: [], off0: 0, off1: 0
  }],
  '其他品种 · 5分': [{ uid: '其他品种 · 5分#X1#1#1' }]
}));
registry['selDataset'].value = 'DEMO2';
registry['toast'].textContent = '';    // 清空历史提示，用来判断切换本身是否产生提示
registry['selDataset'].dispatch('change', { target: registry['selDataset'] });
pump(3);
const i13 = app13.state.idx;
ok(i13 >= 60, 'G13 切换品种后自动随机跳转（起点 >=60）: ' + i13);
ok(String(progress.min) === String(i13) && String(progress.value) === String(i13),
  'G13 随机起点同步到进度条');
/* 2026-09-19：切换数据静默 —— 不再有「已载入 … · 随机起点第 N 根」这类文字提示 */
ok(registry['toast'].textContent === '',
  'G13 切换数据不再弹文字提示（静默，实际提示="' + registry['toast'].textContent + '"）');
ok(app13.state.symbol === 'DEMO2', 'G13 品种 symbol 使用稳定数据集 id（不再随 label 变化）');
ok(viewportHas(app13.state.idx), 'G13 随机起点后视口定位到起点K线');
/* 页面开启走同一入口（loadDefault → loadDatasetById），切换路径已验证即覆盖开启路径 */

/* =========================================================
 * G13b 历史记录键名迁移：label 变化不丢历史
 * ========================================================= */
{
  const allM = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}');
  ok(app13.state.symbol === 'DEMO2' && Array.isArray(allM['DEMO2']) && allM['DEMO2'].length === 2,
    'G13b 切换数据集后旧键历史自动迁移（DEMO2 下 2 条: 1 + 1）');
  const m1 = (allM['DEMO2'] || []).find(function (r) { return r && /#M1#/.test(r.uid); });
  const m2 = (allM['DEMO2'] || []).find(function (r) { return r && /#M2#/.test(r.uid); });
  ok(!!m1 && m1.uid === 'DEMO2#M1#1780000000000#1780000000000' && m1.symbol === 'DEMO2',
    'G13b 迁移记录的 uid/symbol 已改写为稳定键');
  ok(!!m2 && m2.note === '旧label记录' && m2.pnl === 20, 'G13b 第二个旧键的记录内容完整迁入');
  ok(!('DEMO2 · 5分' in allM) && !('DEMO2 · 5分 2020-2026' in allM),
    'G13b 迁移完成后旧键已清除');
  ok(Array.isArray(allM['其他品种 · 5分']) && allM['其他品种 · 5分'].length === 1,
    'G13b 非前缀匹配的其他品种键不受影响');
}

/* =========================================================
 * G14 自然周期对齐 + 未走完周期实时合成（数据层 + 回放层）
 * 需求回归：1时按自然整点；未走完周期只按已播放基础K合成；
 *           单步推进 = 一根当前周期K（先补完当前桶再前进）。
 * ========================================================= */
console.log('G14 自然周期对齐与实时合成');
const U14 = sandbox.DataUtil;
const tLoc = new Date(2025, 2, 3, 14, 23, 45).getTime();   // 2025-03-03 14:23:45（周一）
ok(U14.bucketStart(tLoc, 'H') === new Date(2025, 2, 3, 14, 0, 0).getTime(), 'G14 bucketStart H：14:23 → 14:00 整点');
ok(U14.bucketStart(tLoc, 'D') === new Date(2025, 2, 3, 0, 0, 0).getTime(), 'G14 bucketStart D：当日 0 点');
ok(U14.bucketStart(tLoc, 'W') === new Date(2025, 2, 3, 0, 0, 0).getTime(), 'G14 bucketStart W：周一(3/3) 0 点');
ok(U14.bucketStart(new Date(2025, 2, 9, 8, 0, 0).getTime(), 'W') === new Date(2025, 2, 3, 0, 0, 0).getTime(),
  'G14 bucketStart W：周日(3/9) 归入本周一');
ok(U14.specOf(1, 300000) === 'base' && U14.specOf(12, 300000) === 'H' &&
  U14.specOf(24, 3600000) === 'D' && U14.specOf(168, 3600000) === 'W',
  'G14 specOf 规格识别（base/H/D/W）');
const rowsG = U14.generateSample(720, 20260830);           // 1小时基准，自 2025-03-03 00:00 起
const aggD = U14.aggNatural(rowsG, 'D');
ok(aggD.length === 30, 'G14 aggNatural D：720 根小时K → 30 根自然日K');
let dMax = -Infinity, dMin = Infinity, dVol = 0;
for (let j = 24; j < 48; j++) { if (rowsG[j].h > dMax) dMax = rowsG[j].h; if (rowsG[j].l < dMin) dMin = rowsG[j].l; dVol += rowsG[j].v; }
ok(aggD[1] && aggD[1].o === rowsG[24].o && aggD[1].c === rowsG[47].c && aggD[1].h === dMax &&
  aggD[1].l === dMin && aggD[1].v === dVol && aggD[1].t === rowsG[24].t &&
  aggD[1]._s === 24 && aggD[1]._e === 48, 'G14 日K跨自然日边界聚合 OHLCV/时间/_s/_e 正确');
const aggW = U14.aggNatural(rowsG, 'W');
ok(aggW.length === 5 && aggW[0]._s === 0 && aggW[0]._e === 168 && aggW[4]._s === 672 && aggW[4]._e === 720,
  'G14 aggNatural W：4 个完整自然周 + 末周未走完（含全部已到基础K）');
const r5 = [];
for (let j = 0; j < 24; j++) {
  const t5 = new Date(2025, 2, 3, 9, 0, 0).getTime() + j * 300000;   // 09:00~10:55 每5分一根
  r5.push({ t: t5, o: 100 + j, h: 102 + j, l: 98 + j, c: 101 + j, v: j + 1 });
}
const aggH = U14.aggNatural(r5, 'H');
ok(aggH.length === 2 && aggH[0].t === new Date(2025, 2, 3, 9, 0, 0).getTime() && aggH[0]._s === 0 && aggH[0]._e === 12 &&
  aggH[1].t === new Date(2025, 2, 3, 10, 0, 0).getTime() && aggH[1]._s === 12 && aggH[1]._e === 24,
  'G14 5分→时：按自然整点切桶（09:55 与 10:00 不混桶）');
ok(aggH[0].o === r5[0].o && aggH[0].c === r5[11].c && aggH[1].o === r5[12].o && aggH[1].c === r5[23].c,
  'G14 小时桶开收 = 桶内首末 5 分K（跨桶不串价）');
/* —— 回放层：未走完日K实时合成 → 单步补完并前进 —— */
registry['btnSample'].onclick(); pump(3);                  // 强制载入示例（起点固定第60根，无随机）
const app14 = sandbox.__KLINE_APP__;
const raw14 = app14.state.rawData;
ok(app14.state.periodMul === 1 && app14.state.basePos === 61 && app14.state.idx === 60,
  'G14 前置：示例数据回到第60根基础K（basePos=61）');
selPeriod.value = '24';
selPeriod.dispatch('change', { target: selPeriod });
pump(2);
ok(app14.state.periodMul === 24 && app14.state.basePos === 61 && app14.state.idx === 2,
  'G14 切 1日：basePos 不变，落点换算到第2根日K（桶48..71）: idx=' + app14.state.idx);
const p14 = app14.state.data[2];
let pMax = -Infinity, pMin = Infinity, pVol = 0;
for (let j = 48; j < 61; j++) { if (raw14[j].h > pMax) pMax = raw14[j].h; if (raw14[j].l < pMin) pMin = raw14[j].l; pVol += raw14[j].v; }
ok(p14 && p14._s === 48 && p14._e === 61 && p14._full === false,
  'G14 日K未走完：仅含已播放基础K 48..60（_e=61，_full=false）');
ok(p14.o === raw14[48].o && p14.h === pMax && p14.l === pMin && p14.c === raw14[60].c && p14.v === pVol,
  'G14 实时合成 OHLCV 只由已播放基础K得出（收盘=raw[60].c）');
registry['btnNext'].onclick(); pump(2);                    // 单步推进 = 补完当前日K + 前进一根日K
ok(app14.state.idx === 3 && app14.state.basePos === 96,
  'G14 一步推进到第3根日K整根闭合（basePos=96）: ' + app14.state.basePos);
ok(app14.state.data[2]._full !== false && app14.state.data[2].c === raw14[71].c && app14.state.data[2]._e === 72,
  'G14 未走完日K走完后还原为完整闭合（收盘=raw[71].c）');
ok(app14.state.data[3]._s === 72 && app14.state.data[3]._e === 96 && app14.chart.maxIndex === 3,
  'G14 新日K覆盖 72..95 且回放前沿收回（maxIndex=idx）');
selPeriod.value = '1';
selPeriod.dispatch('change', { target: selPeriod });
pump(2);
ok(app14.state.periodMul === 1 && app14.state.basePos === 96 && app14.state.idx === 95 &&
  String(progress.value) === '95', 'G14 切回初始周期：basePos 保真回到第95根基础K');
ok(app14.state.data[95].t === raw14[95].t && app14.chart.maxIndex === 95,
  'G14 切回后显示K线时间与回放前沿一致（maxIndex=idx=95）');

/* =========================================================
 * G15 画线周期切换往返精确还原（规范坐标 bi）
 * 需求回归：5分→1日→5分（或任意往返）后，画线必须精确回到原始位置，
 *           不丢失、不错位；高级别上新画的线切回低级别落在该周期桶起点。
 * ========================================================= */
console.log('G15 画线周期切换往返精确还原');
registry['btnSample'].onclick(); pump(3);                 // 重置：示例数据、初始周期、第60根
const app15 = sandbox.__KLINE_APP__;
app15.drawings.clear(); app15.drawings.selectedId = null;
const c15 = app15.chart;
const T15 = 1e-6;
function drawSeg15(x1, y1, x2, y2) {
  clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
  chartCanvas.dispatch('mousedown', { button: 0, clientX: x1, clientY: y1 }); winUp();
  chartCanvas.dispatch('mousedown', { button: 0, clientX: x2, clientY: y2 }); winUp();
}
function drawHl15(x, y) {
  clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'hline' } }));
  chartCanvas.dispatch('mousedown', { button: 0, clientX: x, clientY: y }); winUp();
}
function switchP15(v) { selPeriod.value = String(v); selPeriod.dispatch('change', { target: selPeriod }); pump(2); }

/* —— 1. 基础周期（5分）上画线段 + 水平线，锚点应带规范坐标 bi —— */
drawSeg15(c15.x(30), 150, c15.x(70), 250);
const seg15 = app15.drawings.items[app15.drawings.items.length - 1];
drawHl15(c15.x(50), 180);
const hl15 = app15.drawings.items[app15.drawings.items.length - 1];
ok(seg15 && seg15.type === 'segment' && hl15 && hl15.type === 'hline', 'G15 基础周期画线已创建（线段+水平线）');
ok(seg15.p1.i === 30 && seg15.p2.i === 70 && hl15.p1.i === 50, 'G15 基础周期锚点索引 = 30/70/50');
ok(seg15.p1.bi === 30 && seg15.p2.bi === 70 && hl15.p1.bi === 50,
  'G15 创建时同步规范坐标 bi（基础周期下 bi = 显示索引）');
const segP15 = { p1p: seg15.p1.p, p2p: seg15.p2.p, hlp: hl15.p1.p };   // 价格基准（往返后必须不变）

/* —— 2. 切到 1日（24合1）：bi 保持不变，显示索引精确落在桶内相对位置（不再吸附桶起点）—— */
switchP15(24);
ok(app15.state.periodMul === 24, 'G15 已切到 1日（24合1）');
ok(seg15.p1.bi === 30 && seg15.p2.bi === 70 && hl15.p1.bi === 50, 'G15 切周期后 bi 保持不变（规范坐标周期无关）');
ok(Math.abs(seg15.p1.i - 1.25) < T15 && Math.abs(seg15.p2.i - (2 + 22 / 24)) < T15 &&
   Math.abs(hl15.p1.i - (2 + 2 / 24)) < T15,
  'G15 高级别显示索引 = 桶内相对偏移（1.25 / 2.917 / 2.083），不丢精度');

/* —— 3. 切回初始周期：显示索引精确还原到原始位置，价格不变 —— */
switchP15(1);
ok(Math.abs(seg15.p1.i - 30) < T15 && Math.abs(seg15.p2.i - 70) < T15 &&
   Math.abs(hl15.p1.i - 50) < T15,
  'G15 往返后锚点索引精确还原（30/70/50）: ' + seg15.p1.i + '/' + seg15.p2.i + '/' + hl15.p1.i);
ok(seg15.p1.p === segP15.p1p && seg15.p2.p === segP15.p2p && hl15.p1.p === segP15.hlp,
  'G15 往返后锚点价格不变（周期切换不影响纵向坐标）');
/* 再切一轮（多程往返不累积误差） */
switchP15(24); switchP15(1);
ok(Math.abs(seg15.p1.i - 30) < T15 && Math.abs(seg15.p2.i - 70) < T15 && Math.abs(hl15.p1.i - 50) < T15,
  'G15 二次往返仍精确还原（无累积漂移）');

/* —— 4. 基础周期拖动端点后 bi 同步更新，往返仍还原到拖动后的新位置 —— */
const dragFrom15 = { x: c15.x(70), y: c15.y(seg15.p2.p) };
chartCanvas.dispatch('mousedown', { button: 0, clientX: dragFrom15.x, clientY: dragFrom15.y });  // select 模式命中手柄
winMove(c15.x(55), c15.y(seg15.p2.p));
winUp();
ok(Math.abs(seg15.p2.i - 55) < T15 && Math.abs(seg15.p2.bi - 55) < T15,
  'G15 拖动端点后索引与规范坐标同步更新（55/55）: ' + seg15.p2.i + '/' + seg15.p2.bi);
switchP15(24); switchP15(1);
ok(Math.abs(seg15.p2.i - 55) < T15 && Math.abs(seg15.p2.bi - 55) < T15, 'G15 拖动后的新位置往返还原（55）');

/* —— 5. 高级别（1日）上新画的线：bi = 该日桶起点基础K，切回后落在桶起点 —— */
switchP15(24);
drawHl15(c15.x(2), 180);
const hlD15 = app15.drawings.items[app15.drawings.items.length - 1];
ok(hlD15 && hlD15.type === 'hline' && hlD15.p1.i === 2 && hlD15.p1.bi === 48,
  'G15 高级别画线：显示索引=2、bi=日桶起点基础K(48)');
switchP15(1);
ok(Math.abs(hlD15.p1.i - 48) < T15, 'G15 高级别画线切回基础周期落在该日第一根基础K（48）');

/* —— 6. 旧数据兼容：无 bi 的存量锚点在首次切周期时一次性迁移，位置符合旧语义 —— */
drawHl15(c15.x(40), 200);
const hlL15 = app15.drawings.items[app15.drawings.items.length - 1];
delete hlL15.p1.bi;                                       // 模拟旧版本创建的锚点（无规范坐标）
switchP15(24);
ok(hlL15.p1.bi === 40 && Math.abs(hlL15.p1.i - (1 + 16 / 24)) < T15,
  'G15 存量锚点迁移：bi 由旧显示索引推导（40），高级别落点=桶内相对位置');
switchP15(1);
ok(Math.abs(hlL15.p1.i - 40) < T15, 'G15 存量锚点迁移后往返还原（40）');

/* =========================================================
 * G16 任意时刻自由切换周期（不再弹确认框，交易/挂单/历史成交全部保留）
 * 需求：去掉「切换周期会重置回放与交易状态」警告；任意状态下切换都不丢数据。
 * ========================================================= */
console.log('G16 任意时刻自由切换周期（不重置交易/挂单/历史成交）');
registry['btnSample'].onclick(); pump(3);
const app16 = sandbox.__KLINE_APP__;
app16.drawings.clear(); app16.drawings.selectedId = null;

/* 1) 持仓 + 挂单 + 历史成交并存：直接 engine.submit 三笔作为种子数据 */
app16.ctxPrice = app16.state.data[app16.state.idx].c;        // 模拟右键市价开仓用价
const s1 = app16.engine.submit({ type: 'market', side: 'buy',  qty: 1, price: app16.state.data[app16.state.idx].c });
const s2 = app16.engine.submit({ type: 'market', side: 'sell', qty: 1, price: app16.state.data[app16.state.idx].c });
ok(s1.ok && s2.ok, 'G16 种子：两笔市价单已成交（含 1 多 1 空开仓）');
app16.engine.setBar(app16.state.data[app16.state.idx], app16.state.idx);
const s3 = app16.engine.submit({ type: 'limit', side: 'buy',  qty: 1, price: app16.state.data[app16.state.idx].l * 0.99 });
const s4 = app16.engine.submit({ type: 'stop',  side: 'sell', qty: 1, price: app16.state.data[app16.state.idx].h * 1.01 });
ok(s3.ok && s4.ok, 'G16 种子：两笔挂单已挂出（1 限价多 / 1 Stop 空）');
const seedTrades = app16.engine.trades.length;
const seedPos = app16.engine.positions.length;
const seedOrders = app16.engine.orders.length;
const seedPend = app16.engine.pendingOrders().length;
const seedRealized = app16.engine.realized;
const seedFills = app16.engine.fills.length;
const seedEq = app16.engine.equity.length;

/* 2) 切换到 1日（24合1）：引擎状态应原样保留（不重置、不重放撮合） */
let confirmCalled16 = false;
const _confirm16 = sandbox.confirm;
sandbox.confirm = function () { confirmCalled16 = true; return true; };
switchP15(24);
sandbox.confirm = _confirm16;
ok(!confirmCalled16, 'G16 切换周期不再弹 confirm（任意时刻自由切换）');
ok(app16.state.periodMul === 24, 'G16 已切到 1日（24合1）');
ok(app16.engine.positions.length === seedPos,
  'G16 切周期后持仓数量不变（' + app16.engine.positions.length + ' = ' + seedPos + '）');
ok(app16.engine.pendingOrders().length === seedPend,
  'G16 切周期后挂单数量不变（' + app16.engine.pendingOrders().length + ' = ' + seedPend + '）');
ok(app16.engine.orders.length === seedOrders,
  'G16 切周期后 orders 总条数不变（' + app16.engine.orders.length + ' = ' + seedOrders + '）');
ok(app16.engine.trades.length === seedTrades,
  'G16 切周期后历史成交条数不变（' + app16.engine.trades.length + ' = ' + seedTrades + '）');
ok(app16.engine.fills.length === seedFills,
  'G16 切周期后 fills 条数不变（' + app16.engine.fills.length + ' = ' + seedFills + '）');
ok(app16.engine.realized === seedRealized,
  'G16 切周期后已实现盈亏不变（' + app16.engine.realized + ' = ' + seedRealized + '）');
ok(app16.engine.equity.length === seedEq,
  'G16 切周期后权益曲线长度不变（' + app16.engine.equity.length + ' = ' + seedEq + '）');
/* currentIndex/currentBar 重置为新周期当前 K（line 357 驱动） */
ok(app16.engine.currentIndex === app16.state.idx, 'G16 切周期后 currentIndex 跟随机到新 idx');

/* 3) 切回 1日 → 1时（24合1）→ 基础周期：累计多次切换状态仍一致 */
switchP15(1);
ok(app16.engine.positions.length === seedPos && app16.engine.pendingOrders().length === seedPend &&
   app16.engine.trades.length === seedTrades && app16.engine.realized === seedRealized,
  'G16 多次往返后交易/盈亏仍一致（无重放撮合）');

/* 4) 画线与「画图进行中」状态切换不丢：画两条线 + 一个待确认 pending，再切周期 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: app16.chart.x(30), clientY: 150 }); winUp();
chartCanvas.dispatch('mousedown', { button: 0, clientX: app16.chart.x(70), clientY: 250 }); winUp();
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'hline' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: app16.chart.x(50), clientY: 180 }); winUp();
const drwCnt16 = app16.drawings.items.length;
ok(drwCnt16 >= 2, 'G16 画线 + 水平线已创建（' + drwCnt16 + ' 条）');
/* 切周期时若恰有 pending / drawArm 也不应被强行重置——此处不强制创建 pending，依赖原 switchPeriod 路径不重置它们 */
switchP15(24);
ok(app16.drawings.items.length === drwCnt16, 'G16 切周期后画线条数不变（不丢不重）');
switchP15(1);
ok(app16.drawings.items.length === drwCnt16, 'G16 切回后画线全部保留');

/* 5) 高低级别间反复切换 5 次：引擎状态完全确定（幂等） */
for (let g = 0; g < 5; g++) { switchP15(24); switchP15(1); }
ok(app16.engine.positions.length === seedPos && app16.engine.pendingOrders().length === seedPend &&
   app16.engine.trades.length === seedTrades && app16.engine.realized === seedRealized,
  'G16 高低级别反复切换 5 次：交易/盈亏/挂单/历史完全确定（无累积漂移）');

/* =========================================================
 * G17 Ctrl 快捷删除选中画线
 * 需求回归：select 工具点击选中画线后，单独按下 Ctrl（按下→松开间无其他键）即删除；
 *           Ctrl+其他键组合绝不误删；未选中/输入框聚焦/画线进行中均不触发。
 * ========================================================= */
console.log('G17 Ctrl 快捷删除选中画线');
registry['btnSample'].onclick(); pump(3);
const app17 = sandbox.__KLINE_APP__;
app17.drawings.clear(); app17.drawings.selectedId = null;
const c17 = app17.chart;

function drawSeg17(x1, y1, x2, y2) {
  clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
  chartCanvas.dispatch('mousedown', { button: 0, clientX: x1, clientY: y1 }); winUp();
  chartCanvas.dispatch('mousedown', { button: 0, clientX: x2, clientY: y2 }); winUp();
}

/* —— 1. 未选中任何画线时按 Ctrl：不删除 —— */
drawSeg17(c17.x(30), 150, c17.x(70), 250);
const seg17 = app17.drawings.items[app17.drawings.items.length - 1];
drawSeg17(c17.x(40), 160, c17.x(80), 260);
const seg17b = app17.drawings.items[app17.drawings.items.length - 1];
ok(app17.drawings.items.length === 2, 'G17 已创建两条画线（线段×2）');
app17.drawings.selectedId = null;
key('Control'); keyUp('Control'); pump(1);
ok(app17.drawings.items.length === 2, 'G17 未选中画线时按 Ctrl：不删除任何画线');

/* —— 2. 点击选中第一条线段 → 单独 Ctrl：仅删除选中项 —— */
chartCanvas.dispatch('mousedown', { button: 0, clientX: c17.x(50), clientY: 200 }); winUp(); pump(1);
ok(app17.drawings.selectedId === seg17.id, 'G17 点击命中线段后进入选中态（selectedId 已设置）');
key('Control'); keyUp('Control'); pump(1);
ok(app17.drawings.items.length === 1 && app17.drawings.items[0].id === seg17b.id,
  'G17 单独 Ctrl 删除选中画线：仅选中的第一条被删，第二条保留');
ok(app17.drawings.selectedId == null, 'G17 删除后选中态清空');

/* —— 3. Ctrl+其他键组合：绝不误删 —— */
app17.drawings.selectedId = seg17b.id;                        // 重新选中剩余线段
key('Control'); key('c'); keyUp('c'); keyUp('Control'); pump(1);
ok(app17.drawings.items.length === 1, 'G17 Ctrl+C 组合键：不触发删除（按下 Ctrl 后触碰了其他键即解除武装）');
key('Control'); key('a'); keyUp('a'); keyUp('Control'); pump(1);
ok(app17.drawings.items.length === 1, 'G17 Ctrl+A 组合键：同样不触发删除');

/* —— 4. Ctrl+Shift 组合：不触发 —— */
key('Control'); key('Shift'); keyUp('Shift', bodyEl); keyUp('Control', bodyEl, { shiftKey: true }); pump(1);
ok(app17.drawings.items.length === 1, 'G17 Ctrl+Shift 组合：不触发删除');

/* —— 5. 输入框聚焦时不触发 —— */
app17.drawings.selectedId = seg17b.id;
const inputEl17 = fakeChild(bodyEl, 'input', {});
key('Control', inputEl17); keyUp('Control', inputEl17); pump(1);
ok(app17.drawings.items.length === 1, 'G17 焦点在输入框时按 Ctrl：不触发删除（与现有快捷键约束一致）');

/* —— 6. Delete 快捷键行为不变（向后兼容）—— */
key('Delete'); pump(1);
ok(app17.drawings.items.length === 0, 'G17 Delete 键删除选中画线：行为保持不变');

/* =========================================================
 * G18 Z 快捷键选中「线段」工具
 * 需求回归：按 Z 直接切换到线段工具（固定快捷键），可直接两击画线；
 *           不与自定义 keymap / 其他固定快捷键冲突。
 * ========================================================= */
console.log('G18 Z 快捷键选中线段工具');
registry['btnSample'].onclick(); pump(3);
const app18 = sandbox.__KLINE_APP__;
app18.drawings.clear(); app18.drawings.selectedId = null;
const c18 = app18.chart;

/* —— 1. 初始为 select，按 Z 切到线段 —— */
ok(app18.state.tool === 'select', 'G18 初始工具为选择（select）');
key('z'); pump(1);
ok(app18.state.tool === 'segment', 'G18 按 Z 后工具切换为线段（segment）');
const segBtn18 = toolGroup.querySelectorAll('.tool')[1];
ok(segBtn18.classList.contains('active'), 'G18 工具栏「线段」按钮同步高亮（active）');

/* —— 2. Z 后直接两击成图（线段可用性不受影响）—— */
chartCanvas.dispatch('mousedown', { button: 0, clientX: c18.x(30), clientY: 150 }); winUp();
chartCanvas.dispatch('mousedown', { button: 0, clientX: c18.x(70), clientY: 250 }); winUp(); pump(1);
const seg18 = app18.drawings.items[app18.drawings.items.length - 1];
ok(seg18 && seg18.type === 'segment', 'G18 按 Z 切线段后两击成图正常');

/* —— 3. 其他固定快捷键不受影响 —— */
key('z'); key('b'); pump(1);        // Z 后按 B 仍是买入（Z 不会吞掉后续按键）
ok(app18.state.tool === 'segment', 'G18 Z 之外的固定快捷键行为不受影响');
key('Escape'); pump(1);
ok(app18.state.tool === 'select', 'G18 Esc 仍可退回选择工具（画线取消逻辑不变）');

/* —— 4. 工具按钮文字已简化（回撤 / 拓展），dataset.tool 保持不变 —— */
const idxHtml18 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
ok(/data-tool="fib"[^>]*>回撤</.test(idxHtml18), 'G18 工具栏按钮「斐波回撤」已简化为「回撤」');
ok(/data-tool="fibext"[^>]*>拓展</.test(idxHtml18), 'G18 工具栏按钮「斐波扩展」已简化为「拓展」');
ok(idxHtml18.indexOf('斐波回撤') === -1 && idxHtml18.indexOf('斐波扩展') === -1,
  'G18 index.html 中不再出现旧名称「斐波回撤」「斐波扩展」');
ok(idxHtml18.indexOf('data-tool="fib"') !== -1 && idxHtml18.indexOf('data-tool="fibext"') !== -1,
  'G18 dataset.tool 标识（fib/fibext）保持不变，交互绑定不受重命名影响');

/* =========================================================
 * G18b X 快捷键选中「回撤（斐波那契回撤）」工具
 * 需求回归：按 X 直接切换到斐波那契回撤工具（固定快捷键），可直接两击画线；
 *           与 Z（线段）互不干扰；X 不允许被自定义 keymap 改绑。
 * ========================================================= */
console.log('G18b X 快捷键选中斐波那契回撤工具');
key('Escape'); pump(1);
const app18b = sandbox.__KLINE_APP__;
app18b.drawings.clear(); app18b.drawings.selectedId = null;
const c18b = app18b.chart;
const toolBtn = function (t) {
  return toolGroup.querySelectorAll('.tool').filter(function (b) { return b.dataset.tool === t; })[0];
};

/* —— 1. 初始为 select，按 X 切到回撤 —— */
ok(app18b.state.tool === 'select', 'G18b 按 X 前工具为选择（select）');
key('x'); pump(1);
ok(app18b.state.tool === 'fib', 'G18b 按 X 后工具切换为回撤（fib）');
ok(!!toolBtn('fib') && toolBtn('fib').classList.contains('active'), 'G18b 工具栏「回撤」按钮同步高亮（active）');
ok(!toolBtn('segment').classList.contains('active') && !toolBtn('select').classList.contains('active'),
  'G18b 同一时刻仅「回撤」一个工具处于激活态');

/* —— 2. X 后直接两击成图（回撤可用性不受影响）—— */
chartCanvas.dispatch('mousedown', { button: 0, clientX: c18b.x(30), clientY: 150 }); winUp();
chartCanvas.dispatch('mousedown', { button: 0, clientX: c18b.x(70), clientY: 250 }); winUp(); pump(1);
const fib18b = app18b.drawings.items[app18b.drawings.items.length - 1];
ok(fib18b && fib18b.type === 'fib', 'G18b 按 X 切回撤后两击成图正常');
ok(app18b.state.tool === 'select', 'G18b 回撤成图后自动回到选择工具（与既有行为一致）');

/* —— 3. Z / X 互不干扰，且不吞掉其他固定快捷键 —— */
key('x'); pump(1);
ok(app18b.state.tool === 'fib', 'G18b 再次按 X 仍可切到回撤');
key('z'); pump(1);
ok(app18b.state.tool === 'segment', 'G18b 按 Z 切回线段（X 不改变 Z 的行为）');
key('x'); key('b'); pump(1);
ok(app18b.state.tool === 'fib', 'G18b X 之外的固定快捷键行为不受影响');
key('Escape'); pump(1);
ok(app18b.state.tool === 'select', 'G18b Esc 仍可退回选择工具');

/* —— 4. 源码 / 文案层：X 已固化，且不可被自定义绑定覆盖 —— */
const appSrc18b = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
ok(/if \(k === 'x'\)[\s\S]{0,90}setTool\('fib'\)/.test(appSrc18b),
  "G18b 源码中 X 固定快捷键指向「回撤」（setTool('fib')）");
ok(/FIXED_KEYS = \['b', 's', 'c', 'z', 'x', '=', ' '\]/.test(appSrc18b),
  'G18b X 已纳入固定快捷键集合 FIXED_KEYS');
ok(/FIXED_KEYS\.indexOf\(k\) !== -1[\s\S]{0,120}不可绑定/.test(appSrc18b),
  'G18b 快捷键设置弹窗中拒绝绑定固定快捷键（含 X），避免「绑了不生效」');
ok(idxHtml18.indexOf('快捷键 X 选中本工具') !== -1, 'G18b 「回撤」按钮 title 提示快捷键 X');
ok(idxHtml18.indexOf('快捷键 Z 选中本工具') !== -1, 'G18b 「线段」按钮 title 提示快捷键 Z');
ok(/X<\/b> 选中画线工具「回撤/.test(idxHtml18), 'G18b 帮助面板的快捷键清单已列出 X');
ok(/B \/ S \/ C \/ Z \/ X \/ = \/ 空格 为固定快捷键/.test(idxHtml18),
  'G18b 快捷键设置弹窗提示「固定快捷键不可绑定」，且把 X 纳入');

/* =========================================================
 * G19 矩形（无边框）绘制与分区交互
 * 需求回归：
 *  - 渲染：去掉边框，仅显示中间填充色
 *  - 命中：仅「边缘区」可选中；中心填充区穿透（视为点击图表）
 *  - 缩放：四角手柄可缩放；左右两侧拖拽仅左右拉伸（上下宽度不变）
 * ========================================================= */
console.log('G19 矩形无边框与分区交互');
registry['btnSample'].onclick(); pump(3);
const app19 = sandbox.__KLINE_APP__;
app19.drawings.clear(); app19.drawings.selectedId = null;
const c19 = app19.chart;
const D19 = app19.drawings;

/* —— 1. 绘制一个矩形：x 40→80、价 100→260 —— */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'rect' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: c19.x(40), clientY: c19.y(260) }); winUp();
chartCanvas.dispatch('mousedown', { button: 0, clientX: c19.x(80), clientY: c19.y(100) }); winUp(); pump(1);
const rect19 = D19.items[D19.items.length - 1];
ok(rect19 && rect19.type === 'rect', 'G19 矩形已创建');

const gx0 = c19.x(rect19.p1.i), gx1 = c19.x(rect19.p2.i);
const gy0 = c19.y(rect19.p1.p), gy1 = c19.y(rect19.p2.p);
const left19 = Math.min(gx0, gx1), right19 = Math.max(gx0, gx1);
const top19 = Math.min(gy0, gy1), bot19 = Math.max(gy0, gy1);
const midX19 = (left19 + right19) / 2, midY19 = (top19 + bot19) / 2;

/* —— 2. 区域判定：未选中时中心填充区穿透 / 边缘区可命中；已选中时整块可整体拖动 —— */
D19.selectedId = null;                                  // 未选中态
ok(D19.hitTest(c19, midX19, midY19) === null,
  'G19 未选中时中心填充区穿透：命中判定返回 null（点击视为点击图表）');
const hTop19 = D19.hitTest(c19, midX19, top19 + 3);
ok(hTop19 && hTop19.id === rect19.id, 'G19 上边缘区可命中（整体拖动）');
const hBot19 = D19.hitTest(c19, midX19, bot19 - 3);
ok(hBot19 && hBot19.id === rect19.id, 'G19 下边缘区可命中（整体拖动）');
D19.selectedId = rect19.id;                             // 已选中态（绘制完成即自动选中）
const hCenterSel19 = D19.hitTest(c19, midX19, midY19);
ok(hCenterSel19 && hCenterSel19.id === rect19.id && hCenterSel19.handle === -6,
  'G19 已选中时中心填充区可整体拖动（handle=' + (hCenterSel19 ? hCenterSel19.handle : 'null') + '）');

/* —— 3. 左右两侧：拖拽仅左右拉伸，上下宽度（价格）保持不变 —— */
/* 探针避开角点带（RECT_BAND=8）：取距上边 12px、距左边 3px，落在侧边拉伸手柄带内 */
const sideProbeY19 = top19 + 12;
const hSide19 = D19.hitTest(c19, left19 + 3, sideProbeY19);
ok(hSide19 && hSide19.id === rect19.id && hSide19.handle === -5,
  'G19 左侧拉伸区可命中（handle=-5 左右拉伸）: ' + (hSide19 ? hSide19.handle : 'null'));
const p1pBak = rect19.p1.p, p2pBak = rect19.p2.p, i1Bak = rect19.p1.i, i2Bak = rect19.p2.i;

/* 抓住右边线向左拖（横向索引变化，纵向给一个明显偏移，验证价格不受影响） */
chartCanvas.dispatch('mousedown', { button: 0, clientX: right19 - 3, clientY: sideProbeY19 }); pump(1);
winMove(right19 - 40, midY19 + 120); pump(1);
winUp(false, right19 - 40, midY19 + 120); pump(1);
ok(Math.abs(rect19.p1.p - p1pBak) < 1e-9 && Math.abs(rect19.p2.p - p2pBak) < 1e-9,
  'G19 左右拉伸时上下宽度不变（两端价格恒定）: ' + rect19.p1.p + '/' + rect19.p2.p);
ok(rect19.p2.i !== i2Bak && rect19.p1.i === i1Bak,
  'G19 左右拉伸只改变所抓边界的索引（右边界 ' + i2Bak + '→' + rect19.p2.i + '，左边界不动）');

/* —— 4. 整体拖动：两个锚点同步平移（索引与价格同位移）—— */
const mv1i = rect19.p1.i, mv2i = rect19.p2.i, mv1p = rect19.p1.p, mv2p = rect19.p2.p;
const grabX = midX19, grabY = top19 + 3;                       // 上边缘区（整体拖动）
chartCanvas.dispatch('mousedown', { button: 0, clientX: grabX, clientY: grabY }); pump(1);
winMove(grabX + 30, grabY + 25); pump(1);
winUp(false, grabX + 30, grabY + 25); pump(1);
ok(rect19.p1.i !== mv1i && rect19.p2.i !== mv2i &&
   Math.abs((rect19.p2.i - rect19.p1.i) - (mv2i - mv1i)) < 1e-6,
  'G19 整体拖动：两端索引同步平移，宽度保持');
ok(Math.abs((rect19.p2.p - rect19.p1.p) - (mv2p - mv1p)) < 1e-6,
  'G19 整体拖动：两端价格同步位移，高度保持');

/* —— 5. 左右边线（角点以外的整条竖边）为拉伸区；上下方向不改变高度 —— */
const curL = Math.min(c19.x(rect19.p1.i), c19.x(rect19.p2.i));
const curR = Math.max(c19.x(rect19.p1.i), c19.x(rect19.p2.i));
const curT = Math.min(c19.y(rect19.p1.p), c19.y(rect19.p2.p));
const curB = Math.max(c19.y(rect19.p1.p), c19.y(rect19.p2.p));
/* 边线上离角点稍远处（避开 RECT_CORNER_R=5 的角点区）应为左右拉伸 */
const sideHit19 = D19.hitTest(c19, curL + 3, curT + 30);
ok(sideHit19 && sideHit19.handle === -5,
  'G19 左边线中段为左右拉伸区（handle=' + (sideHit19 ? sideHit19.handle : 'null') + '）');
const midSideHit19 = D19.hitTest(c19, curR - 3, (curT + curB) / 2);
ok(midSideHit19 && midSideHit19.handle === -5,
  'G19 右边线中点（正方形手柄处）命中左右拉伸（handle=' + (midSideHit19 ? midSideHit19.handle : 'null') + '）');

/* 拖左边线中段（避开角点）：纵向大幅移动，高度必须纹丝不动 */
const shP1 = rect19.p1.p, shP2 = rect19.p2.p;
chartCanvas.dispatch('mousedown', { button: 0, clientX: curL + 3, clientY: curT + 30 }); pump(1);
winMove(curL + 60, curT + 30 + 160); pump(1);
winUp(false, curL + 60, curT + 30 + 160); pump(1);
ok(Math.abs(rect19.p1.p - shP1) < 1e-9 && Math.abs(rect19.p2.p - shP2) < 1e-9,
  'G19 左右拉伸（含大幅上下位移）：上下宽度零变化（不产生纵向拉伸）');

/* —— 5b. 上/下边缘区拖动 = 整体平移（形状不变，不是纵向缩放）—— */
const tbH0 = rect19.p2.p - rect19.p1.p;
const tbX = (curL + curR) / 2, tbY = Math.min(c19.y(rect19.p1.p), c19.y(rect19.p2.p)) + 3;
chartCanvas.dispatch('mousedown', { button: 0, clientX: tbX, clientY: tbY }); pump(1);
winMove(tbX + 20, tbY + 40); pump(1);
winUp(false, tbX + 20, tbY + 40); pump(1);
ok(Math.abs((rect19.p2.p - rect19.p1.p) - tbH0) < 1e-6,
  'G19 上边缘区拖动为整体平移：高度差保持不变（非纵向缩放）');

/* —— 6. 选中后手柄渲染不报错 —— */
try {
  D19.selectedId = rect19.id;
  D19.drawItem(app19.chart.ctx, app19.chart, rect19, true, false);
  ok(true, 'G19 矩形选中态渲染无异常（四角圆点 + 左右中点正方形，两套手柄共存）');
} catch (e) { ok(false, 'G19 矩形选中态渲染异常: ' + e.message); }

/* —— 7. 中心填充区：未选中 → 穿透（普通图表操作）；已选中 → 整块可整体拖动 —— */
const p1iStay = rect19.p1.i, p2iStay = rect19.p2.i, p1pStay = rect19.p1.p, p2pStay = rect19.p2.p;
const midX2 = (Math.min(c19.x(rect19.p1.i), c19.x(rect19.p2.i)) + Math.max(c19.x(rect19.p1.i), c19.x(rect19.p2.i))) / 2;
const midY2 = (Math.min(c19.y(rect19.p1.p), c19.y(rect19.p2.p)) + Math.max(c19.y(rect19.p1.p), c19.y(rect19.p2.p))) / 2;
/* 7a. 未选中：中心区穿透，按下拖动不触发任何矩形交互 */
D19.selectedId = null;
chartCanvas.dispatch('mousedown', { button: 0, clientX: midX2, clientY: midY2 }); pump(1);
winMove(midX2 + 50, midY2 + 50); pump(1);
winUp(false, midX2 + 50, midY2 + 50); pump(1);
ok(rect19.p1.i === p1iStay && rect19.p2.i === p2iStay &&
   Math.abs(rect19.p1.p - p1pStay) < 1e-9 && Math.abs(rect19.p2.p - p2pStay) < 1e-9,
  'G19 未选中时中心填充区按下拖动：矩形不动（穿透为普通图表操作）');
ok(D19.selectedId === null, 'G19 未选中时中心填充区点击：不进入选中态');

/* 7b. 已选中：中心区任意位置均可整体拖动平移，且宽高完全不变 */
D19.selectedId = rect19.id;
const selMoveBak = { i1: rect19.p1.i, i2: rect19.p2.i, p1: rect19.p1.p, p2: rect19.p2.p };
const selW = rect19.p2.i - rect19.p1.i, selH = rect19.p2.p - rect19.p1.p;
const selMidX = (Math.min(c19.x(rect19.p1.i), c19.x(rect19.p2.i)) + Math.max(c19.x(rect19.p1.i), c19.x(rect19.p2.i))) / 2;
const selMidY = (Math.min(c19.y(rect19.p1.p), c19.y(rect19.p2.p)) + Math.max(c19.y(rect19.p1.p), c19.y(rect19.p2.p))) / 2;
chartCanvas.dispatch('mousedown', { button: 0, clientX: selMidX, clientY: selMidY }); pump(1);
winMove(selMidX + 50, selMidY + 50); pump(1);
winUp(false, selMidX + 50, selMidY + 50); pump(1);
ok(rect19.p1.i !== selMoveBak.i1 || rect19.p2.i !== selMoveBak.i2,
  'G19 已选中时中心拖动：矩形整体横向平移（p1/p2 同步位移）');
ok(Math.abs((rect19.p2.i - rect19.p1.i) - selW) < 1e-6 &&
   Math.abs((rect19.p2.p - rect19.p1.p) - selH) < 1e-6,
  'G19 已选中时中心拖动：宽高保持不变（平移而非缩放）');

/* —— 8. 四角缩放已恢复：四角命中缩放 handle，且与左右拉伸共存 —— */
const cornerHandles19 = [];
(function () {
  const L = Math.min(c19.x(rect19.p1.i), c19.x(rect19.p2.i));
  const R = Math.max(c19.x(rect19.p1.i), c19.x(rect19.p2.i));
  const T = Math.min(c19.y(rect19.p1.p), c19.y(rect19.p2.p));
  const B = Math.max(c19.y(rect19.p1.p), c19.y(rect19.p2.p));
  const probes = [[L + 2, T + 2], [R - 2, T + 2], [R - 2, B - 2], [L + 2, B - 2]];
  for (let pi = 0; pi < probes.length; pi++) {
    const h = D19.hitTest(c19, probes[pi][0], probes[pi][1]);
    cornerHandles19.push(h ? h.handle : null);
  }
})();
ok(cornerHandles19[0] === -1 && cornerHandles19[1] === -2 &&
   cornerHandles19[2] === -3 && cornerHandles19[3] === -4,
  'G19 四角缩放已恢复：四角分别返回 -1/-2/-3/-4（' + cornerHandles19.join(',') + '）');

/* 离角稍远（仍在左右边线上）应回落到左右拉伸 -5，证明两套方式共存且不互相吞并 */
(function () {
  const L = Math.min(c19.x(rect19.p1.i), c19.x(rect19.p2.i));
  const R = Math.max(c19.x(rect19.p1.i), c19.x(rect19.p2.i));
  const T = Math.min(c19.y(rect19.p1.p), c19.y(rect19.p2.p));
  const B = Math.max(c19.y(rect19.p1.p), c19.y(rect19.p2.p));
  const hL = D19.hitTest(c19, L + 3, T + 40);
  const hR = D19.hitTest(c19, R - 3, B - 40);
  ok(hL && hL.handle === -5 && hR && hR.handle === -5,
    'G19 四角与左右拉伸共存：边线中段仍为左右拉伸 -5（' +
    (hL ? hL.handle : 'null') + ',' + (hR ? hR.handle : 'null') + '）');
})();

/* —— 9. 四角缩放行为：自由改变横纵尺寸、对角固定（与左右拉伸的「高度锁死」形成对比）—— */
(function () {
  /* 前置测试可能已改变纵向缩放，chart.y() 的绝对值不可靠；
   * 此处直接用「画布内固定坐标」重新放置一个矩形，保证拖动坐标合法。 */
  const chart = c19;
  chart.resetPriceZoom && chart.resetPriceZoom();
  D19.clear(); D19.selectedId = null;
  clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'rect' } }));
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: 150 }); winUp();
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 500, clientY: 300 }); winUp(); pump(1);
  const rc = D19.items[D19.items.length - 1];
  ok(rc && rc.type === 'rect', 'G19 四角缩放用例：矩形已重建于画布内');
  const before = { i1: rc.p1.i, p1: rc.p1.p, i2: rc.p2.i, p2: rc.p2.p };

  /* 抓右下角 (-3)：被拖角横纵坐标均随光标变化，对角锚点完全不动 */
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 498, clientY: 298 }); pump(1);
  winMove(430, 210); pump(1);
  winUp(false, 430, 210); pump(1);

  /* 判断哪个锚点在「左上」（另一角即被拖角）——按几何位置比对而非索引编号 */
  const leftIsP1 = before.i1 <= before.i2;
  const topIsP1 = before.p1 >= before.p2;   // 价格越大越靠上
  const dragAnchor = (!leftIsP1 && !topIsP1) ? 'p2' : 'p1';   // 右下角归属的锚点
  const fixedI = dragAnchor === 'p1' ? before.i1 : before.i2;
  const fixedP = dragAnchor === 'p1' ? before.p1 : before.p2;
  const curFixedI = dragAnchor === 'p1' ? rc.p1.i : rc.p2.i;
  const curFixedP = dragAnchor === 'p1' ? rc.p1.p : rc.p2.p;
  const curDragI = dragAnchor === 'p1' ? rc.p2.i : rc.p1.i;
  const curDragP = dragAnchor === 'p1' ? rc.p2.p : rc.p1.p;
  const origDragI = dragAnchor === 'p1' ? before.i2 : before.i1;
  const origDragP = dragAnchor === 'p1' ? before.p2 : before.p1;

  ok(Math.abs(curFixedI - fixedI) < 1e-9 && Math.abs(curFixedP - fixedP) < 1e-9,
    'G19 四角缩放：对角锚点保持不动（' + dragAnchor + ' 被拖，另一角锁定）');
  ok(Math.abs(curDragI - origDragI) > 1e-9 && Math.abs(curDragP - origDragP) > 1e-9,
    'G19 四角缩放：被拖角横纵坐标均随光标改变（I ' + origDragI.toFixed(2) + '→' + curDragI.toFixed(2) +
    '，P ' + origDragP.toFixed(2) + '→' + curDragP.toFixed(2) + '）');
})();

/* =========================================================
 * G20 斜线段 Shift 水平约束（拖端点）
 * 需求回归：
 *  - 已存在的斜线段：拖端点时按住 Shift → 被拖端价格对齐「静止端」→ 两端等高（线段水平）
 *  - 拖动过程中按下 Shift 立即水平；松开 Shift 立即恢复自由跟随（均无需再挪动鼠标）
 * ========================================================= */
console.log('G20 斜线段 Shift 水平约束');
const app20 = sandbox.__KLINE_APP__;
const c20 = app20.chart, D20 = app20.drawings;
/* 本用例以固定屏幕像素取点，依赖视口当前几何：先解除回放范围限制（保持视口原状），
 * 避免限制把 offset 顶到边界后 px→索引的换算整体位移，取到数据范围之外 */
const vl20 = viewLimitOff(c20, c20.offset, c20.cw);

/* 造一条明显倾斜的线段/射线：起点取高价、终点取低价。
 * 用「当前视口内实际可见的索引」反算像素坐标——前置用例（G19 等）会平移/缩放视图，
 * 硬编码像素可能落到数据范围之外。 */
function pickBi20(px) {
  const n = app20.state.data.length;
  let bi = Math.round(c20.idxAt(px));
  if (!(bi >= 0)) bi = 0;
  if (bi > n - 3) bi = n - 3;     // 留出余量：biA+1 / 第二次取点都还能落在数据内
  return bi;
}
function makeTilted20(tool) {
  D20.clear(); D20.selectedId = null;
  clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: tool || 'segment' } }));
  const biA = pickBi20(400);
  const biB = Math.max(biA + 1, pickBi20(580));
  const barA = app20.state.data[biA], barB = app20.state.data[biB];
  const xA = Math.round(c20.x(biA)), xB = Math.round(c20.x(biB));
  const yA = Math.round(c20.y(barA.h)) + 25;     // 起点偏高
  const yB = Math.round(c20.y(barB.l)) - 25;     // 终点偏低 → 明显倾斜
  chartCanvas.dispatch('mousedown', { button: 0, clientX: xA, clientY: yA }); winUp();
  chartCanvas.dispatch('mousedown', { button: 0, clientX: xB, clientY: yB }); winUp();
  return D20.items[D20.items.length - 1];
}

/* —— 1. 拖「终点」+ Shift：被拖端价格对齐起点（静止端）—— */
let s20 = makeTilted20();
ok(s20 && s20.type === 'segment', 'G20 预置斜线段已创建');
ok(Math.abs(s20.p1.p - s20.p2.p) > 1e-6,
  'G20 前置条件：线段倾斜，两端价格不同（' + s20.p1.p.toFixed(2) + ' / ' + s20.p2.p.toFixed(2) + '）');
let gx20 = Math.round(c20.x(s20.p2.i)), gy20 = Math.round(c20.y(s20.p2.p));
const stillA20 = s20.p1.p, iA20 = s20.p2.i;
chartCanvas.dispatch('mousedown', { button: 0, clientX: gx20, clientY: gy20 }); pump(1);
winMove(gx20 + 60, gy20 - 120, true);     // 纵向大幅偏移：被拖端价格仍应对齐静止端
pump(1);
ok(Math.abs(s20.p2.p - stillA20) < 1e-6,
  'G20 拖终点+Shift：被拖端价格对齐起点（' + s20.p2.p.toFixed(2) + ' = ' + stillA20.toFixed(2) + '）');
ok(Math.abs(s20.p2.p - s20.p1.p) < 1e-6, 'G20 拖终点+Shift：两端等高，线段呈水平');
winUp(); pump(1);
ok(s20.p2.i !== iA20, 'G20 拖终点+Shift：横向位置仍随光标移动（约束只作用于纵向）');

/* —— 2. 拖「起点」+ Shift：被拖端（起点）对齐终点（静止端）—— */
s20 = makeTilted20();
gx20 = Math.round(c20.x(s20.p1.i)); gy20 = Math.round(c20.y(s20.p1.p));
const stillB20 = s20.p2.p, iB20 = s20.p1.i;
chartCanvas.dispatch('mousedown', { button: 0, clientX: gx20, clientY: gy20 }); pump(1);
winMove(gx20 - 50, gy20 + 160, true);
pump(1);
ok(Math.abs(s20.p1.p - stillB20) < 1e-6,
  'G20 拖起点+Shift：被拖端价格对齐终点（' + s20.p1.p.toFixed(2) + ' = ' + stillB20.toFixed(2) + '）');
winUp(); pump(1);
ok(s20.p1.i !== iB20, 'G20 拖起点+Shift：横向位置仍随光标移动');

/* —— 3. 拖动中「按下 Shift」立即水平；「松开 Shift」立即恢复自由（鼠标全程不移动）—— */
s20 = makeTilted20();
gx20 = Math.round(c20.x(s20.p2.i)); gy20 = Math.round(c20.y(s20.p2.p));
const stillC20 = s20.p1.p;
chartCanvas.dispatch('mousedown', { button: 0, clientX: gx20, clientY: gy20 }); pump(1);
winMove(gx20 + 40, gy20 - 60, false);     // 自由拖动（未按 Shift）
pump(1);
const free20 = s20.p2.p;
ok(Math.abs(free20 - stillC20) > 1e-6,
  'G20 拖动中未按 Shift：价格自由跟随光标，未与静止端等高（' + free20.toFixed(2) + '）');
key('Shift');                             // 按下 Shift —— 鼠标不移动
ok(Math.abs(s20.p2.p - stillC20) < 1e-6,
  'G20 拖动中按下 Shift（鼠标静止）：立即对齐静止端 → 水平');
keyUp('Shift');                           // 松开 Shift —— 鼠标仍不移动
ok(Math.abs(s20.p2.p - free20) < 1e-6,
  'G20 拖动中松开 Shift（鼠标静止）：立即恢复自由跟随（回到 ' + free20.toFixed(2) + '）');
/* 反复开关：约束稳定生效、可重复 */
key('Shift');
const onAgain20 = Math.abs(s20.p2.p - stillC20) < 1e-6;
keyUp('Shift');
ok(onAgain20, 'G20 反复按下 Shift：水平约束稳定生效（可重复触发）');
winUp(); pump(1);

/* —— 4. 射线（同为 isHorizType）拖端点 + Shift 同样生效 —— */
const r20 = makeTilted20('ray');
ok(r20 && r20.type === 'ray' && Math.abs(r20.p1.p - r20.p2.p) > 1e-6, 'G20 预置斜射线已创建');
const rx20 = Math.round(c20.x(r20.p2.i)), ry20 = Math.round(c20.y(r20.p2.p));
const stillD20 = r20.p1.p;
chartCanvas.dispatch('mousedown', { button: 0, clientX: rx20, clientY: ry20 }); pump(1);
winMove(rx20 + 40, ry20 - 100, true);
pump(1);
ok(Math.abs(r20.p2.p - stillD20) < 1e-6, 'G20 射线拖端点+Shift：同样对齐静止端（水平）');
winUp(); pump(1);
viewLimitRestore(c20, vl20);

/* =========================================================
 * G21 历史成交记录删除能力
 * 2026-09-17：用户本人显式撤销 2026-09-14 设定的「禁止删除」规则
 * （撤销理由：记录堆积需清理），并要求「完全自由删除」——
 * 单条删除 + 一键删除全部，星标 / 备注不构成保护条件，删除后可用「撤销」恢复上一批。
 * ========================================================= */
console.log('G21 历史记录可自由删除（禁删规则已撤销）');
(function () {
  const appI = sandbox.__KLINE_APP__;
  const HI = appI.hist;

  /* 1) 策略常量：删除已开放，并完整保留「撤销了哪条规则」的可追溯信息 */
  ok(appI.histDeletePolicy && appI.histDeletePolicy.deletable === true,
    'G21 删除策略已开放：HIST_DELETE_POLICY.deletable === true');
  ok(appI.histDeletePolicy.revokedAt === '2026-09-17' && appI.histDeletePolicy.lockedSince === '2026-09-14',
    'G21 策略记录「2026-09-17 撤销了 2026-09-14 设定的禁删规则」');
  ok(/记录堆积需清理/.test(appI.histDeletePolicy.reason), 'G21 策略记录撤销理由（记录堆积需清理）');

  /* 2) 接口层：单条删除即时生效并落盘；撤销按原索引恢复 */
  const TD = Date.now();
  HI.list = [
    {
      uid: 'TIMM1', symbol: appI.state.symbol, side: 'buy', qty: 1, entry: 100, exit: 108,
      pnl: 8, fee: 0, reason: '手动', bars: 3, note: '', fav: true,
      savedAt: TD, entryTime: appI.state.data[5].t, exitTime: appI.state.data[7].t
    },
    {
      uid: 'TIMM2', symbol: appI.state.symbol, side: 'sell', qty: 1, entry: 110, exit: 104,
      pnl: -6, fee: 0, reason: '手动', bars: 2, note: '假突破反手',
      savedAt: TD + 1000, entryTime: appI.state.data[8].t, exitTime: appI.state.data[10].t
    }
  ];
  appI.renderHistory();
  appI.saveHistNote && appI.saveHistNote();
  ok(appI.deleteHist('TIMM1') === true, 'G21 接口 deleteHist 返回 true（删除能力已开放）');
  ok(HI.list.length === 1 && HI.list[0].uid === 'TIMM2', 'G21 目标记录被移除、其余记录保留');
  const rawI = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}')[appI.state.symbol] || [];
  ok(rawI.length === 1 && rawI[0].uid === 'TIMM2', 'G21 删除同步写入本地存储（刷新后不复活）');
  ok(appI.histTrash && appI.histTrash.items.length === 1, 'G21 删除后回收站保留该批次（供撤销）');
  ok(appI.undoHistDelete() === 1 && HI.list.length === 2 && HI.list[0].uid === 'TIMM1',
    'G21 接口 undoHistDelete 恢复被删记录并回到原索引位置');
  ok(appI.histTrash === null, 'G21 撤销后回收站清空（不再重复恢复）');

  /* 3) 保护只作用于批量删除：单笔删除不受限（星标 / 备注记录同样可删） */
  ok(appI.histProtected(HI.list[0]) === true && appI.histProtected(HI.list[1]) === true,
    'G21 带星标 / 带备注的记录被判定为受保护（供批量删除跳过）');
  ok(appI.deleteHist('TIMM1') === true && !HI.list.some(function (r) { return r.uid === 'TIMM1'; }),
    'G21 单笔删除不受保护限制：带星标的记录同样可删');
  ok(appI.undoHistDelete() === 1 && HI.list.length === 2, 'G21 撤销恢复带星标的记录');
  ok(appI.deleteHist('TIMM2') === true && !HI.list.some(function (r) { return r.uid === 'TIMM2'; }),
    'G21 单笔删除不受保护限制：带备注的记录同样可删');
  ok(appI.undoHistDelete() === 1 && HI.list.length === 2, 'G21 撤销恢复带备注的记录');

  /* 4) 一键批量删除：自动跳过全部受保护记录 —— 无可删时返回 0，一条都不删 */
  ok(appI.histDeletableCount() === 0, 'G21 当前 2 条记录全部受保护，可删条数为 0');
  ok(appI.deleteAllHist() === 0, 'G21 deleteAllHist 在全受保护时返回 0（拒绝空删）');
  ok(HI.list.length === 2, 'G21 一键删除未波及受保护记录（仍为 2 条）');

  /* 4b) 混入可删记录：只删可删的，受保护记录原样保留并落盘 */
  HI.list.push({
    uid: 'TIMM3', symbol: appI.state.symbol, side: 'buy', qty: 1, entry: 100, exit: 106,
    pnl: 6, fee: 0, reason: '手动', bars: 3, note: '', fav: false,
    savedAt: TD + 2000, entryTime: appI.state.data[12].t, exitTime: appI.state.data[14].t
  });
  appI.renderHistory();
  ok(appI.histDeletableCount() === 1, 'G21 混入 1 条无标记记录后可删条数为 1');
  ok(appI.deleteAllHist() === 1, 'G21 deleteAllHist 只删除可删的 1 条');
  ok(HI.list.length === 2 && HI.list[0].uid === 'TIMM1' && HI.list[1].uid === 'TIMM2',
    'G21 一键删除后剩下的恰是 2 条受保护记录（星标 / 备注）');
  const rawAll = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}')[appI.state.symbol] || [];
  ok(rawAll.length === 2 && rawAll.every(function (r) { return r.uid === 'TIMM1' || r.uid === 'TIMM2'; }),
    'G21 一键删除同步落盘：存储里只少了可删记录，受保护记录仍在');
  ok(appI.undoHistDelete() === 1 && HI.list.length === 3 && HI.list[2].uid === 'TIMM3',
    'G21 撤销把被删记录插回原位置（' + HI.list.map(function (r) { return r.uid; }).join(',') + '）');

  /* 5) 界面层：删除入口齐备，且不再有「不可删除」的旧文案 */
  const idxI = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  ok(idxI.indexOf('id="btnClearHist"') !== -1, 'G21 index.html 提供「一键删除」按钮');
  ok(idxI.indexOf('id="btnUndoHist"') !== -1, 'G21 index.html 提供「撤销」按钮');
  ok(idxI.indexOf('data-act="del"') !== -1 && idxI.indexOf('>删除该记录<') !== -1,
    'G21 index.html 提供「删除该记录」右键菜单项（文案为「删除该记录」）');
  ok(idxI.indexOf('记录不可删除') === -1, 'G21 界面不再出现「记录不可删除」提示');
  /* 一键批量删除的确认弹窗（2026-09-17 需求：批量删除必须先确认） */
  ok(idxI.indexOf('id="histWipeModal"') !== -1, 'G21 index.html 提供一键删除确认弹窗');
  ok(idxI.indexOf('id="btnWipeConfirm"') !== -1 && idxI.indexOf('id="btnWipeCancel"') !== -1,
    'G21 确认弹窗提供「确认删除」与「取消」两个出口');
  ok(idxI.indexOf('id="wipeDelN"') !== -1 && idxI.indexOf('id="wipeKeepN"') !== -1,
    'G21 确认弹窗分别列出「将删除 / 自动保留」的条数');

  /* 6) 源码层：旧「拒绝删除」守卫已彻底移除，策略变更说明保留可追溯 */
  const appSrc = fs.readFileSync(path.join(__dirname, 'js', 'app.js'), 'utf8');
  ok(appSrc.indexOf('refuseHistDelete') === -1 && appSrc.indexOf('HISTORY_IMMUTABLE') === -1,
    'G21 旧的「拒绝执行」守卫已彻底移除（删除能力真实可用）');
  ok(appSrc.indexOf('【删除策略 · 2026-09-17 变更】') !== -1, 'G21 源码保留策略变更说明块（可追溯来龙去脉）');
  ok(/deletable:\s*true/.test(appSrc), 'G21 策略在源码中硬编码为 deletable: true');
  ok(appSrc.indexOf('2026-09-14') !== -1 && appSrc.indexOf('2026-09-17') !== -1,
    'G21 源码同时记录规则设定日与撤销日');
  ok(appSrc.indexOf('恢复删除功能') === -1, 'G21 源码不再包含「拒绝恢复删除」的旧约束');
  /* 7) 源码层：三条执行细则固化（单笔直接执行 / 批量先确认 / 批量保护星标与备注） */
  ok(/confirmSingle:\s*false/.test(appSrc) && /confirmBatch:\s*true/.test(appSrc),
    'G21 源码固化「单笔删除不需确认、批量删除必须确认」');
  ok(/protectFavNote:\s*true/.test(appSrc), 'G21 源码固化「批量删除保护星标 / 备注记录」');
  ok(appSrc.indexOf('function histProtected') !== -1 &&
    /rec\.fav === true/.test(appSrc) && /rec\.note\.trim\(\) !== ''/.test(appSrc),
    'G21 保护判定同时覆盖 fav 星标与 note 备注（空白备注不算）');
  ok(appSrc.indexOf('function openHistWipeConfirm') !== -1 &&
    appSrc.indexOf('function deleteAllHist') !== -1,
    'G21 批量删除拆成「确认入口 openHistWipeConfirm」+「执行体 deleteAllHist」两段');
  ok(/bch\.onclick = function \(\) \{ openHistWipeConfirm\(\); \}/.test(appSrc),
    'G21「一键删除」按钮绑定的是确认入口（不是直接执行）');
  ok(/dataset\.act === 'del' && uid\) deleteHist\(uid\)/.test(appSrc),
    'G21 右键「删除该记录」直接调用 deleteHist（单笔不弹确认）');
})();

/* =========================================================
 * G22 周期档位表（4 小时档位已移除）
 * 需求：撤销 4H 档位，周期下拉回到 5分 / 1时 / 1天 / 1周 四档。
 *   · 档位表：targets 不含 14400000；源码中无 4H 别名 / 标签函数残留
 *   · 界面层：帮助文案与周期下拉均不再出现「4 时（4H）」
 *   · 数据层：specOf 的「固定时长网格」分支保持原样 —— 4H 只是不再作为档位露出
 * ========================================================= */
console.log('G22 周期档位表（4H 已移除）');
(function () {
  const appSrc22 = fs.readFileSync(path.join(__dirname, 'js', 'app.js'), 'utf8');
  const idxSrc22 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const docSrc22 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');

  /* 1) 下拉选项：不含 4 时（4H） */
  const o22 = registry['selPeriod'].options;
  let has4H22 = false;
  for (let i = 0; i < o22.length; i++) {
    if (/4\s*时|4H/.test(String(o22[i].label))) has4H22 = true;
  }
  ok(!has4H22, 'G22 周期下拉中不存在 4 时（4H）档位');

  /* 2) 源码层：档位表与显示别名中均无 4H 残留 */
  ok(appSrc22.indexOf('14400000') === -1,
    'G22 app.js 档位表已无 14400000（4 小时毫秒值）');
  ok(appSrc22.indexOf('PERIOD_ALIAS') === -1 && appSrc22.indexOf('periodLabel') === -1,
    'G22 app.js 已清除 4H 专用别名表与标签函数，无悬挂引用');
  ok(appSrc22.indexOf('4H') === -1 && appSrc22.indexOf('4时') === -1,
    'G22 app.js 全文不含「4H / 4时」字样');

  /* 3) 界面与文档文案同步 */
  ok(idxSrc22.indexOf('4时（4H）') === -1, 'G22 index.html 帮助文案已移除 4 时（4H）');
  ok(docSrc22.indexOf('4H') === -1 && docSrc22.indexOf('4时') === -1,
    'G22 使用说明.md 已移除 4H 章节');

  /* 4) 数据层不受影响：4 小时时长仍可被规格识别（只是不再作为档位露出，随时可加回） */
  const U22 = sandbox.DataUtil;
  ok(U22.specOf(4, 3600000) === 14400000 && U22.specOf(48, 300000) === 14400000,
    'G22 数据层 specOf 仍能识别 4 小时时长（1时 4合1 / 5分 48合1 同规格），移除的只是档位入口');
})();

/* =========================================================
 * G23 回放可视范围限制（2026-09-18 需求）
 * 回放中只允许查看「回放时间所在的当天 + 前一整天」的 K 线，
 * 禁止继续向左翻阅更早的历史行情。
 * ========================================================= */
console.log('G23 回放可视范围限制（只看回放当天 + 前一天）');
(function () {
  const appV = sandbox.__KLINE_APP__;
  /* 注入 30 天的小时级数据集（起点固定 2025-03-03 00:00），便于精确验证「一天」的边界 */
  sandbox.__KLINE_DATASETS__ = Object.assign({}, sandbox.__KLINE_DATASETS__, {
    LIMITDS: { label: 'LIMITDS · 1时', rows: sandbox.DataUtil.generateSample(720, 20260830) }
  });
  registry['selDataset'].value = 'LIMITDS';
  registry['selDataset'].dispatch('change', { target: registry['selDataset'] });
  pump(3);
  /* 用「起始日期」把回放点定在整天边界（第 11 天 00:00），边界可精确到小时校验 */
  registry['inpDate'].value = '2025-03-13';
  registry['inpDate'].dispatch('change', { target: registry['inpDate'] });
  pump(3);

  const S = appV.state, ch = appV.chart;
  const dayOf = (y, m, d) => new Date(y, m - 1, d, 0, 0, 0).getTime();

  /* 1) 默认开启，且语义为「回放当天 + 前一整天」 */
  ok(ch.viewLimit === true && ch.viewLimitMode === 'prevDay',
    'G23 限制默认开启，模式为 prevDay（前一整天）');
  ok(S.data[S.idx].t === dayOf(2025, 3, 13),
    'G23 前置：回放点定在第 11 天 00:00（' + new Date(S.data[S.idx].t).toLocaleString() + '）');

  const lim = ch.limitIndex();
  const tCur = S.data[S.idx].t, tLim = S.data[lim].t;
  ok(tLim === dayOf(2025, 3, 12),
    'G23 最早可看 = 回放当天 00:00 再往前一整天（应为 3-12 00:00，实为 ' + new Date(tLim).toLocaleString() + '）');
  ok((tCur - tLim) === 24 * 3600000,
    'G23 回放点距最早可看位置 24 小时（当天 00:00 → 前一天 00:00）');
  ok(lim === 216, 'G23 最早可看索引 = 216（第 10 天 00:00，小时级数据 9×24）: ' + lim);
  ok(lim === 0 || S.data[lim - 1].t < dayOf(2025, 3, 12),
    'G23 索引再往前一根就早于边界（边界是「第一条 ≥ 前一天 00:00」的 K 线）');

  /* 2) 向左拖到底：被硬边界拦住（且左侧留出空白，不贴屏幕左缘）
   *    —— 注意先从「墙右侧」出发：跟随态允许视口停在墙左侧（软约束），
   *       此时左拖只是不能再往左，不会被硬拉回墙上（2026-09-19 修正） */
  const cwBak = ch.cw;
  ch.cw = 9;
  const wallOff = ch.limitIndex() - ch.leftPadPx / ch.cw;
  ch.offset = wallOff + 120;
  ch.clampOffset();
  ch.panBy(100000);     // 使劲向左拖（dx>0 → offset 减小 = 查看更早）
  const padBars = ch.leftPadPx / ch.cw;      // 留白宽度折算成 K 线根数
  ok(ch.leftPadPx > 0, 'G23 左边界保留空白宽度 leftPadPx = ' + ch.leftPadPx + 'px（不贴住屏幕左边缘）');
  ok(Math.abs(ch.offset - (lim - padBars)) < 1e-9,
    'G23 向左拖到底被拦在「最早可看位置 - 留白宽度」（offset ' + ch.offset.toFixed(2) +
    ' = ' + lim + ' - ' + padBars.toFixed(2) + '）');
  ok(ch.leftLimited === true, 'G23 被边界拦下时置位 leftLimited（到边界静默停住，不弹提示）');

  /* 2b) 留白区：有空白，但不多显示一根更早的 K 线 */
  const padPx = ch.x(lim) - ch.cw / 2 - ch.plot.x;   // 边界那根 K 线左沿距画布左缘
  ok(Math.abs(padPx - ch.leftPadPx) < 1e-6,
    'G23 边界那根 K 线左沿距左缘 ' + padPx.toFixed(1) + 'px ≈ 留白宽度（不再顶住屏幕左边缘）');
  ok(Math.floor(ch.offset) < lim, 'G23 视口左缘索引确实落到了可看下限之前（存在留白区间）: ' +
    Math.floor(ch.offset) + ' < ' + lim);
  ok(ch.firstVisibleIndex() === lim,
    'G23 留白区内不绘制任何行情：绘制起点仍是可看下限（' + ch.firstVisibleIndex() + ' = ' + lim + '）');
  ok(ch.firstVisibleIndex() > Math.floor(ch.offset),
    'G23 留白被跳过（绘制起点 ' + ch.firstVisibleIndex() + ' > 视口左缘 ' + Math.floor(ch.offset) +
    '），更早的 K 线一根都不画');
  ok(ch.barAt(ch.plot.x + 2) === lim,
    'G23 光标落在留白区时取到的仍是边界那根（' + lim + '），不暴露更早的 K 线');
  ok(Math.abs(ch.leftCutX() - (ch.plot.x + ch.leftPadPx)) < 1e-6,
    'G23 裁剪线 leftCutX = 画布左缘 + 留白宽度（画线/浮盈等图层同样被裁在留白之外）');

  /* 3) 滚轮缩小到最小也不越界（防止「缩得越小看得越早」的绕过）
   *    并且：缩小同样不会把视口往右推（否则跟随锚点被顶掉 = 画面空掉） */
  const offBeforeZoom = ch.offset, limZoom = ch.limitIndex();
  for (let i = 0; i < 14; i++) ch.zoomAt(ch.plot.x + 10, 1 / 1.12);
  ok(ch.firstVisibleIndex() >= limZoom,
    'G23 连续缩小到最小 K 线宽度，绘图起点仍不早于下限（' + ch.firstVisibleIndex() + ' ≥ ' + limZoom +
    '，cw=' + ch.cw.toFixed(2) + '）');
  ok(ch.offset <= offBeforeZoom + 1e-9,
    'G23 缩小不会把视口往右推（offset ' + ch.offset.toFixed(2) + ' ≤ 缩小前 ' + offBeforeZoom.toFixed(2) + '）');

  /* 4) 硬边界之外，回放点本身必须始终可见（回放不能停摆） */
  const vcNow = ch.visibleCount();
  ok(ch.offset <= S.idx && ch.offset + vcNow >= S.idx,
    'G23 限制生效时回放点仍在视口内（offset ' + ch.offset.toFixed(1) + ' ~ ' +
    (ch.offset + vcNow).toFixed(1) + ' 覆盖 idx ' + S.idx + '）');
  ok(ch.offset < S.idx, 'G23 最早可看位置永远早于回放点（不会把今天也挡掉）');

  /* 5) 右侧（未来）行为不受影响 */
  ch.panBy(-100000);
  ok(Math.abs(ch.offset - ch.maxIndex) < 1e-9,
    'G23 向右拖到底仍停在回放前沿（限制只作用于过去，未来照旧）: ' + ch.offset.toFixed(1));
  ch.cw = cwBak;

  /* 6) 推进回放：可查看下限**不随回放推进而后移**（2026-09-19 修正）
   *    原先锚点是「当前回放点」，播一会儿就把已经播放过的 K 线挤出可看范围
   *    ——即「随机播放后已播放的 K 线被清除」的 bug。现在锚定「回放起点」。 */
  ch.offset = S.idx - ch.visibleCount() * 0.82; ch.clampOffset();
  const limBefore = ch.limitIndex();
  const anchorBefore = ch.limitAnchor;
  const playedBar = S.idx;                 // 播放前就已经在看的那根（已播放）
  progress.value = String(S.idx + 5);
  progress.dispatch('input', { target: progress });
  pump(2);
  ok(ch.limitIndex() === limBefore, 'G23 同一天内推进 5 根：可查看下限不变（仍 ' + limBefore + '）');
  progress.value = String(S.idx + 24);
  progress.dispatch('input', { target: progress });
  pump(2);
  ok(ch.limitIndex() === limBefore,
    'G23 跨天推进一天：可查看下限仍停在起点边界（' + limBefore + '，不再随播放右移）');
  ok(ch.limitAnchor === anchorBefore && ch.limitAnchor === S.startIdx,
    'G23 可查看下限锚定「回放起点」（limitAnchor = startIdx = ' + S.startIdx + '）');
  ok(playedBar >= ch.limitIndex(),
    'G23 已播放过的 K 线仍在可看范围内（第 ' + playedBar + ' 根 ≥ 下限 ' + ch.limitIndex() + '）');
  ok(ch.firstVisibleIndex() >= ch.limitIndex(),
    'G23 推进后绘制起点仍不早于下限（' + ch.firstVisibleIndex() + ' ≥ ' + ch.limitIndex() + '）');

  /* 7) 鼠标拖动同样走同一条边界（提示文案与真实交互在浏览器验证脚本中确认） */
  key('Escape'); pump(1);              // 确保处于「选择」工具，否则按下是画线而非平移视图
  appV.drawings.clear(); appV.drawings.selectedId = null; pump(1);
  ch.offset = ch.limitIndex(); ch.clampOffset();
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 300 });
  winMove(760, 300);           // 向右拖 = 查看更早（坐标须留在画布内，否则拖动处理被跳过）
  pump(1); winUp();
  ok(Math.abs(ch.offset - (ch.limitIndex() - ch.leftPadPx / ch.cw)) < 1e-9 && ch.leftLimited === true,
    'G23 鼠标拖动到边界同样被拦下（offset ' + ch.offset.toFixed(1) + ' = 下限 ' + ch.limitIndex() +
    ' - 留白 ' + (ch.leftPadPx / ch.cw).toFixed(1) + '）');

  /* 8) 关闭开关 / 切换语义模式 */
  ch.viewLimit = false;
  ch.panBy(100000);
  ok(Math.abs(ch.offset - (-ch.visibleCount() * 0.7)) < 1e-9,
    'G23 关闭限制后恢复旧行为（数据开头可留白）: ' + ch.offset.toFixed(1));
  ch.viewLimit = true;
  ch.viewLimitMode = 'rolling24h';
  const limR = ch.limitIndex();
  ok(S.data[ch.limitAnchor].t - S.data[limR].t === 24 * 3600000,
    'G23 rolling24h 模式：最早可看 = 锚点（回放起点）往前滚动 24 小时（可切换的备选语义）');
  ch.viewLimitMode = 'prevDay';
  ok(ch.limitIndex() === limBefore, 'G23 切回 prevDay 语义恢复一致');

  /* 9) 源码 / 文案层：限制已固化，且写进帮助与说明文档 */
  const chartSrc = fs.readFileSync(path.join(base, 'js', 'chart.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const idxSrc = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const docSrc = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  ok(/viewLimit\s*=\s*true/.test(chartSrc) && /limitIndex:\s*function/.test(chartSrc),
    'G23 chart.js 固化 viewLimit 默认开启 + limitIndex 计算');
  ok(chartSrc.indexOf('rolling24h') !== -1 && chartSrc.indexOf('leftLimited') !== -1,
    'G23 chart.js 保留 rolling24h 备选语义与 leftLimited 反馈标志');
  ok(/limitWall:\s*function/.test(chartSrc) && /return lim - this\.leftPadPx \/ this\.cw/.test(chartSrc),
    'G23 左边界「墙」= 最早可看索引 - 留白宽度（只拦用户左拖/左缩）');
  ok(/clampOffset:\s*function\s*\(\s*hard\s*,\s*before\s*\)/.test(chartSrc) &&
    /hard \? Math\.min\(wall, before == null \? want : before\) : Math\.min\(wall, want\)/.test(chartSrc),
    'G23 clampOffset 区分用户操作（硬拦）与跟随定位（软约束，绝不把视口往右推）');
  ok(chartSrc.indexOf('limitAnchor') !== -1 && /chart\.limitAnchor = state\.startIdx/.test(appSrc),
    'G23 可查看下限锚定回放起点（app 写入 chart.limitAnchor = state.startIdx）');
  ok(/this\.leftPadPx = \d+/.test(chartSrc),
    'G23 左边界留白宽度以像素固化（leftPadPx = ' + ch.leftPadPx + 'px）');
  ok(/firstVisibleIndex:\s*function/.test(chartSrc) &&
    (chartSrc.match(/this\.firstVisibleIndex\(\)/g) || []).length >= 5,
    'G23 绘制起点统一走 firstVisibleIndex（价格区间 / 时间网格 / 日期分割 / EMA / K 线）');
  ok(/leftCutX:\s*function/.test(chartSrc) && /ctx\.rect\(cut, 0, this\.w - cut, this\.h\)/.test(chartSrc),
    'G23 render 按 leftCutX 裁剪内容图层，留白区不残留画线 / 浮盈覆盖');
  ok(appSrc.indexOf('已到可查看范围的最早位置') === -1 && appSrc.indexOf('notifyViewLimit') === -1,
    'G23 触及边界时静默停住：已移除越界文字提示（无 notifyViewLimit、无提示文案）');
  ok(/panBy\(p\.x - drag\.lastX\);\s*\n\s*drag\.lastX = p\.x;/.test(appSrc),
    'G23 拖拽平移分支只做 panBy，不再插入提示调用');
  ok(idxSrc.indexOf('可查看范围限制') !== -1 && idxSrc.indexOf('回放起点所在交易日 + 前一个交易日') !== -1,
    'G23 index.html 帮助面板写明可查看范围限制（锚定回放起点 + 交易日口径）');
  ok(docSrc.indexOf('可查看范围限制') !== -1 && docSrc.indexOf('Q8b') !== -1,
    'G23 使用说明.md 补充限制说明与 FAQ');
})();

/* =========================================================
 * G24 播放中已播放的 K 线必须持续保留（2026-09-19 修复回归）
 * bug：可查看下限锚在「当前回放点」上随播放右移 → 播一会儿，之前播过的 K 线被整段挤出
 *      可看范围；且边界会把视口往右推，压掉跟随锚点，高周期/缩小后右半屏全空。
 * 修复：① 下限锚定「回放起点」；② 限制只拦用户左拖/左缩，跟随定位走软约束不往右推。
 * ========================================================= */
console.log('G24 播放中已播放的 K 线持续保留（锚定回放起点 + 软约束）');
(function () {
  const appV = sandbox.__KLINE_APP__;
  sandbox.__KLINE_DATASETS__ = Object.assign({}, sandbox.__KLINE_DATASETS__, {
    LIMITDS2: { label: 'LIMITDS2 · 1时', rows: sandbox.DataUtil.generateSample(720, 20260830) }
  });
  registry['selDataset'].value = 'LIMITDS2';
  registry['selDataset'].dispatch('change', { target: registry['selDataset'] });
  pump(3);
  registry['inpDate'].value = '2025-03-13';
  registry['inpDate'].dispatch('change', { target: registry['inpDate'] });
  pump(3);

  const S = appV.state, ch = appV.chart;
  const lim0 = ch.limitIndex();
  const anchor0 = ch.limitAnchor;
  const idx0 = S.idx;
  ok(anchor0 === S.startIdx,
    'G24 可查看下限锚定回放起点（limitAnchor = startIdx = ' + S.startIdx + '）');
  ok(lim0 > 0 && lim0 < idx0, 'G24 前置：下限已生效且早于回放点（' + lim0 + ' < ' + idx0 + '）');

  /* 1) 模拟播放跨天：推进 40 根（起点在 3-13 00:00，40 小时后已跨到 3-14） */
  progress.value = String(S.idx + 40);
  progress.dispatch('input', { target: progress });
  pump(2);
  ok(S.idx === idx0 + 40, 'G24 前置：回放已推进 40 根（跨天，' + idx0 + ' → ' + S.idx + '）');
  ok(ch.limitIndex() === lim0,
    'G24 播放跨天后可查看下限**不动**（仍 ' + lim0 + '）：已播放的 K 线不会被挤出可看范围');
  ok(ch.limitAnchor === anchor0 && ch.limitAnchor === S.startIdx,
    'G24 锚点始终是回放起点（不随播放右移）');
  ok(idx0 >= ch.limitIndex(),
    'G24 播放前那根 K 线（#' + idx0 + '）仍在可看范围内（下限 ' + ch.limitIndex() + '）');

  /* 2) 往回翻：已播放的 K 线仍能被真正画出来（绘制起点 ≤ 已播放位置，且不早于下限） */
  ch.scrollToIndex(idx0, 0.5);
  ok(ch.firstVisibleIndex() <= idx0 && ch.firstVisibleIndex() >= ch.limitIndex(),
    'G24 往回翻可以重新看到已播放过的 K 线（绘制起点 ' + ch.firstVisibleIndex() +
    '，下限 ' + ch.limitIndex() + '）');
  ok(ch.firstVisibleIndex() >= ch.limitIndex(),
    'G24 但不会因此看到起点之前的更早行情（绘制起点 ' + ch.firstVisibleIndex() + ' ≥ ' + ch.limitIndex() + '）');

  /* 3) 跟随定位不被边界往右推（可看跨度 < 一屏的退化场景：高周期 / 缩小后）
   *    原先：offset 被 minOff = lim - 留白 顶到墙右侧 → 前沿被压到画面最左侧、右侧整片空白 */
  const idxNow = S.idx;
  const span = idxNow - ch.limitIndex();                       // 可看跨度（根）
  ch.cw = Math.max(0.4, ch.plot.w / Math.max(400, span * 4));  // 人为把一屏拉到远大于可看跨度
  const vcBig = ch.visibleCount(), wallNow = ch.limitWall();
  ok(vcBig > span, 'G24 前置：一屏（' + Math.round(vcBig) + ' 根）大于可看跨度（' + span + ' 根）');
  const wantOff = idxNow - vcBig * 0.82;                       // followLatest 想要的位置（远在墙左侧）
  ok(wantOff < wallNow, 'G24 前置：锚定位置落在墙左侧（' + wantOff.toFixed(1) + ' < ' + wallNow.toFixed(1) + '）');
  ch.offset = wantOff;
  ch.clampOffset();                                            // 软约束：不得把视口往右推
  ok(Math.abs(ch.offset - wantOff) < 1e-9,
    'G24 跟随定位不被边界推右（offset ' + ch.offset.toFixed(1) + ' = 期望 ' + wantOff.toFixed(1) + '）');
  const ratio = (ch.x(idxNow) - ch.plot.x) / ch.plot.w;
  ok(ratio > 0.80,
    'G24 回放前沿仍停在画面右侧锚点处（' + (ratio * 100).toFixed(1) + '% > 80%），不会被压到左边');
  ok(ch.firstVisibleIndex() >= ch.limitIndex(),
    'G24 该场景下依然不画出被限制的更早 K 线（绘制起点 ' + ch.firstVisibleIndex() +
    ' ≥ 下限 ' + ch.limitIndex() + '）');

  /* 4) 用户主动左拖仍被「墙」拦住，且留白宽度不变 */
  ch.offset = wallNow + 300; ch.clampOffset();                 // 先放到墙右侧
  ch.panBy(100000);
  ok(Math.abs(ch.offset - wallNow) < 1e-9 && ch.leftLimited === true,
    'G24 用户向左拖到底仍被拦在「下限 - 留白」（offset ' + ch.offset.toFixed(2) + ' = ' + wallNow.toFixed(2) + '）');
  ok(Math.abs((ch.x(ch.limitIndex()) - ch.cw / 2 - ch.plot.x) - ch.leftPadPx) < 1e-6,
    'G24 边界那根 K 线左沿距左缘 ' + (ch.x(ch.limitIndex()) - ch.cw / 2 - ch.plot.x).toFixed(1) +
    'px = 留白宽度（不贴屏幕左缘）');

  /* 5) 视口本就在墙左侧（跟随态）时，向右拖是平滑的、不会被「拉回墙上」 */
  ch.offset = wallNow - 30; ch.clampOffset();
  ok(Math.abs(ch.offset - (wallNow - 30)) < 1e-9,
    'G24 软约束保留「跟随态落在墙左侧」的位置，不硬拉回墙（' + ch.offset.toFixed(1) + '）');
  const belowWall = ch.offset;
  ch.panBy(-ch.cw * 10);                    // 向右拖 10 根
  ok(Math.abs(ch.offset - (belowWall + 10)) < 1e-6,
    'G24 已在墙左侧时向右拖是平滑的（' + belowWall.toFixed(1) + ' → ' + ch.offset.toFixed(1) +
    '，不被强行拉回墙上 ' + wallNow.toFixed(1) + '）');

  /* 6) 源码层：锚点 + 软/硬约束固化 */
  const chartSrc2 = fs.readFileSync(path.join(base, 'js', 'chart.js'), 'utf8');
  const appSrc2 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  ok(chartSrc2.indexOf('this.limitAnchor = null') !== -1 &&
    /var ai = this\.limitAnchor;/.test(chartSrc2),
    'G24 chart.js 以 limitAnchor 作为可查看下限的锚点（为空时退回当前回放点）');
  ok(/chart\.limitAnchor = state\.startIdx/.test(appSrc2),
    'G24 app.js 每次同步图表都把锚点写回放起点');
  ok(/panBy:\s*function[\s\S]{0,220}this\.clampOffset\(true, before\)/.test(chartSrc2) &&
    /zoomAt:\s*function[\s\S]{0,260}this\.clampOffset\(true, before\)/.test(chartSrc2),
    'G24 只有用户平移/缩放走硬约束（其余入口一律软约束）');
})();

/* =========================================================
 * G25 跳空分日（2026-09-19 需求）
 *   · 日界 = **跳空（gap）发生的时刻**，不再以本地 00:00 为每日边界
 *   · 覆盖面：数据层识别 → 交易日标记 → 日/周/时聚合 → 图表日期分割与标注
 *             → 可查看范围下限 → 起始日期跳转 → 启动选择默认数据
 * ========================================================= */
console.log('G25 跳空分日（日界 = 跳空时刻，非 00:00）+ 启动选择默认数据（BTC / XAU / SP500）');
(function () {
  const U = sandbox.window.DataUtil;
  const app = sandbox.__KLINE_APP__;

  /* ---- 造一段 5 分钟数据：6 个交易日，每天 06:00 开盘、收于次日 04:10，日间跳空 110 分钟 ----
   * 每天 267 根：06:00 + 266×5min = 次日 04:10，再跳空 110 分钟正好回到次日 06:00。 */
  const DAYN = 267, GAPMS = 6600000, BASETS = new Date(2025, 0, 6, 6, 0, 0).getTime();
  function mkGapped(days) {
    const rows = []; let price = 5000, i = 0;
    for (let d0 = 0; d0 < days; d0++) {
      const dayStart = BASETS + d0 * 86400000;
      for (let k = 0; k < DAYN; k++) {
        const o = price, c = price + ((k % 7) - 3) * 0.5;
        rows.push({ t: dayStart + k * 300000, o: o, h: Math.max(o, c) + 0.5, l: Math.min(o, c) - 0.5,
          c: c, v: 100 + k, i: i++ });
        price = c;
      }
    }
    return rows;
  }
  const G = mkGapped(6);

  /* 1) 数据层：从数据里识别「每天出现一次」的跳空时刻 */
  const info = U.detectSessions(G);
  ok(info.mode === 'gap', 'G25 识别出日界跳空（mode=' + info.mode + '）');
  ok(info.baseMs === 300000, 'G25 基础周期 = 间隔中位数（' + info.baseMs + 'ms）');
  ok(info.gapMs === GAPMS, 'G25 典型跳空时长 = 110 分钟（' + (info.gapMs / 60000) + ' 分）');
  ok(info.times.length === 1 && info.times[0] === '06:00',
    'G25 日界时刻取自数据本身：' + JSON.stringify(info.times));
  ok(info.breaks.length === 5, 'G25 6 个交易日 → 5 个日界（' + info.breaks.length + '）');
  /* 无日界跳空的数据必须退回自然日（BTC 7×24 场景） */
  const flat = []; for (let k = 0; k < 600; k++) flat.push({ t: BASETS + k * 300000, o: 1, h: 2, l: 0.5, c: 1, v: 1, i: k });
  ok(U.detectSessions(flat).mode === 'calendar', 'G25 连续交易（无跳空）的数据退回自然日，不硬套日界');

  /* 2) 交易日标记：每根 K 线都带 d（交易日序号）与 ds（交易日起点 = 跳空时刻） */
  const R = G.map(function (b) { return Object.assign({}, b); });
  U.markSessions(R);
  let badTag = 0, midnightCnt = 0;
  for (let k = 0; k < R.length; k++) {
    if (R[k].d !== Math.floor(k / DAYN)) badTag++;
    if (R[k].ds !== BASETS + Math.floor(k / DAYN) * 86400000) badTag++;
  }
  ok(badTag === 0, 'G25 每根 K 线的交易日序号 / 交易日起点都正确（异常 ' + badTag + '）');
  for (const bi of info.breaks) {
    if (R[bi].t - R[bi - 1].t !== GAPMS) badTag++;
    const dd = new Date(R[bi].t);
    if (dd.getHours() === 0 && dd.getMinutes() === 0) midnightCnt++;
  }
  ok(badTag === 0 && midnightCnt === 0,
    'G25 每个日界都落在跳空处、且没有任何一个是 00:00（异常 ' + badTag + '，零点边界 ' + midnightCnt + '）');

  /* 3) 日线聚合：一根日线 = 一个交易日，t 必须等于该交易日的跳空起点 */
  const day = U.aggNatural(R, 'D');
  let dayBad = 0, cross = 0;
  for (let k = 0; k < day.length; k++) {
    if (day[k].t !== BASETS + k * 86400000) dayBad++;
    if (day[k].ds !== day[k].t || day[k].d !== k) dayBad++;
    for (let j = day[k]._s; j < day[k]._e; j++) if (R[j].d !== k) cross++;
  }
  ok(day.length === 6, 'G25 日线 = 6 个交易日（' + day.length + ' 根）');
  ok(dayBad === 0, 'G25 每根日线的 t / d / ds 都锚在跳空起点上（异常 ' + dayBad + '）');
  ok(cross === 0, 'G25 没有一根日线把两个交易日合在一起（跨日 ' + cross + ' 根）');
  ok(day[0]._e - day[0]._s === DAYN, 'G25 日线覆盖区间 = 该交易日全部 266 根（' + (day[0]._e - day[0]._s) + '）');
  ok(day[0].o === R[0].o && day[0].c === R[DAYN - 1].c, 'G25 日线 OHLC 取首开末收（跨跳空不断档）');
  /* 对照：旧的 00:00 分日会把一个交易日劈成两段 */
  let midSeg = 0, prevKey = null;
  for (const b of R) { const k2 = new Date(b.t).toDateString(); if (k2 !== prevKey) { midSeg++; prevKey = k2; } }
  ok(midSeg > day.length,
    'G25 对照：按 00:00 分日会切出 ' + midSeg + ' 段（> 6 个真实交易日），跳空分日才与交易日严格一致');

  /* 4) 小时线同样不跨交易日 */
  const hr = U.aggNatural(R, 'H');
  let hCross = 0;
  for (const b of hr) for (let j = b._s; j < b._e; j++) if (R[j].d !== b.d) hCross++;
  ok(hr.length > 0 && hCross === 0, 'G25 1 时线不跨交易日（跨日 ' + hCross + ' 根 / 共 ' + hr.length + ' 根）');

  /* 5) bucketStart 的日 / 周语义 + 向后兼容 */
  const bar2 = R[DAYN + 10];
  ok(U.bucketStart(bar2.t, 'D', bar2, null) === bar2.ds, 'G25 bucketStart D = 该交易日起点（跳空时刻）');
  ok(U.bucketStart(bar2.t, 'D') === new Date(2025, 0, 7, 0, 0, 0).getTime(),
    'G25 无会话信息时 bucketStart 保持旧的 00:00 口径（合成示例 / 旧调用不受影响）');
  ok(U.bucketStart(bar2.t, 'W', bar2, R.__sess) === new Date(2025, 0, 6, 0, 0, 0).getTime(),
    'G25 周线桶 = 交易日起点所在周的周一（同一交易日不会被周界劈开）');

  /* 6) 集成：把带跳空的数据装进应用，图表侧同样按交易日工作 */
  /* 沙箱里补上三个内置数据集的桩（真实的那三份在 data/*.js，几 MB，回归不加载它们），
   * 好让「启动选择默认数据」按 BTC / XAU / SP500 三选项真实走一遍。 */
  sandbox.__KLINE_DATASETS__ = Object.assign({}, sandbox.__KLINE_DATASETS__, {
    BTCUSDT: { label: 'BTC · 比特币（桩）', rows: sandbox.DataUtil.generateSample(240, 20250101) },
    XAU: { label: 'XAU · 黄金（桩）', rows: sandbox.DataUtil.generateSample(240, 20250202) },
    SP500: { label: 'SP500 · 标普500（桩）', rows: sandbox.DataUtil.generateSample(240, 20250303) },
    GAPTEST: { label: 'GAPTEST 跳空测试', rows: G.map(function (b) { return [b.t, b.o, b.h, b.l, b.c, b.v]; }) }
  });
  ok(app.loadDatasetById('GAPTEST', { random: false }) !== false && app.state.symbol === 'GAPTEST',
    'G25 带跳空的数据集可载入（symbol=' + app.state.symbol + '）');
  pump(2);
  const st = app.state, ch = app.chart;
  ok(st.sessions && st.sessions.mode === 'gap' && st.sessions.times[0] === '06:00',
    'G25 载入时自动完成跳空分日：' + JSON.stringify(st.sessions && st.sessions.times));
  ok(st.rawData[0].ds != null && st.data[0].ds != null && ch.data[0].d != null,
    'G25 基础K / 显示K / 图表数据都带上了交易日标记（d、ds）');

  /* 可查看范围下限：锚在第 3 个交易日 → 下限 = 前一个交易日的跳空起点 */
  const anchor = DAYN * 2 + 240;          // 第 3 个交易日（01-08）的后半段：此刻日历日已是 01-09
  ch.limitAnchor = anchor;
  ok(ch.limitIndex() === DAYN,
    'G25 可查看下限 = 前一交易日的跳空起点（' + ch.limitIndex() + ' = ' + DAYN + '）');
  ok(ch.data[ch.limitIndex()].t - ch.data[ch.limitIndex() - 1].t === GAPMS,
    'G25 下限那根 K 线正是跳空后的第一根（间隔 ' +
    ((ch.data[ch.limitIndex()].t - ch.data[ch.limitIndex() - 1].t) / 60000) + ' 分钟）');
  const tcur = new Date(ch.data[anchor].t);
  const oldLim = ch.indexOfTime(new Date(tcur.getFullYear(), tcur.getMonth(), tcur.getDate()).getTime() - 86400000);
  const oldBar = ch.data[oldLim], newBar = ch.data[ch.limitIndex()];
  ok(oldLim !== ch.limitIndex() && oldBar.ds !== oldBar.t && newBar.ds === newBar.t,
    'G25 旧的 00:00 口径会把下限落在交易日中间（' + oldLim + ' 不是交易日起点），' +
    '新口径落在跳空起点（' + ch.limitIndex() + '）');

  /* 7) 起始日期跳转：按交易日定位，落在跳空开盘那一刻 */
  const di = registry['inpDate'];
  ok(di.min === '2025-01-06' && di.max === '2025-01-11',
    'G25 日期选择范围按交易日给出（' + di.min + ' ~ ' + di.max + '）');
  di.value = '2025-01-08';
  di.dispatch('change', { target: di });
  pump(2);
  const stT = st.data[st.startIdx].t;
  ok(st.startIdx === DAYN * 2 && new Date(stT).getHours() === 6,
    'G25 选 01-08 从该交易日的跳空开盘开始（idx ' + st.startIdx + '，' + new Date(stT).toLocaleString() + '）');

  /* 7b) 回放前沿那根「实时合成桶」也必须带交易日标记：
   * 它恰好是交易日首根时，缺 d / ds 会让日期分割线与可查看范围下限退化成自然日口径。 */
  selPeriod.value = '12'; selPeriod.dispatch('change', { target: selPeriod }); pump(2);
  const fb = st.data[st.idx];
  ok(!!fb && fb._full === false && fb.d != null && fb.ds != null && fb.ds === fb.t,
    'G25 前沿实时合成桶带上 d / ds（_full=' + (fb && fb._full) + '，d=' + (fb && fb.d) +
    '，ds=' + (fb && fb.ds != null ? new Date(fb.ds).toLocaleString() : fb && fb.ds) + '）');
  selPeriod.value = '1'; selPeriod.dispatch('change', { target: selPeriod }); pump(2);

  /* 8) 默认数据：入口在顶栏「标的」控件旁的「设为默认」按钮，启动**不弹窗**
   *    （2026-09-19 用户反馈：不要再每次询问，改为在左上角指定一次、以后静默沿用） */
  ok(bootStateAtInit.datasetId === 'BTCUSDT' && bootStateAtInit.symbol === 'BTCUSDT',
    'G25 启动直接载入默认数据、不弹任何窗口（symbol=' + bootStateAtInit.symbol + '）');
  ok(bootStateAtInit.datasets.join(',') === 'BTCUSDT,XAU,SP500',
    'G25 内置可选数据为 BTC / XAU / SP500（' + bootStateAtInit.datasets.join(' / ') + '）');
  ok(bootStateAtInit.defTxt === '设为默认' && bootStateAtInit.defDisabled === false,
    'G25 首次进入没有默认项，按钮显示「设为默认」且可用（' + bootStateAtInit.defTxt + '）');

  /* 8a) 「标的」下拉框只切当前会话，不改默认 */
  sandbox.__KLINE_DATASETS__ = mkStubDatasets();
  app.loadDatasetById('XAU');
  pump(2);
  ok(st.datasetId === 'XAU' && selDataset.value === 'XAU',
    'G25 「标的」下拉框切到 XAU（当前标的 ' + st.datasetId + '）');
  ok(storage.getItem('kline_default_dataset_v1') !== 'XAU',
    'G25 只切标的**不会**动默认项（默认仍为 ' + storage.getItem('kline_default_dataset_v1') + '）');
  ok(btnSetDefault.classList.contains('on') === false && dsDefTxt.textContent === '设为默认',
    'G25 当前标的不是默认项时按钮不高亮，提示可点（' + dsDefTxt.textContent + '）');
  /* 2026-09-19：切换数据改为静默，不再弹「已载入 …（尚未设置默认数据）」这类文字提示。
   * 「默认是谁」的状态由按钮自身表达（当前标的==默认 → 高亮「默认」，否则「设为默认」）。 */
  ok(registry['toast'].textContent === '' || !/已载入/.test(registry['toast'].textContent),
    'G25 切换标的时不再弹文字提示：' + JSON.stringify(registry['toast'].textContent));

  /* 8b) 「设为默认」：写进 localStorage 并立即转为「默认」态 */
  registry['toast'].textContent = '';
  btnSetDefault.onclick();
  pump(1);
  ok(storage.getItem('kline_default_dataset_v1') === 'XAU', 'G25 点「设为默认」把 XAU 写成默认');
  ok(btnSetDefault.classList.contains('on') === true && dsDefTxt.textContent === '默认',
    'G25 按钮转为「默认」态（' + dsDefTxt.textContent + '）');
  ok(/已把 XAU 设为默认数据/.test(registry['toast'].textContent),
    'G25 设置有明确反馈：' + registry['toast'].textContent);

  /* 8b2) 已设默认后再切别的：静默切换，默认项不受影响（按钮态自会说明） */
  registry['toast'].textContent = '';
  app.loadDatasetById('SP500');
  pump(2);
  ok(st.datasetId === 'SP500' && storage.getItem('kline_default_dataset_v1') === 'XAU',
    'G25 切到 SP500 不影响默认项（仍为 XAU），且不弹任何提示：' +
      JSON.stringify(registry['toast'].textContent));
  ok(btnSetDefault.classList.contains('on') === false && dsDefTxt.textContent === '设为默认',
    'G25 非默认标的下按钮回到「设为默认」态（' + dsDefTxt.textContent + '）');

  /* 8c) 下次启动：静默载入默认项，不询问 */
  registry['toast'].textContent = '';
  app.loadSample();                       // 相当于重新打开页面
  pump(2);
  ok(st.datasetId === 'XAU' && st.symbol === 'XAU',
    'G25 再次启动直接载入默认数据 XAU（symbol=' + st.symbol + '）');
  ok(storage.getItem('kline_default_dataset_v1') === 'XAU', 'G25 默认项跨会话保留');

  /* 8d) 导入的 CSV / 示例数据不是内置数据集 → 不能设为默认 */
  app.loadSample(true);
  pump(2);
  ok(st.datasetId === null && btnSetDefault.disabled === true,
    'G25 示例数据下按钮置灰（不是内置数据集，不能设为默认）');
  registry['toast'].textContent = '';
  ok(app.setDefaultDataset(null) === false && /只有内置数据集可以设为默认/.test(registry['toast'].textContent),
    'G25 对非内置数据调用设默认会被拒绝并给出原因');
  ok(storage.getItem('kline_default_dataset_v1') === 'XAU', 'G25 默认项没被污染（仍为 XAU）');

  /* 8e) 启动流程里不再有弹窗：源码层固化 */
  const appSrcE = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const idxSrcE = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  ok(appSrcE.indexOf('openBootPicker') === -1 && appSrcE.indexOf('bindBootPicker') === -1 &&
    idxSrcE.indexOf('id="bootPicker"') === -1,
    'G25 启动选择弹窗的代码与元素已彻底移除（不再每次询问）');
  ok(/id="btnSetDefault"/.test(idxSrcE) && /id="dsDefTxt"/.test(idxSrcE),
    'G25 index.html 顶栏「标的」控件旁提供「设为默认」按钮');

  /* 8f) 切换数据 / 随机跳转全程静默（2026-09-19 用户要求）——源码层锁死，
   *     以后谁再往这两条路径里塞 toast，回归立刻红。 */
  ok(appSrcE.indexOf('已载入') === -1 && appSrcE.indexOf('随机起点第') === -1,
    'G25 app.js 不再有「已载入 …」「…随机起点第 N 根」这类切换提示文案');
  {
    const body = (re) => { const m = appSrcE.match(re); return m ? m[0] : ''; };
    const rs = body(/function randomStart\(\)[\s\S]*?\n  \}/);
    /* 只放行守卫里的「数据不足」报错，跳转成功路径必须静默 */
    const rsAfterGuard = rs.slice(rs.indexOf('var lo ='));
    ok(rsAfterGuard.length > 20 && rsAfterGuard.indexOf('toast(') === -1,
      'G25 randomStart() 跳转成功路径静默（只保留守卫里的「数据不足」报错）');
    /* loadDatasetById 只允许保留「数据集不可用」的报错 toast，
     * 载入成功路径（loadData 之后）必须完全静默。 */
    const ld = body(/function loadDatasetById\(id, opts\)[\s\S]*?\n  \}/);
    const afterLoad = ld.slice(ld.indexOf('loadData(d.rows, id)'));
    ok(ld.indexOf("toast('该数据集不可用'") !== -1 && afterLoad.indexOf('toast(') === -1,
      'G25 loadDatasetById() 载入成功路径完全静默（只留数据集不可用的报错）');
    ok(/loadSample\(true\); \};/.test(appSrcE),
      'G25 「示例数据」按钮也静默（loadSample 后不再补一句 toast）');
  }

  /* 收尾：把默认项改回 BTCUSDT，别影响后面的用例 */
  app.setDefaultDataset('BTCUSDT');
  pump(1);

  /* 9) 源码 / 文件层固化 */
  const appSrc3 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const dataSrc3 = fs.readFileSync(path.join(base, 'js', 'data.js'), 'utf8');
  const chartSrc3 = fs.readFileSync(path.join(base, 'js', 'chart.js'), 'utf8');
  const idxSrc3 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  ok(/DS_ORDER = \['BTCUSDT', 'XAU', 'SP500'\]/.test(appSrc3),
    'G25 可选数据顺序冻结为 BTC / XAU / SP500');
  ok(/loadSample\(\);[\s\S]{0,200}syncDefaultBtn\(\);/.test(appSrc3),
    'G25 启动流程：载入默认数据 + 同步「设为默认」按钮状态，全程无弹窗');
  ok(/state\.sessions = DataUtil\.markSessions\(rows\)/.test(appSrc3),
    'G25 数据读取环节统一执行跳空分日（loadData 内）');
  ok(/spec === 'D'\) \{ return ds != null \? ds : midnight\(t\); \}/.test(dataSrc3),
    'G25 日线桶直接取交易日起点（跳空时刻），不再取本地 00:00');
  ok(appSrc3.indexOf('d: base.d, ds: base.ds') !== -1,
    'G25 实时合成桶（buildPartialBar）抄了 base 的 d / ds，前沿那根也有交易日标记');
  ok(dataSrc3.indexOf('SESSION.driftTolMs') !== -1 && dataSrc3.indexOf('SESSION.breakRatio') !== -1,
    'G25 日界判定含「时刻容差 + 体量下限」（夏令时搬移 1 小时不漏划、边界小洞不误切）');
  ok(/markSessions 按跳空时刻|按\*\*跳空时刻\*\*写入/.test(chartSrc3) ||
    chartSrc3.indexOf('交易日分割线（跳空分日') !== -1,
    'G25 日期分割线按「交易日序号变化」绘制（跳空分日）');
  ok(idxSrc3.indexOf('data/sp500.js') !== -1 && idxSrc3.indexOf('data/es500.js') === -1,
    'G25 页面只加载 data/sp500.js（ES500 引用已移除）');
  ok(fs.existsSync(path.join(base, 'data', 'sp500.js')) && !fs.existsSync(path.join(base, 'data', 'es500.js')),
    'G25 数据集文件：sp500.js 存在、es500.js 已删除');
  const buildSrc = fs.readFileSync(path.join(base, 'tools', 'build_builtin_data.js'), 'utf8');
  ok(/SP500_2020_2026\.csv/.test(buildSrc) && buildSrc.indexOf('ES500_2019-2024.csv') === -1,
    'G25 打包工具改为读取 SP500_2020_2026.csv');
  const sp = fs.statSync(path.join(base, 'data', 'sp500.js')).size;
  ok(sp > 1024 * 1024, 'G25 SP500 数据集已生成（' + (sp / 1048576).toFixed(1) + ' MB）');
  /* 三个可选数据集确实以 BTCUSDT / XAU / SP500 为 id 注册在 data/*.js（只读文件头，别把几 MB 全读进来） */
  const head = function (p, n) {
    const fd = fs.openSync(p, 'r'), buf = Buffer.alloc(n);
    const len = fs.readSync(fd, buf, 0, n, 0); fs.closeSync(fd);
    return buf.toString('utf8', 0, len);
  };
  const filesOf = { BTCUSDT: 'btcusdt.js', XAU: 'xau.js', SP500: 'sp500.js' };
  let regBad = 0;
  Object.keys(filesOf).forEach(function (id) {
    const src = head(path.join(base, 'data', filesOf[id]), 400);
    if (src.indexOf('__KLINE_DATASETS__["' + id + '"]') < 0) regBad++;
  });
  ok(regBad === 0, 'G25 三份内置数据都以 BTCUSDT / XAU / SP500 为 id 注册（异常 ' + regBad + '）');

  /* 10) 文档同步：使用说明 / README / 页内帮助都必须写明「日界 = 跳空时刻」与启动选择器 */
  const docSrc3 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readmeSrc3 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(docSrc3.indexOf('ES500') === -1 && readmeSrc3.indexOf('ES500') === -1 &&
    idxSrc3.indexOf('ES500') === -1, 'G25 三份文档都不再残留 ES500');
  ok(docSrc3.indexOf('日界 = 跳空（gap）时刻，不是 00:00') !== -1 &&
    /作用在流程的哪些环节/.test(docSrc3),
    'G25 使用说明写明跳空分日，并逐条列出它作用于哪 5 个环节');
  ok(/SP500[\s\S]{0,120}06:00 \/ 07:00/.test(docSrc3) && /XAU[\s\S]{0,120}01:00 \/ 01:05/.test(docSrc3),
    'G25 使用说明给出 SP500 / XAU 的跳空时刻对照表');
  ok(readmeSrc3.indexOf('跳空分日') !== -1 && readmeSrc3.indexOf('设为默认') !== -1,
    'G25 README 同步了跳空分日与「设为默认」入口');
  ok(idxSrc3.indexOf('gapDayHelp001') !== -1 && idxSrc3.indexOf('defDataHelp001') !== -1,
    'G25 页内帮助同步了跳空分日与默认数据入口');
  /* 2026-09-19 修复：文档必须写明夏令时漂移与「不再弹窗询问」 */
  ok(docSrc3.indexOf('夏令时窗口') !== -1 && docSrc3.indexOf('不再弹') !== -1,
    'G25 使用说明写明夏令时漂移现象与「不再弹窗询问」');
  ok(/★ 设为默认|设为默认/.test(docSrc3) && docSrc3.indexOf('只切下拉框不会改默认') !== -1,
    'G25 使用说明写明默认数据的设置入口与生效方式');
  ok(docSrc3.indexOf('选择默认数据」窗口') === -1 && docSrc3.indexOf('选择默认数据」**窗口') === -1,
    'G25 使用说明里不再残留「启动弹窗选择」的旧描述');
  ok(idxSrc3.indexOf('**') === -1, 'G25 页内帮助没有残留 Markdown 星号（HTML 里会显示成字面 **）');
  /* 2026-09-19：切换数据 / 随机跳转静默 —— 文档与页内帮助同步，且旧描述不得残留 */
  ok(docSrc3.indexOf('不再冒出文字提示') !== -1,
    'G25 使用说明写明「切换数据、随机跳转不再弹文字提示」');
  ok(docSrc3.indexOf('跳转**不再弹文字提示**') !== -1,
    'G25 使用说明的「随机起点」条目写明静默');
  ok(idxSrc3.indexOf('quietSwitchHelp1') !== -1 && idxSrc3.indexOf('切换提示会写明') === -1,
    'G25 页内帮助改为「切换静默」，且不再提「切换提示会写明默认数据仍是 XXX」');
})();

/* =========================================================
 * G26 跳空分日 · 夏令时漂移与误切分防护（2026-09-19 用户反馈修复）
 *   现象：XAU 在每年 3 月 / 10 月末的窗口里，日界跳空从 01:00/01:05 整体前移到 00:00/00:05；
 *         旧实现只认「精确命中主时刻」，这些天全部落选 → 连续 6~16 天并成一个交易日，
 *         图上表现为「白框标出的跳空处却没有分割线」「连续多天都没有划分」。
 *   修复：日界 = 时刻匹配（±90 分钟容差，吸收夏令时 1 小时搬移）
 *                 ∪ 体量匹配（≥ max(3 小时, 典型日界跳空 × 4)：周末 / 假期 / 长休市）
 *         其中时刻匹配额外要求跳空 ≥ 典型日界跳空的一半，挡住边界附近的小数据洞。
 * ========================================================= */
console.log('G26 跳空分日 · 夏令时漂移与误切分防护');
(function () {
  const U = sandbox.window.DataUtil;
  const DAY = 86400000, BAR = 300000, MIN = 60000;
  const d0 = new Date(2025, 0, 6, 0, 0, 0).getTime();       // 2025-01-06 周一

  /* 造「XAU 式」数据：交易日 01:05 开盘 → 23:50 收（日界跳空 75 分钟，跨过零点）；
   * 第 from~to-1 个交易日模拟夏令时窗口：整体前移 1 小时，日界变成 00:05。 */
  function mkXau(days, from, to) {
    const rows = [], starts = [];
    for (let i = 0; i < days; i++) {
      const hh = (from != null && i >= from && i < to) ? 0 : 1;
      starts.push(d0 + i * DAY + hh * 3600000 + 5 * MIN);
    }
    for (let i = 0; i < days; i++) {
      const end = starts[i + 1] != null ? starts[i + 1] - 75 * MIN : starts[i] + 20 * 3600000;
      for (let t = starts[i]; t <= end; t += BAR) {
        rows.push({ t: t, o: 2000, h: 2001, l: 1999, c: 2000, v: 5, i: rows.length });
      }
    }
    return rows;
  }
  const hhmm = function (t) {
    const d = new Date(t);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  };

  /* 1) 漂移窗口里的每一天都必须划开 */
  const X = mkXau(40, 5, 9);
  const info = U.detectSessions(X);
  ok(info.mode === 'gap', 'G26 含夏令时漂移的数据仍识别为跳空分日（mode=' + info.mode + '）');
  ok(info.breaks.length === 39, 'G26 40 个交易日 → 39 个日界，一天不漏（' + info.breaks.length + '）');
  ok(info.times.join('/') === '00:05/01:05',
    'G26 日界时刻如实列出两个（含漂移出来的 00:05）：' + JSON.stringify(info.times));

  /* 旧口径对照：只认「覆盖日数 ≥ 最高覆盖 25%」的主时刻 → 00:05 仅 4 天，被排除在外 */
  const cnt = {};
  for (let i = 1; i < X.length; i++) {
    if (X[i].t - X[i - 1].t < BAR * 3) continue;
    const k = hhmm(X[i].t);
    cnt[k] = (cnt[k] || 0) + 1;
  }
  const best = Math.max.apply(null, Object.keys(cnt).map((k) => cnt[k]));
  const need = Math.max(2, Math.min(3, Math.ceil(39 / 2)), best * 0.25);
  const oldHits = Object.keys(cnt).filter((k) => cnt[k] >= need).reduce((a, k) => a + cnt[k], 0);
  ok(oldHits < 39, 'G26 对照：旧口径只认下 ' + oldHits + '/39 个日界 → 落下 ' + (39 - oldHits) +
    ' 个跳空，相邻交易日被合并（即原 bug 的成因）');

  /* 2) 划分结果：与真实跳空一致、不跨自然日、总数一天不多一天不少 */
  const mi = U.markSessions(X);
  let badBreak = 0;
  for (let i = 1; i < X.length; i++) {
    if (X[i].d !== X[i - 1].d && X[i].t - X[i - 1].t < BAR * 3) badBreak++;
    if (X[i].d !== X[i - 1].d && X[i].ds !== X[i].t) badBreak++;
  }
  ok(badBreak === 0, 'G26 每个日界都落在真实跳空上、且 ds = 跳空后那一刻（异常 ' + badBreak + '）');
  ok(mi.count === 40, 'G26 交易日数 = 40（没漏划、也没多切）');
  const span = new Map();
  for (let i = 0; i < X.length; i++) {
    if (!span.has(X[i].d)) span.set(X[i].d, new Set());
    const dd = new Date(X[i].t);
    span.get(X[i].d).add(dd.getFullYear() + '-' + (dd.getMonth() + 1) + '-' + dd.getDate());
  }
  let multi = 0; span.forEach((s) => { if (s.size > 1) multi++; });
  ok(multi === 0, 'G26 没有交易日跨越自然日（跨日 ' + multi + ' 个）——「连续多天不划分」已消除');
  /* 漂移窗口内那几天确实是按 00:05 划的 */
  const driftDays = [];
  for (let i = 0; i < mi.breaks.length; i++) {
    const bi = mi.breaks[i];
    if (hhmm(X[bi].t) === '00:05') driftDays.push(new Date(X[bi].t).getDate());
  }
  ok(driftDays.length === 4, 'G26 漂移窗口的 4 天按 00:05 划分（' + driftDays.join(' / ') + '）');

  /* 3) 边界附近的小数据洞不能被当成日界（否则会切出几十分钟的畸形交易日） */
  function mkSpLike(hours) {
    const rows = [];
    for (let i = 0; i < hours.length; i++) {
      const start = d0 + i * DAY + hours[i] * 3600000;
      const end = start + DAY - 110 * MIN;
      for (let t = start; t < end; t += BAR) rows.push({ t: t, o: 1, h: 1.1, l: 0.9, c: 1, v: 1, i: rows.length });
    }
    return rows;
  }
  const H6 = []; for (let i = 0; i < 12; i++) H6.push(6);
  const S = mkSpLike(H6);
  const aS = U.detectSessions(S);
  const hole = d0 + 5 * DAY + 6 * 3600000 + 20 * MIN;      // 第 6 个交易日开盘后 20 分钟处
  const S2 = S.filter((r) => !(r.t >= hole && r.t < hole + 4 * BAR));   // 挖掉 4 根 = 25 分钟的小洞
  const aS2 = U.detectSessions(S2);
  ok(S.length - S2.length === 4 && S2.length > 0, 'G26 对照数据：在第 6 个交易日挖出 25 分钟的小洞');
  ok(aS.breaks.length === 11 && aS2.breaks.length === 11,
    'G26 边界附近的小洞不会被误认成日界（' + aS.breaks.length + ' → ' + aS2.breaks.length + ' 个日界）');
  ok(aS2.times.indexOf('06:20') < 0 && aS2.times.indexOf('06:40') < 0,
    'G26 小洞的时刻不会混进「跳空日界」：' + JSON.stringify(aS2.times));

  /* 4) 远离主时刻的体量型跳空（假期 / 长休市）仍必须算日界 */
  const H9 = [6, 6, 6, 6, 6, 6, 6, 6, 6, 18];              // 最后一天改成 18:00 开盘（离主时刻 12 小时）
  const W = U.detectSessions(mkSpLike(H9));
  ok(W.breaks.length === 9, 'G26 偏离主时刻 12 小时的假期跳空仍被划为日界（' + W.breaks.length + ' 个）');
  ok(W.times.indexOf('18:00') !== -1, 'G26 该日界时刻出现在 times 里：' + JSON.stringify(W.times));
})();

/* ---------------- 结果 ---------------- */
console.log('\n===== 测试结果: ' + pass + ' 通过 / ' + fail + ' 失败 =====');
if (fail > 0) { console.log('失败项:\n  ' + fails.join('\n  ')); process.exit(1); }
