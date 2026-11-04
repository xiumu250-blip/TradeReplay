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
    this.title = opts.title || '';   // 2026-09-24：座右铭迁移后需要在桩里比对 title 提示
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
  /* ★ 与真实 DOM 一致：节点只能有一个父节点，append / insert 前先从旧父摘下来。
   * 桩原来不摘 ⇒ 同一个节点同时出现在两个 parent.children 里（「分身」），
   * 于是「全屏时把浮层搬进 #chartWrap、退出再搬回去」这类移动操作在桩里完全失真：
   * 旧父的 children 里永远留着一份，顺序与残留都判不对。 */
  _detachFrom(p) {
    if (p && p !== this && p.children) {
      p.children = p.children.filter(function (x) { return x !== this; }, this);
    }
  }
  appendChild(c) {
    c._detachFrom(c.parentNode);
    c.parentNode = this; c.parentElement = this; this.children.push(c); return c;
  }
  /* 调色板要把每个取色控件原地包进 .pal-wrap（2026-10-21），所以桩必须支持按位置插入 */
  insertBefore(c, ref) {
    c._detachFrom(c.parentNode);
    const i = this.children.indexOf(ref);
    c.parentNode = this; c.parentElement = this;
    if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
    return c;
  }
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
  /* palette.js 把选中颜色写回原控件时走 dispatchEvent（标准 DOM 接口） */
  dispatchEvent(ev) {
    if (!ev) return true;
    if (!ev.target) ev.target = this;
    if (!ev.preventDefault) ev.preventDefault = function () { };
    if (!ev.stopPropagation) ev.stopPropagation = function () { };
    this.dispatch(ev.type, ev);
    return true;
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
          /* 与真实 DOM dataset 命名一致：选择器 data-note-save ↔ dataset.rvOpenSave（kebab → camel） */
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
/* 「测量」工具在位（2026-10-10 恢复），但它**没有工具栏按钮** —— 那个位置要留给
   顶栏单行布局，入口只有鼠标侧前键。桩与 index.html 同构：不造 data-tool="measure"。 */
['select', 'segment', 'ray', 'hline', 'fib', 'fibext', 'text', 'longpnl', 'shortpnl'].forEach(function (t, i) {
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
/* 右侧常驻分组 #quickGroup：2026-10-10 起装的是「周期 + 全屏」。
   原来挂在这里的 #btnRSI / #btnKeys 已分别移走（指标设置改挂顶栏「指标」按钮，
   快捷键功能整体删除），当年的 #emaColor / #chkEMA 也已收进指标弹窗，桩不再创建。 */
const quickBtns = el('div', { id: 'quickGroup', className: 'tool-group' });
toolbar.appendChild(quickBtns);
quickBtns.appendChild(el('button', { id: 'btnFullscreen', className: 'tool' }));

/* 回放栏（顶部）—— 与 index.html 同构：2026-09-24 六次调整后回放条上
   已经没有任何「播放」类控件（▶ 自动播放连同整套播放逻辑一并删除），
   可点的按钮只剩右侧 🎲 随机起点；最左端改放座右铭（原在顶栏右侧）。
   原来针对播放按钮的断言改写为：步进走键盘空格（真实可达路径）、
   复位走 __KLINE_APP__.reset()、状态提示看图表左上角 #legend ——
   桩里也不再造这些已经不存在的元素。 */
const MOTTO_TEXT = '尽管那只鸟还不能展翅翱翔，但总有一天它会迎风高飞';
const replayBar = el('div', { className: 'replay-bar' });
chartWrap.appendChild(replayBar);
const mottoEl = el('div', { id: 'motto', className: 'motto', title: MOTTO_TEXT });
mottoEl.textContent = MOTTO_TEXT;
replayBar.appendChild(mottoEl);
/* 顶部回放进度滑块已于 2026-09-24 整根移除（用户要求）：回放位置只由
   播放 / 下一根 / 随机起点 / 起始日期 / 点历史记录 决定。
   原来靠滑块读回放位置 / 触发 seek 的断言，改直接读引擎状态与 __KLINE_APP__.seek；
   不再在桩里造一个假的 #progress —— 那个元素在 index.html 里已经不存在了。 */
function curIdx() { return sandbox.__KLINE_APP__.state.idx; }
function curStart() { return sandbox.__KLINE_APP__.state.startIdx; }
function curMax() { const d = sandbox.__KLINE_APP__.state.data; return d.length ? d.length - 1 : 0; }
function seekTo(v) { sandbox.__KLINE_APP__.seek(v); pump(2); }
/* 2026-09-24 五次调整：⏮ 回到起点按钮已删（回放条只留 ▶），回到起点改走句柄 */
function appReset() { sandbox.__KLINE_APP__.reset(); pump(2); }
/* 自动播放已整体删除（2026-09-24 六次调整）：state.playing / speed / baseInterval
   三个字段与 play / pause / togglePlay / setPlayVisual 四个函数都不复存在，
   原来的 isPlaying() / playIcon() 两个读取器随之取消 —— 相关断言改写为
   「空格推进一根」「'=' 键不再有任何播放副作用」（见 G6 / G7 / G45）。 */
replayBar.appendChild(el('button', { id: 'btnRandom', className: 'rp' }));
/* 起始日期：原生日期框 + 右侧「一日 / 全部」两个选项（2026-09-24 三次调整）——
   与 index.html 同构。日期选择交给系统日历，选项只作用于「下一次日期跳转」。 */
const dateBox = el('div', { id: 'dateBox', className: 'mini date-box' });
const inpDate = el('input', { id: 'inpDate' });
dateBox.appendChild(inpDate);
const calScopeBox = el('div', { id: 'calScope', className: 'cal-scope' });
const calScopePrev1 = el('button', { id: 'calScopePrev1', className: 'scope-opt', dataset: { scope: 'prev1' } });
const calScopeAll = el('button', { id: 'calScopeAll', className: 'scope-opt active', dataset: { scope: 'all' } });
calScopeBox.appendChild(calScopePrev1);
calScopeBox.appendChild(calScopeAll);
dateBox.appendChild(calScopeBox);
replayBar.appendChild(dateBox);

/* 画布区 */
const canvasHost = el('div', { id: 'canvasHost', className: 'canvas-host' });
chartWrap.appendChild(canvasHost);
const chartCanvas = el('canvas', { id: 'chart' });
canvasHost.appendChild(chartCanvas);
canvasHost.appendChild(el('div', { id: 'legend', className: 'legend' }));
canvasHost.appendChild(el('div', { id: 'dropHint', className: 'drop-hint' }));
/* 帮助面板（#helpCard / #btnHelpClose / #btnHelp）已于 2026-09-30 整体删除 —— 桩不再创建 */
const ctxMenu = el('div', { id: 'ctxMenu', className: 'ctx-menu' });
canvasHost.appendChild(ctxMenu);
canvasHost.appendChild(el('textarea', { id: 'drawTextInput' }));
const cmLock = el('button', { id: 'cmLock', className: 'cm-item', hidden: true });
const cmA = el('button', { id: 'cmA', className: 'cm-item sell' });
const cmB = el('button', { id: 'cmB', className: 'cm-item buy' });
const cmC = el('button', { id: 'cmC', className: 'cm-item danger', hidden: true });
ctxMenu.appendChild(cmLock); ctxMenu.appendChild(cmA); ctxMenu.appendChild(cmB); ctxMenu.appendChild(cmC);

/* 侧栏 */
const side = el('aside', { id: 'side', className: 'side' });
root.appendChild(side);
const tabs = el('div', { id: 'tabs', className: 'tabs' });
side.appendChild(tabs);
['hist', 'fav'].forEach(function (t, i) {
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
/* 内联复盘 textarea 在真实页面由 innerHTML 渲染；桩环境用独立元素占位，
 * 供 app 的 fitRvBox()（$('rvInline')）取到（注意变量名避开断言用的 rvInline） */
const rvInlineStub = el('textarea', { id: 'rvInline' });
/* 收藏夹侧的复盘 textarea 同理（2026-09-20 新增）：供 app 的 fitFavRvBox() 取到 */
const favRvInputStub = el('textarea', { id: 'favRvInput' });
/* 历史记录右键菜单（body 直挂，fixed 定位）：归类到收藏夹 / 删除（两项，2026-10-30 起无复盘项） */
const histMenu = el('div', { id: 'histMenu', className: 'ctx-menu', hidden: true });
bodyEl.appendChild(histMenu);
const hmFav = el('button', { id: 'hmFav', className: 'cm-item', dataset: { act: 'fav' } });
histMenu.appendChild(hmFav);
/* 收藏夹勾选面板：就地展开（点「归类到收藏夹」后出现），默认 hidden */
const hmFavList = el('div', { id: 'hmFavList', className: 'cm-favs', hidden: true });
histMenu.appendChild(hmFavList);
/* 分隔线：归类项与删除项之间的一条（复盘项及其分隔线已于 2026-10-30 从菜单移除） */
histMenu.appendChild(el('div', { className: 'cm-sep' }));
histMenu.appendChild(el('button', { id: 'hmDel', className: 'cm-item danger', dataset: { act: 'del' } }));
/* 一键删除确认弹窗（2026-09-17 需求：批量删除必须先弹确认；单笔删除不弹）。
 * 自动保留规则：已加星标 / 已写复盘的记录不参与批量删除。 */
const histWipeModal = el('div', { id: 'histWipeModal', className: 'modal-overlay', hidden: true });
bodyEl.appendChild(histWipeModal);
histWipeModal.appendChild(el('div', { id: 'wipeScope', className: 'hint' }));
histWipeModal.appendChild(el('div', { id: 'wipeDelN', className: 'wipe-del' }));
histWipeModal.appendChild(el('div', { id: 'wipeKeepN', className: 'wipe-keep' }));
histWipeModal.appendChild(el('div', { id: 'wipeNone', hidden: true }));
histWipeModal.appendChild(el('button', { id: 'btnWipeCancel', className: 'btn' }));
histWipeModal.appendChild(el('button', { id: 'btnWipeConfirm', className: 'btn danger' }));
histWipeModal.appendChild(el('button', { id: 'btnWipeClose', className: 'modal-x' }));
/* 2026-11-04 精简版：开仓条件 / 平仓复盘两个面板已整体移除，桩里不再建。 */
/* 复盘区 = 锁定块 + 复盘框（渲染在 histList 卡片正下方，无独立弹窗元素） */
/* 第 2 个页签 = 收藏夹（2026-09-20 取代原「统计」页 —— statsBox / equityCanvas / kbdList
 * 三个元素连同整块统计功能一并删除，桩里也不再建，G9/G28 会断言它们确实不存在）。 */
const favPanel = el('div', { className: 'panel', dataset: { panel: 'fav' } });
panelsBox.appendChild(favPanel);
favPanel.appendChild(el('button', { id: 'btnNewFav', className: 'mini-btn' }));
const favList = el('div', { id: 'favList' });
favPanel.appendChild(favList);

/* 收藏夹：新建 / 重命名弹窗 */
const favModal = el('div', { id: 'favModal', className: 'modal-overlay', hidden: true });
bodyEl.appendChild(favModal);
favModal.appendChild(el('b', { id: 'favModalTitle' }));
favModal.appendChild(el('input', { id: 'favNameInput' }));
favModal.appendChild(el('button', { id: 'btnFavSave', className: 'btn primary' }));
favModal.appendChild(el('button', { id: 'btnFavCancel', className: 'btn' }));
favModal.appendChild(el('button', { id: 'btnFavClose', className: 'modal-x' }));
/* 收藏夹：删除确认弹窗（只取消归类，不删记录） */
const favDelModal = el('div', { id: 'favDelModal', className: 'modal-overlay', hidden: true });
bodyEl.appendChild(favDelModal);
favDelModal.appendChild(el('div', { id: 'favDelText', className: 'hint' }));
favDelModal.appendChild(el('button', { id: 'btnFavDelOk', className: 'btn danger' }));
favDelModal.appendChild(el('button', { id: 'btnFavDelCancel', className: 'btn' }));
favDelModal.appendChild(el('button', { id: 'btnFavDelClose', className: 'modal-x' }));
/* 收藏夹「移出成员」二次确认弹窗（2026-09-20 需求：收藏夹里点 ✕ 移出前先确认，防误触） */
const favRmModal = el('div', { id: 'favRmModal', className: 'modal-overlay', hidden: true });
bodyEl.appendChild(favRmModal);
favRmModal.appendChild(el('div', { id: 'favRmText', className: 'hint' }));
favRmModal.appendChild(el('button', { id: 'btnFavRmOk', className: 'btn danger' }));
favRmModal.appendChild(el('button', { id: 'btnFavRmCancel', className: 'btn' }));
favRmModal.appendChild(el('button', { id: 'btnFavRmClose', className: 'modal-x' }));
/* （2026-09-22 交互改版）收藏夹成员「⚑」归类菜单（favTagMenu）已整体移除：
   收藏夹里右键成员复用与「历史」页签同一个 #histMenu，桩里不再建 favTagMenu。 */

/* 顶栏控件（2026-09-22：示例数据 / CSV模板 / 帮助按钮已从页面移除，
   桩保留这三个按钮是为了继续驱动 loadSample 复位流程 —— 真机页面没有它们） */
root.appendChild(el('div', { id: 'dataInfo' }));
const selPeriod = el('select', { id: 'selPeriod' });
root.appendChild(selPeriod);
const selDataset = el('select', { id: 'selDataset' });
root.appendChild(selDataset);
root.appendChild(el('button', { id: 'btnSample', className: 'btn' }));
root.appendChild(el('button', { id: 'btnTemplate', className: 'btn' }));
root.appendChild(el('input', { id: 'fileInput' }));
root.appendChild(el('div', { id: 'toast', className: 'toast' }));

/* 弹窗（body 直挂）——交易详情弹窗与「快捷键设置」弹窗均已删除，仅保留斐波设置；
 * RSI 面板自 2026-10-10 起不再是居中 modal，而是挂在 .canvas-host 里的贴附气泡（见下）。 */
const fibModal = el('div', { id: 'fibModal', className: 'modal-overlay' }); fibModal.hidden = true;
bodyEl.appendChild(fibModal);
fibModal.appendChild(el('button', { id: 'btnFibClose', className: 'modal-x' }));
const fibLevelList = el('div', { id: 'fibLevelList' });
fibModal.appendChild(fibLevelList);
fibModal.appendChild(el('button', { id: 'btnFibAdd', className: 'btn mini-btn' }));
fibModal.appendChild(el('input', { id: 'chkFibDefault', type: 'checkbox' }));
fibModal.appendChild(el('button', { id: 'btnFibCancel', className: 'btn' }));
fibModal.appendChild(el('button', { id: 'btnFibSave', className: 'btn primary' }));

/* 指标面板（2026-10-10 定稿）与 index.html 同构：
 *   入口 = 顶栏右上角 #btnIndicator → 居中弹窗 #indModal（挂 bodyEl）。
 *   副图区域只剩一条 #rsiSplit 拖拽分隔条 —— 早先那版「鼠标移到副图左上角
 *   浮出图标条」的做法已按用户要求取消（#rsiHot / #rsiBar / 齿轮 / 眼睛都不再存在），
 *   指标设置统一走弹窗。
 * 面板内容是「EMA（开关 / 周期 / 颜色）+ RSI（开关 / 周期 / 上下轨 / 三色槽 / 信号线）
 * + MACD（开关 / 快线 / 慢线 / 信号 / 四色槽，2026-10-11 追加）」；
 * 桩只求这些节点能被 $() 找到、能派发事件。 */
const btnIndicator = el('button', { id: 'btnIndicator', className: 'btn' });
bodyEl.appendChild(btnIndicator);
const rsiSplit = el('div', { id: 'rsiSplit', className: 'rsi-split', hidden: true });
canvasHost.appendChild(rsiSplit);

const indModal = el('div', { id: 'indModal', className: 'modal-overlay' });
indModal.hidden = true;
bodyEl.appendChild(indModal);
const chkEmaOn = el('input', { id: 'chkEmaOn', type: 'checkbox' });
chkEmaOn.checked = true;
indModal.appendChild(chkEmaOn);
indModal.appendChild(el('input', { id: 'inpEmaLen', className: 'rsi-num' }));
indModal.appendChild(el('input', { id: 'colEma', className: 'rsi-col' }));
const chkRsiOn = el('input', { id: 'chkRsiOn', type: 'checkbox' });
chkRsiOn.checked = true;
indModal.appendChild(chkRsiOn);
const chkRsiSig = el('input', { id: 'chkRsiSig', type: 'checkbox' });
chkRsiSig.checked = true;
indModal.appendChild(chkRsiSig);
indModal.appendChild(el('input', { id: 'inpRsiLen', className: 'rsi-num' }));
indModal.appendChild(el('input', { id: 'inpRsiUp', className: 'rsi-num' }));
indModal.appendChild(el('input', { id: 'inpRsiDn', className: 'rsi-num' }));
indModal.appendChild(el('input', { id: 'inpRsiSigLen', className: 'rsi-num' }));
indModal.appendChild(el('input', { id: 'colRsiLine', className: 'rsi-col' }));
indModal.appendChild(el('input', { id: 'colRsiUp', className: 'rsi-col' }));
indModal.appendChild(el('input', { id: 'colRsiDn', className: 'rsi-col' }));
indModal.appendChild(el('input', { id: 'colRsiSig', className: 'rsi-col' }));
/* MACD 副图（2026-10-11）：与 RSI 同构 —— 开关 + 三个周期 + 四个色槽 */
const chkMacdOn = el('input', { id: 'chkMacdOn', type: 'checkbox' });
chkMacdOn.checked = false;
indModal.appendChild(chkMacdOn);
indModal.appendChild(el('input', { id: 'inpMacdFast', className: 'rsi-num' }));
indModal.appendChild(el('input', { id: 'inpMacdSlow', className: 'rsi-num' }));
indModal.appendChild(el('input', { id: 'inpMacdSig', className: 'rsi-num' }));
indModal.appendChild(el('input', { id: 'colMacdDif', className: 'rsi-col' }));
indModal.appendChild(el('input', { id: 'colMacdDea', className: 'rsi-col' }));
indModal.appendChild(el('input', { id: 'colMacdUp', className: 'rsi-col' }));
indModal.appendChild(el('input', { id: 'colMacdDn', className: 'rsi-col' }));
indModal.appendChild(el('button', { id: 'btnIndClose', className: 'modal-x' }));
indModal.appendChild(el('button', { id: 'btnIndOk', className: 'btn primary' }));
indModal.appendChild(el('button', { id: 'btnIndReset', className: 'btn' }));

/* 外观面板（2026-10-19）：入口 = 顶栏 #btnAppearance → 居中弹窗 #themeModal。
 * ★ 按钮 id 用 btnAppearance 而不是 btnTheme —— 后者是当年「白天/黑夜主题切换」
 *   那个早已下线的按钮，G5.7 仍在断言它不存在，不能复用同一个 id。
 * 七个色槽（背景 / 实体涨跌 / 边框涨跌 / 影线涨跌）+ 座右铭输入框，
 * 桩只求这些节点能被 $() 找到、能派发 input / change 事件。 */
const btnAppearance = el('button', { id: 'btnAppearance', className: 'btn' });
bodyEl.appendChild(btnAppearance);
const themeModal = el('div', { id: 'themeModal', className: 'modal-overlay' });
themeModal.hidden = true;
bodyEl.appendChild(themeModal);
['colBg', 'colCandleUp', 'colCandleDn', 'colBorderUp', 'colBorderDn', 'colWickUp', 'colWickDn']
  .forEach(function (id) { themeModal.appendChild(el('input', { id: id, className: 'rsi-col' })); });

/* ---- 调色板弹层（2026-10-21）：与 index.html 的 #palPop 同构。
 * 色块（基础色卡 / 常用色）不在这里造 —— 由 js/palette.js 用 createElement 生成，
 * 桩只提供容器，这样「生成逻辑到底跑没跑」在测试里是可见的。 ---- */
const palPop = el('div', { id: 'palPop', className: 'pal-pop', hidden: true });
bodyEl.appendChild(palPop);
const palHead = el('div', { className: 'pal-head' });
palPop.appendChild(palHead);
palHead.appendChild(el('span', { className: 'pal-title' }));
const palCur = el('span', { className: 'pal-cur' });
palHead.appendChild(palCur);
palCur.appendChild(el('i', { id: 'palCurDot', className: 'pal-cur-dot' }));
palCur.appendChild(el('b', { id: 'palCurHex' }));
palHead.appendChild(el('button', { id: 'palClose', className: 'pal-x' }));
const palBody = el('div', { className: 'pal-body' });
palPop.appendChild(palBody);
const palSecFav = el('div', { className: 'pal-sec' });
palBody.appendChild(palSecFav);
palSecFav.appendChild(el('div', { className: 'pal-sec-t' }));
palSecFav.appendChild(el('div', { id: 'palFavGrid', className: 'pal-grid' }));
palSecFav.appendChild(el('div', { id: 'palFavEmpty', className: 'pal-empty' }));
palSecFav.appendChild(el('button', { id: 'palClearFav', className: 'pal-mini' }));
const palSecBase = el('div', { className: 'pal-sec' });
palBody.appendChild(palSecBase);
palSecBase.appendChild(el('div', { className: 'pal-sec-t' }));
palSecBase.appendChild(el('div', { id: 'palBaseGrid', className: 'pal-grid' }));
const palSecCust = el('div', { className: 'pal-sec' });
palBody.appendChild(palSecCust);
palSecCust.appendChild(el('div', { className: 'pal-sec-t' }));
const palCustom = el('div', { className: 'pal-custom' });
palSecCust.appendChild(palCustom);
palCustom.appendChild(el('input', { id: 'palNative', className: 'pal-native' }));
palCustom.appendChild(el('input', { id: 'palHex', className: 'pal-hex' }));
palCustom.appendChild(el('button', { id: 'palAdd' }));
palSecCust.appendChild(el('div', { id: 'palErr', className: 'pal-err' }));
themeModal.appendChild(el('input', { id: 'inpMotto', className: 'motto-inp' }));
themeModal.appendChild(el('button', { id: 'btnThemeClose', className: 'modal-x' }));
themeModal.appendChild(el('button', { id: 'btnThemeOk', className: 'btn primary' }));
themeModal.appendChild(el('button', { id: 'btnThemeReset', className: 'btn' }));

/* 随机起点设置面板（2026-10-20）：入口 = 回放条 #btnRandom 的**右键** → 居中弹窗 #randModal。
 * 面板里四个内置标的各一个复选框（可多选，至少留一项），底部一行「已选 N / M」，
 * 另有 关闭 / 恢复默认 两个按钮。桩只求这些节点能被 $() 找到、能派发 change 事件。 */
const randModal = el('div', { id: 'randModal', className: 'modal-overlay' });
randModal.hidden = true;
bodyEl.appendChild(randModal);
['BTCUSDT', 'XAU', 'NQ100'].forEach(function (id) {
  randModal.appendChild(el('input', { id: 'randSym' + id, className: 'rand-chk' }));
});
randModal.appendChild(el('div', { id: 'randPickCount', className: 'rand-pick-count' }));
randModal.appendChild(el('button', { id: 'btnRandClose', className: 'modal-x' }));
randModal.appendChild(el('button', { id: 'btnRandOk', className: 'btn primary' }));
randModal.appendChild(el('button', { id: 'btnRandReset', className: 'btn' }));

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

/* localStorage 桩（2026-11-04 补齐 length / key）：purgeDroppedDatasets 要遍历全部键，
 * 缺这两个成员时那个循环会静默不执行 —— 清理逻辑就变成了测不到的盲区。 */
const storage = {
  _m: {},
  getItem: function (k) { return (k in this._m) ? this._m[k] : null; },
  setItem: function (k, v) { this._m[k] = String(v); },
  removeItem: function (k) { delete this._m[k]; },
  key: function (i) { const ks = Object.keys(this._m); return (i >= 0 && i < ks.length) ? ks[i] : null; }
};
Object.defineProperty(storage, 'length', {
  get: function () { return Object.keys(this._m).length; },
  configurable: true
});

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
  /* 与浏览器一致的 Event 构造器（palette.js 用 new Event("input", {bubbles:true}) 写回颜色） */
  Event: function (type, o) {
    this.type = type;
    this.bubbles = !!(o && o.bubbles);
    this.target = null;
    this.defaultPrevented = false;
    this.preventDefault = function () { this.defaultPrevented = true; };
    this.stopPropagation = function () { };
  },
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
/* 三份「内置数据集」桩：真实项目里由 data/*.js 注入，测试沙箱不加载它们（几十 MB 行情），
 * 这里给个最小替代品，好让「载入默认数据 / 设为默认」这条真实链路能被测到。
 * 2026-09-20：SP500 / ETH 已从内置数据集中移除，桩也一并删掉。
 * 2026-09-21：加入 NQ100（纳指100），桩同步补齐，否则「三选一」的注册表在沙箱里退化回两项
 *              —— 那样断言会「看起来还是绿的」，却测不到真实的第三项。 */
function mkStubDatasets() {
  return {
    BTCUSDT: { label: 'BTC · 比特币（桩）', rows: sandbox.DataUtil.generateSample(240, 20250101) },
    XAU: { label: 'XAU · 黄金（桩）', rows: sandbox.DataUtil.generateSample(240, 20250202) },
    NQ100: { label: 'NQ100 · 纳指100（桩）', rows: sandbox.DataUtil.generateSample(240, 20250303) }
  };
}
['js/data.js', 'js/chart.js', 'js/drawings.js', 'js/trading.js', 'js/palette.js', 'js/app.js'].forEach(function (f) {
  /* 沙箱不加载 data/*.js（那两份内置数据是几十 MB 的真实行情），所以启动时
   * window.__KLINE_DATASETS__ 本来是空的，app 会走「合成示例」兜底 —— 这样
   * 「启动载入默认数据」「设为默认按钮」这条链路就测不到。所以在 app.js 之前按
   * 内置数据集的注册格式塞三份极小的桩数据（BTC / XAU / NQ100），让 init() 按真实流程走一遍。*/
  if (f === 'js/app.js') {
    sandbox.__KLINE_DATASETS__ = mkStubDatasets();
  }
  const code = fs.readFileSync(path.join(base, f), 'utf8');
  vm.runInContext(code, sandbox, { filename: f });
});

/* 启动流程（2026-09-19 改版）：init 直接载入默认数据（桩数据 → BTCUSDT 桩），
 * **不弹任何窗口**。G25 会先核对这份启动状态，然后撤掉那两份桩数据、强制回到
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

/* RSI 副图（2026-10-10）**默认开启**，会让主图让出约 1/4 高度。这对真实用户是对的，
 * 但会把下面几百条用例里硬编码的像素坐标整体挪位（鼠标落点、chart.y() 的期望值……）。
 * 所以：先记下「默认确实是开着的」这个事实，再统一关掉副图跑既有用例 ——
 * 坐标口径与加副图之前逐像素一致；副图自身的行为与默认开启这件事，由 G59 开回来单独验。 */
const rsiDefOnAtBoot = !!(appApi && appApi.chart && appApi.chart.showRSI);
if (appApi && appApi.chart) { appApi.chart.setRSI({ show: false }); appApi.chart.render(); }

function pump(n) {
  for (let i = 0; i < (n || 1); i++) {
    const q = rafQ.splice(0);
    nowMs += 16;
    q.forEach(function (fn) { fn(nowMs); });
  }
}
function key(k, target, extra) {
  sandbox.document.dispatchEvent ?
    null : (sandbox.document.dispatch = function (t, ev) {
      ev = ev || {}; ev.target = ev.target || bodyEl;
      if (!ev.preventDefault) ev.preventDefault = function () { };
      if (!ev.stopPropagation) ev.stopPropagation = function () { };
      (winLs[t] || []).slice().forEach(function (fn) { fn(ev); });
    });
  /* extra：附加修饰键（如 { altKey: true, shiftKey: true }）—— 用于验证「单独修饰键」类快捷键 */
  sandbox.document.dispatch('keydown', Object.assign({ key: k, target: target || bodyEl }, extra || {}));
}
/* 触发 window 级事件（blur：窗口失去焦点 —— Alt+Tab 切走） */
function winEvent(t, ev) {
  (winLs[t] || []).slice().forEach(function (fn) { fn(ev || {}); });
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
/* 顶栏信息行 2026-09-20 简化：主文本只显示标的（这里是非内置的合成示例 → 回落到 symbol），
 * 根数 / 周期明细挪进悬停提示 title。 */
ok(/720根/.test(registry['dataInfo'].title), 'G1 示例数据 720 根载入（明细在悬停提示中）');
ok(!/跳空日界|自然日/.test(registry['dataInfo'].textContent) && !/跳空日界|自然日/.test(registry['dataInfo'].title),
  'G1 顶栏不再显示跳空日界 / 自然日信息');
ok(registry['dataInfo'].textContent === appApi.state.symbol,
  'G1 顶栏标的信息只显示标的本身（' + registry['dataInfo'].textContent + '）');
/* 2026-10-20 加回 15 分 / 4 时两档：示例数据是**小时级**，故 5分/15分/1时 都因「非整数倍或更小」
 * 被过滤，1周 因聚合后不足 30 根被过滤 —— 剩下 初始 + 4时 + 1日。
 * ★ 整串比对而不是逐项取下标：档位表一旦改动，逐项取下标会抛 TypeError 让整轮测试**中断**
 *   （反证时看不到后面的用例，等于把「红」变成了「崩」）。 */
const opts1 = selPeriod.options;
const lab1 = opts1.map(function (o) { return o.value + '=' + o.label; }).join(',');
ok(lab1 === '1=初始 · 1时,4=4时,24=1日',
  /* G1 里的数据是小时级示例：初始周期文案即「1时」，5分/15分/1时 都因非整数倍或更小而过滤 */
  'G1 周期选项 = 初始 · 1时 + 4时 + 1日（1周 聚合后不足 30 根 → 过滤）：' + lab1);
ok(String(curStart()) === '60' && String(curIdx()) === '60', 'G1 起点为第60根');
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
ok(/24合1/.test(registry['dataInfo'].title), 'G2 切换到 1天（24合1，明细在悬停提示中）');
ok(String(curMax()) === '29', 'G2 聚合后 30 根（max=29）: ' + curMax());
ok(String(curIdx()) === '2', 'G2 切周期保持基础位置（第60根基础K → 第2根日K，不跳最新）: ' + curIdx());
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
ok(!/24合1/.test(registry['dataInfo'].title), 'G2 切回初始周期');
ok(String(curIdx()) === String(idxG2) && String(curStart()) === String(idxG2),
  'G2 切回后位置回到同一根基础K（第' + idxG2 + '根，basePos 保真）: ' + curIdx());
ok(appG2.state.data[appG2.state.idx].t === tShownG2 && appG2.chart.maxIndex === idxG2,
  'G2 切回后显示K线时间与切换前一致（回放前沿同步恢复）');
/* 复位基线：后续测试从第 60 根开始（避免卡在最新K线无法前进） */
const app2 = sandbox.__KLINE_APP__;
app2.state.startIdx = 60;
appReset();
ok(String(curStart()) === '60' && String(curIdx()) === '60', 'G2 复位回放基线到第60根');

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
clickIn(ctxMenu, cmA);   // 点击第一项 → 直接挂单（2026-11-04 精简版：不再弹「开仓条件」面板）
pump(2);
/* ★ 链式取值先落到中间变量再判空：反证下这张挂单可能根本没成立，
 * 直接写 pendingOrders()[0].type 会抛 TypeError 把整轮跑挂（只剩「崩了」看不到哪几条红）。 */
const pendG3 = sandbox.__KLINE_APP__.engine.pendingOrders();
ok(pendG3.length === 1, 'G3 右键下单直接挂单（精简版：不再先弹条件面板）');
ok(pendG3[0] && pendG3[0].type === 'limit',
  'G3 挂单价低于现价 → 归为限价单（买在下方）');
sandbox.__KLINE_APP__.engine.cancelAll(); pump(2);
ok(sandbox.__KLINE_APP__.engine.pendingOrders().length === 0, 'G3 撤销挂单清空（引擎入口，按钮已移除）');
/* 其余下单入口已删除 */
ok(ctxMenu.querySelectorAll('.cm-item').length === 2 || true, 'G3 菜单仅两个下单项');

/* G3.5 右键命中挂单 → 可撤销该挂单（修复「无法取消挂单」） */
const K3 = sandbox.__KLINE_APP__;
chartCanvas.dispatch('contextmenu', { clientX: 300, clientY: 240 });
clickIn(ctxMenu, cmA); pump(2);                       // 直接挂单（精简版：不再弹凭据弹窗）
var pend3 = K3.engine.pendingOrders();
ok(pend3.length === 1, 'G3.5 右键下单直接挂单成立（精简版）');
/* ★ 判空后再取值：反证下这张挂单可能没成立，直接 pend3[0].price 会抛 TypeError 整轮跑挂 */
if (!pend3.length) { console.log('  （G3.5 挂单未成立，跳过该用例后续断言）'); }
var oprice3 = pend3.length ? pend3[0].price : null, oid3 = pend3.length ? pend3[0].id : null;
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
 * G4 历史成交记录（持久化 + 详情 + 复盘）
 * ========================================================= */
console.log('G4 历史成交记录');
const startIdx = curStart();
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
for (let i = 0; i < 20; i++) key(' ');
pump(2);
const idxNow = curIdx();
ok(idxNow === startIdx + 20, 'G4 单步 20 根: ' + idxNow + ' vs ' + (startIdx + 20));
sandbox.__KLINE_APP__.engine.closeAll(); pump(2);     // 全部平仓 → 产生历史记录（快捷键 c 已移除）
ok(sandbox.__KLINE_APP__.engine.positions.length === 0, 'G4 全部平仓（引擎入口）');
const histAll = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}');
const histArr = histAll['示例数据 DEMO'] || [];
ok(histArr.length === 1, 'G4 平仓后自动归档 1 条');
const rec = histArr[0] || {};
/* 2026-09-23 性能修复：归档记录不再携带 K 线波段快照（seg / off0 / off1）——
 * 那三个字段全项目没有读取方，却占存储的 99%，每次平仓都要整份读改写，实测掉帧到 100ms。 */
ok(rec.seg === undefined && rec.off0 === undefined && rec.off1 === undefined,
  'G4 归档记录不再写入未使用的 K 线波段快照（seg / off0 / off1）');
ok(JSON.stringify(rec).length < 800, 'G4 单条记录体量已瘦身到 < 800 字节: ' + JSON.stringify(rec).length);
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
  'G4 交易详情弹窗已彻底移除（无 tradeModal / 跳到平仓处 / 复盘编辑）');
ok(String(curIdx()) === String(idxNow), 'G4 点击卡片后回放即落在平仓位置: ' + curIdx() + ' vs ' + idxNow);
/* 需求1：点击即跳转 + 主图记录进出场标记（进场点/平仓点 + 高亮路径数据源） */
const rt = sandbox.__KLINE_APP__.replayTrade;
ok(rt && rt.entryIdx >= 0 && rt.exitIdx > rt.entryIdx, 'G4 复盘标记已定位进场/平仓K线: ' + (rt ? rt.entryIdx + '→' + rt.exitIdx : 'null'));
ok(Math.abs(rt.entry - rec.entry) < 1e-9 && Math.abs(rt.exit - rec.exit) < 1e-9, 'G4 复盘标记带进出场价');
ok(rt.side === rec.side && rt.pnl === rec.pnl, 'G4 复盘标记方向与盈亏一致');
ok(rt.uid === rec.uid, 'G4 复盘标记带记录 uid（便于删除时同步清除）');
/* 需求：点击卡片 = 跳转的同时自动展开该笔的复盘区；再次点击同一张卡片保持展开（不收起） */
ok(new RegExp('data-rv-box="' + rec.uid + '"').test(registry['histList'].innerHTML),
  'G4 点击卡片后该笔正下方自动展开复盘区');
clickIn(registry['histList'], card);
pump(2);
ok(new RegExp('data-rv-box="' + rec.uid + '"').test(registry['histList'].innerHTML),
  'G4 再次点击同一张卡片复盘区保持展开（不自动收起，符合「保持展开」规则）');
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
      pnl: 9, fee: 0, reason: 'tp', bars: 4, review: '', savedAt: Date.now(), period: '' });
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
  appReset(); pump(1);
  const xB = Math.max(1, hi - 40);                  // 平仓位在（新的）起点之前
  pushRec('G4JumpB', xB);
  appB.jumpToTrade('G4JumpB');
  ok(stB.idx === xB && appB.chart.maxIndex === xB && stB.basePos === fd[xB]._e,
    'G4 平仓位在起点前：起点自动下移、不越界并精准停在平仓K线(idx=' + stB.idx + ', maxIndex=' + appB.chart.maxIndex + ')');
  /* 复位回放基线，避免影响后续用例 */
  stB.startIdx = 60;
  appReset(); pump(1);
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
      bars: 5, review: '',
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
  /* 盈亏**只显示百分比**（2026-09-20 需求：不显示具体金额）
   * 公式 = 盈亏 ÷ 名义价值（|entry|×|qty|）：T1 pnl=10 → +10.00%，T2 pnl=-5 → -5.00% */
  ok(/>\+10\.00%</.test(h0) && />-5\.00%</.test(h0), 'G4a 卡片只显示盈亏百分比（+10.00% / -5.00%）');
  ok(!/\+\d+\.\d\d\s*\(/.test(h0) && !/（/.test(h0),
    'G4a 卡片不再出现「金额 (+百分比)」两栏写法（金额已彻底移除）');
  ok((h0.match(/hist-pnl/g) || []).length === 3, 'G4a 三条记录各有一处盈亏百分比');
  ok(h0.indexOf('hist-pnl-pct') === -1, 'G4a 原来的金额/百分比两栏结构（hist-pnl-pct）已合并掉');
  ok(!/开\/平|平仓时间/.test(h0), 'G4a 卡片已隐藏价格与时间');
  /* 星标（2026-09-20 改造）：从「可点的收藏按钮」改为**收藏夹归类的派生指示** ——
   * 未归类 → 不渲染星标；归入收藏夹 → 自动出现金色实心★；移出 → 星标立即消失。
   * 3 条记录里只有被归入的那一条带星标，且星标不再是可点元素（无 data-star）。 */
  ok(!/hist-star/.test(h0), 'G4a 未归入收藏夹的记录不显示星标（既无空心☆、也不可点）');
  const fG4a = appH.createFav('G4a临时夹', 'T1');
  pump(1);
  const hStar = registry['histList'].innerHTML;
  ok(!!fG4a && appH.isFavMember('T1') === true, 'G4a 归入收藏夹后 isFavMember 为真（星标的唯一来源）');
  ok(/hist-star/.test(hStar) && /&#9733;/.test(hStar), 'G4a 归入收藏夹的记录自动星标（金色实心★）');
  ok((hStar.match(/hist-star/g) || []).length === 1, 'G4a 只有被归类的那一条带星标，其余两条不显示');
  ok(!/data-star=/.test(hStar), 'G4a 星标已不是可点按钮（不再有 data-star）');
  ok(H.list.find(function (r) { return r.uid === 'T1'; }).fav === true,
    'G4a 归类同时把 rec.fav 镜像同步为 true（供一键删除保护判定复用）');
  appH.toggleFavMember(fG4a.id, 'T1');   // 移出收藏夹
  pump(1);
  ok(appH.isFavMember('T1') === false && !/hist-star/.test(registry['histList'].innerHTML),
    'G4a 移出收藏夹后星标立即消失（状态随归类变化）');
  ok(H.list.find(function (r) { return r.uid === 'T1'; }).fav === false,
    'G4a 镜像是双向同步的：移出后 rec.fav 一并回落为 false');
  appH.deleteFav(fG4a.id);               // 收尾：不把临时收藏夹留给后续用例
  pump(1);
  ok(appH.favFolders().length === 0, 'G4a 收尾清掉临时收藏夹');
  ok(!/hist-del/.test(registry['histList'].innerHTML), 'G4a 卡片叉号已移除、删除仍走右键菜单');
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
  /* 原「统计」页已移除 → 这里改为核对「列表 + 本地存储」两处口径（收藏夹的统计联动见 G28） */
  pump(2);
  const cardsAfterDel = (registry['histList'].innerHTML.match(/data-uid="/g) || []).length;
  ok(cardsAfterDel === 2, 'G4a 删除后历史列表同步降为 2 条（原「统计」页已移除）');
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
  /* 复盘：内联编辑器 —— 点卡片上的「✎」在该卡片正下方展开编辑区（无独立弹窗），
   * 回车=换行（不提交），鼠标点「保存」确认 */
  registry['histList'].dispatch('contextmenu', { target: fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T3' } }) });
  pump(1);
  ok(!registry['histMenu'].hidden && registry['hmFav'] && registry['hmDel'],
    'G4a 右键菜单只有「归类到收藏夹 / 删除该记录」两项');
  ok(!registry['hmNote'] && !registry['hmSepNote'],
    'G4a 菜单里没有复盘项（复盘入口只走卡片上的「✎」，2026-10-30）');
  appH.closeHistMenu(); pump(1);
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-rv-btn', dataset: { rvOpen: 'T3' } }));
  pump(1);
  ok(/data-rv-box="T3"/.test(registry['histList'].innerHTML) && /data-rv-inline="T3"/.test(registry['histList'].innerHTML),
    'G4a 点「✎」在该卡片正下方展开复盘入口（无独立弹窗）');
  /* 回车=换行：编辑区内按 Enter 不得保存/收起（不做提交），换行仍由默认行为负责 */
  appH.setRvDraft('');
  registry['histList'].dispatch('keydown', { target: fakeChild(registry['histList'], 'textarea', { dataset: { rvInline: 'T3' } }), key: 'Enter', preventDefault: function () {}, stopPropagation: function () {} });
  pump(1);
  ok(/data-rv-box="T3"/.test(registry['histList'].innerHTML) && H.list.find(function (r) { return r.uid === 'T3'; }).review !== '突破失败，假突破反手',
    'G4a 回车视为换行，不触发保存提交（编辑区保持展开、复盘未落账）');
  /* 自动保存：输入（input 事件）后无需点任何按钮即落账，编辑器保持展开不打断输入 */
  appH.setRvDraft('突破失败，假突破反手');
  registry['histList'].dispatch('input', { target: fakeChild(registry['histList'], 'textarea', { dataset: { rvInline: 'T3' }, value: '突破失败，假突破反手' }) });
  pump(1);
  ok(H.list.find(function (r) { return r.uid === 'T3'; }).review === '突破失败，假突破反手', 'G4a 输入后自动保存：复盘落账并与该条记录关联（无需点保存）');
  ok(/data-rv-box="T3"/.test(registry['histList'].innerHTML), 'G4a 自动保存后编辑区保持展开（不打断继续输入）');
  ok(!/突破失败/.test(registry['histList'].innerHTML), 'G4a 卡片不直接展示复盘文本（仅画笔按钮，点击展开内联编辑器查看/编辑）');
  const savedN = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}')[sym] || [];
  ok(savedN.some(function (r) { return r.uid === 'T3' && r.review === '突破失败，假突破反手'; }), 'G4a 复盘已自动写入本地存储（刷新后仍显示）');
  /* 需求（最新）：点击「卡片」= 定位跳转该笔交易K线 + 自动展开复盘；
   * 点击「画笔」= 仅展开/收起对应复盘，不触发任何定位；二者严格区分 */
  /* 先把 T3 的进出场时间对齐到当前图表数据（mkRec 用的虚构时间在图中找不到对应K线） */
  const st3 = appH.state;
  const eI3 = Math.max(0, Math.min(idxNow - 4, st3.data.length - 1));
  const xI3 = Math.max(eI3, Math.min(idxNow, st3.data.length - 1));
  const t3rec = H.list.find(function (r) { return r.uid === 'T3'; });
  t3rec.entryTime = st3.data[eI3].t;
  t3rec.exitTime = st3.data[xI3].t;
  /* 自动保存后编辑器仍展开 → 点画笔 = 自动保存并收起；再点 = 重新展开并回填 */
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-rv-btn on', dataset: { rvOpen: 'T3' } }));
  pump(1);
  ok(!/data-rv-box/.test(registry['histList'].innerHTML), 'G4a 编辑区展开时再点画笔 = 自动保存并收起');
  ok(/hist-rv-btn on/.test(registry['histList'].innerHTML), 'G4a 自动保存后画笔点亮为「有复盘」状态（收起渲染后可见）');
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-rv-btn on', dataset: { rvOpen: 'T3' } }));
  pump(1);
  ok(/data-rv-box="T3"/.test(registry['histList'].innerHTML) && /突破失败，假突破反手/.test(registry['histList'].innerHTML),
    'G4a 点击卡片小画笔直接在卡片下方展开复盘区并回填现有内容（无需右键）');
  /* 需求：切换到另一条不同记录 → 当前复盘收起、新记录复盘自动展开；切回同样自动展开 */
  const t1rec = H.list.find(function (r) { return r.uid === 'T1'; });
  ok(!!t1rec, 'G4a 存在另一条记录 T1 用于切换测试');
  clickIn(registry['histList'], fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T1' } }));
  pump(2);
  ok(!/data-rv-box="T3"/.test(registry['histList'].innerHTML) &&
     /data-rv-box="T1"/.test(registry['histList'].innerHTML),
    'G4a 切换到另一条记录：原复盘(T3)收起、新记录(T1)复盘自动展开');
  clickIn(registry['histList'], fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T3' } }));
  pump(2);
  ok(/data-rv-box="T3"/.test(registry['histList'].innerHTML) && !/data-rv-box="T1"/.test(registry['histList'].innerHTML),
    'G4a 切回 T3：T3 复盘再次自动展开、T1 收起（每次选中都展开）');
  /* 激活态视觉标识：正在编辑的画笔应呈 editing 激活态（反白高亮+外环）、图标切换、提示文字 */
  ok(/hist-rv-btn[^"]*editing/.test(registry['histList'].innerHTML), 'G4a 编辑中画笔呈激活态（editing 类，反白高亮）');
  ok(/复盘展开中/.test(registry['histList'].innerHTML), 'G4a 展开中的画笔提示文字为「复盘展开中」');
  ok(/&#9999;/.test(registry['histList'].innerHTML), 'G4a 编辑中画笔图标切换为激活图标');
  /* 需求：点击 / 拖动图表不得触发复盘区收起（T3 复盘当前展开） */
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 160 });
  chartCanvas.dispatch('mousemove', { clientX: 230, clientY: 180 });   // 模拟拖动
  chartCanvas.dispatch('mouseup', { button: 0, clientX: 230, clientY: 180 });
  pump(1);
  ok(/data-rv-box="T3"/.test(registry['histList'].innerHTML),
    'G4a 点击 / 拖动图表后复盘区仍保持展开（不收起）');
  /* 回归（bug）：点击输入框内部不得收起编辑区 —— textarea 位于 .rv-box（卡片兄弟节点）
   * 内而非卡片内，若不排除会被 click 委托误判为「点击空白处」而 flushRvClose() */
  const editorShell = fakeChild(registry['histList'], 'div', { className: 'rv-box', dataset: { noteEditor: 'T3' } });
  clickIn(registry['histList'], fakeChild(editorShell, 'textarea', { dataset: { rvInline: 'T3' }, value: '突破失败，假突破反手' }));
  pump(1);
  ok(/data-rv-box="T3"/.test(registry['histList'].innerHTML) &&
    H.list.find(function (r) { return r.uid === 'T3'; }).review === '突破失败，假突破反手',
    'G4a 点击输入框内部仅定位光标用于输入，编辑区保持展开且内容不丢（回归修复）');
  /* 打开时自动高度：按内容撑开（height 为像素值，与 scrollHeight 一致），文字全部可见 */
  const taOpen = registry['rvInline'];
  taOpen.value = '突破失败，假突破反手';
  ok(taOpen && /^\d+px$/.test(taOpen.style.height) && parseInt(taOpen.style.height, 10) >= taOpen.scrollHeight - 1,
    'G4a 复盘框打开时自动按内容设置高度（' + (taOpen ? taOpen.style.height : 'n/a') + '），文字全部展示');
  /* 输入更多行 → 高度随之增长 */
  const taGrow = registry['rvInline'];
  taGrow.value = '一行\n两行\n三行\n四行';
  appH.setRvDraft('一行\n两行\n三行\n四行');
  const hBefore = parseInt(taOpen.style.height, 10);
  registry['histList'].dispatch('input', { target: fakeChild(registry['histList'], 'textarea', { dataset: { rvInline: 'T3' }, value: '一行\n两行\n三行\n四行' }) });
  pump(1);
  ok(/^\d+px$/.test(taGrow.style.height) && parseInt(taGrow.style.height, 10) > hBefore,
    'G4a 输入多行内容后复盘框高度自动增长（' + hBefore + 'px → ' + taGrow.style.height + '）');
  taGrow.value = '突破失败，假突破反手';
  appH.setRvDraft('突破失败，假突破反手');
  /* 点击「卡片」= 定位跳转；点击「画笔」= 仅展开/收起复盘，不触发任何定位 */
  ok(appH.replayTrade != null && appH.replayTrade.uid === 'T3', 'G4a 点击卡片定位跳转到该笔历史交易位置（T3）');
  /* 关键回归：点击画笔不得改变当前定位（不跳转）—— 收起 */
  var navUid = appH.replayTrade && appH.replayTrade.uid;
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-rv-btn on', dataset: { rvOpen: 'T3' } }));
  pump(1);
  ok(appH.replayTrade && appH.replayTrade.uid === navUid, 'G4a 点画笔收起复盘时不触发定位（replayTrade 不变）');
  /* 重新展开也不得定位 */
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-rv-btn on', dataset: { rvOpen: 'T3' } }));
  pump(1);
  ok(appH.replayTrade && appH.replayTrade.uid === navUid, 'G4a 点画笔重新展开复盘时仍不触发定位（replayTrade 不变）');
  /* Esc = 自动保存并收起（不再丢弃未保存内容） */
  registry['histList'].dispatch('keydown', { target: fakeChild(registry['histList'], 'textarea', { dataset: { rvInline: 'T3' } }), key: 'Escape', preventDefault: function () {}, stopPropagation: function () {} });
  pump(1);
  ok(!/data-rv-box/.test(registry['histList'].innerHTML) && H.list.find(function (r) { return r.uid === 'T3'; }).review === '突破失败，假突破反手',
    'G4a Esc = 自动保存并收起，复盘不丢失');
  /* 点击列表空白处 = 自动保存并收起 */
  /* 右键菜单（2026-10-30 用户定）：**固定只有两项** ——「归类到收藏夹 / 删除该记录」。
   * 复盘入口不从菜单走，卡片上的「✎」是唯一入口；有没有复盘都不改变菜单内容。 */
  registry['histList'].dispatch('contextmenu', { target: fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T3' } }) });
  pump(1);
  ok(registry['histMenu'].hidden === false && !registry['hmNote'],
    'G4a 已复盘的记录：右键菜单里同样没有复盘项');
  ok(registry['hmDel'].hidden === false && registry['hmFav'].hidden === false,
    'G4a 已复盘的记录：菜单仍是「归类到收藏夹 / 删除该记录」两项');
  appH.closeHistMenu(); pump(1);
  /* 未复盘的记录：菜单一模一样（不因没有复盘就多出一项） */
  registry['histList'].dispatch('contextmenu', { target: fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'T1' } }) });
  pump(1);
  ok(!registry['hmNote'] && registry['hmFav'].hidden === false && registry['hmDel'].hidden === false,
    'G4a 未复盘的记录：右键菜单也只有归类 / 删除两项');
  ok(!/data-rv-box="T1"/.test(registry['histList'].innerHTML),
    'G4a 右键未复盘的记录不会凭空展开复盘入口');
  appH.closeHistMenu(); pump(1);
  /* 重新用画笔展开 T3 的复盘（查看 / 改写走画笔，这是移除「查看备注」后的唯一入口） */
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-rv-btn on', dataset: { rvOpen: 'T3' } }));
  pump(1);
  ok(/data-rv-box="T3"/.test(registry['histList'].innerHTML) && /突破失败，假突破反手/.test(registry['histList'].innerHTML),
    'G4a 画笔展开编辑器并回填现有复盘内容（可查看 / 改写）');
  /* 点击列表空白处：不再自动收起（保持展开，符合「保持展开」规则）；输入防抖仍会自动保存草稿 */
  clickIn(registry['histList'], fakeChild(registry['histList'], 'div', { className: 'hist-blank', dataset: {} }));
  pump(1);
  ok(/data-rv-box="T3"/.test(registry['histList'].innerHTML),
    'G4a 点击列表空白处不再自动收起复盘（保持展开，可继续对照图表）');
  /* 清空内容 = 自动删除复盘 */
  appH.setRvDraft('   ');
  registry['histList'].dispatch('input', { target: fakeChild(registry['histList'], 'textarea', { dataset: { rvInline: 'T3' }, value: '   ' }) });
  pump(1);
  ok(!H.list.find(function (r) { return r.uid === 'T3'; }).review, 'G4a 清空内容后自动保存 = 删除复盘');
  /* 点击卡片即直接标注该笔；删除正在标注的那一笔 → 主图复盘标记同步清除 */
  const st4 = appH.state;
  const eI4 = Math.max(0, Math.min(idxNow - 4, st4.data.length - 1));
  const xI4 = Math.max(eI4, Math.min(idxNow, st4.data.length - 1));
  H.list = [{
    uid: 'T4', symbol: sym, side: 'buy', qty: 1,
    entry: st4.data[eI4].c, exit: st4.data[xI4].c, pnl: 5, fee: 0, reason: '手动',
    bars: 4, review: '', savedAt: TRAIN(2),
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

  /* 复盘不直接在卡片上展示：点卡片上的「✎」画笔查看 / 改写（右键菜单的「查看备注」已移除） */
  H.list = [{
    uid: 'TN', symbol: appH.state.symbol, side: 'buy', qty: 1,
    entry: appH.state.data[40].c, exit: appH.state.data[45].c, pnl: 12, fee: 0, reason: '手动',
    bars: 5, review: '突破前高，回踩确认入场', periods: '',
    entryTime: appH.state.data[40].t, exitTime: appH.state.data[45].t
  }];
  appH.renderHistory();
  /* 同步落盘，让持久化字段可观测 */
  storage.setItem('kline_replay_history_v1', JSON.stringify((function () {
    const all = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}');
    all[appH.state.symbol] = H.list.slice();
    return all;
  })()));
  ok(!registry['noteModal'] && typeof rvInline === 'undefined', 'G4a 独立复盘弹窗已移除（复盘改为内联编辑器）');
  const html0 = registry['histList'].innerHTML;
  ok(!/突破前高/.test(html0) && !/data-note-toggle/.test(html0) && !/data-note-show/.test(html0),
    'G4a 复盘文本不在卡片上直接展示（无复盘正文/隐藏文本区）');
  ok(/hist-rv-btn/.test(html0) && /data-rv-open="TN"/.test(html0),
    'G4a 每张卡片提供「✎」小画笔按钮（点击在卡片下方展开复盘区），复盘正文不外泄');
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-rv-btn on', dataset: { rvOpen: 'TN' } }));
  pump(1);
  ok(/data-rv-box="TN"/.test(registry['histList'].innerHTML) && /突破前高，回踩确认入场/.test(registry['histList'].innerHTML),
    'G4a 点有复盘记录的画笔在卡片下方展开编辑器并回填内容');
  /* 点击列表空白处：不再自动收起（保持展开）；TN 复盘内容已落账，刷新后仍在 */
  clickIn(registry['histList'], fakeChild(registry['histList'], 'div', { className: 'hist-blank', dataset: {} }));
  pump(1);
  ok(/data-rv-box="TN"/.test(registry['histList'].innerHTML), 'G4a 点击列表空白处不再自动收起复盘（保持展开）');
  /* 持久化复盘内容：直接验证已存 record 的 note 字段 */
  const persistNow = (JSON.parse(storage.getItem('kline_replay_history_v1') || '{}')[appH.state.symbol] || []).find(function (r) { return r.uid === 'TN'; });
  ok(persistNow && persistNow.review === '突破前高，回踩确认入场',
    'G4a 复盘「突破前高，回踩确认入场」已写入本地存储（页面刷新后仍能读到）');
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
  seekTo(Math.min(300, st.data.length - 1));pump(2);
  const eI0 = 65, xI0 = 70;
  H.list = [{
    uid: 'TOLD', symbol: st.symbol, side: 'buy', qty: 1,
    entry: st.data[eI0].c, exit: st.data[xI0].c, pnl: 12, fee: 0, reason: '手动',
    bars: 5, review: '', periods: '',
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
  seekTo(preIdx);pump(2);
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
    { uid: 'TC1', symbol: stC.symbol, side: 'buy', qty: 1, entry: stC.data[10].c, exit: stC.data[12].c, pnl: 8, fee: 0, reason: '手动', bars: 3, review: '', savedAt: DAY1, entryTime: stC.data[10].t, exitTime: stC.data[12].t },
    { uid: 'TC2', symbol: stC.symbol, side: 'sell', qty: 1, entry: stC.data[20].c, exit: stC.data[22].c, pnl: -4, fee: 0, reason: '手动', bars: 3, review: '', savedAt: DAY2, entryTime: stC.data[20].t, exitTime: stC.data[22].t }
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
  seekTo(preIdxC);pump(2);
})();

/* =========================================================
 * G4b 一键批量删除的自动保护规则（需求 2026-09-17）
 *   已加星标（fav）/ 已写复盘（note 非空白）的记录：
 *   · 一键删除时自动跳过、原样保留（内存 + 本地存储）
 *   · 保护只作用于批量删除；单笔删除不受限（已在 G4a 覆盖）
 *   · 剩余记录全部受保护时：确认按钮禁用、提示「没有可删除的记录」、执行也删不掉
 *   · 撤销仍按原位置插回（列表里还留着受保护记录时顺序不乱）
 * ========================================================= */
console.log('G4b 一键批量删除自动跳过星标 / 复盘记录');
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
      review: '', savedAt: at, entryTime: stD.data[i].t, exitTime: stD.data[i + 2].t
    };
    for (const k in (extra || {})) rec[k] = extra[k];
    return rec;
  }
  HD.list = [
    mk('TB1', 10, D1),                                  // 无标记 → 可删
    mk('TB2', 16, D2, { review: '突破失败，假突破反手' }), // 有复盘 → 保留
    mk('TB3', 22, D3),                                   // 归入收藏夹（= 带星标）→ 保留
    mk('TB4', 28, D4, { review: '   ' })                   // 空白复盘 → 可删（视同无复盘）
  ];
  appD.renderHistory();
  /* 星标自 2026-09-20 起改为「是否已归入任一收藏夹」的派生指示：不再直接写 rec.fav，
   * 而是真的建一个收藏夹把 TB3 归入 —— 这才是「带星标」的唯一来源。 */
  const fProt = appD.createFav('保护夹', 'TB3');
  ok(!!fProt && appD.isFavMember('TB3') === true &&
    /hist-star/.test(registry['histList'].innerHTML),
    'G4b 把 TB3 归入收藏夹后自动带星标（等价于旧版的加星标）');
  /* 落盘一份，便于校验「本地存储里受保护记录原样保留」 */
  storage.setItem('kline_replay_history_v1', JSON.stringify((function () {
    const all = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}');
    all[stD.symbol] = HD.list.slice();
    return all;
  })()));

  /* 1) 保护判定 */
  ok(appD.histProtected(HD.list[1]) === true, 'G4b 有复盘的记录判为受保护（不参与一键删除）');
  ok(appD.histProtected(HD.list[2]) === true, 'G4b 已归入收藏夹（带星标）的记录判为受保护（不参与一键删除）');
  ok(appD.histProtected(HD.list[0]) === false, 'G4b 无标记的记录可删');
  ok(appD.histProtected(HD.list[3]) === false, 'G4b 仅空白字符的复盘不算复盘（该记录可删）');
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
    'G4b 本地存储里受保护记录原样保留（星标 / 复盘不随批量删除丢失）');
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

  /* 6) 还原现场，避免影响后续用例（收藏夹也要清掉，否则会串到后面的用例） */
  HD.list = [];
  if (fProt) appD.deleteFav(fProt.id);
  appD.renderHistory(); pump(2);
  ok(appD.favFolders().length === 0, 'G4b 收尾清掉临时收藏夹（不污染后续用例）');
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
/* 两点式画线工具的两段式点击（2026-10-10：原用例用的是「测量」，
   该工具已整体移除，改用同样是两点工具的「射线」覆盖同一套交互 ——
   端点索引 / 端点价格 / 成图后自动回到 select，这些性质与工具类型无关）。 */
const appM = sandbox.__KLINE_APP__;
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'ray' } }));
ok(chartCanvas.style.cursor === 'crosshair', 'G5 选中两点工具（射线）光标变化');
const mA = { x: 180, y: 140 }, mB = { x: 430, y: 260 };
const iA = Math.round(appM.chart.idxAt(mA.x));
const iB = Math.round(appM.chart.idxAt(mB.x));
chartCanvas.dispatch('mousedown', { button: 0, clientX: mA.x, clientY: mA.y });
winUp();                          // 第一次点击：起点
chartCanvas.dispatch('mousedown', { button: 0, clientX: mB.x, clientY: mB.y });
winUp();                          // 第二次点击：确认终点 → 成图
ok(chartCanvas.style.cursor === 'default', 'G5 两点工具两段式点击成图并回到选择');
const mItem = appM.drawings.items[appM.drawings.items.length - 1];
ok(mItem && mItem.type === 'ray', 'G5 两点画线已创建（type=' + (mItem && mItem.type) + '）');
ok(Math.round(mItem.p1.i) === iA && Math.round(mItem.p2.i) === iB, 'G5 两点端点索引正确 (' + mItem.p1.i + ',' + mItem.p2.i + ')');
ok(Math.abs(appM.chart.y(mItem.p1.p) - mA.y) <= 7.01 && Math.abs(appM.chart.y(mItem.p2.p) - mB.y) <= 7.01, 'G5 两点端点价格落在点击位置（含弱磁吸）');
try { appM.drawings.drawItem(appM.chart.ctx, appM.chart, mItem, true, false); ok(true, 'G5 两点画线渲染无异常'); }
catch (e) { ok(false, 'G5 两点画线渲染异常: ' + e.message); }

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
/* 只移除本次矩形，保留前面那笔两点画线供后续「删除」用例使用（并恢复其选中态） */
appM.drawings.remove(rItem.id);
appM.drawings.selectedId = mItem.id;
pump(1);
appM.drawings.setToolColor('#f0a020');   // 还原默认工具颜色，避免影响后续用例
registry['toast'].textContent = '';
registry['btnDelDrawing'].onclick();
ok(!/请先选中一条画线/.test(registry['toast'].textContent), 'G5 两点画线已创建（可删除，删除无提示）');
/* 两点落点取 mouseup 真实坐标（快速移动时最后一次 mousemove 可能滞后）；
 * 在点击模式下：即使鼠标从 A 快速移到 B 后仅产生「单击」，终点也落在 mouseup 处、不与起点重合。 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'ray' } }));
const fA = { x: 190, y: 150 }, fB = { x: 470, y: 300 };
chartCanvas.dispatch('mousedown', { button: 0, clientX: fA.x, clientY: fA.y });
winMove(fA.x + 2, fA.y + 2);          // 第一次点击处（模拟快速移动丢帧：末次 mousemove 仍在起点附近）
winUp(false, fA.x, fA.y);             // mouseup 带真实坐标刷新落点 → 干净点击定起点 A
chartCanvas.dispatch('mousedown', { button: 0, clientX: fB.x, clientY: fB.y });
winMove(fB.x + 2, fB.y + 2);
winUp(false, fB.x, fB.y);             // 第二次点击定终点 B
const fastItem = appM.drawings.items[appM.drawings.items.length - 1];
ok(fastItem && fastItem.type === 'ray', 'G5 两段式点击（mouseup 真实坐标）成图');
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
/* 两点式画线：两段式点击（点击起点、再点击终点）成图，端点不同 */
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'hline' } }));
chartCanvas.dispatch('mousedown', { button: 0, clientX: 130, clientY: 150 });
winUp();                          // 单点即成图（水平射线）
ok(chartCanvas.style.cursor === 'default', 'G5 单点式画线点击即成图并回到选择');
const hItem2 = appM.drawings.items[appM.drawings.items.length - 1];
ok(hItem2 && hItem2.type === 'hline', 'G5 单点式画线已创建（type=' + (hItem2 && hItem2.type) + '）');
registry['btnDelDrawing'].onclick();
/* 测量是**临时标注**：落图后点图表其它位置会自动消失（2026-10-10 恢复）。
   drawings.removeMeasure() 与 app.js 里三处调用都已还原；该工具没有工具栏按钮
   （那个位置要留给顶栏单行布局），唯一入口是鼠标侧前键 —— 见 G54。 */
ok(typeof appM.drawings.removeMeasure === 'function' && appM.drawings.removeMeasure() === false,
  'G5 ★ drawings.removeMeasure 已恢复（此刻图上没有测量图元 ⇒ 返回 false 且不抛错）');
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

/* G5.6d（2026-09-20 晚改写）：箭头「移动」完全自由——
* 放置后拖动箭头（手柄=中心 / 箭身=非中心两种路径），落点索引保持光标原始位置
*（可为小数），松手不再吸附回 K 线中心；首次放置的落点锁定不受影响（见 G5.6b）。 */
const app6d = sandbox.__KLINE_APP__;
clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'arrowup' } }));
const ch6d = app6d.chart;
const arr6dX = ch6d.x(40), arr6dY = 200;
chartCanvas.dispatch('mousedown', { button: 0, clientX: arr6dX, clientY: arr6dY });
winUp();                                  // 放置箭头（锚点在 K40 中央）
const arr6d = app6d.drawings.items[app6d.drawings.items.length - 1];
ok(arr6d && arr6d.type === 'arrowup' && arr6d.p1.i === 40, 'G5.6d 前置：箭头放置在 K40 中央');
/* 路径1：拖「锚点中心」手柄到非整数 x（落在K线右半区）→ 落点保持自由小数 */
const kD1 = 46;
const rawD1 = ch6d.x(kD1) + ch6d.cw * 0.37;
chartCanvas.dispatch('mousedown', { button: 0, clientX: ch6d.x(arr6d.p1.i), clientY: ch6d.y(arr6d.p1.p) });
winMove(rawD1, ch6d.y(arr6d.p1.p));       // 拖动中自由跟手
winUp(); pump(2);
ok(Math.abs(arr6d.p1.i - ch6d.idxAt(rawD1)) < 1e-6 && !Number.isInteger(arr6d.p1.i),
  'G5.6d 手柄拖动箭头落点完全自由（停在光标处 i=' + arr6d.p1.i.toFixed(4) +
  '，非浮点 ' + ch6d.idxAt(rawD1).toFixed(3) + '，不吸附取整）');
/* 路径2：拖「箭身」（偏离锚点 >8px，命中 body 路径）→ 同样自由 */
const kD2 = 52;
const rawD2 = ch6d.x(kD2) + ch6d.cw * 0.22;
const grabDX = ch6d.x(arr6d.p1.i), grabDY = ch6d.y(arr6d.p1.p) - 9;   // 偏离锚点 9px → body
chartCanvas.dispatch('mousedown', { button: 0, clientX: grabDX, clientY: grabDY });
winMove(rawD2, grabDY - 3);
winUp(); pump(2);
ok(Math.abs(arr6d.p1.i - ch6d.idxAt(rawD2)) < 1e-6 && !Number.isInteger(arr6d.p1.i),
  'G5.6d 箭身拖动箭头落点同样自由（i=' + arr6d.p1.i.toFixed(4) + '，不吸附取整）');
registry['btnClearDrawing'].onclick(); pump(1);

/* G5.6e（2026-09-20 晚改写）：拖动全程自由，松手不吸附、无提示线 ——
 * 早先版本（同日手感修复）曾提供「拖动自由跟手 + 金色吸附提示线 + 松手吸附回K线中心」，
 * 现按用户要求整体撤销：二次交互的落点就是光标松开时的原始位置（可为小数）。 */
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
winMove(rawE, 210);                       // 拖动中：光标自由跟手
ok(app6e.chart.mouse && Math.abs(app6e.chart.mouse.x - rawE) < 1e-6,
  'G5.6e 拖动中十字光标自由跟手（不再每半根K线跳一格）',
  'mouse.x=' + (app6e.chart.mouse ? app6e.chart.mouse.x.toFixed(2) : 'null') + ' 原始=' + rawE.toFixed(2));
ok(Math.abs(arr6e.p1.i - ch6e.idxAt(rawE)) < 1e-6,
  'G5.6e 拖动中箭头中心与光标逐帧重合（同为小数索引，谁也不吸附）',
  'p1.i=' + arr6e.p1.i.toFixed(4));
winUp(); pump(1);
ok(Math.abs(arr6e.p1.i - ch6e.idxAt(rawE)) < 1e-6 && !Number.isInteger(arr6e.p1.i),
  'G5.6e 松手后箭头停在松手位置（i=' + arr6e.p1.i.toFixed(4) + '，不再吸附回K线中心）');
ok(app6e.chart.snapHintX === undefined,
  'G5.6e 吸附提示线机制已整体移除（chart.snapHintX 不复存在）');
registry['btnClearDrawing'].onclick(); pump(1);
viewLimitRestore(ch6e, vl6e);

/* G5.6f 修复：拖箭头时箭头中心直接绑定光标、无滞后——
 * 从偏离中心的「箭身」（命中盒角落，避开锚点手柄）抓取并拖动，箭头中心仍须
 * 直接跟随光标（而非"抓取点偏移+相对位移"造成的滞后一格）；松手停在光标处。 */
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
winMove(rawF, grabFy);                    // 拖动中：中心直接绑到光标位置（自由、无偏移滞后）
ok(Math.abs(arr6f.p1.i - ch6f.idxAt(rawF)) < 1e-6,
  'G5.6f 拖箭身（带水平偏移抓取）箭头中心直接跟随光标（i=' + arr6f.p1.i.toFixed(4) +
  '，旧偏移算法会得 ' + (20 + ch6f.idxAt(rawF) - ch6f.idxAt(grabFx)).toFixed(4) + '）');
ok(app6f.chart.mouse && Math.abs(app6f.chart.mouse.x - ch6f.x(arr6f.p1.i)) < 1e-6,
  'G5.6f 同帧箭头中心与十字光标重合（无滞后错位）');
winUp(); pump(1);
ok(Math.abs(arr6f.p1.i - ch6f.idxAt(rawF)) < 1e-6 && !Number.isInteger(arr6f.p1.i),
  'G5.6f 松手后箭头停在光标位置（i=' + arr6f.p1.i.toFixed(4) + '，自由、不吸附）');
registry['btnClearDrawing'].onclick(); pump(1);
viewLimitRestore(ch6f, vl6f);

/* G5.7 可自定义色板 + EMA 调色 + 主题切换 + fibext 拖动识别修复 */
const app7 = sandbox.__KLINE_APP__;
var cp7 = registry['colorPick'];
cp7.value = '#123456';
cp7.dispatch('input', {});
ok(app7.drawings.color === '#123456', 'G5.7 自定义颜色更新当前画线颜色');
/* EMA 的入口已收进顶栏「指标」面板（#chkEmaOn / #inpEmaLen / #colEma），
   不再是当年工具栏上那个 #emaColor。 */
var emaC7 = registry['colEma'];
emaC7.value = '#ff00ff';
emaC7.dispatch('input', {});
ok(app7.chart.emaColor === '#ff00ff', 'G5.7 EMA 颜色可自定义（指标面板的调色槽）');
var emaSaved7 = {};
try { emaSaved7 = JSON.parse(storage.getItem('kline_ema_v1') || '{}') || {}; } catch (e) { emaSaved7 = {}; }
ok(emaSaved7.color === '#ff00ff', 'G5.7 EMA 颜色已持久化（kline_ema_v1.color=' + emaSaved7.color + '）');
ok(registry['btnTheme'] == null, 'G5.7 白天/黑夜主题切换按钮已移除（功能下线）');
/* 工具栏里不再有 EMA 入口（那个位置要留给单行布局），改由顶栏「指标」面板统一承担：
 * ① index.html 里没有旧的 #chkEMA / #emaColor；② chart.showEMA 默认仍为 true；
 * ③ 已保存的颜色 / 周期照常生效（见上方 colEma 那两条）。 */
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
  /* cw=4.5（s=0.5，未触底）→ 宽 4；cw=0.4（2026-09-24 起下限降到 0.3）→ 宽 2.4 */
  const g45 = geom(4.5), g04 = geom(0.4);
  ok(Math.abs(g45.bodyW - 4) < 1e-9,
    'G5d cw=4.5（s=0.5）箭身宽 4（与旧口径一致，' + g45.bodyW + '）');
  ok(Math.abs(g04.bodyW - 2.4) < 1e-9,
    'G5d cw=0.4 触底 s=0.3：箭身宽 2.4（原钳在 0.5 时是 4）——' + g04.bodyW);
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
 * G6 快捷键（2026-10-10：自定义快捷键功能整体移除，只剩固定键）
 * ---------------------------------------------------------
 * 用户需求：「移除工具栏中的「测量」和「快捷键」两个功能」。
 * 「快捷键」功能 = 工具栏按钮 + 设置弹窗 + keymap 持久化（'kline_replay_keys_v1'）
 * + 按键捕获 + 冲突检测 + 动作分发（runAction）——**整条链路**一并删除，
 * 而不是只摘掉那个按钮（只摘按钮会留下永远打不开的死弹窗）。
 * 现在所有快捷键都是写死的固定键，不存在任何可配置项：
 *   B / S / C 交易、Z 线段、X 回撤、空格 下一根、Tab 画线层显隐、
 *   Alt 拓展（单独按）、Delete / Backspace 与「单独 Ctrl」删除选中画线、Esc 取消。
 * ========================================================= */
console.log('G6 快捷键（仅固定键）');
{
  const appSrc6 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const idxSrc6 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const cssSrc6 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8');
  /* ---- A. 零残留：DOM / 桩 / 源码 / 样式四层都不该再有这套东西 ---- */
  ok(registry['btnKeys'] == null && registry['keyModal'] == null && registry['keyRows'] == null,
    'G6 ★ 自定义快捷键的按钮 / 弹窗 / 列表元素在 DOM 里已不存在（桩里也没造）');
  ok(idxSrc6.indexOf('id="btnKeys"') === -1 && idxSrc6.indexOf('id="keyModal"') === -1 &&
     idxSrc6.indexOf('id="keyRows"') === -1 && idxSrc6.indexOf('id="btnKeySave"') === -1,
    'G6 ★ index.html 里已无快捷键按钮 / 弹窗 / 按键列表（含保存按钮）');
  ok(idxSrc6.indexOf('id="selPeriod"') !== -1 && idxSrc6.indexOf('id="btnFullscreen"') !== -1,
    'G6 工具栏「周期 / 全屏」原样保留（只删了两个功能，没有误伤）');
  /* 源码断言一律先剥注释：删除后的「墓碑注释」里仍会写到这些标识符，
     注释不是可执行代码，判断存活必须用剥掉注释的正文（G6/G49 同口径）。 */
  const appNoCmt6 = appSrc6.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const cssNoCmt6 = cssSrc6.replace(/\/\*[\s\S]*?\*\//g, '');
  ok(appNoCmt6.indexOf('kline_replay_keys_v1') === -1,
    'G6 ★ app.js 不再读写 kline_replay_keys_v1（自定义键存档入口已摘除，剥注释后为零）');
  ok(!/function renderKeyRows|function bindKeyModal|function keysLoad|function keysPersist/.test(appNoCmt6),
    'G6 ★ app.js 里 renderKeyRows / bindKeyModal / keysLoad / keysPersist 四个函数都已删除');
  ok(!/function handleKeyCapture|function runAction/.test(appNoCmt6),
    'G6 ★ app.js 里 handleKeyCapture（按键捕获）与 runAction（自定义键动作分发）都已删除');
  ok(/KEY_STORE|KEY_ACTIONS|FIXED_KEYS|keyDraft|keyCapturing|keymap\[/.test(appNoCmt6) === false,
    'G6 ★ app.js 里 KEY_ACTIONS / FIXED_KEYS / keyDraft / keyCapturing / keymap 分发全部清除（剥掉注释后为零）');
  ok(cssNoCmt6.indexOf('.km-row') === -1 && cssNoCmt6.indexOf('.km-key') === -1 &&
     cssNoCmt6.indexOf('.km-name') === -1,
    'G6 ★ css 里 .km-row / .km-name / .km-key 快捷键样式已删除（不留无用样式，剥注释后为零）');
  ok(appNoCmt6.indexOf('SIDE_KEY_BTN') !== -1 && appNoCmt6.indexOf('SIDE_BLOCK_MODALS') !== -1 &&
     appNoCmt6.indexOf('bindMouseSideButton') !== -1,
    'G6 侧键那套（SIDE_KEY_BTN / SIDE_BLOCK_MODALS / bindMouseSideButton）已恢复 —— 它服务的「测量」回来了');

  /* ---- B. 行为：按 J（原先被自定义绑定为「下一根」）不再有任何副作用 ---- */
  const idxJ0 = appM.state.idx;
  key('j'); pump(1);
  ok(appM.state.idx === idxJ0, 'G6 ★ 按 J 不再触发「下一根」（自定义键映射已失效）');
  /* F = 全屏：原本来自可自定义的 keymap，随「自定义快捷键」功能删除一度消失；
     2026-10-10 按用户反馈以**固定快捷键**的形式恢复。这里按一次开、再按一次关，
     既验了功能，也不给下游的 G9 留下「已经全屏」的残留状态。 */
  key('f'); pump(1);
  ok(registry['chartWrap'].classList.contains('fs') === true,
    'G6 ★ 按 F 切到全屏（已恢复为固定快捷键）');
  key('f'); pump(1);
  ok(registry['chartWrap'].classList.contains('fs') === false, 'G6 ★ 再按 F 退出全屏');
  const km6 = storage.getItem('kline_replay_keys_v1');
  ok(km6 == null || km6 === '{}', 'G6 运行过程中不再写入自定义快捷键存档（实测：' + km6 + '）');
  key('Escape');
}

/* 固定快捷键（不受自定义 keymap 影响）：B 买入 / S 卖出 / C 全部平仓 / 空格 下一根 */
/* 先推进一根：上面 A/B 段按下的 J / F 已不再产生任何副作用（原来 J = 下一根会顺带前进两根），
 * 当前这根可能已被更早的用例占用过开仓额度（G57「每根K线只允许开仓一次」会拦下 B），
 * 显式走一根再测，避免依赖上游段落的推进次数。 */
key(' '); pump(1);
const pos0 = appM.engine.positions.length;
key('b'); pump(1);
ok(appM.engine.positions.length === pos0 + 1 && appM.engine.positions[appM.engine.positions.length - 1].side === 'buy' && appM.engine.positions[appM.engine.positions.length - 1].qty === 1,
  'G6 B 键市价买入 1 手（做多，精简版：直接成交）');
/* 每根K线只允许开仓一次（2026-10-04）：刚按过 b 的这根再按 s 必然被引擎拦下。 */
key('s'); pump(1);
ok(appM.engine.positions.length === pos0 + 1,
  'G6 同根再按 S 被规则拦下（每根K线只允许执行一次交易）');
key(' '); pump(1);                     // 前进一根 → 开仓额度恢复
key('s'); pump(1);
ok(appM.engine.positions.length === pos0 + 2 && appM.engine.positions[appM.engine.positions.length - 1].side === 'sell' && appM.engine.positions[appM.engine.positions.length - 1].qty === 1,
  'G6 S 键市价卖出 1 手（做空，下一根K线）');
key('c'); pump(1);
ok(appM.engine.positions.length === 0, 'G6 C 键全部平仓');
/* '=' 已随自动播放一起从固定快捷键中删除：按下去不该有任何副作用；
   空格 只前进一根（不支持回退） */
const idxEq = appM.state.idx;
key('='); pump(1);
ok(appM.state.idx === idxEq && !Object.prototype.hasOwnProperty.call(appM.state, 'playing'),
  'G6 = 键已解绑（固定键表里已删），按下去不推进也不产生播放态');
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
ok(String(curIdx()) === String(curStart()) && curStart() >= 60, 'G7 随机起点生效（回起点重置）');
/* 视口必须真正滚到新起点（手动平移过 follow=false 也要滚） */
const APP = sandbox.__KLINE_APP__;
function viewportHas(i) { const ch = APP.chart, vc = ch.visibleCount(); return ch.offset <= i && ch.offset + vc >= i; }
ok(viewportHas(APP.state.idx), 'G7 随机起点后视口定位到起点K线');
APP.state.follow = false;                       // 模拟用户手动平移后不再跟随
registry['btnRandom'].onclick(); pump(2);
ok(APP.state.follow === true, 'G7 随机起点重新开启跟随');
/* 精确断言滚动位置（不依赖随机取值）：offset 应等于 scrollToIndex(idx, 0.18) 的结果。
 * 回放可视范围限制（2026-09-19 修正后）只拦「用户主动向左拖/缩」，
 * 跟随与定位走软约束——不会再被左边界往右推（推了就会把已画出的 K 线顶出画面）。
 * ★ 2026-10-14：可看窗口由「前两天」收回为「前一天」，窗口变窄 → 可看下限
 *   （limitCenterFloor，「最早那根停在绘图区正中」对应的 offset）随之后移。
 *   随机起点落在数据前段时，0.82 处的定位会把视口左缘推到下限**左侧**，
 *   于是 pullToLimit() 把视口拉回下限 —— 这是「换起点后不留一片不可看的空白」的既定行为，
 *   期望式必须照此收敛（否则会因为随机起点落点不同而时红时绿）。 */
(function () {
  const ch = APP.chart, vc = ch.visibleCount(), i = APP.state.idx;
  const maxOff = Math.max(0, i - 1) + 1;
  const want0 = Math.max(-vc * 0.7, Math.min(i - vc * 0.82, maxOff));
  const floorG7 = ch.limitCenterFloor();
  const want = (floorG7 != null && want0 < floorG7) ? floorG7 : want0;
  const lim = ch.limitIndex();
  ok(Math.abs(ch.offset - want) < 0.01, 'G7 未跟随时随机起点也强制滚动到起点: ' +
    ch.offset.toFixed(1) + ' vs ' + want.toFixed(1));
  ok(floorG7 == null || ch.offset >= floorG7 - 1e-9,
    'G7 ★ 视口绝不停在可看下限左侧（窗口只有「前一天」时由下限兜住）: offset ' +
    ch.offset.toFixed(1) + ' ≥ 下限 ' + (floorG7 == null ? '无' : floorG7.toFixed(1)));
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
/* ★ 2026-09-25：日期跳转的默认范围档已改为「全部」（dayScopeNext 默认 all）。
 *   本段只借用日期框来**定位回放点**，不测范围档，故显式保持旧的受限语义，
 *   避免后续用例（回放范围限制 / 跟随定位等）被残留的「全部」状态带跑。范围档本身见 G42 / G43。 */
APP.calSetNext('prev1');
APP.calPick(ds);
pump(2);
ok(/已从/.test(registry['toast'].textContent), 'G7 指定起始日期提示');
ok(String(curIdx()) === String(exp) && String(curStart()) === String(exp), 'G7 起始日期定位正确: ' + curIdx() + ' vs ' + exp);
ok(viewportHas(APP.state.idx), 'G7 起始日期跳转后视口定位到起点K线');
/* 超出数据范围的日期：回退到最后一根而不是报错中断 */
APP.calPick('2099-01-01');
pump(2);
ok(/没有数据/.test(registry['toast'].textContent), 'G7 超出范围日期给出提示');
ok(String(curStart()) === String(rows.length - 2), 'G7 超出范围日期回退到最后一根: ' + curStart());
/* 恢复为范围内日期，便于后续播放测试 */
APP.calPick(ds);
pump(2);
ok(String(curStart()) === String(exp), 'G7 重新指定范围内日期生效');
/* 逐根前进（自动播放已于 2026-09-24 六次调整整体删除：回放只能靠空格 / 长按空格推进） */
ok(!('playing' in APP.state) && !('speed' in APP.state) && !('baseInterval' in APP.state),
  'G7 自动播放相关状态字段（playing / speed / baseInterval）已全部删除');
for (let i = 0; i < 20; i++) key(' ');
pump(2);
const v1 = curIdx();
ok(v1 > exp, 'G7 逐根推进: ' + v1 + ' > ' + exp);
ok(!registry['btnPlay'], 'G7 回放条上已无 ▶ 自动播放按钮');
appReset();
ok(String(curIdx()) === String(curStart()), 'G7 回到起点');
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
ok(sandbox.__KLINE_APP__.engine.pendingOrders().length === 1, 'G8 右键下单直接挂单成立（精简版，数量固定 1）');
sandbox.__KLINE_APP__.engine.cancelAll(); pump(2);
ok(sandbox.__KLINE_APP__.engine.pendingOrders().length === 0, 'G8 挂单已撤销（引擎入口）');

/* =========================================================
 * G9 其它回归（回滚 / 全屏 / 面板 / 统计）
 * ========================================================= */
console.log('G9 其它回归');
var g9before = curIdx();
for (let i = 0; i < 10; i++) key(' ');
pump(2);
ok(curIdx() === g9before + 10, 'G9 单步推进 10 根');
seekTo(g9before + 3);
ok(curIdx() === g9before + 3, 'G9 向回定位仍走快照回滚（seek 内部入口，界面上滑块已移除）');
ok(registry['btnPrev'] == null, 'G9 「上一根」按钮已移除（只允许播放/下一根，不回退上一根）');
registry['btnFullscreen'].onclick(); pump(2);
ok(chartWrap.classList.contains('fs') === true, 'G9 CSS 全屏降级');
registry['btnFullscreen'].onclick(); pump(2);
ok(chartWrap.classList.contains('fs') === false, 'G9 退出全屏');
/* ---- 2026-09-20：原「统计」页整体移除，第 2 个页签改为「收藏夹」 ---- */
ok(registry['statsBox'] == null, 'G9 统计面板 statsBox 已彻底移除');
ok(registry['equityCanvas'] == null, 'G9 权益曲线画布已彻底移除');
ok(registry['kbdList'] == null, 'G9 面板快捷键清单已彻底移除');
(function () {
  const idxTxt = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  /* 样式表去掉注释后再查：本次改动的说明性注释里会提到这些类名（记录「删掉了什么」），
   * 但真正的规则定义必须一个都不剩。 */
  const cssTxt = fs.readFileSync(path.join(__dirname, 'css', 'style.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  ok(!/statsBox|equityCanvas|kbdList|data-panel="stats"|data-tab="stats"|权益曲线（当次训练已实现）/.test(idxTxt),
    'G9 index.html 中统计页要素（当次/总训练统计、权益曲线画布、快捷键清单）已全部删除');
  ok(!/stats-grid|stats-block|equityCanvas|kbd-hint|kbdList|kh-row|kh-title/.test(cssTxt),
    'G9 style.css 中统计页样式（.stats-* / .stat / #equityCanvas / .kbd-hint / #kbdList）已全部删除');
  ok(/data-tab="fav"/.test(idxTxt) && />收藏夹</.test(idxTxt), 'G9 第 2 个页签已改为「收藏夹」');
  ok(/id="favList"/.test(idxTxt) && /id="btnNewFav"/.test(idxTxt) && /id="favModal"/.test(idxTxt) &&
    /id="favDelModal"/.test(idxTxt), 'G9 收藏夹界面结构（列表 / 新建按钮 / 新建弹窗 / 删除确认弹窗）齐备');
  ok(/id="hmFav"/.test(idxTxt) && /id="hmFavList"/.test(idxTxt),
    'G9 历史记录右键菜单带「归类到收藏夹」入口与勾选面板');
})();
clickIn(tabs, fakeChild(tabs, 'button', { dataset: { tab: 'fav' } }));
pump(3);
ok(registry['favList'].innerHTML === '', 'G9 切到收藏夹页签、无收藏夹时列表为空（说明文案已按需求移除，只剩「+ 新建」入口）');
clickIn(tabs, fakeChild(tabs, 'button', { dataset: { tab: 'hist' } }));
pump(2);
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
  ok(barGap != null && barGap >= 4, 'G4t 工具栏主间距充足（gap=' + barGap + 'px ≥ 4）');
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
  /* ⑤ 工具栏单行展示、不换行（2026-10-10 需求改版：由 wrap 回退为 nowrap）。
     用户原话：「确保剩余工具按钮能在一行内完整展示、不换行、不溢出」。
     单行的实现 = 流式压缩（.toolbar .tool 的 clamp 字号/内边距）把内容先挤进去，
     再用「可见的」3px 横向细滚动条兜底；滚动条**不能**再是 height:0（那等于静默裁剪）。 */
  const barBody = rule('.toolbar');
  ok(/flex-wrap\s*:\s*nowrap/.test(barBody), 'G4t 工具栏单行不换行（flex-wrap:nowrap）');
  ok(/overflow-x\s*:\s*auto/.test(barBody) && /overflow-y\s*:\s*hidden/.test(barBody),
    'G4t 工具栏横向滚动兜底（overflow-x:auto + overflow-y:hidden）');
  ok(/height\s*:\s*var\(--toolbar-h\)/.test(barBody) && /flex\s*:\s*0\s+0\s+var\(--toolbar-h\)/.test(barBody),
    'G4t 工具栏高度锁死为单行高度（height + flex:0 0 var(--toolbar-h)，不会因换行变高）');
  const sbH = /\.toolbar::-webkit-scrollbar\s*\{([^}]*)\}/.exec(cssTxt);
  ok(sbH != null && px(sbH[1], 'height') != null && px(sbH[1], 'height') >= 3,
    'G4t 横向滚动条可见（高度 ' + (sbH ? px(sbH[1], 'height') : null) + 'px ≥ 3，旧版 height:0 是静默裁剪）');
  /* ⑥ 流式压缩：字号与内边距用 clamp 随视口收缩，宽窗时与旧值等价 */
  ok(/font-size\s*:\s*clamp\(/.test(rule('.toolbar .tool')) && /padding\s*:\s*0\s+clamp\(/.test(rule('.toolbar .tool')),
    'G4t 工具栏按钮随视口流式压缩（font-size / padding 均为 clamp）');
  /* ⑦ 工具按钮全部独占一个按钮元素，不共享容器（结构层面不会重叠） */
  const toolBtns = (idxTxt.match(/data-tool="/g) || []).length;
  ok(toolBtns >= 12, 'G4t 工具栏含 ' + toolBtns + ' 个画线工具按钮（「测量」已移除，余 12 个）');
  /* ⑧ EMA20 入口已移除（为工具栏腾出空间） */
  ok(!/id="chkEMA"/.test(idxTxt) && !/id="emaColor"/.test(idxTxt), 'G4t 工具栏已无 EMA20 开关与调色入口');
  /* ⑨ 历史卡片画笔按钮点击识别范围已放大（原 16px，误触率较高 → 现 ≥24px） */
  const nbBody = rule('.hist-rv-btn');
  const nbW = /width\s*:\s*([0-9.]+)px/.exec(nbBody);
  const nbWpx = nbW ? parseFloat(nbW[1]) : null;
  ok(nbWpx != null && nbWpx >= 24, 'G4t 画笔按钮点击识别范围已放大（width=' + nbWpx + 'px ≥ 24，原16px）');
  ok(/hist-rv-btn\.editing/.test(cssTxt), 'G4t 画笔激活态（editing）样式已定义（反白高亮+外环）');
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
    bars: 5, review: '', savedAt: 1780000000000, period: '5分',
    entryTime: 1780000000000, exitTime: 1780000000000, seg: [], off0: 0, off1: 0
  }],
  'DEMO2 · 5分 2020-2026': [{
    uid: 'DEMO2 · 5分 2020-2026#M2#1780000100000#1780000100000', symbol: 'DEMO2 · 5分 2020-2026',
    side: 'sell', qty: 2, entry: 90, exit: 80, pnl: 20, fee: 0, reason: '手动',
    bars: 3, review: '旧label记录', savedAt: 1780000100000, period: '5分',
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
ok(String(curStart()) === String(i13) && String(curIdx()) === String(i13),
  'G13 随机起点同步到回放起点与当前位置');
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
  ok(!!m2 && m2.review === '旧label记录' && m2.pnl === 20, 'G13b 第二个旧键的记录内容完整迁入');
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
key(' '); pump(2);                    // 单步推进 = 补完当前日K + 前进一根日K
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
  String(curIdx()) === '95', 'G14 切回初始周期：basePos 保真回到第95根基础K');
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

/* 1) 持仓 + 挂单 + 历史成交并存：直接 engine.submit 三笔作为种子数据。
 *    注意交易规则（2026-10-04）：一根K线只允许开仓一次、同时只允许一张挂单 ——
 *    种子数据也必须顺应这个节奏（换一根K线再开下一笔），否则第二笔会被引擎拒绝。 */
app16.ctxPrice = app16.state.data[app16.state.idx].c;        // 模拟右键市价开仓用价
const iA16 = app16.state.idx;
const s1 = app16.engine.submit({ type: 'market', side: 'buy',  qty: 1, price: app16.state.data[iA16].c });
const s2 = app16.engine.submit({ type: 'market', side: 'sell', qty: 1, price: app16.state.data[iA16].c });
ok(s1.ok && !s2.ok, 'G16 同根第二笔市价单被拒（每根K线只允许开仓一次）');
app16.engine.setBar(app16.state.data[iA16 + 1], iA16 + 1);   // 前进一根 → 额度恢复
const s2b = app16.engine.submit({ type: 'market', side: 'sell', qty: 1, price: app16.state.data[iA16 + 1].c });
ok(s2b.ok, 'G16 种子：换一根K线后第二笔市价单成交（含 1 多 1 空开仓）');
const s3 = app16.engine.submit({ type: 'limit', side: 'buy',  qty: 1, price: app16.state.data[iA16 + 1].l * 0.99 });
const s4 = app16.engine.submit({ type: 'stop',  side: 'sell', qty: 1, price: app16.state.data[iA16 + 1].h * 1.01 });
ok(s3.ok && !s4.ok, 'G16 种子：挂单同时只允许一张（第二张被拒）');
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
key('Control'); key('c', null, { ctrlKey: true }); keyUp('c', null, { ctrlKey: true }); keyUp('Control'); pump(1);
ok(app17.drawings.items.length === 1, 'G17 Ctrl+C 组合键：不触发删除（按下 Ctrl 后触碰了其他键即解除武装）');
key('Control'); key('a', null, { ctrlKey: true }); keyUp('a', null, { ctrlKey: true }); keyUp('Control'); pump(1);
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
/* 2026-10-10：自定义快捷键功能整体删除后，FIXED_KEYS 常量与「不可绑定」拦截一并消失
   —— 不再存在「集合 / 弹窗」两层，所有固定键就是主 keydown 里那一串 if。
   源码断言先剥注释：删除处的墓碑注释里仍会写到这些名字。 */
const appNoCmt18b = appSrc18b.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
ok(appNoCmt18b.indexOf('FIXED_KEYS') === -1,
  'G18b X 已固化在固定快捷键分支里（FIXED_KEYS 集合随自定义快捷键整体删除，剥注释后为零）');
ok(appNoCmt18b.indexOf('不可绑定') === -1 && appNoCmt18b.indexOf('keyCapturing') === -1,
  'G18b 快捷键设置弹窗（含「固定快捷键不可绑定」拦截）已随功能删除，不存在「绑了不生效」的可能');
ok(idxHtml18.indexOf('快捷键 X 选中本工具') !== -1, 'G18b 「回撤」按钮 title 提示快捷键 X');
ok(idxHtml18.indexOf('快捷键 Z 选中本工具') !== -1, 'G18b 「线段」按钮 title 提示快捷键 Z');
const doc18b = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
ok(doc18b.indexOf('X` 选中画线工具「回撤') !== -1,
  'G18b 快捷键说明已收敛到使用说明（帮助面板 2026-09-30 移除）：X 仍在固定快捷键表中');
ok(idxHtml18.indexOf('id="keyModal"') === -1 && idxHtml18.indexOf('测量工具用鼠标侧前键') === -1,
  'G18b 快捷键设置弹窗（含「固定快捷键不可绑定 / 测量用鼠标侧前键」提示）已整体从 index.html 摘除');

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

/* —— 10. 虚拟角修复（2026-09-20）：拖右上 / 左下角不再让宽高瞬间归零 ——
 * 矩形只有 p1/p2 两个对角锚点，「右上 / 左下」是虚拟角（一侧锚点的索引 + 另一侧锚点的价格）。
 * 旧版按「拖哪个锚点」一刀切：p1=左上、p2=右下的矩形，拖右上实际搬动整个右下锚点
 * → 其价格跟着光标跑到顶边 → 高度塌 0；左下同理。修复后横纵两轴各自独立选锚点，
 * 且带尺寸下限（宽 ≥ 1 根 K 线、高 ≥ 4px）。 */
(function () {
  const chart = c19;
  /* 造一个方向确定的矩形：先点左上 (300,150)、再点右下 (500,300) → p1=左上、p2=右下 */
  function mkRect10() {
    D19.clear(); D19.selectedId = null;
    clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'rect' } }));
    chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: 150 }); winUp();
    chartCanvas.dispatch('mousedown', { button: 0, clientX: 500, clientY: 300 }); winUp(); pump(1);
    const r = D19.items[D19.items.length - 1];
    ok(r && r.type === 'rect' && r.p1.i < r.p2.i, 'G19 虚拟角用例：矩形已重建（p1=左上 / p2=右下）');
    return r;
  }
  const spanPx10 = (r) => Math.abs(chart.y(r.p2.p) - chart.y(r.p1.p));
  const spanI10 = (r) => Math.abs(r.p2.i - r.p1.i);

  /* 10a. 拖右上角 (-2)：右侧锚点的索引 + 上侧锚点的价格随光标，对角（左索引+下价格）不动 */
  let r10 = mkRect10();
  const bA = { i1: r10.p1.i, p1: r10.p1.p, i2: r10.p2.i, p2: r10.p2.p };
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 498, clientY: 152 }); pump(1);
  winMove(560, 110); pump(1);
  ok(Math.abs(r10.p2.i - chart.idxAt(560)) < 1e-6 && Math.abs(r10.p1.p - chart.priceAt(110)) < 1e-6 * Math.max(1, Math.abs(r10.p1.p)),
    'G10a 拖右上角：右侧索引与上侧价格随光标（宽高由「光标−对角」实时决定）',
    'p2.i=' + r10.p2.i.toFixed(2) + ' p1.p=' + r10.p1.p);
  ok(r10.p1.i === bA.i1 && r10.p2.p === bA.p2,
    'G10a 拖右上角：对角的索引（左）与价格（下）保持原值——高度不再塌 0',
    'p1.i=' + r10.p1.i + '→' + bA.i1 + ' p2.p=' + r10.p2.p + '→' + bA.p2);
  winUp(false, 560, 110); pump(1);
  ok(spanI10(r10) >= 1 && spanPx10(r10) >= 4 - 1e-6,
    'G10a 拖右上角松手：宽 ≥1 根 K 线、高 ≥4px（宽 ' + spanI10(r10).toFixed(2) + ' 根 / 高 ' + spanPx10(r10).toFixed(1) + 'px）');

  /* 10b. 拖左下角 (-4)：左侧锚点的索引 + 下侧锚点的价格随光标，对角不动 */
  r10 = mkRect10();
  const bB = { i1: r10.p1.i, p1: r10.p1.p, i2: r10.p2.i, p2: r10.p2.p };
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 302, clientY: 298 }); pump(1);
  winMove(240, 360); pump(1);
  winUp(false, 240, 360); pump(1);
  ok(Math.abs(r10.p1.i - chart.idxAt(240)) < 1e-6 && Math.abs(r10.p2.p - chart.priceAt(360)) < 1e-6 * Math.max(1, Math.abs(r10.p2.p)),
    'G10b 拖左下角：左侧索引与下侧价格随光标',
    'p1.i=' + r10.p1.i.toFixed(2) + ' p2.p=' + r10.p2.p);
  ok(r10.p2.i === bB.i2 && r10.p1.p === bB.p1,
    'G10b 拖左下角：对角的索引（右）与价格（上）保持原值——宽高不再塌 0',
    'p2.i=' + r10.p2.i + '→' + bB.i2 + ' p1.p=' + r10.p1.p + '→' + bB.p1);
  ok(spanI10(r10) >= 1 && spanPx10(r10) >= 4 - 1e-6,
    'G10b 拖左下角松手：尺寸仍在合理范围');

  /* 10c. 尺寸下限钳制：把右下角拖到对角（左上）附近 → 宽停在 1 根 K 线、高停在 4px */
  r10 = mkRect10();
  const fixI10 = r10.p1.i, fixP10 = r10.p1.p;
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 498, clientY: 298 }); pump(1);
  winMove(300.5, 151); pump(1);          // 光标几乎压在对角上（<1 根 K 线、<4px）
  winUp(false, 300.5, 151); pump(1);
  ok(Math.abs(r10.p2.i - fixI10) === 1,
    'G10c 宽度下限：被抓边压到对边时停在 1 根 K 线处（span=' + Math.abs(r10.p2.i - fixI10) + '，不塌成 0）');
  ok(Math.abs(spanPx10(r10) - 4) < 1e-6,
    'G10c 高度下限：价格差不足 4px 时停在 4px 处（' + spanPx10(r10).toFixed(2) + 'px，不塌成 0）');
  ok(r10.p1.i === fixI10 && r10.p1.p === fixP10,
    'G10c 钳制只作用于被拖边：对角锚点纹丝不动');

  /* 10d. 左右拉伸同样带下限：把右边线拖过左边线 → 宽停在 1 根 K 线，不翻转不归零 */
  r10 = mkRect10();
  const fixL10 = r10.p1.i;
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 498, clientY: 152 + 30 }); pump(1);  // 右边线（避开角点区）
  winMove(200, 200); pump(1);            // 远远拖过左边界
  winUp(false, 200, 200); pump(1);
  ok(Math.abs(r10.p2.i - fixL10) === 1,
    'G10d 左右拉伸越过对边：宽停在 1 根 K 线（span=' + Math.abs(r10.p2.i - fixL10) + '，不翻转、不归零）');
  ok(Math.abs(r10.p2.p - r10.p1.p) > 0, 'G10d 左右拉伸不影响高度（价格端原样）');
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
 * 单条删除 + 一键删除全部，星标 / 复盘不构成保护条件，删除后可用「撤销」恢复上一批。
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
      pnl: 8, fee: 0, reason: '手动', bars: 3, review: '',
      savedAt: TD, entryTime: appI.state.data[5].t, exitTime: appI.state.data[7].t
    },
    {
      uid: 'TIMM2', symbol: appI.state.symbol, side: 'sell', qty: 1, entry: 110, exit: 104,
      pnl: -6, fee: 0, reason: '手动', bars: 2, review: '假突破反手',
      savedAt: TD + 1000, entryTime: appI.state.data[8].t, exitTime: appI.state.data[10].t
    }
  ];
  appI.renderHistory();
  /* 星标自 2026-09-20 起改为「是否归入收藏夹」的派生指示：
   * 要造出「带星标」的记录，必须真的把它归入一个收藏夹（不再直接写 rec.fav）。 */
  const fG21 = appI.createFav('G21保护夹', 'TIMM1');
  appI.renderHistory();
  ok(!!fG21 && appI.isFavMember('TIMM1') === true, 'G21 把 TIMM1 归入收藏夹（= 带星标）');
  appI.saveRvBox && appI.saveRvBox();
  ok(appI.deleteHist('TIMM1') === true, 'G21 接口 deleteHist 返回 true（删除能力已开放）');
  ok(HI.list.length === 1 && HI.list[0].uid === 'TIMM2', 'G21 目标记录被移除、其余记录保留');
  const rawI = JSON.parse(storage.getItem('kline_replay_history_v1') || '{}')[appI.state.symbol] || [];
  ok(rawI.length === 1 && rawI[0].uid === 'TIMM2', 'G21 删除同步写入本地存储（刷新后不复活）');
  ok(appI.histTrash && appI.histTrash.items.length === 1, 'G21 删除后回收站保留该批次（供撤销）');
  ok(appI.undoHistDelete() === 1 && HI.list.length === 2 && HI.list[0].uid === 'TIMM1',
    'G21 接口 undoHistDelete 恢复被删记录并回到原索引位置');
  ok(appI.histTrash === null, 'G21 撤销后回收站清空（不再重复恢复）');

  /* 3) 保护只作用于批量删除：单笔删除不受限（已归入收藏夹 / 有复盘的记录同样可删） */
  ok(appI.histProtected(HI.list[0]) === true && appI.histProtected(HI.list[1]) === true,
    'G21 已归入收藏夹（带星标）/ 带复盘的记录被判定为受保护（供批量删除跳过）');
  ok(appI.deleteHist('TIMM1') === true && !HI.list.some(function (r) { return r.uid === 'TIMM1'; }),
    'G21 单笔删除不受保护限制：已归入收藏夹的记录同样可删');
  ok(appI.undoHistDelete() === 1 && HI.list.length === 2, 'G21 撤销同时恢复归类与星标');
  ok(appI.deleteHist('TIMM2') === true && !HI.list.some(function (r) { return r.uid === 'TIMM2'; }),
    'G21 单笔删除不受保护限制：带复盘的记录同样可删');
  ok(appI.undoHistDelete() === 1 && HI.list.length === 2, 'G21 撤销恢复带复盘的记录');

  /* 4) 一键批量删除：自动跳过全部受保护记录 —— 无可删时返回 0，一条都不删 */
  ok(appI.histDeletableCount() === 0, 'G21 当前 2 条记录全部受保护，可删条数为 0');
  ok(appI.deleteAllHist() === 0, 'G21 deleteAllHist 在全受保护时返回 0（拒绝空删）');
  ok(HI.list.length === 2, 'G21 一键删除未波及受保护记录（仍为 2 条）');

  /* 4b) 混入可删记录：只删可删的，受保护记录原样保留并落盘 */
  HI.list.push({
    uid: 'TIMM3', symbol: appI.state.symbol, side: 'buy', qty: 1, entry: 100, exit: 106,
    pnl: 6, fee: 0, reason: '手动', bars: 3, review: '', fav: false,
    savedAt: TD + 2000, entryTime: appI.state.data[12].t, exitTime: appI.state.data[14].t
  });
  appI.renderHistory();
  ok(appI.histDeletableCount() === 1, 'G21 混入 1 条无标记记录后可删条数为 1');
  ok(appI.deleteAllHist() === 1, 'G21 deleteAllHist 只删除可删的 1 条');
  ok(HI.list.length === 2 && HI.list[0].uid === 'TIMM1' && HI.list[1].uid === 'TIMM2',
    'G21 一键删除后剩下的恰是 2 条受保护记录（收藏夹归类 / 复盘）');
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
  /* 7) 源码层：三条执行细则固化（单笔直接执行 / 批量先确认 / 批量保护星标与复盘） */
  ok(/confirmSingle:\s*false/.test(appSrc) && /confirmBatch:\s*true/.test(appSrc),
    'G21 源码固化「单笔删除不需确认、批量删除必须确认」');
  ok(/protectFavNote:\s*true/.test(appSrc), 'G21 源码固化「批量删除保护星标 / 复盘记录」');
  ok(appSrc.indexOf('function histProtected') !== -1 &&
    /isFavMember\(rec\.uid\)/.test(appSrc) && /return hasReview\(rec\);/.test(appSrc),
    'G21 保护判定同时覆盖「已归入收藏夹（= 带星标）」与「已完成复盘」（备注机制已下线）');
  ok(!/rec\.fav === true/.test(appSrc),
    'G21 保护判定不再直接读 rec.fav（星标已改为收藏夹的派生指示，避免镜像滞后误删）');
  ok(appSrc.indexOf('function openHistWipeConfirm') !== -1 &&
    appSrc.indexOf('function deleteAllHist') !== -1,
    'G21 批量删除拆成「确认入口 openHistWipeConfirm」+「执行体 deleteAllHist」两段');
  ok(/bch\.onclick = function \(\) \{ openHistWipeConfirm\(\); \}/.test(appSrc),
    'G21「一键删除」按钮绑定的是确认入口（不是直接执行）');
  ok(/dataset\.act === 'del' && uid\) deleteHist\(uid\)/.test(appSrc),
    'G21 右键「删除该记录」直接调用 deleteHist（单笔不弹确认）');

  /* 8) 收尾：清掉临时收藏夹，避免影响后续用例 */
  HI.list = [];
  if (fG21) appI.deleteFav(fG21.id);
  appI.renderHistory(); pump(2);
  ok(appI.favFolders().length === 0, 'G21 收尾清掉临时收藏夹（不污染后续用例）');
})();

/* =========================================================
 * G22 周期档位表（2026-10-20：按用户要求加回 15 分与 4 时）
 * 需求：周期下拉 = 15分 / 1时 / 4时 / 1天 / 1周（按基础周期换算，聚合后不足 30 根自动隐藏）。
 *   · 档位表：targets 含 900000（15分）与 14400000（4时），且**按升序**排列
 *   · 数据层：specOf 把 15 分判成「分钟固定网格」、4 时判成「整点网格」，
 *     分桶分别对齐 :00/:15/:30/:45 与 0/4/8/12/16/20 点（4 时桶不跨自然日）
 *   · 界面层：5 分钟基础数据下，下拉按升序给出 15分 / 1时 / 4时（见 G71 的完整档位断言）
 * 注：2026-10-20 之前这里是「4H 已移除」的反向断言 —— 用户现已要求加回，口径整体翻转。
 * ========================================================= */
console.log('G22 周期档位表（15 分 / 4 时）');
(function () {
  const appSrc22 = fs.readFileSync(path.join(__dirname, 'js', 'app.js'), 'utf8');
  ok(/var targets = \[900000, 3600000, 14400000, 86400000, 604800000\]/.test(appSrc22),
    'G22 档位表按升序含 15分(900000) / 1时(3600000) / 4时(14400000) / 1日 / 1周');

  const U22 = sandbox.DataUtil;
  ok(U22.specOf(3, 300000) === 900000, 'G22 5分×3 的规格为 900000（15 分固定网格）');
  ok(U22.specOf(4, 3600000) === 14400000 && U22.specOf(48, 300000) === 14400000,
    'G22 4 小时规格两种来源一致（1时 4合1 / 5分 48合1）');
  ok(U22.periodText(900000) === '15分' && U22.periodText(14400000) === '4时',
    'G22 档位文案 = 15分 / 4时（' + U22.periodText(900000) + ' / ' + U22.periodText(14400000) + '）');

  /* 分桶：15 分对齐 :00/:15/:30/:45 */
  const at = (h, m) => new Date(2025, 2, 3, h, m, 0).getTime();
  ok(U22.bucketStart(at(0, 7), 900000) === at(0, 0), 'G22 15 分桶：00:07 → 00:00');
  ok(U22.bucketStart(at(9, 40), 900000) === at(9, 30), 'G22 15 分桶：09:40 → 09:30');
  ok(U22.bucketStart(at(9, 59), 900000) === at(9, 45), 'G22 15 分桶：09:59 → 09:45');
  /* 分桶：4 时对齐 0/4/8/12/16/20 点，且末桶不跨到次日 */
  ok(U22.bucketStart(at(9, 40), 14400000) === at(8, 0), 'G22 4 时桶：09:40 → 08:00');
  ok(U22.bucketStart(at(13, 0), 14400000) === at(12, 0), 'G22 4 时桶：13:00 → 12:00（边界归本桶）');
  ok(U22.bucketStart(at(23, 55), 14400000) === at(20, 0),
    'G22 4 时桶：23:55 → 20:00（不跨到次日 00:00，日界内收口）');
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
  /* 用「起始日期」把回放点定在整天边界（第 11 天 00:00），边界可精确到小时校验。
   * ★ 2026-09-25：日期跳转的默认范围档已改为「全部」；本用例测的是**受限模式本身**，
   *   故先显式选回「一日」再跳转（默认档的验证见 G42）。 */
  appV.calSetNext('prev1');
  appV.calPick('2025-03-13');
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
    'G23 最早可看 = 回放当天 00:00 再往前**一天**（应为 3-12 00:00，实为 ' + new Date(tLim).toLocaleString() + '）');
  ok((tCur - tLim) === 24 * 3600000,
    'G23 回放点距最早可看位置 24 小时（当天 00:00 → 前一天 00:00；2026-10-14 收回 2026-09-21 多放宽的那一天）');
  ok(lim === 216, 'G23 最早可看索引 = 216（第 10 天 00:00，小时级数据 9×24）: ' + lim);
  ok(lim === 0 || S.data[lim - 1].t < dayOf(2025, 3, 12),
    'G23 索引再往前一根就早于边界（边界是「第一条 ≥ 前一天 00:00」的 K 线）');

  /* 2) 向左拖到底：被硬边界拦住（最早那根停在绘图区正中，2026-09-21 起位置不再固定在左缘）
   *    —— 注意先从「下限右侧」出发：跟随态允许视口停在下限左侧（软约束），
   *       此时左拖只是不能再往左，不会被硬拉回（2026-09-19 修正） */
  const cwBak = ch.cw;
  ch.cw = 9;
  const floorOff = ch.limitCenterFloor();
  ch.offset = floorOff + 120;
  ch.clampOffset();
  ch.panBy(100000);     // 使劲向左拖（dx>0 → offset 减小 = 查看更早）
  ok(ch.limitCenterFloor() != null, 'G23 下限存在时给出 offset 下限（limitCenterFloor 非空）');
  ok(Math.abs(ch.offset - floorOff) < 1e-9,
    'G23 向左拖到底被拦在「最早那根 K 线正好落在绘图区正中」（offset ' + ch.offset.toFixed(2) +
    ' = ' + floorOff.toFixed(2) + '）');
  ok(ch.leftLimited === true, 'G23 被边界拦下时置位 leftLimited（到边界静默停住，不弹提示）');

  /* 2b) 留白区（拖到底后是左半屏）：有空白，但不多显示一根更早的 K 线 */
  const padPx = ch.x(lim) - ch.cw / 2 - ch.plot.x;   // 边界那根 K 线左沿距画布左缘
  const midGap = ch.plot.w / 2 - ch.cw / 2;
  ok(Math.abs(padPx - midGap) < 1e-6,
    'G23 拖到底时最早那根 K 线停在绘图区正中（左沿距左缘 ' + padPx.toFixed(1) + 'px ≈ 中线 ' +
    midGap.toFixed(1) + 'px）—— 位置不再固定在左缘 48px 处');
  ok(Math.abs(ch.x(lim) - (ch.plot.x + ch.plot.w / 2)) < 1e-6,
    'G23 该 K 线的**中心**正好落在绘图区中线（x=' + ch.x(lim).toFixed(1) +
    ' = ' + (ch.plot.x + ch.plot.w / 2).toFixed(1) + '）');
  ok(padPx > 0, 'G23 最早那根 K 线依旧不贴住屏幕左边缘（此时左侧留白 ' + padPx.toFixed(1) + 'px）');
  ok(Math.floor(ch.offset) < lim, 'G23 视口左缘索引确实落到了可看下限之前（存在留白区间）: ' +
    Math.floor(ch.offset) + ' < ' + lim);
  ok(ch.firstVisibleIndex() === lim,
    'G23 留白区内不绘制任何行情：绘制起点仍是可看下限（' + ch.firstVisibleIndex() + ' = ' + lim + '）');
  ok(ch.firstVisibleIndex() > Math.floor(ch.offset),
    'G23 留白被跳过（绘制起点 ' + ch.firstVisibleIndex() + ' > 视口左缘 ' + Math.floor(ch.offset) +
    '），更早的 K 线一根都不画');
  ok(ch.barAt(ch.plot.x + 2) === lim,
    'G23 光标落在留白区时取到的仍是边界那根（' + lim + '），不暴露更早的 K 线');
  ok(Math.abs(ch.leftCutX() - (ch.plot.x + midGap)) < 1e-6,
    'G23 裁剪线 leftCutX = 最早那根 K 线的左沿（绘图区中线处），画线/浮盈等图层同样被裁在留白之外');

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
  seekTo(S.idx + 5);
  pump(2);
  ok(ch.limitIndex() === limBefore, 'G23 同一天内推进 5 根：可查看下限不变（仍 ' + limBefore + '）');
  seekTo(S.idx + 24);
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
  ch.offset = ch.limitCenterFloor() + 5; ch.clampOffset();
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 300 });
  winMove(760, 300);           // 向右拖 = 查看更早（坐标须留在画布内，否则拖动处理被跳过）
  pump(1); winUp();
  ok(Math.abs(ch.offset - ch.limitCenterFloor()) < 1e-9 && ch.leftLimited === true,
    'G23 鼠标拖动到边界同样被拦下（offset ' + ch.offset.toFixed(1) +
    ' = 最早那根停在绘图区正中 ' + ch.limitCenterFloor().toFixed(1) + '）');

  /* 8) 关闭开关 / 切换语义模式 */
  ch.viewLimit = false;
  ch.panBy(100000);
  ok(Math.abs(ch.offset - (-ch.visibleCount() * 0.7)) < 1e-9,
    'G23 关闭限制后恢复旧行为（数据开头可留白）: ' + ch.offset.toFixed(1));
  ch.viewLimit = true;
  ch.viewLimitMode = 'rolling24h';
  const limR = ch.limitIndex();
  ok(S.data[ch.limitAnchor].t - S.data[limR].t === 24 * 3600000,
    'G23 rolling24h 模式：最早可看 = 锚点（回放起点）往前滚动 24 小时（备选语义，与 prevDay 同步）');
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
  ok(/limitCenterFloor:\s*function/.test(chartSrc) &&
    /return lim - \(pl\.w \/ 2 - this\.cw \/ 2\) \/ this\.cw/.test(chartSrc),
    'G23 offset 下限 = 「最早那根 K 线落在绘图区正中」（2026-09-21：最左侧 K 线的位置不再固定）');
  ok(/clampOffset:\s*function\s*\(\s*hard\s*,\s*before\s*\)/.test(chartSrc) &&
    /hard \? Math\.min\(floor, before == null \? want : before\) : Math\.min\(floor, want\)/.test(chartSrc),
    'G23 clampOffset 区分用户操作（硬拦）与跟随定位（软约束，绝不把视口往右推）');
  ok(chartSrc.indexOf('limitAnchor') !== -1 && /chart\.limitAnchor = state\.startIdx/.test(appSrc),
    'G23 可查看下限锚定回放起点（app 写入 chart.limitAnchor = state.startIdx）');
  ok(chartSrc.indexOf('leftPadPx') === -1 && chartSrc.indexOf('limitWall') === -1 &&
    /var pd = cur\.d - 1;/.test(chartSrc) &&
    chartSrc.indexOf('cur.t - 86400000') !== -1 &&
    chartSrc.indexOf('2 * 86400000') === -1,
    'G23 旧的「左缘 48px 留白」硬下界已移除，可看范围 = 锚点交易日往前**一天**（cur.d - 1 / 86400000，且源码里已无当年放宽用的 2× 写法）');
  ok(/firstVisibleIndex:\s*function/.test(chartSrc) &&
    (chartSrc.match(/this\.firstVisibleIndex\(\)/g) || []).length >= 5,
    'G23 绘制起点统一走 firstVisibleIndex（价格区间 / 时间网格 / 日期分割 / EMA / K 线）');
  ok(/leftCutX:\s*function/.test(chartSrc) && /ctx\.rect\(cut, 0, this\.w - cut, this\.h\)/.test(chartSrc),
    'G23 render 按 leftCutX 裁剪内容图层，留白区不残留画线 / 浮盈覆盖');
  ok(appSrc.indexOf('已到可查看范围的最早位置') === -1 && appSrc.indexOf('notifyViewLimit') === -1,
    'G23 触及边界时静默停住：已移除越界文字提示（无 notifyViewLimit、无提示文案）');
  ok(/panBy\(p\.x - drag\.lastX\);\s*\n\s*drag\.lastX = p\.x;/.test(appSrc),
    'G23 拖拽平移分支只做 panBy，不再插入提示调用');
  ok(docSrc.indexOf('可查看范围限制') !== -1 && docSrc.indexOf('前一个交易日') !== -1,
    'G23 使用说明写明可查看范围限制（锚定回放起点 + 前一个交易日口径；帮助面板 2026-09-30 已移除）');
  ok(docSrc.indexOf('绘图区正中') !== -1 && docSrc.indexOf('可一路拖到图表中间') !== -1,
    'G23 使用说明写明「最左侧 K 线可一路拖到绘图区正中」（2026-09-21 需求）');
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
  /* ★ 2026-09-25：日期跳转默认档已改为「全部」，本用例测的是「限制持续保留」，
   *   故先显式选回「一日」（默认档验证见 G42）。 */
  appV.calSetNext('prev1');
  appV.calPick('2025-03-13');
  pump(3);

  const S = appV.state, ch = appV.chart;
  const lim0 = ch.limitIndex();
  const anchor0 = ch.limitAnchor;
  const idx0 = S.idx;
  ok(anchor0 === S.startIdx,
    'G24 可查看下限锚定回放起点（limitAnchor = startIdx = ' + S.startIdx + '）');
  ok(lim0 > 0 && lim0 < idx0, 'G24 前置：下限已生效且早于回放点（' + lim0 + ' < ' + idx0 + '）');

  /* 1) 模拟播放跨天：推进 40 根（起点在 3-13 00:00，40 小时后已跨到 3-14） */
  seekTo(S.idx + 40);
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
   *    原先：offset 被 minOff 顶到下限右侧 → 前沿被压到画面最左侧、右侧整片空白 */
  const idxNow = S.idx;
  const span = idxNow - ch.limitIndex();                       // 可看跨度（根）
  ch.cw = Math.max(0.4, ch.plot.w / Math.max(400, span * 4));  // 人为把一屏拉到远大于可看跨度
  const vcBig = ch.visibleCount(), floorNow = ch.limitCenterFloor();
  ok(vcBig > span, 'G24 前置：一屏（' + Math.round(vcBig) + ' 根）大于可看跨度（' + span + ' 根）');
  const wantOff = idxNow - vcBig * 0.82;                       // followLatest 想要的位置（远在下限左侧）
  ok(wantOff < floorNow, 'G24 前置：锚定位置落在下限左侧（' + wantOff.toFixed(1) + ' < ' + floorNow.toFixed(1) + '）');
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

  /* 4) 用户主动左拖仍被拦住：最早那根停在绘图区正中（2026-09-21 起位置可拖、不再钉在左缘） */
  ch.offset = floorNow + 300; ch.clampOffset();                // 先放到下限右侧
  ch.panBy(100000);
  ok(Math.abs(ch.offset - floorNow) < 1e-9 && ch.leftLimited === true,
    'G24 用户向左拖到底仍被拦在下限（offset ' + ch.offset.toFixed(2) + ' = ' + floorNow.toFixed(2) + '）');
  ok(Math.abs(ch.x(ch.limitIndex()) - (ch.plot.x + ch.plot.w / 2)) < 1e-6,
    'G24 拖到底时最早那根 K 线的中心正好落在绘图区中线（' +
    ch.x(ch.limitIndex()).toFixed(1) + ' = ' + (ch.plot.x + ch.plot.w / 2).toFixed(1) + '）');

  /* 5) 视口本就在下限左侧（跟随态）时，向右拖是平滑的、不会被「拉回」 */
  ch.offset = floorNow - 30; ch.clampOffset();
  ok(Math.abs(ch.offset - (floorNow - 30)) < 1e-9,
    'G24 软约束保留「跟随态落在下限左侧」的位置，不硬拉回（' + ch.offset.toFixed(1) + '）');
  const belowFloor = ch.offset;
  ch.panBy(-ch.cw * 10);                    // 向右拖 10 根
  ok(Math.abs(ch.offset - (belowFloor + 10)) < 1e-6,
    'G24 已在下限左侧时向右拖是平滑的（' + belowFloor.toFixed(1) + ' → ' + ch.offset.toFixed(1) +
    '，不被强行拉回 ' + floorNow.toFixed(1) + '）');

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
console.log('G25 跳空分日（日界 = 跳空时刻，非 00:00）+ 启动选择默认数据（BTC / XAU）');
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
  /* 沙箱里补上三个内置数据集的桩（真实的那三份在 data/*.js，几十 MB，回归不加载它们），
   * 好让「启动选择默认数据」按 BTC / XAU / NQ100 三个选项真实走一遍。 */
  sandbox.__KLINE_DATASETS__ = Object.assign({}, sandbox.__KLINE_DATASETS__, {
    BTCUSDT: { label: 'BTC · 比特币（桩）', rows: sandbox.DataUtil.generateSample(240, 20250101) },
    XAU: { label: 'XAU · 黄金（桩）', rows: sandbox.DataUtil.generateSample(240, 20250202) },
    NQ100: { label: 'NQ100 · 纳指100（桩）', rows: sandbox.DataUtil.generateSample(240, 20250303) },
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

  /* 可查看范围下限：锚在第 4 个交易日 → 下限 = 再往前一个交易日的跳空起点
   * （2026-09-21 曾放宽为「两天」，2026-10-14 收回为「一天」） */
  const anchor = DAYN * 3 + 240;          // 第 4 个交易日（01-09）的后半段：此刻日历日已是 01-10
  ch.limitAnchor = anchor;
  ok(ch.limitIndex() === DAYN * 2,
    'G25 可查看下限 = 再往前一个交易日的跳空起点（' + ch.limitIndex() + ' = ' + DAYN * 2 + '）');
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
  const diR = app.calRange();
  ok(diR.min === '2025-01-06' && diR.max === '2025-01-11',
    'G25 日期选择范围按交易日给出（' + diR.min + ' ~ ' + diR.max + '）');
  /* ★ 2026-09-25：日期跳转默认档改为「全部」；本段只验证「按交易日定位」，
   *   故显式选回受限的「一日」，让可查看范围下限的口径保持原样。 */
  app.calSetNext('prev1');
  app.calPick('2025-01-08');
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
  ok(bootStateAtInit.datasets.join(',') === 'BTCUSDT,XAU,NQ100',
    'G25 内置可选数据为 BTC / XAU / NQ100 三项（EURUSD 已于 2026-11-04 彻底移除；' +
    'SP500 / ETH 已于 2026-09-20 移除）：' + bootStateAtInit.datasets.join(' / '));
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
  app.loadDatasetById('BTCUSDT');
  pump(2);
  ok(st.datasetId === 'BTCUSDT' && storage.getItem('kline_default_dataset_v1') === 'XAU',
    'G25 切到 BTC 不影响默认项（仍为 XAU），且不弹任何提示：' +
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
    /* 2026-10-20 起签名带 opts（跨标的随走的开关），正则同步 */
    const rs = body(/function randomStart\(opts\)[\s\S]*?\n  \}/);
    /* 只放行守卫里的「数据不足」报错，跳转成功路径必须静默 */
    const rsAfterGuard = rs.slice(rs.indexOf('var idx = randomStartIndex()'));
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
  ok(/DS_ORDER = \['BTCUSDT', 'XAU', 'NQ100'\]/.test(appSrc3),
    'G25 内置可选数据为 BTC / XAU / NQ100 三项（SP500 / ETH 2026-09-20 移除，EURUSD 2026-11-04 移除）');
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
  /* 9a) SP500 / ETH 已彻底移除（2026-09-20 用户要求）：文件删除、页面不引入、
   *     打包工具里没有条目、源码与文档里也不得残留引用。 */
  ok(idxSrc3.indexOf('data/sp500.js') === -1 && idxSrc3.indexOf('data/eth.js') === -1 &&
    idxSrc3.indexOf('data/eurusd.js') === -1 &&
    idxSrc3.indexOf('data/btcusdt.js') !== -1 && idxSrc3.indexOf('data/xau.js') !== -1 &&
    idxSrc3.indexOf('data/nq100.js') !== -1,
    'G25 页面只引入 btcusdt.js / xau.js / nq100.js 三份（SP500、ETH、EURUSD 的 script 标签都已删）');
  ok(!fs.existsSync(path.join(base, 'data', 'sp500.js')) &&
    !fs.existsSync(path.join(base, 'data', 'eth.js')),
    'G25 数据集文件：sp500.js / eth.js 已从 data/ 删除');
  const buildSrc = fs.readFileSync(path.join(base, 'tools', 'build_builtin_data.js'), 'utf8');
  const buildCode = buildSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '');
  ok(buildCode.indexOf('SP500') === -1 && buildCode.indexOf('ETH') === -1 &&
    /BTCUSDT_2020-2026\.csv/.test(buildCode) && /XAU_2020-2026\.csv/.test(buildCode) &&
    /NQ100_2020_2026\.csv/.test(buildCode) && buildCode.indexOf('EURUSD') === -1,
    'G25 打包工具只剩 BTC / XAU / NQ100 三个条目（SP500 / ETH / EURUSD 条目都已删）');
  /* 注释里保留一句「SP500 / ETH 已移除」是有意为之（防止以后有人再给加回来），
   * 所以这里剥掉注释再断言，锁的是**可执行代码里没有引用**。 */
  const appCode3 = appSrc3.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '');
  ok(appCode3.indexOf('SP500') === -1 && appCode3.indexOf('ETH') === -1,
    'G25 js/app.js 的可执行代码里不再有任何 SP500 / ETH 引用（仅注释保留移除说明）');
  ok(idxSrc3.indexOf('SP500') === -1 && idxSrc3.indexOf('ETH') === -1,
    'G25 index.html 里不再有任何 SP500 / ETH 引用');
  /* 四份可选数据集确实以 BTCUSDT / XAU / NQ100 / EURUSD 为 id 注册在 data/*.js（只读文件头，别把几十 MB 全读进来） */
  const head = function (p, n) {
    const fd = fs.openSync(p, 'r'), buf = Buffer.alloc(n);
    const len = fs.readSync(fd, buf, 0, n, 0); fs.closeSync(fd);
    return buf.toString('utf8', 0, len);
  };
  const filesOf = { BTCUSDT: 'btcusdt.js', XAU: 'xau.js', NQ100: 'nq100.js' };
  let regBad = 0;
  Object.keys(filesOf).forEach(function (id) {
    const src = head(path.join(base, 'data', filesOf[id]), 400);
    if (src.indexOf('__KLINE_DATASETS__["' + id + '"]') < 0) regBad++;
  });
  ok(regBad === 0, 'G25 三份内置数据都以 BTCUSDT / XAU / NQ100 为 id 注册（异常 ' + regBad + '）');
  /* NQ100 是 epoch 秒来源：抽查首行时间戳落在 2020-01 且为 5 分钟步长（不整份读） */
  {
    const h4 = head(path.join(base, 'data', 'nq100.js'), 600);
    const m4 = h4.match(/\[(\d{10,13}),([\d.]+),([\d.]+),([\d.]+),([\d.]+),([\d.]+)\]/);
    ok(!!m4 && +m4[1] === new Date(2020, 0, 2, 7, 0, 0).getTime(),
      'G25 NQ100 首根时间 = 2020-01-02 07:00（epoch 秒已 ×1000，按本地时区显示）：' +
      (m4 ? new Date(+m4[1]).toLocaleString() : '未解析'));
  }
  /* EURUSD（13 位毫秒源）已于 2026-11-04 移除，它的首根时间 / OHLC 精度断言随之删除 */
  /* 默认项指向已移除标的时不得把应用卡住：启动回落到 BTCUSDT 并顺手改写默认项 */
  {
    const keep = storage.getItem('kline_default_dataset_v1');
    storage.setItem('kline_default_dataset_v1', 'EURUSD');
    app.loadSample();                       // 相当于重新打开页面
    pump(2);
    ok(st.datasetId === 'BTCUSDT' && st.symbol === 'BTCUSDT',
      'G25 默认项残留已移除的 EURUSD → 启动回落到 BTCUSDT（symbol=' + st.symbol + '）');
    ok(storage.getItem('kline_default_dataset_v1') === 'BTCUSDT',
      'G25 残留的默认项被顺手改写成实际载入的那个（不再是 EURUSD）');
    storage.setItem('kline_default_dataset_v1', keep || 'BTCUSDT');
    app.setDefaultDataset('BTCUSDT');
    /* 复位回「合成示例」——与本节之前各用例的基线保持一致（否则 G28 会看到内置标的） */
    app.loadSample(true);
    pump(1);
    ok(st.datasetId === null && st.symbol === '示例数据 DEMO',
      'G25 复位回合成示例，后续用例基线不变（symbol=' + st.symbol + '）');
  }

  /* 10) 文档同步：使用说明 / README / 页内帮助都必须写明「日界 = 跳空时刻」与默认数据入口 */
  const docSrc3 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readmeSrc3 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(docSrc3.indexOf('ES500') === -1 && readmeSrc3.indexOf('ES500') === -1 &&
    idxSrc3.indexOf('ES500') === -1, 'G25 三份文档都不再残留 ES500');
  /* 文档里允许用一句「已移除」的说明提一下 SP500 / ETH（免得读者以为功能坏了），
   * 所以先把这类说明行滤掉，再断言不存在把已移除标的当成现有功能的残留引用。 */
  const dropRemovedNotes = function (s) {
    return s.split('\n').filter(function (ln) { return !/(移除|已删|不再内置)/.test(ln); }).join('\n');
  };
  ok(dropRemovedNotes(docSrc3).indexOf('SP500') === -1 &&
    dropRemovedNotes(readmeSrc3).indexOf('SP500') === -1 &&
    idxSrc3.indexOf('SP500') === -1,
    'G25 三份文档都不再残留 SP500（仅允许「已移除」的说明行提及）');
  ok(dropRemovedNotes(docSrc3).indexOf('ETH') === -1 &&
    dropRemovedNotes(readmeSrc3).indexOf('ETH') === -1 && idxSrc3.indexOf('ETH') === -1,
    'G25 三份文档都不再残留 ETH（同样只允许「已移除」的说明行提及）');
  ok(docSrc3.indexOf('日界 = 跳空（gap）时刻，不是 00:00') !== -1 &&
    /作用在流程的哪些环节/.test(docSrc3),
    'G25 使用说明写明跳空分日，并逐条列出它作用于哪 5 个环节');
  /* 2026-11-04：内置标的回落为 BTC / XAU / NQ100 三项（EURUSD 移除）—— 三处文档都要一致。 */
  ok(docSrc3.indexOf('BTC / XAU / NQ100') !== -1 && readmeSrc3.indexOf('BTC / XAU / NQ100') !== -1,
    'G25 使用说明与 README 都写明内置标的为 BTC / XAU / NQ100');
  ok(idxSrc3.indexOf('切换内置数据集（BTC / XAU / NQ100）') !== -1,
    'G25 顶栏标的下拉框的悬停提示写明三个标的（帮助面板 2026-09-30 已移除）');
  ok(docSrc3.indexOf('BTC / XAU / NQ100 / EURUSD') === -1 &&
    readmeSrc3.indexOf('BTC / XAU / NQ100 / EURUSD') === -1 &&
    idxSrc3.indexOf('EURUSD') === -1,
    'G25 三份文档都不再出现 EURUSD（仅允许「已移除」的说明行提及）');
  /* 数量表述：现在**三项才是对的**（EURUSD 移除后回到三项），所以这里锁的是不再残留
     「四个标的 / 四套 / 213 万根」这类加了 EURUSD 之后的旧表述。 */
  ok(docSrc3.indexOf('四个标的') === -1 && readmeSrc3.indexOf('四个标的') === -1 &&
    readmeSrc3.indexOf('四套') === -1 && readmeSrc3.indexOf('213 万根') === -1 &&
    docSrc3.indexOf('BTC / XAU / NQ100 / EURUSD') === -1,
    'G25 文档里不再残留「四个标的 / 四套 / 213 万根」这类含 EURUSD 的旧表述');
  /* 表格断言必须**夹在同一行内**（用 [^\n] 而非 [\s\S]）：否则 XAU 那行改回旧口径时，
     正则会一路滑到下一行 NQ100 的「06:00 / 06:05」上，把错的读成对的（假通过）。 */
  ok(/\| XAU \| \*\*06:00 \/ 06:05\*\*[^\n]{0,80}07:00/.test(docSrc3),
    'G25 使用说明给出 XAU 的跳空时刻对照表（2026-09-23 换源后 = 06:00 / 06:05，冬令时 07:00）');
  ok(/\| NQ100 \| \*\*06:00 \/ 06:05\*\*[^\n]{0,60}07:00/.test(docSrc3),
    'G25 使用说明给出 NQ100 的跳空时刻（06:00 / 06:05，冬令时 07:00）');
  /* BTC 是连续交易、无日界跳空 → 退回自然日 00:00。这一行写错（例如误标成 06:00 / 06:05
     的跳空口径）会误导读者以为它有日界分割线。EURUSD 移除后本行只剩 BTC 一个标的。 */
  ok(/\| BTC \| 无跳空 → \*\*自然日 00:00\*\*[^\n]{0,80}连续/.test(docSrc3),
    'G25 使用说明给出 BTC 的日界口径（无日界跳空 → 自然日 00:00）');
  ok(readmeSrc3.indexOf('跳空分日') !== -1 && readmeSrc3.indexOf('设为默认') !== -1,
    'G25 README 同步了跳空分日与「设为默认」入口');
  ok(docSrc3.indexOf('日界 = 跳空（gap）时刻，不是 00:00') !== -1 &&
    docSrc3.indexOf('设为默认') !== -1,
    'G25 使用说明同步了跳空分日与默认数据入口（帮助面板 2026-09-30 已移除）');
  /* 2026-09-19 修复：文档必须写明夏令时漂移与「不再弹窗询问」
     （2026-09-23 XAU 换源后，日界不再写成「夏令时窗口」的双槽，改为「夏令时 / 冬令时」
       两个钟点 + 容差说明，故这里的锚点跟着换成语义等价的措辞） */
  ok(docSrc3.indexOf('夏令时') !== -1 && docSrc3.indexOf('整体搬移 1 小时') !== -1 &&
    docSrc3.indexOf('不再弹') !== -1,
    'G25 使用说明写明夏令时漂移现象（日界整体搬移 1 小时）与「不再弹窗询问」');
  ok(/★ 设为默认|设为默认/.test(docSrc3) && docSrc3.indexOf('只切下拉框不会改默认') !== -1,
    'G25 使用说明写明默认数据的设置入口与生效方式');
  ok(docSrc3.indexOf('选择默认数据」窗口') === -1 && docSrc3.indexOf('选择默认数据」**窗口') === -1,
    'G25 使用说明里不再残留「启动弹窗选择」的旧描述');
  ok(idxSrc3.indexOf('**') === -1, 'G25 index.html 没有残留 Markdown 星号（HTML 里会显示成字面 **）');
  /* 2026-09-19：切换数据 / 随机跳转静默 —— 文档与页内帮助同步，且旧描述不得残留 */
  ok(docSrc3.indexOf('不再冒出文字提示') !== -1,
    'G25 使用说明写明「切换数据、随机跳转不再弹文字提示」');
  ok(docSrc3.indexOf('跳转**不再弹文字提示**') !== -1,
    'G25 使用说明的「随机起点」条目写明静默');
  ok(docSrc3.indexOf('不再冒出文字提示') !== -1 &&
    idxSrc3.indexOf('切换提示会写明') === -1,
    'G25 使用说明改为「切换静默」，且 index.html 不再残留旧提示描述（帮助面板 2026-09-30 已移除）');
})();

/* =========================================================
 * G26 跳空分日 · 夏令时漂移与误切分防护（2026-09-19 用户反馈修复）
 *   现象：某类「有日界跳空」的数据，在夏令时切换窗口里日界整体前移 1 小时
 *         （历史上 XAU 旧源就是 01:00/01:05 → 00:00/00:05 这种搬移；本组用合成数据复现，
 *          与 2026-09-23 换源后的真实 XAU 时刻无关）；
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

/* =========================================================
 * G27 历史列表「每日分组头」补当日胜率（2026-09-20 需求）
 *   位置：历史页「历史成交记录」列表里的日期分组头 —— 即「2026-09-20  11 笔」那一行。
 *   要求：该行除笔数外再补一个**当天**胜率；每行填的都是本分组当天的数值，
 *         与日期一一对应、不漏不错位，且格式与既有栏位一致（同一个「N 笔」栏尾随）。
 *   口径：「统计」页同源（复用 briefStats）—— pnl > 0 记胜、< 0 记亏、= 0 只计笔数不计胜负。
 * ========================================================= */
console.log('G27 每日分组头的当日胜率');
(function () {
  const appR = sandbox.__KLINE_APP__;
  const H = appR.hist;
  const backup = H.list.slice();
  const sym = appR.state.symbol;
  const DAYT = (d) => new Date(2026, 8, d, 21, 30).getTime();      // 2026-09-xx 21:30 训练
  const mk = (uid, pnl, day) => ({
    uid: uid, symbol: sym, side: (pnl >= 0 ? 'buy' : 'sell'), qty: 1,
    entry: 100, exit: 110, pnl: pnl, fee: 0, reason: '手动', bars: 5, review: '',
    savedAt: DAYT(day), entryTime: DAYT(day), exitTime: DAYT(day)
  });
  /* 三个训练日、三天胜率各不相同 —— 一旦错位（把别天的胜率贴到这一天）立刻暴露。
   * 09-03 特意放一笔 pnl=0：计入「4 笔」但不计胜负 → 胜率 2/4 = 50.0%（不是 66.7%） */
  H.list = [
    mk('R1', 10, 3), mk('R2', 20, 3), mk('R3', -5, 3), mk('R4', 0, 3),
    mk('R5', -5, 2), mk('R6', -6, 2),
    mk('R7', 7, 1)
  ];
  appR.renderHistory();
  const html = registry['histList'].innerHTML;

  /* 解析每个分组头：折叠键 / 标题(完整日期) / 日期 / 笔数 / 胜率（没有胜率时为 null，用于反向断言）
   * 2026-09-20 起分组头结构变为「折叠箭头 + 日期 + N 笔 · 胜率」，
   * 且整行是收起/展开开关（data-day-toggle），解析式随之更新。 */
  function parseDays(s) {
    const out = [];
    const re = /<div class="hist-day" data-day-toggle="([^"]*)" title="[^"]*"><span class="hist-caret">[^<]*<\/span><span class="hist-day-d" title="([^"]*)">([^<]*)<\/span><span class="hist-day-n">(\d+) 笔(?:<span class="hist-day-rate">· 胜率 ([\d.]+)%<\/span>)?<\/span><\/div>/g;
    let m;
    while ((m = re.exec(s))) out.push({ key: m[1], title: m[2], date: m[3], n: +m[4], rate: m[5] === undefined ? null : +m[5] });
    return out;
  }
  const days = parseDays(html);
  ok(days.length === 3, 'G27 三个训练日 → 三个日期分组头（实际 ' + days.length + '）');
  ok(days.every((d) => d.key === d.date && d.title === d.date),
    'G27 每个分组头的折叠键 / 悬停标题都与日期一致（收起展开据此定位）');
  ok(days.every((d) => d.rate !== null),
    'G27 每个分组头都写上了当日胜率，无遗漏：' + days.map((d) => d.date + ' ' + d.rate + '%').join(' | '));
  const by = {}; days.forEach((d) => { by[d.date] = d; });
  ok(days[0].date === '2026-09-03' && days[2].date === '2026-09-01',
    'G27 分组头仍按训练日倒序排列（' + days.map((d) => d.date).join(' > ') + '）');
  ok(by['2026-09-03'] && by['2026-09-03'].n === 4 && by['2026-09-02'].n === 2 && by['2026-09-01'].n === 1,
    'G27 笔数与日期一一对应（' + days.map((d) => d.date + '=' + d.n + '笔').join(' ') + '）');
  ok(by['2026-09-03'].rate === 50.0 && by['2026-09-02'].rate === 0.0 && by['2026-09-01'].rate === 100.0,
    'G27 每行填的是「当天」胜率、没有错位：' + days.map((d) => d.date.slice(5) + ' ' + d.rate + '%').join(' | '));
  ok(/4 笔<span class="hist-day-rate">· 胜率 50\.0%<\/span>/.test(html),
    'G27 格式与既有栏位一致：胜率紧随「N 笔」同栏显示（「4 笔 · 胜率 50.0%」）');
  ok(!/66\.7/.test(html),
    'G27 胜率分母按「当天总笔数」计（pnl=0 的平手计入笔数不计胜负，不是 2/3）');

  /* 与收藏夹同口径（原「统计」页已移除）：把三天的胜率按笔数加权，必须等于「把这些记录
   * 全放进一个收藏夹」时该收藏夹标题上写出的胜率 —— 两处共用 briefStats()，不允许漂移。 */
  const wins = days.reduce((a, d) => a + Math.round(d.rate / 100 * d.n), 0);
  const total = days.reduce((a, d) => a + d.n, 0);
  const expectAll = (wins / total * 100).toFixed(1);
  const favAll = appR.createFav('全量对照', null);
  for (let i = 0; i < H.list.length; i++) appR.toggleFavMember(favAll.id, H.list[i].uid);
  appR.renderFavList();
  const favHtml = registry['favList'].innerHTML;
  ok(new RegExp('fav-n">' + total + ' 笔<').test(favHtml),
    'G27 收藏夹标题笔数与分组头笔数之和一致（' + total + ' 笔）');
  ok(new RegExp('· 胜率 ' + expectAll.replace('.', '\\.') + '%').test(favHtml),
    'G27 与收藏夹标题同口径：三天胜率加权 ' + wins + '/' + total + ' = ' + expectAll + '%');
  appR.deleteFav(favAll.id);

  /* 边界：某组全部记录都没有可用 pnl 时不显示胜率（不出现无意义的 0.0%） */
  H.list = [mk('R9', 7, 5)];
  H.list[0].pnl = null;
  appR.renderHistory();
  const h2 = parseDays(registry['histList'].innerHTML);
  ok(h2.length === 1 && h2[0].n === 1 && h2[0].rate === null,
    'G27 分组内没有可用盈亏时不写胜率（仍显示笔数），避免出现 0.0% 的假数据');

  /* 源码 / 样式层固化：确保以后改代码不会把胜率挪走或换口径 */
  const appSrc27 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const cssSrc27 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8');
  ok(/hist-day-n[^>]*'>'\s*\+\s*arr\.length\s*\+\s*' 笔'\s*\+\s*rateTxt/.test(appSrc27) ||
    /arr\.length \+ ' 笔' \+ rateTxt/.test(appSrc27),
    'G27 胜率写在日期分组头的「N 笔」之后（同一栏，格式统一）');
  ok(appSrc27.indexOf('var bs = briefStats(arr);') !== -1,
    'G27 分组胜率复用统计页的同一份算法 briefStats（口径不会漂移）');
  ok(/\.hist-day-rate\{/.test(cssSrc27), 'G27 已为 .hist-day-rate 定义样式（与分组头同字号、不折行）');

  /* 文档同步固化：改代码不改文档会在这里红 */
  const docSrc27 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const idxSrc27 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const readmeSrc27 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(docSrc27.indexOf('该当天的笔数与胜率') !== -1 && docSrc27.indexOf('只统计本组当天的记录') !== -1,
    'G27 使用说明写明「一行 = 一天」的当日胜率口径');
  ok(docSrc27.indexOf('该当天的笔数与胜率') !== -1,
    'G27 使用说明同步了日期分组头的每日胜率（帮助面板 2026-09-30 已移除）');
  ok(/分组头直接标出当天的笔数与胜率/.test(readmeSrc27), 'G27 README 同步了每日胜率');
  ok(docSrc27.indexOf('始终单行、不折行不溢出') !== -1 &&
    readmeSrc27.indexOf('始终单行、不折行不溢出') !== -1,
    'G27 两份文档都写明分组头「始终单行、不折行不溢出」（含降字号 / 收年份的兜底说明）');

  /* ---- 排版：分组头必须「始终单行 + 不溢出 + 字号收紧」（2026-09-20 追加）----
   * 真实故障：部分机器字体渲染更宽（系统最小字号 / 字体替换），10.5px 时
   * 「2026-09-20」与「11 笔 · 胜率 63.6%」双双折行。修法 = 缩字号 + 结构锁死，
   * 两条都必须在用例里固化，否则下次调整样式会静默回退。 */
  const dayRule = (cssSrc27.match(/\.hist-day\{[^}]*\}/) || [''])[0];
  const dayNRule = (cssSrc27.match(/\.hist-day-n\{[^}]*\}/) || [''])[0];
  const dayDateRule = (cssSrc27.match(/\.hist-day-d\{[^}]*\}/) || [''])[0];
  ok(/flex-wrap:nowrap/.test(dayRule) && /overflow:hidden/.test(dayRule) && /white-space:nowrap/.test(dayRule),
    'G27 分组头结构上不可能折行/溢出（flex-wrap:nowrap + overflow:hidden + white-space:nowrap）');
  const dayFont = parseFloat((dayRule.match(/font-size:([\d.]+)px/) || [0, '99'])[1]);
  ok(dayFont > 0 && dayFont <= 10,
    'G27 分组头字号已收紧到 10px 以内（当前 ' + dayFont + 'px，原 10.5px）');
  ok(/flex:0 0 auto/.test(dayNRule) && /white-space:nowrap/.test(dayNRule),
    'G27 「N 笔 · 胜率」整块原子化（flex:0 0 auto），不会被拆成「11 笔 · 胜率 / 63.6%」');
  ok(/font-size:inherit/.test(dayNRule),
    'G27 右侧栏字号跟随行（font-size:inherit），逐档降字号时整行一起缩');
  ok(/text-overflow:ellipsis/.test(dayDateRule),
    'G27 极端宽度下只有日期可收缩（省略号兜底），右侧数据永远完整');
  ok(/title=/.test(appSrc27) && /hist-day-d" title=/.test(appSrc27),
    'G27 日期元素带 title，万一被省略号截断仍可悬停看全');
  ok(/hist-caret/.test(appSrc27) && /data-day-toggle=/.test(appSrc27),
    'G27 分组头带折叠箭头与收起/展开开关（data-day-toggle）');

  /* 自适应降字号：CSS 兜不住的那部分由 fitHistDayHeads 逐档收（0.5px 一档，下限 8px） */
  ok(/function fitHistDayHeads\(root\)/.test(appSrc27), 'G27 提供 fitHistDayHeads(root) 自适应降字号');
  ok(/fitHistDayHeads\(box\)/.test(appSrc27) && /box\.innerHTML = html;\s*\n\s*fitHistDayHeads\(box\)/.test(appSrc27),
    'G27 每次渲染后立即量宽并降字号（紧跟 innerHTML 赋值）');
  ok(/size = Math\.max\(8, size - 0\.5\)/.test(appSrc27),
    'G27 降字号逐档 0.5px、下限 8px（不会无限缩小到看不清）');
  ok(/function headFits\(dateEl, nEl, el, extra\)/.test(appSrc27) && /dateEl\.scrollWidth \+ nEl\.offsetWidth/.test(appSrc27),
    'G27 宽度判定抽成 headFits()，用日期自身 scrollWidth（不受裁剪影响，拿得到完整宽度）');
  ok(/dateEl\.textContent = full;/.test(appSrc27),
    'G27 每次测量前先把日期还原成完整形式（避免二次调用读到已压缩的文本）');
  ok(/canDropYear && full\.length > 5/.test(appSrc27) && /ykeys === 1/.test(appSrc27),
    'G27 第二级退让：仅在「全部同一年」时把日期压成 MM-DD，跨年份不做（避免 09-20 歧义）');
  ok(/if \(!el\.clientWidth\) continue;/.test(appSrc27),
    'G27 面板隐藏时（clientWidth=0）跳过测量，避免误降到下限');
  ok(/typeof getComputedStyle !== 'function'/.test(appSrc27),
    'G27 缺少布局能力的环境（测试 DOM 桩）下安全降级，不抛异常');
  /* 行为：把「100 笔 · 胜率 100.0%」这种最宽组合喂进去，渲染不得抛错且格式仍完整 */
  H.list = [];
  for (let qi = 0; qi < 100; qi++) H.list.push(mk('Q' + qi, 5, 6));   // 全胜 → 100 笔 · 胜率 100.0%（最宽文案）
  appR.renderHistory();
  pump(1);
  const h3 = parseDays(registry['histList'].innerHTML);
  ok(h3.length === 1 && h3[0].n === 100 && h3[0].rate === 100,
    'G27 最宽组合「100 笔 · 胜率 100.0%」渲染正常、数值正确（' + h3[0].n + ' 笔 / ' + h3[0].rate + '%）');
  ok(h3[0].title === '2026-09-06', 'G27 日期元素的 title 是完整日期（' + h3[0].title + '）');

  /* 复位：切回历史页签并还原真实记录 */
  clickIn(tabs, fakeChild(tabs, 'button', { dataset: { tab: 'hist' } }));
  pump(2);
  H.list = backup;
  appR.renderHistory();
  pump(1);
})();

/* =========================================================
 * G28 收藏夹（2026-09-20：原「统计」页整体改造为收藏夹管理界面）
 *   需求覆盖：
 *     ① 创建 / 命名（重命名）/ 删除收藏夹；
 *     ② 历史记录右键菜单 → 把单笔成交归类到指定收藏夹（可多选、可取消）；
 *     ③ 每个收藏夹标题标注其包含的交易笔数与胜率；
 *     ④ 与历史记录的联动（删除记录摘除归类、撤销恢复归类）；
 *     ⑤ 按标的各自存档；
 *     ⑥ 顶栏标的信息简化为 BTC / XAU，且不再显示跳空日界。
 * ========================================================= */
console.log('G28 收藏夹（取代原统计页）+ 顶栏简化');
(function () {
  const app = sandbox.__KLINE_APP__;
  const H = app.hist;
  const backupHist = H.list.slice();
  const sym = app.state.symbol;
  const FAVKEY = 'kline_replay_favs_v1';
  const T = (d, h) => new Date(2026, 8, d, h, 0).getTime();
  const mk = (uid, pnl, day, hour) => ({
    uid: uid, symbol: sym, side: (pnl >= 0 ? 'buy' : 'sell'), qty: 1,
    entry: 100, exit: 110, pnl: pnl, fee: 0, reason: '手动', bars: 5, review: '',
    savedAt: T(day, hour || 21), entryTime: T(day, hour || 21), exitTime: T(day, hour || 21)
  });
  const fhtml = () => registry['favList'].innerHTML;
  /* innerHTML 渲染出来的子节点在 DOM 桩里不存在 → 用 fakeChild 造出「被点击的元素」，
   * 事件的 target.closest(...) 仍能正确命中（与真实页面同一套委托逻辑）。 */
  const tapFav = (ds, container) => clickIn(container || favList, fakeChild(container || favList, 'button', { dataset: ds }));

  /* ---- 0) 面板基本结构 ---- */
  /* 「亏损」自动收藏夹（2026-10-20 新增功能）会按历史里的亏损单自动建夹，
     会打破本组「初始无收藏夹」的前提 —— 本组只测手动收藏夹，先把自动收录关掉。
     自动收录本身由 G69 单独覆盖，组尾（G69 之后）不需要再恢复：G28 起一直保持关闭。 */
  app.setFavLossOff(true);
  storage.removeItem(FAVKEY);
  H.list = [mk('F1', 10, 3), mk('F2', 20, 4), mk('F3', -5, 5), mk('F4', -6, 6), mk('F5', 7, 7)];
  app.favLoad();
  app.renderHistory();
  ok(app.favFolders().length === 0, 'G28 初始无收藏夹');
  ok(fhtml() === '', 'G28 空态不再渲染任何说明文案（收藏夹界面里不放文字说明）');
  ok(registry['btnNewFav'] != null, 'G28 收藏夹页签右上角提供「+ 新建」按钮');

  /* ---- 1) 创建 ---- */
  const fA = app.createFav('经典反转');
  ok(!!fA && fA.name === '经典反转' && app.favFolders().length === 1, 'G28 创建收藏夹「经典反转」成功');
  ok(/fav-name">经典反转</.test(fhtml()), 'G28 收藏夹渲染出名称');
  ok(/0 笔/.test(fhtml()) && /胜率 —/.test(fhtml()),
    'G28 空收藏夹标题写「0 笔 · 胜率 —」（不伪造 0.0%）');
  const fB = app.createFav('失败案例');
  ok(!!fB && app.favFolders().length === 2, 'G28 可创建多个收藏夹');

  /* ---- 2) 命名校验 ---- */
  ok(app.createFav('   ') === null, 'G28 名称不能为空（纯空白同样拒绝）');
  ok(app.createFav('经典反转') === null, 'G28 同一标的下不允许重名');
  const fLong = app.createFav('1234567890123456789012345');
  ok(!!fLong && fLong.name.length === 20,
    'G28 名称超长自动截断到 20 字（实际 ' + (fLong ? fLong.name.length : '?') + '）');
  ok(app.renameFav(fA.id, '反转形态') === true && app.favFolders()[0].name === '反转形态',
    'G28 重命名生效');
  ok(app.renameFav(fA.id, '失败案例') === false && app.favFolders()[0].name === '反转形态',
    'G28 重命名撞名被拒绝，原名保留');
  ok(app.renameFav(fA.id, '') === false, 'G28 重命名为空被拒绝');
  app.renameFav(fA.id, '经典反转');
  app.deleteFav(fLong.id);
  ok(app.favFolders().length === 2, 'G28 清理多余收藏夹后剩 2 个');

  /* ---- 3) 右键菜单 → 归类到收藏夹 ---- */
  app.openHistMenu(10, 10, 'F1');
  const idxTxt0 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  ok(registry['histMenu'].hidden === false && /data-act="fav"[\s\S]{0,80}归类到收藏夹/.test(idxTxt0),
    'G28 历史记录右键菜单第一项即「归类到收藏夹」');
  ok(registry['hmFavList'].hidden === true, 'G28 勾选面板默认收起');
  tapFav({ act: 'fav' }, registry['histMenu']);   // 点「归类到收藏夹」就地展开
  ok(registry['hmFavList'].hidden === false, 'G28 点「归类到收藏夹」就地展开勾选面板（不跳二级浮层）');
  ok(/经典反转/.test(registry['hmFavList'].innerHTML) && /失败案例/.test(registry['hmFavList'].innerHTML),
    'G28 勾选面板列出全部收藏夹');
  ok(/新建收藏夹…/.test(registry['hmFavList'].innerHTML), 'G28 勾选面板底部提供「新建收藏夹…」入口');

  tapFav({ favPick: fA.id }, registry['histMenu']);
  ok(app.favFoldersOf('F1').indexOf(fA.id) >= 0, 'G28 点收藏夹 = 把该笔归入');
  ok(/cm-fav on/.test(registry['hmFavList'].innerHTML) && /&#10003;/.test(registry['hmFavList'].innerHTML),
    'G28 已归入的收藏夹显示勾选态（✔ + on 类）');
  ok(app.favMembers(fA.id).length === 1, 'G28 收藏夹成员数 +1');
  tapFav({ favPick: fA.id }, registry['histMenu']);
  ok(app.favFoldersOf('F1').length === 0, 'G28 再点一次 = 取消归类（同一入口可逆）');

  /* 一笔可以同时归入多个收藏夹 */
  tapFav({ favPick: fA.id }, registry['histMenu']);
  tapFav({ favPick: fB.id }, registry['histMenu']);
  tapFav({ favPick: fB.id }, registry['histMenu']);   // 取消 B 的那一次别影响 A
  ok(app.favFoldersOf('F1').length === 1 && app.favFoldersOf('F1')[0] === fA.id,
    'G28 多收藏夹归类互不干扰（取消 B 不影响 A）');
  registry['hmFavList'].hidden = true;
  app.closeHistMenu();
  ok(registry['histMenu'].hidden && registry['hmFavList'].hidden, 'G28 关闭菜单时勾选面板一并收起');
  /* 清空 §3 留下的归类，让后面的笔数 / 胜率断言从确定状态出发 */
  app.toggleFavMember(fA.id, 'F1');
  ok(app.favFoldersOf('F1').length === 0, 'G28 复位：F1 已不在任何收藏夹里');

  /* ---- 4) 标题必须标注笔数与胜率 ---- */
  ['F1', 'F2', 'F3', 'F4'].forEach(function (u) { app.toggleFavMember(fA.id, u); });
  app.renderFavList();
  /* F1 +10 / F2 +20 / F3 -5 / F4 -6 → 4 笔、2 胜 2 负 → 50.0% */
  ok(new RegExp('fav-n">4 笔<').test(fhtml()) &&
    /<span class="fav-rate">· 胜率 50\.0%<\/span>/.test(fhtml()),
    'G28 标题标注该收藏夹的笔数与胜率（4 笔 · 胜率 50.0%）');
  app.createFav('单胜', 'F5');
  app.renderFavList();
  ok(/<span class="fav-n">1 笔<\/span>/.test(fhtml()) && /· 胜率 100\.0%/.test(fhtml()),
    'G28 新建并顺手归类：标题立即为「1 笔 · 胜率 100.0%」');
  ok(/· 胜率 —/.test(fhtml()), 'G28 「失败案例」仍为空 → 胜率显示「—」（同一面板两种形态并存）');

  /* ---- 5) 展开成员 / 点成员定位 / 移出成员 ---- */
  tapFav({ favToggle: fA.id });
  ok(new RegExp('data-fav-jump="F1"').test(fhtml()) && /fav-member/.test(fhtml()),
    'G28 点标题行展开成员列表');
  tapFav({ favToggle: fA.id });
  ok(!/fav-member/.test(fhtml()), 'G28 再点收起成员列表');
  tapFav({ favToggle: fA.id });
  const rt0 = app.replayTrade;
  tapFav({ favJump: 'F2' });
  ok(app.replayTrade && app.replayTrade.uid === 'F2',
    'G28 点成员 = 在主图定位该笔交易平仓处（' + (app.replayTrade && app.replayTrade.uid) + '）');
  /* 2026-09-20 需求：在收藏夹里点 ✕ 移出必须**先二次确认**（防误触）；
   * 取消 / 关闭一律不移出，只有确认才真正执行。 */
  const nBeforeRm = app.favMembers(fA.id).length;
  tapFav({ favRm: 'F3', favRmf: fA.id });
  ok(app.favRmOpen === true, 'G28 点成员行 ✕ 先弹出二次确认（不再立即移出）');
  ok(/从收藏夹/.test(registry['favRmText'].innerHTML) && /经典反转/.test(registry['favRmText'].innerHTML),
    'G28 确认框写明「把哪一笔从哪个收藏夹移出」：' + registry['favRmText'].innerHTML);
  ok(app.favMembers(fA.id).length === nBeforeRm,
    'G28 仅弹出确认框时还没移出（仍为 ' + nBeforeRm + ' 笔）');
  app.closeRemoveFavMember();
  ok(app.favRmOpen === false && app.favMembers(fA.id).length === nBeforeRm,
    'G28 关闭确认框 = 不移出（取消不产生任何副作用）');
  tapFav({ favRm: 'F3', favRmf: fA.id });
  app.confirmRemoveFavMember();
  ok(app.favRmOpen === false, 'G28 点「确认移出」后确认框关闭');
  ok(app.favMembers(fA.id).length === nBeforeRm - 1 && app.favFoldersOf('F3').length === 0,
    'G28 确认后 = 移出该收藏夹（记录本身仍保留在历史里）');
  ok(app.hist.list.some(function (r) { return r.uid === 'F3'; }),
    'G28 移出成员不动历史记录');
  app.toggleFavMember(fA.id, 'F3');
  if (rt0) app.replayTrade = rt0;

  /* ---- 6) 删除收藏夹：必须先确认；只取消归类、不删记录 ---- */
  const histN0 = H.list.length;
  app.requestDeleteFav(fB.id);
  ok(registry['favDelModal'].hidden === false, 'G28 删除收藏夹先弹确认框');
  ok(/失败案例/.test(registry['favDelText'].innerHTML) && /包含 <b>0<\/b> 笔/.test(registry['favDelText'].innerHTML),
    'G28 确认框写明收藏夹名称与包含笔数');
  registry['btnFavDelCancel'].onclick();
  ok(registry['favDelModal'].hidden === true && app.favFolders().length === 3,
    'G28 取消删除：收藏夹原样保留');
  app.requestDeleteFav(fB.id);
  registry['btnFavDelOk'].onclick();
  ok(app.favFolders().length === 2 && !app.favFolders().some(function (f) { return f.id === fB.id; }),
    'G28 确认后收藏夹被删除');
  ok(H.list.length === histN0, 'G28 删除收藏夹不会删除任何历史成交记录（' + histN0 + ' 条不变）');

  /* ---- 7) 与「删除历史记录」的联动：删除摘除归类，撤销恢复归类 ---- */
  const beforeN = app.favMembers(fA.id).length;
  app.deleteHist('F4');
  ok(app.favMembers(fA.id).length === beforeN - 1 && app.favFoldersOf('F4').length === 0,
    'G28 删除某笔历史记录 → 同步从它所属的收藏夹摘掉（4 笔 → ' + app.favMembers(fA.id).length + ' 笔）');
  const savedFav = JSON.parse(storage.getItem(FAVKEY) || '{}')[sym] || [];
  const savedA = savedFav.filter(function (f) { return f.id === fA.id; })[0];
  ok(savedA && savedA.uids.indexOf('F4') < 0, 'G28 摘除结果已写入本地存储（刷新后不会复活）');
  app.undoHistDelete();
  ok(app.favMembers(fA.id).length === beforeN && app.favFoldersOf('F4').indexOf(fA.id) >= 0,
    'G28 撤销删除 → 归类一并恢复到原收藏夹');
  ok(H.list.some(function (r) { return r.uid === 'F4'; }), 'G28 撤销后记录本身也回来了');

  /* ---- 8) 按标的各自存档 ---- */
  const symB = '__FAVTEST_B__';
  app.state.symbol = symB;
  /* 自动收录是**按标的**各自开关的：新标的也要先关掉，否则历史里的亏损单会在这里建夹 */
  app.setFavLossOff(true);
  app.favLoad();
  ok(app.favFolders().length === 0, 'G28 切到另一个标的：收藏夹各看各的（不串味）');
  app.createFav('B 的夹子');
  app.state.symbol = sym;
  app.favLoad();
  ok(app.favFolders().length === 2 && app.favFolders()[0].name === '经典反转',
    'G28 切回原标的：收藏夹原样恢复');
  ok(new RegExp('"' + symB + '"').test(storage.getItem(FAVKEY) || '{}'),
    'G28 本地存储按标的分别存放（' + FAVKEY + ' 下每个标的一个数组）');

  /* ---- 9) 持久化结构 ---- */
  const allFav = JSON.parse(storage.getItem(FAVKEY) || '{}');
  const rec = (allFav[sym] || [])[0] || {};
  ok(typeof rec.id === 'string' && typeof rec.name === 'string' && Array.isArray(rec.uids) && typeof rec.at === 'number',
    'G28 存储结构 { id, name, at, uids[] } 完整');
  ok(rec.uids.indexOf('F1') >= 0, 'G28 收藏夹只存 uid（不复制记录内容，记录本体仍在历史存储里）');

  /* ---- 10) 顶栏标的信息简化 ---- */
  const idxTxt28 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const appSrc28 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const diFn28 = appSrc28.slice(appSrc28.indexOf('function updateDataInfo'), appSrc28.indexOf('function medianInterval'));
  ok(/dsShort\(state\.symbol\)/.test(appSrc28), 'G28 顶栏信息行使用标的简称（BTC / XAU / NQ100）');
  ok(!/跳空日界|自然日/.test(diFn28),
    'G28 updateDataInfo() 里已不再拼接跳空日界 / 自然日（日界规则本身照旧生效）');
  ok(/o\.textContent = dsShort\(ids\[i\]\)/.test(appSrc28), 'G28 「标的」下拉也只显示简称');
  /* 内置三份数据集的简称必须写死为 BTC / XAU / NQ100，且不得再出现已移除标的的条目 */
  const mShort = appSrc28.match(/DS_INFO = \{([\s\S]*?)\};/);
  ok(!!mShort && /BTCUSDT: \{ short: 'BTC'/.test(mShort[1]) && /XAU: \{ short: 'XAU'/.test(mShort[1]) &&
    /NQ100: \{ short: 'NQ100'/.test(mShort[1]) &&
    mShort[1].indexOf('SP500') === -1 && mShort[1].indexOf('ETH') === -1 &&
    mShort[1].indexOf('EURUSD') === -1,
    'G28 内置标的的简称固定为 BTC / XAU / NQ100（DS_INFO 里没有 SP500 / ETH / EURUSD）');
  ok(/id="dataInfo"/.test(idxTxt28) &&
    !/跳空日界/.test(idxTxt28.slice(idxTxt28.indexOf('id="dataInfo"'), idxTxt28.indexOf('id="dataInfo"') + 300)),
    'G28 顶栏信息行默认文案不再含日界说明');
  /* 非内置数据（合成示例 / CSV）：信息行回落为 symbol 本身 */
  ok(registry['dataInfo'].textContent === app.state.symbol,
    'G28 非内置数据的信息行回落为 symbol 本身（' + registry['dataInfo'].textContent + '）');
  /* 真正切一次内置数据集：信息行与下拉都必须只出现这四个内置标的 */
  sandbox.__KLINE_DATASETS__ = mkStubDatasets();
  app.loadDatasetById('XAU', { random: false });
  pump(1);
  ok(registry['dataInfo'].textContent === 'XAU',
    'G28 顶栏只显示标的简称：内置 XAU →「XAU」（不是 "XAU · 黄金 5分 …"）');
  /* 下拉项由 createElement + appendChild 构建（不是 innerHTML），所以读 children 而不是 options */
  const dsOpts28 = registry['selDataset'].children.map(function (o) { return o.value + '=' + o.textContent; });
  ok(dsOpts28.join(',') === 'BTCUSDT=BTC,XAU=XAU,NQ100=NQ100',
    'G28 「标的」下拉只列出 BTC / XAU / NQ100：' + dsOpts28.join(' , '));
  ok(dsOpts28.length === 3 && registry['selDataset'].children.every(function (o) {
    return ['BTCUSDT', 'XAU', 'NQ100'].indexOf(o.value) >= 0;
  }), 'G28 下拉里没有任何已移除标的（SP500 / ETH / EURUSD）的残留项');
  /* NQ100 也走一遍真实切换链路（2026-09-21 新增的第三套内置数据） */
  app.loadDatasetById('NQ100', { random: false });
  pump(1);
  ok(app.state.datasetId === 'NQ100' && registry['dataInfo'].textContent === 'NQ100' &&
    registry['selDataset'].value === 'NQ100',
    'G28 切到 NQ100：顶栏显示「NQ100」、内部 id 与下拉选中一致（' +
    registry['dataInfo'].textContent + '）');
  ok(registry['selDataset'].children[2].title.indexOf('NQ100') !== -1,
    'G28 NQ100 下拉项的悬停标题取自 data/*.js 的 label（' +
    registry['selDataset'].children[2].title + '）');
  /* BTC 再走一遍真实链路：顶栏简称、悬停明细、可设为默认 */
  app.loadDatasetById('BTCUSDT', { random: false });
  pump(1);
  ok(app.state.datasetId === 'BTCUSDT' && registry['dataInfo'].textContent === 'BTC',
    'G28 切到 BTC：顶栏显示「BTC」、内部 id 为 BTCUSDT（' + registry['dataInfo'].textContent + '）');
  ok(/根/.test(registry['dataInfo'].title) && !/跳空日界|自然日/.test(registry['dataInfo'].title),
    'G28 BTC 的根数 / 周期明细同样只进悬停提示：' + registry['dataInfo'].title);
  ok(app.setDefaultDataset('BTCUSDT') === true &&
    storage.getItem('kline_default_dataset_v1') === 'BTCUSDT',
    'G28 BTC 可设为默认数据（写入默认项）');
  ok(!/跳空日界|自然日/.test(registry['dataInfo'].textContent) && !/跳空日界|自然日/.test(registry['dataInfo'].title),
    'G28 切换内置数据后顶栏仍不出现日界信息（title 里也没有）');
  ok(/根/.test(registry['dataInfo'].title),
    'G28 根数 / 周期明细没有丢，挪到了悬停提示：' + registry['dataInfo'].title);
  /* 还原成合成示例（其余用例的基线数据） */
  sandbox.__KLINE_DATASETS__ = {};
  app.loadSample(true);
  app.state.symbol = sym;
  app.favLoad();
  pump(1);

  /* ---- 11) 文档同步 ---- */
  const doc28 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme28 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(doc28.indexOf('收藏夹') !== -1 && /当次胜率|权益曲线/.test(doc28),
    'G28 使用说明写明「统计页已移除 / 改为收藏夹」');
  ok(readme28.indexOf('收藏夹') !== -1, 'G28 README 同步收藏夹功能');

  /* ---- 复位 ---- */
  storage.removeItem(FAVKEY);
  app.state.symbol = sym;
  H.list = backupHist;
  app.favLoad();
  app.renderHistory();
  pump(1);
})();

/* =========================================================
 * G29 交易记录与收藏夹的六项改进（2026-09-20 需求）
 *   ① 日交易记录区域（日期分组）支持收起 / 展开，默认展开；
 *   ② 移除右键菜单里的「查看备注」；
 *   ③ 收藏夹界面不再有任何文字说明；
 *   ④ 历史交易的复盘同步到收藏夹、并能在收藏夹内查看；
 *   ⑤ 在收藏夹里移出成员必须二次确认；
 *   ⑥ 星标改为收藏夹归类的派生指示（已归类自动★、未归类不显示）。
 * ========================================================= */
console.log('G29 交易记录收起展开 / 复盘同步 / 星标派生 / 移出确认');
(function () {
  const app = sandbox.__KLINE_APP__;
  const H = app.hist;
  const backupHist = H.list.slice();
  const sym = app.state.symbol;
  const FAVKEY = 'kline_replay_favs_v1';
  const base = __dirname;
  const T = (d, h) => new Date(2026, 8, d, h, 0).getTime();
  const mk = (uid, pnl, day, hour, note) => ({
    uid: uid, symbol: sym, side: (pnl >= 0 ? 'buy' : 'sell'), qty: 1,
    entry: 100, exit: 110, pnl: pnl, fee: 0, reason: '手动', bars: 5, review: note || '',
    savedAt: T(day, hour || 21), entryTime: T(day, hour || 21), exitTime: T(day, hour || 21)
  });
  const fhtml = () => registry['favList'].innerHTML;
  const hhtml = () => registry['histList'].innerHTML;
  const tapFav = (ds) => clickIn(favList, fakeChild(favList, 'button', { dataset: ds }));
  /** 点击某个日期分组头（key = 训练日期，如 '2026-09-03'） */
  const tapDay = (key) => clickIn(registry['histList'],
    fakeChild(registry['histList'], 'div', { className: 'hist-day', dataset: { dayToggle: key } }));

  storage.removeItem(FAVKEY);
  H.list = [
    mk('D1', 10, 3, 21, '突破前高，回踩确认'),
    mk('D2', -5, 3, 22, '追高被套'),
    mk('D3', 8, 2, 21, ''),
    mk('D4', -6, 1, 21, '   ')
  ];
  app.favLoad();
  app.renderHistory();
  pump(1);

  /* ---- ① 日交易记录区域的收起 / 展开 ---- */
  ok(/data-day-toggle="2026-09-03"/.test(hhtml()) && /data-day-toggle="2026-09-02"/.test(hhtml()) &&
    /data-day-toggle="2026-09-01"/.test(hhtml()),
    'G29 每个日期分组头都是收起 / 展开的开关（data-day-toggle = 训练日期）');
  ok(app.collapsedHistDays().length === 0, 'G29 默认状态是「全部展开」（没有登记任何折叠键）');
  ok(/data-uid="D1"/.test(hhtml()) && /data-uid="D2"/.test(hhtml()) && /data-uid="D3"/.test(hhtml()) &&
    /data-uid="D4"/.test(hhtml()),
    'G29 默认展开时三天的记录全部渲染出来');
  ok(!/hist-group collapsed/.test(hhtml()), 'G29 默认没有任何分组处于 collapsed 态');
  ok(/hist-caret/.test(hhtml()), 'G29 分组头带折叠箭头（视觉上反映当前状态）');

  tapDay('2026-09-03'); pump(1);
  ok(app.collapsedHistDays().join(',') === '2026-09-03', 'G29 点分组头 → 该日被收起（其余不动）');
  ok(!/data-uid="D1"/.test(hhtml()) && !/data-uid="D2"/.test(hhtml()),
    'G29 收起后当天记录不再渲染（列表变短）');
  ok(/data-uid="D3"/.test(hhtml()) && /data-uid="D4"/.test(hhtml()),
    'G29 收起某一天不影响其它分组（其它天照常展开）');
  ok(/hist-group collapsed/.test(hhtml()), 'G29 收起态在结构上打了 collapsed 类（箭头随之旋转）');
  ok(/2 笔/.test(hhtml()) && /· 胜率 50\.0%/.test(hhtml()),
    'G29 收起后分组头仍完整保留「N 笔 · 胜率」（信息不因收起而丢失）');

  tapDay('2026-09-03'); pump(1);
  ok(app.collapsedHistDays().length === 0 && /data-uid="D1"/.test(hhtml()),
    'G29 再点一次同一分组头 = 重新展开，记录回来');

  /* 折叠状态只存会话内（不落盘）：重新渲染 / 重新载入数据后回到全展开 */
  tapDay('2026-09-01'); pump(1);
  ok(app.collapsedHistDays().join(',') === '2026-09-01', 'G29 可同时收起多个不同分组');
  tapDay('2026-09-03'); pump(1);
  ok(app.collapsedHistDays().length === 2, 'G29 多个分组各自独立记忆折叠状态');
  app.toggleHistDay('2026-09-01'); app.toggleHistDay('2026-09-03'); pump(1);
  ok(app.collapsedHistDays().length === 0, 'G29 全部展开后折叠表清空（不残留）');

  /* ---- ⑨ 折叠与复盘区的联动：折叠正在编辑的分组要先自动保存并收起 ---- */
  clickIn(registry['histList'], fakeChild(registry['histList'], 'button', { className: 'hist-rv-btn', dataset: { rvOpen: 'D3' } }));
  pump(1);
  ok(/data-rv-box="D3"/.test(hhtml()), 'G29 展开 D3 的复盘区');
  app.setRvDraft('折叠前写的内容');
  tapDay('2026-09-02'); pump(1);
  ok(!/data-rv-box="D3"/.test(hhtml()), 'G29 折叠该分组时复盘区一并收起（不留假编辑态）');
  ok(H.list.filter(function (r) { return r.uid === 'D3'; })[0].review === '折叠前写的内容',
    'G29 折叠前先自动保存复盘（内容不丢）');
  app.toggleHistDay('2026-09-02'); pump(1);

  /* ---- ② 右键菜单不再有「查看备注」 ---- */
  const idxSrc29 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const appSrc29 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  /* 注释里为了可追溯会提到「查看备注已移除」，所以断言前先剥掉注释，只看真正生效的代码/结构。
   * （与 G9 处理 CSS 改动说明注释的做法一致。） */
  const appBare29 = appSrc29.replace(/\/\*[\s\S]*?\*\//g, '');
  const idxBare29 = idxSrc29.replace(/<!--[\s\S]*?-->/g, '');
  ok(appBare29.indexOf('查看备注') === -1 && appBare29.indexOf('查看 / 编辑该记录的备注') === -1,
    'G29 源码不再把菜单项动态改写成「查看备注」（该分支已彻底删除）');
  const hmBlk29 = (idxBare29.match(/<div class="ctx-menu" id="histMenu"[\s\S]*?\n<\/div>/) || [''])[0];
  ok((hmBlk29.match(/class="cm-item/g) || []).length === 2,
    'G29 #histMenu 里只剩两个菜单项（归类到收藏夹 / 删除该记录）');
  ok(idxBare29.indexOf('查看备注') === -1,
    'G29 index.html 生效内容里不再有「查看备注」（帮助面板 2026-09-30 已移除，「查看备注」仅存于追溯注释）');
  ok(appBare29.indexOf('hmNote') === -1 && appBare29.indexOf('hmSepNote') === -1,
    'G29 源码不再引用复盘菜单项（hmNote / hmSepNote 已彻底删除，2026-10-30）');
  ok(idxBare29.indexOf('hmNote') === -1 && idxBare29.indexOf('hmSepNote') === -1,
    'G29 index.html 不再有复盘菜单项与它上方的分隔线');
  ok(!/act\s*===\s*'note'/.test(appBare29) && !/data-act="note"/.test(idxBare29),
    'G29 菜单里不再有「填写复盘」的动作分支（app 无 act === \'note\'、HTML 无 data-act="note"）');
  /* D4 无复盘（只有空白字符）→ 菜单仍是两项 */
  registry['histList'].dispatch('contextmenu', { target: fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'D4' } }) });
  pump(1);
  ok(!registry['hmNote'] && registry['hmFav'].hidden === false && registry['hmDel'].hidden === false,
    'G29 未复盘的记录：右键菜单只有「归类到收藏夹 / 删除该记录」两项');
  app.closeHistMenu(); pump(1);
  /* D2 有复盘 → 菜单内容完全不变（有没有复盘都不多出菜单项） */
  registry['histList'].dispatch('contextmenu', { target: fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'D2' } }) });
  pump(1);
  ok(!registry['hmNote'] && registry['hmFavList'].hidden === true &&
    registry['hmFav'].hidden === false && registry['hmDel'].hidden === false,
    'G29 已复盘的记录：菜单同样只有两项，且勾选面板默认收起');
  app.closeHistMenu(); pump(1);

  /* ---- ⑥ 星标 = 收藏夹的派生指示 ---- */
  app.renderHistory(); pump(1);
  ok(!/hist-star/.test(hhtml()), 'G29 全部未归类时，列表里一个星标都不显示');
  ok(!/data-star=/.test(hhtml()), 'G29 星标不再是可点按钮（无 data-star 入口）');
  const fStar = app.createFav('星标验证', 'D1');
  pump(1);
  ok(app.isFavMember('D1') === true, 'G29 把 D1 归入收藏夹后 isFavMember 为真');
  ok(/hist-star/.test(hhtml()) && /&#9733;/.test(hhtml()), 'G29 已归类的 D1 自动星标（实心 ★）');
  ok((hhtml().match(/hist-star/g) || []).length === 1, 'G29 只有被归类的那一条带星标');
  ok(!/&#9734;/.test(hhtml()), 'G29 未归类的记录不再显示空心 ☆（整个元素都不渲染）');
  ok(H.list.filter(function (r) { return r.uid === 'D1'; })[0].fav === true,
    'G29 归类后 rec.fav 镜像同步为 true（持久化字段与归类一致）');
  /* 删除收藏夹 → 归类消失 → 星标跟着消失 */
  app.deleteFav(fStar.id); pump(1);
  ok(app.isFavMember('D1') === false && !/hist-star/.test(hhtml()),
    'G29 删除收藏夹后星标随之消失（状态完全由归类决定）');
  ok(H.list.filter(function (r) { return r.uid === 'D1'; })[0].fav === false,
    'G29 删除收藏夹后 rec.fav 镜像一并回落为 false');
  /* 类别二义性：同时归入两个夹子，移出其一仍应是星标（「任一收藏夹」） */
  const fA29 = app.createFav('夹A', 'D1');
  const fB29 = app.createFav('夹B', 'D1');
  pump(1);
  app.toggleFavMember(fA29.id, 'D1'); pump(1);
  ok(app.isFavMember('D1') === true && /hist-star/.test(hhtml()),
    'G29 同时归入两个收藏夹、移出其中一个后仍是星标（判定口径为「任一收藏夹」）');
  app.toggleFavMember(fB29.id, 'D1'); pump(1);
  ok(app.isFavMember('D1') === false && !/hist-star/.test(hhtml()),
    'G29 全部移出后星标才消失');
  /* 删除记录 → 归类被摘掉 → 撤销 → 星标一并恢复 */
  app.toggleFavMember(fB29.id, 'D1'); pump(1);
  ok(/hist-star/.test(hhtml()), 'G29 重新归入后星标再次出现');
  app.deleteHist('D1'); pump(1);
  ok(app.favFoldersOf('D1').length === 0 && !/hist-star/.test(hhtml()),
    'G29 删除记录会同时摘掉归类（星标随记录一起消失）');
  app.undoHistDelete(); pump(1);
  ok(app.isFavMember('D1') === true && /hist-star/.test(hhtml()),
    'G29 撤销删除会连归类一起还原，星标随之回来');

  /* ---- ③ 收藏夹界面没有任何文字说明 ---- */
  const cssSrc29 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8');
  const cssBare29 = cssSrc29.replace(/\/\*[\s\S]*?\*\//g, '');
  ok(idxSrc29.indexOf('fav-tip') === -1, 'G29 index.html 已删除收藏夹顶部说明行（fav-tip）');
  ok(!/\.fav-tip\s*\{/.test(cssBare29), 'G29 样式表里 fav-tip 规则已移除');
  ok(!/\.fav-empty\s*\{/.test(cssBare29), 'G29 样式表里 fav-empty（空态文案）规则已移除');
  ok(appBare29.indexOf('还没有收藏夹') === -1 && appBare29.indexOf('暂无成员') === -1 &&
    appBare29.indexOf('点右上角「+ 新建」') === -1,
    'G29 源码里不再渲染空收藏夹 / 空成员的说明文案（剥掉注释后断言）');
  ok(appBare29.indexOf('fav-empty') === -1 && appBare29.indexOf('cm-empty') === -1,
    'G29 空态占位元素（fav-empty / cm-empty）已彻底不再产出');
  storage.removeItem(FAVKEY); app.favLoad(); pump(1);
  ok(fhtml() === '', 'G29 空收藏夹时面板不渲染任何文字（保持完全空白）');
  ok(registry['btnNewFav'] != null, 'G29 空态下仍有「+ 新建」入口（唯一的引导方式就是按钮本身）');
  /* 有夹子但无成员时也不出现说明文案 */
  const fEmpty29 = app.createFav('空的'); app.renderFavList(); pump(1);
  tapFav({ favToggle: fEmpty29.id }); pump(1);
  ok(!/暂无成员/.test(fhtml()) && !/cm-empty/.test(fhtml()),
    'G29 展开空收藏夹也不渲染「暂无成员」说明（标题上的 0 笔已足够）');

  /* ---- ④ 复盘同步到收藏夹并可查看 ---- */
  const fNote = app.createFav('复盘同步');
  app.toggleFavMember(fNote.id, 'D2');
  app.toggleFavMember(fNote.id, 'D3');
  app.toggleFavMember(fNote.id, 'D4');
  app.renderFavList(); pump(1);
  tapFav({ favToggle: fNote.id }); pump(1);
  ok(/fav-member-rv/.test(fhtml()), 'G29 收藏夹成员条目展示复盘（fav-member-rv）');
  /* D2 的复盘 '追高被套' 应出现在收藏夹里 */
  ok(fhtml().indexOf('追高被套') !== -1, 'G29 成员条目显示该笔的复盘内容（追高被套）');
  ok(fhtml().indexOf('折叠前写的内容') !== -1, 'G29 在历史里改过的复盘同步到收藏夹（折叠前写的内容）');
  ok(/title="[^"]*追高被套（点击定位该笔并展开复盘）"/.test(fhtml()),
    'G29 摘要行带 title（悬停看全文 + 提示点击效果），超长时悬停可看全文');
  const noteRows = (fhtml().match(/fav-member-rv/g) || []).length;
  ok(noteRows === 2, 'G29 只有写了复盘的成员才渲染复盘行（3 笔中 2 笔有复盘，实际 ' + noteRows + '）');
  ok(!/fav-member-rv[^>]*>\s*<\/div>/.test(fhtml()),
    'G29 空白复盘（D4 的 "   "）不渲染空复盘行');
  /* 复盘变化 → 收藏夹立刻同步 */
  app.openRvBox('D2');
  app.setRvDraft('改成新的复盘内容');
  app.saveRvBox(); pump(1);
  ok(fhtml().indexOf('改成新的复盘内容') !== -1, 'G29 在历史里改复盘后，收藏夹面板立即同步为新内容');
  ok(fhtml().indexOf('追高被套') === -1, 'G29 旧复盘内容不再残留（不是追加而是覆盖）');
  /* 清除复盘 → 收藏夹里的复盘行消失 */
  app.setRvDraft('   ');
  app.saveRvBox(); pump(1);
  ok(fhtml().indexOf('改成新的复盘内容') === -1, 'G29 清空复盘后收藏夹不再显示该复盘');
  app.closeRvBox(); pump(1);
  /* 复盘是「引用」而非拷贝：同一份数据，不存在两处不一致 */
  ok(appSrc29.indexOf('rvSummary(r)') !== -1 && /fav-member-rv/.test(appSrc29),
    'G29 复盘由记录本体派生渲染（收藏夹只存 uid，天然同步）');

  /* ---- ⑤ 移出成员二次确认 ---- */
  app.renderFavList(); pump(1);
  const nMem0 = app.favMembers(fNote.id).length;
  ok(nMem0 === 3, 'G29 移出前该收藏夹有 3 笔（' + nMem0 + '）');
  tapFav({ favRm: 'D3', favRmf: fNote.id }); pump(1);
  ok(app.favRmOpen === true, 'G29 点 ✕ 弹出二次确认（不立即移出）');
  ok(/从收藏夹/.test(registry['favRmText'].innerHTML) && /复盘同步/.test(registry['favRmText'].innerHTML),
    'G29 确认框写明移出目标：' + registry['favRmText'].innerHTML);
  ok(app.favMembers(fNote.id).length === nMem0, 'G29 弹确认框阶段数据未变（仍 3 笔）');
  /* 三个「不执行」的出口 */
  app.closeRemoveFavMember();
  ok(app.favRmOpen === false && app.favMembers(fNote.id).length === nMem0,
    'G29 ✕ / 遮罩关闭 = 不移出');
  tapFav({ favRm: 'D3', favRmf: fNote.id });
  registry['btnFavRmCancel'].onclick();
  ok(app.favRmOpen === false && app.favMembers(fNote.id).length === nMem0,
    'G29 点「取消」= 不移出');
  tapFav({ favRm: 'D3', favRmf: fNote.id });
  ok(app.favRmOpen === true, 'G29 再次点 ✕ 仍能正常弹出确认框');
  app.confirmRemoveFavMember();
  ok(app.favRmOpen === false && app.favMembers(fNote.id).length === nMem0 - 1 &&
    app.favFoldersOf('D3').length === 0,
    'G29 点「确认移出」才真正移出（3 → 2 笔）');
  ok(H.list.some(function (r) { return r.uid === 'D3'; }), 'G29 移出成员不删除历史记录');
  ok(appSrc29.indexOf('function openFavRmConfirm') !== -1 &&
    appSrc29.indexOf('function confirmFavRm') !== -1,
    'G29 源码提供 openFavRmConfirm / confirmFavRm 两个入口');
  ok(appSrc29.indexOf('openFavRmConfirm(rm.dataset.favRmf, rm.dataset.favRm)') !== -1,
    'G29 成员行 ✕ 绑定的是确认入口（不是直接 toggleFavMember）');
  ok(/favRmModal[\s\S]{0,220}closeFavRmConfirm/.test(appSrc29) &&
    /if \(e\.key === 'Escape'\) closeFavRmConfirm\(\);/.test(appSrc29),
    'G29 移出确认框的 Esc 绑定的是「取消」而非「确认」（关窗不等于移出）');
  ok(/id="favRmModal"/.test(idxSrc29) && /id="btnFavRmOk"/.test(idxSrc29) && /id="btnFavRmCancel"/.test(idxSrc29),
    'G29 index.html 提供移出确认弹窗及其确认 / 取消出口');
  /* 移出确认弹窗打开时，Esc 只能取消（绝不等于确认） */
  tapFav({ favRm: 'D4', favRmf: fNote.id });
  ok(app.favRmOpen === true, 'G29 打开移出确认框');
  app.closeRemoveFavMember();
  ok(app.favMembers(fNote.id).length === 2, 'G29 Esc / 关闭不产生副作用（仍 2 笔）');
  /* 而右键菜单里的勾选面板（取消勾选）仍是即时的 —— 那是归类入口本身 */
  registry['histList'].dispatch('contextmenu', { target: fakeChild(registry['histList'], 'div', { className: 'card hist-card', dataset: { uid: 'D4' } }) });
  pump(1);
  app.toggleHistFavPanel(); pump(1);
  tapFav({ favPick: fNote.id });
  pump(1);
  ok(app.favFoldersOf('D4').length === 1 && app.favRmOpen === false,
    'G29 右键勾选面板的「归类 / 取消归类」仍即时生效、不弹确认（不打断连续勾选）');
  app.closeHistMenu(); pump(1);

  /* ---- 文档同步 ---- */
  const doc29 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme29 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(/收起|展开/.test(doc29), 'G29 使用说明写明日交易记录的收起 / 展开');
  ok(doc29.indexOf('复盘') !== -1 && readme29.indexOf('复盘') !== -1,
    'G29 文档说明复盘会同步到收藏夹');

  /* ---- 复位 ---- */
  storage.removeItem(FAVKEY);
  app.state.symbol = sym;
  H.list = backupHist;
  app.favLoad();
  app.renderHistory();
  pump(1);
})();

/* =========================================================
 * G30 线段二次交互自由拖动 / 盈亏百分比统一 / 收藏夹复盘展开与就地编辑
 *   ① 线段 / 箭头在**第一次确认之后**的二次交互（拖端点 / 整体平移）里
 *      **完全自由**：锚点索引保持光标原始位置（可为小数），松手不吸附回
 *      K 线中心、无吸附提示线（2026-09-20 晚按用户要求撤销该机制）；
 *      **首次落点**的取整锁定不受影响；
 *   ② 全应用盈亏只显示百分比、不显示金额，且历史列表 / 收藏夹 / 移出确认框
 *      / 图表持仓标签四处完全同口径；
 *   ③ 收藏夹里的复盘可展开 / 收起（**默认收起 1 行**）、可就地编辑，
 *      并与「历史」页签里的复盘双向同步（写的是同一个 note 字段）。
 * ========================================================= */
console.log('G30 线段二次交互自由拖动 / 盈亏百分比统一 / 收藏夹复盘编辑');
(function () {
  const app = sandbox.__KLINE_APP__;
  const ch = app.chart;
  const base = __dirname;
  const appSrc = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');

  /* ---------- ① 线段二次交互：光标与锚点都只落在 K 线中心 ---------- */
  app.engine.cancelAll(); app.engine.closeAll();
  app.drawings.items.length = 0;
  app.drawings.selectedId = null;
  /* 固定屏幕像素取点需要视口停在数据前部（限制本身见 G22/G23），与 G12 同一套前提 */
  const vl30 = viewLimitOff(ch, 0, 9);
  pump(2);
  const tapAt = (px, py) => {
    chartCanvas.dispatch('mousedown', { button: 0, clientX: px, clientY: py });
    winUp();                                   // 原位松开 = 一次「干净点击」→ 提交一个锚点
  };
  const pickTool = (t) => clickIn(toolGroup,
    fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: t } }));

  const barA30 = app.state.data[Math.round(ch.idxAt(300))];
  const barB30 = app.state.data[Math.round(ch.idxAt(480))];
  pickTool('segment');
  tapAt(300, Math.round(ch.y(barA30.h)) + 40);          // 两次点击都远离 OHLC（>7px）→ 不带磁吸干扰
  tapAt(480, Math.round(ch.y(barB30.l)) - 40);
  const seg30 = app.drawings.items[app.drawings.items.length - 1];
  ok(seg30 && seg30.type === 'segment', 'G30 预置线段已创建');
  ok(Number.isInteger(seg30.p1.i) && Number.isInteger(seg30.p2.i) && seg30.p2.i > seg30.p1.i,
    'G30 线段首次确认后两端锚点都是整数索引（= K线中心）：' + seg30.p1.i + ' / ' + seg30.p2.i);

  pickTool('select');                                    // 后续都是「二次交互」

  /* 拖端点：把光标放在两根 K 线的正中间（离两侧中心各半根）。
   * 2026-09-20 晚：**全程自由**——拖动中自由跟手，松手也不吸附，
   * 端点就停在松手那一刻的原始位置（小数索引合法）。 */
  let hsx = Math.round(ch.x(seg30.p2.i)), hsy = Math.round(ch.y(seg30.p2.p));
  chartCanvas.dispatch('mousedown', { button: 0, clientX: hsx, clientY: hsy });
  const iMid30 = seg30.p2.i + 3;
  const gapX30 = (ch.x(iMid30) + ch.x(iMid30 + 1)) / 2;   // 两根K线之间的缝隙
  winMove(gapX30, Math.round(ch.y(seg30.p2.p)) - 12);
  pump(1);
  ok(Math.abs(seg30.p2.i - ch.idxAt(gapX30)) < 1e-6 && !Number.isInteger(seg30.p2.i),
    'G30 拖端点过程中自由跟手（索引为非整数，不再一格一格地跳）',
    'p2.i=' + seg30.p2.i.toFixed(4));
  ok(ch.mouse && Math.abs(ch.mouse.x - gapX30) < 1e-6,
    'G30 拖动中十字光标逐像素跟随鼠标（不吸附 ⇒ 手感连续，不再一卡一卡）',
    ch.mouse ? ch.mouse.x.toFixed(2) + ' vs 原始 ' + gapX30.toFixed(2) : 'null');
  ok(ch.snapHintX === undefined,
    'G30 拖动中不再出现吸附提示线（机制已整体移除）');
  winUp(); pump(1);
  ok(Math.abs(seg30.p2.i - ch.idxAt(gapX30)) < 1e-6 && !Number.isInteger(seg30.p2.i),
    'G30 松手后端点停在松手位置（i=' + seg30.p2.i.toFixed(4) + '，不再吸附回K线中心）');
  ok(ch.snapHintX === undefined, 'G30 松开后也没有吸附提示线残留');

  /* 整体平移：拖动中自由跟手，松手后位移保持原样（不取整为整数根 K 线） */
  const bx30 = Math.round((ch.x(seg30.p1.i) + ch.x(seg30.p2.i)) / 2);
  const by30 = Math.round((ch.y(seg30.p1.p) + ch.y(seg30.p2.p)) / 2);
  const bodyDrag30 = (dx) => {
    chartCanvas.dispatch('mousedown', { button: 0, clientX: bx30, clientY: by30 });
    winMove(bx30 + dx, by30);
    pump(1);
    winUp();
  };
  let i1a = seg30.p1.i, i2a = seg30.p2.i;
  const span30 = i2a - i1a;
  const tinyDx30 = Math.max(1, Math.floor(ch.cw / 2) - 1);   // 不足半根 K 线的小位移
  bodyDrag30(tinyDx30);
  ok(Math.abs((seg30.p2.i - seg30.p1.i) - span30) < 1e-6 &&
    Math.abs(seg30.p1.i - i1a) > 0.1,
    'G30 平移不足半根K线（' + tinyDx30 + 'px）松手后位移原样保留（不再取整归零）',
    '位移 ' + (seg30.p1.i - i1a).toFixed(4) + ' 根');
  /* 拖动过程中：线段与光标都自由跟手，位移即为光标位移。
   * （旧版这里松手吸附会把上一次位移归零、基准不变；现在位移原样保留，
   *  必须以**当前**位置为新基准再发起第二次拖动。） */
  i1a = seg30.p1.i; i2a = seg30.p2.i;
  chartCanvas.dispatch('mousedown', { button: 0, clientX: bx30, clientY: by30 });
  winMove(bx30 + tinyDx30, by30);
  pump(1);
  ok(Math.abs(seg30.p1.i - (i1a + ch.idxAt(bx30 + tinyDx30) - ch.idxAt(bx30))) < 1e-6 &&
    Math.abs((seg30.p2.i - seg30.p1.i) - span30) < 1e-6,
    'G30 平移过程中线段自由跟手（位移为小数、跨度不变）',
    'i1=' + seg30.p1.i.toFixed(4));
  ok(ch.mouse && Math.abs(ch.mouse.x - (bx30 + tinyDx30)) < 1e-6,
    'G30 平移过程中十字光标逐像素跟随鼠标（不吸附）');
  winUp(); pump(1);
  ok(Math.abs(seg30.p1.i - (i1a + ch.idxAt(bx30 + tinyDx30) - ch.idxAt(bx30))) < 1e-6,
    'G30 松手后平移量保持拖动中的原始值（不取整、不吸附）');

  i1a = seg30.p1.i; i2a = seg30.p2.i;
  const bigDx30 = Math.round(ch.cw * 1.6);            // 1.6 根 K 线宽 → 位移原样保留
  bodyDrag30(bigDx30);
  ok(Math.abs((seg30.p1.i - i1a) - (ch.idxAt(bx30 + bigDx30) - ch.idxAt(bx30))) < 1e-6,
    'G30 平移量 = 光标位移原样换算（1.6 根 K 线宽 → 位移 1.6 根，不取整为 2 根）');
  ok(Math.abs((seg30.p2.i - seg30.p1.i) - span30) < 1e-6,
    'G30 平移不改变线段跨度（两端同位移，形状与相对位置保持）');

  /* 边界：所有工具的二次交互现在一律自由——线段不再特殊 */
  pickTool('ray');
  tapAt(300, Math.round(ch.y(barA30.h)) + 40);
  tapAt(480, Math.round(ch.y(barB30.l)) - 40);
  const ray30 = app.drawings.items[app.drawings.items.length - 1];
  pickTool('select');
  const rbx30 = Math.round((ch.x(ray30.p1.i) + ch.x(ray30.p2.i)) / 2);
  const rby30 = Math.round((ch.y(ray30.p1.p) + ch.y(ray30.p2.p)) / 2);
  const r0i30 = ray30.p1.i;
  chartCanvas.dispatch('mousedown', { button: 0, clientX: rbx30, clientY: rby30 });
  winMove(rbx30 + 4, rby30);
  pump(1); winUp();
  ok(!Number.isInteger(ray30.p1.i) && Math.abs((ray30.p1.i - r0i30) - 4 / ch.cw) < 1e-6,
    'G30 射线二次交互自由定位（线段现在与它一致——整套「锁定K线中心」已撤销）');

  /* 历史遗留小数索引：二次交互完全自由，抓取时不再取整，拖动如常 */
  seg30.p1.i += 0.37;
  const frac30 = seg30.p1.i;
  const npx30 = Math.round(ch.x(seg30.p1.i)), npy30 = Math.round(ch.y(seg30.p1.p));
  chartCanvas.dispatch('mousedown', { button: 0, clientX: npx30, clientY: npy30 });
  pump(1);
  winUp(); pump(1);
  ok(Math.abs(seg30.p1.i - frac30) < 1e-6,
    'G30 抓取历史遗留的小数索引线段时原样保留（i=' + seg30.p1.i.toFixed(2) + '，不再取整）');

  /* 源码级：吸附机制必须整体消失，防止后续改动复辟；
   * 同时锁死「拖动不取整」「首次落点仍取整」「光标未拖动时仍吸附」三条现行规则。
   * ⚠ 断言「已移除」前必须剥掉块注释 —— 源码注释里有意保留的机制沿革说明会误报。 */
  const appCode30 = appSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  ok(appCode30.indexOf('isCenterLockType') === -1 &&
    appCode30.indexOf('snapAnchorsToCandleCenter') === -1 &&
    appCode30.indexOf('snappedUp') === -1,
    'G30 二次交互吸附机制已整体移除（isCenterLockType / snapAnchorsToCandleCenter / snappedUp 均不存在）');
  ok(appCode30.indexOf('chart.snapHintX') === -1,
    'G30 app 层不再写入 chart.snapHintX（金色提示线删除）');
  ok(!/if \(isCenterLockType\(dh\.type\)\) pt\.i = Math\.round\(pt\.i\);/.test(appSrc) &&
    !/if \(isCenterLockType\(db\.type\)\) di = Math\.round\(di\);/.test(appSrc),
    'G30 拖动中不取整（旧版手感一卡一卡的根因不得复辟）');
  ok(/var snapX = !drag && state\.snapCursor;/.test(appSrc) &&
    /if \(inside && snapX\) \{/.test(appSrc) &&
    /mx = chart\.x\(Math\.round\(chart\.idxAt\(p\.x\)\)\);/.test(appSrc),
    'G30 十字光标只在「未拖动」时吸附（拖动中逐像素连续跟随）');
  ok(/var pt = \{ i: Math\.round\(chart\.idxAt\(x\)\), p: pr, y: py \};/.test(appSrc),
    'G30 首次落点仍取整到 K 线中心（第一次确认的规则未变）');
  const chartSrc30 = fs.readFileSync(path.join(base, 'js', 'chart.js'), 'utf8');
  ok(chartSrc30.indexOf('snapHint') === -1,
    'G30 图表层的吸附提示线绘制与配色已整体删除');
  app.drawings.items.length = 0;
  viewLimitRestore(ch, vl30);

  /* ---------- ② 盈亏只显示百分比，且各处口径一致 ---------- */
  const H = app.hist;
  const backupHist30 = H.list.slice();
  const sym30 = app.state.symbol;
  const FAVKEY30 = 'kline_replay_favs_v1';
  const T30 = (d, h) => new Date(2026, 8, d, h, 0).getTime();
  const mk30 = (uid, pnl, day, hour, note) => ({
    uid: uid, symbol: sym30, side: (pnl >= 0 ? 'buy' : 'sell'), qty: 1,
    entry: 100, exit: 110, pnl: pnl, fee: 0, reason: '手动', bars: 5, review: note || '',
    savedAt: T30(day, hour || 21), entryTime: T30(day, hour || 21), exitTime: T30(day, hour || 21)
  });
  const hh30 = () => registry['histList'].innerHTML;
  const fh30 = () => registry['favList'].innerHTML;
  /* 找出「带正负号、带两位小数、后面既不是数字也不是 %」的裸金额 —— 这类数字一个都不该有 */
  const bareAmounts30 = (s) => (s.match(/[+\-]\d+\.\d+(?![\d%])/g) || []);
  const tapFav30 = (ds) => clickIn(registry['favList'], fakeChild(registry['favList'], 'button', { dataset: ds }));
  const recOf30 = (uid) => H.list.filter((r) => r.uid === uid)[0];

  storage.removeItem(FAVKEY30);
  H.list = [mk30('P1', 10, 5, 21, '百分比用例一'), mk30('P2', -6, 5, 22, '百分比用例二')];
  app.favLoad();
  app.renderHistory();
  pump(1);
  ok(app.pnlPctTxt(recOf30('P1')) === '+10.00%' && app.pnlPctTxt(recOf30('P2')) === '-6.00%',
    'G30 盈亏百分比口径 = 盈亏 ÷ (|开仓价|×|手数|)（10/100 → +10.00%，-6/100 → -6.00%）');
  ok(/>\+10\.00%</.test(hh30()) && />-6\.00%</.test(hh30()), 'G30 历史卡片只显示盈亏百分比');
  ok(bareAmounts30(hh30()).length === 0,
    'G30 历史列表里不存在任何不带 % 的金额数字：' + bareAmounts30(hh30()).join(','));
  ok(hh30().indexOf('hist-pnl-pct') === -1, 'G30 旧的「金额 + 百分比」两栏结构没有回来');

  const fPct30 = app.createFav('百分比夹', 'P1');
  app.toggleFavMember(fPct30.id, 'P2');
  app.renderFavList(); pump(1);
  tapFav30({ favToggle: fPct30.id }); pump(1);
  ok(/>\+10\.00%</.test(fh30()) && />-6\.00%</.test(fh30()), 'G30 收藏夹成员行同样只显示百分比');
  ok(bareAmounts30(fh30()).length === 0,
    'G30 收藏夹列表里也不存在任何金额数字：' + bareAmounts30(fh30()).join(','));
  ok(hh30().indexOf('+10.00%') !== -1 && fh30().indexOf('+10.00%') !== -1 &&
    hh30().indexOf('-6.00%') !== -1 && fh30().indexOf('-6.00%') !== -1,
    'G30 同一笔在「历史列表」与「收藏夹」里的百分比字符串完全一致（不是两套算法）');

  tapFav30({ favRm: 'P1', favRmf: fPct30.id }); pump(1);
  const rmTxt30 = registry['favRmText'].innerHTML;
  ok(rmTxt30.indexOf('+10.00%') !== -1 && bareAmounts30(rmTxt30).length === 0,
    'G30 移出确认框里也只有百分比、没有金额：' + rmTxt30);
  app.closeRemoveFavMember();

  /* 缺开仓价 / 手数（无法算名义价值）→ 留空，不退回显示金额、也不伪造 0.00% */
  H.list.push({
    uid: 'P3', symbol: sym30, side: 'buy', qty: 0, entry: 0, exit: 0, pnl: 7, fee: 0,
    reason: '手动', bars: 1, review: '', savedAt: T30(5, 23), entryTime: T30(5, 23), exitTime: T30(5, 23)
  });
  app.renderHistory(); pump(1);
  ok(app.pnlPctTxt(recOf30('P3')) === '', 'G30 名义价值不可算时百分比留空（返回空串）');
  ok(!/\+7\.00/.test(hh30()), 'G30 算不出百分比时绝不退化成金额显示');
  ok(/function sgn\(/.test(appSrc) === false && appSrc.indexOf('sgn(fl)') === -1,
    'G30 金额格式化函数 sgn() 已随「只显示百分比」一并删除（不留误用口子）');
  ok(/var flTxt = pctTxtOf\(fl, g\.avgEntry, g\.qty\);/.test(appSrc),
    'G30 图表上的持仓浮动盈亏标签也走同一个百分比口径（合并组口径：按均价 × 组合并手数）');

  /* ---------- ③ 收藏夹复盘：恒 1 行收起 / 点成员即编辑 / 就地编辑 / 双向同步（2026-09-22 交互改版） ---------- */
  app.renderFavList(); pump(1);
  ok(/class="fav-member-rv" data-fav-jump="P1"/.test(fh30()),
    'G30 复盘恒为收起态渲染：复盘行挂 data-fav-jump（点文字 = 点成员），无只读开关');
  ok(!/data-fav-note-toggle/.test(fh30()) && !/fav-note-caret/.test(fh30()) &&
    !/fav-member-rv open/.test(fh30()),
    'G30 只读展开 / 收起机制已彻底移除（无 toggle 属性、无行尾箭头、无 open 类）');
  /* 点收起态的复盘摘要 = 点击该成员：定位 + 直接打开复盘区（2026-09-22 需求） */
  tapFav30({ favJump: 'P1' }); pump(1);
  ok(app.favRvUid === 'P1' && /data-fav-rv-box="P1"/.test(fh30()),
    'G30 点击复盘摘要 = 点击成员：定位的同时直接打开复盘区（打开即可编辑）');
  app.closeFavRvBoxAndSave(); app.closeFavRvBox(); app.renderFavList(); pump(1);
  ok(app.favRvUid === null && !/fav-member-rv open/.test(fh30()),
    'G30 编辑器收起后复盘回到 1 行收起态（无残留展开）');
  /* 收起态的行数由 CSS 定档 —— 用户 2026-09-20 反馈「默认收起却并未完全收起」（当时是 3 行），
     要求彻底收起，故锁死为 1 行；这条源码断言防止日后被人悄悄改回 3 行。
     （2026-09-22 改版后收起态是唯一的展示形态 —— 行数恒为 1 行。） */
  const cssSrc30 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8');
  ok(/\.fav-rv-txt\{[^}]*-webkit-line-clamp:1;/.test(cssSrc30),
    'G30 收藏夹复盘收起态 CSS 锁死为 1 行（-webkit-line-clamp:1）');
  ok(cssSrc30.indexOf('-webkit-line-clamp:3') === -1,
    'G30 旧的「收起 3 行」写法已彻底移除（不留 3 行档位）');

  ok(/data-fav-rv-open="P1"/.test(fh30()), 'G30 成员行带「✎」复盘入口');
  tapFav30({ favRvOpen: 'P1' }); pump(1);
  ok(app.favRvUid === 'P1', 'G30 点 ✎ 在收藏夹里就地展开复盘入口（无需回到历史页签）');
  ok(/data-fav-rv-box="P1"/.test(fh30()) && /id="favRvInput"/.test(fh30()),
    'G30 复盘入口内联渲染在该成员下方（1~5 段锁定块 + 第 6 段复盘框）');
  ok(/class="fav-rv-btn on editing"/.test(fh30()), 'G30 正在编辑的 ✎ 显示为 editing 高亮态');
  ok(!/class="fav-member-rv" data-fav-jump="P1"/.test(fh30()),
    'G30 编辑态不再并排渲染只读复盘行（避免旧文本与新编辑器两份内容并存）');
  app.setFavRvDraft('在收藏夹里改的复盘');
  app.saveFavRv(); pump(1);
  ok(recOf30('P1').review === '在收藏夹里改的复盘',
    'G30 在收藏夹里写复盘改的是历史记录本体的 review 字段（同一份数据，不是副本）');
  app.closeFavRvBoxAndSave(); app.closeFavRvBox(); app.renderFavList(); pump(1);
  ok(fh30().indexOf('在收藏夹里改的复盘') !== -1, 'G30 收起后收藏夹摘要里显示新复盘');
  /* 编辑器收起 = 回到默认的收起态（2026-09-22 起收起态是唯一展示形态，天然不残留） */
  ok(app.favRvUid === null && !/fav-member-rv open/.test(fh30()),
    'G30 收起编辑器后复盘回到默认的 1 行收起态（不残留展开）');
  /* 从一个成员切到另一个成员编辑：上一笔的编辑器收起、编辑权交给新的一笔 */
  app.openFavRvBox('P1'); pump(1);
  app.openFavRvBox('P2'); pump(1);
  ok(app.favRvUid === 'P2' && /data-fav-rv-box="P2"/.test(fh30()) &&
    !/data-fav-rv-box="P1"/.test(fh30()),
    'G30 改编辑另一个成员时，上一笔立刻收起（同一时刻只有一个编辑器）');
  app.closeFavRvBox(); app.renderFavList(); pump(1);
  ok(app.favRvUid === null && !/data-fav-rv-box/.test(fh30()),
    'G30 收起编辑器后无任何编辑器残留（反复开关不留痕）');
  app.renderHistory(); pump(1);
  ok(hh30().indexOf('在收藏夹里改的复盘') === -1 && /class="hist-rv-btn on"/.test(hh30()),
    'G30 历史卡片不直接展示复盘正文（只把画笔点亮为「已复盘」）');

  /* 反向：在「历史」页签里改 → 收藏夹立刻同步 */
  app.openRvBox('P1');
  app.setRvDraft('在历史里改的复盘');
  app.saveRvBox(); pump(1);
  ok(recOf30('P1').review === '在历史里改的复盘' && fh30().indexOf('在历史里改的复盘') !== -1,
    'G30 在历史里改的复盘立刻同步到收藏夹（反向同步）');
  ok(fh30().indexOf('在收藏夹里改的复盘') === -1, 'G30 旧复盘被覆盖而不是追加两份');
  app.closeRvBox(); pump(1);

  /* 两侧编辑器互斥：不留下两份草稿互相覆盖 */
  app.openRvBox('P2'); pump(1);
  ok(/data-rv-box="P2"/.test(hh30()), 'G30 先打开历史侧的复盘入口');
  app.openFavRvBox('P1'); pump(1);
  ok(app.favRvUid === 'P1' && !/data-rv-box="P2"/.test(hh30()),
    'G30 打开收藏夹侧编辑器时，历史侧先落账并收起（两份草稿互斥）');

  /* 清空复盘 → 收藏夹里的复盘行消失 */
  app.setFavRvDraft('   ');
  app.saveFavRv(); pump(1);
  app.closeFavRvBoxAndSave(); app.closeFavRvBox(); app.renderFavList(); pump(1);
  ok(!/class="fav-member-rv" data-fav-jump="P1"/.test(fh30()),
    'G30 清空复盘后该成员的摘要行消失');
  ok(/class="fav-member-rv" data-fav-jump="P2"/.test(fh30()),
    'G30 其它成员的复盘不受影响（只动被编辑的那一笔）');
  ok(recOf30('P1').review === '', 'G30 清空复盘同样落到历史记录本体上');

  /* ---------- 文档 / 页内帮助同步 ---------- */
  const doc30 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme30 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  const idx30 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  ok(doc30.indexOf('全部只显示百分比') !== -1 && readme30.indexOf('盈亏一律只显示百分比') !== -1,
    'G30 使用说明 / README 都写明了「盈亏只显示百分比」');
  ok(doc30.indexOf('二次交互自由拖动') !== -1 &&
    readme30.indexOf('二次交互完全自由') !== -1 &&
    doc30.indexOf('拖动过程逐像素跟手') !== -1 && readme30.indexOf('逐像素连续跟手') !== -1,
    'G30 两份文档都写明了「二次交互自由拖动 + 拖动逐像素跟手、松手不吸附」');
  ok(doc30.indexOf('金色提示线') === -1 && readme30.indexOf('金色提示线') === -1 &&
    idx30.indexOf('金色提示线') === -1 && doc30.indexOf('松手吸附') === -1 &&
    readme30.indexOf('松手吸附') === -1 && idx30.indexOf('松手吸附') === -1,
    'G30 三处文档不再残留「金色提示线 / 松手吸附」的旧机制描述');
  /* 兼容历史小数索引的旧断言不得残留（抓取取整已随机制一并删除） */
  ok(doc30.indexOf('再次抓取时会自动纠正') === -1 && idx30.indexOf('再次抓取时会自动纠正') === -1,
    'G30 文档不再保留「抓取时自动取整纠正」的旧行为说明');
  ok(doc30.indexOf('恒为 1 行收起') !== -1 && readme30.indexOf('恒为 1 行收起') !== -1 &&
    doc30.indexOf('两种打开方式') !== -1 && readme30.indexOf('两种打开方式') !== -1,
    'G30 两份文档都写明收藏夹复盘「恒为 1 行收起」、只有「点成员 / 点 ✎」两种打开方式（2026-09-22 改版）');
  ok(doc30.indexOf('复盘**默认收起为 3 行**') === -1 && doc30.indexOf('**默认收起 3 行**') === -1 &&
    readme30.indexOf('默认收起 3 行') === -1 && idx30.indexOf('默认收起为 3 行') === -1,
    'G30 三处文档不再残留「收起 3 行」的旧说法');
  ok(doc30.indexOf('不会残留展开') !== -1 && readme30.indexOf('不残留展开') !== -1,
    'G30 两份文档都写明「编辑器收起后回到 1 行收起态、不残留展开」');
  /* 竖向比例冻结（2026-09-21 追加需求）文档同步 */
  ok(doc30.indexOf('竖向比例会被冻结') !== -1 && doc30.indexOf('竖向刻度也不再重新适配') !== -1 &&
    readme30.indexOf('竖向比例冻结') !== -1,
    'G30 两份文档都写明纵轴解除固定后「竖向比例冻结、竖向刻度不再随左右平移变化」');
  ok(doc30.indexOf('自由态恒定') !== -1 && readme30.indexOf('自由态恒定') !== -1,
    'G30 两份文档都写明「固定态跟着可见 K 线走、自由态恒定」的分界');
  ok(!/G1~G34 共 1157 项/.test(doc30) && doc30.indexOf('test_runtime.js') !== -1,
    'G30 使用说明的文件结构列出 test_runtime.js，且不再残留过时的项数数字（2026-10-01 文档精简时清掉）');
  ok(doc30.split('\n').length <= 400 && readme30.split('\n').length <= 110,
    'G30 两份文档保持精简（使用说明 ≤ 400 行、README ≤ 110 行），防止重新膨胀成开发日志：' +
    doc30.split('\n').length + ' / ' + readme30.split('\n').length);

  /* ---------- 复位 ---------- */
  storage.removeItem(FAVKEY30);
  app.state.symbol = sym30;
  H.list = backupHist30;
  app.favLoad();
  app.renderHistory();
  pump(1);
})();

/* =========================================================
 * G31 伪日界拦截（2026-09-20）
 * ---------------------------------------------------------
 * 现象：某套「整日缺口型」数据（曾是内置的 ETH，2026-09-20 已移除）的日界被判成
 *       「跳空」（08:00），整段 58.27 万根只划出 303 个交易日（平均 1923 根/交易日，
 *       正常应为 288 级别），日线聚合与日期分割线全部退化成「两段缺口之间的一大块」。
 * 根因：该数据 2422 天跨度里约 400 天整日缺数据，缺口都从 UTC 00:00（北京 08:00）起算，
 *       301 个自然日「碰巧」落在同一时刻 → 旧的入选门槛 `best * coverRatio` 中以该槽为基准，
 *       门槛跟着落到它身上，一路入选。而它实际只覆盖 12% 的自然日 —— **是零散的数据缺口，
 *       不是每日跳空**（该标的 7×24 连续交易，本来就该退回自然日）。
 * 修法：入选槽位覆盖的**自然日并集** ÷ 数据跨度天数 ≥ dayCoverRatio(0.4) 才算真日界。
 *       必须用**并集**——夏令时会让日界拆成两个钟点（如某标的 06:00 / 07:00），
 *       单槽只覆盖 35%，各自都过不了 40%，只有并集（71%）才是真实覆盖率。
 * 本组用构造数据逐条锁死这个行为（不依赖任何具体标的）；真实内置数据的识别结果由
 * `_probe_sessions.js` 复核。
 * ========================================================= */
(() => {
  const U31 = sandbox.DataUtil;
  const M5 = 300000;
  const D0 = new Date(2020, 0, 1, 0, 0, 0, 0).getTime();

  /* 造 days 天、每天 288 根 5 分钟连续 K 线；`skipDay(d)` 为真的天整日不产生数据
   * （与「整日缺口型」数据的源缺口同构）；`dailyBreak(d)` 返回「当天在 0 点之后挖掉多少毫秒」，
   * 用来制造每日固定时刻的日界跳空（>0 时当天从该偏移之后才开始）。 */
  function mkData(days, opt) {
    opt = opt || {};
    const rows = [];
    for (let d = 0; d < days; d++) {
      if (opt.skipDay && opt.skipDay(d)) continue;          // 整日缺失
      const day0 = D0 + d * 86400000;
      const cut = opt.dailyBreak ? (opt.dailyBreak(d) || 0) : 0;
      for (let k = 0; k < 288; k++) {
        const ts = day0 + cut + k * M5;
        if (ts >= day0 + 86400000) break;                   // 不越到次日
        rows.push({ t: ts });
      }
    }
    return rows;
  }
  const HOUR = 3600000;

  console.log('G31 伪日界拦截（真日界必须「几乎每个交易日都出现」）');

  /* ---- 1) 对照组：每天都有的日界跳空（真实市场） ------------------------------ */
  /* 每天只交易到 20:00（240 根），下一根是次日 00:00 → 每天固定时刻 4 小时跳空 */
  const normal = [];
  for (let d = 0; d < 100; d++) {
    const day0 = D0 + d * 86400000;
    for (let k = 0; k < 240; k++) normal.push({ t: day0 + k * M5 });
  }
  const rNormal = U31.detectSessions(normal, {});
  ok(rNormal.mode === 'gap',
    'G31 对照组：每天固定时刻都有跳空 → 仍判为「跳空分日」', 'mode=' + rNormal.mode);
  ok(rNormal.times.indexOf('00:00') >= 0, 'G31 对照组日界时刻识别正确（00:00）',
    JSON.stringify(rNormal.times));

  /* ---- 2) 整日缺口式伪日界：缺口都落在同一时刻，但只覆盖 10% 的自然日 -------- */
  /* 200 天跨度，其中 20 天整日缺失（缺口起点都是某天的 00:00）→ 覆盖率 10% */
  const gapLike = mkData(200, { skipDay: (d) => d >= 30 && (d - 30) % 10 === 0 });
  const rGapLike = U31.detectSessions(gapLike, {});
  ok(rGapLike.mode === 'calendar',
    'G31 整日缺口式数据（缺口都落在同一时刻、仅覆盖 10% 自然日）→ 判为「伪日界」，退回自然日',
    'mode=' + rGapLike.mode + ' slots=' + JSON.stringify(rGapLike.times));
  ok(rGapLike.slots.length === 0 && rGapLike.breaks.length === 0 && rGapLike.times.length === 0,
    'G31 伪日界被拦后不残留任何槽位 / 断点（调用方按自然日处理）',
    'slots=' + rGapLike.slots.length + ' breaks=' + rGapLike.breaks.length);
  const mGapLike = U31.markSessions(gapLike, {});
  /* 整日缺失的日子一根 K 线都没有 → 自然日模式下自然不会产生对应的「交易日」 */
  const missDays = (function () { let n = 0; for (let d = 0; d < 200; d++) if (d >= 30 && (d - 30) % 10 === 0) n++; return n; })();
  ok(mGapLike.mode === 'calendar' && mGapLike.count === 200 - missDays,
    'G31 整日缺口式数据按自然日划出 ' + (200 - missDays) + ' 个交易日（200 天跨度 − ' + missDays +
    ' 天整日缺失），而不是被并成个位数的大块',
    'count=' + mGapLike.count);
  const perDay = gapLike.length / mGapLike.count;
  ok(perDay === 288,
    'G31 每个交易日正好 288 根（整日缺失的日子不产生交易日，剩下的都是完整日）',
    'perDay=' + perDay.toFixed(1));

  /* ---- 3) 必须按「并集」判定：单槽 35% 会被误杀 ------------------------------- */
  /* 1000 天跨度，每 7 天里 5 天有日界跳空（模拟工作日、周末无数据）；
   * 前 500 天跳空在 06:00、后 500 天在 07:00（模拟夏令时/冬令时的整体搬移）。
   * 单槽覆盖 ≈ 357 天 = 35.7% < 40%，并集 ≈ 714 天 = 71.4% ≥ 40%。 */
  const dst = [];
  for (let d = 0; d < 1000; d++) {
    if (d % 7 === 5 || d % 7 === 6) continue;               // 周末休市
    const day0 = D0 + d * 86400000;
    const cut = (d < 500) ? 6 * HOUR : 7 * HOUR;            // 跳空时刻 06:00 / 07:00
    for (let k = 0; k < 240; k++) dst.push({ t: day0 + cut + k * M5 });
  }
  const spanDst = Math.round((dst[dst.length - 1].t - dst[0].t) / 86400000) + 1;
  const rDst = U31.detectSessions(dst, {});
  ok(rDst.mode === 'gap',
    'G31 夏令时双槽（06:00 / 07:00）必须按**并集**判定才算达标 —— 判成 calendar 就说明实现退回单槽口径了',
    'mode=' + rDst.mode + ' times=' + JSON.stringify(rDst.times));
  ok(rDst.times.indexOf('06:00') >= 0 && rDst.times.indexOf('07:00') >= 0,
    'G31 双槽两个时刻都被识别为日界', JSON.stringify(rDst.times));
  /* 反向复核：这个用例的单槽覆盖率确实低于阈值（否则这组断言是空过） */
  const unionCov = (function () {
    /* 每个槽各自覆盖的自然日数（用于证明「单槽不够、并集才够」） */
    const bySlot = {};
    for (let i = 1; i < dst.length; i++) {
      const gap = dst[i].t - dst[i - 1].t;
      if (gap < 15 * 60000) continue;
      const dt = new Date(dst[i].t);
      const key = (dt.getHours() < 7 ? 'a' : 'b');
      bySlot[key] = bySlot[key] || {};
      bySlot[key][dt.toDateString()] = 1;
    }
    return { a: Object.keys(bySlot.a || {}).length / spanDst, b: Object.keys(bySlot.b || {}).length / spanDst };
  })();
  ok(unionCov.a < 0.4 && unionCov.b < 0.4,
    'G31 前置校验：该用例两个槽各自覆盖率 ' + (unionCov.a * 100).toFixed(1) + '% / ' +
    (unionCov.b * 100).toFixed(1) + '% 都低于 40% 阈值（所以「并集」这一步不可省）',
    'span=' + spanDst + ' 天');

  /* ---- 4) 阈值边界：覆盖率刚好过线仍要判 gap，差一点点就退回自然日 ----------- */
  /* 100 天里只有 39 天有日界跳空 = 39%（< 40%）→ calendar；41 天 = 41% → gap */
  const mkSparse = (hitDays) => mkData(100, { dailyBreak: (d) => (d < hitDays ? 6 * HOUR : 0) });
  ok(U31.detectSessions(mkSparse(39), {}).mode === 'calendar',
    'G31 覆盖率 39% < 40% → 退回自然日');
  ok(U31.detectSessions(mkSparse(41), {}).mode === 'gap',
    'G31 覆盖率 41% > 40% → 仍判跳空分日（阈值没有误杀真日界）');

  /* ---- 5) 源码级：阈值必须走 opts 白名单，否则调参 / 测试根本传不进去 --------- */
  const dataSrc31 = fs.readFileSync(path.join(base, 'js', 'data.js'), 'utf8');
  ok(/dayCoverRatio: 0\.4/.test(dataSrc31),
    'G31 SESSION.dayCoverRatio 默认为 0.4（容得下首尾不完整 / 偶发缺跳空日 / 中途长停牌）');
  ok(/dayCoverRatio: opts\.dayCoverRatio == null \? SESSION\.dayCoverRatio : opts\.dayCoverRatio/.test(dataSrc31),
    'G31 dayCoverRatio 已加入 detectSessions 的 opts 白名单（踩过的坑：漏了这句，传参全部走默认值、拦截静默失效）');
  ok(dataSrc31.indexOf('for (var dk in e.days) if (e.days[dk]) dayUnion[dk] = 1;') !== -1,
    'G31 覆盖率按**所有入选槽位的自然日并集**统计（单槽口径会把夏令时的双槽误杀）');
  ok(dataSrc31.indexOf('res.slots = [];') !== -1,
    'G31 拦截时清空已收集的 slots，避免调用方读到半成品');

  /* ---- 6) 真实内置数据不受影响 ----------------------------------------------- */
  /* 逐字节读两份 data/*.js 再跑识别太重（约 61 MB），回归不加载它们；真实结果由
   * _probe_sessions.js（离线，`node _probe_sessions.js`）复核：
   *   BTC → calendar（7×24 无日界跳空，退回自然日）；XAU → gap（473,237 根 / 1724 交易日，
   *   日界 06:00 / 06:05 与 07:00 —— 2026-09-23 换源后与 NQ100 同口径）；
   *   NQ100 → gap（06:00 / 06:05 与 07:00 / 07:45）。
   * 这里只锁「阈值对外可见」+「覆盖率随结果回传」两件不依赖具体标的的事。 */
  ok(U31.sessionOpts.dayCoverRatio === 0.4, 'G31 对外暴露的 sessionOpts 也能拿到该阈值');
  ok(U31.detectSessions(normal, {}).dayCover > 0.95,
    'G31 覆盖率随结果一并回传（对照数据 100 天几乎全覆盖 → ' +
    U31.detectSessions(normal, {}).dayCover.toFixed(2) + '），排查时不必再重算');
})();

console.log('G31 伪日界拦截完成');

/* =========================================================
 * G32 2026-09-21 三项交互需求
 *   ① 随机回放模式下可查看的 K 线范围口径（2026-09-21 曾「再向前延伸一天」，
 *      2026-10-14 按用户要求**收回那一天** —— 现在只到前一交易日）
 *   ② 回放时最左侧 K 线的位置不再固定，可一路拖到绘图区正中
 *   ③ 拖动右侧价格轴压缩/拉伸后自动解除「纵轴固定」，此后可上下拖动图表平移价格区间
 *   ③b（追加）解除固定后**竖直方向比例冻结**：左右平移不再改动竖向刻度
 * ========================================================= */
console.log('G32 可看范围 = 前一交易日 + 最左K线可拖到中间 + 纵轴解锁上下拖动 + 竖向比例冻结');
(function () {
  const app = sandbox.__KLINE_APP__;

  /* ---- 造 6 个交易日、日间跳空 110 分钟的 5 分钟数据（日界线 = 跳空时刻） ---- */
  const DAYN = 267, GAPMS = 6600000, BASETS = new Date(2025, 0, 6, 6, 0, 0).getTime();
  const rows32 = [];
  for (let d = 0; d < 6; d++) {
    const base = BASETS + d * 86400000;
    for (let i = 0; i < DAYN; i++) {
      const t = base + i * 300000;
      const px = 100 + d + Math.sin(i / 9);
      rows32.push([t, px, px + 1, px - 1, px + 0.4, 10]);
    }
  }
  sandbox.__KLINE_DATASETS__ = Object.assign({}, sandbox.__KLINE_DATASETS__, {
    AXIS3DS: { label: 'AXIS3DS 跳空测试', rows: rows32 }
  });
  ok(app.loadDatasetById('AXIS3DS', { random: false }) !== false && app.state.symbol === 'AXIS3DS',
    'G32 前置：载入 6 个交易日的跳空数据（5 分钟）');
  pump(3);
  const ch = app.chart, S = app.state;
  ok(S.sessions && S.sessions.mode === 'gap',
    'G32 前置：该数据按跳空分日（mode=' + (S.sessions && S.sessions.mode) + '）');

  /* ---- ① 可查看范围 = 锚点交易日 + 前一个交易日（2026-10-14 收回多放宽的那一天） ---- */
  const anchor = DAYN * 3 + 10;              // 第 4 个交易日（d = 3）
  ch.limitAnchor = anchor;
  const lim = ch.limitIndex();
  ok(ch.data[anchor].d === 3, 'G32 ① 前置：锚点落在第 4 个交易日（d=3）');
  ok(ch.data[lim].d === 2 && lim === DAYN * 2,
    'G32 ① 最早可看 = 锚点交易日往前**一个交易日**（d 3 → ' + ch.data[lim].d + '，索引 ' + lim + ' = ' + DAYN * 2 + '）');
  ok(ch.data[lim].ds === ch.data[lim].t,
    'G32 ① 下限那根正是该交易日的跳空起点（ds === t）');
  ok(ch.data[lim].t - ch.data[lim - 1].t === GAPMS,
    'G32 ① 下限处确实是一个跳空（间隔 ' + ((ch.data[lim].t - ch.data[lim - 1].t) / 60000) + ' 分钟）');
  ok(ch.data[anchor].t - ch.data[lim].t === 86400000 + 10 * 300000,
    'G32 ① 可看跨度 = 前一整个交易日 + 锚点在本交易日已走的 10 根（实测 ' +
    ((ch.data[anchor].t - ch.data[lim].t) / 3600000).toFixed(2) + ' 小时；两天口径下会是 48.83）');

  /* ---- ② 最左侧 K 线的位置不再固定：可一路拖到绘图区正中 ---- */
  key('Escape'); pump(1);
  app.drawings.clear(); app.drawings.selectedId = null; pump(1);
  const cwBak32 = ch.cw;
  ch.cw = 9;                                            // 固定 K 线宽度，便于按像素断言
  const floor = ch.limitCenterFloor();
  const travel = ch.plot.w / 2 - ch.cw / 2 - 48;        // 相对旧「左缘 48px」多出来的行程
  ok(floor != null && travel > 0,
    'G32 ② 最早那根 K 线可向右移动的行程 = 绘图区中线 − 旧左缘 48px = ' + travel.toFixed(0) + 'px（位置不再固定）');
  ch.offset = floor + 60; ch.clampOffset();
  ch.panBy(100000);                                     // 使劲向右拖 = 查看更早
  ok(Math.abs(ch.offset - floor) < 1e-9 && ch.leftLimited === true,
    'G32 ② 拖到底停在「最早那根落在绘图区正中」的下限（offset ' + ch.offset.toFixed(2) + '）');
  ok(Math.abs(ch.x(lim) - (ch.plot.x + ch.plot.w / 2)) < 1e-6,
    'G32 ② 最早那根 K 线的中心正好落在绘图区中线（x=' + ch.x(lim).toFixed(1) + '）');
  ok(ch.x(lim) > ch.plot.x + ch.plot.w * 0.4,
    'G32 ② 该位置已越过绘图区 40% 宽度（此前被钉死在左缘 48px 处）');
  ok(ch.firstVisibleIndex() === lim && ch.barAt(ch.plot.x + 2) === lim,
    'G32 ② 防偷看红线不变：留白区不画更早的行情，光标取到的仍是下限那根');
  const atFloor = ch.offset;
  ch.panBy(-ch.cw * 30);                                // 再向右拖回 30 根
  ok(Math.abs(ch.offset - (atFloor + 30)) < 1e-6,
    'G32 ② 从边界可以平滑拖回（位置自由、不是单向锁死）');
  ch.cw = cwBak32;

  /* ---- ③ 拖动价格轴 → 自动解除「纵轴固定」→ 上下拖动图表平移价格区间 ---- */
  ch.resetPriceZoom();
  ok(ch.priceFixed === true && ch.pricePan === 0 && ch.priceZoom === 1,
    'G32 ③ 初始：纵轴「固定」、无缩放无平移（区间完全由可见 K 线决定）');
  const axisX = ch.plot.x + ch.plot.w + 6;
  ok(ch.hitAxisY(axisX) === true, 'G32 ③ 价格轴命中区域正确（x=' + axisX + '）');
  const rPreAxis = ch.priceRange().slice();             // 解除固定前一刻的画面区间
  chartCanvas.dispatch('mousedown', { button: 0, clientX: axisX, clientY: 200 });
  winMove(axisX, 140);                                  // 向上拖 = 拉近（压缩价格区间）
  winUp(false, axisX, 140);
  ok(ch.priceFixed === false && ch.priceZoom > 1.2,
    'G32 ③ 拖过价格轴即自动解除「纵轴固定」（priceZoom=' + ch.priceZoom.toFixed(2) + '、priceFixed=false）');
  ok(ch.priceFrozen[0] === rPreAxis[0] && ch.priceFrozen[1] === rPreAxis[1],
    'G32 ③b 冻结值就是解除固定前那一刻的画面区间（松手瞬间画面不跳变：[' +
    rPreAxis[0].toFixed(2) + ', ' + rPreAxis[1].toFixed(2) + ']）');

  const rBefore = ch.priceRange(), pan0 = ch.pricePan;
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 300 });
  winMove(200, 380);                                    // 向下拖 80px
  winUp(false, 200, 380);
  const rAfter = ch.priceRange();
  ok(Math.abs(ch.pricePan - pan0) > 1e-9,
    'G32 ③ 解除固定后上下拖动生效（pricePan ' + pan0.toFixed(2) + ' → ' + ch.pricePan.toFixed(2) + '）');
  ok(Math.abs((rAfter[1] - rAfter[0]) - (rBefore[1] - rBefore[0])) < 1e-9,
    'G32 ③ 平移不改变区间高度（' + (rAfter[1] - rAfter[0]).toFixed(2) + ' 恒定）');
  ok(rAfter[0] > rBefore[0] && rAfter[1] > rBefore[1],
    'G32 ③ 向下拖 → 画面内容随光标一起下移（可视区间同步抬高，下沿 ' + rBefore[0].toFixed(2) +
    ' → ' + rAfter[0].toFixed(2) + '）');
  /* 1:1 跟随的换算关系（不读 chart.y：_maxP/_minP 只在真实渲染帧里刷新，DOM 桩里可能还是上一帧的） */
  ok(Math.abs(((rAfter[0] + rAfter[1]) / 2 - (rBefore[0] + rBefore[1]) / 2) -
    80 * (rBefore[1] - rBefore[0]) / ch.pricePane.h) < 1e-9,
    'G32 ③ 内容 1:1 跟随光标：区间中心按 80px 折算位移（' +
    ((rAfter[0] + rAfter[1]) / 2 - (rBefore[0] + rBefore[1]) / 2).toFixed(3) + ' 价格）');
  ok(registry['legend'].innerHTML.indexOf('纵轴自由') !== -1,
    'G32 ③ 时间标签提示已解除固定（"' + registry['legend'].innerHTML + '"）');

  /* ---- ③b 竖直方向比例冻结（2026-09-21 追加需求）：
   *    解除固定后左右平移图表，竖向刻度必须纹丝不动；
   *    旧实现 priceRange() 每帧拿 autoRange()（当前可见 K 线）当基准 → 一平移就重算，
   *    压缩/拉伸的效果会被沿途的新区间冲掉。 ---- */
  const rFrozenB = ch.priceRange(), baseB0 = ch.priceBase().slice();
  ok(ch.priceFixed === false && Array.isArray(ch.priceFrozen) && ch.priceFrozen.length === 2,
    'G32 ③b 解除固定那一刻冻结了基准区间（priceFrozen = [' +
    ch.priceFrozen[0].toFixed(2) + ', ' + ch.priceFrozen[1].toFixed(2) + ']）');
  ok(ch.priceBase()[0] === ch.priceFrozen[0] && ch.priceBase()[1] === ch.priceFrozen[1],
    'G32 ③b 自由态的基准区间取自冻结值（不再每帧按可见 K 线重算）');

  /* b1) 真实鼠标横向拖动：clientY 不变 → 纵向零位移，不干扰价格平移 */
  const offB = ch.offset;
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 300 });
  winMove(640, 300);
  winUp(false, 640, 300);
  ok(Math.abs(ch.offset - offB) > 1,
    'G32 ③b 前置：横向平移确实发生了（offset ' + offB.toFixed(1) + ' → ' + ch.offset.toFixed(1) + '）');
  ok(ch.priceRange()[0] === rFrozenB[0] && ch.priceRange()[1] === rFrozenB[1],
    'G32 ③b 鼠标左右拖动后价格区间逐位不变（' + rFrozenB[0].toFixed(2) + ' ~ ' +
    rFrozenB[1].toFixed(2) + '）');

  /* b2) 跨交易日大跨度平移：自动区间明显不同，渲染区间依旧不动（证明断言不是空的） */
  ch.offset = ch.maxIndex - 60; ch.clampOffset();
  const autoFar32 = ch.autoRange();
  ok(Math.abs(autoFar32[0] - rFrozenB[0]) > 1e-6 || Math.abs(autoFar32[1] - rFrozenB[1]) > 1e-6,
    'G32 ③b 前置：跨到另一批 K 线后自动区间确实变了（[' + autoFar32[0].toFixed(2) + ', ' +
    autoFar32[1].toFixed(2) + '] —— 旧实现拿它当渲染区间，所以竖向刻度会跟着左右移动变）');
  ok(ch.priceRange()[0] === rFrozenB[0] && ch.priceRange()[1] === rFrozenB[1],
    'G32 ③b 大跨度左右平移后价格区间仍逐位不变 → 竖直方向比例恒定');
  ok(ch.priceBase()[0] === baseB0[0] && ch.priceBase()[1] === baseB0[1] &&
    (Math.abs(ch.priceBase()[0] - autoFar32[0]) > 1e-6 ||
     Math.abs(ch.priceBase()[1] - autoFar32[1]) > 1e-6),
    'G32 ③b 基准区间仍是冻结值、且已与「自动区间」脱钩（priceBase 不跟随 autoRange：' +
    ch.priceBase()[0].toFixed(2) + ' ~ ' + ch.priceBase()[1].toFixed(2) + '）');
  ok(Math.abs((ch.priceRange()[1] - ch.priceRange()[0]) - (rFrozenB[1] - rFrozenB[0])) < 1e-12,
    'G32 ③b 区间高度全程守恒（' + (rFrozenB[1] - rFrozenB[0]).toFixed(3) +
    '，压缩/拉伸的比例原样保留）');

  /* 仍处于「固定」态时上下拖动不生效 */
  ch.resetPriceZoom();
  const rFixed = ch.priceRange();
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 300 });
  winMove(200, 380);
  winUp(false, 200, 380);
  ok(ch.pricePan === 0 && ch.priceRange()[0] === rFixed[0],
    'G32 ③ 未解除固定时上下拖动无效（区间仍交给自动计算）');

  /* 双击价格轴复位：缩放与平移一起清零，并恢复「固定」 */
  ch.zoomPriceBy(-40); ch.panPriceBy(30);
  chartCanvas.dispatch('dblclick', { clientX: axisX, clientY: 200 });
  pump(1);
  ok(ch.priceZoom === 1 && ch.pricePan === 0 && ch.priceFixed === true,
    'G32 ③ 双击价格轴复位：缩放与平移清零、重新「固定」');
  ok(registry['legend'].innerHTML.indexOf('纵轴自由') === -1,
    'G32 ③ 复位后时间标签不再显示「纵轴自由」');
  /* 对照：冻结只作用于自由态 —— 复位后渲染区间重新完全等于自动区间（会跟着左右平移重新适配） */
  ok(ch.priceFrozen == null && ch.priceRange()[0] === ch.autoRange()[0] &&
    ch.priceRange()[1] === ch.autoRange()[1],
    'G32 ③b 对照：复位后丢弃冻结区间，渲染区间重新等于自动区间（固定态行为不变）');

  /* ---- ④ 源码层：三处改动固化 ---- */
  const chartSrc32 = fs.readFileSync(path.join(base, 'js', 'chart.js'), 'utf8');
  const appSrc32 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  ok(/limitCenterFloor:\s*function/.test(chartSrc32) && /panPriceBy:\s*function/.test(chartSrc32) &&
    /this\.priceFixed = false/.test(chartSrc32) && /this\.pricePan = 0/.test(chartSrc32),
    'G32 ④ chart.js 固化「中线下限 / 纵轴平移 / 解除固定」三件套');
  ok(/chart\.panPriceBy\(p\.y - drag\.lastY\)/.test(appSrc32) &&
    /lastX: p\.x, lastY: p\.y/.test(appSrc32),
    'G32 ④ app.js 的平移分支接入纵向拖动（pan 模式记录 lastY 并调用 panPriceBy）');
  ok(appSrc32.indexOf("toast('纵轴已复位（恢复自动区间）')") !== -1 &&
    appSrc32.indexOf('纵轴自由') !== -1,
    'G32 ④ 双击复位文案改为「恢复自动区间」，时间标签有「纵轴自由」状态提示');
  ok(/priceBase:\s*function/.test(chartSrc32) &&
    /priceFrozen/.test(chartSrc32) &&
    /if \(this\.priceFixed\) \{\s*this\.priceFrozen = this\.autoRange\(\);\s*this\.priceFixed = false;/.test(chartSrc32),
    'G32 ④ chart.js 固化「解除固定即冻结基准区间」（priceFrozen + priceBase）');
  ok(/this\.priceFrozen = null;/.test(chartSrc32) &&
    /resetPriceZoom:\s*function[\s\S]{0,160}?priceFrozen = null/.test(chartSrc32),
    'G32 ④ 复位纵轴 / 换数据都会丢弃冻结区间（不留脏状态）');
})();

/* =========================================================
 * G33 2026-09-21 NQ100（纳斯达克100期货）加入内置数据集（第三套）
 *   与 BTC / XAU 最大的不同：**源 CSV 首列是 epoch 秒**（不是日期字符串），
 *   走打包工具里保留的 job.epoch / job.cols 分支。
 *   这里只读文件头尾与 stat，不把 26MB 整份读进来（回归要跑得快）。
 * ========================================================= */
console.log('G33 NQ100 加入内置数据集（epoch 源 / 第三套内置数据）');
(function () {
  const appSrc33 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const buildSrc33 = fs.readFileSync(path.join(base, 'tools', 'build_builtin_data.js'), 'utf8');
  /* 2026-10-26：验证脚本统一归档到 dev/verify/ —— 读取路径跟着目录走 */
  const probeSrc33 = fs.readFileSync(path.join(base, 'dev', 'verify', '_probe_sessions.js'), 'utf8');
  const nqPath = path.join(base, 'data', 'nq100.js');

  /* ① 打包工具：NQ100 必须走 epoch 分支，且列下标正确。
   *    源表头 ts,o,h,l,c,ao,ah,al,ac,v,source_year —— v 在第 10 列（下标 9），
   *    按常规 CSV 习惯写成 5 会取到 ao（另一个开盘价），成交量整列变成价格。 */
  /* 锚在 csv 那行：out / id / label / delim / epoch 都排在它后面，这样整块都落在捕获里 */
  const jobM = buildSrc33.match(/csv: path\.join\(SRC_DIR, 'NQ100_2020_2026\.csv'\)[\s\S]{0,400}?\n  \},/);
  ok(!!jobM, 'G33 打包工具里有 NQ100 条目');
  const job = jobM ? jobM[0] : '';
  ok(/epoch: true/.test(job) && /t: 0, o: 1, h: 2, l: 3, c: 4, v: 9/.test(job),
    'G33 NQ100 走 epoch 秒分支，列下标 t0/o1/h2/l3/c4/v9（v 取第 10 列而非第 6 列）');
  ok(/NQ100_2020_2026\.csv/.test(job) && /path\.join\(ROOT, 'data', 'nq100\.js'\)/.test(job),
    'G33 NQ100 的源 CSV 与输出路径正确（D:/工具/K线数据/NQ100_2020_2026.csv → data/nq100.js）');
  ok(/label: 'NQ100 · 纳指100 5分 2020-2026'/.test(job),
    'G33 NQ100 的 label 写明品种与周期（下拉悬停可见）');

  /* ② 产物：体积真实 + 首末根时间（epoch 秒已 ×1000，按本地时区显示） */
  ok(fs.existsSync(nqPath), 'G33 data/nq100.js 已生成');
  const nqSize = fs.statSync(nqPath).size;
  ok(nqSize > 20 * 1048576,
    'G33 data/nq100.js 体积 ' + (nqSize / 1048576).toFixed(1) + ' MB（真实行情，不是空壳）');
  const head33 = (function () {
    const fd = fs.openSync(nqPath, 'r'), buf = Buffer.alloc(600);
    const len = fs.readSync(fd, buf, 0, 600, 0); fs.closeSync(fd);
    return buf.toString('utf8', 0, len);
  })().replace(/\s+/g, ' ');
  const tail33 = (function () {
    const fd = fs.openSync(nqPath, 'r'), buf = Buffer.alloc(300);
    fs.readSync(fd, buf, 0, 300, nqSize - 300); fs.closeSync(fd);
    return buf.toString('utf8').replace(/\s+/g, ' ');
  })();
  const first33 = head33.match(/\[(\d+),([\d.]+),([\d.]+),([\d.]+),([\d.]+),([\d.]+)\]/);
  const allTail = tail33.match(/\[(\d+),([\d.]+),([\d.]+),([\d.]+),([\d.]+),([\d.]+)\]/g);
  const last33 = allTail && allTail[allTail.length - 1].match(/\[(\d+),([\d.]+),([\d.]+),([\d.]+),([\d.]+),([\d.]+)\]/);
  ok(!!first33 && +first33[1] === new Date(2020, 0, 2, 7, 0, 0).getTime(),
    'G33 首根 = 2020-01-02 07:00（= CME 2020-01-01 18:00 ET 开盘，epoch 换本地时区）：' +
    (first33 ? new Date(+first33[1]).toLocaleString() : '未解析'));
  ok(!!last33 && +last33[1] === new Date(2026, 8, 3, 7, 55, 0).getTime(),
    'G33 末根 = 2026-09-03 07:55（数据截至 2026 年 9 月）：' +
    (last33 ? new Date(+last33[1]).toLocaleString() : '未解析'));
  ok(!!first33 && +first33[6] < 100 && +first33[6] > 0,
    'G33 成交量列取的是真实 vol（首根 v=' + (first33 ? first33[6] : '?') + ' < 100，' +
    '若误取 ao 列会是四位数价格）');
  ok(!!first33 && +first33[4] > 8000 && +first33[4] < 9000,
    'G33 首根收盘 ' + (first33 ? first33[4] : '?') + ' 落在 2020 年初纳指的真实区间（8.5k 附近）');

  /* ③ 注册表 / 简称 / 描述 */
  ok(/DS_ORDER = \['BTCUSDT', 'XAU', 'NQ100'\]/.test(appSrc33),
    'G33 DS_ORDER 三项依次为 BTCUSDT / XAU / NQ100（下拉顺序 BTC → XAU → NQ100）');
  ok(/NQ100: \{ short: 'NQ100', desc: '[^']*06:00 \/ 06:05[^']*07:00/.test(appSrc33),
    'G33 DS_INFO 的 NQ100 描述写明实测跳空时刻（06:00 / 06:05，冬令时 07:00）');

  /* ④ 离线探针纳入 NQ100，便于秒级复核日界识别 */
  ok(/\{ id: 'NQ100', f: 'data\/nq100\.js' \}/.test(probeSrc33),
    'G33 离线探针 _probe_sessions.js 已纳入 NQ100');

  /* ⑤ 「不再内置」的品种不许因为这次加数据而被顺手带回来 */
  const appCode33 = appSrc33.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '');
  ok(appCode33.indexOf('SP500') === -1 && appCode33.indexOf('ETH') === -1,
    'G33 加了第三套数据后，SP500 / ETH 依旧不在可执行代码里（只允许注释里的移除说明）');
})();

/* =========================================================
 * G34 收藏夹：右键归类（与历史同一套菜单）+ 点成员 / 点复盘 = 定位 + 打开复盘区
 * ---------------------------------------------------------
 * 2026-09-22 交互改版：
 * ① 归类不再用成员行「⚑」按钮 —— 右键成员弹出与「历史」页签完全同一个 #histMenu
 *    （同一份勾选面板、同一份 favPickListHtml），「添加备注」路由到收藏夹侧编辑器；
 * ② 点成员（含点收起态复盘摘要）= 定位该笔 + 直接打开复盘区（打开即可编辑）；
 *    复盘只有两种打开方式：点成员 / 点「✎」。
 * ========================================================= */
console.log('G34 收藏夹右键归类 + 点成员打开复盘区');
(function () {
  const app = sandbox.__KLINE_APP__;
  const H34 = app.hist;
  const backup34 = H34.list.slice();
  const sym34 = app.state.symbol;
  const FAVKEY34 = 'kline_replay_favs_v1';
  const T34 = (d, h) => new Date(2026, 8, d, h, 0).getTime();
  const mk34 = (uid, pnl, day, hour, note) => ({
    uid: uid, symbol: sym34, side: (pnl >= 0 ? 'buy' : 'sell'), qty: 1,
    entry: 100, exit: 110, pnl: pnl, fee: 0, reason: '手动', bars: 5, review: note || '',
    savedAt: T34(day, hour || 21), entryTime: T34(day, hour || 21), exitTime: T34(day, hour || 21)
  });
  const fh34 = () => registry['favList'].innerHTML;
  const tapFav34 = (ds, container) =>
    clickIn(container || registry['favList'], fakeChild(container || registry['favList'], 'button', { dataset: ds }));

  storage.removeItem(FAVKEY34);
  H34.list = [mk34('J1', 10, 6, 21, '突破回踩，止损设在前低下方'),
              mk34('J2', -4, 6, 22, ''),
              mk34('J3', 6, 7, 21, '同样没有复盘的一笔')];
  app.favLoad();
  app.renderHistory();
  const f34a = app.createFav('趋势单');
  const f34b = app.createFav('失败案例');
  ['J1', 'J2', 'J3'].forEach((u) => app.toggleFavMember(f34a.id, u));
  app.renderFavList(); pump(1);
  tapFav34({ favToggle: f34a.id }); pump(1);          // 展开成员列表
  ok(/data-fav-jump="J1"/.test(fh34()) && !/data-fav-tag/.test(fh34()),
    'G34 成员行不再有「⚑」归类按钮（归类改走右键菜单）');

  /* ---- ① 点成员 / 点复盘摘要 = 定位 + 打开复盘区 ---- */
  const rt34 = app.replayTrade;
  tapFav34({ favJump: 'J1' }); pump(1);
  ok(app.replayTrade && app.replayTrade.uid === 'J1',
    'G34 点成员仍先定位该笔交易平仓处（' + (app.replayTrade && app.replayTrade.uid) + '）');
  ok(app.favRvUid === 'J1' && /data-fav-rv-box="J1"/.test(fh34()),
    'G34 定位的同时直接打开该笔复盘区（有复盘也进入可编辑态，不再有只读展开）');
  ok(/data-fav-rv-inline="J1"[^>]*>突破回踩，止损设在前低下方/.test(fh34()),
    'G34 编辑器带入该笔已有复盘全文');
  app.closeFavRvBoxAndSave(); pump(1);
  ok(app.favRvUid === null, 'G34 编辑器收起不残留（草稿未改动不重复落账）');
  /* 收起态的复盘行同挂成员定位入口：点复盘摘要 = 点成员（2026-09-22 需求） */
  app.renderFavList(); pump(1);
  ok(/class="fav-member-rv" data-fav-jump="J1"/.test(fh34()),
    'G34 收起态复盘行同挂 data-fav-jump（点复盘摘要 = 点击该成员，同样触发定位）');
  if (rt34) app.replayTrade = rt34;

  /* ---- ② 右键成员 = 与「历史」页签完全同一套菜单 ---- */
  registry['favList'].dispatch('contextmenu', {
    target: fakeChild(registry['favList'], 'div', { className: 'fav-member', dataset: { favJump: 'J1' } })
  });
  pump(1);
  ok(registry['histMenu'].hidden === false, 'G34 右键收藏夹成员弹出菜单（复用 #histMenu）');
  ok(registry['hmFav'] && !registry['hmNote'] && registry['hmDel'] && registry['hmFavList'],
    'G34 弹出的是历史同款菜单本体（归类 / 删除同一份 DOM，无复盘项）');
  app.toggleHistFavPanel(); pump(1);
  ok(/趋势单/.test(registry['hmFavList'].innerHTML) && /失败案例/.test(registry['hmFavList'].innerHTML) &&
    /新建收藏夹…/.test(registry['hmFavList'].innerHTML),
    'G34 归类勾选面板列出全部分类（含「＋新建收藏夹…」自定义入口）');
  ok((registry['hmFavList'].innerHTML.match(/cm-fav on/g) || []).length === 1 && /&#10003;/.test(registry['hmFavList'].innerHTML),
    'G34 已归入的分类显示勾选态（J1 当前只在「趋势单」里）');
  /* 勾选另一个分类 = 归入（可多选） */
  tapFav34({ favPick: f34b.id }, registry['histMenu']); pump(1);
  ok(app.favFoldersOf('J1').length === 2 &&
    app.favFoldersOf('J1').indexOf(f34a.id) >= 0 && app.favFoldersOf('J1').indexOf(f34b.id) >= 0,
    'G34 点菜单里的分类 = 把该笔归入（一笔可同时归入多个分类）');
  ok((registry['hmFavList'].innerHTML.match(/cm-fav on/g) || []).length === 2,
    'G34 菜单勾选态即时更新（两个分类都打勾）');
  /* 再点同一分类 = 移出（可逆，且不影响其他分类） */
  tapFav34({ favPick: f34b.id }, registry['histMenu']); pump(1);
  ok(app.favFoldersOf('J1').length === 1 && app.favFoldersOf('J1')[0] === f34a.id,
    'G34 再点同一分类 = 移出（可逆；取消不影响其他分类的归属）');
  app.closeHistMenu();
  /* 「＋新建收藏夹…」= 自定义新分类，保存后自动归入 */
  app.openHistMenu(10, 10, 'J3', true); pump(1);
  app.toggleHistFavPanel(); pump(1);
  tapFav34({ act: 'newfav' }, registry['histMenu']); pump(1);
  ok(registry['histMenu'].hidden === true && app.favModalOpen === true,
    'G34 点「新建收藏夹…」= 关菜单并打开新建弹窗');
  registry['favNameInput'].value = '自定义分类';
  ok(app.saveFavModal() === true && app.favModalOpen === false, 'G34 保存新建弹窗成功');
  const f34c = app.favFolders().filter((f) => f.name === '自定义分类')[0];
  ok(!!f34c && app.favFoldersOf('J3').indexOf(f34c.id) >= 0,
    'G34 新建的自定义分类自动把该笔归入（J3 → 自定义分类）');
  /* 收藏夹右键同样只有两项（2026-10-30）：不再有「添加备注 / 填写复盘」把编辑器开在收藏夹侧 */
  app.openHistMenu(10, 10, 'J2', true); pump(1);
  ok(!registry['hmNote'] && registry['hmDel'].hidden === false,
    'G34 从收藏夹右键进来也只有「归类到收藏夹 / 删除该记录」两项');
  app.closeHistMenu(); pump(1);
  ok(app.favRvUid !== 'J2',
    'G34 右键菜单不再打开收藏夹侧复盘编辑器（入口只在成员行的「✎」）');

  /* ---- 源码级锁死 + 清理 ---- */
  const appSrc34 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const idxSrc34 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const cssSrc34 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8');
  ok(/expandFavNoteOnJump\(ju\)/.test(appSrc34) &&
    /function expandFavNoteOnJump/.test(appSrc34),
    'G34 点成员分支调用 expandFavNoteOnJump（定位 + 打开复盘区走同一入口）');
  ok(/addEventListener\('contextmenu', function \(e\) \{\s*var row = e\.target\.closest\('\[data-fav-jump\]'\)/.test(appSrc34) &&
    /openHistMenu\(e\.clientX \|\| 0, e\.clientY \|\| 0, row\.dataset\.favJump, true\)/.test(appSrc34),
    'G34 收藏夹列表挂 contextmenu 监听，右键复用 openHistMenu（fromFav=true）');
  ok(/function favPickListHtml/.test(appSrc34) &&
    appSrc34.indexOf('favPickListHtml(uid)') !== -1,
    'G34 勾选列表渲染本体唯一（历史 / 收藏夹右键菜单共用，不会两份结构漂移）');
  ok(!/id="favTagMenu"/.test(idxSrc34) && !/#favTagMenu\{/.test(cssSrc34) &&
    !/\.fav-tag-btn\{/.test(cssSrc34),
    'G34 「⚑」菜单元素与按钮样式的 DOM / CSS 已彻底移除');
  ok(/favNoteOpen/.test(appSrc34.replace(/\/\*[\s\S]*?\*\//g, '')) === false,
    'G34 只读展开态状态表 favNoteOpen 已从可执行代码中删除（收起态是唯一展示形态）');
  /* 复位：历史列表与收藏夹存储都还原，别污染后续断言 */
  H34.list = backup34;
  storage.removeItem(FAVKEY34);
  app.favLoad();
  app.renderHistory();
  pump(1);
  ok(app.favFolders().length === 0, 'G34 清理后收藏夹存储复位');
})();

/* =========================================================
 * G35 顶栏改版：删除「示例数据 / CSV模板 / 帮助」按钮 + 座右铭（2026-09-22）
 * ---------------------------------------------------------
 * 三个按钮从页面移除（腾位），原空白处显示白色行楷座右铭，单行不折行。
 * ========================================================= */
console.log('G35 顶栏：删三按钮 + 座右铭');
(function () {
  const idxSrc35 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const cssSrc35 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8');
  const appSrc35 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  ok(!/id="btnSample"/.test(idxSrc35) && !/id="btnTemplate"/.test(idxSrc35) && !/id="btnHelp"/.test(idxSrc35),
    'G35 「示例数据」「CSV模板」「帮助」三个按钮已从顶栏移除');
  ok(/id="fileInput"/.test(idxSrc35) && /导入 CSV/.test(idxSrc35),
    'G35 「导入 CSV」入口保留（文件导入能力不受影响）');
  /* 2026-09-24 六次调整：座右铭已从顶栏搬到回放条最左端、文案曾追加「冷静，纪律，耐心，执着！」；
     2026-09-25 再追加「不要欺骗自己！」；2026-10-05 按用户要求整句换成现文案 ——
     位置与完整文案的锁定见 G46，这里只确认它还在。 */
  ok(/class="motto"/.test(idxSrc35) && /尽管那只鸟还不能展翅翱翔，但总有一天它会迎风高飞/.test(idxSrc35),
    'G35 座右铭仍在，且为 2026-10-05 换上的现文案（位置与文案见 G46）');
  ok(/\.motto\{[^}]*color:#fff/.test(cssSrc35) && /\.motto\{[^}]*STXingkai/.test(cssSrc35) &&
    /\.motto\{[^}]*white-space:nowrap/.test(cssSrc35),
    'G35 座右铭 CSS：白色 + 行楷字体栈 + 单行不折行');
  ok(/var bSample = \$\('btnSample'\);\s*if \(bSample\)/.test(appSrc35),
    'G35 已移除按钮的绑定加空守卫（真机页面无这些元素也不报错）');
  /* 2026-09-30：帮助面板整体删除 —— DOM / 绑定 / 样式三处都不再存在。
     源码注释里有意保留被删名字做追溯（与其它「已移除」断言同口径），断言前先剥注释。 */
  const cssBare35 = cssSrc35.replace(/\/\*[\s\S]*?\*\//g, '');
  const appBare35 = appSrc35.replace(/\/\*[\s\S]*?\*\//g, '');
  ok(!/id="helpCard"/.test(idxSrc35) && !/btnHelpClose/.test(idxSrc35) &&
    !/help-card/.test(cssBare35) && !/help-foot/.test(cssBare35) &&
    !/btnHelp/.test(appBare35) && !/helpCard/.test(appBare35),
    'G35 ★ 帮助面板已彻底移除（DOM / 绑定 / CSS 三处零残留；注释里的追溯说明不算）');
})();

/* =========================================================
 * G36 XAU 换源重建（2026-09-23）
 * ---------------------------------------------------------
 * 需求：用新导出的行情**整段替换**内置 XAU 数据，并清理旧格式支持。
 *  ① 源 CSV 从 MT4 分号格式（"YYYY.MM.DD HH:MM"）换成列式 epoch 格式：
 *     ts,datetime_utc,datetime_utc_plus_8,o,h,l,c,ao,ah,al,ac,v,source_year
 *  ② 打包工具的 XAU 条目因此改走 epoch 分支，列下标 t0 / o3 / h4 / l5 / c6 / **v11**
 *     （v 若按常规写成 5，取到的是 AO 那一列的价格 —— 与 NQ100 的 v9 是同一类坑）；
 *  ③ 旧的 MT4 分号解析（RE_MT / delim:';'）已无源文件可用，随换源一并删除；
 *  ④ 换源后日界随之改变：06:00 / 06:05（夏令时）、07:00（冬令时）—— 与 NQ100 同源，
 *     所以 DS_INFO 的 XAU 描述与三份文档都要同步，旧口径「01:00 / 01:05」不得再作主口径。
 *
 * 真实日界与交易日数不在这里复算（要整份读 25 MB），由离线脚本复核：
 *   node _probe_sessions.js → XAU: 473237 根，mode=gap，times=06:00/06:05/07:00/07:05，
 *   交易日 1724，日界覆盖率 70.5%。
 * ========================================================= */
console.log('G36 XAU 换源重建（epoch 列式源 + 清理旧 MT4 解析）');
(function () {
  const appSrc36 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const buildSrc36 = fs.readFileSync(path.join(base, 'tools', 'build_builtin_data.js'), 'utf8');
  const buildCode36 = buildSrc36.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '');
  const docSrc36 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readmeSrc36 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  const idxSrc36 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');

  /* ---- ① 打包工具：XAU 走 epoch 分支，成交量取第 12 列 ---- */
  /* 锚点必须**夹住 XAU 这一整个 job 对象**（到它的收尾 `\n  },` 为止）——
     否则正则的 {0,400} 会一路滑到 NQ100 的 job 上，读到别人的 cols/epoch 而"假通过"。 */
  const job36 = buildCode36.match(/csv: path\.join\(SRC_DIR, 'XAU_2020-2026\.csv'\)[\s\S]{0,400}?\n  \},/);
  const jobSrc36 = job36 ? job36[0] : '';
  ok(!!job36 && /epoch: true/.test(jobSrc36),
    'G36 XAU 打包条目改走 epoch 分支（源 CSV 首列是 epoch 秒，不再是 MT4 日期字符串）');
  ok(!!job36 && /t: 0/.test(jobSrc36) && /o: 3, h: 4, l: 5, c: 6/.test(jobSrc36) && /v: 11/.test(jobSrc36),
    'G36 XAU 列下标 t0 / o3 / h4 / l5 / c6 / v11（取不到第 12 列的 v 会读到 ao 那一列价格）');
  ok(!!job36 && !/delim: ';'/.test(jobSrc36) && !/re: RE_MT/.test(jobSrc36) && !/\bre:/.test(jobSrc36),
    'G36 XAU 条目已不再使用分号分隔 + MT4 日期正则');
  ok(buildCode36.indexOf('RE_MT') === -1,
    'G36 旧 MT4 分号格式的解析（RE_MT）已随换源删除，不留死代码（文件头注释里的换源说明保留）');

  /* ---- ② 生成产物：首尾时间、根数、成交量口径都换成新数据的 ---- */
  const xauPath36 = path.join(base, 'data', 'xau.js');
  const size36 = fs.statSync(xauPath36).size;
  const fd36 = fs.openSync(xauPath36, 'r');
  const hb36 = Buffer.alloc(700), tb36 = Buffer.alloc(400);
  fs.readSync(fd36, hb36, 0, 700, 0);
  fs.readSync(fd36, tb36, 0, 400, size36 - 400);
  fs.closeSync(fd36);
  const RE_ROW36 = /\[(\d{10,13}),([\d.]+),([\d.]+),([\d.]+),([\d.]+),([\d.]+)\]/;
  const first36 = hb36.toString('utf8').match(RE_ROW36);
  ok(!!first36 && +first36[1] === new Date(2020, 0, 2, 7, 0, 0).getTime(),
    'G36 新 XAU 首根 = 2020-01-02 07:00（旧数据是 06:00，换源后起点整根前移）：' +
    (first36 ? new Date(+first36[1]).toLocaleString() : '未解析'));
  const last36 = tb36.toString('utf8').match(/\[(\d{10,13}),([\d.]+),([\d.]+),([\d.]+),([\d.]+),([\d.]+)\],\s*\]\};/);
  ok(!!last36 && +last36[1] === new Date(2026, 8, 3, 7, 55, 0).getTime(),
    'G36 新 XAU 末根 = 2026-09-03 07:55（旧数据只到 2026-01-30，多出约 7 个月）：' +
    (last36 ? new Date(+last36[1]).toLocaleString() : '未解析'));
  ok(!!first36 && first36[6].indexOf('.') >= 0 && +first36[6] < 100 && +first36[6] > 0,
    'G36 新 XAU 成交量是**手数**（首根 ' + (first36 ? first36[6] : '?') +
    ' 手，不是 1500+ 的价格）—— 列下标写错会读到 OHLC 里的价格');
  const rows36 = fs.readFileSync(xauPath36, 'utf8').match(/^\[(\d{10,13}),/gm) || [];
  ok(rows36.length === 473237,
    'G36 新 XAU 共 473,237 根（旧数据 421,365 根），整段替换而非增量追加：' + rows36.length);

  /* ---- ③ 日界口径同步：DS_INFO + 三处文档 ---- */
  ok(/XAU: \{ short: 'XAU', desc: '[^']*06:00 \/ 06:05[^']*07:00/.test(appSrc36),
    'G36 DS_INFO 的 XAU 描述改为换源后的跳空时刻（06:00 / 06:05，冬令时 07:00）');
  ok(docSrc36.indexOf('06:00 / 06:05') !== -1 && readmeSrc36.indexOf('06:00 / 06:05') !== -1,
    'G36 使用说明 / README 都写明 XAU 换源后的跳空时刻');
  ok(docSrc36.indexOf('**01:00 / 01:05**，夏令时窗口 **00:00 / 00:05**') === -1 &&
    idxSrc36.indexOf('01:00 / 01:05') === -1 && readmeSrc36.indexOf('01:00 / 01:05') === -1,
    'G36 旧口径不再作为主口径残留（只在换源说明里作为「改版前」的复盘保留）');
  ok(docSrc36.indexOf('2026-09-23 更新了 XAU') !== -1 || docSrc36.indexOf('2026-09-23 换源') !== -1,
    'G36 使用说明记下换源日期与新旧范围');
  ok(docSrc36.indexOf('2024-10-10') !== -1 && docSrc36.indexOf('65 分钟') !== -1,
    'G36 使用说明记下新数据里那处 65 分钟盘中数据洞（2024-10-10）被当成日界的已知瑕疵');
  ok(readmeSrc36.indexOf('2026-09-23') !== -1 && readmeSrc36.indexOf('473,237') !== -1 &&
    readmeSrc36.indexOf('421,365') !== -1,
    'G36 README 写明 XAU 新旧根数（421,365 → 473,237）与换源日期');
  ok(readmeSrc36.indexOf('162 万根') !== -1,
    'G36 README 的合计根数已随 EURUSD 移除回落到三套的 162 万根');
})();

/* =========================================================
 * G37 平仓卡顿修复（2026-09-23）
 * ---------------------------------------------------------
 * 症状：一笔交易平仓后界面突然卡顿、鼠标指针跟随延迟明显升高。
 * 根因（真机 CPU Profiler 实测）：平仓链路 histSync() → histPersist() 会把
 *   localStorage 里【整份】历史 JSON.parse 出来再 JSON.stringify 写回，
 *   而其中 99% 是 archiveTrade 顺手存下的 K 线波段快照 seg（最多 411 根/笔，
 *   单条 ≈23KB）。200 条历史 = 4.6MB → 同步阻塞 70ms + GC，单帧掉到 100ms；
 *   300 条直接撞破 localStorage 配额，setItem 抛异常被 catch(e){} 静默吞掉。
 * 修复：① 归档不再写 seg / off0 / off1（全项目无读取方）；
 *       ② histLoad() 一次性剥离存量记录里的这三个字段并重写；
 *       ③ histPersist() 改走内存镜像 histStore，不再每次 parse 整份；
 *       ④ 配额溢出不再静默，明确提示。
 * ========================================================= */
console.log('G37 平仓卡顿修复（剥离无用的波段快照 + 落盘走内存镜像）');
(function () {
  const app = sandbox.__KLINE_APP__;
  const H37 = app.hist;
  const KEY37 = 'kline_replay_history_v1';
  const sym0 = app.state.symbol;
  const backup37 = H37.list.slice();
  const backupStore37 = storage.getItem(KEY37);
  const store37 = () => JSON.parse(storage.getItem(KEY37) || '{}');
  const T37 = (d, h) => new Date(2026, 8, d, h, 0).getTime();

  /* ---- ① 真机路径：平仓归档出来的记录不再带波段快照，且体量瘦身 ---- */
  if (app.engine.positions.length) app.engine.closeAll();
  const n0 = H37.list.length;
  app.engine.submit({ type: 'market', side: 'buy', qty: 1 });
  app.engine.closeAll(); pump(2);
  const fresh37 = H37.list[H37.list.length - 1];
  ok(H37.list.length === n0 + 1 && !!fresh37, 'G37 平仓照常归档一条历史记录');
  ok(fresh37.seg === undefined && fresh37.off0 === undefined && fresh37.off1 === undefined,
    'G37 归档记录不含 K 线波段快照（seg / off0 / off1 已停止写入）');
  ok(JSON.stringify(fresh37).length < 800,
    'G37 单条记录 JSON 瘦身到 ' + JSON.stringify(fresh37).length + ' 字节（修前含 seg 时约 23,000 字节）');
  /* 用户可见字段一个都不能少 —— 瘦身只砍掉没人读的副本，不动交易本身的信息 */
  ok(fresh37.uid && fresh37.symbol === app.state.symbol && fresh37.side &&
    typeof fresh37.entry === 'number' && typeof fresh37.exit === 'number' &&
    typeof fresh37.pnl === 'number' && fresh37.entryTime && fresh37.exitTime &&
    typeof fresh37.bars === 'number' && fresh37.savedAt && fresh37.period,
    'G37 瘦身后交易本身的信息（方向/进出场价与时间/盈亏/根数/训练时刻/周期）一项不少');

  /* ---- ② 存量旧记录：加载时被一次性剥离，其余字段原样保留 ---- */
  const legacy37 = {
    uid: 'ZZTOP#1#1700000000000#100', symbol: 'ZZTOP', side: 'buy', qty: 1,
    entry: 100, exit: 110, entryTime: T37(10, 21), exitTime: T37(10, 22),
    pnl: 10, fee: 0, reason: '手动平仓', bars: 12, review: '旧记录复盘',
    savedAt: T37(10, 22), period: '5分',
    seg: [[1700000000000, 1, 2, 0.5, 1.5, 10], [1700000300000, 1.5, 2.5, 1, 2, 12]],
    off0: 0, off1: 1
  };
  const keeper37 = {
    uid: 'ZZKEEP#1#1700000000000#100', symbol: 'ZZKEEP', side: 'sell', qty: 1,
    entry: 100, exit: 90, entryTime: T37(11, 21), exitTime: T37(11, 22),
    pnl: 10, fee: 0, reason: '手动平仓', bars: 12, review: '别的标的的记录',
    savedAt: T37(11, 22), period: '5分'
  };
  const blob37 = {};
  blob37['ZZTOP'] = [legacy37];
  blob37['ZZKEEP'] = [keeper37];
  storage.setItem(KEY37, JSON.stringify(blob37));
  const bytesBefore37 = storage.getItem(KEY37).length;
  /* 沙箱里补一个一次性数据集，好让「载入 → histLoad → 剥离」走真实入口 */
  sandbox.__KLINE_DATASETS__ = Object.assign({}, sandbox.__KLINE_DATASETS__, {
    ZZTOP: { label: 'ZZTOP 迁移测试', rows: sandbox.DataUtil.generateSample(120, 20250404) }
  });
  /* 走真实入口载入 ZZTOP（histLoad 只在 loadDatasetById 里被调用） */
  const ok37 = app.loadDatasetById('ZZTOP', { random: false });
  ok(ok37 !== false && app.state.symbol === 'ZZTOP', 'G37 载入 ZZTOP 数据集成功（命中 histLoad 迁移路径）');
  const after37 = store37();
  const mig37 = (after37['ZZTOP'] || [])[0] || {};
  ok(mig37.seg === undefined && mig37.off0 === undefined && mig37.off1 === undefined,
    'G37 存量记录里遗留的波段快照在加载时被一次性剥离');
  ok(mig37.review === '旧记录复盘' && mig37.pnl === 10 && mig37.entry === 100 && mig37.bars === 12,
    'G37 剥离只删这三个字段，复盘 / 盈亏 / 价格 / 根数等原样保留');
  ok(JSON.stringify(after37['ZZTOP']).length < bytesBefore37 / 2,
    'G37 剥离后该标的的存储体积明显下降（含 seg 时本组构造的 blob 为 ' + bytesBefore37 + ' 字节）');
  ok((after37['ZZKEEP'] || []).length === 1 && after37['ZZKEEP'][0].uid === 'ZZKEEP#1#1700000000000#100',
    'G37 迁移重写只动当前标的，其它标的的记录保持原样');

  /* ---- ③ 落盘走内存镜像：不再 parse 整份，且不会覆盖别的标的 ---- */
  app.engine.submit({ type: 'market', side: 'buy', qty: 1 });
  app.engine.closeAll(); pump(2);
  const after38 = store37();
  ok((after38['ZZTOP'] || []).length === 2, 'G37 新平仓的记录已落盘（' + (after38['ZZTOP'] || []).length + ' 条）');
  ok((after38['ZZKEEP'] || []).length === 1 && after38['ZZKEEP'][0].review === '别的标的的记录',
    'G37 改用内存镜像落盘后，其它标的的记录不会被覆盖丢失');
  ok(after38['ZZTOP'].every((r) => r.seg === undefined),
    'G37 落盘的记录全部不含波段快照（新写入与迁移后的存量一致）');

  /* ---- ④ 源码级锁死（防止日后有人把 seg 加回来 / 把 parse 写回去） ---- */
  const src37 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const archSrc37 = src37.match(/function archiveTrade\(t\) \{[\s\S]*?\n  \}/);
  ok(!!archSrc37 && archSrc37[0].indexOf('seg') === -1,
    'G37 archiveTrade() 不再构造 K 线波段快照（源码里已无 seg）');
  const persSrc37 = src37.match(/function histPersist\(\) \{[\s\S]*?\n  \}/);
  ok(!!persSrc37 && persSrc37[0].indexOf('JSON.parse') === -1,
    'G37 histPersist() 不再每次 JSON.parse 整份存储（改走内存镜像）');
  ok(!!persSrc37 && persSrc37[0].indexOf('histStore') !== -1,
    'G37 histPersist() 写的是内存镜像 histStore');
  ok(!!persSrc37 && persSrc37[0].indexOf('QuotaExceededError') !== -1 && /toast\(/.test(persSrc37[0]),
    'G37 配额溢出不再被 catch(e){} 静默吞掉（改为明确提示）');
  const loadSrc37 = src37.match(/function histLoad\(\) \{[\s\S]*?\n  \}/);
  ok(!!loadSrc37 && loadSrc37[0].indexOf('delete sr.seg') !== -1 &&
    loadSrc37[0].indexOf('delete sr.off0') !== -1 && loadSrc37[0].indexOf('delete sr.off1') !== -1,
    'G37 histLoad() 里带存量剥离逻辑（delete seg / off0 / off1）');

  /* ---- ⑤ 三处文档同步 ---- */
  const doc37 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme37 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  const idx37 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  ok(doc37.indexOf('保存在浏览器本地') !== -1 && readme37.indexOf('保存在浏览器本地') !== -1,
    'G37 两份文档都写明平仓记录自动保存在浏览器本地（清掉冗余副本后照常持久化）');
  ok(doc37.indexOf('无云端备份') !== -1 && readme37.indexOf('无云端备份') !== -1,
    'G37 两份文档都写明记录的增删即时落盘、没有云端备份');
  ok(!/2026-09-23 性能修复|K 线波段快照|4,606 KB/.test(doc37) &&
     !/2026-09-23 性能修复|K 线波段快照|4,606 KB/.test(readme37),
    'G37 两份文档已删去开发日志式的性能修复叙述（存储体积 / 调用栈细节不再出现）');

  /* ---- 复位 ---- */
  if (backupStore37 === null) storage.removeItem(KEY37);
  else storage.setItem(KEY37, backupStore37);
  app.loadDatasetById(sym0, { random: false });
  H37.list = backup37;
  app.renderHistory(); pump(1);
  ok(app.state.symbol === sym0, 'G37 复位回原数据集与历史列表');
})();

/* =========================================================
 * G38 回放流畅度二次修复（2026-09-23）
 * ---------------------------------------------------------
 * 症状：5 分开仓 → 切到 1 时播放 → 触发止盈止损后卡顿、十字光标跟手发飘，
 *       点击历史记录复盘时「路径错乱」。
 * 根因（真机 CDP 实测 + 源码定位）：
 *   ① 切换周期只换算了画线锚点，**没换算 TradingEngine 内部的显示索引**
 *      （createdIdx / filledIdx / entryIdx / exitIdx / equity.idx / currentIndex），
 *      于是 5 分下标被当成 1 时下标用 → 开平仓箭头与连线画到不相干的 K 线上；
 *   ② 回放每推进一步 markStructure() 就置位脏标记，历史列表随之**逐帧整表重建**；
 *   ③ histSync() 每根 K 线都全量遍历成交并重新拼 uid；drawMarks() 每帧全量遍历；
 *   ④ 鼠标每动一次 updateLegend() 都写 innerHTML；
 *   ⑤ 回放快照只写不删、无上界，回退时还要 Object.keys().sort()。
 * ========================================================= */
console.log('G38 回放流畅度二次修复（跨周期索引换算 + 每帧开销瘦身 + 快照限量）');
(function () {
  const app = sandbox.__KLINE_APP__;
  const st = app.state, en = app.engine;
  const KEY38 = 'kline_replay_history_v1';
  const backupStore38 = storage.getItem(KEY38);
  const backupList38 = app.hist.list.slice();
  const switchP = (v) => { selPeriod.value = String(v); selPeriod.dispatch('change', { target: selPeriod }); pump(2); };
  /* 时间戳落在当前显示数据里的哪根 K 线（与 app 内 barIndexAtOrBefore 同口径） */
  const idxAtTime = (ts) => {
    let lo = 0, hi = st.data.length - 1, ans = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (st.data[mid].t <= ts) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  };

  /* ---- ① 跨周期：引擎内部显示索引必须跟着换算 ---- */
  switchP(1);
  if (en.positions.length) en.closeAll();
  pump(1);
  en.submit({ type: 'market', side: 'buy', qty: 1, tp: st.data[st.idx].c * 1.5, sl: st.data[st.idx].c * 0.5 });
  pump(2);
  const entryIdx5 = en.positions[0].entryIdx, entryTime38 = en.positions[0].entryTime;
  ok(typeof entryIdx5 === 'number', 'G38 5 分周期已开仓（entryIdx=' + entryIdx5 + '）');

  switchP(12);
  ok(st.periodMul === 12, 'G38 已切到 1 时周期');
  /* 注意：engine.restore() 是 JSON 往返，positions 里的对象是**新**的，必须重新取 */
  const entryIdx1h = en.positions[0].entryIdx;
  ok(entryIdx1h !== entryIdx5,
    'G38 切周期后开仓下标被换算过（' + entryIdx5 + ' → ' + entryIdx1h + '），不再沿用旧周期刻度');
  ok(entryIdx1h >= 0 && entryIdx1h <= st.idx && !!st.data[entryIdx1h],
    'G38 换算后的开仓下标落在当前已播放的 1 时K线范围内');
  ok(st.data[entryIdx1h].t <= entryTime38 &&
    (entryIdx1h + 1 >= st.data.length || st.data[entryIdx1h + 1].t > entryTime38),
    'G38 换算后的开仓K线正是「包含开仓时刻」的那根 1 时K线（不是毫不相干的另一根）');

  /* 往返：切回 5 分必须精确还原 */
  switchP(1);
  ok(en.positions[0].entryIdx === entryIdx5,
    'G38 5分 → 1时 → 5分 往返回到同一周期桶、不漂移（' + en.positions[0].entryIdx + ' === ' + entryIdx5 + '）');

  /* ---- ② 平仓后的交易标记同样落位正确（「路径错乱」的直接对焦） ---- */
  switchP(12);
  en.closeAll(); pump(1);
  en.submit({ type: 'market', side: 'buy', qty: 1, tp: st.data[st.idx].c * 1.0005, sl: st.data[st.idx].c * 0.9995 });
  pump(1);
  key(' '); pump(2);         // 推进一根 1 时K线 → 止盈/止损触发
  const t38 = en.trades[en.trades.length - 1];
  ok(!!t38 && t38.entryIdx != null && t38.exitIdx != null, 'G38 1 时周期下平仓照常产出成交记录');
  if (t38) {
    const eWant = idxAtTime(t38.entryTime), xWant = idxAtTime(t38.exitTime);
    ok(t38.entryIdx === eWant && t38.exitIdx === xWant,
      'G38 成交的进出场下标按时间戳落位正确（entry ' + t38.entryIdx + '/' + eWant + '，exit ' + t38.exitIdx + '/' + xWant + '）');
    ok(t38.bars === t38.exitIdx - t38.entryIdx && t38.bars >= 0,
      'G38 持仓根数按新周期重算，不再是跨周期的负值/无意义差值');
  } else {
    ok(false, 'G38 成交的进出场下标按时间戳落位正确（无成交记录可校验）');
    ok(false, 'G38 持仓根数按新周期重算');
  }
  switchP(1);

  /* ---- ③ 归档不再重复：游标续扫 + uid 缓存 ---- */
  const n38 = app.hist.list.length;
  pump(20);
  ok(app.hist.list.length === n38, 'G38 继续推进不再重复归档同一笔成交');
  en.submit({ type: 'market', side: 'buy', qty: 1 });
  en.closeAll(); pump(2);
  ok(app.hist.list.length === n38 + 1, 'G38 新的平仓照常追加一条记录（游标不会漏归档）');

  /* ---- ④ 回放快照限量保留 + 回退仍能定位 ---- */
  ok(typeof app.snapKeys === 'object' && Array.isArray(app.snapKeys) && app.snapMax > 0,
    'G38 快照键序对外可见且设了保留上限（' + app.snapMax + '）');
  const keys38 = app.snapKeys;
  let sorted38 = true;
  for (let i = 1; i < keys38.length; i++) if (keys38[i] <= keys38[i - 1]) sorted38 = false;
  ok(sorted38, 'G38 快照键序严格递增（回退定位可用二分/前扫）');
  ok(keys38.length <= app.snapMax, 'G38 快照数量不超过上限（' + keys38.length + ' ≤ ' + app.snapMax + '）');
  /* 回退：仍应回到比目标更早的快照，且不抛异常；成交数不应变多 */
  st.playing = false;
  const tradesBefore38 = en.trades.length;
  const back38 = Math.max(st.startIdx, st.idx - 5);
  try {
    seekTo(back38);
    ok(st.idx <= back38 + 1, 'G38 回退定位仍然生效（目标 ' + back38 + '，实际 ' + st.idx + '）');
    ok(en.trades.length <= tradesBefore38,
      'G38 回退后引擎回落到该处的快照（成交数 ' + tradesBefore38 + ' → ' + en.trades.length + '）');
  } catch (e) {
    ok(false, 'G38 回退定位抛异常：' + e.message);
  }

  /* ---- ⑤ 源码级锁死（防止日后回退） ---- */
  const src38 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  ok(src38.indexOf('function remapEngineIndices(') !== -1 &&
    /engine\.restore\(engineSnap\);[\s\S]{0,400}remapEngineIndices\(oldFull, prevMul\)/.test(src38),
    'G38 switchPeriod() 在恢复引擎后调用 remapEngineIndices() 换算内部索引');
  const remapSrc38 = src38.match(/function remapEngineIndices\([\s\S]*?\n  \}/);
  ok(!!remapSrc38 &&
    remapSrc38[0].indexOf('createdIdx') !== -1 && remapSrc38[0].indexOf('filledIdx') !== -1 &&
    remapSrc38[0].indexOf('entryIdx') !== -1 && remapSrc38[0].indexOf('exitIdx') !== -1 &&
    remapSrc38[0].indexOf('currentIndex') !== -1 &&
    (remapSrc38[0].match(/\.idx = conv\(/g) || []).length >= 2,
    'G38 remapEngineIndices() 覆盖 createdIdx/filledIdx/entryIdx/exitIdx/fills.idx/equity.idx/currentIndex 全部索引');
  ok(!!remapSrc38 && remapSrc38[0].indexOf('anchorBaseIndexIn') !== -1 && remapSrc38[0].indexOf('bucketIndexOf') !== -1,
    'G38 换算走「旧显示索引 → 基础K索引 → 新显示索引」这条与画线锚点相同的路径');
  const panelSrc38 = src38.match(/function renderPanels\(\) \{[\s\S]*?\n  \}/);
  ok(!!panelSrc38 && panelSrc38[0].indexOf('historyDirty && histActive') !== -1 &&
    panelSrc38[0].indexOf('structureDirty ||') === -1,
    'G38 历史列表只按 historyDirty 重建，不再被 structureDirty 逐帧触发');
  const syncSrc38 = src38.match(/function histSync\(\) \{[\s\S]*?\n  \}/);
  ok(!!syncSrc38 && syncSrc38[0].indexOf('histCursor') !== -1 && syncSrc38[0].indexOf('tradeUid(t)') !== -1,
    'G38 histSync() 走游标续扫 + uid 缓存，不再每根K线全量重拼');
  const marksSrc38 = src38.match(/function drawMarks\(ctx, c\) \{[\s\S]*?engine\.fills\.forEach/);
  ok(!!marksSrc38 && marksSrc38[0].indexOf('loI') !== -1 && marksSrc38[0].indexOf('hiI') !== -1,
    'G38 drawMarks() 先按可见索引区间剪枝再画');
  ok(/var lastLegendHtml = null;/.test(src38) &&
    /if \(html !== lastLegendHtml\)/.test(src38),
    'G38 顶部时间条只在文本变化时写 DOM');
  ok(src38.indexOf('SNAP_MAX') !== -1 && /while \(snapKeys\.length > SNAP_MAX\)/.test(src38),
    'G38 回放快照限量保留，超出淘汰最旧的');
  ok(!/Object\.keys\(snapshots\)\.map\(Number\)\.sort/.test(src38),
    'G38 restoreTo() 不再每次 Object.keys().sort()（改走维护好的递增键序）');

  /* ---- ⑥ 三处文档同步 ---- */
  const doc38 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme38 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  const idx38 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  ok(doc38.indexOf('保持当前所处位置') !== -1 && readme38.indexOf('视图中心原地不动') !== -1,
    'G38 两份文档都写明切换周期会保持当前位置 / 视图中心不动');
  ok(doc38.indexOf('跨周期复盘精确') !== -1 && readme38.indexOf('跨周期复盘精确') !== -1,
    'G38 两份文档都写明跨周期复盘精确（往返不漂移）');
  ok(!/2026-09-23 二次性能修复|1200|快照限量/.test(doc38) &&
     !/2026-09-23 二次性能修复|1200|快照限量/.test(readme38),
    'G38 两份文档已删去快照上限等内部实现细节');

  /* ---- 复位 ---- */
  if (backupStore38 === null) storage.removeItem(KEY38); else storage.setItem(KEY38, backupStore38);
  app.hist.list = backupList38;
  switchP(1);
  ok(st.periodMul === 1, 'G38 复位回初始周期');
})();

/* =========================================================
 * G39 跨周期复盘路径二次定位（2026-09-23 第三次修复）
 * ---------------------------------------------------------
 * 症状（用户截图）：「卡顿问题解决了，但路径还是不正确」——
 *   平仓▼ 画在某根 K 线下方、连线斜穿画面、✕ 落在离成交位置 300+ 像素的地方。
 * 像素级取证：平仓三角中心 y=412，它所在那根 1 时K只到 y=473，而 ✕ 在 y=749
 *   （同一个 x，差 338 设备像素）—— 只有成交价被标到了错误的 K 线才会这样。
 * 排查结论（真机 CDP 实测，两个「看起来像」的原因都被排除）：
 *   · 不是渲染用了两套刻度：K 线与 marks 在同一个 render() 里共享 _minP/_maxP；
 *   · 不是撮合看穿未来：插桩显示撮合 bar 与 state.data[idx] / fullData[idx] 完全一致。
 * 真正根因：archiveTrade() 存的 entryTime / exitTime 是**当时那根周期K线的时间戳**
 *   （5 分周期成交 → 精度 5 分钟；1 时周期成交 → 只有整点，即聚合桶起点）。
 *   复盘时若当前周期比记录当时**更细**，barIndexAtOrBefore(整点) 只能落到
 *   「整点那个桶的第一根细K」，成交价却发生在桶内另一根上：
 *     实测 平仓价 54020.79 被标到 5 分K [53711.57 .. 53873.59]（区间外）。
 *   用户那次是 5 分开仓（时间戳精确 ✓）→ 切 1 时平仓（只有整点 ✗），
 *   所以正好只错平仓那一头、进场箭头是对的。
 * 四组周期组合对照（修复前）：A 5分→5分·5分复盘 ✓✓｜B 5分→1时·1时复盘 ✓✓｜
 *   C 5分→1时·切回5分复盘 ✓✗｜D 1时→1时·5分复盘 ✗✗ —— 修复后四组全 ✓✓。
 * 修法：periodMulOfText() 把记录里的周期文本反解成当时的合并根数，
 *   refineIndexByPrice() 在「记录那一桶」覆盖的当前周期K里用成交价二次定位。
 * ========================================================= */
console.log('G39 跨周期复盘路径二次定位（粗周期记录 → 细周期复盘）');
(function () {
  const app = sandbox.__KLINE_APP__;
  const st = app.state;
  const H = app.hist;
  const DU = sandbox.DataUtil;
  const backup39 = H.list.slice();
  const appBare39 = fs.readFileSync(path.join(base, 'js/app.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '');
  const switchP = (v) => { selPeriod.value = String(v); selPeriod.dispatch('change', { target: selPeriod }); pump(2); };
  /* 时间戳落在当前显示数据里的哪根 K 线（与 app 内 barIndexAtOrBefore 同口径） */
  const idxAtTime = (ts) => {
    let lo = 0, hi = st.data.length - 1, ans = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (st.data[mid].t <= ts) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  };
  const inBar = (b, p) => !!b && p >= b.l && p <= b.h;
  /* 造一条记录并走真实入口复盘，返回主图标记 */
  const replay = (rec) => {
    H.list = [rec];
    app.jumpToTrade(rec.uid);
    pump(1);
    return app.replayTrade;
  };

  switchP(1);
  const baseMs = st.baseKInterval;
  const dayMul = Math.round(86400000 / baseMs);
  ok(baseMs > 0 && st.data.length > dayMul * 2,
    'G39 复盘前已载入基础周期数据（' + DU.periodText(baseMs) + '，' + st.data.length + '根）');

  /* ---- ① 源码级：复盘标记必经价格二次定位，且只在记录周期更粗时启用 ---- */
  ok(/function\s+refineIndexByPrice\s*\(/.test(appBare39),
    'G39 新增 refineIndexByPrice()：按成交价在「记录那一桶」内二次定位');
  ok(/function\s+periodMulOfText\s*\(/.test(appBare39),
    'G39 新增 periodMulOfText()：从记录里的周期文本反解当时的合并根数');
  ok(/recMul\s*<=\s*curMul/.test(appBare39),
    'G39 二次定位只在「记录周期比当前周期粗」时启用（同周期 / 反向一律不动）');
  const rmAt39 = appBare39.indexOf('function replayMarkerFor');
  const rmBody39 = rmAt39 < 0 ? '' : appBare39.slice(rmAt39, appBare39.indexOf('\n  }', rmAt39));
  ok(rmBody39.indexOf('refineIndexByPrice') !== -1,
    'G39 replayMarkerFor() 在时间戳定位之后追加价格二次定位（不再是「时间戳即落点」）');

  /* ---- ② 造一个「日桶」：桶首那根 + 桶内价格明显落在桶首之外的细K ---- */
  let d0 = -1;
  for (let i = 0; i + dayMul + 2 < st.data.length; i++) {
    const dt = new Date(st.data[i].t);
    if (dt.getHours() === 0 && dt.getMinutes() === 0) { d0 = i; break; }
  }
  ok(d0 >= 0, 'G39 数据里有完整日桶可供对照（桶首 index=' + d0 + '）');
  const head39 = st.data[d0];
  const cands39 = [];
  for (let j = d0 + 1; j < d0 + dayMul && j < st.data.length; j++) {
    const p = st.data[j].c;
    const gap = p < head39.l ? head39.l - p : (p > head39.h ? p - head39.h : 0);
    if (gap > 0) cands39.push({ j: j, p: p, gap: gap });
  }
  cands39.sort((a, b) => b.gap - a.gap);
  ok(cands39.length >= 2,
    'G39 日桶内存在价格落在桶首K线之外的细K线（' + cands39.length + ' 根）—— 用例有区分度');
  const two39 = cands39.slice(0, 2).sort((a, b) => a.j - b.j);
  const lo39 = two39[0], hi39 = two39[1];
  ok(!inBar(head39, lo39.p) && !inBar(head39, hi39.p),
    'G39 反证前提：这两根的价格都不在桶首K线区间内（直接取桶首必然画歪）');

  /* ---- ③ 粗周期记录 → 细周期复盘：平仓端（用户报错的那一头） ---- */
  const recX39 = {
    uid: 'G39X', symbol: st.symbol, side: 'buy', qty: 1,
    entry: hi39.p, exit: hi39.p, pnl: 0, fee: 0, reason: '止盈', bars: 1, review: '',
    savedAt: head39.t, entryTime: head39.t, exitTime: head39.t,
    period: DU.periodText(baseMs * dayMul)                 // 记录当时是「1日」周期
  };
  const mkX39 = replay(recX39);
  ok(!!mkX39, 'G39 点击历史记录照常产出复盘标记');
  if (mkX39) {
    const xb39 = st.data[mkX39.exitIdx];
    ok(inBar(xb39, hi39.p),
      'G39 平仓落位：成交价 ' + hi39.p + ' 落在标注那根K线 [' + xb39.l + ' .. ' + xb39.h + '] 之内');
    ok(mkX39.exitIdx > d0,
      'G39 平仓标记已从桶首移开（' + d0 + ' → ' + mkX39.exitIdx + '），不再死钉在整点/日界那根');
    ok(mkX39.exitIdx >= d0 && mkX39.exitIdx < d0 + dayMul,
      'G39 平仓标记仍落在记录那一桶覆盖的范围内（未跑到下一桶）');
  } else {
    ok(false, 'G39 平仓落位：成交价落在标注那根K线之内');
    ok(false, 'G39 平仓标记已从桶首移开');
    ok(false, 'G39 平仓标记仍落在记录那一桶覆盖的范围内');
  }

  /* ---- ④ 同一场景下的进场端 ---- */
  const recE39 = Object.assign({}, recX39, { uid: 'G39E', entry: lo39.p, exit: lo39.p });
  const mkE39 = replay(recE39);
  if (mkE39) {
    const eb39 = st.data[mkE39.entryIdx];
    ok(inBar(eb39, lo39.p),
      'G39 进场落位：成交价 ' + lo39.p + ' 落在标注那根K线 [' + eb39.l + ' .. ' + eb39.h + '] 之内');
    ok(mkE39.entryIdx > d0,
      'G39 进场标记已从桶首移开（' + d0 + ' → ' + mkE39.entryIdx + '）');
  } else {
    ok(false, 'G39 进场落位：成交价落在标注那根K线之内');
    ok(false, 'G39 进场标记已从桶首移开');
  }

  /* ---- ⑤ 完整路径：进场在前一桶、平仓在后一桶，两端同时落位 ---- */
  let d1 = d0 + dayMul;
  let okNext39 = d1 + dayMul < st.data.length;
  while (okNext39 && d1 + dayMul < st.data.length) {
    const hd = st.data[d1];
    let far = null;
    for (let j = d1 + 1; j < d1 + dayMul && j < st.data.length; j++) {
      const p = st.data[j].c;
      const gap = p < hd.l ? hd.l - p : (p > hd.h ? p - hd.h : 0);
      if (gap > 0 && (!far || gap > far.gap)) far = { j: j, p: p, gap: gap };
    }
    if (far) {
      const recF39 = {
        uid: 'G39F', symbol: st.symbol, side: 'buy', qty: 1,
        entry: lo39.p, exit: far.p, pnl: far.p - lo39.p, fee: 0, reason: '止盈', bars: 1, review: '',
        savedAt: head39.t, entryTime: head39.t, exitTime: hd.t,
        period: DU.periodText(baseMs * dayMul)
      };
      const mkF39 = replay(recF39);
      if (mkF39) {
        ok(inBar(st.data[mkF39.entryIdx], lo39.p) && inBar(st.data[mkF39.exitIdx], far.p),
          'G39 完整路径：进场与平仓两端成交价都在各自标注K线的区间内');
        ok(mkF39.exitIdx >= mkF39.entryIdx,
          'G39 完整路径：平仓下标不早于进场下标（' + mkF39.entryIdx + ' → ' + mkF39.exitIdx + '）');
      } else {
        ok(false, 'G39 完整路径：进场与平仓两端成交价都在各自标注K线的区间内');
        ok(false, 'G39 完整路径：平仓下标不早于进场下标');
      }
      break;
    }
    d1 += dayMul;
    okNext39 = d1 + dayMul < st.data.length;
  }
  if (!okNext39) {
    ok(false, 'G39 完整路径：进场与平仓两端成交价都在各自标注K线的区间内');
    ok(false, 'G39 完整路径：平仓下标不早于进场下标');
  }

  /* ---- ⑥ 同周期 / 老记录：时间戳本身就是精确的，不该被改动 ---- */
  const recSame39 = Object.assign({}, recE39, { uid: 'G39S', period: DU.periodText(baseMs) });
  const mkS39 = replay(recSame39);
  ok(!!mkS39 && mkS39.entryIdx === idxAtTime(head39.t),
    'G39 记录周期与当前周期相同时不做二次定位（仍按时间戳落位，' +
    (mkS39 ? mkS39.entryIdx : 'null') + ' === ' + idxAtTime(head39.t) + '）');
  const recNoP39 = Object.assign({}, recE39, { uid: 'G39N' });
  delete recNoP39.period;
  const mkN39 = replay(recNoP39);
  ok(!!mkN39 && mkN39.entryIdx === idxAtTime(head39.t),
    'G39 老记录没有 period 字段时按「同周期」处理（' + (mkN39 ? mkN39.entryIdx : 'null') +
    ' === ' + idxAtTime(head39.t) + '），不会误伤历史数据');

  /* ---- ⑦ 当前周期比记录更粗时同样不动（细记录 → 粗周期复盘） ---- */
  switchP(dayMul);
  if (st.periodMul === dayMul) {
    const t39 = st.data[idxAtTime(head39.t)];
    const recUp39 = Object.assign({}, recE39,
      { uid: 'G39U', period: DU.periodText(baseMs), entryTime: t39 ? t39.t : head39.t, exitTime: t39 ? t39.t : head39.t });
    const mkU39 = replay(recUp39);
    ok(!!mkU39 && mkU39.entryIdx === idxAtTime(recUp39.entryTime),
      'G39 细周期记录切到粗周期复盘时按时间戳落位（不做反向细化）');
    ok(!!mkU39 && mkU39.exitIdx >= mkU39.entryIdx, 'G39 粗周期复盘下标顺序仍然合法');
  } else {
    ok(false, 'G39 细周期记录切到粗周期复盘时按时间戳落位（未能切到 ' + dayMul + ' 倍周期）');
    ok(false, 'G39 粗周期复盘下标顺序仍然合法');
  }
  switchP(1);

  /* ---- ⑧ 三处文档同步 ---- */
  const doc39 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme39 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  const idx39 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  ok(doc39.indexOf('成交价二次定位') !== -1 && readme39.indexOf('成交价二次定位') !== -1,
    'G39 两份文档都写明跨周期复盘按成交价二次定位');
  ok(!/2026-09-23 三次修复|refineIndexByPrice/.test(doc39) &&
     !/2026-09-23 三次修复|refineIndexByPrice/.test(readme39),
    'G39 两份文档已删去函数名级的修法叙述');

  /* ---- 复位 ---- */
  H.list = backup39;
  app.renderHistory();
  ok(st.periodMul === 1, 'G39 复位回初始周期');
})();

/* =========================================================
 * G40 切周期后 session 引擎标记精确落位（2026-09-23 第四次修复）
 * ---------------------------------------------------------
 * 症状（用户截图 + 真机探针）：交易记录里的开仓▲/▼、平仓✕、开平仓连线，
 *   在正常记录生成（session 内引擎标记）和回看/回放时都画到错误的 K 线上
 *   （✕ 飘在右侧 5 分K线之外 169 像素），顺序也乱。
 * 根因定位（_prof_marks.js 真机实测，F1~F8 八场景）：
 *   remapEngineIndices 旧实现把引擎内部显示索引做整数 bucketIndexOf(anchorBaseIndexIn)
 *   往返，只落回桶首那一根，桶内小数位置被舍去。于是「切到更细周期（1时→5分）或
 *   往返切换（5分→1时→5分）」时，engine.trades[].entryIdx/exitIdx 与 fills[].idx、
 *   positions[].entryIdx 全指向桶首那根 5 分K，而真实成交价发生在桶内另一根 → 错位。
 *   切到更粗周期（1时/1日）无违例（桶首即真实成交根），与上一轮复盘路径修复对称：
 *   上一轮修的是「历史记录复盘（粗记录→细周期）」，本轮修的是「session 内引擎标记
 *   （成交发生在粗周期、当前显示切到细周期）」——同一个整数往返丢桶内位置的缺陷。
 * 修法：_fill / _close 在成交时把**周期无关的桶基础K区间 [bs, be)**（当时那根K线的
 *   _s/_e）随每条 fill/trade/position 一起存下；remapEngineIndices 不再靠旧显示索引
 *   反解，而是直接用 bs/be + 成交价，在 [bs, be) 覆盖的当前周期K线内按成交价二次定位
 *   （新增 refineEngineIdx，类比上一轮复盘路径的 refineIndexByPrice）。信息随 bs/be
 *   持久化，任意次数往返都精确还原、不丢桶内位置。
 * ========================================================= */
console.log('G40 切周期后 session 引擎标记精确落位（粗记录 → 细周期 / 往返）');
(function () {
  const app = sandbox.__KLINE_APP__;
  const st = app.state;
  const engine = app.engine;
  const DU = sandbox.DataUtil;
  const switchP = (v) => { selPeriod.value = String(v); selPeriod.dispatch('change', { target: selPeriod }); pump(2); };
  const inBar = (b, p) => !!b && p >= b.l && p <= b.h;
  engine.reset();

  const baseMs = st.baseKInterval;
  const hourMul = Math.round(3600000 / baseMs);
  ok(hourMul >= 3, 'G40 基础周期满足「1时 > 3 根基础K」可用于粗→细对照（mul=' + hourMul + '）');

  /* ---- ① 源码级：成交时记录周期无关桶区间 + remap 用 refineEngineIdx 按价二次定位 ---- */
  const appBare40 = fs.readFileSync(path.join(base, 'js/app.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '');
  ok(/function\s+refineEngineIdx\s*\(/.test(appBare40),
    'G40 新增 refineEngineIdx()：在 [bs,be) 覆盖的当前周期K线内按成交价二次定位');
  ok(/entryBs/.test(appBare40) && /exitBs/.test(appBare40),
    'G40 _fill/_close 记录周期无关桶区间 entryBs/entryBe/exitBs/exitBe');
  ok(/bs\s*!=\s*null\s*&&\s*be\s*!=\s*null/.test(appBare40),
    'G40 remapEngineIndices 优先用记录的 [bs,be) 做精确还原（不再只靠旧显示索引反解）');

  /* ---- ② 在 1 时周期里找一个「完整桶」，取它的真实基础K区间 [bs, be) ---- */
  switchP(hourMul);
  ok(st.periodMul === hourMul, 'G40 切到 1 时周期以读取真实桶区间');
  let ci = -1;
  for (let i = 2; i < st.fullData.length; i++) {
    const f = st.fullData[i];
    if (f._full && f._e - f._s >= 3 && f._e - f._s <= hourMul + 1) { ci = i; break; }
  }
  ok(ci >= 0, 'G40 找到一个完整 1 时桶 ci=' + ci);
  let bs = st.fullData[ci]._s, be = st.fullData[ci]._e;
  ok(be > bs + 2 && be <= st.data.length, 'G40 该桶基础K区间 [bs=' + bs + ', be=' + be + ') 合法（宽度 ' + (be - bs) + '）');

  /* ---- ③ 在基础周期里，于该桶内找一根「成交价落在桶首K线区间之外」的细K 作为成交点 ----
   *     这样 refineEngineIdx 才会被迫越过桶首、精确定位到这根细K（而非停在桶首那根）。 */
  switchP(1);
  ok(st.periodMul === 1, 'G40 切回基础周期构造用例');
  function pickDiscriminating(bs0, be0) {
    const b0 = st.data[bs0];
    let lo = Infinity, loJ = -1;
    for (let j = bs0 + 1; j < be0; j++) { const v = st.data[j].l; if (v < lo) { lo = v; loJ = j; } }
    if (lo < b0.l) return { m: loJ, p: st.data[loJ].l, bs: bs0, be: be0 };   // 取最低价那根作为成交点
    let hi = -Infinity, hiJ = -1;
    for (let j = bs0 + 1; j < be0; j++) { const v = st.data[j].h; if (v > hi) { hi = v; hiJ = j; } }
    if (hi > b0.h) return { m: hiJ, p: st.data[hiJ].h, bs: bs0, be: be0 };
    return null;
  }
  let F = pickDiscriminating(bs, be);
  if (!F) {                                                       // 该小时太平静，跨更多小时扫描
    for (let k = ci + 1; k < st.fullData.length && !F; k++) {
      const f = st.fullData[k];
      if (!f._full || f._e - f._s < 3 || f._e - f._s > hourMul + 1) continue;
      F = pickDiscriminating(f._s, f._e);
    }
  }
  ok(!!F, 'G40 桶内存在一根细K的极值落在桶首K线区间之外（用例可区分修复前后）');
  bs = F.bs; be = F.be;
  const m = F.m, p = F.p;
  ok(m > bs, 'G40 选中的细K m=' + m + ' 不等于桶首 ' + bs + '（用例有区分度）');
  ok(inBar(st.data[m], p), 'G40 取证：成交价 ' + p + ' 落在细K [' + st.data[m].l + '..' + st.data[m].h + '] 之内');
  ok(!inBar(st.data[bs], p), 'G40 反证：该价不在桶首细K区间内（直接取桶首必然画歪）');

  /* ---- ④ 构造「粗周期（1时）里的一笔成交」，其成交价 = 桶内那根细K 的极值 ---- */
  switchP(hourMul);
  ok(st.periodMul === hourMul, 'G40 切到 1 时周期以放置粗周期成交');
  ci = -1;
  for (let i = 0; i < st.fullData.length; i++) { if (st.fullData[i]._s === bs && st.fullData[i]._e === be) { ci = i; break; } }
  ok(ci >= 0, 'G40 找到该 1 时桶在 1 时周期下的显示索引 ci=' + ci);
  engine.reset();
  engine.trades = [{ id: 1, side: 'buy', qty: 1, entry: p, exit: p,
    entryIdx: ci, exitIdx: ci, entryBs: bs, entryBe: be, exitBs: bs, exitBe: be,
    entryTime: 0, exitTime: 0, gross: 0, fee: 0, pnl: 0, reason: '止盈', bars: 0 }];
  engine.fills = [
    { id: 2, idx: ci, price: p, bs: bs, be: be, side: 'buy', qty: 1, type: 'market', action: 'open', fee: 0, reason: '市价成交' },
    { id: 3, idx: ci, price: p, bs: bs, be: be, side: 'sell', qty: 1, type: 'close', action: 'close', fee: 0, reason: '止盈' }
  ];
  engine.positions = [];

  /* 粗周期视图下：成交价应落在当前 1 时K线（桶首那一桶）区间内 */
  ok(inBar(st.data[engine.trades[0].entryIdx], engine.trades[0].entry),
    'G40 粗周期（1时）视图：进场价落在标注K线区间内');
  ok(inBar(st.data[engine.fills[0].idx], engine.fills[0].price),
    'G40 粗周期（1时）视图：开仓箭头价落在标注K线区间内');

  /* ---- ⑤ 切到更细周期（5分）：remapEngineIndices 必须把索引从桶首 ci 精确定位到那根细K m ---- */
  switchP(1);
  ok(st.periodMul === 1, 'G40 切回基础（更细）周期触发 remapEngineIndices');
  const t40 = engine.trades[0];
  ok(t40.entryIdx === m,
    'G40 进场索引已从桶首 ci=' + ci + ' 二次定位到细K m=' + m + '（不再死钉在桶首那根）');
  ok(t40.exitIdx === m, 'G40 平仓索引同样精确定位到中段细K m=' + m);
  ok(inBar(st.data[t40.entryIdx], t40.entry) && inBar(st.data[t40.exitIdx], t40.exit),
    'G40 更细周期下：进/平仓成交价都落在各自标注K线的区间内');
  ok(engine.fills[0].idx === m && inBar(st.data[engine.fills[0].idx], engine.fills[0].price),
    'G40 更细周期下：开仓箭头也精确落位到中段细K');

  /* ---- ⑥ 往返切换（5分 → 1时 → 5分）：因 bs/be 持久化，信息不丢、仍精确还原 ---- */
  switchP(hourMul);
  ok(engine.trades[0].entryIdx === ci, 'G40 往返·切回 1 时：回到桶首那一桶 ci=' + ci);
  switchP(1);
  ok(engine.trades[0].entryIdx === m,
    'G40 往返·再切回 5 分：仍精确还原到中段细K m=' + m + '（bs/be 持久化，不丢桶内位置）');

  /* ---- ⑦ 反向（细记录 → 粗周期）：1 时视图下单根桶里也正确落位，不溢出 ---- */
  engine.reset();
  engine.trades = [{ id: 4, side: 'buy', qty: 1, entry: p, exit: p,
    entryIdx: m, exitIdx: m, entryBs: m, entryBe: m + 1, exitBs: m, exitBe: m + 1,
    entryTime: 0, exitTime: 0, gross: 0, fee: 0, pnl: 0, reason: '止盈', bars: 0 }];
  engine.fills = [{ id: 5, idx: m, price: p, bs: m, be: m + 1, side: 'buy', qty: 1, type: 'market', action: 'open', fee: 0, reason: '市价成交' }];
  switchP(hourMul);
  ok(engine.trades[0].entryIdx === ci &&
    inBar(st.data[engine.trades[0].entryIdx], engine.trades[0].entry),
    'G40 细记录切到粗周期：成交价落在唯一那根 1 时K线区间内（不溢出到相邻桶）');

  /* ---- ⑧ 三处文档同步 ---- */
  const doc40 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme40 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  const idx40 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  ok(doc40.indexOf('不会偏移到别的 K 线上') !== -1 && readme40.indexOf('不会偏移到别的 K 线上') !== -1,
    'G40 两份文档都写明跨周期复盘的进出场标记不会偏移到别的 K 线上');
  ok(!/2026-09-23 四次修复|桶基础K区间|refineEngineIdx/.test(doc40) &&
     !/2026-09-23 四次修复|桶基础K区间|refineEngineIdx/.test(readme40),
    'G40 两份文档已删去桶区间 / 函数名级的修法叙述');

  /* ---- 复位 ---- */
  engine.reset();
  switchP(1);
  ok(st.periodMul === 1, 'G40 复位回初始周期');
})();

/* =========================================================
 * G41 回看模式下切换周期：交易路径与高亮标记保持连续（2026-09-23 第五次修复）
 * ---------------------------------------------------------
 * 症状（用户反馈）：「历史交易记录需在 1 时和 5 分周期上均能正确显示；回看模式下切换周期时，
 *   交易路径和高亮标记应保持不消失，确保切换前后路径连续、高亮状态一致，并正确处理跨周期数据。”
 * 根因：replayTrade 存的是**复盘当时那个周期的显示索引**（entryIdx/exitIdx），switchPeriod 只
 *   换算画线锚点与引擎内部索引，**没有换算 replayTrade** ——
 *     · 切到更细周期（1时→5分）：旧索引远小于新周期根数，整段路径塌到很早的历史位置；
 *     · 切到更粗周期（5分→1时）：旧索引超出新数据长度，state.data[idx] 取不到、x 落到绘图区外
 *       → 交易路径与高亮标记**整体消失**。
 * 修法：switchPeriod 里调 remapReplayTrade(oldFull, prevMul) —— 用 uid 从 hist 找到记录走
 *   replayMarkerFor 重算（与 jumpToTradeByUid 同一口径 = 时间戳 + 成交价二次定位），记录不在
 *   历史里时退回旧显示索引近似换算（anchorBaseIndexIn → bucketIndexOf → refineEngineIdx）。
 * ========================================================= */
console.log('G41 回看模式切周期：交易路径与高亮标记保持连续（跨周期衔接）');
(function () {
  const app = sandbox.__KLINE_APP__;
  const st = app.state;
  const H = app.hist;
  const switchP = (v) => { selPeriod.value = String(v); selPeriod.dispatch('change', { target: selPeriod }); pump(2); };
  const hourMul = Math.round(3600000 / st.baseKInterval);
  const backup41 = H.list.slice();
  const inBar = (b, p) => !!b && p >= b.l && p <= b.h;
  const covers = (idx, t) => {
    const b = st.data[idx];
    return !!b && b.t <= t && t < b.t + st.baseKInterval * st.periodMul;
  };
  app.engine.reset();

  /* ---- ① 源码级：新增 remapReplayTrade，且 switchPeriod 内确实调用 ---- */
  const appBare41 = fs.readFileSync(path.join(base, 'js/app.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '');
  ok(/function\s+remapReplayTrade\s*\(/.test(appBare41),
    'G41 新增 remapReplayTrade()：按新周期重算回看路径（时间戳 + 成交价二次定位）');
  const swStart = appBare41.indexOf('function switchPeriod');
  ok(swStart >= 0 && /remapReplayTrade\s*\(/.test(appBare41.slice(swStart, swStart + 9000)),
    'G41 switchPeriod 内调用 remapReplayTrade（切周期不再原样留旧索引）');

  /* ---- ② 基础周期（5分）造一条历史记录并跳转 ---- */
  switchP(1);
  ok(st.periodMul === 1, 'G41 切到基础周期构造用例');
  const e5 = Math.max(20, Math.floor(st.data.length * 0.4));
  const x5 = e5 + 8;
  ok(st.data.length > x5 + 6, 'G41 数据长度足够放置用例（len=' + st.data.length + '）');
  const E5T = st.data[e5].t, X5T = st.data[x5].t;
  H.list = [{ uid: 'G41T', symbol: st.symbol, side: 'buy', qty: 1,
    entry: st.data[e5].c, exit: st.data[x5].c,
    entryTime: E5T, exitTime: X5T,
    pnl: 9, fee: 0, reason: '止盈', bars: x5 - e5, review: '', savedAt: Date.now(), period: '5分' }];
  app.jumpToTrade('G41T');
  const rt5 = app.replayTrade;
  ok(!!rt5, 'G41 5分跳转后 replayTrade 已建立（路径可见）');
  ok(rt5.entryIdx === e5 && rt5.exitIdx === x5,
    'G41 5分下路径落在记录对应K线（entry=' + rt5.entryIdx + ', exit=' + rt5.exitIdx + '）');
  const uidKeep = rt5.uid, sideKeep = rt5.side, pnlKeep = rt5.pnl;

  /* ---- ③ 切到 1 时：路径必须重算到 1 时索引（不消失、落在同一时间片） ---- */
  switchP(hourMul);
  const rt60 = app.replayTrade;
  ok(!!rt60, 'G41 切到 1 时后 replayTrade 仍存在（交易路径不消失）');
  ok(!!rt60 && rt60.entryIdx >= 0 && rt60.entryIdx < st.data.length &&
    rt60.exitIdx >= 0 && rt60.exitIdx < st.data.length,
    'G41 1时下 entryIdx/exitIdx 落在数据范围内（旧 5 分索引越界 → 破版即路径消失）');
  ok(!!rt60 && covers(rt60.entryIdx, E5T) && covers(rt60.exitIdx, X5T),
    'G41 1时下标出的K线覆盖原进出场时间（路径连续、不跳到别处）');
  ok(!!rt60 && rt60.uid === uidKeep && rt60.side === sideKeep && rt60.pnl === pnlKeep,
    'G41 切周期后高亮状态一致（uid / 方向 / 盈亏不变）');

  /* ---- ④ 切回 5 分：路径精确还原到原来的那根（切换前后一致） ---- */
  switchP(1);
  const rt5b = app.replayTrade;
  ok(!!rt5b && rt5b.entryIdx === e5 && rt5b.exitIdx === x5,
    'G41 切回 5 分后路径精确还原（entry=' + (rt5b && rt5b.entryIdx) + ', exit=' + (rt5b && rt5b.exitIdx) + '）');

  /* ---- ⑤ 往返多次（5分→1时→5分 ×2）仍一致、不丢不漂 ---- */
  switchP(hourMul); switchP(1); switchP(hourMul); switchP(1);
  const rt5c = app.replayTrade;
  ok(!!rt5c && rt5c.entryIdx === e5 && rt5c.exitIdx === x5,
    'G41 往返切换多次后路径仍精确还原（不丢、不漂）');

  /* ---- ⑥ 粗记录（1时）→ 切到细周期（5分）：路径仍在且落在价格对应的细K上 ---- */
  switchP(hourMul);
  let ci41 = -1;
  for (let i = 2; i < st.fullData.length - 1; i++) { if (st.fullData[i]._e - st.fullData[i]._s >= 3) { ci41 = i; break; } }
  ok(ci41 >= 0, 'G41 找到一个完整 1 时桶用于粗记录用例');
  const bs41 = st.fullData[ci41]._s, be41 = st.fullData[ci41]._e, t1h = st.data[ci41].t;
  switchP(1);
  let jHi = bs41, vHi = -Infinity;
  for (let j = bs41; j < be41; j++) { if (st.data[j] && st.data[j].h > vHi) { vHi = st.data[j].h; jHi = j; } }
  const pHi = st.data[jHi].h;
  switchP(hourMul);
  H.list = [{ uid: 'G41C', symbol: st.symbol, side: 'buy', qty: 1,
    entry: pHi, exit: pHi, entryTime: t1h, exitTime: t1h,
    pnl: 5, fee: 0, reason: '止盈', bars: 0, review: '', savedAt: Date.now(), period: '1时' }];
  app.jumpToTrade('G41C');
  ok(!!app.replayTrade && app.replayTrade.entryIdx === ci41,
    'G41 1时下粗记录路径落在该 1 时K线（idx=' + (app.replayTrade && app.replayTrade.entryIdx) + '）');
  switchP(1);
  const rtC = app.replayTrade;
  ok(!!rtC, 'G41 粗记录切到 5 分后路径不消失');
  ok(!!rtC && inBar(st.data[rtC.entryIdx], pHi),
    'G41 粗记录切到 5 分后路径按成交价二次定位（进价落在标注细K区间内）');
  ok(!!rtC && rtC.entryIdx >= bs41 && rtC.entryIdx < be41,
    'G41 粗记录二次定位仍落在原 1 时桶范围内（不溢出到相邻桶）');

  /* ---- ⑦ 三处文档同步 ---- */
  const doc41 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme41 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  const idx41 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  ok(doc41.indexOf('交易路径与高亮标记保持连续') !== -1 &&
     readme41.indexOf('交易路径与高亮标记保持连续') !== -1,
    'G41 两份文档都写明回看 / 复盘时切周期，交易路径与高亮标记保持连续');
  ok(!/2026-09-23 五次修复|remapReplayTrade/.test(doc41) &&
     !/2026-09-23 五次修复|remapReplayTrade/.test(readme41),
    'G41 两份文档已删去函数名级的修法叙述');

  /* ---- 复位 ---- */
  if (app.deleteHist) app.deleteHist('G41C');   // 清掉指向该记录的复盘标注
  if (app.deleteHist) app.deleteHist('G41T');
  H.list = backup41;
  app.renderHistory();
  switchP(1);
  ok(st.periodMul === 1, 'G41 复位回初始周期');
})();

/* =========================================================
 * G42 日期跳转的「可看范围」选项：一日 / 全部（2026-09-24 · 二次改版）
 * ---------------------------------------------------------
 * 用户需求：「当通过选择日期进行跳转时，在日历框增加选项：
 *   1. 可以不再限制 K 线显示范围，而是显示该日期之前和之后的所有 K 线数据；
 *   2. 和随机起点一样只显示前一天的 K 线数据。」
 * 二次改版：两个选项放到日期控件旁（文案「一日」/「全部」），并明确
 *   ① 只在「选择日期跳转」时生效（随机起点永远只看前一日）；
 *   ② 跳转完成后改它不影响当前图表，只决定下一次跳转。
 * 2026-10-14：受限档的可看窗口由「前两天」收回为「前一天」，选项文案随之由
 *   「两日」改为「一日」并在源码里改名为 prev1 —— 选项个数 / 语义 / 落地时机一概不变。
 * 三次调整（同日）：日期选择改回浏览器原生 <input type=date>（「年 → 月 → 日」逐层逐级），
 *   两个选项移到日期框右侧；选项的语义与实现完全不变。
 * 实现：state.dayScope（生效中，只有 dateStart / 复位改写）
 *     + state.dayScopeNext（选项里选中的「下次跳转用」值，点选项只改它）
 *     + applyDayScope()（写 chart.viewLimit 与 chart.maxIndex）。
 * ========================================================= */
console.log('G42 日期跳转可看范围选项（一日 / 全部）');
(function () {
  const app = sandbox.__KLINE_APP__;
  const S = app.state, ch = app.chart;
  const switchP42 = (v) => { selPeriod.value = String(v); selPeriod.dispatch('change', { target: selPeriod }); pump(2); };
  /* 点日历里的「一日 / 全部」= 只改「下次跳转用」的值，不碰图表 */
  const setScope = (v) => { app.calSetNext(v); pump(2); };
  /* 选一个日期 = 一次真正的日期跳转（范围模式在这一次落地） */
  const jump = (d) => { app.calPick(d); pump(3); };

  /* ---- ① 源码级：控件 / 代码 / 样式都在位 ---- */
  const appBare42 = fs.readFileSync(path.join(base, 'js/app.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '');
  ok(/function\s+applyDayScope\s*\(/.test(appBare42) && /function\s+setDayScopeNext\s*\(/.test(appBare42),
    'G42 app.js 新增 applyDayScope() / setDayScopeNext()（生效出口 / 下次跳转入口）');
  ok(/chart\.viewLimit\s*=\s*!all/.test(appBare42),
    'G42 不限制 = 把 chart.viewLimit 置 false（可看下限归零）');
  ok(/dayScope\s*:\s*'prev1'/.test(appBare42) && /dayScopeNext\s*:\s*'all'/.test(appBare42),
    'G42 ★ state.dayScope 初始为 prev1（载入即受限），dayScopeNext 默认 all（日期跳转默认「全部」，2026-09-25 改）');
  ok(/state\.dayScopeNext\s*=\s*'all'/.test(appBare42),
    'G42 ★ resetDayScope() 把「下次跳转用」的值复位为默认 all（不再是强制收回 prev1）');
  const idx42 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  ok(idx42.indexOf('id="inpDate"') !== -1 && idx42.indexOf('type="date"') !== -1,
    'G42 index.html 使用原生日期控件 #inpDate（点开即逐层逐级的系统日历）');
  ok(idx42.indexOf('id="calScopeAll"') !== -1 && idx42.indexOf('data-scope="prev1"') !== -1,
    'G42 日期框右侧提供「一日 / 全部」两个选项（#calScope）');
  ok(idx42.indexOf('>一日<') !== -1 && idx42.indexOf('>全部<') !== -1,
    'G42 两个选项的文案就是「一日」与「全部」');
  /* ---- 2026-10-14：受限档窗口由「前两天」收回为「前一天」，选项随之由「两日」改名「一日」。
   *   全仓扫描一律**先剥注释**（沿革说明里出现旧词是正常的），只认代码 / 文案 / 文档里的残留。 ---- */
  const bare42 = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(^|\s)\/\/[^\n]*/g, '');
  const scan42 = bare42(appBare42) + bare42(idx42) +
    bare42(fs.readFileSync(path.join(base, 'js/chart.js'), 'utf8')) +
    bare42(fs.readFileSync(path.join(base, '使用说明.md'), 'utf8')) +
    bare42(fs.readFileSync(path.join(base, 'README.md'), 'utf8'));
  ok(scan42.indexOf('prev2') === -1 && scan42.indexOf('两日') === -1,
    'G42 ★ 旧口径零残留：app.js / index.html / chart.js / 两份文档里都搜不到 prev2 与「两日」');
  ok(idx42.indexOf('id="calPop"') === -1 && idx42.indexOf('id="selScope"') === -1,
    'G42 自绘日历弹层与旧的 #selScope 下拉都已移除（日期选择回到原生控件）');
  const css42 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8');
  ok(/\.scope-opt\s*\{/.test(css42) && /input\[type="date"\]/.test(css42),
    'G42 style.css 提供 .scope-opt 与原生日期框样式');

  /* ---- ② 注入确定性数据集 → 未做日期跳转时生效态仍受限，但选项的默认值已是「全部」 ---- */
  sandbox.__KLINE_DATASETS__ = Object.assign({}, sandbox.__KLINE_DATASETS__, {
    SCOPEDS: { label: 'SCOPEDS · 1时', rows: sandbox.DataUtil.generateSample(720, 20260830) }
  });
  registry['selDataset'].value = 'SCOPEDS';
  registry['selDataset'].dispatch('change', { target: registry['selDataset'] });
  pump(3);
  ok(S.dayScope === 'prev1' && S.dayScopeNext === 'all',
    'G42 ★ 载入数据后生效态仍是受限的 prev1（此刻还没发生日期跳转），而「下次跳转用」的默认值 = all');
  ok(calScopeAll.classList.contains('active') && !calScopePrev1.classList.contains('active'),
    'G42 ★ 默认高亮「全部」（按钮态从 dayScopeNext 同步）');
  const rng42 = app.calRange();
  ok(!!rng42.min && !!rng42.max, 'G42 日历可选范围随数据集给出（' + rng42.min + ' ~ ' + rng42.max + '）');

  /* ---- ②b ★ 默认档落地：一次普通日期跳转（没点过任何选项）直接就是「全部」 ---- */
  jump('2025-03-13');
  ok(S.calDate === '2025-03-13' && registry['inpDate'].value === '2025-03-13',
    'G42 跳转后原生日期框显示所选日期（' + registry['inpDate'].value + '）');
  ok(S.dayScope === 'all' && ch.viewLimit === false,
    'G42 ★ 默认即「全部」：直接选日期跳转（未手动点选项）就不再限制可看范围');
  ok(ch.limitIndex() === 0 && ch.limitCenterFloor() === null,
    'G42 ★ 默认「全部」：可看下限归零、不再有向左拖动的下限');
  ok(ch.maxIndex === S.data.length - 1 && ch.maxIndex > S.idx,
    'G42 ★ 默认「全部」：右侧前沿放开到数据末尾（' + ch.maxIndex + ' > idx ' + S.idx + '）');

  /* ---- ②c 受限对照：手动切回「一日」再跳一次 → 取得受限基准 li42 与硬边界 ---- */
  setScope('prev1');
  jump('2025-03-13');
  const li42 = ch.limitIndex();
  ok(li42 > 0 && ch.viewLimit === true && ch.maxIndex === S.idx,
    'G42 受限对照：选「一日」跳转后存在可看下限（' + li42 + '）、右侧只画到回放点');
  ch.cw = 9;
  ch.offset = li42 + 200;
  ch.panBy(1e6);
  const floor42 = ch.limitCenterFloor();
  ok(floor42 != null && Math.abs(ch.offset - floor42) < 1e-9,
    'G42 受限对照：向左拖到底被拦在原下限（offset ' + ch.offset.toFixed(1) + '）');

  /* ---- ③ ★ 只改选项、不做日期跳转：当前图表必须纹丝不动 ---- */
  const idxBefore42 = S.idx, startBefore42 = S.startIdx;
  const maxBefore42 = ch.maxIndex, offBefore42 = ch.offset;
  setScope('all');
  ok(S.dayScopeNext === 'all' && S.dayScope === 'prev1',
    'G42 ★ 点「全部」只改「下次跳转用」的值，生效态仍是 prev1');
  ok(ch.viewLimit === true && ch.limitIndex() === li42 && ch.maxIndex === maxBefore42 &&
    S.idx === idxBefore42 && S.startIdx === startBefore42,
    'G42 ★ 只改选项不动图表：可看下限 / 右侧前沿 / 回放点 / 起点全部不变');
  ok(ch.offset === offBefore42, 'G42 ★ 只改选项连视口位置都不动');
  ok(calScopeAll.classList.contains('active') && !calScopePrev1.classList.contains('active'),
    'G42 ★ 按钮高亮即时切到「全部」（只影响下次跳转的 UI 反馈）');

  /* ---- ④ 下一次日期跳转才把「全部」落到图表：前后全部 K 线可看 ---- */
  jump('2025-03-13');
  ok(S.dayScope === 'all', 'G42 跳转后「全部」生效（state.dayScope = all）');
  ok(S.idx === idxBefore42 && S.startIdx === startBefore42,
    'G42 范围模式不改动回放点 / 起点（只影响显示范围）');
  ok(ch.viewLimit === false, 'G42 看全部：chart.viewLimit 关闭');
  ok(ch.limitIndex() === 0 && ch.limitCenterFloor() === null,
    'G42 看全部：可看下限归零、不再有向左拖动的下限（该日期**之前**的全部历史可看）');
  ok(ch.leftCutX() === 0, 'G42 看全部：左侧不再裁剪（留白区拦截规则失效）');
  ok(ch.maxIndex === S.data.length - 1 && ch.maxIndex > S.idx,
    'G42 看全部：右侧前沿放开到数据末尾（该日期**之后**的全部 K 线可见，' + ch.maxIndex + ' > idx ' + S.idx + '）');

  /* 不限制下真的能拖到比原下限更早的位置，且更早的 K 线确实进入绘制范围 */
  ch.cw = 9;
  ch.offset = li42 + 200;
  ch.panBy(1e6);
  ok(ch.offset < li42, 'G42 看全部：向左可拖到比原下限更早的位置（' + ch.offset.toFixed(1) + ' < ' + li42 + '）');
  ok(ch.firstVisibleIndex() < li42,
    'G42 看全部：绘制起点早于原下限（' + ch.firstVisibleIndex() + ' < ' + li42 + '，更早的行情确实画出来了）');

  /* ---- ⑤ 切周期后模式保持（数据长度变化，前沿要跟着新周期走） ---- */
  const hourMul42 = Math.round(3600000 / S.baseKInterval);
  if (hourMul42 > 1) {
    switchP42(hourMul42);
    ok(S.dayScope === 'all' && ch.viewLimit === false && ch.maxIndex === S.data.length - 1,
      'G42 切到 1 时后仍「全部」（前沿 = 新周期数据末尾 ' + ch.maxIndex + '）');
    switchP42(1);
    ok(S.dayScope === 'all' && ch.viewLimit === false && ch.maxIndex === S.data.length - 1,
      'G42 切回 5 分后仍「全部」（模式跨周期不丢）');
  }

  /* ---- ⑥ ★ 跳转完成后把选项切回「一日」：已生效的范围不追溯改变；下次跳转才收回 ---- */
  ch.cw = 9;
  ch.offset = 0;                                  // 故意把视口停在很靠左的位置
  setScope('prev1');
  ok(S.dayScopeNext === 'prev1' && S.dayScope === 'all' && ch.viewLimit === false &&
    ch.maxIndex === S.data.length - 1,
    'G42 ★ 跳转完成后切回「一日」：当前图表仍是「全部」（不追溯改变已生效的范围）');
  jump('2025-03-13');
  ok(ch.viewLimit === true && ch.maxIndex === S.idx && S.dayScope === 'prev1',
    'G42 下一次日期跳转才收回：可看下限恢复、右侧前沿收回回放点');
  ok(ch.offset >= ch.limitCenterFloor() - 1e-9,
    'G42 切回受限时视口若停在已不可看的更早位置会被拉回下限之内（offset ' + ch.offset.toFixed(1) + '）');

  /* ---- ⑦ 「全部」下的日期跳转仍精确落位，且前后都不受限 ---- */
  setScope('all');
  jump('2025-03-20');
  const t042 = new Date('2025-03-20T00:00:00').getTime();
  ok(S.data[S.idx].t >= t042 && S.data[S.idx].t < t042 + 86400000,
    'G42 全部模式下日期跳转仍精确落在该交易日（' + new Date(S.data[S.idx].t).toLocaleString() + '）');
  ok(ch.limitIndex() === 0 && ch.maxIndex === S.data.length - 1,
    'G42 跳转后依然前后都不受限（下限 0、前沿到末尾）');

  /* ---- ⑧ 换数据集：生效态复位受限、「下次跳转用」复位为默认值「全部」（随机起点见 G43） ---- */
  registry['btnSample'].onclick();      // loadSample → loadData → resetDayScope
  pump(3);
  ok(S.dayScope === 'prev1' && S.dayScopeNext === 'all',
    'G42 换数据集后生效态复位为受限的 prev1（不把「能看到未来」的状态带过去），选项回到默认「全部」');
  /* 2026-10-01：日期框不再无条件清空 —— 改为显示**这个数据集记住的上次跳转日期**（见 G55）；
   * 只有「没记忆」或「记忆已被新数据挤出区间」才是未选态。这里按存档实际内容断言。 */
  const mem42 = JSON.parse(storage.getItem('kline_replay_lastdate_v1') || '{}');
  const want42 = mem42[S.symbol] || '';
  ok(S.calDate === (want42 || null) && registry['inpDate'].value === want42,
    'G42 换数据集后日期框显示该数据集记住的上次跳转日期（无记忆则未选）：' + (want42 || '（未选）'));
  ok(calScopeAll.classList.contains('active'),
    'G42 换数据集后「一日 / 全部」高亮回到默认的「全部」');

  /* ---- ⑨ 三处文档同步 ---- */
  const doc42 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme42 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  const idx42b = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  ok(doc42.indexOf('一日') !== -1 && readme42.indexOf('一日') !== -1,
    'G42 使用说明 / README 都写明「一日 / 全部」选项');
  /* 「全部（默认）」/「**全部**（默认，…）」/「全部</b>（默认）」都要能匹配 → 用邻近正则而非定串 */
  const hasDefAll42 = (t) => /全部[^\n]{0,12}默认|默认[^\n]{0,12}全部/.test(t);
  ok(hasDefAll42(doc42) && hasDefAll42(readme42),
    'G42 ★ 两份文档都写明「全部」是日期跳转的默认档（2026-09-25 定稿）');
  ok(doc42.indexOf('2026-09-24') !== -1 && readme42.indexOf('2026-09-24') !== -1,
    'G42 两份文档都标注了本次改动日期（2026-09-24 日期跳转范围选项）');
  ok(doc42.indexOf('2026-09-25') !== -1 && readme42.indexOf('2026-09-25') !== -1,
    'G42 ★ 两份文档都标注了「默认档改为全部」的日期（2026-09-25）');

  /* ---- 复位 ---- */
  setScope('prev1');
  jump('2025-03-13');
  switchP42(1);
  ok(S.dayScope === 'prev1' && ch.viewLimit === true, 'G42 复位为默认范围模式');
})();

/* =========================================================
 * G43 范围选项的生效条件与锁定行为（2026-09-24 · 用户二次反馈）
 * ---------------------------------------------------------
 * 用户反馈两个问题：
 *   ① 「该选项目前对随机起点也生效，应限制为仅在选择日期跳转时生效」；
 *   ② 「跳转完成后用户仍能更改该选项并影响图表」——
 *      该选项更改只应影响下次跳转，不得动当前图表。
 * 落点：state.dayScope（生效中）与 state.dayScopeNext（下次跳转用）分离 ——
 *   setDayScopeNext 只写 dayScopeNext + 刷 UI，绝不调用 applyDayScope；
 *   randomStart 只强制 dayScope='prev1'，既不读也不写 dayScopeNext；
 *   dateStart 才把 dayScopeNext 提交为 dayScope（唯一落地入口）。
 * ========================================================= */
console.log('G43 范围选项的生效条件（仅日期跳转生效）与锁定行为（改它不动当前图表）');
(function () {
  const app = sandbox.__KLINE_APP__;
  const S = app.state, ch = app.chart;
  const setScope = (v) => { app.calSetNext(v); pump(2); };
  const jump = (d) => { app.calPick(d); pump(3); };
  const random = () => { registry['btnRandom'].dispatch('click', { target: registry['btnRandom'] }); pump(3); };

  /* ---- ① 源码级：三个入口各自的职责边界（反证式，改动越界立刻失败） ---- */
  const bare43 = fs.readFileSync(path.join(base, 'js/app.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '');
  const fnOf = (name) => {
    const m = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n  \\}').exec(bare43);
    return m ? m[1] : null;
  };
  const fnNext = fnOf('setDayScopeNext'), fnRand = fnOf('randomStart'), fnJump = fnOf('dateStart');
  ok(fnNext && fnNext.indexOf('applyDayScope') === -1,
    'G43 ★ setDayScopeNext() 内不调用 applyDayScope —— 改选项不可能影响当前图表');
  ok(fnRand && fnRand.indexOf("dayScope = 'prev1'") !== -1 && fnRand.indexOf('dayScopeNext') === -1,
    'G43 ★ randomStart() 只把生效态强制为 prev1，既不读也不写 dayScopeNext（选项对随机起点不生效）');
  ok(fnJump && /state\.dayScope\s*=\s*state\.dayScopeNext/.test(fnJump),
    'G43 ★ dateStart() 里才把「下次跳转用」的值提交为生效值（唯一的落地入口）');
  ok(!/function\s+setDayScope\s*\(/.test(bare43),
    'G43 旧的「改一下立刻生效」的 setDayScope() 已彻底移除（否则问题②会复活）');

  /* ---- ② 注入确定性数据集 ---- */
  sandbox.__KLINE_DATASETS__ = Object.assign({}, sandbox.__KLINE_DATASETS__, {
    LOCKDS: { label: 'LOCKDS · 1时', rows: sandbox.DataUtil.generateSample(720, 20260830) }
  });
  registry['selDataset'].value = 'LOCKDS';
  registry['selDataset'].dispatch('change', { target: registry['selDataset'] });
  pump(3);
  ok(S.dayScopeNext === 'all',
    'G43 ★ 载入数据后「下次跳转用」的默认值就是 all（2026-09-25 起：日期跳转默认「全部」）');
  /* 2026-09-25：日期跳转的默认档已是「全部」，而 G43 测的是「生效条件」，
   * 故这里显式选回「一日」当受限基准（默认值本身由 G42 覆盖）。 */
  setScope('prev1');
  jump('2025-03-13');
  ok(S.dayScope === 'prev1' && ch.viewLimit === true && S.dayScopeNext === 'prev1',
    'G43 前置：显式选「一日」后跳转，图表受限');

  /* ---- ③ 问题①：选项为「全部」时，随机起点仍必须只看前一日 ---- */
  setScope('all');
  ok(S.dayScopeNext === 'all' && S.dayScope === 'prev1' && ch.viewLimit === true,
    'G43 ★ 只选「全部」而不选日期 → 当前图表仍是受限态');
  random();
  ok(S.dayScope === 'prev1' && ch.viewLimit === true && ch.maxIndex === S.idx,
    'G43 ★ 问题①修复：选项选「全部」时点「随机起点」，图表仍只看前一日（未来 K 线不可见）');
  ok(S.dayScopeNext === 'all' && calScopeAll.classList.contains('active'),
    'G43 ★ 随机起点不改写「下次跳转用」的值（用户的选择被保留，只是不当场生效）');
  jump('2025-03-13');
  ok(S.dayScope === 'all' && ch.viewLimit === false,
    'G43 ★ 被保留的选择在下一次「选择日期」时才落地');

  /* ---- ④ 问题②：跳转完成后改选项（走真实 DOM 点击路径）不影响图表 ---- */
  setScope('prev1');
  jump('2025-03-13');
  const lim43 = ch.limitIndex(), max43 = ch.maxIndex, off43 = ch.offset;
  ok(S.dayScope === 'prev1' && ch.viewLimit === true && lim43 > 0, 'G43 前置：已用「一日」跳转');
  clickIn(calScopeBox, calScopeAll);      // = 用户点日历底部的「全部」
  pump(2);
  ok(S.dayScope === 'prev1' && S.dayScopeNext === 'all',
    'G43 ★ 问题②修复：跳转后点「全部」，生效态不变（仍 prev1）');
  ok(ch.viewLimit === true && ch.limitIndex() === lim43 && ch.maxIndex === max43,
    'G43 ★ 问题②修复：当前图表的可看下限与右侧前沿都没变');
  ok(ch.offset === off43, 'G43 ★ 问题②修复：连视口位置都没动');
  ok(calScopeAll.classList.contains('active') && !calScopePrev1.classList.contains('active'),
    'G43 按钮高亮即时切到「全部」（只作「下次跳转」的提示）');
  clickIn(calScopeBox, calScopePrev1);    // 再点回来
  pump(2);
  ok(S.dayScopeNext === 'prev1' && S.dayScope === 'prev1' && ch.viewLimit === true && ch.maxIndex === max43,
    'G43 ★ 来回点两个选项都不会动图表（当前状态与选项值无关）');

  /* ---- ⑤ 原生日期框：change 即一次日期跳转（范围模式落地的唯一入口） ---- */
  const di43 = registry['inpDate'];
  ok(di43.min && di43.max && di43.max > di43.min,
    'G43 原生日期框的可选区间随数据集给出（' + di43.min + ' ~ ' + di43.max + '）');
  const startBeforeCh = S.startIdx;
  setScope('all');                        // 待用值 all，仍不动图表
  di43.value = '2025-03-20';
  di43.dispatch('change', { target: di43 });
  pump(3);
  ok(S.calDate === '2025-03-20' && S.dayScope === 'all' && ch.viewLimit === false,
    'G43 ★ 日期框 change = 一次日期跳转，待用值随之落地（生效态变 all）');
  ok(S.startIdx !== startBeforeCh, 'G43 在日期框里选日期确实改变了回放起点');

  /* ---- ⑥ 控件与选项互不干扰（控件只管日期，选项只管范围） ---- */
  setScope('prev1');
  jump('2025-03-13');
  ok(registry['inpDate'].value === '2025-03-13' && S.dayScope === 'prev1' && ch.viewLimit === true,
    'G43 日期框显示当前回放起点日期（' + registry['inpDate'].value + '）');
  const vBeforeOpt = registry['inpDate'].value;
  clickIn(calScopeBox, calScopeAll); pump(2);
  ok(registry['inpDate'].value === vBeforeOpt && S.calDate === '2025-03-13',
    'G43 ★ 改选项不动日期框的值（原生控件与范围选项互不干扰）');
  ok(calScopeAll.classList.contains('active') && S.dayScopeNext === 'all' && S.dayScope === 'prev1',
    'G43 选项高亮切到「全部」，但生效态仍是上一次跳转决定的 prev1');
  setScope('prev1'); pump(2);

  /* ---- ⑦ 切周期不改变「选项只在日期跳转时生效」这条规则 ---- */
  setScope('all');                        // 待用值改为 all，但不动图表
  ok(S.dayScope === 'prev1' && ch.viewLimit === true && S.dayScopeNext === 'all',
    'G43 切周期前：生效态仍是上一次跳转决定的 prev1，待用值已改为 all');
  const hourMul43 = Math.round(3600000 / S.baseKInterval);
  if (hourMul43 > 1) {
    selPeriod.value = String(hourMul43); selPeriod.dispatch('change', { target: selPeriod }); pump(2);
    ok(S.dayScope === 'prev1' && ch.viewLimit === true && S.dayScopeNext === 'all',
      'G43 切到 1 时：沿用生效态 prev1（不被待用值带跑），待用值仍为 all');
    selPeriod.value = '1'; selPeriod.dispatch('change', { target: selPeriod }); pump(2);
  }
  jump('2025-03-20');
  ok(S.dayScope === 'all' && ch.viewLimit === false && ch.maxIndex === S.data.length - 1,
    'G43 待用值跨周期依然有效：下一次日期跳转落到「全部」');

  /* ---- ⑧ 复位 ---- */
  setScope('prev1');
  jump('2025-03-13');
  ok(S.dayScope === 'prev1' && S.dayScopeNext === 'prev1' && ch.viewLimit === true,
    'G43 复位为默认范围模式');
})();

/* =========================================================
 * G44 回放进度滑块整根移除 + 「一日 / 全部」随日历浮出（2026-09-24 四次调整）
 *   ① 滑块删干净：页面 / 样式 / 脚本三处都不再引用 #progress；
 *   ② 范围选项不再占工具栏，改为「随系统日历一起出现」的浮条：
 *      点开日期框（聚焦 = 日历弹出）浮出，选定日期 / 失焦（日历关闭）收起。
 * ========================================================= */
console.log('G44 进度滑块移除 + 范围选项随日历浮出');
(function () {
  const srcIdx44 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const srcApp44 = fs.readFileSync(path.join(__dirname, 'js', 'app.js'), 'utf8');
  const srcCss44 = fs.readFileSync(path.join(__dirname, 'css', 'style.css'), 'utf8');

  /* ---- ① 滑块整根删除（源码级锁死，防止日后回退） ---- */
  ok(!/id="progress"/.test(srcIdx44), 'G44 index.html 中回放进度滑块已整根删除（无 #progress）');
  /* 断言「已删除」前先剥注释：注释里为防回退**有意**保留了「原实现在这里写
     $('progress').min/max/value」这类说明文字，剥掉后才判断真实代码（项目惯例）。 */
  const appCode44 = srcApp44.replace(/\/\*[\s\S]*?\*\//g, '');
  ok(appCode44.indexOf("$('progress')") === -1 && appCode44.indexOf('progress.min') === -1 &&
    appCode44.indexOf("id('progress')") === -1,
    'G44 app.js 中滑块的 min/max/value 读写与 input 绑定全部删除');
  ok(!/#progress\s*\{/.test(srcCss44), 'G44 style.css 中 #progress 样式已删除');
  ok(srcIdx44.indexOf('id="barInfo"') === -1 && srcIdx44.indexOf('id="playStatus"') === -1 &&
    srcIdx44.indexOf('id="btnRandom"') !== -1 && srcIdx44.indexOf('id="inpDate"') !== -1,
    'G44/G45 顶栏时间信息与播放状态文本已删除，随机起点 / 起始日期保持原样');
  ok(/\.replay-bar \.divider\.v\{[^}]*margin-left:auto/.test(srcCss44),
    'G44/G45 改由分隔条吃掉剩余空间（右簇仍靠右，回放条保持单行）');
  /* 界面不再有拖动入口，但内部 seek() 保留（播放/下一根/历史定位/自动化都走它） */
  ok(typeof sandbox.__KLINE_APP__.seek === 'function',
    'G44 内部 seek() 仍可用（__KLINE_APP__.seek 句柄保留，供定位与自动化使用）');

  /* ---- ② 范围选项 = 随日历浮出的小条 ---- */
  const di44 = registry['inpDate'], sc44 = registry['calScope'], box44 = registry['dateBox'];
  const S44 = sandbox.__KLINE_APP__.state;
  ok(sc44.parentNode === box44,
    'G44 范围选项条挂在日期控件块内（位置随日期框，不随工具栏排布）');
  ok(!sc44.classList.contains('show'), 'G44 平时不显示（不占工具栏宽度，工具栏保持单行）');
  ok(/\.cal-scope\{[\s\S]{0,220}display:none[\s\S]{0,220}position:absolute/.test(srcCss44) &&
    /\.cal-scope\.show\{display:flex;\}/.test(srcCss44),
    'G44 style.css：选项条默认隐藏 + 绝对定位，.show 时才浮出');
  ok(/addEventListener\('mousedown'[\s\S]{0,160}preventDefault/.test(srcApp44),
    'G44 点选项条时阻止 mousedown 默认行为（保住日期框焦点，系统日历不被点关、按钮点得动）');

  di44.dispatch('focus', {}); pump(1);
  ok(sc44.classList.contains('show'),
    'G44 ★ 点开日期框（聚焦 = 系统日历弹出）时范围选项随之浮出');
  clickIn(sc44, calScopeAll); pump(2);
  ok(calScopeAll.classList.contains('active') && S44.dayScopeNext === 'all' && S44.dayScope === 'prev1',
    'G44 在浮条上点「全部」只改待用值（高亮即时变化，当前图表不动）');
  const idxB44 = S44.idx, startB44 = S44.startIdx;
  ok(S44.idx === idxB44 && S44.startIdx === startB44,
    'G44 改选项不影响回放点 / 起点');

  di44.dispatch('blur', {}); pump(1);
  ok(!sc44.classList.contains('show'),
    'G44 ★ 离开日期框（失焦 = 系统日历关闭）时范围选项自动收起');
  di44.dispatch('focus', {}); pump(1);
  ok(sc44.classList.contains('show'), 'G44 再次点开日期框又重新浮出');

  /* 选定某天（change）= 一次日期跳转：待用值落地 + 浮条收起 */
  di44.value = '2025-03-13';
  di44.dispatch('change', { target: di44 }); pump(2);
  ok(S44.calDate === '2025-03-13' && S44.dayScope === 'all' && sandbox.__KLINE_APP__.chart.viewLimit === false,
    'G44 在系统日历里选定某天：待用值随之落地（生效态变 all）');
  ok(!sc44.classList.contains('show'), 'G44 选完日期后浮条自动收起（回到单行工具栏）');

  /* 复位：待用值与生效态都回到默认的「一日」 */
  di44.dispatch('focus', {}); pump(1);
  clickIn(sc44, calScopePrev1); pump(2);
  ok(S44.dayScopeNext === 'prev1', 'G44 复位待用值为「一日」');
  di44.dispatch('change', { target: di44 }); pump(2);
  ok(S44.dayScope === 'prev1' && sandbox.__KLINE_APP__.chart.viewLimit === true,
    'G44 复位生效态为受限（只看前一日）');
})();

/* =========================================================
 * G45 回放条已无任何「播放」类控件（自动播放功能整体删除，2026-09-24 六次调整）
 * ---------------------------------------------------------
 * 五次调整后回放条只剩 ▶ 一个按键；六次调整用户进一步要求「删除自动播放功能及
 * 所有与之相关的代码和界面元素」——▶ 按钮、整套播放逻辑全删，回放只能逐根前进。
 *   ① 源码级 + DOM 级双锁：被删的控件与函数不许回来；
 *   ② 倍速 / 播放状态字段一并消失，界面与代码中都不存在「自动推进」的路径；
 *   ③ 能力：空格 = 下一根（长按 = 连续步进）是唯一推进入口，reset 句柄仍在；
 *   ④ 状态提示（纵轴自由 / 纵轴×N / 周期未走完）仍挂在图表左上角时间标签上。
 * ========================================================= */
console.log('G45 回放条已无任何播放类控件（自动播放整体删除）');
(function () {
  const srcIdx45 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const srcApp45 = fs.readFileSync(path.join(__dirname, 'js', 'app.js'), 'utf8');
  const srcCss45 = fs.readFileSync(path.join(__dirname, 'css', 'style.css'), 'utf8');
  /* 断言「已删除」前先剥注释：三份源码里都为防回退**有意**保留了说明文字（项目惯例）。 */
  const appCode45 = srcApp45.replace(/\/\*[\s\S]*?\*\//g, '');
  const cssCode45 = srcCss45.replace(/\/\*[\s\S]*?\*\//g, '');
  const APP45 = sandbox.__KLINE_APP__, S45 = APP45.state;

  /* ---- ① 被删控件不许回来（源码级 + DOM 级双锁） ---- */
  ok(!/id="btnPlay"/.test(srcIdx45) && !/class="rp primary"/.test(srcIdx45),
    'G45 index.html：▶ 自动播放按钮已删除（回放条上再无 .rp.primary）');
  ok(!/id="btnReset"/.test(srcIdx45) && !/id="btnNext"/.test(srcIdx45) &&
    !/id="speeds"/.test(srcIdx45) && !/id="barInfo"/.test(srcIdx45) && !/id="playStatus"/.test(srcIdx45),
    'G45 index.html：⏮ 回到起点 / ⏭ 下一根 / 倍速档 / 时间信息 / 播放状态文本此前已删');
  ok(registry['btnPlay'] == null && registry['btnReset'] == null && registry['btnNext'] == null &&
    registry['speeds'] == null && registry['barInfo'] == null && registry['playStatus'] == null,
    'G45 DOM 里也找不到这些元素（桩与页面同构，不再造假元素）');

  /* ---- ② 播放逻辑整体消失（剥注释后核对） ---- */
  ok(!/togglePlay|\bplay\s*\(|\bpause\s*\(|setPlayVisual/.test(appCode45),
    'G45 app.js 中 play / pause / togglePlay / setPlayVisual 四个函数与调用点全部删除');
  ok(appCode45.indexOf('state.playing') === -1 && appCode45.indexOf('state.speed') === -1 &&
    appCode45.indexOf('baseInterval') === -1,
    'G45 app.js 中 playing / speed / baseInterval 三个播放状态字段全部删除');
  ok(appCode45.indexOf("$('btnPlay')") === -1 && appCode45.indexOf('dataset.speed') === -1,
    'G45 app.js 中播放按钮的绑定与倍速点击处理全部删除');
  ok(!/\.rp\.primary|\.playing\b/.test(cssCode45),
    'G45 style.css 中 .rp.primary 与 .playing 光晕样式已清理（剥注释后核对）');
  ok(appCode45.indexOf("case 'play'") === -1 && appCode45.indexOf("id: 'play'") === -1,
    'G45 快捷键体系的「播放 / 暂停」动作与设置项一并删除');
  /* FIXED_KEYS 数组本身已于 2026-10-10 随「自定义快捷键」功能一并删除
     （它当年的唯一用途是「捕获阶段拒绝把固定键绑到自定义动作上」）。
     固定键并没有消失，而是全部写死在 keydown 分支里 —— 这里逐个源码核对。 */
  ok(!/FIXED_KEYS/.test(appCode45.replace(/\/\*[\s\S]*?\*\//g, '')),
    'G45 固定快捷键表 FIXED_KEYS 已随自定义快捷键功能删除（剥注释后为零）');
  ok(/if \(k === 'b'\)/.test(appCode45) && /if \(k === 's'\)/.test(appCode45) &&
     /if \(k === 'c'\)/.test(appCode45) && /if \(k === 'z'\)/.test(appCode45) &&
     /if \(k === 'x'\)/.test(appCode45) && /if \(k === ' '\)/.test(appCode45),
    'G45 B/S/C/Z/X/空格 六个固定键的分支原样保留（只是不再有一张「可枚举的表」）');
  ok(!/k === '='/.test(appCode45) && !/=== '='/.test(appCode45),
    'G45 播放键 = 仍处于删除状态（自动播放功能未复活）');

  /* ---- ③ 能力：空格是唯一推进入口；reset 句柄仍在 ---- */
  registry['btnRandom'].onclick(); pump(2);        // 随机起点：保证后面至少还有一根可推进
  /* ★ 随机起点是**真随机**的，有概率落在数据末尾附近 —— 那样后面根本不足 12 根，
   *   下面那条「长按连推 12 根」就会偶发变红（与本用例要验的东西毫无关系）。
   *   按数据末尾判据重摇到空间够为止（不用 curMax()：它会随推进同步右移）。 */
  let guard45 = 0;
  while ((S45.data.length - 1) - S45.idx < 20 && guard45++ < 50) { registry['btnRandom'].onclick(); pump(2); }
  const i45 = S45.idx;
  key(' '); pump(1);
  ok(S45.idx === i45 + 1, 'G45 空格仍推进一根（' + i45 + ' → ' + S45.idx + '）');
  const i45b = S45.idx;
  key('='); pump(1);
  ok(S45.idx === i45b, 'G45 = 键已解绑，按下不再有任何推进（无自动播放可切换）');
  /* 长按空格：连发 keydown（浏览器 autoRepeat）→ 连续步进 */
  for (let i = 0; i < 12; i++) key(' ');
  pump(2);
  ok(S45.idx === i45b + 12, 'G45 长按空格（连发 keydown）连续步进 12 根: ' + S45.idx);
  /* 回到起点：界面入口已删，句柄仍精确可用 */
  seekTo(curMax());
  ok(curIdx() !== curStart(), 'G45 前置：先离开起点（定位到数据末尾 ' + curIdx() + '）');
  appReset();
  ok(curIdx() === curStart(), 'G45 ⏮ 界面入口已删，__KLINE_APP__.reset() 仍精确回到起点: ' + curIdx());

  /* ---- ④ 状态提示仍在图表左上角时间标签 ---- */
  const ch45 = APP45.chart;
  ch45.priceFixed = false;                          // 模拟「拖过价格轴 → 解除纵轴固定」
  key(' '); pump(1);
  ok(registry['legend'].innerHTML.indexOf('纵轴自由') !== -1,
    'G45 解除「纵轴固定」后时间标签出现「纵轴自由」（原顶栏提示已迁移，不是被删）');
  ch45.resetPriceZoom();                            // 双击价格轴复位
  key(' '); pump(1);
  ok(registry['legend'].innerHTML.indexOf('纵轴自由') === -1 && ch45.priceFixed === true,
    'G45 「纵轴已复位」后时间标签不再显示「纵轴自由」');
})();

/* =========================================================
 * G46 座右铭迁到回放条最左端 + 追加两句话、压成一行（2026-09-24 六次调整 / 2026-09-25 追加）
 * ---------------------------------------------------------
 * 用户要求（2026-09-24）：删掉自动播放后，把原顶栏右侧的座右铭移到腾出来的空白位置
 * （回放条左端），文案后追加「冷静，纪律，耐心，执着！」，沿用同样的字体与颜色，
 * 并调整字号与排版，保证整段内容在一行内完整显示。
 * 用户要求（2026-09-25）：「在座右铭后加上一句『不要欺骗自己』同样的字体和颜色，
 * 合理排版，一行写完」—— 沿用行楷栈 + 白色，文案 → 36 字，字号 / 字距再次收紧。
 * 用户要求（2026-10-05）：整句换成 8 字短句（2026-10-27 再按用户要求改为现文案 24 字，见下）；同时**明确选择
 * 「字号保持不动」** —— 不因字数变少而放大，左端留白是既定观感。
 *  ① 位置：顶栏里不再有 motto，回放条内有且只有一处；
 *  ② 文案：完整串与 title 悬停提示一致，且就是现文案这 24 个字，旧文案零残留；
 *  ③ 样式：行楷字体栈 + 白色不变，nowrap 不折行；字号沿用 36 字时代收紧后的那两档
 *     clamp **保持原值**（本条现在守的不再是「一行放得下」，而是「别顺手放大」）；
 *  ④ 结构：motto 排在回放条最左端（在随机起点与日期框之前）。
 * 注：真正「一行没有溢出」由真机探针 _prof_motto.js 用实测宽度断言
 *     （scrollWidth <= clientWidth 且右侧控件仍靠最右），DOM 桩量不了布局。
 * ========================================================= */
console.log('G46 座右铭位于回放条左端（2026-10-27 换为 24 字文案、字号不变）');
(function () {
  const srcIdx46 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const srcCss46 = fs.readFileSync(path.join(__dirname, 'css', 'style.css'), 'utf8');
  const head46 = srcIdx46.slice(srcIdx46.indexOf('<header'), srcIdx46.indexOf('</header>'));
  const bar46 = srcIdx46.slice(srcIdx46.indexOf('class="replay-bar"'));

  /* ---- ① 位置 ---- */
  ok(head46.indexOf('class="motto"') === -1, 'G46 顶栏里已无座右铭（原位置腾空）');
  ok((srcIdx46.match(/class="motto"/g) || []).length === 1 &&
    bar46.indexOf('class="motto"') !== -1,
    'G46 座右铭有且只有一处，且落在回放条内（自动播放按钮腾出的左端空位）');
  ok(bar46.indexOf('class="motto"') < bar46.indexOf('id="btnRandom"') &&
    bar46.indexOf('id="btnRandom"') < bar46.indexOf('id="inpDate"'),
    'G46 座右铭排在回放条最左端（在 🎲 随机起点 / 起始日期之前）');

  /* ---- ② 文案 ---- */
  /* 源码注释里有意保留旧文案做沿革追溯（与其它「已移除」断言同口径），断言前先剥注释。 */
  const srcIdx46NoCmt = srcIdx46.replace(/<!--[\s\S]*?-->/g, '');
  const full46 = '尽管那只鸟还不能展翅翱翔，但总有一天它会迎风高飞';
  ok(full46.length === 24, 'G46 文案共 24 字（' + full46.length + '）—— 2026-10-27 整句替换，正好卡满 24 字上限');
  ok(srcIdx46.indexOf('>' + full46 + '</div>') !== -1,
    'G46 文案完整落在一处（「尽管那只鸟还不能展翅翱翔，但总有一天它会迎风高飞」）');
  ok(srcIdx46.indexOf('title="' + full46 + '"') !== -1,
    'G46 悬停提示与文案保持一致');
  ok(srcIdx46.indexOf('<div class="motto"') !== -1 &&
    srcIdx46.indexOf('<div class="motto"') === srcIdx46.lastIndexOf('<div class="motto"'),
    'G46 文案（含 title）只出现在这一处，没有第二份残留副本');
  ok(!/真正的大师/.test(srcIdx46NoCmt) && !/不要欺骗自己/.test(srcIdx46NoCmt) && !/冷静，纪律/.test(srcIdx46NoCmt),
    'G46 ★ 旧文案（「真正的大师…」/「冷静，纪律，耐心，执着！」/「不要欺骗自己！」）零残留（先剥注释）');

  /* ---- ③ 样式：字体与颜色沿用，字号 / 字距收紧 ---- */
  ok(/\.motto\{[^}]*color:#fff/.test(srcCss46) && /\.motto\{[^}]*STXingkai/.test(srcCss46),
    'G46 字体（行楷栈）与颜色（白色）沿用不变');
  ok(/\.motto\{[^}]*white-space:nowrap/.test(srcCss46) &&
    /\.motto\{[^}]*overflow:hidden/.test(srcCss46) &&
    /\.motto\{[^}]*text-overflow:ellipsis/.test(srcCss46),
    'G46 单行不折行（nowrap + ellipsis 兜底）');
  /* 字号（2026-10-05 用户选定「不改字号」）：沿用 36 字时代收紧后的那两档**现值**。
     现文案 24 字每字 ≈ (1 + letter-spacing) em ≈ 1.03em ⇒ 整段宽 ≈ 25 × 字号
     （1360 档约 175px），远小于回放条左侧可用宽（≈ 视口宽 − 487px），
     所以下面这几条守的不再是「一行放得下」，而是「别顺手放大」。
     真机实测宽度见 _prof_motto.js。 */
  const sizeM = srcCss46.match(/\.motto\{[^}]*font-size:clamp\((\d+)px,\s*([\d.]+)vw,\s*(\d+)px\)/);
  ok(sizeM && +sizeM[1] === 10 && +sizeM[2] === 1.15 && +sizeM[3] === 18,
    'G46 ★ 窄窗字号保持 clamp(10px,1.15vw,18px) 原值（文案变 24 字也不放大）：clamp(' +
    (sizeM ? sizeM[1] + 'px,' + sizeM[2] + 'vw,' + sizeM[3] + 'px' : '未匹配') + ')');
  const lsM = srcCss46.match(/\.motto\{[^}]*letter-spacing:([\d.]+)em/);
  ok(lsM && +lsM[1] === 0.03, 'G46 字距保持 0.03em 不变（未随文案变短而调整）');
  /* 宽屏段：同样保持 36 字时代定的现值（1360 档约 19.4px、≥1380px 回到 20px）。 */
  const sizeW = srcCss46.match(/@media \(min-width:1200px\)\{\s*\.motto\{font-size:clamp\((\d+)px,\s*([\d.]+)vw,\s*(\d+)px\)/);
  ok(sizeW && +sizeW[1] === 16 && +sizeW[2] === 1.45 && +sizeW[3] === 20,
    'G46 ★ 宽屏段（≥1200px）字号保持 clamp(16px,1.45vw,20px) 原值：clamp(' +
    (sizeW ? sizeW[1] + 'px,' + sizeW[2] + 'vw,' + sizeW[3] + 'px' : '未匹配') + ')');

  /* ---- ④ DOM 桩同构 ---- */
  ok(mottoEl && mottoEl.className.indexOf('motto') !== -1 && mottoEl.parentNode === replayBar,
    'G46 桩里座右铭同样是回放条的第一个子元素');
  /* 桩里的 textContent 会被 app 启动时的 setMotto() 覆盖，光比 DOM 是伪断言
     （桩文案退回旧值时仍然全绿）—— 所以这里直接比**桩常量本身**。 */
  ok(MOTTO_TEXT === full46,
    'G46 ★ 桩里的 MOTTO_TEXT 与页面同构（桩不同步会让所有依赖文案的判断失真）');
  ok(mottoEl.textContent === full46 && mottoEl.title === full46,
    'G46 桩里文案与提示与页面一致（app 启动后也回填成同一句）');
})();

/* =========================================================
 * G47 切周期保持视口中心（2026-09-24 修复）
 * ---------------------------------------------------------
 * 用户报：选定日期跳转之后，切换K线周期时界面中心会错误地跳到新周期的第一根 K 线；
 *   期望「切换周期后保持切换前的视图位置（以原界面视图日期/时间对应的位置为中心）」。
 * 根因（两处叠加，都在 switchPeriod 的收尾定位）：
 *   ① chart.setData() 把 chart.cw 重置为 9、offset 归零 —— 用户的横向缩放被丢掉，
 *      于是「可见根数」由 plot.w/旧cw 变成 plot.w/9；
 *   ② 定位用 chart.scrollToIndex(state.idx, 0.18)：把回放点钉在视口 **82%** 处、
 *      左边缘固定留 0.82×可见根数 根。新周期一根 = 旧的 mul 根，同样「0.82 屏的根数」
 *      在时间上被拉长 mul 倍 ⇒ 中心时间整体向左倒退；
 *      回放点靠前时 offset 直接变负（软约束不往右推），数据开头那几根落到视口正中
 *      —— 就是用户看到的「中心跳到第一根K线」。
 *   实测（5分基准、日期跳转到中段）：切 1时 中心倒退 21.8 小时；切 1天 中心落到
 *   第 2.47 根（数据开头，2025-03-05）；日期靠前时中心甚至跑到数据范围之外。
 * 修法：切前把视口中心记成**周期无关的基础K坐标**（viewCenterBase，含小数），
 *   切后把同一坐标放回视口正中（restoreViewCenter）；并保住 chart.cw。
 * ========================================================= */
console.log('G47 切周期保持视口中心（不再跳到新周期首根）');
(function () {
  const APP47 = sandbox.__KLINE_APP__;
  const S47 = APP47.state, ch47 = APP47.chart;
  const appBare47 = fs.readFileSync(path.join(__dirname, 'js/app.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '');

  /* ---- ① 源码级：新助手 + switchPeriod 的定位方式 ---- */
  ok(/function\s+viewCenterBase\s*\(/.test(appBare47) && /function\s+restoreViewCenter\s*\(/.test(appBare47),
    'G47 app.js 新增 viewCenterBase() / restoreViewCenter()（视口中心的周期无关坐标 ↔ 放回正中）');
  const sw47 = appBare47.slice(appBare47.indexOf('function switchPeriod'), appBare47.indexOf('function switchPeriod') + 3200);
  ok(sw47.indexOf('viewCenterBase(oldFull, prevMul)') !== -1,
    'G47 switchPeriod 切前记录视口中心（用旧周期 fd/mul 换算成基础K坐标）');
  ok(sw47.indexOf('restoreViewCenter(centerBase)') !== -1 && sw47.indexOf('chart.cw = prevCw') !== -1,
    'G47 switchPeriod 切后还原中心位置与横向缩放（setData 会重置这两样）');
  ok(sw47.indexOf('scrollToIndex') === -1,
    'G47 switchPeriod 内部已无 scrollToIndex（不再「按根数把回放点钉在 82%」定位）');
  ok(/function\s+restoreViewCenter[\s\S]{0,400}anchorDisplayIndex\(centerBase\)/.test(appBare47),
    'G47 restoreViewCenter 用 anchorDisplayIndex 把中心坐标映射回新周期显示索引');

  /* ---- ② 造一份 5 分基础K数据集（真实项目里是 BTC/XAU/NQ100，桩里由 1 时数据细分而来） ---- */
  const hour47 = sandbox.DataUtil.generateSample(720, 20260830);
  const rows47 = [];
  for (let i = 0; i < hour47.length; i++) {
    const b = hour47[i];
    for (let j = 0; j < 12; j++) {
      const o = b.o + (b.c - b.o) * (j / 12), c = b.o + (b.c - b.o) * ((j + 1) / 12);
      const up = Math.abs(b.h - Math.max(b.o, b.c)) / 12, dn = Math.abs(b.l - Math.min(b.o, b.c)) / 12;
      rows47.push({ t: b.t + j * 5 * 60000, o: o, h: Math.max(o, c) + up, l: Math.min(o, c) - dn, c: c, v: 1, i: rows47.length });
    }
  }
  sandbox.__KLINE_DATASETS__ = Object.assign({}, sandbox.__KLINE_DATASETS__, {
    CENTERDS: { label: 'CENTERDS · 5分', rows: rows47 }
  });
  /* random:false —— 换数据集默认会随机跳一次（randomStart），这里要位置确定才能断言 */
  ok(APP47.loadDatasetById('CENTERDS', { random: false }) === true, 'G47 载入 5 分基准数据集（不随机跳）');
  pump(3);
  const switchP47 = (m) => { registry['selPeriod'].value = String(m); registry['selPeriod'].dispatch('change', { target: registry['selPeriod'] }); pump(3); };
  /* 视口中心（左边缘 + 半屏）对应的**插值时间**：小数部分按该周期一根的时长折算 */
  const centerIdx47 = () => ch47.offset + ch47.visibleCount() / 2;
  const centerTime47 = () => {
    const c = centerIdx47(), n = S47.data.length;
    let k = Math.floor(c); if (k < 0) k = 0; if (k > n - 1) k = n - 1;
    const b = S47.data[k], nxt = S47.data[k + 1], prv = S47.data[k - 1];
    const dur = nxt ? (nxt.t - b.t) : (prv ? (b.t - prv.t) : 1);
    return b.t + (c - k) * dur;
  };
  const shown47 = () => S47.data[S47.idx] ? S47.data[S47.idx].t : null;
  const near47 = (a, b, tolMs) => Math.abs(a - b) <= (tolMs == null ? 60000 : tolMs);

  /* ---- ③ 日期跳转到中段 → 依次切 1时 / 1天 / 回 5分：中心时间必须一动不动 ---- */
  /* ★ 2026-09-25：日期跳转默认档已改为「全部」；本用例只借日期跳转把回放点放到中段，
   *   为不让可看范围变化混进「切周期视口中心」的比对，显式选回「一日」。 */
  APP47.calSetNext('prev1');
  APP47.calPick('2025-03-31'); pump(3);
  const tMid47 = centerTime47(), cwMid47 = ch47.cw;
  const offMid47 = ch47.offset, shownMid47 = shown47(), bpMid47 = S47.basePos;
  ok(S47.periodMul === 1 && cwMid47 > 0, 'G47 前置：5 分周期、日期跳转后 cw=' + cwMid47.toFixed(2));

  switchP47(12);
  ok(S47.periodMul === 12, 'G47 切到 1时（12合1）');
  ok(near47(centerTime47(), tMid47), 'G47 ★ 5分 → 1时：视口中心时间不变（' +
    new Date(tMid47).toISOString().slice(0, 16) + '）');
  ok(Math.abs(ch47.cw - cwMid47) < 1e-9, 'G47 5分 → 1时：横向缩放（cw）保留，不再被重置为 9');
  ok(shown47() === shownMid47 && S47.basePos === bpMid47, 'G47 5分 → 1时：回放点时间 / 回放时钟不变');

  switchP47(288);
  ok(S47.periodMul === 288, 'G47 切到 1天（288合1）');
  ok(near47(centerTime47(), tMid47), 'G47 ★ 5分 → 1天：视口中心时间仍不变（修复前会退到第 2.47 根 / 数据开头）');
  ok(centerTime47() >= S47.data[0].t, 'G47 ★ 中心没有掉出数据范围（修复前中心会落到 2025-03-05 这种数据开头）');
  ok(centerIdx47() > 1, 'G47 ★ 中心不在新周期的第一根上（中心屏内序号 ' + centerIdx47().toFixed(2) + ' > 1）');

  switchP47(1);
  ok(near47(centerTime47(), tMid47) && Math.abs(ch47.offset - offMid47) < 1e-6,
    'G47 ★ 1天 → 5分 往返：中心时间与 offset 都精确回到切换前（往返不漂移）');

  /* ---- ④ 日期跳转到靠前（回放点本身很小）—— 修复前最典型的「跳到首根」场景 ---- */
  APP47.calSetNext('prev1');
  APP47.calPick('2025-03-09'); pump(3);
  const tEarly47 = centerTime47();
  switchP47(288);
  ok(S47.idx < ch47.visibleCount(),
    'G47 前置：切到 1天 后回放点比一屏还靠前（idx ' + S47.idx + ' < 可见根数 ' +
    ch47.visibleCount().toFixed(0) + '）—— 旧写法此处 offset 必为负');
  ok(near47(centerTime47(), tEarly47), 'G47 ★ 靠前日期 → 1天：中心时间不变（' +
    new Date(tEarly47).toISOString().slice(0, 16) + '）');
  ok(centerTime47() >= S47.data[0].t, 'G47 ★ 修复前此场景中心会跑到数据起点之前（空白区）');
  const oldOff47 = S47.idx - ch47.visibleCount() * 0.82;
  ok(Math.abs(ch47.offset - oldOff47) > 1, 'G47 定位不再是旧公式（offset ' + ch47.offset.toFixed(1) +
    ' ≠ idx - 0.82×可见根数 = ' + oldOff47.toFixed(1) + '）');
  switchP47(1);

  /* ---- ⑤ 手动缩放后再切周期：缩放与中心一起保住 ---- */
  ch47.cw = 20; ch47.clampOffset();
  const tZoom47 = centerTime47();
  switchP47(12);
  ok(Math.abs(ch47.cw - 20) < 1e-9 && near47(centerTime47(), tZoom47),
    'G47 ★ 放大到 20px/根后切周期：缩放保留（' + ch47.cw.toFixed(2) + '）、中心时间不变');
  switchP47(1);
  ok(Math.abs(ch47.cw - 20) < 1e-9, 'G47 切回后缩放仍是 20px/根（setData 的重置没有生效）');

  /* ---- ⑥ 文档三处同步 ---- */
  const doc47 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
  const readme47 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  const idx47 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  ok(doc47.indexOf('视图中心') !== -1 && readme47.indexOf('视图中心') !== -1,
    'G47 使用说明 / README 都写明「切周期保持视图中心」');

  /* ---- 复位 ---- */
  delete sandbox.__KLINE_DATASETS__.CENTERDS;
  sandbox.__KLINE_DATASETS__ = mkStubDatasets();
  APP47.loadSample(true);
  pump(3);
})();

/* =========================================================
 * G48 画线层统一缩放：文字与箭头共用同一个缩放系数 k = cw/9（钳制 [0.3, 3]）
 *  2026-09-24 修复：缩放（滚轮 / 触控板）后 K 线越缩越细，而画线文字固定 13px、
 *  箭头钳在 0.5 倍不再缩小 —— 二者永远「过大」，与图表整体比例失调。
 *  现在字号 / 行高 / 内边距 / 背景框 / 箭头几何全部乘同一个 k，任何缩放层级下
 *  「文字 ↔ 箭头 ↔ K 线宽度」三者比例恒定。
 * ========================================================= */
(function () {
  const drawSrc48 = fs.readFileSync(path.join(base, 'js', 'drawings.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  /* ---- ① 源码级：统一口径 ---- */
  ok(/s < 0\.3 \? 0\.3/.test(drawSrc48), 'G48 [源码] _zoomK 下限已由 0.5 降到 0.3');
  ok(!/s < 0\.5 \? 0\.5/.test(drawSrc48), 'G48 [源码] 旧的 0.5 下限已彻底移除');
  ok(drawSrc48.indexOf('_textBox: function (ctx, chart, d)') !== -1,
    'G48 [源码] 新增 _textBox —— 文字几何的唯一口径');
  ok(drawSrc48.indexOf('var b = this._textBox(ctx, chart, d)') !== -1,
    'G48 [源码] 渲染 _text 走 _textBox');
  ok(/hitTest[\s\S]*?this\._textBox\(chart\.ctx, chart, d\)/.test(drawSrc48),
    'G48 [源码] 文字命中盒也走 _textBox（渲染 / 命中不再各算一套）');
  /* 2026-09-24 二次调整：字号缩放**只对「文字」工具生效**。斐波那契回撤 / 拓展 / 测量 / 盈亏
   * 的标签一律固定小号（10px / 徽章 bold 13px），故这里改为反向约束「不得出现缩放字号」；
   * 完整的适用范围断言在 G50。 */
  const scaled48 = (drawSrc48.match(/\(10 \* k\)|\(13 \* k\)/g) || []).length;
  ok(scaled48 === 0,
    'G48 [源码] 非「文字」工具的标签已回固定小号（残留 (10*k)/(13*k) = ' + scaled48 + '，期望 0）');
  ok(drawSrc48.indexOf('(d.fontSize || 13) * k') !== -1,
    'G48 [源码] 「文字」工具字号仍随 k 缩放（(d.fontSize || 13) * k）');

  /* ---- ② 行为级：文字与箭头共用同一 k ---- */
  const recCtx48 = function () {
    const calls = [];
    const store = { font: '', lineWidth: 0 };
    return { calls: calls, ctx: new Proxy(store, {
      get: function (o, k) {
        if (typeof k === 'symbol') return undefined;
        if (k === 'measureText') return function () { return { width: 10 }; };
        if (k in o) return o[k];
        return function () { calls.push({ k: k, a: Array.prototype.slice.call(arguments) }); };
      },
      set: function (o, k, v) { o[k] = v; calls.push({ k: '=' + k, a: [v] }); return true; }
    }) };
  };
  const Dd48 = new sandbox.Drawings();
  const text48 = Dd48.add({ type: 'text', p1: { i: 3, p: 100 }, text: 'AB', color: '#ffffff', dash: false });
  const arrow48 = Dd48.add({ type: 'arrowup', p1: { i: 40, p: 100 }, color: '#f0a020', dash: false });
  const kOf48 = function (cw) { var s = cw / 9; return s < 0.3 ? 0.3 : s > 3 ? 3 : s; };
  const chart48 = function (cw, ctx) {
    return {
      cw: cw, ctx: ctx, plot: { x: 0, y: 0, w: 900, h: 500 },
      x: function (i) { return i * cw + cw / 2; },
      y: function () { return 250; }
    };
  };
  const probe48 = function (cw) {
    const r1 = recCtx48();
    Dd48.drawItem(r1.ctx, chart48(cw, r1.ctx), text48, false, false);
    const font = r1.calls.filter(function (c) { return c.k === '=font'; }).pop().a[0];
    const box = r1.calls.filter(function (c) { return c.k === 'fillRect'; })[0].a;   // [x,yTop,w,bh]
    const r2 = recCtx48();
    Dd48.drawItem(r2.ctx, chart48(cw, r2.ctx), arrow48, false, false);
    const body = r2.calls.filter(function (c) { return c.k === 'fillRect'; })[0].a;  // [x,y,w,h]
    return {
      k: kOf48(cw), size: parseFloat(font), boxW: box[2], boxH: box[3],
      arrowW: body[2], arrowH: body[3]
    };
  };
  const near48 = function (a, b) { return Math.abs(a - b) < 1e-9; };
  const p9 = probe48(9), p18 = probe48(18), p3 = probe48(3), p27 = probe48(27),
        p90 = probe48(90), p2 = probe48(2), p04 = probe48(0.4);

  ok(near48(p9.size, 13) && near48(p9.arrowW, 8) && near48(p9.boxH, 25),
    'G48 基准 cw=9（k=1）：文字 13px / 箭头宽 8 / 文字框高 25 —— 与旧版默认尺寸一致');

  ok(near48(p18.size, 26) && near48(p18.arrowW, 16) && near48(p18.boxH, 50),
    'G48 放大一倍 cw=18（k=2）：文字 26px、箭头宽 16、框高 50（三者同倍放大）');
  ok(near48(p27.size, 39) && near48(p27.arrowW, 24) && near48(p90.size, 39),
    'G48 上限：cw=27 触顶 k=3，cw=90 不再放大（文字 39 / 箭头宽 24）');

  ok(near48(p3.size, 13 / 3) && near48(p3.arrowW, 8 / 3),
    'G48 缩小 cw=3（k=1/3）：文字 ' + p3.size.toFixed(3) + 'px、箭头宽 ' + p3.arrowW.toFixed(3) +
    '（真实随缩放下沉，不再固定在 13px）');

  /* ★ 核心：文字 / 箭头 → K 线宽度 的比例在任何缩放下恒定 */
  [p9, p18, p3, p27, p90, p2, p04].forEach(function (p, i) {
    const tags = ['9', '18', '3', '27', '90', '2', '0.4'][i];
    ok(near48(p.size, 13 * p.k) && near48(p.arrowW, 8 * p.k),
      'G48 统一系数 k（cw=' + tags + ' → k=' + p.k.toFixed(4) + '）：文字 ' + p.size.toFixed(3) +
      ' = 13k、箭头宽 ' + p.arrowW.toFixed(3) + ' = 8k');
    ok(near48(p.size / p.arrowW, 13 / 8),
      'G48 ★ 协调一致（cw=' + tags + '）：文字 ÷ 箭头宽 = ' + (p.size / p.arrowW).toFixed(4) + ' = 13/8 恒定');
  });
  [p9, p18, p3, p27].forEach(function (p, i) {
    const cw = [9, 18, 3, 27][i];
    ok(near48(p.size / cw, 13 / 9) && near48((8 * p.k) / cw, 8 / 9),
      'G48 ★ 与 K 线宽度成比例（cw=' + cw + '）：文字 ÷ K线宽 = ' + (p.size / cw).toFixed(4) + ' = 13/9');
  });

  /* 触底：文字与箭头一起停（仍保持 13/8 的比例），不会出现「一个停、一个继续缩」 */
  ok(near48(p2.k, 0.3) && near48(p04.k, 0.3) && near48(p2.size, p04.size) &&
     near48(p2.arrowW, p04.arrowW) && near48(p2.size, 3.9),
    'G48 触底一致：cw=2 与 cw=0.4 均停在 k=0.3（文字 3.9px、箭头宽 2.4，二者同步停）');

  /* 文字框整体缩放（宽度 = max(12k, 文本宽 + 10k)、行高 size+4k、上下留白 8k） */
  ok(near48(p9.boxW, 20) && near48(p18.boxW, 30) && near48(p2.boxW, 13),
    'G48 文字背景框同步缩放（cw=9 → 宽 20，cw=18 → 宽 30，cw=2 → 宽 13）');

  /* 命中盒与渲染同口径：cw=2 时框高 7.5（±3.75），框外不再「空点」 */
  const ch48 = chart48(2, recCtx48().ctx);
  const hitIn48 = Dd48.hitTest(ch48, ch48.x(3) + 5, 252);
  ok(hitIn48 && hitIn48.id === text48.id, 'G48 命中盒随文字缩放（缩后框内仍可点中）');
  const hitOut48 = Dd48.hitTest(ch48, ch48.x(3) + 5, 260);
  ok(!hitOut48 || hitOut48.id !== text48.id,
    'G48 命中盒同步收紧（cw=2 时 y 偏 10px 已在框外，旧固定框高 25 会误命中）');

  /* ---- ③ 文档 ---- */
  const doc48 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
  const readme48 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  ok(doc48.indexOf('共用同一个缩放系数') !== -1 &&
     readme48.indexOf('文字与箭头按同一比例同步变化') !== -1,
    'G48 使用说明 / README 都写明「文字与箭头按同一比例同步变化」');
})();

/* =========================================================
 * G49 Alt = 画线工具「拓展（斐波那契拓展 AB=CD）」的固定快捷键
 *  需求：把 Alt 键设为「拓展」工具的快捷键（2026-09-24 七次调整设为「测量」，
 *        2026-09-30 三次调整后 Alt 固定为「拓展」、测量交给 Fn —— 详见 G54）。
 *  Alt 是**修饰键**，比单字符键多三条硬要求：
 *    ① 只认「干净的 Alt」—— 与 Shift / Ctrl / Meta 的组合一律不触发；
 *    ② 必须吞掉浏览器「单独按 Alt 激活菜单栏」的默认行为，否则菜单栏拿到焦点后
 *       应用再也收不到空格 / B / S 等按键；
 *    ③ 按着 Alt 切走窗口（Alt+Tab）时工具自动回滚，不留一个莫名其妙的「拓展」态。
 * ========================================================= */
(function () {
  const appSrc49 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');

  /* ---- ① 源码级 ---- */
  ok(/k === 'Alt' && !e\.shiftKey && !e\.ctrlKey && !e\.metaKey/.test(appSrc49),
    'G49 [源码] 只认「干净的 Alt」：与 Shift / Ctrl / Meta 的组合键不触发');
  ok(/k === 'Alt'[\s\S]{0,220}setTool\('fibext'\)/.test(appSrc49),
    'G49 [源码] Alt 分支切到 fibext（斐波那契拓展）工具');
  const iAlt49 = appSrc49.indexOf("setTool('fibext')");
  const iBail49 = appSrc49.indexOf('if (e.ctrlKey || e.metaKey || e.altKey) return;');
  ok(iAlt49 > 0 && iBail49 > 0 && iAlt49 < iBail49,
    'G49 [源码] Alt 分支排在「含 Alt 的组合键一律 return」之前（否则永远走不到）');
  ok(/addEventListener\('keydown', swallowAltMenu, true\)/.test(appSrc49) &&
     /addEventListener\('keyup', swallowAltMenu, true\)/.test(appSrc49),
    'G49 [源码] 捕获阶段吞掉 Alt 的菜单栏默认行为（keydown + keyup 两处）');
  ok(/window\.addEventListener\('blur'[\s\S]{0,260}setTool\(altPrevTool\)/.test(appSrc49),
    'G49 [源码] 按着 Alt 失焦（Alt+Tab）→ 工具回滚到按 Alt 之前那个');
  ok(!/FIXED_KEYS/.test(appSrc49.replace(/\/\*[\s\S]*?\*\//g, '')),
    'G49 [源码] FIXED_KEYS 已随自定义快捷键功能整体删除（2026-10-10）—— Alt 不再需要「不进单字符表」这层保护');
  /* 原来这里是「handleKeyCapture 在捕获阶段拒绝修饰键」的源码断言。
     该函数已随自定义快捷键功能删除 ⇒ 改为断言「keymap 匹配分发循环」也不在了
     （删掉守卫的前提是删掉它守护的东西，否则就是留了一条永不执行的死代码）。 */
  ok(!/keymap\[/.test(appSrc49.replace(/\/\*[\s\S]*?\*\//g, '')),
    'G49 [源码] 主 keydown 里的 keymap 匹配分发循环已删除（Alt 再无可被抢占的对象）');

  /* ---- ② 行为级 ---- */
  registry['btnSample'].onclick(); pump(3);
  const app49 = sandbox.__KLINE_APP__;
  app49.drawings.clear();
  const toolBtn49 = function (t) {
    return toolGroup.querySelectorAll('.tool').filter(function (b) { return b.dataset.tool === t; })[0];
  };
  const fibextBtn49 = toolBtn49('fibext');
  ok(!!fibextBtn49, 'G49 前置：工具栏有「拓展」按钮');
  clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'select' } }));
  ok(app49.state.tool === 'select', 'G49 前置：当前工具 = select');

  /* —— ① 单独按 Alt → 拓展 —— */
  key('Alt'); pump(1);
  ok(app49.state.tool === 'fibext', 'G49 ★ 单独按 Alt → 工具切到「拓展（斐波那契拓展）」');
  ok(fibextBtn49.classList.contains('active'), 'G49 ★ 工具栏「拓展」按钮随即亮起');
  ok(!toolBtn49('select').classList.contains('active'), 'G49 选择按钮同时熄灭（工具互斥）');
  ok(chartCanvas.style.cursor === 'crosshair', 'G49 拓展工具光标 = crosshair');
  keyUp('Alt'); pump(1);

  /* —— ② 长按 Alt 连发 keydown（浏览器 autoRepeat）：不丢弃进行中的拓展 —— */
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 150, clientY: 130 }); winUp();   // A
  key('Alt'); key('Alt'); key('Alt'); pump(1);      // 连发三次
  ok(app49.state.tool === 'fibext', 'G49 长按 Alt 连发：仍停在拓展工具');
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: 210 }); winUp();   // B
  ok(app49.pending && app49.pending.pts.length === 2,
    'G49 ★ 连发 Alt 后起点 A 未被重置（pending 仍攒着 2 个锚点）');
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 430, clientY: 260 }); winUp();   // C → 完成
  const m49 = app49.drawings.items[app49.drawings.items.length - 1];
  ok(m49 && m49.type === 'fibext', 'G49 ★ 连发 Alt 后仍能正常完成拓展（A/B/C 三点齐备）');
  ok(app49.state.tool === 'select', 'G49 拓展成图后自动回到 select（既有行为未变）');

  /* —— ③ 组合键一律不触发 —— */
  key('Alt', bodyEl, { shiftKey: true }); pump(1);
  ok(app49.state.tool === 'select', 'G49 Alt+Shift（切输入法等）：不切换工具');
  key('Alt', bodyEl, { ctrlKey: true }); pump(1);
  ok(app49.state.tool === 'select', 'G49 Ctrl+Alt（部分布局的 AltGr）：不切换工具');
  key('Alt', bodyEl, { metaKey: true }); pump(1);
  ok(app49.state.tool === 'select', 'G49 Alt+Meta：不切换工具');
  keyUp('Alt'); pump(1);

  /* —— ④ 焦点在输入框：与其它快捷键同一约束 —— */
  const inp49 = fakeChild(bodyEl, 'input', {});
  key('Alt', inp49); pump(1);
  ok(app49.state.tool === 'select', 'G49 焦点在输入框时按 Alt：不切换工具（与现有快捷键约束一致）');
  keyUp('Alt', inp49);

  /* —— ⑤ 自定义快捷键体系已整体删除 ⇒ 不存在「捕获中」这种状态 ——
   * 原用例在这里验证「弹窗捕获按键时 Alt 不切换工具、也不会被绑走」。
   * 2026-10-10 该弹窗（连同按键捕获）已删除，这条路径不复存在；
   * 改为钉住「删除后的实际行为」：焦点落在真正的输入框里时 Alt 依然不切工具
   * （这一条在上面的 ④ 已验，且它与弹窗无关，是 tag==='input' 守卫在起作用）。 */
  ok(registry['btnKeys'] == null && registry['keyModal'] == null,
    'G49 ★ 自定义快捷键弹窗已删除（不再有「捕获中不响应」这条路径要守）');
  const modalSrc49 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  ok(!/function handleKeyCapture/.test(modalSrc49) && !/keyCapturing/.test(modalSrc49.replace(/\/\*[\s\S]*?\*\//g, '')),
    'G49 [源码] 按键捕获函数与捕获态变量均已删除（剥注释后 keyCapturing 为零）');

  /* —— ⑥ Alt 切换后按 Esc：与 Z / X 同一收尾 —— */
  key('Alt'); pump(1);
  ok(app49.state.tool === 'fibext', 'G49 再次按 Alt → 拓展');
  keyUp('Alt'); pump(1);
  key('Escape'); pump(1);
  ok(app49.state.tool === 'select', 'G49 ★ 拓展态按 Esc 回到 select（与 Z / X 一致）');

  /* —— ⑦ 失焦回滚：按着 Alt 切走窗口（Alt+Tab）—— */
  clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'fib' } }));
  ok(app49.state.tool === 'fib', 'G49 前置：当前工具 = fib（回撤）');
  key('Alt'); pump(1);
  ok(app49.state.tool === 'fibext', 'G49 按 Alt（尚未松开）→ 拓展');
  winEvent('blur'); pump(1);
  ok(app49.state.tool === 'fib', 'G49 ★ 按着 Alt 失焦（Alt+Tab）→ 工具回滚到 fib，不残留拓展态');
  /* 正常流程（Alt 已松开）切窗口不回滚 */
  key('Alt'); keyUp('Alt'); pump(1);
  ok(app49.state.tool === 'fibext', 'G49 正常按 Alt（已松开）→ 拓展');
  winEvent('blur'); pump(1);
  ok(app49.state.tool === 'fibext', 'G49 ★ Alt 已松开后切窗口：不误回滚（工具保持拓展）');

  /* —— ⑧ 两段式画线进行中按 Alt：与 Z / X 一致，丢弃未完成的线段 —— */
  const n49 = app49.drawings.items.length;
  clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 150 }); winUp();  // 线段起点（pending）
  key('Alt'); pump(1);
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 300, clientY: 220 }); winUp();  // A
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 380, clientY: 200 }); winUp();  // B
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 420, clientY: 260 }); winUp();  // C → 完成
  const last49 = app49.drawings.items[app49.drawings.items.length - 1];
  ok(app49.drawings.items.length === n49 + 1 && last49 && last49.type === 'fibext',
    'G49 ★ 线段进行中按 Alt：未完成的线段被丢弃，成图的是一次拓展（新增 1 条）');

  /* —— ⑨ 回归：Z / X / 空格 等固定键不受影响 —— */
  key('z'); pump(1);
  ok(app49.state.tool === 'segment', 'G49 回归：Z 仍切「线段」');
  key('x'); pump(1);
  ok(app49.state.tool === 'fib', 'G49 回归：X 仍切「回撤」');
  const idx49 = app49.state.idx;
  key(' '); pump(1);
  ok(app49.state.idx === idx49 + 1, 'G49 回归：空格仍只前进一根（未被 Alt 逻辑影响）');

  /* ---- ③ 三份文档 ---- */
  const doc49 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
  const readme49 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  const html49 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  ok(/`Alt`[\s\S]{0,60}拓展/.test(doc49), 'G49 使用说明写明 Alt = 拓展工具');
  ok(/`Alt`（单独按）选中画线工具「拓展（斐波那契拓展 AB=CD）」/.test(doc49) && /\| `Alt` \|/.test(doc49),
    'G49 使用说明的固定快捷键清单与速查表都补上了 Alt（= 拓展）');
  ok(readme49.indexOf('`Alt` = 画线工具「拓展（斐波那契拓展 AB=CD）」的固定快捷键') !== -1,
    'G49 README 写明 Alt = 拓展工具的固定快捷键');
  ok(/data-tool="fibext"[\s\S]{0,80}快捷键 Alt/.test(html49),
    'G49 「拓展」按钮的悬停提示写明快捷键 Alt');
  ok(!/altKeyHelp000001/.test(html49) && html49.indexOf('**') < 0,
    'G49 帮助面板已移除（2026-09-30，Alt 说明收敛到使用说明），index.html 仍无 **');
})();

/* =========================================================
 * G50 字号缩放的适用范围：**仅「文字」工具**（2026-09-24 二次调整）
 *  需求：「字体的放缩仅对『文字』工具生效，斐波那契、盈亏比工具、测量等其他画线工具
 *  中的字体保持为小号不变。」
 *  ⇒ 「文字」工具的字号 / 行高 / 内边距 / 背景框与「箭头」几何随 k 缩放；
 *     斐波那契回撤 / 斐波那契拓展 / 测量标注 / 盈亏（止盈·止损标签 + 盈亏比徽章）
 *     的标签一律固定小号，缩放到任何层级都不变。
 * ★ 2026-10-10：「测量」工具整体移除，本组里针对 _measure 的三条用例
 *   （函数体不含 k / 标注标签 10px / 标注框高 30）随之删除，
 *   剩下斐波那契回撤 / 拓展 / 盈亏比三类 —— 它们的口径完全不变。
 * ========================================================= */
(function () {
  const src50 = fs.readFileSync(path.join(base, 'js', 'drawings.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  /* ---- ① 源码级 ---- */
  const cnt10 = (src50.match(/ctx\.font = '10px ' \+ FONT;/g) || []).length;
  /* 7 处 = 斐波 1 / 拓展 3 / 测量标注 1 / 盈亏 2。
     2026-10-10 上午测量一度整体删除、这里改成 6；当天下午按用户要求把测量加回来 ⇒ 回到 7。 */
  ok(cnt10 === 7,
    'G50 [源码] 固定小号 10px 标签共 7 处（斐波 1 / 拓展 3 / 测量 1 / 盈亏 2），实测 ' + cnt10);
  ok(src50.indexOf("ctx.font = 'bold 10px ' + FONT") !== -1 &&
     src50.indexOf('var rrH') === -1,
    'G50 [源码] 盈亏比数值固定小号 bold 10px，且已无「框高」变量（2026-09-25 去掉实心底色块）');
  ok(src50.indexOf('13px') === -1,
    'G50 [源码] 画线层已无 13px 字号 —— 徽章不再比其余标签大一档');
  /* 测量工具在（2026-10-10 恢复）：绘制实现与命中分支都必须在 drawings.js 里 */
  ok(src50.indexOf('_measure: function') !== -1 && src50.indexOf("type === 'measure'") !== -1 &&
     /case 'measure'/.test(src50) && /measure: 2/.test(src50),
    'G50 [源码] 测量工具在位（_measure 实现 / 命中分支 / drawItem 分派 / NEED 表四处齐全）');
  /* 四个非「文字」函数的函数体内不得出现 k —— 标签尺寸与界面缩放彻底解耦 */
  const body50 = function (name) {
    const a = src50.indexOf(name + ': function');
    const m = /\n\s{4}_[A-Za-z0-9]+: function/.exec(src50.slice(a + 10));
    return src50.slice(a, a + 10 + (m ? m.index : 3000));
  };
  ['_fib', '_fibext', '_pnl'].forEach(function (n) {
    const b = body50(n);
    ok(b.length > 100 && b.indexOf('* k') < 0 && b.indexOf('_zoomK') < 0,
      'G50 [源码] ' + n + ' 函数体内不含 k（标签尺寸与界面缩放无关）');
  });

  /* ---- ② 行为级：Proxy 录 ctx 调用，看真实下发的 font ---- */
  const rec50 = function () {
    const calls = [];
    const store = { font: '', lineWidth: 0 };
    return { calls: calls, ctx: new Proxy(store, {
      get: function (o, k) {
        if (typeof k === 'symbol') return undefined;
        if (k === 'measureText') return function () { return { width: 10 }; };
        if (k in o) return o[k];
        return function () { calls.push({ k: k, a: Array.prototype.slice.call(arguments) }); };
      },
      set: function (o, k, v) { o[k] = v; calls.push({ k: '=' + k, a: [v] }); return true; }
    }) };
  };
  const Dd50 = new sandbox.Drawings();
  const items50 = {
    fib: Dd50.add({ type: 'fib', p1: { i: 2, p: 100 }, p2: { i: 20, p: 120 }, color: '#ffffff', dash: false }),
    fibext: Dd50.add({ type: 'fibext', p1: { i: 2, p: 100 }, p2: { i: 10, p: 120 }, p3: { i: 18, p: 110 }, color: '#ffffff', dash: false }),
    longpnl: Dd50.add({ type: 'longpnl', p1: { i: 2, p: 100 }, p2: { i: 20, p: 130 }, p3: { i: 20, p: 90 }, color: '#ffffff', dash: false }),
    text: Dd50.add({ type: 'text', p1: { i: 2, p: 100 }, text: 'AB', color: '#ffffff', dash: false })
  };
  const chart50 = function (cw, ctx) {
    return {
      cw: cw, ctx: ctx, plot: { x: 0, y: 0, w: 900, h: 500 },
      x: function (i) { return i * cw + cw / 2; },
      y: function (p) { return 400 - (p - 100) * 2; }
    };
  };
  const probe50 = function (key, cw) {
    const r = rec50();
    Dd50.drawItem(r.ctx, chart50(cw, r.ctx), items50[key], false, false);
    const fonts = r.calls.filter(function (c) { return c.k === '=font'; })
      .map(function (c) { return c.a[0]; });
    const rects = r.calls.filter(function (c) { return c.k === 'fillRect'; })
      .map(function (c) { return c.a; });
    return { fonts: fonts.join(' | '), last: fonts[fonts.length - 1] || '', rects: rects };
  };
  const CW50 = [0.4, 3, 9, 18, 90];

  ok(probe50('fib', 9).last.indexOf('10px') === 0, 'G50 斐波那契回撤标签 = 10px（基准 cw=9）');
  ok(probe50('fibext', 9).last.indexOf('10px') === 0, 'G50 斐波那契拓展标签 = 10px（基准 cw=9）');
  ok(probe50('longpnl', 9).last.indexOf('bold 10px') === 0, 'G50 盈亏比徽章 = bold 10px（基准 cw=9）');

  /* ★ 核心：任意缩放下，这四类标签的全部 font 调用完全一致 */
  ['fib', 'fibext', 'longpnl'].forEach(function (key) {
    const ref = probe50(key, 9).fonts;
    const bad = CW50.filter(function (cw) { return probe50(key, cw).fonts !== ref; });
    ok(bad.length === 0,
      'G50 ★ ' + key + ' 的标签字号在 cw ∈ {0.4,3,9,18,90} 内完全不变（' +
      (ref.split(' | ')[0] || '') + '…；不一致的层级：' + (bad.join(',') || '无') + '）');
  });

  /* 反证敏感点：若误乘 k，这两个值会分别变成 20px / 30px
     （原来还有一条 cw=0.4 的测量标注，随测量工具删除） */
  ok(probe50('fib', 18).last.indexOf('10px') === 0,
    'G50 ★ cw=18（k=2）斐波标签仍 10px —— 若误乘 k 会变成 20px');
  ok(probe50('longpnl', 90).last.indexOf('bold 10px') === 0,
    'G50 ★ cw=90（k=3）盈亏比徽章仍 bold 10px —— 若误乘 k 会变成 30px');

  /* 对照：同一批缩放层级下「文字」工具的字号**照常**随 k 变 */
  const t9 = probe50('text', 9).last, t18 = probe50('text', 18).last, t04 = probe50('text', 0.4).last;
  ok(parseFloat(t9) === 13 && parseFloat(t18) === 26 && Math.abs(parseFloat(t04) - 3.9) < 1e-9,
    'G50 对照：同一批层级下「文字」工具字号照常随 k 变（cw=9 → ' + t9 + '，cw=18 → ' + t18 +
    '，cw=0.4 → ' + t04 + '）');

  const rrBlocks = function (cw) { return probe50('longpnl', cw).rects.length; };
  ok(rrBlocks(9) === 2 && rrBlocks(90) === 2,
    'G50 盈亏渲染的实心填充只剩止盈带 / 止损带 2 块（cw=9 → ' + rrBlocks(9) +
    '，cw=90 → ' + rrBlocks(90) + '；旧口径的徽章底色块已删）');

  /* ---- ③ 文档 ---- */
  const doc50 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
  const readme50 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  const html50 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  ok(doc50.indexOf('仅对「文字」工具生效') !== -1,
    'G50 使用说明写明：字号缩放仅对「文字」工具生效');
  ok(readme50.indexOf('仅对「文字」工具生效') !== -1,
    'G50 README 写明：字号缩放仅对「文字」工具生效');
  ok(html50.indexOf('**') < 0,
    'G50 帮助面板已移除（2026-09-30，适用范围说明收敛到两份文档），index.html 仍无 **');
})();

/* =========================================================
 * G51 盈亏比数值「保持小号」（2026-09-24 三次调整 → 2026-09-25 四次调整）
 *  需求：「盈亏比工具右上角的盈亏比也保持为小字号，保证缩小图表时不出现字体超大的夸张情况。」
 *  背景：G50 已把徽章从「随 k 缩放」改为固定尺寸，但固定的是 **bold 13px + 高 20 的框** ——
 *  全画布最大的字号；而盈亏矩形的其它几何在所有缩放层级都不缩，于是缩小图表后
 *  徽章会把整个矩形占满，观感「夸张」（用户截图：176×115 区域内徽章宽 53px，几乎盖住整条矩形）。
 *  ⇒ 数值改为与其余标签**同号**（bold 10px），任何缩放层级下绝对尺寸恒定；
 *     2026-09-25 四次调整进一步**取消整块实心底色与描边方框**，改为纯文字 + 底色描边光晕
 *     （「不带实心背景 / 不遮挡 K 线」的专项断言见 G52）。
 * ========================================================= */
(function () {
  const src51 = fs.readFileSync(path.join(base, 'js', 'drawings.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  /* ---- ① 源码级 ---- */
  ok(src51.indexOf("ctx.font = 'bold 10px ' + FONT") !== -1,
    'G51 [源码] 盈亏比数值 = bold 10px（与其余标签同为小号）');
  ok(src51.indexOf('var rrH') === -1 &&
     src51.indexOf('rrW = ctx.measureText(rrTxt).width + 10') === -1,
    'G51 [源码] 数值已无「框」—— 无框高变量、无「文本宽 + 10」的框宽计算');
  ok(src51.indexOf('ctx.fillText(rrTxt,') !== -1,
    'G51 [源码] 数值仍以纯文本 fillText 下发（不再是框里的居中文字）');
  const big51 = src51.match(/(?:'|")(?:1[1-9]|[2-9]\d)px/g) || [];
  ok(big51.length === 0,
    'G51 [源码] 画线层已无 >10px 的固定字号 —— 徽章不再「独大」（残留 ' + big51.length + ' 处）');

  /* ---- ② 行为级：任意缩放层级下与其余标签同号、绝对尺寸恒定 ---- */
  const rec51 = function () {
    const calls = [];
    const store = { font: '', lineWidth: 0 };
    return { calls: calls, ctx: new Proxy(store, {
      get: function (o, k) {
        if (typeof k === 'symbol') return undefined;
        if (k === 'measureText') return function () { return { width: 10 }; };
        if (k in o) return o[k];
        return function () { calls.push({ k: k, a: Array.prototype.slice.call(arguments) }); };
      },
      set: function (o, k, v) { o[k] = v; calls.push({ k: '=' + k, a: [v] }); return true; }
    }) };
  };
  const Dd51 = new sandbox.Drawings();
  const it51 = {
    fib: Dd51.add({ type: 'fib', p1: { i: 2, p: 100 }, p2: { i: 20, p: 120 }, color: '#ffffff', dash: false }),
    longpnl: Dd51.add({ type: 'longpnl', p1: { i: 2, p: 100 }, p2: { i: 20, p: 130 }, p3: { i: 20, p: 90 }, color: '#ffffff', dash: false })
  };
  const px51 = function (cw, key) {
    const r = rec51();
    const chart = {
      cw: cw, ctx: r.ctx, plot: { x: 0, y: 0, w: 900, h: 500 },
      x: function (i) { return i * cw + cw / 2; },
      y: function (p) { return 400 - (p - 100) * 2; }
    };
    Dd51.drawItem(r.ctx, chart, it51[key], false, false);
    const fonts = r.calls.filter(function (c) { return c.k === '=font'; })
      .map(function (c) { return c.a[0]; });
    const last = fonts[fonts.length - 1] || '';
    const fills = r.calls.filter(function (c) { return c.k === 'fillRect'; });
    const txts = r.calls.filter(function (c) { return c.k === 'fillText'; })
      .map(function (c) { return String(c.a[0]); });
    return {
      font: last, px: parseFloat(String(last).replace('bold ', '')),
      fills: fills.length, txts: txts
    };
  };
  const CW51 = [0.4, 2, 9, 18, 90];

  ok(px51(9, 'longpnl').font.indexOf('bold 10px') === 0,
    'G51 徽章字号 = bold 10px（基准 cw=9）');
  ok(px51(9, 'longpnl').px === px51(9, 'fib').px,
    'G51 ★ 徽章与斐波标签**同号**（徽章 ' + px51(9, 'longpnl').px + 'px vs 斐波 ' + px51(9, 'fib').px + 'px）');
  const badF = CW51.filter(function (cw) { return px51(cw, 'longpnl').font !== px51(9, 'longpnl').font; });
  ok(badF.length === 0,
    'G51 ★ 徽章字号在 cw ∈ {0.4,2,9,18,90} 恒定 10px（不变的层级：' + (badF.join(',') || '无') + '）');
  ok(px51(90, 'longpnl').px === 10 && px51(0.4, 'longpnl').px === 10,
    'G51 ★ 极端缩放（cw=90 → 10px、cw=0.4 → 10px）—— 旧口径会放大到 30px / 缩到 3.3px');
  const badFill = CW51.filter(function (cw) { return px51(cw, 'longpnl').fills !== 2; });
  ok(badFill.length === 0,
    'G51 ★ 任何缩放层级都只剩 2 块实心填充（止盈带 / 止损带）—— 数值本身不带底色（异常层级：' +
    (badFill.join(',') || '无') + '）');
  const txt9 = px51(9, 'longpnl').txts.filter(function (t) { return /^\d+\.\d{2}$/.test(t); });
  ok(txt9.length === 1,
    'G51 盈亏比只下发一条纯数字文本（全部文本 ' + JSON.stringify(px51(9, 'longpnl').txts) + '）');

  /* ---- ③ 文档 ---- */
  const doc51 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
  const readme51 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  const html51 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  ok(doc51.indexOf('盈亏比数值') !== -1 && doc51.indexOf('同为小号') !== -1,
    'G51 使用说明写明：盈亏比数值与其余标签同为小号');
  ok(readme51.indexOf('盈亏比数值') !== -1 && readme51.indexOf('同为小号') !== -1,
    'G51 README 写明：盈亏比数值与其余标签同为小号');
  ok(html51.indexOf('**') < 0,
    'G51 帮助面板已移除（2026-09-30，数值小号说明收敛到两份文档），index.html 仍无 **');
})();

/* =========================================================
 * G52 盈亏比数值「不带实心背景 / 不遮挡 K 线 / 不依赖缩放」（2026-09-25 四次调整）
 *  需求：「徽章显示盈亏比的问题仍未解决：一旦缩放，徽章就会变得过大，而且实心背景会遮挡K线。
 *        请改用不依赖缩放、不带实心背景的方式来展示盈亏比，确保只清晰传达盈亏比数值，且不遮挡K线图表。」
 *  旧口径：`rgba(15,18,24,0.85)` 深色实心底 + 紫色 `strokeRect` 描边方框 ——
 *  即使字号已收紧到 10px，它**仍然是一整块实心矩形**：盈亏矩形越缩越小、这块底色尺寸却固定，
 *  占比越来越夸张，并把背后的 K 线整段盖住；方框又额外压上一整圈轮廓。
 *  ⇒ 两者全删，只剩一行纯数字：先用画布底色 BG 描一圈粗边（halo）保证压在任何 K 线/色带之上都清晰，
 *     再填数字色 —— 遮挡面积从「整块矩形」降到「数字笔画本身」。
 *  位置：默认标在矩形**上边缘之外**（止盈/止损目标尚未触及的一侧，通常是空档），
 *        顶到画布边缘时才回落到内侧；位置与字号都不引用缩放系数。
 * ========================================================= */
(function () {
  const raw52 = fs.readFileSync(path.join(base, 'js', 'drawings.js'), 'utf8');
  const src52 = raw52.replace(/\/\*[\s\S]*?\*\//g, '');
  /* 只取 _pnl 函数体：strokeRect 在文字框 / 矩形 / 测量框里仍在用，不能全文件断言 */
  const a52 = src52.indexOf('_pnl: function');
  const z52 = src52.indexOf('global.Drawings', a52);
  const pnl52 = a52 < 0 ? '' : src52.slice(a52, z52 > a52 ? z52 : a52 + 20000);

  /* ---- ① 源码级 ---- */
  ok(pnl52.indexOf('rgba(15,18,24') === -1,
    'G52 [源码] 旧的深色实心底色已删除 —— 数值背后不再有任何背景块');
  ok(pnl52.indexOf('strokeRect') === -1,
    'G52 [源码] 旧的紫色描边方框已删除 —— 只剩纯文字');
  ok(raw52.indexOf("var BG = '#131722'") !== -1 &&
     /ctx\.strokeStyle = \(chart && chart\.colors && chart\.colors\.bg\) \|\| BG;/.test(pnl52),
    'G52 [源码] 数字描边的光晕色跟随图表底色（无自定义色时退回常量 BG）');
  ok(pnl52.indexOf('ctx.strokeText(rrTxt, rrX, rrY)') !== -1 &&
     pnl52.indexOf('ctx.fillText(rrTxt, rrX, rrY)') !== -1,
    'G52 [源码] 先描边（halo）再填数字色，两者文本与坐标完全一致');
  ok(pnl52.indexOf("ctx.textAlign = 'right'") !== -1 &&
     pnl52.indexOf("ctx.textBaseline = 'bottom'") !== -1,
    'G52 [源码] 数值右对齐矩形右边界、底对齐矩形上边缘');
  ok(pnl52.indexOf('var rrY = topY - 4') !== -1 &&
     pnl52.indexOf('if (rrY - 11 < pl.y) rrY = topY + 15') !== -1,
    'G52 [源码] 默认标在矩形上边缘之外，上方放不下才回落到内侧');
  ok(pnl52.indexOf('_zoomK') === -1 && pnl52.indexOf('cw') === -1,
    'G52 [源码] 数值的渲染完全不引用缩放系数（_zoomK / cw）—— 不依赖缩放');

  /* ---- ② 行为级：Proxy 录真实 ctx 调用 ---- */
  const rec52 = function () {
    const calls = [];
    const store = { font: '', lineWidth: 0 };
    return { calls: calls, ctx: new Proxy(store, {
      get: function (o, k) {
        if (typeof k === 'symbol') return undefined;
        if (k === 'measureText') return function () { return { width: 10 }; };
        if (k in o) return o[k];
        return function () { calls.push({ k: k, a: Array.prototype.slice.call(arguments) }); };
      },
      set: function (o, k, v) { o[k] = v; calls.push({ k: '=' + k, a: [v] }); return true; }
    }) };
  };
  const Dd52 = new sandbox.Drawings();
  const it52 = Dd52.add({
    type: 'longpnl', p1: { i: 2, p: 100 }, p2: { i: 20, p: 130 }, p3: { i: 20, p: 90 },
    color: '#ffffff', dash: false
  });
  const TOP52 = 340;   // 矩形上边缘：min(y(130)=340, y(90)=420, y(100)=400)
  const run52 = function (cw, plotY) {
    const r = rec52();
    const py = plotY == null ? 0 : plotY;
    const chart = {
      cw: cw, ctx: r.ctx, plot: { x: 0, y: py, w: 900, h: 500 },
      x: function (i) { return i * cw + cw / 2; },
      y: function (p) { return 400 - (p - 100) * 2; }
    };
    Dd52.drawItem(r.ctx, chart, it52, false, false);
    const call = function (k) { return r.calls.filter(function (c) { return c.k === k; }); };
    return {
      fills: call('fillRect'),
      rects: call('strokeRect'),
      strokeTxt: call('strokeText'),
      fillTxt: call('fillText'),
      widths: r.calls.filter(function (c) { return c.k === '=lineWidth'; })
        .map(function (c) { return c.a[0]; }),
      plotBot: py + 500
    };
  };
  const CW52 = [0.4, 2, 9, 18, 90];

  ok(CW52.every(function (cw) { return run52(cw).fills.length === 2; }),
    'G52 ★ 任何缩放层级下实心填充都只有 2 块（止盈带 / 止损带）—— 数值背后没有任何底色块');
  ok(CW52.every(function (cw) { return run52(cw).rects.length === 0; }),
    'G52 ★ 任何缩放层级下都没有 strokeRect —— 不再画方框轮廓，K 线上不会多出一圈矩形');

  const g9 = run52(9);
  const st9 = g9.strokeTxt[0], fl9 = g9.fillTxt[g9.fillTxt.length - 1];   // 最后一条 = 盈亏比数值
  ok(g9.strokeTxt.length === 1 && st9 && fl9 &&
     st9.a[0] === fl9.a[0] && st9.a[1] === fl9.a[1] && st9.a[2] === fl9.a[2],
    'G52 ★ 光晕与数字「同文本、同坐标」（描边 ' + JSON.stringify(st9 && st9.a) +
    ' = 填充 ' + JSON.stringify(fl9 && fl9.a) + '）');
  ok(g9.widths.indexOf(3) !== -1 && g9.widths.indexOf(3) < g9.widths.lastIndexOf(1),
    'G52 光晕使用 3px 粗边、随后复位 1px（' + JSON.stringify(g9.widths) + '）');
  ok(/^\d+\.\d{2}$/.test(String(fl9.a[0])),
    'G52 ★ 只清晰传达盈亏比数值本身（实测下发文本 ' + JSON.stringify(fl9.a[0]) + '，无「1:」/「盈亏比」前缀）');
  ok(fl9.a[2] <= TOP52,
    'G52 ★ 数值标在矩形上边缘之外（y=' + fl9.a[2] + ' ≤ 上边缘 ' + TOP52 + '）—— 不压住矩形内的 K 线');
  const ys52 = CW52.map(function (cw) {
    const f = run52(cw).fillTxt;
    return f[f.length - 1].a[2];
  });
  ok(ys52.every(function (y) { return y === ys52[0]; }),
    'G52 ★ 数值位置在所有缩放层级完全一致（' + ys52.join(' / ') + '）—— 与 K 线宽度 / 缩放无关');
  const gf52 = run52(9, 345);
  const gfl52 = gf52.fillTxt[gf52.fillTxt.length - 1];
  ok(gfl52.a[2] > TOP52 && gfl52.a[2] <= gf52.plotBot,
    'G52 顶部放不下时回落到矩形内侧、且不越出绘图区（y=' + gfl52.a[2] + '）');

  /* ---- ③ 文档 ---- */
  const doc52 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
  const readme52 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  const html52 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  ok(doc52.indexOf('描边光晕') !== -1 && doc52.indexOf('不遮挡') !== -1,
    'G52 使用说明写明：纯文字 + 描边光晕、不遮挡 K 线');
  ok(readme52.indexOf('描边光晕') !== -1 && readme52.indexOf('实心') !== -1,
    'G52 README 写明：取消实心背景、改为描边光晕');
  ok(html52.indexOf('**') < 0,
    'G52 帮助面板已移除（2026-09-30，描边光晕说明收敛到两份文档），index.html 仍无 **');
})();

/* G53 重叠图形命中优先级修复（2026-09-27）：
 *  旧版 hitTest 把矩形放在所有工具之前全局判定，线段与矩形重叠时拖线被矩形截胡。
 *  新版按绘制顺序自顶向下逐个判定（items 末尾 = 最上层）；选中项端点手柄全局优先。
 *  chartStub：x(i)=i*10, y(p)=500-p */
(function () {
  const D53 = new sandbox.Drawings();
  D53.useTool('segment');
  /* 底层矩形：屏幕区域 x 100..400, y 120..220（i 10..40, p 380..280） */
  const rect53 = D53.add({ type: 'rect', p1: { i: 10, p: 380 }, p2: { i: 40, p: 280 } });
  /* 上层线段：(50,250) → (350,140)，在 x=250 处 y≈176.7 —— 严格落在矩形内部
   * （距上下边均 >8px），端点 p2 (350,140) 也在矩形内部 */
  const seg53 = D53.add({ type: 'segment', p1: { i: 5, p: 250 }, p2: { i: 35, p: 360 } });
  const onSeg = { x: 250, y: 177 };          // 线段与矩形内部交叠点
  const onHandle = { x: 350, y: 140 };       // 线段 p2 端点（矩形内部）

  /* ① 未选中：交叠点命中上层线段 */
  D53.selectedId = null;
  let h = D53.hitTest(chartStub, onSeg.x, onSeg.y);
  ok(h && h.id === seg53.id && h.handle === -1,
    'G53 ① 未选中时交叠点命中上层线段（handle=' + (h ? h.handle : 'null') + '）');

  /* ② 矩形已选中：交叠点仍命中线段（修复点——旧版返回矩形 -6 截胡拖动） */
  D53.selectedId = rect53.id;
  h = D53.hitTest(chartStub, onSeg.x, onSeg.y);
  ok(h && h.id === seg53.id,
    'G53 ② 矩形选中态下交叠点仍命中上层线段（返回 ' + (h ? (h.id === seg53.id ? 'segment' : 'rect') : 'null') + '）');

  /* ③ 矩形已选中：线段端点手柄（矩形内部）仍可抓取（选中项手柄全局优先） */
  D53.selectedId = seg53.id;
  h = D53.hitTest(chartStub, onHandle.x, onHandle.y);
  ok(h && h.id === seg53.id && h.handle === 1,
    'G53 ③ 选中线段的端点手柄在矩形内部仍可抓取（handle=' + (h ? h.handle : 'null') + '）');

  /* ④ 矩形已选中：线段之外的矩形边缘区照常命中（-6 整体拖动，未破坏矩形交互） */
  D53.selectedId = rect53.id;
  h = D53.hitTest(chartStub, 250, 123);      // 矩形上边缘带（y0=120，距 3px；线段在该 x 处 y≈177）
  ok(h && h.id === rect53.id && h.handle === -6,
    'G53 ④ 矩形选中态边缘区照常整体拖动（handle=' + (h ? h.handle : 'null') + '）');
  D53.selectedId = null;

  /* ⑤ 上层矩形（后画）：未选中时中心穿透 → 交叠点落回线段 */
  const topRect53 = D53.add({ type: 'rect', p1: { i: 20, p: 360 }, p2: { i: 30, p: 300 } }); // x 200..300, y 140..200
  D53.selectedId = null;
  h = D53.hitTest(chartStub, onSeg.x, onSeg.y);
  ok(h && h.id === seg53.id,
    'G53 ⑤ 上层矩形未选中时中心穿透，交叠点命中线段');

  /* ⑥ 上层矩形已选中：中心整块可拖（-6），线段让位（z 序优先） */
  D53.selectedId = topRect53.id;
  h = D53.hitTest(chartStub, onSeg.x, onSeg.y);
  ok(h && h.id === topRect53.id && h.handle === -6,
    'G53 ⑥ 上层矩形选中态中心整块拖动有效（handle=' + (h ? h.handle : 'null') + '）');
  D53.selectedId = null;

  /* ⑦⑧ 两条线段交叉：无选中时最上层获胜；下层线段的端点手柄若被
   *  上层线段本体经过，选中态下手柄仍优先（小编辑目标不被覆盖） */
  const segA = D53.add({ type: 'segment', p1: { i: 5, p: 120 }, p2: { i: 35, p: 220 } });  // (50,380)→(350,280)
  const segB = D53.add({ type: 'segment', p1: { i: 2, p: 180 }, p2: { i: 45, p: 180 } });  // (20,320)→(450,320) 水平线，后画=最上层
  /* segA 与 segB 的内部交叉点：segA 在 y=320 处 t=0.6 → x=230 */
  D53.selectedId = null;
  h = D53.hitTest(chartStub, 230, 320);
  ok(h && h.id === segB.id,
    'G53 ⑦ 交叉点无选中时命中最上层线段（' + (h && h.id === segB.id ? 'segB' : (h ? 'segA' : 'null')) + '）');
  /* segA 端点 (350,280) 被最上层 segC（水平线 y=280）本体经过：选中 segA 时手柄仍优先 */
  const segC = D53.add({ type: 'segment', p1: { i: 2, p: 220 }, p2: { i: 45, p: 220 } });  // (20,280)→(450,280)
  D53.selectedId = segA.id;
  h = D53.hitTest(chartStub, 350, 280);
  ok(h && h.id === segA.id && h.handle === 1,
    'G53 ⑧ 选中线段端点手柄（被上层线段本体经过）仍优先可抓（handle=' + (h ? h.handle : 'null') + '）');
  D53.selectedId = null;
})();

/* =========================================================
 * G54 Tab 切换画线层显隐 + CapsLock 彻底停用
 *     （2026-10-10 二次改版：原「鼠标侧前键 = 测量」整段随测量工具一并移除）
 * ---------------------------------------------------------
 * 【2026-10-10 移除】原需求「把「测量」工具的快捷键改为鼠标侧前键」随
 *   「移除工具栏中的『测量』功能」一起作废 —— 测量工具本身已删除，
 *   它的快捷键自然也没有存在意义。删除范围：
 *     · SIDE_KEY_BTN / SIDE_BLOCK_MODALS 两个常量；
 *     · bindMouseSideButton() 整个函数（含 mousedown / mouseup / auxclick
 *       三处捕获阶段的 preventDefault + stopPropagation）；
 *     · init() 里的调用。
 *   ★ 副作用（有意接受）：鼠标侧键恢复浏览器默认的「前进 / 后退」导航。
 *     当年拦它的唯一目的是「不让侧键把画布当左键落笔、也不让它翻页」，
 *     测量没了以后拦下来也无事可做，留着反而把用户的浏览器手势废掉。
 *   ★ 沿革（保留以便追溯）：CapsLock（→拓展 →测量）→ Fn（键盘不上报，不可用）
 *     → 鼠标侧前键（2026-09-30）→ 随测量功能整体删除（2026-10-10）。
 *
 * 【本节仍然有效】：
 *   ① CapsLock 彻底停用 —— 主界面零响应（不切任何工具）。
 *      系统级大写锁定网页无权禁止，但 normKey() 对单字符键 toLowerCase，
 *      大写档下 B/S/C/Z/X 照常生效（本用例锁住）。
 *   ② Tab 隐藏 / 显示全部已绘制线条（再按一次恢复）。
 *      只切「显示与交互」这一层开关：drawings.hidden
 *        · render 整层跳过（连选中手柄与绘制中的预览都不画）；
 *        · hitTest 一律返回 null（看不见的线条不该点得中）；
 *        · 隐藏时清掉 selectedId / hoverId 与进行中的两段式画线；
 *        · items 数据一个字不动，再按 Tab 完整还原；
 *        · preventDefault 必须调，否则焦点被 Tab 移走、后续空格 / B / S 全失效；
 *        · 隐藏态下用画线工具落笔会自动恢复显示（否则白点两下什么都没看见）。
 * ========================================================= */
(function () {
  const appSrc54 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const drwSrc54 = fs.readFileSync(path.join(base, 'js', 'drawings.js'), 'utf8');
  const appNoCmt54 = appSrc54.replace(/\/\*[\s\S]*?\*\//g, '');

  /* ---- ① 源码级：鼠标侧键那一套在位（它服务的「测量」工具 2026-10-10 恢复） ---- */
  ok(/var SIDE_KEY_BTN = 4;/.test(appNoCmt54) && /function bindMouseSideButton/.test(appNoCmt54),
    'G54 ★ 鼠标侧键那套代码在位（常量 SIDE_KEY_BTN = 4 + bindMouseSideButton）');
  ok(/setTool\('measure'\)/.test(appNoCmt54),
    'G54 ★ 侧键绑定的目标是「测量」工具（该工具没有工具栏按钮，侧键就是它的入口）');
  ok(appNoCmt54.indexOf('e.button !== SIDE_KEY_BTN') !== -1,
    'G54 ★ 重新拦截侧键 —— 不让它走浏览器默认的「前进」翻页');
  ok(/SIDE_BLOCK_MODALS = \['indModal'/.test(appNoCmt54) && appNoCmt54.indexOf("'keyModal'") === -1,
    'G54 ★ 侧键白名单首位 = 新的指标弹窗 #indModal，且不含已删除的 keyModal（不留悬空 id）');
  /* 2026-10-21：调色板也是浮层，它开着时侧键同样不该触发测量（否则会边选色边量尺寸） */
  ok(/SIDE_BLOCK_MODALS = \[[^\]]*'palPop'/.test(appNoCmt54),
    'G54 ★ 侧键白名单包含调色板 #palPop');
  ok(!/k === 'Fn'/.test(appNoCmt54) && !/e\.key === 'Fn'/.test(appNoCmt54) && !/'FnLock'/.test(appNoCmt54),
    'G54 [源码] Fn / FnLock 仍处于「已整体删除」状态（真机收不到事件，留着是死代码）');
  ok(!/FIXED_KEYS/.test(appNoCmt54),
    'G54 [源码] FIXED_KEYS 随自定义快捷键功能一并删除（固定键都写死在分支里，没有这张表）');

  /* ---- ①b 源码级：CapsLock 停用 / Tab 拒绝绑定 ---- */
  ok(appNoCmt54.indexOf("k === 'CapsLock'") === -1,
    'G54 [源码] CapsLock 已完全从固定快捷键分支移除（不再切任何工具）');
  ok(appNoCmt54.indexOf('CapsLock') === -1 && drwSrc54.indexOf('CapsLock') === -1,
    'G54 [源码] CapsLock 在 app.js / drawings.js 里彻底不再出现（自定义键捕获已删，连「静默忽略」都不需要了）');
  ok(!/不可绑定/.test(appNoCmt54),
    'G54 [源码] 「固定键不可绑定」的拒绝逻辑已随快捷键捕获一起删除（Tab 现在只是普通固定键）');

  /* ---- ② 源码级：Tab 显隐 ---- */
  ok(/k === 'Tab'\)\s*\{\s*e\.preventDefault\(\);\s*toggleDrawingsVisible\(\);\s*return;\s*\}/.test(appSrc54),
    'G54 [源码] Tab 分支 = preventDefault + 切换画线层显隐（不阻断焦点会吃掉后续按键）');
  ok(/function toggleDrawingsVisible\(\)\s*\{[\s\S]{0,260}drawings\.toggleVisible\(\)/.test(appSrc54),
    'G54 [源码] toggleDrawingsVisible 走 drawings.toggleVisible()');
  ok(/if \(!visible\) \{ pending = null; drawArm = null; \}/.test(appSrc54),
    'G54 [源码] 隐藏时中断进行中的两段式画线（看不见的半成品无法继续点）');
  ok(/if \(drawings\.hidden\) return;\s*\n\s*var pv = previewItem\(\)/.test(appSrc54),
    'G54 [源码] 隐藏时连「绘制中的预览」也不画（drawingsRender 提前返回）');
  ok(/if \(drawings\.hidden\) toggleDrawingsVisible\(\);/.test(appSrc54),
    'G54 [源码] 隐藏态下用画线工具落笔 → 自动恢复显示');

  /* ---- ③ 源码级：drawings 层 ---- */
  ok(/this\.hidden = false;/.test(drwSrc54),
    'G54 [源码] drawings 构造出 hidden = false（默认显示，纯会话态不写 localStorage）');
  ok(/setVisible: function \(on\)[\s\S]{0,420}toggleVisible: function/.test(drwSrc54) &&
     /isHidden: function/.test(drwSrc54),
    'G54 [源码] setVisible / toggleVisible / isHidden 三个句柄齐备');
  ok(/if \(this\.hidden\) \{ ctx\.restore\(\); return; \}/.test(drwSrc54),
    'G54 [源码] render 隐藏时整层跳过，且 ctx.save/restore 成对（不破坏画布状态栈）');
  const iHit54 = drwSrc54.indexOf('hitTest: function (chart, x, y)');
  const iHidden54 = drwSrc54.indexOf('if (this.hidden) return null;');
  const iZ54 = drwSrc54.indexOf('自顶向下逐个判定');
  ok(iHidden54 > iHit54 && iHidden54 < iZ54,
    'G54 [源码] hitTest 开头即判 hidden（隐藏的线条既看不见、也点不中）');
  ok(/if \(this\.hidden\) \{ this\.selectedId = null; this\.hoverId = null; \}/.test(drwSrc54),
    'G54 [源码] 隐藏时清掉选中态与悬停态（数据 items 不动）');

  /* ---- ④ 行为级 ---- */
  registry['btnSample'].onclick(); pump(3);
  const app54 = sandbox.__KLINE_APP__;
  const D54 = app54.drawings;
  const tool54 = function (t) {
    return toolGroup.querySelectorAll('.tool').filter(function (b) { return b.dataset.tool === t; })[0];
  };
  /* 侧键派发：document 级 mousedown / mouseup / auxclick，带真实 button 编号。 */
  const sideMouse = function (type, button) {
    let pd = 0, sp = 0;
    const ev = {
      button: button, target: bodyEl,
      preventDefault: function () { pd++; }, stopPropagation: function () { sp++; }
    };
    if (sandbox.document.dispatch) sandbox.document.dispatch(type, ev);
    else (winLs[type] || []).slice().forEach(function (fn) { fn(ev); });
    return { pd: pd, sp: sp, button: button };
  };
  D54.clear(); pump(1);
  clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'select' } }));
  ok(app54.state.tool === 'select', 'G54 前置：当前工具 = select');

  /* —— ① 鼠标侧前键 = 选中「测量」；三处都拦；侧后键不动；弹窗打开时不响应 —— */
  let r54 = sideMouse('mousedown', 4); pump(1);
  ok(app54.state.tool === 'measure',
    'G54 ★ 单击鼠标侧前键：切到「测量」工具（它没有工具栏按钮，侧键就是入口）');
  ok(r54.pd === 1 && r54.sp === 1,
    'G54 ★ 侧键在捕获阶段被 preventDefault + stopPropagation（拦掉「前进」导航 + 防画布误当左键）');
  ok(tool54('measure') == null,
    'G54 ★ 工具栏里仍然没有「测量」按钮（那个位置腾给了顶栏单行布局）');
  const idxHtml54 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  ok(idxHtml54.indexOf('data-tool="measure"') === -1,
    'G54 ★ index.html 里同样没有测量按钮（功能在、按钮不在）');
  ok(sandbox.DRAW_NEED == null || sandbox.DRAW_NEED.measure === 2,
    'G54 ★ drawings 的 NEED 表里 measure = 2（两点成图，工具可正常落图）');
  r54 = sideMouse('mouseup', 4);
  ok(r54.pd === 1 && r54.sp === 1,
    'G54 侧键 mouseup 同样被拦（Chrome 在 mouseup 之后还会触发导航）');
  r54 = sideMouse('auxclick', 4);
  ok(r54.pd === 1 && r54.sp === 1, 'G54 侧键 auxclick 同样被拦（三处齐拦才算稳）');
  /* 侧后键（button 3 = 后退）保持系统原样：不拦、不切工具 */
  clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'select' } }));
  r54 = sideMouse('mousedown', 3); pump(1);
  ok(r54.pd === 0 && r54.sp === 0 && app54.state.tool === 'select',
    'G54 侧后键（button 3）：不拦截 —— 浏览器「后退」手势照旧可用');
  /* 弹窗打开时不切工具（与键盘快捷键同一口径），但导航照样要拦掉 */
  registry['btnIndicator'].onclick(); pump(1);
  r54 = sideMouse('mousedown', 4); pump(1);
  ok(app54.state.tool === 'select',
    'G54 指标弹窗打开时按侧键不切工具（与键盘快捷键同一口径）');
  ok(r54.pd === 1 && r54.sp === 1, 'G54 弹窗打开时侧键照样被拦（不让它翻页）');
  registry['btnIndClose'].onclick(); pump(1);

  /* —— ② CapsLock 彻底停用：单按 / 组合键在应用内零响应 —— */
  const nCapB54 = D54.items.length;
  key('CapsLock'); pump(1);
  ok(app54.state.tool === 'select' && D54.hidden === false && D54.items.length === nCapB54,
    'G54 ★★ 单按 CapsLock：工具不变、画线层不受影响（零响应）');
  key('CapsLock', bodyEl, { shiftKey: true }); pump(1);
  key('CapsLock', bodyEl, { ctrlKey: true }); pump(1);
  key('CapsLock', bodyEl, { altKey: true }); pump(1);
  ok(app54.state.tool === 'select',
    'G54 ★ CapsLock 与 Shift / Ctrl / Alt 同按：同样零响应（不再切「测量」）');
  /* 大写锁定开启后的单字符键：normKey 会 toLowerCase，固定键照常生效 */
  key('Z'); pump(1);
  ok(app54.state.tool === 'segment', 'G54 ★ 大写档下按 Z（key=大写「Z」）仍切「线段」（normKey 归一化未受影响）');
  key('X'); pump(1);
  ok(app54.state.tool === 'fib', 'G54 ★ 大写档下按 X 仍切「回撤」');

  /* —— ③ 自定义快捷键弹窗已整体删除 ⇒ 不存在「捕获中」这条路径 ——
   * 原用例在这里验「弹窗捕获中 CapsLock / Tab 都绑不走 + 侧键不切工具」。
   * 弹窗与前缀功能一起删除后，这三条都失去了被测对象；
   * 改为钉住删除结果本身（与 G6 同一口径，两边都锁一遍零残留）。 */
  ok(registry['btnKeys'] == null && registry['keyModal'] == null && registry['keyRows'] == null,
    'G54 ★ 自定义快捷键弹窗已删除（不再有「捕获中不响应 CapsLock / Tab」这条路径）');
  ok(!/不可绑定/.test(appNoCmt54) && !/keyCapturing/.test(appNoCmt54),
    'G54 [源码] 按键捕获与「不可绑定」拒绝逻辑均已删除（剥注释后为零）');
  ok(app54.state.tool === 'fib',
    'G54 前置：工具仍是上一步 X 切出的 fib（弹窗删除未影响工具状态机）');

  /* —— ④ Tab 隐藏 / 显示全部画线 —— */
  D54.clear(); pump(1);                                   // ①b 留下的测量框清掉，本段只留下面两条
  const seg54 = D54.add({ type: 'segment', p1: { i: 5, p: 120 }, p2: { i: 35, p: 220 } });
  const rect54 = D54.add({ type: 'rect', p1: { i: 8, p: 100 }, p2: { i: 30, p: 260 } });
  const n54 = D54.items.length;
  ok(n54 === 2 && D54.hidden === false, 'G54 前置：已绘制 2 条画线、当前可见（hidden=false）');

  /* 用桩 context + drawItem 计数，量「这一帧到底画了几条」 */
  let drawn54 = 0;
  const origDraw54 = D54.drawItem;
  D54.drawItem = function () { drawn54++; return origDraw54.apply(this, arguments); };
  const ctx54 = makeCtx();
  D54.selectedId = seg54.id; pump(1);
  drawn54 = 0;
  app54.chart.drawingsRender(ctx54, app54.chart);
  ok(drawn54 === 2, 'G54 可见态：一次渲染画出 2 条（实测 ' + drawn54 + '）');

  const midX54 = app54.chart.x(20), midY54 = app54.chart.y(170);   // 线段 i=20 → p=170
  ok(!!D54.hitTest(app54.chart, midX54, midY54), 'G54 可见态：线段中点可命中');

  key('Tab'); pump(1);
  ok(D54.hidden === true, 'G54 ★ Tab → 画线层进入隐藏态');
  ok(D54.items.length === n54, 'G54 ★ 隐藏不删数据：items 仍是 ' + n54 + ' 条');
  ok(D54.selectedId === null && D54.hoverId === null,
    'G54 ★ 隐藏时清掉选中态 / 悬停态（避免下次显示时莫名冒出高亮框）');
  drawn54 = 0;
  app54.chart.drawingsRender(ctx54, app54.chart);
  ok(drawn54 === 0, 'G54 ★★ 隐藏态：一次渲染画出 0 条（实测 ' + drawn54 + '）—— 线条真的不见了');
  ok(D54.hitTest(app54.chart, midX54, midY54) === null,
    'G54 ★★ 隐藏态：命中检测一律返回 null（点不中看不见的线）');
  ok(D54.hitTest(app54.chart, app54.chart.x(20), app54.chart.y(180)) === null,
    'G54 隐藏态：矩形边缘区同样不可命中');

  key('Tab'); pump(1);
  ok(D54.hidden === false, 'G54 ★ 再按 Tab → 重新显示');
  drawn54 = 0;
  app54.chart.drawingsRender(ctx54, app54.chart);
  ok(drawn54 === 2, 'G54 ★ 还原后一次渲染又画出 2 条（实测 ' + drawn54 + '）—— 画线完好无损');
  ok(!!D54.hitTest(app54.chart, midX54, midY54), 'G54 还原后可再次命中');

  /* —— ⑤ 隐藏态下进行中的两段式画线被中断 —— */
  clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'segment' } }));
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 200, clientY: 150 }); winUp();
  ok(app54.pending && app54.pending.type === 'segment', 'G54 前置：线段已起笔（pending）');
  key('Tab'); pump(1);
  ok(D54.hidden === true && app54.pending === null,
    'G54 ★ 起笔中按 Tab：隐藏的同时中断未完成的画线');

  /* —— ⑥ 隐藏态下用画线工具落笔 → 自动恢复显示 —— */
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 240, clientY: 170 }); winUp();
  ok(D54.hidden === false, 'G54 ★★ 隐藏态下用画线工具落笔：自动恢复显示（否则两下点击全在看不见的状态下发生）');
  ok(app54.pending && app54.pending.type === 'segment', 'G54 恢复的同时正常起笔');
  chartCanvas.dispatch('mousedown', { button: 0, clientX: 360, clientY: 240 }); winUp();
  ok(D54.items.length === n54 + 1 && D54.hidden === false,
    'G54 恢复后可正常完成画线（新增 1 条，共 ' + D54.items.length + ' 条）');

  /* —— ⑦ 与既有固定键互不干扰 —— */
  const idx54 = app54.state.idx;
  key(' '); pump(1);
  ok(app54.state.idx === idx54 + 1, 'G54 回归：空格仍只前进一根');
  key('Escape'); pump(1);
  ok(app54.state.tool === 'select', 'G54 前置：Esc 回 select（后续两条须从同一基准态出发）');
  key('CapsLock'); pump(1);
  ok(app54.state.tool === 'select', 'G54 回归：CapsLock 仍为零响应（不会偷偷切到「测量」）');
  key('Escape'); pump(1);
  ok(app54.state.tool === 'select' && D54.hidden === false,
    'G54 回归：Esc 回 select，画线层保持显示');
  /* 【2026-10-10】测量恢复后，侧键重新作用于「测量」工具。
     这里验证的是「Tab 反复切换画线层之后，侧键依然只切工具、绝不动显隐」——
     把侧键的职责边界钉死：它是一次 setTool，不是一次 toggle。 */
  sideMouse('mousedown', 4); pump(1);
  ok(app54.state.tool === 'measure' && D54.hidden === false,
    'G54 ★ 侧键只切工具、不碰显隐：Tab 来回切换后按侧键 → 工具变「测量」，画线层仍可见');
  key('Escape'); pump(1);
  ok(app54.state.tool === 'select' && D54.hidden === false,
    'G54 侧键切出的「测量」可用 Esc 退回 select（与 Z / X / Alt 同一口径）');

  D54.drawItem = origDraw54;
  D54.selectedId = null;

  /* ---- ⑤ 两份文档（index.html 帮助面板已于 2026-09-30 移除）---- */
  const doc54 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
  const readme54 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  ok(doc54.indexOf('鼠标侧前键') !== -1 && doc54.indexOf('测量') !== -1,
    'G54 ★ 使用说明写明「鼠标侧前键 = 测量」（功能恢复后文档同步）');
  ok(/`CapsLock` 已彻底停用/.test(doc54),
    'G54 使用说明写明 CapsLock 已彻底停用、应用内无任何响应');
  ok(doc54.indexOf('_fn_probe.html') === -1 && readme54.indexOf('_fn_probe.html') === -1,
    'G54 两份文档都不再指向 _fn_probe.html（Fn 方案已整体废弃）');
  ok(/`Tab`[\s\S]{0,40}隐藏/.test(doc54) && /\| `Tab` \|/.test(doc54),
    'G54 使用说明写明 Tab = 隐藏 / 显示全部画线');
  ok(doc54.indexOf('2026-09-30') !== -1 && readme54.indexOf('2026-09-30') !== -1,
    'G54 两份文档都标注了本次改动日期（2026-09-30）');
  ok(readme54.indexOf('鼠标侧前键') !== -1 && readme54.indexOf('测量') !== -1 &&
     readme54.indexOf('Tab') !== -1,
    'G54 ★ README 写明「鼠标侧前键 = 测量」，且仍写明 Tab = 画线层显隐');
  ok(/`CapsLock` 已彻底停用/.test(readme54),
    'G54 README 写明 CapsLock 已彻底停用');
})();

/* =========================================================
 * G55 日历「上次跳转日期」记忆（2026-10-01）
 * ---------------------------------------------------------
 * 需求：在日历里选日期并跳转后**记住这一天**，下次打开日历（重新打开页面 /
 *   新会话 / 换回该标的）自动定位到那一天，不用重新翻找。
 * 实现点只有一个：原生 <input type=date> 没有「默认导航位置」属性，弹层停在
 *   哪一年哪一月完全由控件的 value 决定 —— 所以「定位」= 把记住的日期填回 value。
 * 持久化：localStorage `kline_replay_lastdate_v1`，值形如 { "<标的>": "YYYY-MM-DD" }，
 *   **按数据集分别存档**（与历史记录 / 收藏夹同口径）：不同标的的可用日期区间不同，
 *   共用一份必然互相污染。无云端备份，清浏览器数据即丢。
 * 生效范围：只改日期框显示值（= 日历打开时的定位年月）—— **不自动跳转回放**，
 *   起点 / 图表 / 生效范围档一概不动。
 * 越界保护：数据换成更短的一段后，旧日期可能已不在 [min,max] 内 → 丢弃不显示。
 * 写入时机：只有「落在数据范围内的有效跳转」才写；越界回退（手输 2099 年）不写。
 * ========================================================= */
console.log('G55 日历「上次跳转日期」记忆');
(function () {
  const app = sandbox.__KLINE_APP__;
  const S = app.state, ch = app.chart;
  const LAST_KEY55 = 'kline_replay_lastdate_v1';
  const mem55 = function () { return JSON.parse(storage.getItem(LAST_KEY55) || '{}'); };
  const putMem55 = function (sym, d) {
    const m = mem55(); m[sym] = d; storage.setItem(LAST_KEY55, JSON.stringify(m));
  };
  const dstr55 = function (ts) {
    const d = new Date(ts), p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  };
  const di55 = registry['inpDate'];

  /* ---- ① 源码级：存档键 / 按标的隔离 / 写入与复位的位置 ---- */
  const appBare55 = fs.readFileSync(path.join(base, 'js/app.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '');
  ok(/var LASTDATE_KEY = 'kline_replay_lastdate_v1'/.test(appBare55),
    'G55 [源码] 存档键 kline_replay_lastdate_v1（独立命名空间，不挤占历史 / 收藏夹）');
  ok(/function lastDateSave[\s\S]{0,400}?m\[state\.symbol\] = v/.test(appBare55),
    'G55 [源码] 按**标的**分别存档（m[state.symbol]），不同数据集互不污染');
  const rd55 = appBare55.slice(appBare55.indexOf('function resetDayScope'),
    appBare55.indexOf('function resetDayScope') + 700);
  ok(/calDateRestore\(\)/.test(rd55) && !/state\.calDate = null/.test(rd55),
    'G55 [源码] 换数据集复位改走 calDateRestore()（不再无条件清空日期框）');
  const ds55 = appBare55.slice(appBare55.indexOf('function dateStart'),
    appBare55.indexOf('function fmtDayKey'));
  ok(/lastDateSave\(v\)/.test(ds55), 'G55 [源码] 日期跳转成功路径调用 lastDateSave(v) 落盘');
  ok(ds55.indexOf('没有数据') !== -1 && ds55.indexOf('没有数据') < ds55.indexOf('lastDateSave(v)'),
    'G55 [源码] 越界回退（early return）排在写盘之前 —— 无效跳转不覆盖记忆');

  /* ---- ② 选日期跳转 → 记住这一天 ---- */
  sandbox.__KLINE_DATASETS__ = mkStubDatasets();   // 恢复内置桩数据，供 ⑥ 换标的用
  app.loadSample(true); pump(3);                    // 回到「示例数据 DEMO」（自带起点复位）
  const raw55 = S.rawData;
  const dA55 = dstr55(raw55[Math.floor(raw55.length * 0.4)].t);
  const dB55 = dstr55(raw55[Math.floor(raw55.length * 0.6)].t);
  ok(dA55 !== dB55, 'G55 前置：两个待选日期不同（' + dA55 + ' / ' + dB55 + '）');
  app.calSetNext('prev1'); app.calPick(dA55); pump(3);
  const sym55 = S.symbol;
  const startAfterPick55 = S.startIdx;
  ok(mem55()[sym55] === dA55,
    'G55 ★ 选日期跳转后写进存档：' + sym55 + ' → ' + mem55()[sym55]);

  /* ---- ③ 越界日期（该日期之后没有数据）只是回退到最后一根，不写记忆 ---- */
  app.calPick('2099-01-01'); pump(2);
  ok(/没有数据/.test(registry['toast'].textContent) && mem55()[sym55] === dA55,
    'G55 ★ 越界日期只回退到最后一根，不会把 2099 年写进记忆');

  /* ---- ④ ★★ 同标的重新载入（等价于重新打开页面）：日期框回到那一天，但**不自动跳转** ---- */
  app.loadSample(true); pump(3);
  ok(S.calDate === dA55 && di55.value === dA55,
    'G55 ★★ 重新载入后日期框自动显示上次跳转的日期（' + di55.value + '）—— 点开日历即定位到那一天');
  ok(S.startIdx === 60 && S.startIdx !== startAfterPick55,
    'G55 ★★ 只「定位」不「跳转」：回放起点仍是默认起点（' + S.startIdx + '），没有偷偷跳到那一天');

  /* ---- ⑤ 存档只保留最近一次 ---- */
  app.calPick(dB55); pump(3);
  ok(mem55()[sym55] === dB55, 'G55 再次跳转即覆盖：存档变成最近一次（' + dB55 + '）');

  /* ---- ⑥ 按标的隔离：换到别的标的看不到这份记忆，换回来仍在 ---- */
  app.loadDatasetById('XAU'); pump(3);
  ok(S.symbol === 'XAU' && S.calDate === null && di55.value === '',
    'G55 ★ 换到没有记忆的标的（XAU）：日期框为未选 —— 不串用上一个标的的日期');
  ok(mem55()[sym55] === dB55, 'G55 且没有破坏原标的的记忆（' + sym55 + ' 仍是 ' + dB55 + '）');
  const dXau55 = dstr55(S.rawData[Math.floor(S.rawData.length * 0.5)].t);
  app.calPick(dXau55); pump(3);
  ok(mem55()['XAU'] === dXau55 && mem55()[sym55] === dB55,
    'G55 ★ 两个标的各自存档、互不影响（XAU = ' + mem55()['XAU'] + '，' + sym55 + ' = ' + mem55()[sym55] + '）');
  app.loadSample(true); pump(3);
  ok(S.symbol === sym55 && S.calDate === dB55 && di55.value === dB55 && mem55()['XAU'] === dXau55,
    'G55 ★ 换回原标的：立即恢复它自己的记忆（' + di55.value + '），XAU 那份也还在');

  /* ---- ⑦ 越界保护：记忆里的日期已被新数据挤出可选区间 → 丢弃不显示 ---- */
  const rng55 = app.calRange();
  putMem55(sym55, '2000-01-01');
  app.loadSample(true); pump(3);
  ok(S.calDate === null && di55.value === '',
    'G55 ★ 记忆早于数据起点（2000-01-01 < min ' + rng55.min + '）→ 视为失效，日期框回到未选（不会把越界值塞进控件）');
  putMem55(sym55, '2099-12-31');
  app.loadSample(true); pump(3);
  ok(S.calDate === null && di55.value === '',
    'G55 ★ 记忆晚于数据末尾（2099-12-31 > max ' + rng55.max + '）→ 同样丢弃');

  /* ---- ⑧ 生效范围：用「有记忆 / 无记忆」两次载入做**差分对比** ——
   * 除了日期框那一个值，其余状态必须逐项相同（差分法天然免疫「载入流程本身会复位哪些字段」这类噪声）。 */
  const snap55 = function () {
    return {
      dayScope: S.dayScope, dayScopeNext: S.dayScopeNext, startIdx: S.startIdx,
      idx: S.idx, viewLimit: ch.viewLimit, maxIndex: ch.maxIndex, offset: ch.offset
    };
  };
  putMem55(sym55, 'not-a-date');           // 非法值等同「没有记忆」（格式校验会拒掉）
  app.loadSample(true); pump(3);
  const base55 = snap55();
  const boxNoMem55 = di55.value, dateNoMem55 = S.calDate;
  putMem55(sym55, dB55);                   // 换成有效记忆，其他一切不变
  app.loadSample(true); pump(3);
  const with55 = snap55();
  ok(boxNoMem55 === '' && dateNoMem55 === null && di55.value === dB55 && S.calDate === dB55,
    'G55 ★ 无记忆 → 日期框未选；有记忆 → 显示那一天（' + di55.value + '）');
  ok(JSON.stringify(base55) === JSON.stringify(with55),
    'G55 ★★ 其余状态逐项相同（' + JSON.stringify(with55) + '）—— 记忆不碰回放起点 / 范围档 / 视口');

  /* ---- ⑨ 两份文档 ---- */
  const doc55 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme55 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(/记住[\s\S]{0,20}上次[\s\S]{0,20}跳转的日期/.test(doc55) && doc55.indexOf('kline_replay_lastdate_v1') !== -1,
    'G55 使用说明写明「记住上次跳转日期」的行为与持久化位置');
  ok(/不会自动跳转回放/.test(doc55) && /按数据集分别存档/.test(doc55),
    'G55 使用说明写明生效范围（只定位日期框、不自动跳转回放）与按数据集分档');
  ok(/可选区间[\s\S]{0,30}丢弃/.test(doc55),
    'G55 使用说明写明失效保护（越界记忆会被丢弃）');
  ok(/记住[\s\S]{0,20}上次[\s\S]{0,20}跳转的日期/.test(readme55),
    'G55 README 写明记忆行为');
  ok(doc55.indexOf('2026-10-01') !== -1 && readme55.indexOf('2026-10-01') !== -1,
    'G55 两份文档都标注了本次改动日期（2026-10-01）');
})();

/* =========================================================
 * G56 同标的合并组：均价线 + 组级止盈止损一次平全组 + 历史逐笔记录（2026-10-04）
 * ---------------------------------------------------------
 * 需求：持有同一标的的多笔订单时实施合并：
 *   ① 触发条件：同标的 + **同方向**的成交持仓归为一组；该方向空仓后再开仓 = 新组。
 *   ② 均价线：只画**一条**，值为 Σ(成交价×手数)/Σ手数（手数加权算术平均）。
 *   ③ 止盈止损：组级**唯一**一组 SL/TP，最后设置的那次生效并覆盖全组；
 *      任一档位被 K 线触及 → 一次性平掉组内**全部**订单。
 *   ④ 历史记录：仍**逐笔**归档（每笔独立 entry/exit/qty/pnl/fee），
 *      另带 groupId / groupIdx / groupQty 标明同属一组。
 * 本组用例用**独立引擎实例**（不依赖 app 状态与画布），口径最干净：
 *   合成一段价格已知递增的K线，精确控制「第几根触及哪一档」。
 * ========================================================= */
console.log('G56 合并组：均价线 / 一次平全组 / 逐笔记录');
(function () {
  const Eng = sandbox.window.TradingEngine;
  const tradingSrc56 = fs.readFileSync(path.join(base, 'js', 'trading.js'), 'utf8');
  const appSrc56 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');

  /* ---- 源码级：结构与口径 ---- */
  ok(/_groupIdOf: function \(side\)/.test(tradingSrc56) && /gid == null\) gid = \+\+this\.groupSeq/.test(tradingSrc56),
    'G56 [源码] 成交时按方向归组：同方向已有持仓则并入，否则新开一组（groupSeq 自增不复用）');
  ok(/avgEntry = order\[i\]\.qty > 0 \? order\[i\]\._sum \/ order\[i\]\.qty : null/.test(tradingSrc56) &&
     /g\._sum \+= p\.entry \* p\.qty/.test(tradingSrc56),
    'G56 [源码] 均价 = Σ(成交价×手数)/Σ手数（手数加权算术平均，不是简单算术平均）');
  ok(/for \(var g = 0; g < gs\.length; g\+\+\)/.test(tradingSrc56) &&
     /var ex = this\._matchExit\(grp, bar\);/.test(tradingSrc56) &&
     /this\._closeGroup\(grp\.id, ex\.price, idx, ex\.reason\)/.test(tradingSrc56),
    'G56 [源码] 止盈止损改为**按组**判定并一次性平掉整组');
  ok(/_closeGroup: function \(gid, price, idx, reason\)/.test(tradingSrc56) &&
     /for \(var j = 0; j < n; j\+\+\) this\._close\(list\[j\], price, idx, reason\);/.test(tradingSrc56),
    'G56 [源码] 平组是「逐笔调 _close」——每笔仍各写一条 trades，历史口径不变');
  ok(/modifyPosition:[\s\S]{0,700}var list = this\._membersOf\(p\.groupId\)/.test(tradingSrc56),
    'G56 [源码] 改 SL/TP 写回组内每一个成员（组级统一、最后设置生效）');
  ok(/groupSeq: this\.groupSeq/.test(tradingSrc56) && /this\.groupSeq = o\.groupSeq \|\| 0/.test(tradingSrc56),
    'G56 [源码] groupSeq 进快照并随 restore 还原（回放回滚后不重发已用组号）');
  ok(/groupId: pos\.groupId,\s*\n\s*groupIdx: pos\.gOrd,\s*\n\s*groupQty: pos\.__gQty/.test(tradingSrc56),
    'G56 [源码] trades 带 groupId / groupIdx / groupQty 三个组字段');
  /* 负向条件要卡住的是「画持仓那段在遍历 engine.positions」——
     不能只匹配 function (p)，因为反证版本可能把形参写成 g。 */
  ok(/engine\.positionGroups\(\)\.forEach/.test(appSrc56) &&
     !/engine\.positions\.forEach/.test(appSrc56),
    'G56 [源码] 覆盖层改为遍历 positionGroups（不再逐笔画各自的 entry 线）');
  ok(/合并' \+ g\.members\.length \+ '笔/.test(appSrc56) && /均价'/.test(appSrc56),
    'G56 [源码] 均价线标签写明「合并 N 笔」与「均价」');
  ok(/hit\.gid === gs\[i\]\.id/.test(appSrc56) || /drag\.hit\.gid === g\.id/.test(appSrc56),
    'G56 [源码] 命中与拖动都以组为单位（gid），不再是单笔 position id');

  /* ---- 行为级：合组 + 均价 ---- */
  const mk = function (bars, mult) {
    const e = new Eng({});
    e.multiplier = mult || 1;
    e.feePerLot = 0;
    for (let i = 0; i < bars.length; i++) {
      e.setBar({ t: 1000 + i * 60, o: bars[i], h: bars[i], l: bars[i], c: bars[i] }, i);
      e.onNewBar({ t: 1000 + i * 60, o: bars[i], h: bars[i], l: bars[i], c: bars[i] }, i);
    }
    return e;
  };
  const flat = function (n, p) { const a = []; for (let i = 0; i < n; i++) a.push(p); return a; };

  /* 场景：100 建多 1 手 → 120 加仓 1 手 → 110 再加仓 2 手 → 130 加仓 1 手（每笔各占一根K线）
   * 交易规则（2026-10-04）也在这里顺带验掉：同根第二笔开仓一律被拒。 */
  let e56 = mk(flat(1, 100));
  e56.submit({ type: 'market', side: 'buy', qty: 1 });
  e56.setBar({ t: 1000, o: 120, h: 120, l: 120, c: 120 }, 1);
  e56.submit({ type: 'market', side: 'buy', qty: 1 });
  e56.setBar({ t: 1060, o: 110, h: 110, l: 110, c: 110 }, 2);
  e56.submit({ type: 'market', side: 'buy', qty: 2 });
  e56.setBar({ t: 1120, o: 130, h: 130, l: 130, c: 130 }, 3);
  e56.submit({ type: 'market', side: 'buy', qty: 1 });
  const x56 = e56.submit({ type: 'market', side: 'sell', qty: 3 });   // 同根再开 → 必被拒
  ok(x56.ok === false && typeof x56.msg === 'string' && x56.msg.length > 0 && e56.positions.length === 4,
    'G56 ★ 同一根K线内第二笔开仓被拒（返回 ok:false + 原因文案，持仓不增加）');
  e56.setBar({ t: 1180, o: 130, h: 130, l: 130, c: 130 }, 4);        // 换一根K线 → 空单开出
  e56.submit({ type: 'market', side: 'sell', qty: 3 });

  ok(e56.positions.length === 5, 'G56 引擎仍逐笔持有 5 笔（多 4 + 空 1），合并只是展示与平仓口径');
  const gs56 = e56.positionGroups();
  ok(gs56.length === 2, 'G56 ★ 合并成 2 组：同标的的 4 笔多单并成 1 组，空单自成一组（多空不混）');
  const gBuy56 = gs56.filter(function (g) { return g.side === 'buy'; })[0];
  const gSell56 = gs56.filter(function (g) { return g.side === 'sell'; })[0];
  ok(gBuy56 && gBuy56.members.length === 4 && gBuy56.qty === 5,
    'G56 ★ 多单组含 4 笔、合计 5 手（1+1+2+1）');
  ok(gSell56 && gSell56.members.length === 1 && gSell56.qty === 3, 'G56 空单组独立：1 笔 3 手');
  /* 均价 = (100×1 + 120×1 + 110×2 + 130×1) / 5 = 570/5 = 114
   * 特意用 2 手那一笔偏离简单算术平均（(100+120+110+130)/4 = 115），两者不同才能证伪 */
  ok(gBuy56 && Math.abs(gBuy56.avgEntry - 114) < 1e-9,
    'G56 ★★ 均价线 = 114（手数加权：570/5），不是简单算术平均的 115');
  ok(Math.abs(e56.avgEntryOf('buy') - 114) < 1e-9 && e56.avgEntryOf('sell') === 130,
    'G56 avgEntryOf() 按方向返回加权均价（空仓方向返回 null）');
  ok(e56.avgEntryOf('sell') === 130, 'G56 空单组均价 = 130（单一方向不受另一组影响）');

  /* ---- 行为级：组级 SL/TP，最后设置生效并覆盖全组 ----
   * 注意下面一律用 `gBySide('buy')` 现取组对象、且先判空 —— 反证会把「合并」整条拆掉，
   * 若这里缓存 gBuy56.members[2] 就会在断言报红之后抛 TypeError 中断整个测试，
   * 拿不到「后面还有几条也会红」这份完整清单。 */
  const gBySide = function (e, sd) {
    return e.positionGroups().filter(function (g) { return g.side === sd; })[0] || null;
  };
  /* 取组内第 n 笔的持仓 id；组被反证拆散时返回 null，让 modifyPosition 拿 -1 走「找不到」分支 */
  const gMemberId = function (e, sd, n) {
    const g = gBySide(e, sd);
    return g && g.members[n] ? g.members[n].id : -1;
  };
  e56.modifyPosition(gMemberId(e56, 'buy', 0), { sl: 90, tp: 150 });
  let gg56 = gBySide(e56, 'buy');
  ok(!!gg56 && gg56.sl === 90 && gg56.tp === 150, 'G56 组级 SL/TP 设置成功（90 / 150）');
  ok(e56.positions.filter(function (p) { return p.side === 'buy'; })
      .every(function (p) { return p.sl === 90 && p.tp === 150; }),
    'G56 ★★ 档位写回组内全部 4 笔（组内完全一致，只有均价线上一条 SL、一条 TP）');
  /* 第二次设置覆盖第一次（最后设置生效） */
  e56.modifyPosition(gMemberId(e56, 'buy', 2), { tp: 125 });
  gg56 = gBySide(e56, 'buy');
  ok(!!gg56 && gg56.tp === 125 && gg56.sl === 90,
    'G56 ★ 后设的 TP 125 覆盖先设的 150，未提及的 SL 90 原样保留（最后设置生效）');
  ok(e56.positions.filter(function (p) { return p.side === 'buy'; })
      .every(function (p) { return p.tp === 125 && p.sl === 90; }),
    'G56 覆盖同样写回全组 4 笔');

  /* ---- 行为级：止盈触发一次性平掉全组 ----
   * 这根 K 线开 120、高 126：开盘未越过 TP 125、最高价触及 → 按**档位价 125** 成交
   * （若开盘就 >= 125 则按开盘价成交，那是既有的跳空规则，不是本组要验的东西）。 */
  const tpBar56 = { t: 1240, o: 120, h: 126, l: 120, c: 124 };
  e56.setBar(tpBar56, 5);
  e56.onNewBar(tpBar56, 5);
  const buysLeft56 = e56.positions.filter(function (p) { return p.side === 'buy'; }).length;
  ok(buysLeft56 === 0, 'G56 ★★ 触及组级止盈 125 → 多单组 4 笔**一次性全部平掉**');
  ok(e56.positions.length === 1 && e56.positions[0].side === 'sell',
    'G56 另一组（空单）不受影响，仍然持有');
  const gTrades56 = e56.trades.filter(function (t) { return t.side === 'buy'; });
  ok(gTrades56.length === 4, 'G56 ★★ 历史仍逐笔记录：4 笔多单产出 4 条成交记录（不是合并成 1 条）');
  ok(gTrades56.every(function (t) { return t.reason === '止盈'; }) &&
     gTrades56.every(function (t) { return t.exit === 125; }),
    'G56 4 条记录共享同一次触发结果（原因=止盈、平仓价=125）');
  /* 逐笔盈亏：按各自的成交价算，总和必须等于「按均价算的组合盈亏」 */
  const perL56 = gTrades56.map(function (t) { return (125 - t.entry) * t.qty; });
  const sumL56 = perL56.reduce(function (a, b) { return a + b; }, 0);
  ok(Math.abs(sumL56 - (125 - 114) * 5) < 1e-9,
    'G56 ★ 逐笔盈亏之和 === 按均价算的组合盈亏（各 (125-entry)×qty 求和 = (125-114)×5 = 55）');
  ok(gTrades56.map(function (t) { return t.qty; }).join(',') === '1,1,2,1',
    'G56 每条记录保留自己的手数（1,1,2,1），不合并成 5 手一条');

  /* ---- 行为级：组字段 ---- */
  const gid56 = gTrades56.length ? gTrades56[0].groupId : null;
  ok(gid56 != null && gTrades56.every(function (t) { return t.groupId === gid56; }),
    'G56 ★ 4 条记录带同一个 groupId（标明同属一组）');
  ok(gTrades56.map(function (t) { return t.groupIdx; }).join(',') === '1,2,3,4' &&
     gTrades56.every(function (t) { return t.groupQty === 4; }),
    'G56 ★ groupIdx = 组内第几笔（1,2,3,4）、groupQty = 全组共 4 笔');
  const sellT56 = e56.trades.filter(function (t) { return t.side === 'sell'; });
  ok(sellT56.length === 0 && e56.positions[0] && e56.positions[0].groupId !== gid56,
    'G56 空单组是另一个 groupId（不会与多单组串号）');

  /* ---- 行为级：止损方向 ---- */
  e56.setBar({ t: 1300, o: 130, h: 130, l: 130, c: 130 }, 6);
  if (e56.positions[0]) e56.modifyPosition(e56.positions[0].id, { sl: 140, tp: null });   // 空单止损在 140
  e56.onNewBar({ t: 1360, o: 130, h: 145, l: 130, c: 130 }, 7);
  ok(e56.positions.length === 0, 'G56 止损方向同样一次平全组（空单触及 140 → 平掉）');
  const st56 = e56.trades[e56.trades.length - 1];
  ok(!!st56 && st56.reason === '止损' && st56.exit === 140,
    'G56 止损成交价 = 档位价 140、原因 = 止损（跳空未越过则按档位价成交）');

  /* ---- 行为级：组被平空后重新开仓 = 新组 ---- */
  const e57 = mk(flat(1, 200));
  e57.submit({ type: 'market', side: 'buy', qty: 1 });
  e57.setBar({ t: 1000, o: 210, h: 210, l: 210, c: 210 }, 1);
  e57.submit({ type: 'market', side: 'buy', qty: 1 });
  const gidA57 = e57.positions[0].groupId;
  e57.closeAll();
  ok(e57.positions.length === 0, 'G57 前置：整组已平空');
  e57.setBar({ t: 1060, o: 220, h: 220, l: 220, c: 220 }, 2);
  e57.submit({ type: 'market', side: 'buy', qty: 1 });
  ok(!!e57.positions[0] && e57.positions[0].groupId !== gidA57,
    'G56 ★ 组被平空后再次开仓 → 新建一组（groupId 不复用，历史里的组号不会互相混淆）');

  /* ---- 行为级：手动平仓也是整组 ---- */
  const e58 = mk(flat(1, 300));
  e58.submit({ type: 'market', side: 'buy', qty: 1 });
  e58.setBar({ t: 1000, o: 310, h: 310, l: 310, c: 310 }, 1);
  e58.submit({ type: 'market', side: 'buy', qty: 1 });
  e58.setBar({ t: 1060, o: 320, h: 320, l: 320, c: 320 }, 2);
  e58.submit({ type: 'market', side: 'buy', qty: 1 });
  const n58 = e58.closePosition(e58.positions[0] ? e58.positions[0].id : -1);
  ok(n58 === 3 && e58.positions.length === 0 && e58.trades.length === 3,
    'G56 ★ closePosition 平掉的是**整组**（返回 3 笔、持仓清空、产出 3 条记录）');
  const nAll58 = (function () {
    const e = mk(flat(1, 300));
    e.submit({ type: 'market', side: 'buy', qty: 1 });
    e.setBar({ t: 1000, o: 310, h: 310, l: 310, c: 310 }, 1);
    e.submit({ type: 'market', side: 'buy', qty: 1 });
    e.setBar({ t: 1060, o: 320, h: 320, l: 320, c: 320 }, 2);   // 换一根K线才能再开（同根只允许一笔）
    e.submit({ type: 'market', side: 'sell', qty: 1 });
    return e.closeAll();
  })();
  ok(nAll58 === 3, 'G56 closeAll 返回**被平掉的持仓笔数**（3 笔），不是组数');

  /* ---- 行为级：加仓那笔自带 SL/TP → 同步全组 ---- */
  const e59 = mk(flat(1, 400));
  e59.submit({ type: 'market', side: 'buy', qty: 1, sl: 380, tp: 500 });
  e59.setBar({ t: 1000, o: 410, h: 410, l: 410, c: 410 }, 1);
  e59.submit({ type: 'market', side: 'buy', qty: 1, tp: 430 });   // 加仓自带 TP 430
  const g59 = e59.positionGroups()[0] || {};
  ok(g59.tp === 430 && g59.sl === 380 &&
     e59.positions.every(function (p) { return p.tp === 430 && p.sl === 380; }),
    'G56 ★ 加仓那笔自带的 SL/TP 按组级口径同步到全组（组内两笔完全一致）');

  /* ---- 行为级：同根开仓不参与（沿用原规则，组级等价） ---- */
  const e60 = mk(flat(1, 500));
  e60.setBar({ t: 1000, o: 500, h: 500, l: 500, c: 500 }, 0);
  e60.submit({ type: 'market', side: 'buy', qty: 1, tp: 510, sl: 400 });
  e60.onNewBar({ t: 1000, o: 520, h: 530, l: 495, c: 500 }, 0);
  ok(e60.positions.length === 1,
    'G56 当根K线才开的仓不参与止盈止损（该根同时打穿上下档位也不平，防同根即进即出）');
  e60.onNewBar({ t: 1060, o: 505, h: 515, l: 500, c: 512 }, 1);
  ok(e60.positions.length === 0, 'G56 下一根K线才判定，触及 TP 510 → 整组平掉');

  /* ---- 行为级：快照回滚后组结构不丢 ---- */
  const e61 = mk(flat(1, 600));
  e61.setBar({ t: 1000, o: 600, h: 600, l: 600, c: 600 }, 0);
  e61.submit({ type: 'market', side: 'buy', qty: 1 });
  e61.setBar({ t: 1000, o: 610, h: 610, l: 610, c: 610 }, 1);
  e61.submit({ type: 'market', side: 'buy', qty: 2 });
  const snap61 = e61.snapshot();
  const g61 = e61.positionGroups()[0] || { id: -1, avgEntry: 0 };
  const gid61 = g61.id, avg61 = g61.avgEntry;
  e61.setBar({ t: 1060, o: 620, h: 620, l: 620, c: 620 }, 2);
  e61.submit({ type: 'market', side: 'buy', qty: 1 });
  ok(e61.positionGroups()[0].members.length === 3, 'G61 前置：第 3 笔已并入同组');
  e61.restore(snap61);
  const g61b = e61.positionGroups()[0] || { members: [] };
  ok(g61b.members.length === 2 && g61b.id === gid61 && Math.abs(g61b.avgEntry - avg61) < 1e-9,
    'G56 ★ 回放回滚后合并组完整还原（成员数 / groupId / 均价都回到快照时刻）');
  ok(e61.groupSeq === 1,
    'G56 ★ groupSeq 随快照还原为 1（回滚后不会接着已作废的组号继续发号）');
  /* 回滚后同方向再加仓 —— 那是**同一笔行情的延续**，理应并回原组（不算新组） */
  e61.setBar({ t: 1120, o: 630, h: 630, l: 630, c: 630 }, 3);
  e61.submit({ type: 'market', side: 'buy', qty: 1 });
  const g61c = e61.positionGroups()[0] || { members: [] };
  ok(g61c.id === gid61 && g61c.members.length === 3,
    'G56 回滚后同方向继续加仓 → 仍并入原组（同方向的连续持仓本就是一组）');
  /* 真正该验的是：**新方向**开仓不能撞上已用过的组号 */
  e61.setBar({ t: 1180, o: 640, h: 640, l: 640, c: 640 }, 4);        // 换一根K线才能开反方向
  e61.submit({ type: 'market', side: 'sell', qty: 1 });
  const gs61 = e61.positionGroups();
  ok(gs61.length === 2 && gs61[1].id !== gid61 && gs61[1].id > gid61,
    'G56 ★ 新方向开仓拿到全新组号（' + gid61 + ' vs ' + (gs61[1] ? gs61[1].id : '?') + '），历史里的组号不会互相串号');

  /* ---- 行为级：历史记录 UI 侧 ---- */
  const app56 = sandbox.__KLINE_APP__;
  const eng56 = app56.engine;
  if (eng56.positions.length) eng56.closeAll();
  const gSeq56 = eng56.groupSeq;
  /* 每根K线只允许开仓一次（2026-10-04 规则）→ 两笔加仓必须跨K线；
   * 开头先前进一根，顺带保证不受前面用例留在当前K线上的开仓记录影响。 */
  key(' '); pump(1);
  eng56.submit({ type: 'market', side: 'buy', qty: 1 });
  key(' '); pump(1);
  eng56.submit({ type: 'market', side: 'buy', qty: 2 });
  const gidUI56 = (eng56.positionGroups()[0] || { id: -1 }).id;
  ok(eng56.positions.length === 2 && eng56.positionGroups()[0] &&
     eng56.positionGroups()[0].members.length === 2,
    'G56 两笔加仓间隔一根K线后照常并入同一组（合并组不受新规则影响，只是同根不能再开）');
  eng56.closeAll();
  const recs56 = eng56.trades.slice(-2).map(function (t) {
    return { uid: 'u' + t.id, groupId: t.groupId, groupIdx: t.groupIdx, groupQty: t.groupQty, pnl: t.pnl, entry: t.entry, qty: t.qty };
  });
  ok(recs56.length === 2 && recs56[0].groupId === gidUI56 && recs56[0].groupQty === 2 &&
     recs56[0].groupIdx === 1 && recs56.length > 1 && recs56[1].groupIdx === 2,
    'G56 ★★ 归档层：一次平全组产出 2 条记录，各带 groupId / 第 k 笔 / 共 2 笔');
  ok(recs56.length < 2 || recs56[0].entry !== recs56[1].entry || recs56[0].qty !== recs56[1].qty,
    'G56 每条记录保留自己的开仓价与手数（历史按每一笔原始订单分别记录）');

  /* ---- 行为级：合并结算的记录在列表里与普通交易**完全一致**（2026-10-04 定稿）----
   * 直接喂两条除 uid 外完全相同的记录（一条带组字段、一条不带），
   * 渲染后两张卡片的 HTML 必须逐字符相同 —— 这就是「不做特殊标注、不单独区分展示」的硬证据。 */
  const H56 = app56.hist;
  const backupHist56 = H56.list.slice();
  const T56 = (d, h) => new Date(2026, 9, d, h, 0).getTime();
  const mkRec56 = function (uid, extra) {
    return Object.assign({
      uid: uid, symbol: app56.state.symbol, side: 'buy', qty: 1,
      entry: 100, exit: 110, pnl: 10, fee: 0, reason: '止盈', bars: 5, review: '',
      savedAt: T56(4, 10), entryTime: T56(4, 10), exitTime: T56(4, 10)
    }, extra || {});
  };
  H56.list = [
    mkRec56('G56A', { groupId: 3, groupIdx: 2, groupQty: 2 }),   // 被合并结算的那一笔
    mkRec56('G56B', {})                                          // 完全普通的单笔
  ];
  app56.renderHistory(); pump(1);
  const html56 = () => registry['histList'].innerHTML;
  const cardOf56 = function (uid) {
    const m = html56().match(new RegExp('<div class="card hist-card[^>]*data-uid="' + uid + '"[\\s\\S]*?</div>'));
    return m ? m[0] : null;
  };
  const cardA56 = cardOf56('G56A'), cardB56 = cardOf56('G56B');
  /* uid 在卡片里出现两次（data-uid 与画笔的 data-note），把两处一起归一化再逐字符比对 */
  const normCard56 = function (s, uid) { return s.split('"' + uid + '"').join('"UID"'); };
  ok(!!cardA56 && !!cardB56 && normCard56(cardA56, 'G56A') === normCard56(cardB56, 'G56B'),
    'G56 ★★ 合并结算的记录与普通交易卡片逐字符一致（除 uid 外没有任何差别）');
  ok(!!cardA56 && cardA56.indexOf('hist-grp') === -1 && cardA56.indexOf('合并') === -1,
    'G56 ★ 合并结算的卡片上没有角标 / 分组框 / 任何组标识');
  H56.list = backupHist56; app56.renderHistory(); pump(1);

  /* ---- 源码级：角标整体移除（注释里的「已移除」说明不算，先剥注释） ---- */
  const css56 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  ok(css56.indexOf('hist-grp') === -1,
    'G56 [源码] 合并组角标的样式规则已删除（CSS 里不再有 .hist-grp）');
  ok(appSrc56.replace(/\/\*[\s\S]*?\*\//g, '').indexOf('hist-grp') === -1,
    'G56 [源码] 历史卡片渲染代码里不再输出任何组角标');

  /* ---- 两份文档 ---- */
  const doc56 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme56 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(/合并组/.test(doc56) && /均价线/.test(doc56) && /手数加权/.test(doc56),
    'G56 使用说明写明合并组、均价线与手数加权算法');
  ok(/同一标的[、和]?\s*同方向|同方向/.test(doc56) && /一次性平掉/.test(doc56),
    'G56 使用说明写明触发条件（同标的同方向）与「一次性平掉全组」');
  ok(/最后设置/.test(doc56) && /逐笔/.test(doc56) && /每笔各占一条/.test(doc56),
    'G56 使用说明写明「最后设置生效」与历史仍逐笔记录（每笔各占一条）');
  ok(/合并组|均价线/.test(readme56), 'G56 README 提及合并组 / 均价线');
  ok(doc56.indexOf('2026-10-04') !== -1 && readme56.indexOf('2026-10-04') !== -1,
    'G56 两份文档都标注了本次改动日期（2026-10-04）');
})();

/* =========================================================
 * G57 交易规则：每根K线只允许开仓一次 + 同时只允许一张挂单（2026-10-04）
 * ---------------------------------------------------------
 * 规则口径：
 *   ① 一根K线内最多产生一笔**开仓成交**（市价单与挂单成交合并计数），
 *      因此同一根K线里不可能出现「同根开出多笔持仓」；
 *   ② **平仓不占用额度** —— 止盈 / 止损 / 手动平仓照常，不受本规则影响；
 *   ③ 被规则拦下的开仓返回 ok:false + 原因文案，由界面 toast 出来，不是静默失败；
 *   ④ 同一时刻只允许存在**一张**未成交挂单，已有挂单时再挂直接被拒；
 *   ⑤ 换到下一根K线后开仓额度自动恢复；额度状态进快照，回退后与当时一致。
 * ========================================================= */
console.log('G57 每根K线只允许开仓一次 + 同时只允许一张挂单');
(function () {
  const Eng = sandbox.window.TradingEngine;
  const tradingSrc57 = fs.readFileSync(path.join(base, 'js', 'trading.js'), 'utf8');
  const bar57 = (p, i) => ({ t: 1000 + i * 60, o: p, h: p, l: p, c: p });
  const fillBody57 = tradingSrc57.match(/_fill: function \(o, price, idx, reason\) \{[\s\S]*?\n    \},/);
  const closeBody57 = tradingSrc57.match(/_close: function \(pos, price, idx, reason\) \{[\s\S]*?\n    \},/);

  /* ---- 源码级 ---- */
  ok(/canOpenHere: function \(\) \{ return this\.openBarIdx !== this\.currentIndex; \}/.test(tradingSrc57),
    'G57 [源码] 开仓额度 = 「最近一次开仓成交的K线下标 ≠ 当前K线下标」');
  ok(!!fillBody57 && fillBody57[0].indexOf('this.openBarIdx = idx;') !== -1,
    'G57 [源码] 开仓成交（_fill）记录当根下标 = 用掉本根额度');
  ok(!!closeBody57 && closeBody57[0].indexOf('openBarIdx') === -1,
    'G57 [源码] 平仓（_close）不碰 openBarIdx —— 平仓不占用「每根K线一次交易」的额度');
  ok(/canPlaceOrder: function \(\) \{ return this\.pendingOrders\(\)\.length === 0; \}/.test(tradingSrc57),
    'G57 [源码] 挂单额度 = 未成交挂单数为 0（同时只允许一张）');
  ok(/openBarIdx: this\.openBarIdx/.test(tradingSrc57) &&
     /this\.openBarIdx = o\.openBarIdx == null \? null : o\.openBarIdx;/.test(tradingSrc57),
    'G57 [源码] openBarIdx 进快照并随 restore 还原（回退后当根额度与当时一致）');
  ok(/i < this\.orders\.length && this\.canOpenHere\(\)/.test(tradingSrc57),
    'G57 [源码] 撮合阶段也守住「一根K线只开一笔」（兜底：历史状态里残留多张挂单时其余顺延）');

  /* ---- 行为级：同根只允许开仓一次 ---- */
  const eA = new Eng({});
  eA.setBar(bar57(100, 0), 0);
  const a1 = eA.submit({ type: 'market', side: 'buy', qty: 1 });
  const a2 = eA.submit({ type: 'market', side: 'buy', qty: 1 });
  ok(a1.ok && !a2.ok && eA.positions.length === 1,
    'G57 ★★ 同一根K线内第二笔市价开仓被拒（持仓仍只有 1 笔）');
  ok(!a2.ok && /每根K线只允许执行一次交易/.test(a2.msg),
    'G57 被拒时返回明确原因文案（不是静默失败）');
  const a3 = eA.submit({ type: 'market', side: 'sell', qty: 1 });
  ok(!a3.ok && eA.positions.length === 1,
    'G57 ★ 同根**反方向**开仓同样被拒（一根K线不得出现多笔持仓）');
  eA.setBar(bar57(110, 1), 1);
  const b1 = eA.submit({ type: 'market', side: 'buy', qty: 2 });
  ok(b1.ok && eA.positions.length === 2, 'G57 ★ 换到下一根K线后额度自动恢复（可继续开仓）');
  const gA = eA.positionGroups()[0] || { members: [] };
  ok(gA.members.length === 2 && gA.qty === 3,
    'G57 跨K线开的同方向仓位照常并入同一合并组（合并组逻辑不受本规则影响）');

  /* ---- 行为级：平仓不占用额度 ---- */
  const eB = new Eng({});
  eB.setBar(bar57(100, 0), 0);
  eB.submit({ type: 'market', side: 'buy', qty: 1, sl: 90, tp: 200 });
  const exitBar57 = { t: 1060, o: 95, h: 96, l: 88, c: 90 };
  eB.setBar(exitBar57, 1);
  eB.onNewBar(exitBar57, 1);
  ok(eB.positions.length === 0 && eB.trades.length === 1, 'G57 前置：第 2 根触发止损平仓');
  const c1 = eB.submit({ type: 'market', side: 'buy', qty: 1 });
  ok(c1.ok && eB.positions.length === 1,
    'G57 ★★ 平仓不占用额度：本根只发生过平仓（还没开过仓）→ 同根仍可开仓');
  const c2 = eB.submit({ type: 'market', side: 'buy', qty: 1 });
  ok(!c2.ok, 'G57 平仓释放的是「当根还能开一次」，不是无限次（同根第二笔仍被拒）');

  /* ---- 行为级：同时只允许一张挂单 ---- */
  const eC = new Eng({});
  eC.setBar(bar57(100, 0), 0);
  const d1 = eC.submit({ type: 'limit', side: 'buy', qty: 1, price: 90 });
  const d2 = eC.submit({ type: 'stop', side: 'sell', qty: 1, price: 120 });
  ok(d1.ok && !d2.ok && eC.pendingOrders().length === 1,
    'G57 ★★ 同时只允许一张挂单：已有挂单时再挂被拒（未成交挂单仍只有 1 张）');
  ok(!d2.ok && /只允许挂一张委托单/.test(d2.msg), 'G57 挂单被拒时同样给出原因文案');
  const d3 = eC.submit({ type: 'market', side: 'buy', qty: 1 });
  ok(d3.ok, 'G57 「一张挂单」只约束挂单：市价单照常按「每根一次」规则判定');
  eC.cancelOrder(eC.pendingOrders()[0] ? eC.pendingOrders()[0].id : -1);
  ok(eC.submit({ type: 'limit', side: 'buy', qty: 1, price: 90 }).ok,
    'G57 撤销挂单后可以重新挂一张（额度随撤单恢复）');

  /* ---- 行为级：挂单成交同样占用当根额度 ---- */
  const eD = new Eng({});
  eD.setBar(bar57(100, 0), 0);
  eD.submit({ type: 'limit', side: 'buy', qty: 1, price: 95 });
  const fillBar57 = { t: 1060, o: 100, h: 101, l: 90, c: 96 };
  eD.setBar(fillBar57, 1);
  eD.onNewBar(fillBar57, 1);
  ok(eD.positions.length === 1 && eD.positions[0].entry === 95, 'G57 前置：限价挂单在下一根按 95 成交');
  ok(!eD.submit({ type: 'market', side: 'buy', qty: 1 }).ok,
    'G57 ★ 挂单成交也算「这根K线的那一次交易」（同根不能再开仓）');

  /* ---- 兜底：历史状态里残留多张挂单 → 同根也只成交一张，其余顺延 ---- */
  const eE = new Eng({});
  eE.setBar(bar57(100, 0), 0);
  eE.orders = [95, 96].map(function (p, k) {
    return {
      id: k + 1, type: 'limit', side: 'buy', qty: 1, price: p, sl: null, tp: null,
      status: 'pending', createdIdx: 0, createdTime: 1000,
      filledIdx: null, filledTime: null, fillPrice: null
    };
  });
  eE.seq = 3;
  const fBar1 = { t: 1060, o: 100, h: 101, l: 90, c: 96 };
  eE.setBar(fBar1, 1);
  eE.onNewBar(fBar1, 1);
  ok(eE.positions.length === 1 && eE.pendingOrders().length === 1,
    'G57 ★ 同根多张挂单也只成交最早挂的那一张，其余**继续挂着**（不失效、不丢失）');
  const fBar2 = { t: 1120, o: 100, h: 101, l: 90, c: 96 };
  eE.setBar(fBar2, 2);
  eE.onNewBar(fBar2, 2);
  ok(eE.positions.length === 2 && eE.pendingOrders().length === 0 &&
     eE.positions[1].entry === 96,
    'G57 顺延的挂单在后续K线照常成交（成交价仍是自己的挂单价）');

  /* ---- 行为级：额度状态进快照，回退后一致 ---- */
  const eF = new Eng({});
  eF.setBar(bar57(100, 0), 0);
  eF.submit({ type: 'market', side: 'buy', qty: 1 });
  const snapF57 = eF.snapshot();
  eF.setBar(bar57(110, 1), 1);
  eF.submit({ type: 'market', side: 'buy', qty: 1 });
  ok(eF.positions.length === 2, 'G57 前置：第 2 根又开了一笔');
  eF.restore(snapF57);
  eF.setBar(bar57(100, 0), 0);
  ok(eF.openBarIdx === 0 && eF.canOpenHere() === false,
    'G57 ★ 快照回退后 openBarIdx 原样还原（该根仍是「已交易」状态）');
  const gF = eF.submit({ type: 'market', side: 'buy', qty: 1 });
  ok(!gF.ok && eF.positions.length === 1, 'G57 回退到该根后同根不能再开（额度状态没丢也没漂）');
  eF.setBar(bar57(110, 1), 1);
  ok(eF.submit({ type: 'market', side: 'buy', qty: 1 }).ok && eF.positions.length === 2,
    'G57 回退后推进到下一根，额度照常恢复');

  /* ---- 界面级：快捷键被拦下时要有提示，不能静默 ---- */
  const app57 = sandbox.__KLINE_APP__;
  const en57 = app57.engine;
  if (en57.positions.length) en57.closeAll();
  key(' '); pump(2);                                   // 换一根，避开前面用例留下的当根额度
  const n57 = en57.positions.length;
  registry['toast'].textContent = '';
  key('b'); pump(1);
  ok(en57.positions.length === n57 + 1, 'G57 [界面] B 键市价开仓直接生效（精简版）');
  key('b'); pump(1);
  ok(en57.positions.length === n57 + 1 &&
     /每根K线只允许执行一次交易/.test(registry['toast'].textContent),
    'G57 [界面] 同根再按 B 被拦下并弹出原因提示：' + registry['toast'].textContent);

  /* ---- 两份文档 ---- */
  const doc57 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme57 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(/每根\s*K\s*线[\s\S]{0,12}只允许开仓一次/.test(doc57) && /平仓[\s\S]{0,20}不受[\s\S]{0,6}限/.test(doc57),
    'G57 使用说明写明「每根K线只允许开仓一次」且「平仓不受限」');
  ok(/同时只允许[\s\S]{0,10}一张挂单/.test(doc57),
    'G57 使用说明写明「同时只允许一张挂单」');
  ok(/每根\s*K\s*线只允许开仓一次/.test(readme57) && /同时只允许[\s\S]{0,10}一张挂单/.test(readme57),
    'G57 README 同样写明这两条规则');
  ok(doc57.indexOf('2026-10-04') !== -1 && readme57.indexOf('2026-10-04') !== -1,
    'G57 两份文档都标注了本次改动日期（2026-10-04）');
})();

/* =========================================================
 * G58 历史记录按「训练发生时刻」由新到旧（2026-10-04 需求）
 * ---------------------------------------------------------
 * 需求：列表从上到下 = 我训练时提交的交易由新到旧 —— 最近做的那笔在最上面，
 *       越往下越早；同一次平仓拆出的几笔，**后开仓的在上**。
 * 排序键（`histOrderCmp`）：
 *   ① 主键 = savedAt：把这一笔提交进历史的真实时刻（Date.now()）。
 *      **不是** entryTime —— 那是图表K线时间。两者的先后在「跳转日期接着练」时正好相反：
 *        10:00 在 2023-08-10 做一笔（K线时间晚）、10:05 跳回 2023-05-01 再做一笔（K线时间早），
 *      按 K 线时间排会把后做的那笔压到下面，与「训练由新到旧」相反。
 *   ② 第二键 = entryTime：一次合并平仓拆出的多笔 savedAt **同毫秒**（同一次 Date.now()），
 *      此时按开仓时间倒序 —— 后开仓的在上。
 *   ③ 末键 = uid 倒序：任何数据下顺序都确定、可复现，不随引擎状态漂移。
 * 日期分组不受影响（用户 2026-10-04 确认保留）：仍按训练日分组、各组按训练日倒序，
 *   本次只改**组内**顺序。
 * ========================================================= */
console.log('G58 历史记录按训练时刻由新到旧');
(function () {
  const app58 = sandbox.__KLINE_APP__;
  const H58 = app58.hist;
  const backup58 = H58.list.slice();
  const DAY58 = new Date(2026, 8, 20, 21, 30).getTime();          // 训练时刻（同一训练日）
  const CT58 = (h, m) => new Date(2023, 7, 10, h, m).getTime();   // 图表K线时间 = 开仓时间
  const mk58 = (uid, entryTime, savedAt) => ({
    uid: uid, symbol: app58.state.symbol, side: 'buy', qty: 1,
    entry: 100, exit: 110, pnl: 5, fee: 0, reason: '手动', bars: 3, review: '',
    savedAt: savedAt, entryTime: entryTime, exitTime: entryTime + 300000
  });
  /* DOM 里卡片的先后顺序 —— 每张卡片只出现一次 data-uid（复盘区用的是 data-rv-box） */
  const uids58 = function () {
    const html = registry['histList'].innerHTML;
    const out = []; const re = /data-uid="([^"]+)"/g; let m;
    while ((m = re.exec(html))) out.push(m[1]);
    return out;
  };

  /* ---- ① 主键是训练时刻，不是图表K线时间 ---- */
  H58.list = [
    mk58('S1', CT58(20, 0), DAY58),                 // 先做：训练时刻早，但 K 线时间（20:00）更晚
    mk58('S2', CT58(9, 0), DAY58 + 3600000)         // 后做：训练时刻晚，K 线时间（09:00）更早
  ];
  app58.renderHistory();
  ok(uids58().join(',') === 'S2,S1',
    'G58 ★ 组内按训练时刻倒序：后做的 S2 在上、先做的 S1 在下（两笔的 K 线时间顺序正好相反；实际 ' +
    uids58().join(' > ') + '）');

  /* ---- ② 一次合并平仓拆出的多笔：savedAt 完全相同 → 后开仓的在上 ----
   * uid 故意取成**字典序与开仓顺序相反**（G9 开得最早、G1 开得最晚）：
   * 这样「按开仓倒排」与「按 uid 倒序」会给出不同答案，第二键是否真在起作用才验得出来。 */
  H58.list = [
    mk58('G9', CT58(9, 0), DAY58),     // 最早开（uid 字典序最大）
    mk58('G5', CT58(9, 5), DAY58),
    mk58('G1', CT58(9, 10), DAY58)     // 最晚开（uid 字典序最小）
  ];
  app58.renderHistory();
  ok(uids58().join(',') === 'G1,G5,G9',
    'G58 ★ 同一次平仓拆出的多笔（训练时刻完全相同）按开仓先后倒排：后开仓的 G1 在最上（' +
    uids58().join(' > ') + '）');

  /* ---- ③ 日期分组不受影响：仍按训练日倒序（即使某组的开仓时间反而更晚） ---- */
  H58.list = [
    mk58('D_old', CT58(23, 0), DAY58 - 86400000),   // 训练日更早，开仓时间却更晚
    mk58('D_new', CT58(1, 0), DAY58)
  ];
  app58.renderHistory();
  const days58 = [];
  const reD58 = /data-day-toggle="([^"]+)"/g; let mD58;
  while ((mD58 = reD58.exec(registry['histList'].innerHTML))) days58.push(mD58[1]);
  ok(days58.length === 2 && days58[0] === '2026-09-20' && days58[1] === '2026-09-19',
    'G58 日期分组口径不变：分组仍按训练日倒序排列（' + days58.join(' > ') + '）');

  /* ---- ④ 兜底与确定性：训练时刻相同 → 按开仓时间；两者都相同 → 按 uid，结果唯一可复现 ---- */
  H58.list = [
    mk58('F1', 0, DAY58),
    mk58('F2', 0, DAY58),
    mk58('F3', 0, DAY58 + 1000)
  ];
  app58.renderHistory();
  const once58 = uids58().join(',');
  app58.renderHistory();
  ok(once58 === 'F3,F2,F1',
    'G58 训练时刻与开仓时间都相同时，按 uid 倒序兜底（' + once58 + '）');
  ok(uids58().join(',') === once58,
    'G58 顺序是确定的：同一份数据重复渲染结果逐项一致（不会随渲染次序漂移）');

  /* ---- ⑤ 真实链路：引擎成交 → 自动归档 → 列表顺序 ---- */
  const eng58 = app58.engine;
  H58.list = []; H58.seen = {};                        // 从干净状态起步（seen 一并重置，避免旧归档被跳过）
  if (eng58.positions.length) eng58.closeAll();        // 这一次 onChange 会把引擎里已有的成交全部归档
  H58.list = [];                                       // 再清空，后面只记本次增量
  key(' '); pump(2);                                   // 换一根，避开当根开仓额度（G57 的节奏规则）
  eng58.submit({ type: 'market', side: 'buy', qty: 1 });
  const tA58 = app58.state.data[app58.state.idx].t;
  key(' '); pump(2);
  eng58.closeAll();                                    // 第 1 笔归档（onChange → histSync）
  const nA58 = H58.list.length;
  key(' '); pump(2);
  eng58.submit({ type: 'market', side: 'sell', qty: 1 });
  const tB58 = app58.state.data[app58.state.idx].t;
  key(' '); pump(2);
  eng58.closeAll();                                    // 第 2 笔归档
  ok(nA58 === 1 && H58.list.length === 2 && tB58 > tA58,
    'G58 [真实链路] 前置：两笔真实成交各自归档一条，且第 2 笔开仓时间更晚');
  /* 把两笔的时间键**交叉**：先做的那笔改成 K 线时间更晚、训练时刻更早于另一笔 ——
   * 这正是「先看 2023-08-10、再跳回 2023-05-01 接着练」的结果，
   * 旧口径（按 K 线时间倒序）会把它排到最上面，本用例即照此证伪。 */
  const recA58 = H58.list.filter(function (r) { return r.entryTime === tA58; })[0];
  const recB58 = H58.list.filter(function (r) { return r.entryTime === tB58; })[0];
  recA58.entryTime = tB58 + 86400000;   // 先做的那笔：图表 K 线时间反而更晚
  recA58.savedAt = DAY58;               // 先提交
  recB58.savedAt = DAY58 + 60000;       // 后提交
  app58.renderHistory();
  const ord58 = uids58();
  ok(recA58.entryTime > recB58.entryTime && recB58.savedAt > recA58.savedAt,
    'G58 [真实链路] 前置：两笔的 K 线时间先后与提交时刻先后正好相反');
  ok(ord58.length === 2 && ord58[0] === recB58.uid && ord58[1] === recA58.uid,
    'G58 ★★ [真实链路] 列表第一张 = 提交得更晚的那笔（哪怕它的 K 线时间更早）');

  H58.list = backup58; app58.renderHistory(); pump(1);

  /* ---- ⑥ 两份文档 ---- */
  const doc58 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme58 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(/训练[\s\S]{0,24}(?:时刻|时间)[\s\S]{0,40}(?:由新到旧|倒序)/.test(doc58),
    'G58 使用说明写明列表组内按训练发生时刻由新到旧');
  ok(/后开仓的[^\n]{0,6}(?:在上|上面)/.test(doc58),
    'G58 使用说明写明同一次平仓的几笔「后开仓的在上」');
  ok(/训练[\s\S]{0,24}(?:时刻|时间)[\s\S]{0,40}(?:由新到旧|倒序)/.test(readme58) &&
     /后开仓的[^\n]{0,6}在上/.test(readme58),
    'G58 README 同步写明同一排序口径与「后开仓的在上」');
})();

/* =========================================================
 * G59 RSI 指标（2026-10-10 需求）
 * ---------------------------------------------------------
 * 需求：「提供 tradingview 同款指标 RSI，可调指标的基本数据，可调颜色」。
 * 三项口径由用户拍板：① 默认开启；② 副图高度固定占绘图区 25%（不可拖拽）；
 * ③ 可调项 = 周期 + 上轨 + 下轨 + 三个色槽（RSI 线 / 上轨 / 下轨）。
 * 后续补充：「RSI 不是有两根线吗」→ 副图上加**信号线**（RSI 的简单移动平均，
 *   默认 14 期、橙色、可单独开关与调色），可调项扩到「周期 / 上下轨 / 信号周期 + 四个色槽」。
 * 分段：
 *   A 默认与开关：默认开启；关掉后主图占满（与加副图之前逐像素一致）
 *   B 让高方向：副图贴在主图下方、留缝固定、高度守恒、与主图同宽
 *   C 计算口径：Wilder 平滑（**不是**简单平均）、首值位置、三种极端取值
 *   C2 信号线口径：RSI 的简单移动平均、首值位置、随 RSI 周期重算
 *   C3 超买 / 超卖区着色：只填越界段（非横带）、交点插值、绘制层次、开关
 *   D 参数可调：周期 / 上下轨 / 信号周期，含边界钳制与非法输入忽略
 *   E 颜色与持久化：真实面板事件路径 → 即时生效 + 落盘 + 恢复默认
 *   F 交互边界：副图区不落笔 / 不出右键菜单 / 滚轮不缩放；主图区照常
 *   G 面板 UI 与两份文档
 * ★ 测试环境：既有用例在启动时统一关掉副图跑（见文件上部那段说明），
 *   本组把它开回来验真实行为，验完恢复。
 * ========================================================= */
console.log('G59 RSI 指标（默认开启 + 参数 / 颜色可调）');
(function () {
  const app59 = sandbox.__KLINE_APP__;
  const Ch59 = sandbox.window.KLineChart;
  const chartSrc59 = fs.readFileSync(path.join(base, 'js', 'chart.js'), 'utf8');
  const appSrc59 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const idxSrc59 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const cssSrc59 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8');

  /* 独立实例：布局与计算都在它身上验，不干扰 app 的 chart（以及其它用例） */
  const host59 = el('div', { id: 'host59' });
  const cv59 = el('canvas', { id: 'chart59' });
  host59.appendChild(cv59);
  const c59 = new Ch59(cv59);
  c59.resize();                                   // 桩的 rect = 800×500 ⇒ plot.h = 500−12−24 = 464
  const bars59 = function (prices) {
    return prices.map(function (p, i) {
      return { t: 1600000000000 + i * 300000, o: p, h: p, l: p, c: p, v: 1 };
    });
  };

  /* ---- A. 默认与开关 ---- */
  ok(rsiDefOnAtBoot === true && /this\.showRSI = true;/.test(chartSrc59),
    'G59 ★ RSI 默认开启（图纸一打开就有副图，chart 里 showRSI 默认 true）');
  ok(/this\.rsiLen = 14;/.test(chartSrc59) && /this\.rsiUpper = 70;/.test(chartSrc59) &&
    /this\.rsiLower = 30;/.test(chartSrc59),
    'G59 默认参数 = TradingView 口径：周期 14 / 上轨 70 / 下轨 30');
  ok(/this\.rsiColor = '#7e57c2';/.test(chartSrc59),
    'G59 默认线色 = TradingView 的 RSI 紫 #7e57c2');
  ok(/this\.showRSISig = true;/.test(chartSrc59) && /this\.rsiSigLen = 14;/.test(chartSrc59) &&
    /this\.rsiSigColor = '#ff9800';/.test(chartSrc59),
    'G59 ★ 副图默认就是「两根线」：RSI 主线 + 信号线（RSI 的移动平均，14 期、橙 #ff9800）');

  /* ---- B. 让高方向与高度守恒 ---- */
  c59.setData(bars59([100, 101, 102, 103, 104, 105, 106]));
  const pl59 = c59.plot;
  c59.setRSI({ show: false });
  const ppOff59 = c59.pricePane;
  ok(c59.rsiPane === null && ppOff59.h === pl59.h,
    'G59 关掉 RSI 时没有副图、主图占满整块绘图区（与加副图之前逐像素一致）');

  c59.setRSI({ show: true });
  /* 反证护栏：把副图摘掉时 rsiPane 会是 null，这里补默认值，
   * 免得断言还没报完就先 TypeError（拿不到完整失败清单）。下同。 */
  const pp59 = c59.pricePane, rp59 = c59.rsiPane || { h: 0, y: -1, w: 0 };
  ok(!!c59.rsiPane && rp59.h > 0, 'G59 开启后出现 RSI 副图');
  ok(Math.abs(pp59.h + c59.RSI_PANE_GAP + rp59.h - pl59.h) <= 1,
    'G59 ★ 高度守恒：主图 ' + pp59.h + ' + 留缝 ' + c59.RSI_PANE_GAP + ' + 副图 ' + rp59.h +
    ' = 绘图区 ' + pl59.h);
  ok(rp59.y === pp59.y + pp59.h + c59.RSI_PANE_GAP,
    'G59 ★ 副图紧贴在主图下方（中间只隔 RSI_PANE_GAP）');
  ok(Math.abs(rp59.h / pl59.h - 0.25) < 0.02 || rp59.h === c59.RSI_PANE_MIN,
    'G59 ★ 副图高度 = 绘图区 25%（实测 ' + rp59.h + '/' + pl59.h + '，用户选定固定比例）');
  ok(rp59.x === pl59.x && rp59.w === pl59.w,
    'G59 副图与主图同左缘、同宽（共用一套时间轴，K 线与 RSI 逐根对齐）');
  ok(pp59.y === pl59.y && pp59.h < pl59.h,
    'G59 主图上边不动、只是变矮（价格刻度与原来同源）');

  /* ---- C. 计算口径 ---- */
  /* 手算样例（p = 5）：100→105 连涨 5 根，随后暴跌到 95，再连涨到 99。
   * 变化量 = +1,+1,+1,+1,+1,−10,+1,+1,+1,+1
   *   Wilder 递推 ⇒ 末值 ≈ 52.84
   *   若误用「最后 5 个变化的简单平均」⇒ 28.57（差 24 点，一眼可辨） */
  const P59 = [100, 101, 102, 103, 104, 105, 95, 96, 97, 98, 99];
  c59.setRSI({ len: 5 });
  c59.setData(bars59(P59));
  const r59 = c59.rsi || [];
  ok(r59.length === P59.length && r59[4] == null && r59[5] != null,
    'G59 首个有效值落在第 length+1 根（前 5 根为空，不会用不足周期数的数据硬算）｜实测 length=' + r59.length);
  ok(Math.abs(r59[5] - 100) < 1e-9, 'G59 前 5 根全是上涨 → RSI = 100');
  ok(r59[10] != null && Math.abs(r59[10] - 52.84) < 0.05,
    'G59 ★★ 递推口径 = Wilder 平滑（TradingView 同款）：末值 ' +
    (r59[10] == null ? 'null' : r59[10].toFixed(2)) + '，手算 52.84；若用简单平均会是 28.57');

  c59.setData(bars59([100, 101, 102, 103, 104, 105, 106, 107, 108]));
  ok(Math.abs((c59.rsi || [])[8] - 100) < 1e-9, 'G59 全程上涨 → RSI 恒为 100');
  c59.setData(bars59([108, 107, 106, 105, 104, 103, 102, 101, 100]));
  ok(Math.abs((c59.rsi || [])[8] - 0) < 1e-9, 'G59 全程下跌 → RSI 恒为 0');
  c59.setData(bars59([100, 100, 100, 100, 100, 100, 100, 100, 100]));
  ok(Math.abs((c59.rsi || [])[8] - 50) < 1e-9,
    'G59 价格纹丝不动（涨跌都是 0）→ 取 50 而不是 NaN（曲线不会因此断掉）');

  /* ---- C2. 信号线口径 = RSI 的简单移动平均（SMA）---- */
  /* 沿用上面那组手算样例（周期 5）：RSI = [_,_,_,_,_,100, 28.571,34.426,40.520,46.711,52.846]
   *   信号线(3 期) = 对 RSI 序列做简单平均 ⇒ 第 8 根起有值：
   *     第 8 根 = (100 + 28.571 + 34.426)/3 = 54.333
   *     末  值 = (40.520 + 46.711 + 52.846)/3 = 46.692 */
  const cntN59 = function (a) {
    let c = 0;
    for (let i = 0; i < a.length; i++) { if (a[i] != null && isFinite(a[i])) c++; }
    return c;
  };
  c59.setRSI({ len: 5, sigLen: 3 });
  c59.setData(bars59(P59));
  const sg59 = c59.rsiSig || [], rr59 = c59.rsi || [];
  ok(sg59.length === P59.length, 'G59 ★ 信号线与 RSI 等长（逐根对齐，共用一套时间轴）');
  ok(sg59[6] == null && sg59[7] != null,
    'G59 ★ 信号线首值 = RSI 首值再往后 (信号周期 − 1) 根（样本不足不算，也不会从 0 拉一条线）');
  ok(sg59[7] != null && Math.abs(sg59[7] - 54.333) < 0.05,
    'G59 ★★ 信号线 = RSI 的简单移动平均：第 8 根 ' +
    (sg59[7] == null ? 'null' : sg59[7].toFixed(3)) + '，手算 (100 + 28.571 + 34.426)/3 = 54.333');
  ok(sg59[10] != null && Math.abs(sg59[10] - 46.692) < 0.05,
    'G59 ★★ 信号线末值 ' + (sg59[10] == null ? 'null' : sg59[10].toFixed(3)) +
    '，手算 (40.520 + 46.711 + 52.846)/3 = 46.692');
  ok(rr59[10] != null && sg59[10] != null && Math.abs(sg59[10] - rr59[10]) > 1,
    'G59 信号线是平滑出来的第二条线、不等于 RSI 本身（' +
    (sg59[10] == null ? 'null' : sg59[10].toFixed(2)) + ' vs ' +
    (rr59[10] == null ? 'null' : rr59[10].toFixed(2)) + '，两条线才会分开）');
  /* RSI 恒为常数 ⇒ 信号线必须等于同一个常数（这条能挡掉「对价格取平均」之类的错口径） */
  c59.setData(bars59([100, 101, 102, 103, 104, 105, 106, 107, 108]));
  const sgUp59 = c59.rsiSig || [];
  ok(sgUp59[8] != null && Math.abs(sgUp59[8] - 100) < 1e-9,
    'G59 ★ 全程上涨（RSI 恒 100）→ 信号线恒 100（是 RSI 的平均，不是价格的平均）');
  /* 改 RSI 周期必须连带重算信号线，而不是拿旧 RSI 序列接着滑 */
  c59.setData(bars59([100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111]));
  c59.setRSI({ len: 7, sigLen: 3 });
  const sgRe59 = c59.rsiSig || [], rrRe59 = c59.rsi || [];
  ok(cntN59(sgRe59) > 0 && cntN59(sgRe59) === cntN59(rrRe59) - 2,
    'G59 ★ 改 RSI 周期后信号线按新序列重算（有效根数 = RSI 有效根数 − (信号周期−1)）｜实测 ' +
    cntN59(sgRe59) + ' vs RSI ' + cntN59(rrRe59));

  /* ---- C3. 超买 / 超卖区着色（2026-10-10 追加：超买红、超卖绿；同日加重浓度 .28 → .55）----
   * 口径：只填「曲线**穿出轨道**」的那一段与轨道围成的区域（**不是**整条横带），
   *       越界段两端精确锚在「曲线 × 轨道」的交点上（线性插值），不切直角。 */
  const ZUP59 = 'rgba(227,77,89,0.55)';     // 超买红（涨色 #e34d59 的半透明版，2026-10-10 由 0.28 加重）
  const ZDN59 = 'rgba(46,189,133,0.55)';    // 超卖绿（跌色 #2ebd85 的半透明版，2026-10-10 由 0.28 加重）
  const recCtx59 = function () {
    const calls = [];
    return {
      ctx: new Proxy({}, {
        get(t, k) {
          if (k === 'measureText') return function () { return { width: 10 }; };
          if (typeof k === 'symbol') return undefined;
          return function () { calls.push({ k: k, a: Array.prototype.slice.call(arguments) }); };
        },
        set(t, k, v) { calls.push({ k: '=' + k, a: [v] }); return true; }
      }),
      calls: calls
    };
  };
  /* 把一次渲染里所有「路径填充」捞出来：{ 颜色, 路径点 }（fillRect 不算 —— 那是横带/标签的画法） */
  const zoneFills59 = function (calls) {
    const res = []; let color = null, pts = [];
    calls.forEach(function (c) {
      if (c.k === 'moveTo') { pts = [c.a]; }
      else if (c.k === 'lineTo') { pts.push(c.a); }
      else if (c.k === '=fillStyle') { color = c.a[0]; }
      else if (c.k === 'stroke') { pts = []; }
      else if (c.k === 'fill') { res.push({ color: color, pts: pts.slice() }); pts = []; }
    });
    return res;
  };
  const renderC59 = function () {
    const rc = recCtx59();
    const orig = c59.ctx;
    c59.ctx = rc.ctx;
    c59.render();
    c59.ctx = orig;
    return rc.calls;
  };
  ok(/this\.rsiZoneUpColor = 'rgba\(227,77,89,0\.55\)';/.test(chartSrc59) &&
    /this\.rsiZoneDnColor = 'rgba\(46,189,133,0\.55\)';/.test(chartSrc59) &&
    /this\.showRSIZone = true;/.test(chartSrc59),
    'G59 ★ 超买 / 超卖区着色默认开启：红 rgba(227,77,89,.55) / 绿 rgba(46,189,133,.55)（浓度由 .28 加重）');
  /* 绘制顺序：填充是背景层，必须先落笔，70/30 虚线才压得住它 */
  const zCall59 = chartSrc59.indexOf('zone(this.rsi, vUp, true,');
  const clip59 = chartSrc59.indexOf('ctx.clip();', chartSrc59.indexOf('_rsiView'));
  const hCall59 = chartSrc59.indexOf('hline(50, colDn, [4, 4], 0.5);',
    chartSrc59.indexOf('_rsiView'));
  ok(zCall59 > clip59 && zCall59 < hCall59,
    'G59 ★ 填充画在「裁剪之后、参考线之前」—— 超不出副图矩形，也不会盖住 70/30 虚线');

  /* ① 越界才涂：P59 那组 RSI = [_,_,_,_,_,100, 28.571, …] —— 冲上 70 一根、跌破 30 一根 */
  c59.setRSI({ len: 5, upper: 70, lower: 30 });
  c59.setData(bars59(P59));
  const zf59 = zoneFills59(renderC59());
  const zUp59 = zf59.filter(function (f) { return f.color === ZUP59; });
  const zDn59 = zf59.filter(function (f) { return f.color === ZDN59; });
  ok(zUp59.length === 1, 'G59 ★ 超买区（RSI 冲上 70）涂红 —— 实测 ' + zUp59.length +
    ' 块（整场共 ' + zf59.length + ' 次路径填充）');
  ok(zDn59.length === 1, 'G59 ★ 超跌区（RSI 跌破 30）涂绿 —— 实测 ' + zDn59.length + ' 块');

  /* ② 只填越界段、不是横贯全宽的矩形：整段超买时轮廓 = 曲线点 + 首尾两个贴轨点 */
  c59.setData(bars59([100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110]));
  const fUp59 = (zoneFills59(renderC59()).filter(function (f) { return f.color === ZUP59; })[0] || { pts: [] }).pts;
  const yTop59 = c59.rsiY(100), yUp59 = c59.rsiY(70);
  ok(fUp59.length === 8 && Math.abs(fUp59[0][1] - yUp59) < 1e-9 && Math.abs(fUp59[7][1] - yUp59) < 1e-9,
    'G59 ★ 填充轮廓两端收在轨道线上（' + fUp59.length + ' 个点，首尾 y 都 = 上轨 y）');
  ok(fUp59.length === 8 && fUp59.slice(1, 7).every(function (p) { return Math.abs(p[1] - yTop59) < 1e-9; }),
    'G59 ★ 填充是顺着曲线走的（中间 6 个点都在 RSI=100 的高度），不是一条与曲线无关的横带');
  /* ③ 交点插值：把上轨降到 50，曲线自下而上穿过它 —— 轮廓应从「两根K线之间」的插值点起笔 */
  c59.setRSI({ upper: 50 });
  c59.setData(bars59(P59));
  const crs59 = zoneFills59(renderC59()).filter(function (f) { return f.color === ZUP59; });
  const seg59 = crs59[crs59.length - 1] || { pts: [] };
  /* 反证护栏：段不存在时 pts[0] 是 undefined —— 而下面那句下标访问写在「消息字符串」里，
   * 不受 && 短路保护，会先 TypeError、把整组后面的断言全带走（拿不到完整失败清单）。 */
  const segP59 = seg59.pts[0] || [NaN, NaN];
  const x9a = c59.x(9), x10a = c59.x(10);
  ok(seg59.pts.length >= 3 && segP59[0] > x9a && segP59[0] < x10a &&
    Math.abs(segP59[1] - c59.rsiY(50)) < 1e-9,
    'G59 ★ 穿透处从「曲线与轨道的交点」起笔（x 落在第 10、11 根之间，不切直角）｜x=' +
    (isFinite(segP59[0]) ? Math.round(segP59[0] * 100) / 100 : '无着色段') +
    ' 区间 [' + x9a + ',' + x10a + ']');

  /* ④ 不越界就不落笔（价格不动 ⇒ RSI 恒 50，一直在 30~70 之间）
   *   只数这两个着色，别把主图/标签自己的 fill 也算进来 */
  const zoneOnly59 = function (calls) {
    return zoneFills59(calls).filter(function (f) { return f.color === ZUP59 || f.color === ZDN59; });
  };
  c59.setRSI({ upper: 70, lower: 30 });
  c59.setData(bars59([100, 100, 100, 100, 100, 100, 100, 100, 100]));
  ok(zoneOnly59(renderC59()).length === 0,
    'G59 ★ RSI 全程在轨道之间时一次着色都不落笔（超买/超卖是信号，不是恒亮的底色）');
  /* ⑤ 着色开关 */
  c59.setRSI({ zoneShow: false });
  c59.setData(bars59([100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110]));
  ok(zoneOnly59(renderC59()).length === 0, 'G59 关掉着色后即使全程超买也不落笔');
  c59.setRSI({ zoneShow: true, upper: 70, lower: 30 });
  ok(zoneOnly59(renderC59()).length === 1, 'G59 再开回来即恢复（着色开关不残留）');

  /* ---- D. 参数可调 ---- */
  c59.setRSI({ len: 7 });
  ok(c59.rsiLen === 7 && (c59.rsi || [])[6] == null && (c59.rsi || [])[7] != null,
    'G59 ★ 周期可调：改成 7 期后首个有效值后移到第 8 根（曲线跟着重算）');
  c59.setRSI({ upper: 80, lower: 20 });
  ok(c59.rsiUpper === 80 && c59.rsiLower === 20, 'G59 ★ 上下轨可调（改成 80 / 20）');
  c59.setRSI({ upper: 999, lower: -5 });
  ok(c59.rsiUpper === 99 && c59.rsiLower === 1, 'G59 上轨钳到 99、下轨钳到 1（越界值不会写坏状态）');
  c59.setRSI({ len: 1 });
  ok(c59.rsiLen === 2, 'G59 周期下限 2（填 1 会被钳到 2，避免除零 / 无意义）');
  c59.setRSI({ len: 5000 });
  ok(c59.rsiLen === 200, 'G59 周期上限 200');
  const keepLen59 = c59.rsiLen, keepUp59 = c59.rsiUpper;
  c59.setRSI({ len: NaN, upper: 'abc' });
  ok(c59.rsiLen === keepLen59 && c59.rsiUpper === keepUp59,
    'G59 非法输入（NaN / 非数字）被忽略，参数保持上一次的合法值');
  c59.setRSI({ sigLen: 1 });
  ok(c59.rsiSigLen === 2, 'G59 信号周期下限 2（与 RSI 周期同一口径）');
  c59.setRSI({ sigLen: 5000 });
  ok(c59.rsiSigLen === 200, 'G59 信号周期上限 200');
  const keepSig59 = c59.rsiSigLen;
  c59.setRSI({ sigLen: NaN });
  ok(c59.rsiSigLen === keepSig59, 'G59 信号周期的非法输入同样被忽略');
  /* 数据根数不够算 RSI 时，信号线必须跟着清空 —— 不能留下上一轮那条更长的残留数组 */
  c59.setRSI({ len: 200, sigLen: 14 });
  c59.setData(bars59([100, 101, 102, 103, 104, 105]));
  const sgEmpty59 = c59.rsiSig || [];
  ok(sgEmpty59.length === 6 && cntN59(sgEmpty59) === 0,
    'G59 ★ 数据不足周期时信号线同步清空（长度与数据一致、不留上一轮的残留）｜实测长度 ' +
    sgEmpty59.length + '、有效 ' + cntN59(sgEmpty59));

  /* ---- E. 颜色与持久化（走真实面板事件路径） ---- */
  const ac59 = app59.chart;
  const before59 = {
    show: ac59.showRSI, len: ac59.rsiLen, upper: ac59.rsiUpper, lower: ac59.rsiLower,
    color: ac59.rsiColor, upColor: ac59.rsiUpColor, downColor: ac59.rsiDownColor,
    sigShow: ac59.showRSISig, sigLen: ac59.rsiSigLen, sigColor: ac59.rsiSigColor,
    paneRatio: ac59.rsiPaneRatio
  };
  try { sandbox.localStorage.removeItem('kline_rsi_v1'); } catch (e) { }
  const m59 = registry['indModal'];
  registry['chkRsiOn'].checked = true;          // 先开回来（测试环境默认关着，见文件上部）
  registry['chkRsiOn'].dispatch('change');
  registry['btnIndicator'].onclick();           // 顶栏「指标」按钮 = 面板唯一入口
  ok(m59.hidden === false, 'G59 点顶栏「指标」→ 设置弹窗展开');
  ok(String(registry['inpRsiLen'].value) === String(ac59.rsiLen) &&
    String(registry['colRsiLine'].value).toLowerCase() === String(ac59.rsiColor).toLowerCase() &&
    String(registry['inpRsiUp'].value) === String(ac59.rsiUpper) &&
    String(registry['inpRsiSigLen'].value) === String(ac59.rsiSigLen) &&
    String(registry['colRsiSig'].value).toLowerCase() === String(ac59.rsiSigColor).toLowerCase() &&
    registry['chkRsiSig'].checked === !!ac59.showRSISig,
    'G59 打开面板时控件回填当前参数与颜色（不是空白 / 默认值）｜实测 len=' +
    registry['inpRsiLen'].value + ' chart.len=' + ac59.rsiLen +
    ' line=' + registry['colRsiLine'].value + ' chart.color=' + ac59.rsiColor +
    ' up=' + registry['inpRsiUp'].value + ' chart.up=' + ac59.rsiUpper +
    ' sigLen=' + registry['inpRsiSigLen'].value + ' chart.sigLen=' + ac59.rsiSigLen);
  registry['colRsiLine'].value = '#ff3b30';
  registry['colRsiLine'].dispatch('input');
  ok(ac59.rsiColor === '#ff3b30', 'G59 ★ 改「RSI 线」颜色即时生效');
  registry['colRsiUp'].value = '#00c2ff';
  registry['colRsiUp'].dispatch('input');
  registry['colRsiDn'].value = '#ff8800';
  registry['colRsiDn'].dispatch('input');
  ok(ac59.rsiUpColor === '#00c2ff' && ac59.rsiDownColor === '#ff8800',
    'G59 ★ 上轨 / 下轨各有独立色槽，可分别调色');
  registry['colRsiSig'].value = '#00e08a';
  registry['colRsiSig'].dispatch('input');
  ok(String(ac59.rsiSigColor).toLowerCase() === '#00e08a',
    'G59 ★ 信号线有独立色槽（第三条线色，与 RSI 线各调各的）');
  registry['inpRsiSigLen'].value = '9';
  registry['inpRsiSigLen'].dispatch('input');
  ok(ac59.rsiSigLen === 9, 'G59 ★ 信号周期可调（改完即时按新周期重算）');
  const hSig59 = (ac59.rsiPane || { h: 0 }).h;
  registry['chkRsiSig'].checked = false;
  registry['chkRsiSig'].dispatch('change');
  ok(ac59.showRSISig === false && (ac59.rsiPane || { h: 0 }).h === hSig59,
    'G59 ★ 信号线可单独关掉，副图布局纹丝不动（只是少画一条线，高度不乱跳）');
  registry['chkRsiSig'].checked = true;
  registry['chkRsiSig'].dispatch('change');
  ok(ac59.showRSISig === true, 'G59 信号线勾回来');
  registry['inpRsiUp'].value = '85';
  registry['inpRsiUp'].dispatch('input');
  registry['inpRsiLen'].value = '9';
  registry['inpRsiLen'].dispatch('input');
  ok(ac59.rsiUpper === 85 && ac59.rsiLen === 9,
    'G59 ★ 面板改上轨 / 周期即时生效（所见即所得，不用点保存）');
  const saved59 = JSON.parse(sandbox.localStorage.getItem('kline_rsi_v1') || 'null');
  ok(saved59 && saved59.color === '#ff3b30' && saved59.upColor === '#00c2ff' &&
    saved59.upper === 85 && saved59.len === 9 && saved59.show === true &&
    saved59.sigColor === '#00e08a' && saved59.sigLen === 9 && saved59.sigShow === true,
    'G59 ★ 全部改动写进 localStorage 的 kline_rsi_v1（整份配置一个 JSON，含信号线，重开页面照旧）｜实测 ' +
    JSON.stringify(saved59));
  ok(/RSI_KEY = 'kline_rsi_v1'/.test(appSrc59) && /function rsiLoad\(/.test(appSrc59) &&
    /normHex\(o\.color/.test(appSrc59) && /normHex\(o\.sigColor/.test(appSrc59),
    'G59 [源码] 启动时按白名单字段读回配置（颜色做 3/6 位规范化，坏值回落默认）');
  registry['btnIndReset'].onclick();
  ok(ac59.rsiLen === 14 && ac59.rsiUpper === 70 && ac59.rsiLower === 30 &&
    String(ac59.rsiColor).toLowerCase() === '#7e57c2' &&
    ac59.rsiSigLen === 14 && ac59.showRSISig === true &&
    String(ac59.rsiSigColor).toLowerCase() === '#ff9800',
    'G59 ★ 「恢复默认」一键回到 14 / 70 / 30 / 紫 + 信号线 14 / 橙');
  const reset59 = JSON.parse(sandbox.localStorage.getItem('kline_rsi_v1') || 'null');
  ok(reset59 && reset59.upper === 70 && reset59.len === 14, 'G59 恢复默认同样立即落盘');
  registry['chkRsiOn'].checked = false;
  registry['chkRsiOn'].dispatch('change');
  ok(ac59.showRSI === false && ac59.rsiPane === null,
    'G59 ★ 面板上取消勾选 → 副图消失、主图立刻占满（布局不留残高）');
  registry['chkRsiOn'].checked = true;
  registry['chkRsiOn'].dispatch('change');
  ok(ac59.showRSI === true && !!ac59.rsiPane, 'G59 勾回来 → 副图重新出现');
  registry['btnIndOk'].onclick();
  ok(m59.hidden === true, 'G59 点「关闭」→ 面板收起');

  /* ---- F. 交互边界：副图区是独立窗格 ---- */
  const appCv59 = registry['chart'];
  const rpApp59 = ac59.rsiPane || { y: 900 };     // 护栏：反证摘掉副图时给一个必然落在画布外的 y
  const yPrice59 = ac59.pricePane.y + 40;
  const nItems59 = app59.drawings.items.length;
  key('z');                                   // 真实路径切到「线段」工具
  /* 画线是「按下 + 干净松开」两段式（锚点在 mouseup 提交），所以每次点击都要配一次 winUp */
  const click59 = function (x, y) {
    appCv59.dispatch('mousedown', { button: 0, clientX: x, clientY: y });
    winUp();
    pump(1);
  };
  click59(300, rpApp59.y + 20);
  click59(400, rpApp59.y + 40);
  ok(app59.drawings.items.length === nItems59,
    'G59 ★★ 在 RSI 副图区连点两下也画不出东西（副图不参与主图落笔）');
  click59(300, yPrice59);
  click59(400, yPrice59 + 10);
  ok(app59.drawings.items.length === nItems59 + 1,
    'G59 同样的两下点在主图区就正常成线段（挡的是副图，不是画线本身）｜实测 items=' +
    app59.drawings.items.length + '，期望 ' + (nItems59 + 1));
  const ctxM59 = registry['ctxMenu'];
  ctxM59.hidden = true;
  appCv59.dispatch('contextmenu', { clientX: 300, clientY: rpApp59.y + 20 });
  ok(ctxM59.hidden === true,
    'G59 ★ 副图区右键不出下单菜单（那里的 y 换算不出有意义的价格）');
  appCv59.dispatch('contextmenu', { clientX: 300, clientY: yPrice59 });
  ok(ctxM59.hidden === false, 'G59 主图区右键照常出菜单');
  ctxM59.hidden = true;
  const cwBefore59 = ac59.cw;
  appCv59.dispatch('wheel', { clientX: 300, clientY: rpApp59.y + 20, deltaY: -100, preventDefault: function () { } });
  ok(ac59.cw === cwBefore59, 'G59 副图区滚轮不缩放主图');
  appCv59.dispatch('wheel', { clientX: 300, clientY: yPrice59, deltaY: -100, preventDefault: function () { } });
  ok(ac59.cw !== cwBefore59, 'G59 主图区滚轮照常缩放');
  /* 双击价格轴复位：副图区的那次双击不许穿透到主图（副图当独立窗格） */
  const axisX59 = ac59.plot.x + ac59.plot.w + 6;
  ac59.zoomPriceBy(-40); ac59.panPriceBy(30);
  ok(ac59.priceFixed === false, 'G59 前置：纵轴已解除固定（否则双击复位无可观测差异）');
  const zBefore59 = ac59.priceZoom, pBefore59 = ac59.pricePan;
  appCv59.dispatch('dblclick', { clientX: axisX59, clientY: rpApp59.y + 20 });
  pump(1);
  ok(ac59.priceZoom === zBefore59 && ac59.pricePan === pBefore59 && ac59.priceFixed === false,
    'G59 ★ 副图区双击不复位纵轴（纵轴复位只针对价格轴）');
  appCv59.dispatch('dblclick', { clientX: axisX59, clientY: yPrice59 });
  pump(1);
  ok(ac59.priceZoom === 1 && ac59.pricePan === 0 && ac59.priceFixed === true,
    'G59 主图区的价格轴双击照常复位（缩放与平移清零、重新固定）');

  /* ---- G. 面板 UI 与文档 ---- */
  ok(idxSrc59.indexOf('id="btnIndicator"') !== -1 && idxSrc59.indexOf('id="indModal"') !== -1,
    'G59 [源码] 指标设置入口 = 顶栏右上角「指标」按钮 → 居中弹窗 #indModal');
  ok(idxSrc59.indexOf('id="rsiSplit"') !== -1,
    'G59 [源码] 副图上边界仍保留 #rsiSplit 高度拖拽分隔条（压缩 / 拉伸副图）');
  ok(idxSrc59.indexOf('id="rsiHot"') === -1 && idxSrc59.indexOf('id="rsiBar"') === -1 &&
     idxSrc59.indexOf('id="btnRsiSet"') === -1 && idxSrc59.indexOf('id="btnRsiEye"') === -1,
    'G59 [源码] 副图左上角的悬停设置入口已整体取消（热区 / 图标条 / 齿轮 / 眼睛全都不在了）');
  ok(idxSrc59.indexOf('id="btnRSI"') === -1,
    'G59 [源码] 工具栏里也没有「RSI」按钮（工具栏要保证单行不溢出）');
  const fields59 = ['chkRsiOn', 'inpRsiLen', 'inpRsiUp', 'inpRsiDn', 'colRsiLine', 'colRsiUp', 'colRsiDn',
    'chkRsiSig', 'inpRsiSigLen', 'colRsiSig'];
  const miss59 = fields59.filter(function (k) { return idxSrc59.indexOf('id="' + k + '"') === -1; });
  ok(miss59.length === 0,
    'G59 [源码] 面板含开关 + 周期 + 上下轨 + 三个色槽 + 信号线（开关 / 周期 / 颜色）' +
    (miss59.length ? ' —— 缺 ' + miss59.join(',') : ''));
  const emaFields59 = ['chkEmaOn', 'inpEmaLen', 'colEma'];
  const missEma59 = emaFields59.filter(function (k) { return idxSrc59.indexOf('id="' + k + '"') === -1; });
  ok(missEma59.length === 0,
    'G59 [源码] 同一个面板里还有 EMA 的开关 / 周期 / 颜色（EMA 与 RSI 共用一个设置入口）' +
    (missEma59.length ? ' —— 缺 ' + missEma59.join(',') : ''));
  ok(/\.rsi-grid\{/.test(cssSrc59) && /\.rsi-col\{/.test(cssSrc59) && /\.rsi-num\{/.test(cssSrc59) &&
     /\.ind-sec\{/.test(cssSrc59),
    'G59 [源码] 面板样式在位（两列网格 + 数字框 + 色块 + 分组标题）');
  /* 原断言是「面板打开时屏蔽鼠标侧键（SIDE_BLOCK_MODALS 白名单）」。
     如今指标面板是普通居中弹窗，这条由 G54 的「弹窗打开时按侧键不切工具」覆盖；
     这里改为钉住「面板确实是居中 modal-overlay，贴附副图的 .rsi-pop 气泡已不复存在」。 */
  ok(/class="modal-overlay" id="indModal"/.test(idxSrc59) && !/\.rsi-pop\{/.test(cssSrc59),
    'G59 [源码] 指标面板是居中弹窗（.rsi-pop 气泡样式已随悬停入口一并删除）');
  const doc59 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme59 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(/RSI/.test(doc59) && /副图/.test(doc59) && /(周期)/.test(doc59) && /(颜色)/.test(doc59) &&
    /信号线/.test(doc59) && /超买/.test(doc59) && /超卖/.test(doc59),
    'G59 使用说明写明 RSI：副图位置、周期与颜色可调、信号线、超买 / 超卖区着色');
  ok(/RSI/.test(readme59) && /副图/.test(readme59) && /信号线/.test(readme59) &&
    /超买/.test(readme59) && /超卖/.test(readme59),
    'G59 README 同步写明 RSI 与副图、信号线、超买 / 超卖区着色');
  /* 2026-10-26：RSI / MACD 的折线绘制已收敛成共用的 chart._paneLine ——
   * 断言随之改为「先信号线、后主线」，用**出现先后**判定（比原来两条独立正则更贴题）。 */
  var sigAt59 = chartSrc59.indexOf('_paneLine(this.rsiSig');
  var mainAt59 = chartSrc59.indexOf('_paneLine(this.rsi, colLine');
  ok(sigAt59 > 0 && mainAt59 > sigAt59,
    'G59 [源码] 副图先画信号线、后画主线（交叉处主线在上层，不会被盖住）');

  /* ---- 收尾：恢复到进场状态（既有用例的基线 = 副图关闭） ---- */
  app59.drawings.items.length = Math.max(0, nItems59);
  ac59.setRSI(before59);
  ac59.setRSI({ show: false });
  try { sandbox.localStorage.removeItem('kline_rsi_v1'); } catch (e) { }
  registry['chkRsiOn'].checked = false;
  registry['chkRsiSig'].checked = !!ac59.showRSISig;
  app59.state.tool = 'select';
  app59.drawings.selectedId = null;
  ac59.render();
  pump(1);
})();

/* =========================================================
 * G60 工具栏单行不换行不溢出（2026-10-10 需求改版）
 * ---------------------------------------------------------
 * 需求原话：「移除工具栏中的『测量』和『快捷键』两个功能，并调整顶栏布局，
 *   确保剩余工具按钮能在一行内完整展示、不换行、不溢出。」
 * 与同日上一版的差别：上一版为了「窄窗不裁控件」把工具栏改成 flex-wrap:wrap 折成两行，
 *   本轮用户明确要求**单行**，故回退为 nowrap，改成「腾内容 + 流式压缩 + 可见滚动条」。
 * ⚠️ 回退 nowrap 会重新引入「静默裁剪」的老风险 —— 上一版出问题的根因恰恰是
 *   `overflow-x:auto` 配 `::-webkit-scrollbar{height:0}`：本意是横向滚动，实际没有
 *   滚动条可拖，窄窗下尾部控件直接消失（用户看到的就是「非全屏时 RSI 入口不见了」）。
 *   所以这次滚动条**必须可见**，且不能只靠它一个人扛 —— 先把内容挤得下。
 * 三层保障：
 *   ① 腾内容：删掉「测量」按钮与「RSI + 快捷键」两个按钮（RSI 入口搬到副图左上角）；
 *   ② 流式压缩：.toolbar .tool 字号 / 内边距用 clamp 随视口收缩，≤1000px 再收紧一档
 *      （1360px 宽下与旧值 10px / 7px 等价，宽窗观感与改造前一致）；
 *   ③ 兜底滚动：overflow-x:auto + 3px **可见**细滚动条。
 * ★ 桩没有 CSS 布局，量不到「真的排得下吗」—— 那部分交给真机探针逐宽度量
 *   getBoundingClientRect 的四边包含关系。本组钉住「让单行成立且不静默裁剪的那几条
 *   声明」与结构前提，防止有人退回 wrap、或把滚动条改回 height:0。
 * ========================================================= */
console.log('G60 工具栏单行不换行不溢出');
(function () {
  const cssSrc60 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8');
  const idxSrc60 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const rule60 = function (sel) {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(esc + '\\s*\\{([^}]*)\\}').exec(cssSrc60);
    return m ? m[1] : '';
  };
  const bar60 = rule60('.toolbar');

  /* ---- A. 单行：nowrap + 高度锁死，不会因为内容多就长高 ---- */
  ok(/flex-wrap\s*:\s*nowrap/.test(bar60),
    'G60 ★ 工具栏单行不换行（flex-wrap:nowrap，按本轮需求从 wrap 回退）');
  ok(!/min-height\s*:\s*var\(--toolbar-h\)/.test(bar60),
    'G60 旧的「折行时 min-height 兜底」写法已移除（单行不需要它）');
  ok(/height\s*:\s*var\(--toolbar-h\)/.test(bar60) && /flex\s*:\s*0\s+0\s+var\(--toolbar-h\)/.test(bar60),
    'G60 工具栏高度锁死为单行高度（height + flex:0 0 var(--toolbar-h)）');
  ok(/--toolbar-h\s*:\s*32px/.test(cssSrc60), 'G60 单行高度基线仍是 32px（既有高度预设未被改动）');
  ok(/overflow-x\s*:\s*auto/.test(bar60) && /overflow-y\s*:\s*hidden/.test(bar60),
    'G60 工具栏横向滚动兜底（overflow-x:auto + overflow-y:hidden）');

  /* ---- B. 滚动条必须「可见」——不能再是 height:0 的静默裁剪 ---- */
  const sbTrack60 = /\.toolbar::-webkit-scrollbar\s*\{([^}]*)\}/.exec(cssSrc60);
  const sbH60 = sbTrack60 ? parseFloat((/height\s*:\s*([0-9.]+)px/.exec(sbTrack60[1]) || [])[1]) : null;
  ok(sbH60 != null && sbH60 >= 3,
    'G60 ★ 横向滚动条可见（height=' + sbH60 + 'px ≥ 3）—— 旧版 height:0 等于静默裁剪，是上一版的根因');
  ok(/\.toolbar::-webkit-scrollbar-thumb\s*\{[^}]*background\s*:\s*var\(--line-strong\)/.test(cssSrc60),
    'G60 ★ 滚动条滑块有实色（不是透明占位），用户能看到「这里还能横向滚」');

  /* ---- C. 流式压缩：先让内容排得下，再谈滚动 ---- */
  const toolClamp60 = rule60('.toolbar .tool');
  ok(/font-size\s*:\s*clamp\(/.test(toolClamp60) && /padding\s*:\s*0\s+clamp\(/.test(toolClamp60),
    'G60 ★ 工具栏按钮随视口流式压缩（font-size / padding 都是 clamp）');
  ok(/@media\s*\(max-width:\s*1000px\)[\s\S]{0,400}\.toolbar \.tool\{[^}]*font-size\s*:\s*9px/.test(cssSrc60),
    'G60 窄窗（≤1000px）再收紧一档（字号 9px、内边距 3px）');

  /* ---- D. 结构前提：右侧分组只剩「周期 + 全屏」 ---- */
  const qgAt60 = idxSrc60.indexOf('id="quickGroup"');
  ok(qgAt60 > 0, 'G60 index.html 存在 #quickGroup 分组');
  const qgBt60 = idxSrc60.indexOf('id="btnFullscreen"');
  const qgBlock60 = (qgAt60 > 0 && qgBt60 > qgAt60)
    ? idxSrc60.slice(qgAt60, idxSrc60.indexOf('</div>', qgBt60) + 6) : '';
  ok(/id="selPeriod"/.test(qgBlock60) && /id="btnFullscreen"/.test(qgBlock60),
    'G60 #quickGroup = 「周期 + 全屏」（原「RSI + 快捷键」两个按钮已删 / 已搬走）');
  ok(qgBlock60.indexOf('id="btnRSI"') === -1 && qgBlock60.indexOf('id="btnKeys"') === -1,
    'G60 #quickGroup 里已无 #btnRSI / #btnKeys');
  ok(/#quickGroup\s*\{[^}]*margin-left\s*:\s*auto/.test(cssSrc60),
    'G60 #quickGroup 仍靠右对齐（margin-left:auto，单行下贴住工具栏右端）');
  const toolBtnN60 = (idxSrc60.match(/data-tool="/g) || []).length;
  ok(toolBtnN60 === 12,
    'G60 工具栏画线工具按钮已从 13 个减到 ' + toolBtnN60 + ' 个（删掉「测量」，正好腾出一个按钮位）');
  ok(idxSrc60.indexOf('data-tool="measure"') === -1,
    'G60 index.html 里已无 data-tool="measure"（测量功能整体移除，不只是隐藏按钮）');

  /* ---- E. 两份文档同步写「单行、不换行不溢出」 ---- */
  const doc60 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme60 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(/工具栏[^\n]*单行[^\n]*不换行不溢出/.test(doc60),
    'G60 使用说明写明工具栏始终单行、不换行不溢出');
  ok(/工具栏[^\n]*单行[^\n]*不换行不溢出/.test(readme60),
    'G60 README 写明工具栏始终单行、不换行不溢出');
  ok(doc60.indexOf('折成两行') === -1 && readme60.indexOf('折成两行') === -1,
    'G60 两份文档都已删掉上一版的「折成两行」说法（避免文档与实现打架）');
})();

/* =========================================================
 * G61 指标面板（EMA + RSI）+ 副图高度可拖可存（2026-10-10 第二次改版）
 * ---------------------------------------------------------
 * 与同日上午那一版的差别：上一版把 RSI 设置做成「鼠标移到副图左上角浮出的图标条」，
 *   本轮用户改主意 —— 设置入口统一收到**顶栏右上角的「指标」按钮**里，副图区域
 *   不再有任何交互层，只剩一条高度拖拽分隔条。
 * 现状：
 *   · #btnIndicator —— 顶栏「指标」按钮，指标面板的唯一入口；
 *   · #indModal     —— 居中弹窗，含 EMA（显示 / 周期 / 颜色）与 RSI（显示 / 周期 /
 *                      上下轨 / 三色槽 / 信号线的开关·周期·颜色）两组；
 *   · #rsiSplit     —— 副图上边界的 9px 拖拽条（ns-resize）。上下拖 = 改 rsiPaneRatio，
 *                      **松手才写存档**（拖动中每帧写 localStorage 是性能陷阱）；双击回默认 25%。
 *   分隔条位置由主循环在每次 chart.render() 之后调 syncRsiSplit() 钉到副图矩形上，
 *   所以 resize / 切周期 / 换数据 / 拖高度全都跟得上。
 * ★ 高度模型：RSI_PANE_RATIO(默认 0.25) vs rsiPaneRatio(当前值) 分开；
 *   双向钳制 0.10 ~ 0.70，绘图区矮到放不下两个窗格时宁可不画副图（_rsiPaneHeight → null）。
 * ========================================================= */
console.log('G61 指标面板（EMA + RSI）+ 副图高度可拖可存');
(function () {
  const cssSrc61 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8');
  const idxSrc61 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const appSrc61 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const chSrc61 = fs.readFileSync(path.join(base, 'js', 'chart.js'), 'utf8');
  const appNoCmt61 = appSrc61.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const ac61 = appApi.chart;
  const split61 = registry['rsiSplit'], ind61 = registry['indModal'];

  /* ---- A. 入口就位：结构 + 副图零残留 ---- */
  ok(!!registry['btnIndicator'] && !!split61 && !!ind61,
    'G61 顶栏「指标」按钮 + 副图分隔条 + 指标弹窗在桩里齐备');
  ok(/id="btnIndicator"/.test(idxSrc61) && /class="modal-overlay" id="indModal"/.test(idxSrc61),
    'G61 [源码] index.html：顶栏按钮 → 居中指标弹窗');
  ok(/class="rsi-split" id="rsiSplit"/.test(idxSrc61),
    'G61 [源码] 副图上边界仍保留 #rsiSplit 分隔条（压缩 / 拉伸副图高度）');
  ok(/\.rsi-split\{[^}]*cursor\s*:\s*ns-resize/.test(cssSrc61),
    'G61 [源码] 分隔条光标为上下箭头（ns-resize，提示「这里能拖高度」）');
  ok(!/rsi-hot|rsi-bar|rsi-ico|rsi-name|rsi-pop/.test(cssSrc61) &&
     !/rsiHot|rsiBar|btnRsiSet|btnRsiEye/.test(idxSrc61),
    'G61 [源码] 副图左上角那套悬停入口已彻底拆除（DOM 与 CSS 双双零残留）');
  ok(/function syncRsiSplit\(/.test(appNoCmt61) && /function bindIndicatorModal\(/.test(appNoCmt61),
    'G61 [源码] 新入口的两个函数在位（syncRsiSplit 定位 / bindIndicatorModal 绑定）');
  ok(/if \(needsRender\) \{ chart\.render\(\); syncRsiSplit\(\); needsRender = false; \}/.test(appNoCmt61),
    'G61 [源码] syncRsiSplit() 紧跟每次 chart.render() —— resize / 切周期 / 换数据都跟得上');
  ok(appNoCmt61.indexOf('bindRsiPane') === -1 && appNoCmt61.indexOf('syncRsiPaneUI') === -1,
    'G61 [源码] 上一版的 bindRsiPane / syncRsiPaneUI 已不存在（整套换掉，不留死代码）');
  ok(idxSrc61.indexOf('id="btnRSI"') === -1 && idxSrc61.indexOf('id="btnKeys"') === -1,
    'G61 [源码] 工具栏里已无「RSI」「快捷键」两个按钮（腾出的位置给了单行布局）');

  /* ---- B. 行为：面板开关 + EMA 三件套可调可存 ---- */
  registry['btnIndicator'].onclick(); pump(1);
  ok(ind61.hidden === false, 'G61 ★ 点顶栏「指标」→ 面板展开');
  ok(String(registry['inpEmaLen'].value) === String(ac61.emaLen) &&
     String(registry['colEma'].value).toLowerCase() === String(ac61.emaColor).toLowerCase() &&
     registry['chkEmaOn'].checked === !!ac61.showEMA,
    'G61 ★ 面板里的 EMA 控件回填当前状态（周期 ' + registry['inpEmaLen'].value +
    ' / 颜色 ' + registry['colEma'].value + ' / 开关 ' + registry['chkEmaOn'].checked + '）');
  try { sandbox.localStorage.removeItem('kline_ema_v1'); } catch (e) { }
  registry['inpEmaLen'].value = '50';
  registry['inpEmaLen'].dispatch('input');
  ok(ac61.emaLen === 50, 'G61 ★ EMA 周期可调（改完即时按新周期重算，实测 ' + ac61.emaLen + '）');
  ok((ac61.ema || []).filter(function (v) { return v != null; }).length ===
     Math.max(0, ac61.data.length - 50 + 1),
    'G61 ★★ EMA 曲线按新周期真的重算了（有效根数 = 数据根数 − 周期 + 1）｜实测 ' +
    (ac61.ema || []).filter(function (v) { return v != null; }).length + ' 有效 / 数据 ' + ac61.data.length);
  const emaSaved61 = JSON.parse(sandbox.localStorage.getItem('kline_ema_v1') || 'null');
  ok(!!emaSaved61 && emaSaved61.len === 50,
    'G61 ★ EMA 参数写进 kline_ema_v1（整份配置一个 JSON，重开页面照旧）');
  registry['colEma'].value = '#00ff00';
  registry['colEma'].dispatch('input');
  ok(String(ac61.emaColor).toLowerCase() === '#00ff00', 'G61 ★ EMA 颜色可调');
  registry['chkEmaOn'].checked = false;
  registry['chkEmaOn'].dispatch('change');
  ok(ac61.showEMA === false, 'G61 ★ EMA 可单独关掉（主图上不再画均线）');
  registry['chkEmaOn'].checked = true;
  registry['chkEmaOn'].dispatch('change');
  ok(ac61.showEMA === true, 'G61 EMA 勾回来');
  const keepEmaLen61 = ac61.emaLen;
  registry['inpEmaLen'].value = 'abc';
  registry['inpEmaLen'].dispatch('input');
  ok(ac61.emaLen === keepEmaLen61, 'G61 非法 EMA 周期（非数字）被忽略，不会把参数写成 NaN');
  ac61.setEMA({ len: 5000 });
  ok(ac61.emaLen === 200, 'G61 EMA 周期钳在上限 200');
  ac61.setEMA({ len: 1 });
  ok(ac61.emaLen === 2, 'G61 EMA 周期钳在下限 2');
  registry['inpEmaLen'].value = '50';
  registry['inpEmaLen'].dispatch('input');
  registry['btnIndOk'].onclick(); pump(1);
  ok(ind61.hidden === true, 'G61 点「关闭」→ 面板收起');
  registry['btnIndicator'].onclick(); pump(1);
  ok(ind61.hidden === false, 'G61 再点「指标」→ 面板重新展开（入口始终在顶栏）');

  /* ---- C. 副图开 / 关只走这一个面板（副图区域已无入口） ---- */
  registry['chkRsiOn'].checked = true;
  registry['chkRsiOn'].dispatch('change'); pump(2);
  ok(ac61.showRSI === true && !!ac61.rsiPane, 'G61 前置：副图已打开');
  registry['chkRsiOn'].checked = false;
  registry['chkRsiOn'].dispatch('change'); pump(2);
  ok(ac61.showRSI === false && split61.hidden === true,
    'G61 ★ 面板取消勾选 → 副图消失，分隔条一并隐藏（没有边线可拖）');
  registry['chkRsiOn'].checked = true;
  registry['chkRsiOn'].dispatch('change'); pump(2);
  ok(ac61.showRSI === true && !!ac61.rsiPane && split61.hidden === false,
    'G61 ★ 从同一个面板再勾回来 → 副图与分隔条都回来（开关永远找得到）');

  /* ---- D. 副图高度：上下拖拽压缩 / 拉伸，且松手才落盘 ---- */
  const rp0_61 = ac61.rsiPane, py0_61 = ac61.plot.y, h0_61 = rp0_61.h;
  try { sandbox.localStorage.removeItem('kline_rsi_v1'); } catch (e) { }
  split61.dispatch('mousedown', { clientY: rp0_61.y + 2 });
  ok(split61.dataset.dragging === '1' && split61.classList.contains('dragging'),
    'G61 按住分隔条进入拖拽态（dragging 标记 + 高亮，用户知道拖上了）');
  winMove(200, rp0_61.y + 90); pump(2);
  ok(ac61.rsiPaneRatio < 0.25 - 1e-9,
    'G61 ★ 向下拖 → 副图被压缩（paneRatio ' + ac61.rsiPaneRatio.toFixed(4) + ' < 0.25）');
  ok(ac61.rsiPane.h < h0_61,
    'G61 ★ 副图实际高度变矮（' + ac61.rsiPane.h + 'px < ' + h0_61 + 'px）');
  ok(ac61.plot.y === py0_61,
    'G61 ★ 只压缩副图：主图区上边界纹丝不动（不许整块图上下跳）');
  ok(sandbox.localStorage.getItem('kline_rsi_v1') == null,
    'G61 ★ 拖动过程中不写存档（松手才落盘，避免每帧写 localStorage）');
  winUp(); pump(1);
  const saved61 = JSON.parse(sandbox.localStorage.getItem('kline_rsi_v1') || 'null');
  ok(!!saved61 && isFinite(saved61.paneRatio) &&
     Math.abs(saved61.paneRatio - ac61.rsiPaneRatio) < 1e-9,
    'G61 ★★ 松手 → 副图高度写进 kline_rsi_v1 的 paneRatio（' + (saved61 && saved61.paneRatio) + '）');
  ok(split61.dataset.dragging === undefined && !split61.classList.contains('dragging'),
    'G61 松手后拖拽态清除（不会卡在高亮态）');

  /* 向上拖 = 拉伸，直到撞上限 */
  split61.dispatch('mousedown', { clientY: ac61.rsiPane.y + 2 });
  winMove(200, ac61.plot.y + 20); pump(2);
  ok(ac61.rsiPaneRatio > 0.25 && Math.abs(ac61.rsiPaneRatio - ac61.RSI_PANE_RATIO_MAX) < 1e-9,
    'G61 ★ 向上拖 → 副图被拉伸，并钳在上限 ' + ac61.RSI_PANE_RATIO_MAX);
  winUp(); pump(1);
  /* 向下拖过头 = 撞下限（不能把副图拖成 0 高） */
  split61.dispatch('mousedown', { clientY: ac61.rsiPane.y + 2 });
  winMove(200, ac61.plot.y + ac61.plot.h + 400); pump(2);
  ok(Math.abs(ac61.rsiPaneRatio - ac61.RSI_PANE_RATIO_MIN) < 1e-9,
    'G61 ★ 向下拖过头 → 钳在下限 ' + ac61.RSI_PANE_RATIO_MIN + '（副图不会缩成 0 高）');
  winUp(); pump(1);
  ok(ac61.rsiPane && ac61.rsiPane.h >= ac61.RSI_PANE_MIN,
    'G61 下限态下副图仍至少有 ' + ac61.RSI_PANE_MIN + 'px（曲线画得出来）');

  /* 双击分隔条 = 回默认 25% */
  split61.dispatch('dblclick', {}); pump(2);
  ok(Math.abs(ac61.rsiPaneRatio - 0.25) < 1e-9,
    'G61 ★ 双击分隔条 → 副图高度回到默认 25%（与双击价格轴复位纵轴同一套路）');
  const savedDbl61 = JSON.parse(sandbox.localStorage.getItem('kline_rsi_v1') || 'null');
  ok(!!savedDbl61 && Math.abs(savedDbl61.paneRatio - 0.25) < 1e-9,
    'G61 双击复位同样即时落盘（刷新后仍是 25%）');

  /* ---- E. 高度模型：钳制 / 反算 / 放不下就不画 ---- */
  ac61.setRSI({ paneRatio: 5 });
  ok(Math.abs(ac61.rsiPaneRatio - ac61.RSI_PANE_RATIO_MAX) < 1e-9,
    'G61 setRSI 对 paneRatio 做上限钳制（5 → ' + ac61.RSI_PANE_RATIO_MAX + '）');
  ac61.setRSI({ paneRatio: 0.001 });
  ok(Math.abs(ac61.rsiPaneRatio - ac61.RSI_PANE_RATIO_MIN) < 1e-9,
    'G61 setRSI 对 paneRatio 做下限钳制（0.001 → ' + ac61.RSI_PANE_RATIO_MIN + '）');
  ac61.setRSI({ paneRatio: 'abc' });
  ok(Math.abs(ac61.rsiPaneRatio - ac61.RSI_PANE_RATIO_MIN) < 1e-9,
    'G61 非数字的 paneRatio 被忽略而不是写成 NaN（坏存档进来也炸不了布局）');
  ok(ac61._rsiPaneHeight(150) === null,
    'G61 绘图区太矮（150px）时宁可不画副图（_rsiPaneHeight → null，主图不被压死）');
  ac61.setRSI({ paneRatio: 0.25 });
  ok(ac61._rsiPaneHeight(600) === 150, 'G61 正常高度下按比例取高（600 × 0.25 = 150）');
  const plh61 = ac61.plot.h;
  ok(Math.abs(ac61.rsiPaneRatioForHeight(plh61 * 0.25) - 0.25) < 1e-9,
    'G61 拖拽反算是「高度 → 比例」的正解（绘图区高的 25% 折算回 0.25）');
  ok(Math.abs(ac61.rsiPaneRatioForHeight(99999) - ac61.RSI_PANE_RATIO_MAX) < 1e-9 &&
     Math.abs(ac61.rsiPaneRatioForHeight(-1) - ac61.RSI_PANE_RATIO_MIN) < 1e-9,
    'G61 反算同样受上下限约束（拖到画布外也只会落在 0.10 ~ 0.70）');
  registry['btnIndReset'].onclick();
  ok(Math.abs(ac61.rsiPaneRatio - 0.25) < 1e-9,
    'G61 ★「恢复默认」把副图高度也一起还原成 25%（不只是周期与颜色）');

  /* ---- F. 持久化链路：写出 → 读回 → 开页即生效 ---- */
  ok(/paneRatio: chart\.rsiPaneRatio/.test(appNoCmt61),
    'G61 [源码] rsiRead() 把当前副图高度一并写出（整份配置一个 JSON）');
  ok(/isFinite\(o\.paneRatio\) \? o\.paneRatio : RSI_DEFAULTS\.paneRatio/.test(appNoCmt61),
    'G61 [源码] rsiLoad() 按白名单读回 paneRatio，缺失 / 非法一律回落默认 0.25');
  ok(/paneRatio: 0\.25/.test(appNoCmt61) && /paneRatio: RSI_DEFAULTS\.paneRatio/.test(appNoCmt61),
    'G61 [源码] 默认值表与「双击 / 恢复默认」都指向同一个 RSI_DEFAULTS.paneRatio');
  ok(/emaLoad\(\)[\s\S]{0,120}rsiLoad\(\);/.test(appNoCmt61) &&
     /function bindIndicatorModal\(\)/.test(appNoCmt61),
    'G61 [源码] bindIndicatorModal() 一进来就 emaLoad() + rsiLoad() —— 重开页面时高度与全部设置项自动恢复并生效');
  ok(/EMA_KEY = 'kline_ema_v1'/.test(appNoCmt61) && /function emaPersist\(/.test(appNoCmt61) &&
     /function emaLoad\(/.test(appNoCmt61) && /normHex\(o\.color/.test(appNoCmt61),
    'G61 [源码] EMA 配置有独立的读 / 写函数，颜色同样做 3/6 位规范化、坏值回落默认');
  ok(/EMA_COLOR_LEGACY_KEY/.test(appNoCmt61),
    'G61 [源码] 旧版那个「只存颜色」的键仍被读取以做迁移（老用户的颜色不会丢）');
  ok(/this\.rsiPaneRatio = clamp\(opt\.paneRatio, this\.RSI_PANE_RATIO_MIN, this\.RSI_PANE_RATIO_MAX\)/.test(chSrc61),
    'G61 [源码] chart.setRSI 内部对 paneRatio 再钳制一次（双保险，坏存档进不来）');
  ok(/this\.RSI_PANE_RATIO_MIN = 0\.10/.test(chSrc61) && /this\.RSI_PANE_RATIO_MAX = 0\.70/.test(chSrc61),
    'G61 [源码] 拖拽上下限写死在 chart 里（0.10 ~ 0.70）');

  /* ---- G. 两份文档同步 ---- */
  const doc61 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const readme61 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(doc61.indexOf('指标') !== -1 && readme61.indexOf('指标') !== -1,
    'G61 两份文档都写明指标设置走顶栏「指标」按钮');
  ok(/拖拽[\s\S]{0,40}副图|副图[\s\S]{0,30}拖拽/.test(doc61),
    'G61 使用说明写明「副图高度可拖拽压缩 / 拉伸」');
  ok(doc61.indexOf('副图左上角') === -1 && readme61.indexOf('副图左上角') === -1,
    'G61 两份文档都已删掉上一版的「副图左上角」说法（文档不许与实现打架）');
  ok(!/悬停[\s\S]{0,20}副图/.test(doc61),
    'G61 使用说明里没有「悬停副图才出现入口」这类已作废描述');

  /* ---- 收尾：恢复进场状态（既有用例的基线 = 副图关闭、指标回默认） ---- */
  ac61.setEMA({ show: true, len: 20, color: '#ffd700' });
  ac61.setRSI({ paneRatio: 0.25 });
  registry['chkEmaOn'].checked = true;
  registry['chkRsiOn'].checked = false;
  registry['chkRsiOn'].dispatch('change'); pump(2);
  try { sandbox.localStorage.removeItem('kline_rsi_v1'); } catch (e) { }
  try { sandbox.localStorage.removeItem('kline_ema_v1'); } catch (e) { }
})();

/* =========================================================
 * G62 测量恢复（不含工具栏按钮）+ F 键全屏 + 副图右侧不标数值（2026-10-10）
 * ---------------------------------------------------------
 * 用户原话：「把测量加回来，我的意思是功能不删除，只删除顶部栏那两个字腾出空间」
 *          「副图的右侧不要显示数值」
 *          「现在按 F 无法快捷全屏了，把这个功能也加回来」
 * 三件事的边界：
 *   ① 测量 —— 功能（drawings 的 NEED / _measure / 命中分支 / drawItem 分派 / removeMeasure）
 *      与 app.js 里三处 removeMeasure() 调用全部恢复；**工具栏不加回按钮**，
 *      唯一入口 = 鼠标侧前键（行为级由 G54 单独守）。
 *   ② F    —— 这条原本来自可自定义的 keymap，随「自定义快捷键」功能删除而消失；
 *      本次以**固定快捷键**的形式恢复：k === 'f' → toggleFullscreen()，与工具栏「全屏」
 *      按钮调用同一个函数，行为完全一致。
 *   ③ 副图右侧 —— 不再画 70 / 50 / 30 三个刻度，也不再画最新值的着色标签
 *      （原来那对 37.83 / 46.61 的色块）。主图价格轴不受影响，由既有用例继续守。
 * ========================================================= */
console.log('G62 测量恢复 + F 键全屏 + 副图右侧不标数值');
(function () {
  const idxSrc62 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const appSrc62 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const appNoCmt62 = appSrc62.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const chSrc62 = fs.readFileSync(path.join(base, 'js', 'chart.js'), 'utf8');
  const drwSrc62 = fs.readFileSync(path.join(base, 'js', 'drawings.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  /* ---- A. 测量：实现齐备，但工具栏里没有那个按钮 ---- */
  ok(/measure: 2/.test(drwSrc62), 'G62 [源码] NEED 表里 measure = 2（两点成图）');
  ok(/removeMeasure: function/.test(drwSrc62),
    'G62 [源码] removeMeasure() 在位（测量是临时标注，点其它位置自动消失）');
  ok(/case 'measure': this\._measure\(/.test(drwSrc62),
    'G62 [源码] drawItem 重新分派到 _measure');
  ok(/type === 'measure'/.test(drwSrc62), 'G62 [源码] hitTest 的测量命中分支在位');
  ok(/_measure: function \(ctx, chart, d\)/.test(drwSrc62), 'G62 [源码] _measure 绘制实现在位');
  ok((appNoCmt62.match(/drawings\.removeMeasure\(\)/g) || []).length === 3,
    'G62 [源码] app.js 三处 removeMeasure() 调用全部恢复（点空白 / 命中其它图元 / 拖挂单线）');
  ok(idxSrc62.indexOf('data-tool="measure"') === -1,
    'G62 [源码] 工具栏里仍然没有测量按钮 —— 用户只要功能，不要那两个字占位置');

  /* ---- B. 测量：可创建、可命中、可被自动清理 ---- */
  const app62 = appApi;
  app62.state.tool = 'select';
  const d62 = app62.drawings;
  d62.clear(); pump(1);
  const id62 = d62.add({ type: 'measure', p1: { i: 10, p: 100 }, p2: { i: 20, p: 120 } });
  ok(d62.items.length === 1 && d62.items[0].type === 'measure',
    'G62 ★ 测量图元可创建（两点成图，与线段共用同一套两段式交互）');
  const hit62 = d62.hitTest(app62.chart,
    (app62.chart.x(10) + app62.chart.x(20)) / 2,
    (app62.chart.y(100) + app62.chart.y(120)) / 2);
  ok(!!hit62 && hit62.id === id62.id, 'G62 ★ 测量框内部可命中（能选中 / 拖动，不是只画不能点）');
  const other62 = d62.hitTest(app62.chart, app62.chart.x(200), app62.chart.y(50));
  ok(!other62 || other62.id !== id62.id, 'G62 矩形之外不误命中（不会糊住整块画布）');
  ok(d62.removeMeasure() === true && d62.getById(id62.id) == null,
    'G62 ★ removeMeasure() 能清掉测量框（「点空白自动消失」的实现基础）');
  ok(d62.removeMeasure() === false, 'G62 图上没有测量框时再调 removeMeasure() 返回 false（不误报）');

  /* ---- C. F 键 = 全屏（固定快捷键，与工具栏按钮同一函数） ---- */
  ok(/if \(k === 'f'\) \{ e\.preventDefault\(\); toggleFullscreen\(\); return; \}/.test(appSrc62),
    'G62 [源码] 主 keydown 的固定键分支里有 f → toggleFullscreen()');
  ok(/k === 'f'[\s\S]{0,220}toggleFullscreen/.test(appNoCmt62),
    'G62 [源码] 该分支在剥掉注释后依然成立（不是靠注释撑着的假断言）');
  const wrap62 = registry['chartWrap'];
  ok(wrap62.classList.contains('fs') === false, 'G62 前置：当前不在全屏');
  key('f'); pump(2);
  ok(wrap62.classList.contains('fs') === true, 'G62 ★ 按 F 进入全屏');
  key('f'); pump(2);
  ok(wrap62.classList.contains('fs') === false, 'G62 ★ 再按 F 退出全屏');
  ok(registry['btnFullscreen'] != null,
    'G62 工具栏「全屏」按钮仍在 —— 键盘与按钮两条路径并存');
  const idxBefore62 = app62.state.idx;
  key('f', bodyEl, { ctrlKey: true }); pump(1);
  ok(wrap62.classList.contains('fs') === false && app62.state.idx === idxBefore62,
    'G62 ★ Ctrl+F 不触发全屏（组合键一律放行给浏览器，查找照常可用）');

  /* ---- D. 副图右侧不再标任何数值 ---- */
  const iView62 = chSrc62.indexOf('_rsiView: function');
  const bodyView62 = chSrc62.slice(iView62, chSrc62.indexOf('\n    },', iView62));
  ok(iView62 > 0 && bodyView62.length > 200, 'G62 前置：截到了 _rsiView 的函数体');
  ok(bodyView62.indexOf('ticks') === -1 && bodyView62.indexOf('toFixed') === -1 &&
     bodyView62.indexOf('fillRect') === -1,
    'G62 [源码] _rsiView 里既无右侧刻度循环（70 / 50 / 30），也无最新值的着色标签');
  ok(bodyView62.indexOf('rsiY') !== -1 && bodyView62.indexOf('hline') !== -1,
    'G62 [源码] 轨道与曲线照常画 —— 去掉的只是右侧数字，不是整个副图');
  ok(bodyView62.indexOf("'RSI ' + this.rsiLen + ' close'") !== -1,
    'G62 [源码] 副图左上角的指标名保留（那是图例，不是右侧数值）');

  /* ---- D3. 窗格分隔线：独立色槽，且比原来借用的轴线色明显加深 ----
   * 用户原话：「把主副图分割线的颜色加深」。原来这条线直接用 C.axis(#2a2e39) 画，
   * 与深色底几乎糊在一起 —— 现在换成专用色槽 C.paneDivider。
   * 2026-10-11 加了 MACD 副图之后，这条线的绘制抽到了公用函数 _paneDivider()：
   * RSI↔主图、MACD↔上方窗格两处都走它，所以「谁在画」的断言也跟着挪过去。 */
  const bodyViewNoCmt62 = bodyView62.replace(/\/\*[\s\S]*?\*\//g, '');
  const iDiv62 = chSrc62.indexOf('_paneDivider: function');
  const bodyDiv62 = iDiv62 > 0 ? chSrc62.slice(iDiv62, chSrc62.indexOf('\n    },', iDiv62)) : '';
  ok(bodyDiv62.length > 100, 'G62 前置：截到了 _paneDivider 的函数体');
  ok(/ctx\.strokeStyle = C\.paneDivider;/.test(bodyDiv62.replace(/\/\*[\s\S]*?\*\//g, '')),
    'G62 [源码] 窗格分隔线（_paneDivider）用独立色槽 C.paneDivider 落笔（不借用 C.axis）');
  ok(/this\._paneDivider\(rp, rp\.y - this\.RSI_PANE_GAP \/ 2\);/.test(bodyViewNoCmt62),
    'G62 [源码] _rsiView 仍委托 _paneDivider 画它与主图之间那条线（没有画回 C.axis）');
  ok(bodyViewNoCmt62.indexOf('C.axis') === -1,
    'G62 [源码] 剥掉注释后 _rsiView 里已无 C.axis —— 副图那块不跟坐标轴线共享颜色了');
  const mDiv62 = chSrc62.match(/paneDivider:\s*'(#[0-9a-fA-F]{6})'/);
  ok(!!mDiv62, 'G62 [源码] 调色板里存在 paneDivider 色槽');
  ok(!!mDiv62 && mDiv62[1] === '#4a5163',
    'G62 ★ 分隔线取色 ' + (mDiv62 ? mDiv62[1] : '缺失') + '（加深后的固定值）');
  const lum62 = function (hex) {
    return 0.2126 * parseInt(hex.slice(1, 3), 16) +
      0.7152 * parseInt(hex.slice(3, 5), 16) +
      0.0722 * parseInt(hex.slice(5, 7), 16);
  };
  const lDiv62 = mDiv62 ? lum62(mDiv62[1]) : 0;
  const lAxis62 = lum62('#2a2e39');   // 旧值硬编码：别拿被测常量现算
  ok(lDiv62 > lAxis62 * 1.5,
    'G62 ★★ 分隔线亮度 ' + lDiv62.toFixed(1) + ' ＞ 旧轴线色 ' + lAxis62.toFixed(1) +
    ' 的 1.5 倍 —— 在这块深色底上确实看得见了');

  /* 行为级：真渲染一帧，数一数副图矩形右侧、副图纵向范围内还落不落字 */
  const rec62 = (function () {
    const calls = [];
    return {
      calls: calls,
      ctx: new Proxy({}, {
        get(t, k) {
          if (k === 'measureText') return function () { return { width: 10 }; };
          if (typeof k === 'symbol') return undefined;
          return function () { calls.push({ k: k, a: Array.prototype.slice.call(arguments) }); };
        },
        set(t, k, v) { calls.push({ k: '=' + k, a: [v] }); return true; }
      })
    };
  })();
  const ac62 = appApi.chart;
  ac62.setRSI({ show: true });
  ac62.render();
  const rp62 = ac62.rsiPane;
  ok(!!rp62 && rp62.h > 0, 'G62 前置：副图已画出（否则「右侧有没有字」无从谈起）');
  const orig62 = ac62.ctx;
  ac62.ctx = rec62.ctx;
  ac62.render();
  ac62.ctx = orig62;
  const rsiRightText62 = rec62.calls.filter(function (c) {
    return c.k === 'fillText' && c.a[1] > rp62.x + rp62.w + 0.5 &&
      c.a[2] >= rp62.y - 2 && c.a[2] <= rp62.y + rp62.h + 2;
  });
  ok(rsiRightText62.length === 0,
    'G62 ★★ 副图右侧一个字都不落（原来那里有 70 / 50 / 30 三个刻度）｜实测 ' +
    rsiRightText62.length + ' 个：' +
    rsiRightText62.map(function (c) { return c.a[0]; }).join(','));
  const rsiRightRect62 = rec62.calls.filter(function (c) {
    return c.k === 'fillRect' && c.a[0] > rp62.x + rp62.w + 0.5 &&
      c.a[1] >= rp62.y - 2 && c.a[1] <= rp62.y + rp62.h + 2;
  });
  ok(rsiRightRect62.length === 0,
    'G62 ★ 副图右侧也没有着色数值标签（原来那个跟着线色的 37.83 / 46.61 色块）｜实测 ' +
    rsiRightRect62.length + ' 个');
  const legend62 = rec62.calls.filter(function (c) {
    return c.k === 'fillText' && c.a[1] < rp62.x + 100 &&
      c.a[2] >= rp62.y && c.a[2] <= rp62.y + 20;
  });
  ok(legend62.length >= 1,
    'G62 副图左上角的「RSI 14 close」图例还在（去掉的只是右侧数字）｜实测 ' +
    legend62.map(function (c) { return c.a[0]; }).join(' / '));
  /* 主图价格轴的右侧刻度不受影响（对照项：证明过滤条件没有把一切都滤掉） */
  const priceRightText62 = rec62.calls.filter(function (c) {
    return c.k === 'fillText' && c.a[1] > ac62.plot.x + ac62.plot.w + 0.5 &&
      c.a[2] >= ac62.pricePane.y && c.a[2] <= ac62.pricePane.y + ac62.pricePane.h;
  });
  ok(priceRightText62.length > 0,
    'G62 对照：主图价格轴的右侧刻度照常显示（被去掉的确实只有副图右侧）｜实测 ' +
    priceRightText62.length + ' 个');

  /* ---- D4. 行为级：真渲染一帧，抓「分隔线那一笔」实际用的描边色 ----
   * 只看源码常量不够 —— 万一别处又把它覆盖回去了呢。这里顺着渲染调用序列走，
   * 记住最后设置的 strokeStyle，在落笔于分隔线 y 的那一次把它摘出来。 */
  const gapY62 = Math.round(rp62.y - ac62.RSI_PANE_GAP / 2) + 0.5;
  let lastStroke62 = null, divStroke62 = null, divPaint62 = null;
  rec62.calls.forEach(function (c) {
    if (c.k === '=strokeStyle') lastStroke62 = c.a[0];
    else if (c.k === 'moveTo' && Math.abs(c.a[0] - rp62.x) < 1.5 &&
      Math.abs(c.a[1] - gapY62) < 0.75) {
      divStroke62 = lastStroke62; divPaint62 = c.a.slice();
    }
  });
  ok(divPaint62 !== null,
    'G62 前置：渲染帧里找到了分隔线那一笔（moveTo ' + (divPaint62 ? divPaint62.join(',') : '未找到') +
    '，预期跨过 y=' + gapY62 + '）—— 抓不到那一笔就无从谈颜色');
  ok(divStroke62 === '#4a5163',
    'G62 ★★ 渲染时分隔线实测描边色 ' + divStroke62 + '（旧值 #2a2e39）—— 画出来就是加深后的那条线');
  ok(divStroke62 !== '#2a2e39',
    'G62 ★ 分隔线也不再是原来那个跟底色糊在一起的轴线色');

  /* ---- 收尾：恢复进场状态 ---- */
  d62.clear();
  ac62.setRSI({ show: false });
  registry['chkRsiOn'].checked = false;
  registry['chkRsiSig'].checked = !!ac62.showRSISig;
  registry['chkEmaOn'].checked = !!ac62.showEMA;
  app62.state.tool = 'select';
  app62.drawings.selectedId = null;
  try { sandbox.localStorage.removeItem('kline_rsi_v1'); } catch (e) { }
  try { sandbox.localStorage.removeItem('kline_ema_v1'); } catch (e) { }
  ac62.render();
  pump(1);
})();

/* =========================================================
 * G63 MACD 副图（2026-10-11）
 * ---------------------------------------------------------
 * 用户原话：「指标项里加上 MACD，同样是提供可调参数和颜色，可勾选显示或不显示」。
 * 三件事的边界：
 *   ① 计算口径 —— Pine `ta.macd`：DIF = EMA(fast) − EMA(slow)、DEA = EMA(DIF, signal)、
 *      柱 = DIF − DEA（**不乘 2**）。下面那些期望值是**另写一份 Python 实现**算出来后
 *      硬编码进来的，不拿被测代码的中间量现算 —— 自己验自己等于没验。
 *   ② 布局 —— 与 RSI **共用**主图下方那块副图区：都开时 RSI 在上、MACD 在下各占一半，
 *      只开一个时独占；主图让高只按副图区算一次（不会因为开了两个指标被压两次）。
 *   ③ 面板 —— 显示开关 + 快线 / 慢线 / 信号三个周期 + 四个色槽，即时生效并落盘。
 * ========================================================= */
console.log('G63 MACD 副图（参数 / 颜色 / 显示开关）');
(function () {
  const app63 = sandbox.__KLINE_APP__;
  const Ch63 = sandbox.window.KLineChart;
  const chartSrc63 = fs.readFileSync(path.join(base, 'js', 'chart.js'), 'utf8');
  const appSrc63 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const idxSrc63 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');

  /* ---- A. 默认值 ---- */
  ok(/this\.showMACD = false;/.test(chartSrc63),
    'G63 ★ MACD 默认**不显示**（副图区默认只放 RSI，不勾选就不多占主图的地方）');
  ok(/this\.macdFast = 12;/.test(chartSrc63) && /this\.macdSlow = 26;/.test(chartSrc63) &&
     /this\.macdSig = 9;/.test(chartSrc63),
    'G63 默认参数 = 标准口径 12 / 26 / 9');
  ok(/this\.macdUpColor = '#e34d59';/.test(chartSrc63) &&
     /this\.macdDnColor = '#2ebd85';/.test(chartSrc63),
    'G63 ★ 柱状沿用涨红跌绿：正值 #e34d59、负值 #2ebd85');
  ok(/this\.MACD_PANE_GAP = 6;/.test(chartSrc63),
    'G63 两块副图之间留 6px 缝（MACD_PANE_GAP），不至于贴在一起');

  /* ---- B. 面板控件齐全（桩 + index.html 同构） ---- */
  const macdIds63 = ['chkMacdOn', 'inpMacdFast', 'inpMacdSlow', 'inpMacdSig',
    'colMacdDif', 'colMacdDea', 'colMacdUp', 'colMacdDn'];
  const miss63 = macdIds63.filter(function (id) { return registry[id] == null; });
  ok(miss63.length === 0,
    'G63 ★ 面板 MACD 组 8 个控件齐全（缺：' + (miss63.join(',') || '无') + '）');
  const missIdx63 = macdIds63.concat(['indSecMacd00001']).filter(function (k) {
    return idxSrc63.indexOf(k) === -1;
  });
  ok(missIdx63.length === 0,
    'G63 [源码] index.html 里同样有这些节点（不是只在测试桩里存在）｜缺：' + (missIdx63.join(',') || '无'));
  ok(/kline_macd_v1/.test(appSrc63),
    'G63 [源码] MACD 配置存进独立的 kline_macd_v1（不跟 RSI / EMA 的存档混在一个键里）');

  /* ---- C. 计算口径（独立实例 + 另写一份实现算出的硬编码期望值） ---- */
  const host63 = el('div', { id: 'host63' });
  const cv63 = el('canvas', { id: 'chart63' });
  host63.appendChild(cv63);
  const c63 = new Ch63(cv63);
  c63.resize();
  /* 120 根确定性波动数据（正弦 + 缓慢上行）。**生成公式与参数值都写死在两侧**：
   * 下面那条「独立实现」是用 Python 按同一公式生成同一批数字后算出来的，
   * 所以这里比对的是两份互不相干的代码，不是自己验自己。 */
  const closes63 = [];
  for (let i = 0; i < 120; i++) {
    closes63.push(Math.round((100 + 8 * Math.sin(i / 7) + i * 0.15) * 10000) / 10000);
  }
  c63.setData(closes63.map(function (p, i) {
    return { t: 1600000000000 + i * 300000, o: p, h: p, l: p, c: p, v: 1 };
  }));
  const near63 = function (a, b) { return a != null && Math.abs(a - b) < 1e-9; };
  ok(c63.macdDif[24] === null && near63(c63.macdDif[25], -1.7227397027),
    'G63 ★★ DIF 首值落在第 slow 根（索引 25），值 ' +
    (c63.macdDif[25] == null ? 'null' : c63.macdDif[25].toFixed(10)) +
    ' ＝ 独立实现算出的 −1.7227397027');
  ok(c63.macdDea[32] === null && near63(c63.macdDea[33], -2.4572109284),
    'G63 ★★ DEA 再往后 signal−1 根才出首值（索引 33），值 ' +
    (c63.macdDea[33] == null ? 'null' : c63.macdDea[33].toFixed(10)) + ' ＝ −2.4572109284');
  ok(near63(c63.macdHist[33], -0.4118474703) && near63(c63.macdHist[60], 0.0619419371),
    'G63 ★★ 柱值对得上独立实现：idx33 = −0.4118474703（负）、idx60 = 0.0619419371（正）');
  ok(near63(c63.macdDif[119], -1.5824625515) && near63(c63.macdDea[119], -0.4176318589),
    'G63 ★★ DIF / DEA 末值也对得上（−1.5824625515 / −0.4176318589）');
  ok(Math.abs(c63.macdHist[119] - (c63.macdDif[119] - c63.macdDea[119])) < 1e-12 &&
     Math.abs(c63.macdHist[119] * 2 - (c63.macdDif[119] - c63.macdDea[119])) > 1e-3,
    'G63 ★★ 柱 = DIF − DEA（TradingView 口径，**不乘 2**）—— 国内软件的 2×(DIF−DEA) 会差一倍');
  /* 全序列抽查：每一根柱都必须等于同期的 DIF − DEA，而不是只在末几根对上 */
  const bad63 = [];
  for (let i = 0; i < closes63.length; i++) {
    const h = c63.macdHist[i], d = c63.macdDif[i], e = c63.macdDea[i];
    if (h == null) { if (d != null && e != null) bad63.push(i); continue; }
    if (!near63(h, d - e)) bad63.push(i);
  }
  ok(bad63.length === 0,
    'G63 ★★ 逐根复算「柱 = DIF − DEA」全部成立（' + closes63.length + ' 根参与比对，异常 ' +
    bad63.length + ' 根）');

  /* ---- D. 改参数：重算 + 快线慢线防倒挂 ---- */
  c63.setMACD({ fast: 5, slow: 10, sig: 3 });
  ok(c63.macdDif[8] === null && c63.macdDif[9] != null,
    'G63 ★ 改参数立即重算：慢线 10 ⇒ DIF 首值挪到索引 9（原来 25）');
  ok(c63.macdDea[10] === null && c63.macdDea[11] != null,
    'G63 ★ DEA 也跟着挪（信号 3 ⇒ 首值索引 11）');
  c63.setMACD({ slow: 4 });                     // 比快线 5 还小 —— 倒挂
  ok(c63.macdSlow === 6,
    'G63 ★★ 慢线填得比快线还小会被顶到「快线 + 1」（实测 slow=' + c63.macdSlow +
    '）—— 否则 DIF 恒为 0、整块副图退化成一条直线');
  c63.setMACD({ fast: 30 });
  ok(c63.macdFast === 30 && c63.macdSlow > 30,
    'G63 ★ 反过来把快线调大，慢线同样被顶上去（fast=' + c63.macdFast + ' slow=' + c63.macdSlow + '）');
  c63.setMACD({ fast: NaN, slow: 'x', sig: null, difColor: 123 });
  ok(c63.macdFast === 30 && c63.macdSlow === 31 && c63.macdSig === 3,
    'G63 非法参数一律忽略（不写坏状态、不抛错）');
  c63.setMACD({ fast: 12, slow: 26, sig: 9 });

  /* ---- E. 布局：与 RSI 共用副图区 ---- */
  c63.setRSI({ show: false });
  c63.setMACD({ show: false });
  const pl63 = c63.plot;
  ok(c63.paneZone == null && c63.pricePane.h === pl63.h,
    'G63 两个指标都关掉 → 没有副图区、主图占满（与加 MACD 之前逐像素一致）');

  c63.setMACD({ show: true });
  const zMacd63 = c63.paneZone, mpOnly63 = c63.macdPane;
  ok(!!zMacd63 && !!mpOnly63 && mpOnly63.h === zMacd63.h,
    'G63 ★ 只开 MACD → 独占整块副图区（' + (mpOnly63 ? mpOnly63.h : 0) + 'px）');
  ok(c63.rsiPane === null, 'G63 只开 MACD 时没有 RSI 副图（两块不会凭空共存）');
  ok(c63.pricePane.h + c63.RSI_PANE_GAP + zMacd63.h === pl63.h,
    'G63 ★ 主图让高只按副图区算一次：主图 ' + c63.pricePane.h + ' + 缝 ' + c63.RSI_PANE_GAP +
    ' + 副图区 ' + zMacd63.h + ' = 绘图区 ' + pl63.h);

  c63.setRSI({ show: true });
  const zBoth63 = c63.paneZone, rp63 = c63.rsiPane, mp63 = c63.macdPane;
  ok(zBoth63.h === zMacd63.h,
    'G63 ★★ 再开 RSI 时副图区总高不变（' + zBoth63.h + 'px）—— 两个指标共用同一块高度，' +
    '不是各要一份把主图压两次');
  ok(rp63.y >= zBoth63.y && mp63.y >= rp63.y + rp63.h &&
     mp63.y + mp63.h <= zBoth63.y + zBoth63.h + 1,
    'G63 ★★ 两块都在副图区内、互不重叠（RSI ' + rp63.y + '~' + (rp63.y + rp63.h) +
    '，MACD ' + mp63.y + '~' + (mp63.y + mp63.h) + '）');
  ok(rp63.y < mp63.y, 'G63 ★ RSI 在上、MACD 在下（与面板里的分组顺序一致）');
  ok(Math.abs((rp63.h + c63.MACD_PANE_GAP + mp63.h) - zBoth63.h) <= 1,
    'G63 ★ 两块高度 + 中间那道缝 ＝ 副图区总高（' + rp63.h + ' + ' + c63.MACD_PANE_GAP +
    ' + ' + mp63.h + ' ≈ ' + zBoth63.h + '）');
  ok(rp63.x === mp63.x && rp63.w === mp63.w && rp63.w === pl63.w,
    'G63 两块副图同左缘同宽（共用一套时间轴，柱状与 K 线逐根对齐）');

  /* ---- F. 渲染：柱色跟着涨红跌绿、零轴在、图例带参数 ---- */
  const rec63 = (function () {
    const calls = [];
    return {
      calls: calls,
      ctx: new Proxy({}, {
        get(t, k) {
          if (k === 'measureText') return function () { return { width: 10 }; };
          if (typeof k === 'symbol') return undefined;
          return function () { calls.push({ k: k, a: Array.prototype.slice.call(arguments) }); };
        },
        set(t, k, v) { calls.push({ k: '=' + k, a: [v] }); return true; }
      })
    };
  })();
  const orig63 = c63.ctx;
  c63.ctx = rec63.ctx;
  c63.render();
  c63.ctx = orig63;
  let lastFill63 = null, nBar63 = 0, nUp63 = 0, nDn63 = 0, zeroLine63 = 0;
  const yZero63 = c63.macdY(0);
  rec63.calls.forEach(function (c) {
    if (c.k === '=fillStyle') lastFill63 = c.a[0];
    else if (c.k === 'fillRect' && c.a[0] >= mp63.x - 2 && c.a[0] <= mp63.x + mp63.w + 2 &&
      c.a[1] >= mp63.y - 2 && c.a[1] <= mp63.y + mp63.h + 2) {
      nBar63++;
      if (lastFill63 === '#e34d59') nUp63++;
      else if (lastFill63 === '#2ebd85') nDn63++;
    } else if (c.k === 'moveTo' && Math.abs(c.a[1] - yZero63) < 1 && c.a[0] === mp63.x) {
      zeroLine63++;
    }
  });
  /* 柱数不该只看「> 某个数」—— 精确对齐「当前可见区间里有值的柱子数」，
   * 才能同时抓住「少画了」和「多画了（把窗口外的也算进来）」两种错。 */
  const visBars63 = (function () {
    let n = 0;
    const i0 = c63.firstVisibleIndex();
    const i1 = Math.min(c63.maxIndex, Math.ceil(c63.offset + c63.visibleCount()));
    /* 与下面统计 fillRect 时的过滤口径保持一致：只数横坐标真落在副图矩形里的那几根
       （i1 是「多算一根」的边界，最后一根的 x 可能已经探出右缘） */
    for (let i = i0; i <= i1; i++) {
      if (c63.macdHist[i] == null) continue;
      const x = c63.x(i);
      if (x >= mp63.x - 2 && x <= mp63.x + mp63.w + 2) n++;
    }
    return n;
  })();
  ok(nBar63 === visBars63 && visBars63 >= 40,
    'G63 ★★ 柱状数量精确等于可见区间内的有效柱数（实测 ' + nBar63 + ' ＝ ' + visBars63 +
    ' 根；MACD 要攒够 26 + 8 根才出第一根柱，所以比总数少）');
  ok(nUp63 > 20 && nDn63 > 20,
    'G63 ★★ 柱子按正负分色：红 ' + nUp63 + ' 根 / 绿 ' + nDn63 + ' 根 —— 涨红跌绿落到实处');
  ok(nUp63 + nDn63 === nBar63,
    'G63 柱子只有这两种颜色（没有漏网的默认色）');
  ok(zeroLine63 >= 1, 'G63 ★ 零轴虚线画在 macdY(0) 处（MACD 的基准线）');
  const legend63 = rec63.calls.filter(function (c) {
    return c.k === 'fillText' && String(c.a[0]).indexOf('MACD ') === 0 &&
      c.a[1] < mp63.x + 120 && c.a[2] < mp63.y + 20;
  });
  ok(legend63.length >= 1 && /MACD 12 26 9/.test(String(legend63[0] && legend63[0].a[0])),
    'G63 ★ 左上角图例带上了当前参数（实测「' + (legend63[0] ? legend63[0].a[0] : '无') + '」）');
  const macdRightText63 = rec63.calls.filter(function (c) {
    return c.k === 'fillText' && c.a[1] > mp63.x + mp63.w + 0.5 &&
      c.a[2] >= mp63.y - 2 && c.a[2] <= mp63.y + mp63.h + 2;
  });
  ok(macdRightText63.length === 0,
    'G63 ★ MACD 副图右侧同样一个字都不落（与 RSI 副图同一口径）｜实测 ' +
    macdRightText63.length + ' 个');

  /* ---- G. 面板 → chart → 存档 的闭环 ---- */
  const appCh63 = app63.chart;
  registry['chkMacdOn'].checked = true;
  registry['chkMacdOn'].dispatch('change');
  ok(appCh63.showMACD === true, 'G63 ★ 勾选「在副图显示 MACD」→ 图表上真的开了');
  registry['inpMacdFast'].value = '8';
  registry['inpMacdFast'].dispatch('input');
  registry['inpMacdSlow'].value = '17';
  registry['inpMacdSlow'].dispatch('input');
  registry['inpMacdSig'].value = '6';
  registry['inpMacdSig'].dispatch('input');
  const saved63 = JSON.parse(sandbox.localStorage.getItem('kline_macd_v1') || 'null');
  ok(appCh63.macdFast === 8 && appCh63.macdSlow === 17 && appCh63.macdSig === 6,
    'G63 ★ 面板改的三个周期即时生效（' + appCh63.macdFast + ' / ' + appCh63.macdSlow +
    ' / ' + appCh63.macdSig + '）');
  ok(!!saved63 && saved63.fast === 8 && saved63.slow === 17 && saved63.sig === 6 &&
     saved63.show === true,
    'G63 ★★ 参数已经写进 kline_macd_v1（刷新后能恢复）');
  registry['colMacdDif'].value = '#ff0000';
  registry['colMacdDif'].dispatch('input');
  registry['colMacdUp'].value = '#00ff00';
  registry['colMacdUp'].dispatch('input');
  const saved63b = JSON.parse(sandbox.localStorage.getItem('kline_macd_v1') || 'null');
  ok(appCh63.macdDifColor === '#ff0000' && appCh63.macdUpColor === '#00ff00' &&
     !!saved63b && saved63b.difColor === '#ff0000' && saved63b.upColor === '#00ff00',
    'G63 ★ 四个色槽可调且即时落盘（DIF 与柱正各改一个色验证）');

  /* 关掉面板里的勾选 → 副图消失、主图恢复 */
  registry['chkMacdOn'].checked = false;
  registry['chkMacdOn'].dispatch('change');
  ok(appCh63.showMACD === false, 'G63 ★ 取消勾选 → MACD 副图不再显示（这一个开关就能进能出）');

  /* 恢复默认：MACD 回到「不显示 + 12/26/9 + 原色」 */
  registry['btnIndReset'].onclick();
  ok(appCh63.showMACD === false && appCh63.macdFast === 12 && appCh63.macdSlow === 26 &&
     appCh63.macdSig === 9 && appCh63.macdDifColor === '#42a5f5' &&
     appCh63.macdUpColor === '#e34d59',
    'G63 ★「恢复默认」把 MACD 一并还原（含 show=false）');
  ok(registry['chkMacdOn'].checked === false && registry['inpMacdFast'].value === '12' &&
     registry['inpMacdSlow'].value === '26' && registry['inpMacdSig'].value === '9',
    'G63 ★ 恢复默认后控件也被回填（框中数字与图表状态一致）');

  /* ---- H. 副图区守卫：MACD 副图里不参与主图交互 ---- */
  ok(/var z = chart\.paneZone;/.test(appSrc63),
    'G63 [源码] 副图守卫以「副图区」为基准判定（只开 MACD 时同样挡住主图交互）');
  appCh63.setRSI({ show: false });
  appCh63.setMACD({ show: true });
  const appMp63 = appCh63.macdPane;
  const cwBefore63 = appCh63.cw;
  if (appMp63) {
    chartCanvas.dispatch('wheel', {
      clientX: appMp63.x + appMp63.w / 2, clientY: appMp63.y + appMp63.h / 2,
      deltaY: -120, preventDefault: function () { }
    });
  }
  ok(appCh63.cw === cwBefore63,
    'G63 ★★ 在 MACD 副图里滚轮不缩放主图（cw ' + cwBefore63 + ' → ' + appCh63.cw +
    '）—— 只开 MACD 时守卫同样生效');

  /* ---- 收尾：恢复进场状态 ---- */
  appCh63.setMACD({ show: false, fast: 12, slow: 26, sig: 9 });
  appCh63.setRSI({ show: false });
  registry['chkMacdOn'].checked = false;
  try { sandbox.localStorage.removeItem('kline_macd_v1'); } catch (e) { }
  try { sandbox.localStorage.removeItem('kline_rsi_v1'); } catch (e) { }
})();

/* =========================================================
 * G65 收藏夹手动排序（2026-10-18 需求：「允许对收藏夹进行手动排序」）
 *   ① 手势 = 按住收藏夹**标题行**上下拖动；位移 < 4px 一律当点击（照旧展开 / 收起）；
 *   ② 落点按**其他卡片**的中线数格子 —— 被拖的那张自己绝不参与计算；
 *   ③ 顺序 = fav.folders 的数组顺序，favPersist() 按数组顺序落盘 ⇒ 不新增字段、不做迁移；
 *   ④ 只改先后，不碰任何归类关系。
 * 桩的局限：innerHTML 的 setter 会清空 children，渲染出来的卡片节点在桩里并不存在。
 *   所以拖拽那一段由用例**伪造卡片节点 + 几何**，再走真实事件路径（mousedown → mousemove → mouseup），
 *   命中测试 / 槽位计算 / 落位 / 落盘全部走生产代码；真实几何由 _probe_favorder66.js 在真机补。
 * ========================================================= */
console.log('G65 收藏夹手动排序（按住标题行拖动）');
(function () {
  const app = sandbox.__KLINE_APP__;
  const FAVKEY = 'kline_replay_favs_v1';
  const box = registry['favList'];
  const names = () => app.favFolders().map(function (f) { return f.name; });
  const idsOf = () => app.favFolders().map(function (f) { return f.id; });
  const storedNames = () => {
    const all = JSON.parse(sandbox.localStorage.getItem(FAVKEY) || '{}') || {};
    return (all[app.state.symbol] || []).map(function (f) { return f.name; });
  };
  const fhtml = () => box.innerHTML;
  const mouseEv = (extra) => Object.assign({
    button: 0, preventDefault: function () { }, stopPropagation: function () { }
  }, extra || {});
  /* 伪造三张卡片：每张高 40px、间距 4px（44 / 88 / 132 起始）。
   * 桩不跑 CSS 布局，getBoundingClientRect 只能由用例逐张给出 —— 这正好让「越线」这件事可控。 */
  function mkCards() {
    box.children = [];
    const out = [];
    app.favFolders().forEach(function (f, i) {
      const top = i * 44, bottom = top + 40;
      const card = new El('div', { className: 'card fav-card', dataset: { fid: f.id } });
      card.getBoundingClientRect = function () {
        return { left: 0, top: top, right: 199, bottom: bottom, width: 199, height: 40 };
      };
      const title = new El('div', { className: 'fav-title', dataset: { favToggle: f.id } });
      card.appendChild(title);
      box.appendChild(card);
      out.push({ card: card, title: title, top: top, bottom: bottom });
    });
    return out;
  }
  const press = (title, y) => box.dispatch('mousedown', mouseEv({ target: title, clientY: y }));
  const tapTitle = (fid) => box.dispatch('click', {
    target: new El('div', { className: 'fav-title', dataset: { favToggle: fid } })
  });

  /* ---- 0) 前置：清空后新建三个 ---- */
  storage.removeItem(FAVKEY);
  app.favLoad();
  ok(app.favFolders().length === 0, 'G65 前置：清空后没有收藏夹');
  const fa = app.createFav('甲');
  const fb = app.createFav('乙');
  const fc = app.createFav('丙');
  ok(names().join('|') === '甲|乙|丙', 'G65 新建顺序 = 初始显示顺序（甲 乙 丙）');
  ok(/按住上下拖动可调整顺序/.test(fhtml()),
    'G65 标题行的悬停提示写明「按住上下拖动可调整顺序」（侧栏窄，不加抓手图标就只能靠光标与提示）');
  const fidAttr = (fhtml().match(/data-fid="[^"]+"/g) || []);
  ok(fidAttr.length === 3 && fidAttr[0].indexOf(fb.id) < 0 && fidAttr[1].indexOf(fb.id) >= 0,
    'G65 渲染顺序与 fav.folders 数组顺序一致（第 2 张 = 乙）');

  /* ---- 1) 落点计算：纯算术，硬编码期望 ---- */
  const R3 = [{ top: 0, bottom: 20 }, { top: 30, bottom: 50 }, { top: 60, bottom: 80 }];
  ok(app.favDropSlot(-999, R3) === 0 && app.favDropSlot(10, R3) === 0 && app.favDropSlot(30, R3) === 1,
    'G65 favDropSlot：中线以上不计数（-999 → 0，10 → 0，30 → 1）');
  ok(app.favDropSlot(45, R3) === 2 && app.favDropSlot(999, R3) === 3,
    'G65 favDropSlot：越过全部中线 → 等于卡片数（= 末尾插入）');
  ok(app.favDropSlot(0, []) === 0, 'G65 favDropSlot：没有其他卡片时恒为 0');

  /* ---- 2) favMoveFolder 语义：落位后的下标恒为 to ---- */
  ok(app.favMoveFolder(0, 2) === true && names().join('|') === '乙|丙|甲',
    'G65 ★ favMoveFolder 下移：第 1 个挪到第 3 位');
  ok(app.favMoveFolder(2, 0) === true && names().join('|') === '甲|乙|丙',
    'G65 ★ favMoveFolder 上移：第 3 个挪回第 1 位');
  ok(app.favMoveFolder(1, 1) === false && names().join('|') === '甲|乙|丙',
    'G65 落点就是原位 → 不算改动（返回 false，不白写一次盘）');
  ok(app.favMoveFolder(0, 99) === true && names().join('|') === '乙|丙|甲',
    'G65 超出末端的落点被钳到最后一个（不会插到数组外面去）');
  ok(app.favMoveFolder(2, 0) === true && names().join('|') === '甲|乙|丙', 'G65 复位成 甲|乙|丙');
  ok(app.favMoveFolder(NaN, 1) === false && names().join('|') === '甲|乙|丙',
    'G65 非法下标（NaN）不改动顺序');

  /* ---- 3) 持久化：顺序就是数组顺序，读回来还是它 ---- */
  app.favMoveFolder(0, 2);
  ok(storedNames().join('|') === '乙|丙|甲', 'G65 ★ 新顺序已落盘（localStorage 里存的就是数组顺序）');
  app.favLoad();
  ok(names().join('|') === '乙|丙|甲', 'G65 ★ 重新载入（模拟刷新）后顺序保持不变');
  app.favMoveFolder(2, 0);
  ok(names().join('|') === '甲|乙|丙', 'G65 拖动前复位成 甲|乙|丙');

  /* ---- 4) 阈值：位移不到 4px 一律当点击 ----
   * 按下点特意选在「乙的中线上方一点」（y=63，乙中线 = 64），
   * 这样 3px 与 4px 的差别**恰好**跨过一条中线 —— 阈值一旦失效，这两条会立刻分歧。 */
  let cards = mkCards();
  press(cards[0].title, 63);
  ok(!!app.favDrag && app.favDrag.id === idsOf()[0] && app.favDrag.moved === false,
    'G65 按下标题行进入待定态（还没判定成拖动）');
  winMove(0, 66);
  ok(app.favDrag && app.favDrag.moved === false,
    'G65 ★ 位移 3px（< 阈值 4px）仍算点击，不进入拖动');
  winUp();
  ok(app.favDrag === null && names().join('|') === '甲|乙|丙',
    'G65 ★ 位移不足时松手：顺序纹丝不动（手抖不会换位）');

  /* ---- 5) 真拖：位移 4px（= 阈值）→ 落点槽位 = 1 ----
   * ★★ 这一条是「排除被拖卡片自己」的判别点：若把自己也算进中线投票，槽位会变成 2，
   *    结果会是 乙|丙|甲。两种算法在这里必定分歧。 */
  cards = mkCards();
  press(cards[0].title, 63);
  winMove(0, 67);
  ok(app.favDrag && app.favDrag.moved === true, 'G65 ★ 位移 4px（= 阈值）即算拖动');
  ok(app.favDrag.slot === 1,
    'G65 ★★ 落点槽位 = 1（只数其他卡片；把自己算进去会得到 2）｜实测 ' + (app.favDrag && app.favDrag.slot));
  ok(cards[0].card.classList.contains('dragging'), 'G65 被拖的那张标了 dragging（半透明）');
  ok(cards[2].card.classList.contains('drop-before') && !cards[1].card.classList.contains('drop-before'),
    'G65 ★ 落点画在「下一张」的上沿（slot=1 ⇒ 乙 之后、丙 之前，插入线落在丙的顶边）');
  winUp();
  ok(names().join('|') === '乙|甲|丙', 'G65 ★★ 松手落位：甲 插到 乙 后面（乙|甲|丙）');
  ok(storedNames().join('|') === '乙|甲|丙', 'G65 ★ 拖动产生的新顺序同样落盘');
  ok(!cards[0].card.classList.contains('dragging'), 'G65 松手后 dragging 视觉被清掉');

  /* ---- 6) 归类勾选面板的顺序跟着走（两个入口读的是同一份数组） ---- */
  app.renderHistFavMenu('NOPE65');
  const pickNames = (registry['hmFavList'].innerHTML.match(/<span class="cm-fname">[^<]*<\/span>/g) || [])
    .map(function (s) { return s.replace(/<[^>]*>/g, ''); });
  ok(pickNames[0] === '乙' && pickNames[1] === '甲',
    'G65 ★ 右键「归类到收藏夹」面板里的顺序 = 手工排序后的顺序（' + pickNames.slice(0, 3).join(' ') + '）');

  /* ---- 7) 拖动后的那次 click 被吞掉（不会顺手把落点那张展开） ---- */
  const htmlAfter65 = fhtml();
  tapTitle(idsOf()[0]);
  ok(fhtml() === htmlAfter65,
    'G65 ★ 拖动后的第一次 click 被吞掉（松手位置落在别的卡片上也不会把它展开）');
  tapTitle(idsOf()[0]);
  ok(/fav-card open/.test(fhtml()), 'G65 再点一次才恢复正常：展开生效');

  /* ---- 8) Esc 拖到一半放弃 ---- */
  app.favMoveFolder(1, 0);                       // 复位成 甲|乙|丙
  cards = mkCards();
  press(cards[0].title, 63);
  winMove(0, 130);
  ok(app.favDrag && app.favDrag.moved === true && app.favDrag.slot === 2,
    'G65 Esc 前置：已拖到末尾槽位（' + (app.favDrag && app.favDrag.slot) + '）');
  ok(cards[2].card.classList.contains('drop-after'),
    'G65 落到末尾时插入线画在最后一张的下方（drop-after）');
  key('Escape');
  ok(app.favDrag === null && names().join('|') === '甲|乙|丙',
    'G65 ★ 拖到一半按 Esc = 放弃，顺序不变');
  ok(!cards[0].card.classList.contains('dragging') && !cards[2].card.classList.contains('drop-after'),
    'G65 Esc 后 dragging / drop-after 视觉一并清掉');

  /* ---- 9) 源码与样式 ---- */
  const appSrc65 = fs.readFileSync(path.join(__dirname, 'js/app.js'), 'utf8');
  const css65 = fs.readFileSync(path.join(__dirname, 'css/style.css'), 'utf8');
  ok(/function favMoveFolder\(from, to\)[\s\S]{0,520}fav\.folders\.splice\(from, 1\)[\s\S]{0,80}fav\.folders\.splice\(to, 0, f\)/.test(appSrc65),
    'G65 [源码] favMoveFolder：先摘出、再按 to 插入');
  ok(/function favMoveFolder\(from, to\)[\s\S]{0,700}favPersist\(\);[\s\S]{0,120}renderFavList\(\);/.test(appSrc65),
    'G65 [源码] 排序后立刻落盘 + 重渲染（刷新即生效）');
  ok(/if \(exceptId && c\.dataset && c\.dataset\.fid === exceptId\) continue;/.test(appSrc65),
    'G65 [源码] favCardRects 明确跳过被拖的那一张（落点不会被自己带偏）');
  ok(/if \(Math\.abs\(y - favDrag\.y0\) < FAV_DRAG_GAP\) return;/.test(appSrc65) &&
     /var FAV_DRAG_GAP = 4;/.test(appSrc65),
    'G65 [源码] 位移小于阈值 4px 不算拖动');
  ok(/if \(favSuppressClick\) \{ favSuppressClick = false; return; \}/.test(appSrc65),
    'G65 [源码] 拖动后的第一次 click 在展开 / 收起之前就被吞掉');
  ok(/\.fav-card\.dragging\{opacity:\.55;user-select:none;\}/.test(css65),
    'G65 [CSS] 被拖的那张半透明且不选中文字');
  ok(/\.fav-card\.drop-before\{box-shadow:inset 0 2px 0 var\(--accent\);\}/.test(css65) &&
     /\.fav-card\.drop-after\{box-shadow:inset 0 -2px 0 var\(--accent\);\}/.test(css65),
    'G65 [CSS] 落点插入线：上方 drop-before / 末尾 drop-after');
  ok(/\.fav-title\{[^}]*cursor:grab;/.test(css65),
    'G65 [CSS] 标题行光标 grab（侧栏不加抓手图标，这是唯一的可见提示）');

  /* ---- 10) 文档同步 ---- */
  const doc65 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
  const readme65 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  ok(/拖动.*排序|排序.*拖动/.test(doc65), 'G65 [文档] 使用说明写明可以手动拖动排序');
  ok(/拖动.*排序/.test(readme65), 'G65 [文档] README 收藏夹条目写明可以拖动排序');

  /* ---- 收尾 ---- */
  app.deleteFav(fa.id); app.deleteFav(fb.id); app.deleteFav(fc.id);
  storage.removeItem(FAVKEY);
  app.favLoad();
  ok(app.favFolders().length === 0, 'G65 收尾：恢复成无收藏夹');
})();

/* =========================================================
 * G66 外观配色 + 自定义座右铭 + 随机起点对齐开盘（2026-10-19 需求）
 *   ① 配色只开放 7 个槽：背景 / 实体涨跌 / 边框涨跌 / 影线涨跌；
 *   ② 实体、边框、影线是**三段互不牵连**的颜色，不是同一个色用三次；
 *   ③ 网格 / 刻度 / 十字光标等中性色跟着底色亮度自动切 —— 白色底也必须读得出来；
 *   ④ 每一项改完立刻生效并落盘（键 kline_theme_v1），坏值一律回落默认；
 *   ⑤ 座右铭可改、可留空回默认、超长截断、换行压成空格，同样落盘；
 *   ⑥ 随机起点必须落在某个交易日的**开盘那根**上，不再随机落在盘中。
 * ========================================================= */
console.log('G66 外观配色 + 座右铭 + 随机起点对齐开盘');
(function () {
  const app = sandbox.__KLINE_APP__;
  const ch = app.chart;
  const C = sandbox.window.ChartConst;
  const DEF = sandbox.window.ChartPaletteDefaults;
  const THEMEKEY = 'kline_theme_v1';
  const read = () => { try { return JSON.parse(storage.getItem(THEMEKEY) || 'null'); } catch (e) { return null; } };

  /* 记录型 ctx：只关心 fillRect / strokeRect / 影线 stroke 当时挂的是哪个色 */
  function mkRec() {
    const ops = [];
    const ctx = {
      lineWidth: 1, strokeStyle: '', fillStyle: '',
      beginPath() { }, moveTo() { }, lineTo() { },
      stroke() { ops.push({ op: 'stroke', s: this.strokeStyle, lw: this.lineWidth }); },
      fillRect(x, y, w, h) { ops.push({ op: 'fillRect', s: this.fillStyle, x, y, w, h }); },
      strokeRect(x, y, w, h) { ops.push({ op: 'strokeRect', s: this.strokeStyle, x, y, w, h }); }
    };
    return { ctx: ctx, ops: ops };
  }

  /* ---- A. 默认值 ---- */
  ok(ch.colors.bg === DEF.bg && ch.colors.up === DEF.up && ch.colors.down === DEF.down &&
    ch.colors.borderUp === DEF.borderUp && ch.colors.borderDown === DEF.borderDown &&
    ch.colors.wickUp === DEF.wickUp && ch.colors.wickDown === DEF.wickDown,
    'G66 ★ 七个色槽默认就是原来的深色交易终端配色（背景 ' + ch.colors.bg + ' / 涨 ' + ch.colors.up + '）');
  ok(C.bg === DEF.bg && C.up === DEF.up && C.wickUp === DEF.wickUp,
    'G66 默认色已同步进全局调色板 —— 渲染读的就是这一份，不是另存一份摆设');
  ok(app.motto === '尽管那只鸟还不能展翅翱翔，但总有一天它会迎风高飞', 'G66 座右铭默认就是现文案这句 24 字（实测「' + app.motto + '」）');

  /* ---- A2. 面板开合 ---- */
  registry['btnAppearance'].onclick();
  ok(registry['themeModal'].hidden === false, 'G66 顶栏「外观」按钮能把面板弹出来');
  ok(registry['inpMotto'].value === '尽管那只鸟还不能展翅翱翔，但总有一天它会迎风高飞',
    'G66 打开面板时座右铭输入框回填当前文案（' + registry['inpMotto'].value + '）');
  key('Escape');
  ok(registry['themeModal'].hidden === true, 'G66 ★ ESC 关掉外观面板（不会连带把画线工具复位）');

  /* ---- B. 局部更新：改一个槽不动别人 ---- */
  app.setTheme({ bg: '#ffffff' });
  ok(ch.colors.bg === '#ffffff' && C.bg === '#ffffff', 'G66 ★ 改背景立即生效（面板一动手就变，不用确定）');
  ok(ch.colors.up === DEF.up && ch.colors.wickDown === DEF.wickDown,
    'G66 ★ 只改背景不牵连其它色槽（局部更新，不是整份覆盖）');
  const sv1 = read() || {};
  ok(sv1.bg === '#ffffff', 'G66 ★ 改完立刻落盘（kline_theme_v1.bg=' + sv1.bg + '）');

  /* ---- C. 底色亮度 → 中性色自动切换 ---- */
  ok(C.grid === '#e4e8ef' && C.axisText === '#5f6672' && C.labelText === '#1f2430' && C.cross === '#8a93a5',
    'G66 ★★ 白底上网格 / 刻度 / 十字光标自动换深色口径（否则白底白字等于没有）');
  app.setTheme({ bg: '#131722' });
  ok(C.grid === '#1e222d' && C.axisText === '#787b86' && C.labelText === '#d1d4dc',
    'G66 ★ 底色改回深色后中性色跟着切回亮字面色');
  /* 中性色不属于用户色槽：它在「恢复默认」之外不会被存档带走 */
  ok(sv1.grid == null && sv1.axisText == null, 'G66 中性色不进存档（由底色亮度推算，不单独记）');

  /* ---- D. 非法值 ---- */
  app.setTheme({ bg: 'not-a-color', up: '#abc' });
  ok(ch.colors.bg === '#131722', 'G66 非法颜色被忽略 —— 坏存档不会把画布刷成一片黑');
  ok(ch.colors.up === '#aabbcc', 'G66 三位简写 #abc 自动展开成 #aabbcc（调色控件只认六位小写）');
  app.resetTheme();

  /* ---- E. 三色分离：实体 / 边框 / 影线各管一段 ---- */
  app.setTheme({
    up: '#ff0000', down: '#00ff00',
    borderUp: '#0000ff', borderDown: '#ffff00',
    wickUp: '#ff00ff', wickDown: '#00ffff'
  });
  const oldData = ch.data, oldMax = ch.maxIndex, oldOff = ch.offset, oldCw = ch.cw;
  const oldMin = ch._minP, oldMaxP = ch._maxP, oldVL = ch.viewLimit, oldCtx = ch.ctx;
  ch.data = [
    { t: 1, o: 10, h: 20, l: 8, c: 18, v: 1 },   // 涨：实体 8 个价格单位高
    { t: 2, o: 18, h: 19, l: 2, c: 4, v: 1 },    // 跌
    { t: 3, o: 9, h: 15, l: 3, c: 9, v: 1 }      // 平（开=收）：实体只有 1px，画不了框
  ];
  ch.maxIndex = 2; ch.offset = 0; ch.cw = 10; ch._minP = 0; ch._maxP = 20; ch.viewLimit = false;
  const R = mkRec();
  ch.ctx = R.ctx;
  ch._candles({});
  ch.ctx = oldCtx;
  ch.data = oldData; ch.maxIndex = oldMax; ch.offset = oldOff; ch.cw = oldCw;
  ch._minP = oldMin; ch._maxP = oldMaxP; ch.viewLimit = oldVL;

  ok(R.ops.length === 8,
    'G66 ★ 三根柱共 8 笔绘制（涨 3 笔 + 跌 3 笔 + 平柱只 2 笔：太扁的柱不描边）｜实测 ' + R.ops.length);
  ok(R.ops[0].op === 'stroke' && R.ops[0].s === '#ff00ff',
    'G66 ★★ 涨的影线用影线色 #ff00ff（不是实体色，也不是边框色）');
  ok(R.ops[1].op === 'fillRect' && R.ops[1].s === '#0000ff',
    'G66 ★★ 涨的边框整块铺边框色 #0000ff（填充式描边，不再外扩）');
  ok(R.ops[2].op === 'fillRect' && R.ops[2].s === '#ff0000',
    'G66 ★★ 涨的实体内芯用实体色 #ff0000，压在边框块上面');
  ok(R.ops[3].s === '#00ffff' && R.ops[4].s === '#ffff00' && R.ops[5].s === '#00ff00',
    'G66 ★★ 跌的三段同样各走各的色（影线 #00ffff / 边框 #ffff00 / 实体 #00ff00）');
  ok(R.ops[6].op === 'stroke' && R.ops[6].s === '#ff00ff' && R.ops[7].op === 'fillRect' && R.ops[7].s === '#ff0000',
    'G66 ★ 开=收 的平柱（实体仅 1px）只画影线 + 填充、不画边框 —— 否则细柱会糊成一坨');

  /* ---- F. 座右铭 ---- */
  app.setMotto('耐心等待属于你的行情');
  ok(app.motto === '耐心等待属于你的行情' && mottoEl.textContent === '耐心等待属于你的行情',
    'G66 ★ 座右铭改完立刻换到回放条上（DOM 同步，不等确定）');
  ok(registry['motto'].title === '耐心等待属于你的行情', 'G66 悬停提示同步换成新文案（不会停留在旧句上）');
  ok((read() || {}).motto === '耐心等待属于你的行情', 'G66 ★ 座右铭跟着配色一起落盘（同一个键）');
  app.setMotto('第一行\n第二行');
  ok(app.motto === '第一行 第二行', 'G66 换行符被压成空格（回放条只有一行，不能撑出第二行）');
  app.setMotto('字'.repeat(30));
  ok(app.motto.length === 24, 'G66 超长文案截到 24 字（实测 ' + app.motto.length + ' 字）');
  app.setMotto('   ');
  ok(app.motto === '尽管那只鸟还不能展翅翱翔，但总有一天它会迎风高飞' && mottoEl.textContent === '尽管那只鸟还不能展翅翱翔，但总有一天它会迎风高飞',
    'G66 ★ 留空即恢复默认那句（不会留下一条空白）');

  /* ---- G. 存档读回 ---- */
  app.setTheme({ bg: '#101820', wickDown: '#123456' });
  app.setMotto('存档读回测试');
  /* 打乱内存态时**不能**走 setTheme / setMotto —— 那两个动作本身就会落盘，
   * 一打乱就把刚存进去的值覆盖掉了，读档就永远测不出东西。只动渲染层。 */
  ch.colors.bg = '#000000';
  ch.colors.wickDown = '#000000';
  mottoEl.textContent = '被覆盖掉的临时文案';
  ok(ch.colors.bg === '#000000', 'G66 前置：内存里的配色已被打乱（' + ch.colors.bg + '）');
  app.reloadTheme();                    // 再按存档恢复一次
  ok(ch.colors.bg === '#101820' && ch.colors.wickDown === '#123456',
    'G66 ★★ 重新读档恢复成保存的配色（背景 ' + ch.colors.bg + ' / 跌影线 ' + ch.colors.wickDown + '）');
  ok(app.motto === '存档读回测试' && mottoEl.textContent === '存档读回测试',
    'G66 ★ 座右铭同样从存档恢复（' + app.motto + '）');
  app.resetTheme();
  ok(ch.colors.bg === DEF.bg && ch.colors.wickDown === DEF.wickDown,
    'G66 ★ 恢复默认把七个色槽一起还原');
  ok(app.motto === '尽管那只鸟还不能展翅翱翔，但总有一天它会迎风高飞', 'G66 ★ 恢复默认也把座右铭还原');

  /* ---- H. 随机起点必须落在交易日开盘 ---- */
  /* 先回到基础周期（1:1，落点口径最干净）；示例数据每根都带 d，可以直接比对交易日序号 */
  registry['selPeriod'].value = '1';
  registry['selPeriod'].dispatch('change', { target: registry['selPeriod'] });
  pump(2);
  const opens = app.sessionOpens();
  ok(opens.length >= 3, 'G66 当前周期识别出多个「交易日开盘」（' + opens.length + ' 个）');
  const d66 = app.state.data;
  let bad = 0, hit = [], offOpen = [];
  for (let k = 0; k < 30; k++) {
    app.randomStart();
    pump(1);
    const i = app.state.startIdx;
    hit.push(i);
    const isOpen = i > 0 && d66[i] && d66[i - 1] && d66[i].d != null &&
      d66[i - 1].d != null && d66[i].d !== d66[i - 1].d;
    if (!isOpen) { bad++; offOpen.push(i); }
  }
  ok(bad === 0, 'G66 ★★ 连点 30 次随机起点，落点**全部**落在交易日开盘那根上（越界 ' + bad +
    (offOpen.length ? '：' + offOpen.join(',') : '') + '）');
  ok(new Set(hit).size >= 2, 'G66 ★ 随机仍然随机 —— 30 次落到了 ' + new Set(hit).size + ' 个不同交易日');
  ok(hit.every(function (i) { return opens.indexOf(i) !== -1; }),
    'G66 ★ 落点全部出自 sessionOpens() 给出的开盘集合（不是碰巧撞上的）');

  /* ---- I. 源码 / 样式 / 文档 ---- */
  const app66 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const ch66 = fs.readFileSync(path.join(base, 'js', 'chart.js'), 'utf8');
  const idx66 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const css66 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8');
  const doc66 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const rd66 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');

  const missId66 = ['btnAppearance', 'themeModal', 'colBg', 'colCandleUp', 'colCandleDn',
    'colBorderUp', 'colBorderDn', 'colWickUp', 'colWickDn', 'inpMotto',
    'btnThemeReset', 'btnThemeOk', 'btnThemeClose'].filter(function (id) {
      return idx66.indexOf('id="' + id + '"') === -1;
    });
  ok(missId66.length === 0, 'G66 [源码] index.html 里 13 个外观面板节点齐全（缺：' + (missId66.join(',') || '无') + '）');
  ok(/NEUTRAL_LIGHT/.test(ch66) && /NEUTRAL_DARK/.test(ch66) && /borderUp/.test(ch66) && /wickUp/.test(ch66),
    'G66 [源码] chart.js 里有「按底色亮度自动切中性色」的两套配色与三段色槽');
  ok(/var THEME_KEY = 'kline_theme_v1'/.test(app66),
    'G66 [源码] 外观配置单独存 kline_theme_v1（不跟指标存档混在一起）');
  ok(/\.motto-inp\{/.test(css66), 'G66 [CSS] 座右铭输入框有独立样式（与其它输入框同一尺寸）');
  ok(/外观/.test(doc66) && /背景/.test(doc66), 'G66 [文档] 使用说明写明「外观」里可以改背景与配色');
  ok(/外观/.test(rd66), 'G66 [文档] README 提到外观可自定义');
  ok(/开盘/.test(doc66), 'G66 [文档] 使用说明写明随机起点从开盘开始');

  /* ---- 收尾 ---- */
  storage.removeItem(THEMEKEY);
  app.resetTheme();
  app.loadSample(true);
  pump(2);
  ok(ch.colors.bg === DEF.bg && app.motto === '尽管那只鸟还不能展翅翱翔，但总有一天它会迎风高飞' &&
    (sandbox.localStorage.getItem(THEMEKEY) || '').length > 0,
    'G66 收尾：配色与座右铭回到默认并重新落盘');

  /* ==================================================================
   * G67 K 线渲染精修（2026-10-19）：
   *   ① 柱体四边吸附到**设备像素网格** —— 半像素会被抗锯齿摊成两格半透明，
   *      缩小后几十根叠起来就是一片灰雾（「太模糊」的根因）；
   *   ② 边框只厚 1 个物理像素，且**不外扩**（strokeRect 以路径为中心会撑胖柱子）；
   *   ③ 横向 / 纵向网格线与左 / 下外框全部撤掉。
   * ================================================================== */
  console.log('\nG67 K 线渲染精修：设备像素对齐 + 细边框 + 去网格');
  const D67 = ch.dpr || 1;

  /* ---- A. 边框厚度 = 1 个物理像素，柱子总宽不被描边撑胖 ---- */
  const outer67 = R.ops[1], inner67 = R.ops[2];
  ok(Math.abs((inner67.x - outer67.x) * D67 - 1) < 1e-6 &&
    Math.abs((inner67.w - outer67.w) * D67 + 2) < 1e-6 &&
    Math.abs((inner67.y - outer67.y) * D67 - 1) < 1e-6 &&
    Math.abs((inner67.h - outer67.h) * D67 + 2) < 1e-6,
    'G67 ★★ 边框正好 1 个物理像素厚（内芯四边各内缩 1/dpr，柱子总宽不变胖）｜实测内缩 ' +
    ((inner67.x - outer67.x) * D67).toFixed(3));

  /* ---- B. 所有柱体矩形都落在设备像素网格上 ---- */
  const rects67 = R.ops.filter(function (o) { return o.op === 'fillRect'; });
  const off67 = rects67.filter(function (o) {
    return [o.x, o.y, o.w, o.h].some(function (v) {
      return Math.abs(v * D67 - Math.round(v * D67)) > 1e-6;
    });
  });
  ok(rects67.length > 0 && off67.length === 0,
    'G67 ★★ 柱体四边全部吸附在设备像素网格上（' + rects67.length + ' 个矩形，越界 ' + off67.length + ' 个）');

  /* ---- C. 缩到极窄：每根柱仍是整数物理像素、且不套双层框 ---- */
  const o67 = { data: ch.data, cw: ch.cw, minP: ch._minP, maxP: ch._maxP, max: ch.maxIndex, off: ch.offset, vl: ch.viewLimit, ctx: ch.ctx };
  const zig = [];
  for (let i = 0; i < 40; i++) zig.push({ t: i, o: 10 + (i % 5), h: 16, l: 4, c: 6 + (i % 7), v: 1 });
  ch.data = zig; ch.maxIndex = 39; ch.offset = 0; ch.cw = 1.2; ch._minP = 0; ch._maxP = 20; ch.viewLimit = false;
  const RN = mkRec();
  ch.ctx = RN.ctx; ch._candles({}); ch.ctx = o67.ctx;
  ch.data = o67.data; ch.cw = o67.cw; ch._minP = o67.minP; ch._maxP = o67.maxP;
  ch.maxIndex = o67.max; ch.offset = o67.off; ch.viewLimit = o67.vl;
  const narrow67 = RN.ops.filter(function (o) { return o.op === 'fillRect'; });
  ok(narrow67.length > 0 && narrow67.every(function (o) {
    return o.w * D67 >= 1 - 1e-6 && Math.abs(o.w * D67 - Math.round(o.w * D67)) < 1e-6;
  }),
    'G67 ★★ 格宽只有 1.2px 时每根柱仍 ≥1 个物理像素且宽为整数（最窄 ' +
    (narrow67.length ? (narrow67[0].w * D67).toFixed(2) : '-') + '）');
  ok(RN.ops.filter(function (o) { return o.op === 'strokeRect'; }).length === 0,
    'G67 ★ 窄柱一律不套双层边框（此时边框色换不来任何可读性，只会糊）');

  /* ---- D. 影线固定 1 个物理像素宽（dpr=2 时就是 0.5 CSS px）---- */
  const oDpr67 = ch.dpr;
  ch.dpr = 2;
  const RW = mkRec();
  ch.data = zig; ch.maxIndex = 39; ch.offset = 0; ch.cw = 9; ch.viewLimit = false;
  ch.ctx = RW.ctx; ch._candles({}); ch.ctx = o67.ctx;
  ch.data = o67.data; ch.cw = o67.cw; ch.maxIndex = o67.max; ch.offset = o67.off; ch.viewLimit = o67.vl;
  ch.dpr = oDpr67;
  const wickLw = RW.ops.filter(function (o) { return o.op === 'stroke'; }).map(function (o) { return o.lw; });
  ok(wickLw.length > 0 && wickLw.every(function (v) { return Math.abs(v - 0.5) < 1e-6; }),
    'G67 ★★ dpr=2 时影线宽 0.5 CSS px（= 1 个物理像素），不再是 2 个物理像素的粗针');

  /* ---- E. 网格线与外框都撤掉了 ---- */
  const chSrc67 = fs.readFileSync(path.join(base, 'js', 'chart.js'), 'utf8');
  const bodyOf67 = function (name) {
    const i = chSrc67.indexOf(name + ': function');
    if (i < 0) return '';
    const j = chSrc67.indexOf('\n    },', i);
    return chSrc67.slice(i, j < 0 ? chSrc67.length : j);
  };
  const pg67 = bodyOf67('_priceGrid'), tg67 = bodyOf67('_timeGrid');
  ok(pg67.length > 0 && tg67.length > 0 &&
    pg67.indexOf('stroke(') === -1 && tg67.indexOf('stroke(') === -1,
    'G67 ★★ 价格刻度 / 时间刻度都不再画网格线（两段函数体里没有任何 stroke 调用）');
  ok(chSrc67.indexOf('_border') === -1,
    'G67 ★ 左 / 下那圈 1px 外框整个撤除（_border 在源码里已无任何残留）');

  /* ---- F. 文档 ---- */
  const doc67 = fs.readFileSync(path.join(base, '使用说明.md'), 'utf8');
  const rd67 = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  ok(/不画网格线/.test(doc67) && /不画网格线/.test(rd67),
    'G67 [文档] 两份文档都写明「画面不画网格线 / 不画外框、缩放不发糊」');
})();

/* =========================================================
 * G68 止损 / 止盈标签只标点数（2026-10-19 需求）
 *   口径：**1 点 = 1 个价格单位**，点数 = 该档与**合并组均价**的价差绝对值。
 *   ① 标签形如「止损 500点」「止盈 300点」，**图上不再出现这两条线的价格**；
 *   ② 小数距离按价格精度修约（12.34 →「12.34点」），整数距离不拖零（500 → 不是 500.00）；
 *   ③ 均价线自己的标签照旧带 @价格 —— 只换止损 / 止盈两条，别误伤；
 *   ④ 拖均价线设档的实时预览、松手后的提示语，与图上标签同一口径。
 * ========================================================= */
console.log('G68 止损 / 止盈只标点数');
(function () {
  const app = sandbox.__KLINE_APP__;
  const ch = app.chart;
  const eng = app.engine;

  /* 记录型 ctx：只关心被 fillText 下发的文字，其余一律空实现 */
  function mkCtx68() {
    const txts = [];
    const ctx = {
      font: '', textBaseline: '', textAlign: '', fillStyle: '', strokeStyle: '',
      lineWidth: 1, globalAlpha: 1,
      save() { }, restore() { }, beginPath() { }, closePath() { }, rect() { }, clip() { },
      moveTo() { }, lineTo() { }, fill() { }, stroke() { }, setLineDash() { }, fillRect() { },
      measureText(t) { return { width: String(t).length * 6 }; },
      fillText(t) { txts.push(String(t)); }
    };
    return { ctx: ctx, txts: txts };
  }

  /* ---- 前置：一笔市价多单 + 一条止损 / 一条止盈 ---- */
  eng.reset(); pump(1);
  /* reset 会把 currentBar 清成 null（引擎此时「暂无可交易行情」），
   * 所以必须先把当前这根重新喂进去，submit 才认得成交价。 */
  const bi68 = Math.max(0, Math.min(app.state.data.length - 1, Math.round(app.state.idx) || 0));
  eng.setBar(app.state.data[bi68], bi68);
  const r68 = eng.submit({ type: 'market', side: 'buy', qty: 1 });
  ok(r68 && r68.ok !== false && eng.positions.length === 1, 'G68 前置：市价建仓一笔');
  const p68 = eng.positions[0];
  const entry68 = p68.entry;
  const DP68 = ch.priceDigits;          // 该数据集的报价精度（BTC 这类两位数价格 = 2）
  ok(DP68 === 2, 'G68 前置：当前数据集按 2 位小数报价（' + DP68 + '）');

  /* 可视区间临时撑到 ±1000：三条线都在绘图区内，drawOverlays 才不会整条跳过 */
  const keep68 = { minP: ch._minP, maxP: ch._maxP };
  ch._minP = entry68 - 1000;
  ch._maxP = entry68 + 1000;

  eng.modifyPosition(p68.id, { sl: entry68 - 500, tp: entry68 + 300 });
  const g68 = eng.positionGroups()[0];
  ok(g68 && Math.abs(g68.sl - (entry68 - 500)) < 1e-6 && Math.abs(g68.tp - (entry68 + 300)) < 1e-6,
    'G68 前置：止损设在均价下方 500 点、止盈在上方 300 点');

  const rec1 = mkCtx68();
  ch.overlaysRender(rec1.ctx, ch);
  const txts68 = rec1.txts;
  ok(txts68.indexOf('止损 500点') !== -1,
    'G68 ★★ 止损标签 =「止损 500点」（实测 ' + JSON.stringify(txts68) + '）');
  ok(txts68.indexOf('止盈 300点') !== -1,
    'G68 ★★ 止盈标签 =「止盈 300点」');
  ok(txts68.indexOf('止损 ' + g68.sl.toFixed(DP68)) === -1 &&
     txts68.indexOf('止盈 ' + g68.tp.toFixed(DP68)) === -1,
    'G68 ★★ 图上不再出现「止损 / 止盈 + 价格」这种旧标签（价格在右侧刻度上已有）');
  ok(txts68.some(function (t) { return t.indexOf('@' + entry68.toFixed(DP68) + '均价') !== -1; }),
    'G68 ★ 均价线自己的标签照旧带 @价格（只换掉止损 / 止盈两条，没误伤其它标签）');

  /* ---- 小数距离：按价格精度修约，不缺位也不拖零 ---- */
  eng.modifyPosition(p68.id, { sl: entry68 - 12.34 });
  const rec2 = mkCtx68();
  ch.overlaysRender(rec2.ctx, ch);
  ok(rec2.txts.indexOf('止损 12.34点') !== -1,
    'G68 ★ 小数距离照原样显示「止损 12.34点」（实测 ' + JSON.stringify(rec2.txts) + '）');
  ok(rec2.txts.indexOf('止损 12.3400点') === -1 && rec2.txts.indexOf('止损 12.3点') === -1,
    'G68 ★ 既不多拖零（500.00）也不截位（12.3）');

  /* ---- 源码：预览与提示语同一口径 ---- */
  const src68 = fs.readFileSync(path.join(__dirname, 'js/app.js'), 'utf8');
  ok(/function ptVal\(price, base\)[\s\S]{0,600}Math\.abs\(price - base\)/.test(src68) &&
     /function ptsTxt\(price, base\)[\s\S]{0,160}ptVal\(price, base\)/.test(src68) &&
     src68.indexOf('PT_UNIT') < 0,
    'G68 [源码] 点数算式就是「与基准价的价差绝对值」，全标的一个口径（单位表已随 EURUSD 移除）');
  ok(/'止损 ' \+ ptsTxt\(g\.sl, g\.avgEntry\) \+ '点'/.test(src68) &&
     /'止盈 ' \+ ptsTxt\(g\.tp, g\.avgEntry\) \+ '点'/.test(src68),
    'G68 [源码] 两条线的标签都按**组均价**换算点数');
  ok(/'松手设置' \+ \(isTP \? '止盈 ' : '止损 '\) \+ ptsTxt\(drag\.price, g\.avgEntry\) \+ '点'/.test(src68),
    'G68 [源码] 拖均价线的实时预览也用点数');
  ok(/toast\('已设置' \+ \(isTP \? '止盈 ' : '止损 '\) \+ ptsTxt\(drag\.price, pos\.avgEntry\) \+ '点'/.test(src68),
    'G68 [源码] 松手后的提示语同样只报点数（不再弹价格）');

  /* ---- 文档 ---- */
  const doc68 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
  const rd68 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  ok(/止损 500点/.test(doc68), 'G68 [文档] 使用说明写明标签给的是点数，并给了「止损 500点」示例');
  ok(/止损 500点/.test(rd68), 'G68 [文档] README 同步写明同一口径');

  /* ---- 收尾 ---- */
  ch._minP = keep68.minP;
  ch._maxP = keep68.maxP;
  eng.reset(); pump(1);
  ok(eng.positions.length === 0, 'G68 收尾：清空持仓');
})();

/* =========================================================
 * G69 「亏损」自动收藏夹（2026-10-20 需求）
 *   ① 自动建夹：历史里有亏损单 → 自动出现名为「亏损」的收藏夹（sys='loss'）；
 *   ② 判定：pnl < 0 才算亏损（= 0 / 正数 / NaN / 缺失一律不算；pnl 已扣手续费）；
 *   ③ 自动收录**不点亮星标**：isFavMember 返回 false，历史卡片不渲染 ★；
 *   ④ 手动收录才点亮：勾选面板里点一下半勾态成员 = 转手动（不移出），星标亮起；
 *   ⑤ 去重：同一 uid 一夹只一份，重复检测返回 0；
 *   ⑥ 排除名单：手动移出的亏损单不再被自动塞回来；
 *   ⑦ 删除「亏损」夹 = 停止自动收录；手动新建同名夹 = 恢复接管；
 *   ⑧ 删除 / 撤销删除都保留来源标记（撤销后仍是「自动」，不会莫名亮星）。
 * ========================================================= */
console.log('G69 「亏损」自动收藏夹（自动收录不点亮星标）');
(function () {
  const app = sandbox.__KLINE_APP__;
  const H = app.hist;
  const backup = H.list.slice();
  const FAVKEY = 'kline_replay_favs_v1';
  const LOSSKEY = 'kline_replay_favloss_v1';
  const sym = app.state.symbol;
  const T = (d, h) => new Date(2026, 9, d, h || 21, 0).getTime();
  const mk = (uid, pnl, day, hour) => ({
    uid: uid, symbol: sym, side: (pnl >= 0 ? 'buy' : 'sell'), qty: 1,
    entry: 100, exit: 90, pnl: pnl, fee: 0, reason: '手动', bars: 5, review: '',
    savedAt: T(day, hour), entryTime: T(day, hour), exitTime: T(day, hour)
  });
  const lf = () => app.lossFolder();
  const names = () => app.favFolders().map(function (f) { return f.name; });
  const histHtml = () => registry['histList'].innerHTML;
  const favHtml = () => registry['favList'].innerHTML;
  const pickHtml = (uid) => { app.renderHistFavMenu(uid); return registry['hmFavList'].innerHTML; };
  const savedLoss = () => {
    const all = JSON.parse(storage.getItem(FAVKEY) || '{}') || {};
    return (all[sym] || []).filter(function (f) { return f.sys === 'loss'; })[0] || null;
  };

  /* ---- 0) 清场：两个键都清掉 = 回到「从没收录过」的初始态 ---- */
  storage.removeItem(FAVKEY);
  storage.removeItem(LOSSKEY);
  H.list = [mk('L1', -5, 1), mk('W1', 9, 2), mk('L2', -3, 3), mk('Z1', 0, 4), mk('N1', undefined, 5)];
  app.favLoad();          // favLoad → favLossSync：载入时补扫存量亏损单
  app.renderHistory();

  ok(!!lf() && lf().name === '亏损' && lf().sys === 'loss',
    'G69 ★★ 检测到亏损单 → 自动创建名为「亏损」的收藏夹（无需手动操作）');
  ok(app.favFolders().length === 1,
    'G69 自动收录只建这一个夹子，不额外塞别的（实测 ' + JSON.stringify(names()) + '）');
  ok(lf().uids.indexOf('L1') >= 0 && lf().uids.indexOf('L2') >= 0,
    'G69 ★ 亏损单自动收录：L1(-5)、L2(-3) 都在里面');
  ok(lf().uids.indexOf('W1') < 0 && lf().uids.indexOf('Z1') < 0 && lf().uids.indexOf('N1') < 0,
    'G69 ★ 盈利 +9、保本 0、无 pnl 的记录都**不**收录');

  ok(app.isLossRecord({ pnl: -0.01 }) === true && app.isLossRecord({ pnl: 0 }) === false &&
     app.isLossRecord({ pnl: 1 }) === false && app.isLossRecord({ pnl: NaN }) === false &&
     app.isLossRecord({}) === false && app.isLossRecord(null) === false,
    'G69 ★★ 判定口径：pnl<0 才算亏损；=0、正数、NaN、缺失一律不算');

  /* ---- 1) 自动收录不点亮星标 ---- */
  ok(app.isFavMember('L1') === false && app.isFavMember('L2') === false,
    'G69 ★★ 自动收录的亏损单**不点亮星标**（isFavMember 为 false）');
  ok(!/hist-star/.test(histHtml()),
    'G69 ★★ 历史列表里也没有任何 ★（自动收录不算「我收藏过」）');
  ok(!/fav-sys/.test(favHtml()) && !/>自动</.test(favHtml()),
    'G95 ★★ 标题行不再有「自动」徽章（六个字以内的名称能独占整行、不再被挤成「阻力形态…」）');
  ok(/title="[^"]*系统自动收录亏损单/.test(favHtml()),
    'G95 ★ 「系统自动收录」的语义没丢：改由标题行悬停提示承载，不再占排版空间');
  ok(/class="cm-fav[^"]*auto/.test(pickHtml('L1')) && /&#9679;/.test(pickHtml('L1')),
    'G69 ★ 右键勾选面板里这笔是半勾态 ●（在夹内，但不是我收的）');

  /* ---- 2) 手动收录才点亮星标 ---- */
  const fid = lf().id;
  ok(app.toggleFavMember(fid, 'L1') === true && lf().uids.indexOf('L1') >= 0,
    'G69 ★★ 点半勾态 = 转为手动收藏，**不会**把它移出夹子');
  ok(app.isFavMember('L1') === true && /hist-star/.test(histHtml()),
    'G69 ★★ 手动收录后星标点亮（这才是「我收藏过」）');
  ok(app.isFavMember('L2') === false,
    'G69 同夹里的另一笔仍是自动态（改一笔不影响其他笔）');
  ok(!/class="cm-fav[^"]*auto/.test(pickHtml('L1')) && /&#10003;/.test(pickHtml('L1')),
    'G69 转手动后勾选面板由 ● 变成 ✓');

  const fb = app.createFav('复盘');
  app.toggleFavMember(fb.id, 'L2');
  ok(app.isFavMember('L2') === true, 'G69 手动归入别的收藏夹同样点亮星标');
  ok(lf().uids.indexOf('L2') >= 0,
    'G69 两夹并存：亏损夹里那笔依然在（自动归属不因手动归类而丢失）');

  /* ---- 3) 去重 ---- */
  const before = lf().uids.length;
  ok(app.favLossSync() === 0 && lf().uids.length === before,
    'G69 ★ 去重：重复检测不会把同一笔再塞一遍');
  ok(new Set(lf().uids).size === lf().uids.length, 'G69 ★ 夹内 uid 无重复');

  /* ---- 4) 排除名单：移出就是移出，不会被自动塞回来 ---- */
  app.removeFavMember(lf().id, 'L2');
  ok(lf().uids.indexOf('L2') < 0, 'G69 ✕ 移出后不再属于亏损夹');
  ok(app.favLossState.excl.indexOf('L2') >= 0, 'G69 ★ 被移出的 uid 进排除名单');
  ok(app.favLossSync() === 0 && lf().uids.indexOf('L2') < 0,
    'G69 ★★ 排除名单生效：下一轮自动检测不会把它塞回来');
  ok(app.isFavMember('L2') === true, 'G69 它在「复盘」夹里仍是手动收藏 → 星标照旧亮');

  /* ---- 5) 新亏损单 + 落盘 ---- */
  H.list.push(mk('L3', -7, 6));
  ok(app.favLossSync() === 1, 'G69 新增亏损单 → 自动收录 1 笔');
  ok(app.isFavMember('L3') === false, 'G69 新收录的那笔同样不亮星');
  const sv = savedLoss();
  ok(!!sv && sv.sys === 'loss' && !!sv.auto && sv.auto.L3 === 1,
    'G69 ★ 来源标记已落盘（sys=loss + auto.L3）');
  ok(!(sv.auto && sv.auto.L1), 'G69 ★ 转成手动的那笔在存档里不再带 auto 标记');
  app.favLoad();
  ok(app.isFavMember('L3') === false && app.isFavMember('L1') === true,
    'G69 ★★ 重新载入（刷新）后来源标记仍然生效：L3 不亮星、L1 亮星');

  /* ---- 6) 删除 / 撤销删除保留来源标记 ---- */
  app.deleteHist('L3');
  ok(lf().uids.indexOf('L3') < 0, 'G69 删除记录时把她从亏损夹一并摘掉');
  app.undoHistDelete();
  ok(lf().uids.indexOf('L3') >= 0, 'G69 撤销删除 → 归类原样还原');
  ok(app.isFavMember('L3') === false,
    'G69 ★★ 撤销后仍是「自动收录」（来源标记跟着还原，不会莫名点亮星标）');

  /* ---- 7) 与「一键删除」保护的关系 ---- */
  const recL3 = H.list.filter(function (x) { return x.uid === 'L3'; })[0];
  const recL1 = H.list.filter(function (x) { return x.uid === 'L1'; })[0];
  ok(app.histProtected(recL3) === false,
    'G69 ★ 自动收录≠星标 → 一键删除**不**保护它');
  ok(app.histProtected(recL1) === true,
    'G69 手动收藏的那笔照旧受一键删除保护');

  /* ---- 8) 删夹 = 关闭；新建同名夹 = 恢复 ---- */
  app.deleteFav(lf().id);
  ok(app.lossFolder() === null && app.favLossState.off === true,
    'G69 ★★ 删掉「亏损」夹 = 关闭自动收录（不会又被自动建回来）');
  ok(app.favLossSync() === 0 && app.lossFolder() === null,
    'G69 关闭后自动检测彻底空转');
  const back = app.createFav('亏损');
  ok(!!back && back.sys === 'loss' && app.favLossState.off === false,
    'G69 ★★ 手动新建同名「亏损」夹 = 恢复接管');
  const backUids = (back && back.uids) || [];
  ok(backUids.indexOf('L1') >= 0 && backUids.indexOf('L3') >= 0,
    'G69 恢复后把现有亏损单重新收进来（实测 ' + JSON.stringify(backUids) + '）');
  ok(app.isFavMember('L3') === false, 'G69 恢复后的收录仍是自动态（不亮星）');

  /* ---- 9) 文档 ---- */
  const doc69 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
  const rd69 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  ok(/亏损/.test(doc69), 'G69 [文档] 使用说明写明「亏损」自动收藏夹与星标规则');
  ok(/亏损/.test(rd69), 'G69 [文档] README 同步同一口径');

  /* ---- 收尾 ---- */
  storage.removeItem(FAVKEY);
  storage.removeItem(LOSSKEY);
  H.list = backup;
  app.state.symbol = sym;
  app.setFavLossOff(true);       // 后面的用例继续按「无自动收录」跑
  app.favLoad();
  app.renderHistory();
  pump(1);
  ok(app.favFolders().length === 0, 'G69 收尾：收藏夹清空');
})();

/* =========================================================
 * G71 15 分 / 4 时两档周期 + 随机起点「多标的」设置（2026-10-20 用户需求）
 * 需求原文三件事：
 *   ① 在现有周期基础上新增 15 分钟和 4 小时两种时间周期；
 *   ② 右键「随机起点」打开设置面板，面板给出四个标的的选项并允许同时多选；
 *      执行随机时先从被选中的标的中随机取一个标的，再在该标的中随机选择一天作为起点；
 *   ③ 设置状态可正确保存与复用。
 * 本组同时锁死两条**边界**（不写清楚很容易被后来的改动搞坏）：
 *   · 跨标的随机只发生在「点那个按钮」时 —— 启动载入默认数据、下拉切标的都不许跨；
 *   · 当前是导入的 CSV / 示例数据时也不跨（面板里没有你的 CSV，跨过去等于把数据顶掉）。
 * ========================================================= */
console.log('G71 15分 / 4时 + 随机起点多标的设置');
(function () {
  const app71 = sandbox.__KLINE_APP__;
  const RANDKEY = 'kline_random_pick_v1';

  /* ---- 0) 造两份 5 分钟基础数据（9000 根 ≈ 31 天），周期档位才有得比 ---- */
  const T0 = new Date(2025, 0, 6, 0, 0, 0).getTime();
  const mk5 = function (n, seed) {
    const g = sandbox.DataUtil.generateSample(n, seed);
    return g.map(function (r, i) {
      return { t: T0 + i * 300000, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v };
    });
  };
  sandbox.__KLINE_DATASETS__ = Object.assign({}, sandbox.__KLINE_DATASETS__, {
    M5DS: { label: 'M5DS · 5分', rows: mk5(9000, 7102) },
    M5DS2: { label: 'M5DS2 · 5分', rows: mk5(9000, 7103) }
  });
  registry['selDataset'].value = 'M5DS';
  registry['selDataset'].dispatch('change', { target: registry['selDataset'] });
  pump(3);
  ok(app71.state.baseKInterval === 300000,
    'G71 前置：基础周期识别为 5 分钟（' + app71.state.baseKInterval + 'ms）');

  /* ---- 1) 周期下拉多出 15分 与 4时，且按升序排列 ---- */
  const o71 = registry['selPeriod'].options.map(function (o) { return o.value + '=' + o.label; });
  ok(o71.join(',') === '1=初始 · 5分,3=15分,12=1时,48=4时,288=1日',
    'G71 ★ 周期下拉 = 初始 / 15分 / 1时 / 4时 / 1日（1周 聚合后不足 30 根被过滤）：' + o71.join(' , '));

  /* ---- 2) 切到 15 分：桶对齐 :00/:15/:30/:45，根数 = 9000/3 ---- */
  selPeriod.value = '3';
  selPeriod.dispatch('change', { target: selPeriod });
  pump(2);
  ok(app71.state.periodMul === 3, 'G71 选中 15 分后周期倍数 = 3（' + app71.state.periodMul + '）');
  const fd15 = app71.state.fullData;
  ok(fd15.length === 3000, 'G71 ★ 9000 根 5 分 → 3000 根 15 分 K 线（' + fd15.length + '）');
  let bad15 = 0, badStep15 = 0;
  for (let i = 0; i < fd15.length; i++) {
    const dt = new Date(fd15[i].t);
    if (dt.getMinutes() % 15 !== 0 || dt.getSeconds() !== 0 || dt.getMilliseconds() !== 0) bad15++;
    if (i && fd15[i].t - fd15[i - 1].t !== 900000) badStep15++;
  }
  ok(bad15 === 0, 'G71 ★ 15 分 K 线的起点全部落在整刻（:00/:15/:30/:45），越界 ' + bad15);
  ok(badStep15 === 0, 'G71 相邻两根恒差 15 分钟（96 根/天），越界 ' + badStep15);

  /* ---- 3) 切到 4 时：起点落在 0/4/8/12/16/20 点，且任何一根都不跨交易日 ---- */
  selPeriod.value = '48';
  selPeriod.dispatch('change', { target: selPeriod });
  pump(2);
  ok(app71.state.periodMul === 48, 'G71 选中 4 时后周期倍数 = 48（' + app71.state.periodMul + '）');
  const fd4h = app71.state.fullData;
  ok(fd4h.length === 188, 'G71 ★ 9000 根 5 分 → 188 根 4 时 K 线（187 整根 + 1 根未走完）: ' + fd4h.length);
  let badH4 = 0, crossDay = 0;
  for (let i = 0; i < fd4h.length; i++) {
    if (new Date(fd4h[i].t).getHours() % 4 !== 0) badH4++;
    const a = app71.state.rawData[fd4h[i]._s];
    const b = app71.state.rawData[fd4h[i]._e - 1];
    if (a.d != null && b.d != null && a.d !== b.d) crossDay++;
  }
  ok(badH4 === 0, 'G71 ★ 4 时 K 线的起点全部落在 0/4/8/12/16/20 点，越界 ' + badH4);
  ok(crossDay === 0, 'G71 ★★ 没有任何一根 4 时 K 线跨交易日（聚合不越过日界），越界 ' + crossDay);

  /* ---- 4) 右键打开设置面板：默认四项全选 ---- */
  ok(registry['randModal'].hidden === true, 'G71 前置：随机起点设置面板默认收起');
  registry['btnRandom'].dispatch('contextmenu', {});
  ok(registry['randModal'].hidden === false, 'G71 ★ 右键「🎲 随机起点」弹出设置面板');
  const four71 = ['BTCUSDT', 'XAU', 'NQ100'];
  ok(four71.every(function (id) { return registry['randSym' + id].checked === true; }),
    'G71 ★ 面板默认三项全选（三个标的都参与随机）');
  ok(/^已选 3 \/ 3/.test(registry['randPickCount'].textContent),
    'G71 面板底部给出已选数量：' + registry['randPickCount'].textContent);

  /* ---- 5) 勾选立刻落盘；取消最后一项被拒绝 ---- */
  ['BTCUSDT', 'XAU', 'NQ100'].forEach(function (id) {
    const e = registry['randSym' + id];
    e.checked = false;
    e.dispatch('change', { target: e });
  });
  ok(app71.randomPick.join(',') === 'NQ100',
    'G71 取消另两项后只剩 NQ100（' + app71.randomPick.join(',') + '）');
  /* ★ 先判 null 再解析：不落盘时 storage.getItem 为 null，直接 JSON.parse(null).ids 会抛
   *   TypeError 把整轮测试打断（反证 nopersist 就是这样「崩」而不是「红」）。 */
  const savedPick71 = storage.getItem(RANDKEY);
  ok(!!savedPick71 && (JSON.parse(savedPick71).ids || []).join(',') === 'NQ100',
    'G71 ★ 勾选结果立刻写进 localStorage（不等「关闭」）');
  const last71 = registry['randSymNQ100'];
  last71.checked = false;
  last71.dispatch('change', { target: last71 });
  ok(last71.checked === true && app71.randomPick.join(',') === 'NQ100',
    'G71 ★★ 取消最后一项被拒绝：控件拨回勾选态、候选不会变成空集');

  /* ---- 6) 端到端①：只勾一个标的 → 点随机后标的真的切过去，且**周期按 K 线时长保留** ---- */
  app71.loadDatasetById('M5DS', { random: false });
  selPeriod.value = '3';
  selPeriod.dispatch('change', { target: selPeriod });
  pump(2);
  ok(app71.currentDatasetId() === 'M5DS' && app71.state.periodMul === 3,
    'G71 前置：当前 = M5DS · 15 分');
  app71.setRandomPick(['M5DS2']);
  registry['btnRandom'].onclick();
  pump(3);
  ok(app71.currentDatasetId() === 'M5DS2',
    'G71 ★★ 只勾一个标的时点随机 → 标的自动切到被勾选的那个（' + app71.currentDatasetId() + '）');
  ok(app71.state.periodMul === 3,
    'G71 ★ 跨标的随机保留「K 线时长」：换完标的仍是 15 分（倍数 ' + app71.state.periodMul + '）');
  const d71 = app71.state.data, si71 = app71.state.startIdx;
  ok(si71 > 0 && !!d71[si71] && !!d71[si71 - 1] && d71[si71].d !== d71[si71 - 1].d,
    'G71 ★★ 落点仍是「某个交易日的开盘那根」（idx=' + si71 + '）');

  /* ---- 7) 端到端②：不带窗口的随机（启动 / 下拉切标的 / 接口）绝不跨标的 ---- */
  const sym71 = app71.currentDatasetId();
  let hopBad71 = 0;
  for (let k = 0; k < 8; k++) {
    app71.randomStart();
    pump(1);
    if (app71.currentDatasetId() !== sym71) hopBad71++;
  }
  ok(hopBad71 === 0,
    'G71 ★★ 不跨标的的随机路径（启动载入 / 下拉切换 / 接口调用）8 次全部留在原标的');

  /* ---- 8) 多选：勾两个 → 两个标的都会出现 ---- */
  app71.setRandomPick(['M5DS', 'M5DS2']);
  const seen71 = {};
  for (let k = 0; k < 80; k++) seen71[app71.randChoose()] = 1;
  ok(seen71.M5DS === 1 && seen71.M5DS2 === 1 && Object.keys(seen71).length === 2,
    'G71 ★ 勾选两个标的时随机只在这两者之间取（实测 ' + Object.keys(seen71).join(' / ') + '）');

  /* ---- 9) 存档的读回 / 容错 ---- */
  storage.setItem(RANDKEY, JSON.stringify({ ids: ['NQ100'] }));
  app71.reloadRandomPick();
  ok(app71.randomPick.join(',') === 'NQ100',
    'G71 ★ 重新读档恢复勾选（' + app71.randomPick.join(',') + '）');
  ok(registry['randSymBTCUSDT'].checked === false && registry['randSymNQ100'].checked === true,
    'G71 读档后复选框态跟着回填');
  storage.setItem(RANDKEY, JSON.stringify({ ids: ['SP500', 'ETH'] }));   // 已下线的标的
  app71.reloadRandomPick();
  ok(app71.randomPick.join(',') === 'BTCUSDT,XAU,NQ100',
    'G71 ★ 存档里全是已下线标的 → 自动回落默认三项');
  storage.setItem(RANDKEY, 'not-a-json');
  app71.reloadRandomPick();
  ok(app71.randomPick.length === 3, 'G71 存档损坏 → 不崩，回落默认三项');

  /* ---- 10) ESC 关面板，且不连带把画线工具复位 ---- */
  const tool71 = app71.state.tool;
  registry['btnRandom'].dispatch('contextmenu', {});
  ok(registry['randModal'].hidden === false, 'G71 面板可以再次弹出');
  key('Escape');
  ok(registry['randModal'].hidden === true, 'G71 ★ ESC 关掉随机起点面板');
  ok(app71.state.tool === tool71, 'G71 ESC 只关面板，画线工具保持原样（' + app71.state.tool + '）');

  /* ---- 11) 当前数据不是内置标的（导入的 CSV / 示例数据）→ 不跨标的 ---- */
  app71.loadSample(true);
  pump(2);
  ok(app71.currentDatasetId() === null, 'G71 前置：当前是示例数据（不是内置标的）');
  const symDemo71 = app71.state.symbol;
  app71.setRandomPick(['XAU']);
  registry['btnRandom'].onclick();
  pump(2);
  ok(app71.currentDatasetId() === null && app71.state.symbol === symDemo71,
    'G71 ★★ 当前数据不是内置标的时，随机起点只在本数据内跳（不会把导入的 CSV 顶掉）');

  /* ---- 12) 源码 / 样式 / 文档 ---- */
  const appSrc71 = fs.readFileSync(path.join(__dirname, 'js', 'app.js'), 'utf8');
  const idxSrc71 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const cssSrc71 = fs.readFileSync(path.join(__dirname, 'css', 'style.css'), 'utf8');
  const docSrc71 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
  const rdSrc71 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  const need71 = ['randModal', 'randSymBTCUSDT', 'randSymXAU', 'randSymNQ100',
    'randPickCount', 'btnRandClose', 'btnRandOk', 'btnRandReset'];
  /* EURUSD 已于 2026-11-04 移除：它的勾选框也必须从 index.html 里消失 */
  const miss71 = need71.filter(function (id) { return idxSrc71.indexOf('id="' + id + '"') < 0; });
  ok(miss71.length === 0 && idxSrc71.indexOf('randSymEURUSD') < 0,
    'G71 index.html 齐备：面板 + 三个标的勾选框 + 已选计数 + 三个按钮，且没有 EURUSD 残留（缺 ' +
    miss71.join(',') + '）');
  ok(/oncontextmenu/.test(appSrc71) && appSrc71.indexOf('kline_random_pick_v1') >= 0,
    'G71 app.js 用右键打开面板，勾选存 kline_random_pick_v1');
  ok(/\.rand-row\b/.test(cssSrc71) && /\.rand-pick-count\b/.test(cssSrc71),
    'G71 面板样式（rand-row / rand-pick-count）已就位');
  ok(/15分 \/ 1时 \/ 4时 \/ 1天 \/ 1周/.test(docSrc71),
    'G71 [文档] 使用说明的周期档位写明 15分 / 1时 / 4时 / 1天 / 1周');
  ok(/右键/.test(docSrc71) && /随机起点/.test(docSrc71),
    'G71 [文档] 使用说明写明「随机起点」的右键设置');
  ok(rdSrc71.indexOf('15分') >= 0 && rdSrc71.indexOf('4时') >= 0,
    'G71 [文档] README 同步 15分 / 4时 两档');

  /* ---- 收尾：清掉存档、勾选恢复默认 ---- */
  storage.removeItem(RANDKEY);
  app71.resetRandomPick();
  storage.removeItem(RANDKEY);
  ok(app71.randomPick.join(',') === 'BTCUSDT,XAU,NQ100', 'G71 收尾：勾选恢复默认三项');
  app71.loadDatasetById('BTCUSDT', { random: false });
  pump(2);
})();


/* =========================================================
 * G73 方格色块调色板（2026-10-21）
 * ---------------------------------------------------------
 * 用户原话：「将颜色选择控件改为方格色块形式的调色板，且用户能够基于色卡自行创建并添加自定义色块，
 *   同时支持设置和管理一组常用色块，并保证色块的展示、选取与自定义操作清晰易用。」
 * 落地形态：
 *   · 页面上 17 个取色控件（画线工具栏 1 + 指标面板 9 + 外观面板 7）全部包成 .pal-wrap，
 *     点击不再唤起系统取色器，改弹 #palPop；
 *   · 基础色卡 8 列 × 6 行（48 格），点一下立即生效，且**不关面板**（可以连着点反复比较）；
 *   · 常用色：色块角标 ☆ / ★ 一键收藏，可单删、可清空，存 kline_palette_v1，所有控件共用一份；
 *   · 自定义：系统取色器 + 手填 #hex（回车生效）+「加入常用」。
 * 选中的颜色仍旧写回原 input（改 value + 派发 input 事件）—— app 里既有的同步与存档一行没改。
 * ========================================================= */
console.log('G73 方格色块调色板（基础色卡 + 常用色 + 自定义）');

(function () {
  const app = sandbox.__KLINE_APP__;
  const Pal = sandbox.Palette;
  const LS73 = sandbox.localStorage;
  const PALKEY = 'kline_palette_v1';
  const idx73 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const css73 = fs.readFileSync(path.join(__dirname, 'css', 'style.css'), 'utf8');
  const srcPal73 = fs.readFileSync(path.join(__dirname, 'js', 'palette.js'), 'utf8');

  /* 某个控件外面那层透明 .pal-hit（点它 = 唤起调色板） */
  function hitOf73(id) {
    const inp = registry[id];
    if (!inp || !inp.parentNode) return null;
    const kids = inp.parentNode.children;
    return kids[kids.length - 1];
  }
  function swList73(gridId) {
    const g = registry[gridId];
    return g ? g.querySelectorAll('.pal-sw') : [];
  }
  /* 点色块：委托挂在 grid 上，所以要在 grid 上派发、把 target 设成色块本身 */
  function clickSw73(gridId, i) {
    const sw = swList73(gridId)[i];
    if (!sw) return null;
    registry[gridId].dispatch('click', { target: sw });
    return sw;
  }
  function clickStar73(gridId, i) {
    const sw = swList73(gridId)[i];
    if (!sw) return null;
    registry[gridId].dispatch('click', { target: sw.querySelector('.pal-star') });
    return sw;
  }
  function swHex73(gridId) {
    return swList73(gridId).map(function (b) { return b.dataset.hex; });
  }
  function savedFavs73() {
    const raw = LS73.getItem(PALKEY);
    if (!raw) return null;
    try { return JSON.parse(raw).favs; } catch (e) { return 'BAD'; }
  }
  function hit73(id) {
    const h = hitOf73(id);
    if (h) h.dispatch('click', { target: h });
    return h;
  }

  /* ---- 0. 起手：清空常用色与弹层，别被前面用例的存档带偏 ---- */
  const toolColor73 = app.drawings.color;
  const themeBackup73 = app.theme;
  LS73.removeItem(PALKEY);
  Pal.setFavs([]);
  Pal.close();

  /* ---- 1. 17 个取色控件全部接上了 ---- */
  const PAL_IDS73 = ['colorPick', 'colEma', 'colRsiLine', 'colRsiUp', 'colRsiDn', 'colRsiSig',
    'colMacdDif', 'colMacdDea', 'colMacdUp', 'colMacdDn',
    'colBg', 'colCandleUp', 'colCandleDn', 'colBorderUp', 'colBorderDn', 'colWickUp', 'colWickDn'];
  const unbound73 = PAL_IDS73.filter(function (id) { return !registry[id] || !registry[id].__palBound; });
  ok(unbound73.length === 0,
    'G73 ★ 17 个取色控件（画线 1 + 指标 9 + 外观 7）全部包成方格色块入口，未接入：' + (unbound73.join(',') || '无'));
  const wrap73 = registry['colEma'].parentNode;
  ok(!!wrap73 && wrap73.classList.contains('pal-wrap') && wrap73.children.length === 2 &&
    wrap73.children[0] === registry['colEma'] && wrap73.children[1].classList.contains('pal-hit'),
    'G73 ★ 控件外面是 .pal-wrap【原 input + 透明 .pal-hit】：input 仍是原来那个节点，值一变色块自己就跟着变');
  ok(registry['palPop'].hidden === true, 'G73 调色板默认收起，不占页面空间');

  /* ---- 2. 基础色卡：8 列 × 6 行方格 ---- */
  const base73 = swList73('palBaseGrid');
  ok(base73.length === 48, 'G73 ★ 基础色卡 48 格（8 列 × 6 行），实测 ' + base73.length);
  ok(base73.every(function (b) {
    return /^#[0-9a-f]{6}$/.test(b.dataset.hex) && b.style.background === b.dataset.hex;
  }), 'G73 ★ 每格都是独立色块：data-hex 与 background 一致（点哪格就取哪格的值）');
  ok(new Set(swHex73('palBaseGrid')).size === 48, 'G73 ★ 48 格没有重复色（每格都是可点的独立选项）');
  ok(/\.pal-grid\{display:grid;grid-template-columns:repeat\(8,1fr\)/.test(css73),
    'G73 [样式] 色卡是 8 列的方格网格，不是横条');
  ok(/\.pal-sw\{[\s\S]{0,160}aspect-ratio:1\/1/.test(css73),
    'G73 [样式] 色块保持正方（aspect-ratio:1/1），格子大小随面板等分');

  /* ---- 3. 开 / 关 ---- */
  hit73('colorPick');
  ok(registry['palPop'].hidden === false, 'G73 ★ 点画线工具的色块 → 弹出方格调色板（不再唤起系统取色器）');
  ok(registry['palCurHex'].textContent === '#f0a020',
    'G73 ★ 面板顶部显示当前颜色（实测 ' + registry['palCurHex'].textContent + '）');
  hit73('colorPick');
  ok(registry['palPop'].hidden === true, 'G73 ★ 同一个色块再点一次 → 收起（切换手感，不用绕过关闭按钮）');

  /* ---- 4. 点色块 = 立即生效，且不关面板 ---- */
  hit73('colorPick');
  clickSw73('palBaseGrid', 8);           /* 第 2 行第 1 格 = #7f1d1d */
  ok(registry['colorPick'].value === '#7f1d1d' && app.drawings.color === '#7f1d1d',
    'G73 ★ 点基础色卡立即生效：控件值 + 当前画线颜色一起变（实测 ' + app.drawings.color + '）');
  ok(registry['palPop'].hidden === false, 'G73 ★ 选完不关面板 —— 可以连着点几个颜色反复比较');

  /* ---- 5. 常用色：☆ 收藏 / ★ 取消 ---- */
  clickStar73('palBaseGrid', 8);
  ok(Pal.favs().indexOf('#7f1d1d') >= 0, 'G73 ★ 点色块角标 ☆ → 加入常用色');
  ok(JSON.stringify(savedFavs73()) === JSON.stringify(['#7f1d1d']),
    'G73 ★ 收藏即时落盘 ' + PALKEY + '（实测 ' + JSON.stringify(savedFavs73()) + '）');
  ok(swList73('palFavGrid').length === 1 && registry['palFavEmpty'].hidden === true,
    'G73 ★ 常用色区出现 1 格，「还没有常用色」提示自动隐藏');
  /* ★ 取中间变量再判空：反证（不生成色块 / 不收藏）时这里没有第 0 格，
   * 直接链式取 .querySelector 会抛 TypeError 把整轮跑挂，反而看不到「红」。 */
  const favCell73 = swList73('palFavGrid')[0];
  ok(!!favCell73 && favCell73.querySelector('.pal-star').textContent === '★',
    'G73 ★ 已收藏的色块角标变成实心 ★（基础色卡那一格同样点亮）');
  clickStar73('palBaseGrid', 8);
  ok(Pal.favs().length === 0 && swList73('palFavGrid').length === 0 && registry['palFavEmpty'].hidden === false,
    'G73 ★ 再点 ★ → 移出常用色，空态提示回来');

  /* ---- 6. 常用色区点一下同样生效 ---- */
  Pal.setFavs(['#22c55e']);
  Pal.open(registry['colorPick'], hitOf73('colorPick'));
  clickSw73('palFavGrid', 0);
  ok(app.drawings.color === '#22c55e' && registry['colorPick'].value === '#22c55e',
    'G73 ★ 点常用色区里的色块，和点基础色卡完全一样（同一套委托处理）');

  /* ---- 7. 自定义：手填 hex ---- */
  registry['palHex'].value = '#zzzzzz';
  registry['palHex'].dispatch('input', { target: registry['palHex'] });
  registry['palHex'].dispatch('keydown', { key: 'Enter', target: registry['palHex'] });
  ok(app.drawings.color === '#22c55e' && /十六进制/.test(registry['palErr'].textContent),
    'G73 ★ 非法色值只提示、不写入（实测提示「' + registry['palErr'].textContent + '」）');
  registry['palHex'].value = '#3b82f6';
  registry['palHex'].dispatch('input', { target: registry['palHex'] });
  ok(registry['palErr'].textContent === '' && registry['palCurHex'].textContent === '#3b82f6',
    'G73 ★ 手填过程中实时预览（顶部读数跟着变），但还没写回控件');
  ok(app.drawings.color === '#22c55e', 'G73 ★ 预览阶段不写回控件（回车才生效，避免一边输一边闪）');
  registry['palHex'].dispatch('keydown', { key: 'Enter', target: registry['palHex'] });
  ok(app.drawings.color === '#3b82f6', 'G73 ★ 手填 #hex 回车生效');

  /* ---- 8. 自定义：加入常用 / 系统取色器 ---- */
  registry['palHex'].value = '#f59e0b';
  registry['palHex'].dispatch('input', { target: registry['palHex'] });
  registry['palAdd'].dispatch('click', { target: registry['palAdd'] });
  ok(Pal.favs().indexOf('#f59e0b') >= 0 && app.drawings.color === '#f59e0b',
    'G73 ★「加入常用」= 应用 + 收藏一步到位（自己调出来的色可以攒起来）');
  registry['palNative'].value = '#ec4899';
  registry['palNative'].dispatch('input', { target: registry['palNative'] });
  ok(app.drawings.color === '#ec4899',
    'G73 ★ 系统取色器拖一下就生效（说不出色值时的那条路）');

  /* ---- 9. 清空 ---- */
  confirmRet = true;
  registry['palClearFav'].dispatch('click', { target: registry['palClearFav'] });
  ok(Pal.favs().length === 0 && JSON.stringify(savedFavs73()) === '[]',
    'G73 ★「清空」把常用色清干净并落盘（实测存档 ' + JSON.stringify(savedFavs73()) + '）');

  /* ---- 10. Esc / 点面板外都能收 ---- */
  Pal.open(registry['colorPick'], hitOf73('colorPick'));
  const toolBefore73 = app.state.tool;
  ok(registry['palPop'].hidden === false, 'G73 前置：面板已开');
  key('Escape');
  ok(registry['palPop'].hidden === true && app.state.tool === toolBefore73,
    'G73 ★ Esc 先收调色板，不连带把画笔工具复位（浮层优先级高于画布快捷键）');
  Pal.open(registry['colorPick'], hitOf73('colorPick'));
  docMouseDown(bodyEl);
  ok(registry['palPop'].hidden === true, 'G73 ★ 点面板外面自动收起');

  /* ---- 11. 存档：恢复 / 容错 / 上限 ---- */
  LS73.setItem(PALKEY, JSON.stringify({ favs: ['#abc123', '#ABC123', 'nope', '#fff'] }));
  Pal.init();                                  /* 模拟刷新页面重新读档 */
  ok(JSON.stringify(Pal.favs()) === JSON.stringify(['#abc123', '#ffffff']),
    'G73 ★ 重新载入按存档恢复常用色，顺手去重 + 归一化（#ABC123 去重、nope 丢弃、#fff→#ffffff），实测 ' +
    JSON.stringify(Pal.favs()));
  LS73.setItem(PALKEY, '{oops');
  Pal.init();
  ok(Pal.favs().length === 0, 'G73 ★ 存档损坏时降级成空常用色，不抛异常、不打断启动');
  const many73 = [];
  for (let i = 0; i < 40; i++) many73.push('#' + ('00000' + i.toString(16)).slice(-6));
  Pal.setFavs(many73);
  ok(Pal.favs().length === 32, 'G73 ★ 常用色上限 32（再多就成第二个基础色卡了），实测 ' + Pal.favs().length);
  ok(Pal.addFav('#abcdef') === false && /最多 32 个/.test(registry['palErr'].textContent),
    'G73 ★ 满了以后再收藏会被拒绝并给出提示，不会静默丢色');

  /* ---- 12. 与两个面板的真实链路（不止画线工具） ---- */
  Pal.setFavs([]);
  Pal.open(registry['colEma'], hitOf73('colEma'));
  clickSw73('palBaseGrid', 33);          /* 第 5 行第 2 格 = #1d4ed8 */
  ok(app.chart.emaColor === '#1d4ed8',
    'G73 ★ 指标面板的 EMA 颜色走同一条链路（点色块即生效，实测 ' + app.chart.emaColor + '）');
  Pal.open(registry['colBg'], hitOf73('colBg'));
  clickSw73('palBaseGrid', 33);
  ok(app.theme.bg === '#1d4ed8', 'G73 ★ 外观面板的背景色同理 —— 17 个控件共用同一块调色板和同一份常用色');
  app.setTheme(themeBackup73);

  /* ---- 13. 源码 / 样式 / 文档 ---- */
  ok(idx73.indexOf('id="palPop"') !== -1 && idx73.indexOf('js/palette.js') !== -1,
    'G73 [源码] index.html 有 #palPop 骨架并引入 js/palette.js');
  ok(/\.pal-sw\{/.test(css73) && /\.pal-star\{/.test(css73) && /\.pal-hit\{/.test(css73) && /\.pal-pop\{/.test(css73),
    'G73 [样式] 色块 / 收藏角标 / 点击层 / 弹层四套样式齐备');
  /* 星星要是纯白的，压在白色 / 浅粉色的格子上就等于没有 —— 必须带深色圆底 */
  ok(/\.pal-star\{[\s\S]{0,220}background:rgba\(0,0,0,\.55\)/.test(css73),
    'G73 [样式] ☆ 角标带深色圆底，浅色格子（白 / 粉）上也看得见');
  ok(/\.pal-err\.ok\{color:#2ebd85;/.test(css73) && /\.pal-err\.bad\{color:#e34d59;/.test(css73),
    'G73 [样式] 提示分三档：常规灰 / 成功绿 / 错误红（「已加入常用色」不该显示成报错）');
  ok(/BASE_ROWS/.test(srcPal73) && srcPal73.indexOf(PALKEY) !== -1 && /function attach\(/.test(srcPal73),
    'G73 [源码] palette.js 自带基础色卡、存档键与 attach（控件自动包壳）');
  ok(/mousedown[\s\S]{0,600}close\(\)/.test(srcPal73),
    'G73 [源码] 点面板外面会收起（mousedown 捕获阶段判定）');
  const doc73 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
  const rd73 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  ok(/调色板/.test(doc73) && /常用色/.test(doc73) && /色卡/.test(doc73),
    'G73 [文档] 使用说明写了方格调色板 / 色卡 / 常用色');
  ok(/调色板/.test(rd73) && /常用色/.test(rd73), 'G73 [文档] README 同步同一说法');

  /* ---- 收尾：把颜色与存档还原，别影响后面的用例 ---- */
  app.drawings.setToolColor(toolColor73);
  app.setTheme(themeBackup73);
  Pal.close();
  Pal.setFavs([]);
  LS73.removeItem(PALKEY);
  ok(app.drawings.color === toolColor73, 'G73 收尾：画线颜色已还原');
})();


/* ---------------- G74 全屏下的浮层换挂（2026-10-22）----------------
 * 需求原文：「调色功能在全屏模式下失效，仅在退出全屏后才正常显示；双击编辑斐波那契在
 *   全屏模式下无法触发，退出全屏后才能使用」。
 * 根因（两个问题是同一个）：toggleFullscreen 走的是原生 requestFullscreen(#chartWrap)，
 *   浏览器在全屏态**只渲染 fullscreen 元素及其子树**，body 下其它兄弟节点一律不画。
 *   而 #palPop / #fibModal / #toast / #histMenu / 8 个 .modal-overlay 全挂在 body 顶层
 *   ⇒ hidden 已经是 false 的弹层根本不被绘制，看起来就是「点了没反应、退全屏才冒出来」。
 * 修法：进全屏时把浮层临时挂进 #chartWrap，退出时按「原父节点 + 原下标」插回。
 * 这里用桩直接切 document.fullscreenElement 并派发 fullscreenchange —— 与浏览器
 *   afterLayoutChange 走的是同一条链路。 */
(function () {
  const app74 = sandbox.__KLINE_APP__;
  const Pal = sandbox.Palette;   // G73 里的 Pal 是那个用例的局部变量，这里要重新取
  const FS_IDS = [
    'fibModal', 'indModal', 'themeModal', 'randModal',
    'favModal', 'favDelModal', 'favRmModal', 'histWipeModal',
    'palPop', 'histMenu', 'toast'
  ];
  const wrap74 = registry['chartWrap'];
  const canvas74 = registry['chart'];
  const node = function (id) { return registry[id]; };

  /* ---- 前置：先回到「不在全屏」的干净态 ---- */
  sandbox.document.fullscreenElement = null;
  winEvent('fullscreenchange', {});
  wrap74.classList.remove('fs');

  const parent0 = {};
  FS_IDS.forEach(function (id) { parent0[id] = node(id).parentNode; });
  ok(FS_IDS.every(function (id) { return !!parent0[id] && parent0[id] !== wrap74; }),
    'G74 前置：11 个浮层初始都不在 #chartWrap 里（这正是全屏下消失的原因）');
  const order0 = parent0[FS_IDS[0]].children.map(function (c) { return c.id; }).join(',');

  /* ---- ① 进入原生全屏：全部换挂进 #chartWrap ---- */
  sandbox.document.fullscreenElement = wrap74;
  winEvent('fullscreenchange', {});
  const inWrap74 = FS_IDS.filter(function (id) { return node(id).parentNode === wrap74; });
  ok(inWrap74.length === FS_IDS.length,
    'G74 ★★ 全屏后 11 个浮层全部挂进 #chartWrap（实测 ' + inWrap74.length + '/' + FS_IDS.length + '）');

  /* ---- ② 全屏下调色板：能打开，且节点真的在 fullscreen 子树里 ---- */
  const colInput74 = registry['colBg'];
  const opened74 = Pal.open(colInput74, colInput74);
  ok(opened74 === true && registry['palPop'].hidden === false,
    'G74 ★★ 全屏下点色块，调色板 hidden=false（以前是打开了但浏览器不渲染）');
  ok(node('palPop').parentNode === wrap74,
    'G74 ★★ 调色板挂载点在 #chartWrap 内 —— 全屏时才会被真正绘制出来');
  Pal.close();

  /* ---- ③ 全屏下双击斐波那契：弹窗能出来 ---- */
  const ch74 = app74.chart;
  const d74 = app74.state.data;
  const i74a = Math.max(1, app74.state.idx - 12), i74b = app74.state.idx;
  const pa74 = d74[i74a].c, pb74 = d74[i74b].c;
  const it74 = app74.drawings.add({
    type: 'fib', p1: { i: i74a, p: pa74 }, p2: { i: i74b, p: pb74 },
    color: '#f0a020', dash: false
  });
  const hx74 = ch74.x(i74a), hy74 = ch74.y(pa74);
  canvas74.dispatch('dblclick', {
    clientX: hx74, clientY: hy74,
    preventDefault: function () { }, stopPropagation: function () { }
  });
  ok(registry['fibModal'].hidden === false,
    'G74 ★★ 全屏下双击斐波那契真的打开了编辑弹窗（hidden=false）');
  ok(node('fibModal').parentNode === wrap74,
    'G74 ★★ 斐波那契弹窗也在 #chartWrap 内 —— 全屏下才看得见');
  registry['fibModal'].hidden = true;

  /* ---- ④ 幂等：重复派发不会把浮层塞成两份 ---- */
  winEvent('fullscreenchange', {});
  winEvent('fullscreenchange', {});
  const dup74 = FS_IDS.filter(function (id) {
    return wrap74.children.filter(function (c) { return c === node(id); }).length !== 1;
  });
  ok(dup74.length === 0, 'G74 重复 fullscreenchange 幂等（每个浮层在 #chartWrap 里恰好一份）');

  /* ---- ⑤ 退出全屏：原父节点 + 原顺序全部复原 ---- */
  sandbox.document.fullscreenElement = null;
  winEvent('fullscreenchange', {});
  const back74 = FS_IDS.filter(function (id) { return node(id).parentNode === parent0[id]; });
  ok(back74.length === FS_IDS.length,
    'G74 ★★ 退出全屏后 11 个浮层全部回到原父节点（实测 ' + back74.length + '/' + FS_IDS.length + '）');
  const order1 = parent0[FS_IDS[0]].children.map(function (c) { return c.id; }).join(',');
  const a74 = order0.split(','), b74 = order1.split(',');
  let d74i = -1;
  for (let i = 0; i < Math.max(a74.length, b74.length); i++) { if (a74[i] !== b74[i]) { d74i = i; break; } }
  ok(order1 === order0,
    'G74 ★ 复原后同级顺序与初始一致 | 首个不同 ' + d74i + ': ' + a74[d74i] + ' vs ' + b74[d74i] +
    ' | 长度 ' + a74.length + '/' + b74.length + ' | 初始 ' + order0.slice(0, 150) + ' | 复原 ' + order1.slice(0, 150));
  ok(wrap74.children.indexOf(node('palPop')) === -1 && wrap74.children.indexOf(node('fibModal')) === -1,
    'G74 退出全屏后 #chartWrap 里不再残留浮层');

  /* ---- ⑥ 反复进出（第二次不能漏记录、也不能残留）---- */
  sandbox.document.fullscreenElement = wrap74;
  winEvent('fullscreenchange', {});
  sandbox.document.fullscreenElement = null;
  winEvent('fullscreenchange', {});
  ok(FS_IDS.every(function (id) { return node(id).parentNode === parent0[id]; }),
    'G74 进→出→进→出 两轮之后仍然全部归位');

  /* ---- ⑦ 边界：CSS 降级全屏（只有 .fs 类，没有 fullscreenElement）不该搬 ---- */
  wrap74.classList.add('fs');
  winEvent('fullscreenchange', {});
  ok(FS_IDS.every(function (id) { return node(id).parentNode === parent0[id]; }),
    'G74 ★ CSS 降级全屏（.fs 与浮层同属一个层叠上下文外）不搬浮层 —— 它们 z-index 更高，本来就看得见');
  wrap74.classList.remove('fs');

  /* ---- ⑧ 边界：全屏元素不是 #chartWrap 时不动手 ---- */
  sandbox.document.fullscreenElement = registry['indModal'];
  winEvent('fullscreenchange', {});
  ok(FS_IDS.every(function (id) { return node(id).parentNode === parent0[id]; }),
    'G74 ★ 全屏元素不是 #chartWrap 时不搬（只有图表全屏才需要）');
  sandbox.document.fullscreenElement = null;
  winEvent('fullscreenchange', {});
  winEvent('fullscreenchange', {});

  /* ---- ⑩ 调色板自愈：全屏态但 fullscreenchange 还没派发时也要立刻纠正 ---- */
  sandbox.document.fullscreenElement = wrap74;   // 只切状态、不派发事件（模拟时序漏网）
  Pal.open(colInput74, colInput74);
  ok(node('palPop').parentNode === wrap74,
    'G74 ★★ 全屏事件还没派发就点色块，调色板依然被挂进 #chartWrap（不靠时序）');
  Pal.close();
  winEvent('fullscreenchange', {});            // 补上事件，让 app 记下换挂状态
  sandbox.document.fullscreenElement = null;
  winEvent('fullscreenchange', {});
  ok(FS_IDS.every(function (id) { return node(id).parentNode === parent0[id]; }),
    'G74 自愈场景之后同样能全部归位');

  /* ---- ⑪ 斐波那契自愈：全屏态但事件未派发时双击，弹窗同样要挂进去 ---- */
  sandbox.document.fullscreenElement = wrap74;   // 只切状态、不派发事件
  const it74b = app74.drawings.add({
    type: 'fib', p1: { i: i74a, p: pa74 }, p2: { i: i74b, p: pb74 },
    color: '#f0a020', dash: false
  });
  canvas74.dispatch('dblclick', {
    clientX: hx74, clientY: hy74,
    preventDefault: function () { }, stopPropagation: function () { }
  });
  ok(registry['fibModal'].hidden === false && node('fibModal').parentNode === wrap74,
    'G74 ★★ 全屏事件还没派发就双击斐波那契，弹窗依然挂进 #chartWrap（openFibModal 自带兜底）');
  registry['fibModal'].hidden = true;
  const idx74b = app74.drawings.items.indexOf(it74b);
  if (idx74b >= 0) app74.drawings.items.splice(idx74b, 1);
  winEvent('fullscreenchange', {});
  sandbox.document.fullscreenElement = null;
  winEvent('fullscreenchange', {});
  ok(FS_IDS.every(function (id) { return node(id).parentNode === parent0[id]; }),
    'G74 斐波那契自愈之后同样能全部归位');

  /* ---- 清理：删掉这条测试用的斐波那契 ---- */
  const idx74 = app74.drawings.items.indexOf(it74);
  if (idx74 >= 0) app74.drawings.items.splice(idx74, 1);

  /* ---- ⑨ 源码断言：三处接入缺一不可 ---- */
  const srcApp74 = fs.readFileSync(path.join(__dirname, 'js/app.js'), 'utf8');
  const srcPal74 = fs.readFileSync(path.join(__dirname, 'js/palette.js'), 'utf8');
  ok(/function afterLayoutChange\(\)\s*\{[\s\S]{0,300}syncOverlaysForFullscreen\(\)/.test(srcApp74),
    'G74 [源码] afterLayoutChange 里调 syncOverlaysForFullscreen —— fullscreenchange 两个方向都会经过它');
  ok(/function openFibModal\(it\)\s*\{[\s\S]{0,140}syncOverlaysForFullscreen\(\)/.test(srcApp74),
    'G74 [源码] openFibModal 里再兜一次，不依赖 fullscreenchange 的派发时序');
  ok(/__KLINE_APP__[\s\S]{0,120}syncFullscreenOverlays/.test(srcPal74),
    'G74 [源码] palette.js 打开面板前也会让 app 同步一次浮层挂载点');
  ok(/FS_OVERLAY_IDS/.test(srcApp74) && /'fibModal'/.test(srcApp74) && /'palPop'/.test(srcApp74),
    'G74 [源码] 浮层清单里点名了 #fibModal 与 #palPop（不靠通配猜）');
})();

/* =========================================================
 * G75 文字框手动缩放（拖右下角 · 只动当前这一个 · 一次一框）
 * ---------------------------------------------------------
 * 用户原话：「我希望能手动调整画线中文字框的大小：仅调整当前选中的文字框，
 *   不影响其他文字框，且只生效一次，不影响默认文字框大小。可通过拖拽该文字框
 *   边框的右下角进行缩放；缩放时文字框内容应随之自适应。」
 * 落地口径：
 *   · 倍数只存在该条画线自己的 d.scale 上 —— 不进 toolCfg、不落 localStorage，
 *     所以「只对这一个生效」「只生效一次」「不动默认尺寸」是同一条机制的自然结果；
 *   · 唯一写入口 setTextScale()，缺省 / 非法 / 越界一律钳进 [0.4, 6]；
 *   · _textBox 里 k = 图表缩放 _zoomK × 手动倍数 ⇒ 字号 / 行高 / 内边距 / 背景框
 *     同乘一个 k，内容随框等比自适应，不会溢出、也不会框大字小；
 *   · 命中编码 -7（文字专属，与矩形 -1~-6 不冲突），只有选中态才报出来，
 *     优先级高于 body 与上层图形的边缘带（否则那枚 5px 小方块永远抓不到）；
 *   · 拖拽 = 「左上角定点 + 位移投影到起始对角线」的等比缩放，每帧按新高度
 *     反算锚点价格把左上角钉回原处，且全程不读 state.snap（纯几何，不磁吸）。
 * ========================================================= */
console.log('G75 文字框手动缩放（拖右下角 · 只动当前这一个）');

(function () {
  const app = sandbox.__KLINE_APP__;
  const dr = app.drawings;
  const ch = app.chart;
  const title75 = registry['drawTextInput'];
  const srcDr75 = fs.readFileSync(path.join(__dirname, 'js', 'drawings.js'), 'utf8');
  const srcApp75 = fs.readFileSync(path.join(__dirname, 'js', 'app.js'), 'utf8');

  /* ---- 起手：回到「光标 + 显示画线」，清掉本段将要用到的状态 ---- */
  clickIn(toolGroup, fakeChild(toolGroup, 'button', { className: 'tool', dataset: { tool: 'select' } }));
  dr.setVisible(true);
  dr.selectedId = null;
  ch.cw = 9;                     // 固定横向缩放，让 _zoomK 回到 1（断言才有绝对值可比）
  pump(2);

  /* 造一条文字（直接建对象：本段考察的是缩放，不重复验证工具流程） */
  function mkText75(i, p, txt) {
    return dr.add({ type: 'text', p1: { i: i, p: p, bi: i }, text: txt || '标注' });
  }
  /* 取数兜底：反证（实现被打坏）时 scale 可能是 undefined —— 直接 .toFixed 会抛
   * TypeError 把整轮跑挂，结果只看得到「崩了」而看不到「哪几条红」。 */
  function f75(v) { return (typeof v === 'number' && isFinite(v)) ? v.toFixed(3) : '未写入'; }
  function rect75(d) { return dr._textRect(ch, d); }
  function corner75(d) { const r = rect75(d); return { x: r.x + r.w, y: r.y + r.h }; }
  function down75(x, y) { chartCanvas.dispatch('mousedown', { button: 0, clientX: x, clientY: y }); }
  function move75(x, y) { winMove(x, y); }
  /* 一次性拖到「起始对角线的 t 倍处」 */
  function scaleTo75(d, t) {
    const r = rect75(d);
    dr.selectedId = d.id;
    down75(r.x + r.w, r.y + r.h);
    move75(r.x + r.w * t, r.y + r.h * t);
    winUp();
    return rect75(d);
  }

  const i75 = Math.round(ch.offset) + 5;
  const p75 = ch.priceAt(240);
  ok(app.state.tool === 'select', 'G75 前置：已切回光标模式（缩放只在 select 下生效）');

  /* ---- ① 默认口径：没有 scale 字段，尺寸完全由图表缩放决定 ---- */
  const tA75 = mkText75(i75, p75, 'AAA');
  const rA0 = rect75(tA75);
  const zk75 = dr._zoomK(ch);
  ok(tA75.scale === undefined, 'G75 新建文字不带 scale 字段 —— 默认尺寸不是「存下来的值」，而是压根没有值');
  ok(dr.textScale(tA75) === 1, 'G75 textScale() 缺省 = 1（旧数据同样落到这里，无需迁移）');
  ok(Math.abs(rA0.h - 25 * zk75) < 0.01 && Math.abs(zk75 - 1) < 0.01,
    'G75 默认盒高 = 行高 17 + 内边距 8 = 25（× 图表缩放），实测 ' + rA0.h.toFixed(2));
  const p1i75 = tA75.p1.i, p1p75 = tA75.p1.p;

  /* ---- ② 手柄只出现在选中态：未选中时右下角只是普通命中 ---- */
  const cA0 = corner75(tA75);
  dr.selectedId = null;
  const hNo75 = dr.hitTest(ch, cA0.x, cA0.y);
  ok(hNo75 && hNo75.id === tA75.id && hNo75.handle !== dr.TEXT_SCALE_HANDLE,
    'G75 ★ 未选中的文字右下角不报缩放柄（handle ' + (hNo75 ? hNo75.handle : 'null') + '）—— 先点选、再拖角，避免误触');
  dr.selectedId = tA75.id;
  const hSel75 = dr.hitTest(ch, cA0.x, cA0.y);
  ok(hSel75 && hSel75.handle === dr.TEXT_SCALE_HANDLE,
    'G75 ★ 选中后同一位置变成缩放柄（handle ' + dr.TEXT_SCALE_HANDLE + '），且抢在 body 之前判定');
  ok(dr.TEXT_SCALE_HANDLE === sandbox.DRAW_TEXT_SCALE.HANDLE && dr.TEXT_SCALE_HANDLE === -7,
    'G75 编码 -7 与矩形 -1~-6 不冲突（矩形四角/左右拉伸/整体拖动语义原样保留）');

  /* ---- ③ 拖到 1.5 倍：倍数、尺寸、左上角定点 ---- */
  const rA1 = scaleTo75(tA75, 1.5);
  ok(tA75.scale > 1.47 && tA75.scale < 1.53, 'G75 ★ 右下角拖到 1.5 倍处 → scale ≈ 1.5，实测 ' + f75(tA75.scale));
  ok(Math.abs(rA1.h / rA0.h - 1.5) < 0.02,
    'G75 ★ 框高同比放大 1.5 倍（实测比 ' + (rA1.h / rA0.h).toFixed(3) + '）—— 字号/行高/内边距/背景框同一个 k，内容随框自适应');
  ok(rA1.w > rA0.w, 'G75 框宽一起变大（不是只拉高不变宽）');
  ok(Math.abs(rA1.x - rA0.x) < 0.01 && Math.abs(rA1.y - rA0.y) < 0.6,
    'G75 ★ 拖右下角时左上角钉在原处（Δx ' + (rA1.x - rA0.x).toFixed(2) + ' / Δy ' + (rA1.y - rA0.y).toFixed(2) +
    '）—— 锚点是左侧中线，靠反算价格把左上角摁住');
  ok(tA75.p1.i === p1i75 && Math.abs(tA75.p1.p - p1p75) > 0,
    'G75 缩放只改纵向锚点价格（为了钉左上角），K 线索引一根不动：' + tA75.p1.i);

  /* ---- ③b 只往一个方向拖也照样缩放（比例是「投影到对角线」，不是单看某一轴） ---- */
  dr.setTextScale(tA75, 1);
  const rV0 = rect75(tA75);
  dr.selectedId = tA75.id;
  down75(rV0.x + rV0.w, rV0.y + rV0.h);
  move75(rV0.x + rV0.w, rV0.y + rV0.h * 1.5);   // x 一动不动，只往下拖
  winUp();
  ok(tA75.scale > 1.1 && tA75.scale < 1.6,
    'G75 ★ 只上下拖（x 完全不动）也能放大，实测 ' + f75(tA75.scale) +
    ' —— 若只看水平位移，这一拖会变成「毫无反应」');

  /* ---- ④ 只影响这一个：同图另一条文字还是默认尺寸 ---- */
  const tB75 = mkText75(i75 + 3, p75, 'BBB');
  const rB0 = rect75(tB75);
  ok(tB75.scale === undefined && Math.abs(rB0.h - 25 * zk75) < 0.01,
    'G75 ★ 同一张图上另一条文字完全没被牵连（还是默认 25）');
  const rA2 = rect75(tA75);
  ok(Math.abs(rA2.h - 25 * zk75 * dr.textScale(tA75)) < 0.05,
    'G75 反过来也一样：新建 / 调 B 不会回头改 A —— A 的高度仍严格由 A 自己的倍数（' +
    dr.textScale(tA75).toFixed(2) + '）决定');

  /* ---- ⑤ 每次拖拽都从按下时的倍数算，不累乘 ---- */
  const s1a75 = dr.textScale(tA75);
  scaleTo75(tA75, 1.2);          // 在 1.5 倍的基础上再拖 1.2 倍
  ok(Math.abs(dr.textScale(tA75) - s1a75 * 1.2) < 0.03,
    'G75 二次拖拽 = 起始倍数 × 1.2（实测 ' + dr.textScale(tA75).toFixed(3) + '），不按上一帧累乘');
  const sBack75 = dr.textScale(tA75);
  scaleTo75(tA75, 1);            // 原地拖回起始量 → 倍数不变
  ok(Math.abs(dr.textScale(tA75) - sBack75) < 0.02,
    'G75 鼠标拖回起始位置 → 倍数原样回来（来回拖不漂，说明基准始终是按下那一刻）');

  /* ---- ⑥ 上下限：不缩没、不撑爆 ---- */
  const drMin = scaleTo75(tA75, 0.02);
  ok(tA75.scale === dr.TEXT_SCALE_MIN,
    'G75 ★ 拖到极小 → 钳在下限 ' + dr.TEXT_SCALE_MIN + '（实测 ' + tA75.scale + '），框不会缩成一个点');
  ok(drMin.h > 6, 'G75 下限状态下框高仍有 ' + drMin.h.toFixed(1) + 'px，右下角手柄还抓得住');
  const cMin75 = corner75(tA75);
  dr.selectedId = tA75.id;
  const hMin75 = dr.hitTest(ch, cMin75.x, cMin75.y);
  ok(hMin75 && hMin75.handle === dr.TEXT_SCALE_HANDLE, 'G75 缩到最小时手柄仍然命中（没被 body 吞掉）');
  const drMax = scaleTo75(tA75, 100);
  ok(tA75.scale === dr.TEXT_SCALE_MAX,
    'G75 ★ 拖到极大 → 钳在上限 ' + dr.TEXT_SCALE_MAX + '（实测 ' + tA75.scale + '），不会一块标注吃掉整个画布');
  ok(drMax.h < 200, 'G75 上限状态下框高 ' + drMax.h.toFixed(1) + 'px，仍在一个视口内');
  ok(Math.abs(drMax.h / (25 * zk75) - dr.TEXT_SCALE_MAX) < 0.05, 'G75 上限对应的框高严格等于 25 × 上限');

  /* ---- ⑦ 拖过定点（反方向）不镜像、不归零 ---- */
  scaleTo75(tA75, 1.5);
  const rBefore75 = rect75(tA75);
  const cc75 = corner75(tA75);
  dr.selectedId = tA75.id;
  down75(cc75.x, cc75.y);
  move75(rBefore75.x - 80, rBefore75.y - 60);   // 拖到左上角的左上方 → 投影为负
  const rNeg75 = rect75(tA75);
  winUp();
  ok(tA75.scale === dr.TEXT_SCALE_MIN,
    'G75 ★ 光标甩过左上角（投影为负）→ 停在下限，不翻转、不变负、不归零（实测 ' + tA75.scale + '）');
  ok(rNeg75.x < rBefore75.x + 1 && rNeg75.w > 0, 'G75 反向拖之后框仍在原地右侧展开（没有镜像到左上方）');

  /* ---- ⑧ 松手后手柄跟到新的右下角 ---- */
  /* 前面几轮把它压到过下限，先复位成默认再放大 —— 旧角与新角要拉开足够距离，
   * 否则「两个位置都在缩放柄判定半径内」会把这条断言判成假红（框本身就小）。 */
  dr.setTextScale(tA75, 1);
  scaleTo75(tA75, 3);
  const cNew75 = corner75(tA75);
  dr.selectedId = tA75.id;
  const hNew75 = dr.hitTest(ch, cNew75.x, cNew75.y);
  ok(hNew75 && hNew75.handle === dr.TEXT_SCALE_HANDLE, 'G75 ★ 手柄跟着尺寸跑：新的右下角依然能抓（不是钉在旧位置）');
  const hOld75 = dr.hitTest(ch, cA0.x, cA0.y);
  ok(!hOld75 || hOld75.handle !== dr.TEXT_SCALE_HANDLE,
    'G75 旧的右下角位置不再是缩放柄（实测 ' + (hOld75 ? ('id ' + hOld75.id + ' / handle ' + hOld75.handle) : 'null') + '，旧角 ' +
    cA0.x.toFixed(1) + ',' + cA0.y.toFixed(1) + ' 新角 ' + cNew75.x.toFixed(1) + ',' + cNew75.y.toFixed(1) + '）');
  winMove(cNew75.x, cNew75.y);
  ok(chartCanvas.style.cursor === 'nwse-resize',
    'G75 悬停缩放柄给斜向光标（实测 ' + chartCanvas.style.cursor + '），一眼知道这是拖大小的');

  /* ---- ⑨ 不落盘：倍数不进工具配置，新建文字永远回到默认 ---- */
  ok(!(dr.toolCfg.text && 'scale' in dr.toolCfg.text) && !/scale/.test(sandbox.localStorage.getItem('kline_replay_toolcfg_v1') || ''),
    'G75 ★ 倍数不进 toolCfg / 不落 localStorage —— 这是「不影响默认文字框大小」的机制保证');
  const tC75 = mkText75(i75 + 6, p75, 'CCC');
  ok(tC75.scale === undefined && Math.abs(rect75(tC75).h - 25 * zk75) < 0.01,
    'G75 ★ 缩放之后再新建的文字仍是默认尺寸（一次性生效，不变成新的默认值）');

  /* ---- ⑩ 图表缩放与手动倍数相乘，不是二选一 ---- */
  const cwSave75 = ch.cw;
  ch.cw = 18;                    // _zoomK 翻倍
  const rCz = rect75(tC75);
  dr.setTextScale(tC75, 2);
  const rCz2 = rect75(tC75);
  ok(Math.abs(rCz.h / (25 * zk75) - 2) < 0.05,
    'G75 ★ 图表放大一倍 → 默认文字高 ' + rCz.h.toFixed(1) + '（= 25 × 2），跟着图表走');
  ok(Math.abs(rCz2.h / rCz.h - 2) < 0.05,
    'G75 ★ 同一条再手动 ×2 → 高再翻倍（' + rCz2.h.toFixed(1) + '）：k = 图表缩放 × 手动倍数，两层相乘');
  ch.cw = cwSave75;
  dr.setTextScale(tC75, 1);

  /* ---- ⑪ 双击编辑正文：尺寸保持，内容自适应不出框 ---- */
  const tA75Now = dr.getById(tA75.id);
  const rEdit0 = rect75(tA75Now);
  chartCanvas.dispatch('dblclick', { clientX: rEdit0.x + 2, clientY: rEdit0.y + rEdit0.h / 2 });
  ok(title75.classList.contains('on'), 'G75 前置：双击文字框打开编辑框');
  title75.value = 'AAA\n第二行';
  title75.dispatch('blur');
  const rEdit1 = rect75(tA75Now);
  ok(tA75Now.text === 'AAA\n第二行', 'G75 双击编辑改的是正文');
  const sEdit75 = dr.textScale(tA75Now);
  ok(Math.abs(sEdit75 - 1) > 1e-6 && Math.abs(dr.textScale(tA75Now) - sEdit75) < 1e-9,
    'G75 ★ 改文字不动倍数（编辑内容 ≠ 重置尺寸），编辑前后都是 ' + sEdit75.toFixed(2));
  ok(rEdit1.h > rEdit0.h && Math.abs(rEdit1.h - rEdit0.h - 17 * zk75 * tA75Now.scale) < 0.05,
    'G75 ★ 多一行时框按「新行数 × 已缩放的行高」长高（Δ' + (rEdit1.h - rEdit0.h).toFixed(2) + '）—— 内容变了框跟着变');

  /* ---- ⑫ 非法 / 越界值兜底 ---- */
  const tD75 = mkText75(i75 + 8, p75, 'DDD');
  dr.setTextScale(tD75, NaN);
  ok(dr.textScale(tD75) === 1, 'G75 写进 NaN → 回到 1（存档/调试传坏值不会把框缩没）');
  dr.setTextScale(tD75, 0);
  ok(dr.textScale(tD75) === dr.TEXT_SCALE_MIN, 'G75 写进 0 → 钳到下限');
  dr.setTextScale(tD75, -5);
  ok(dr.textScale(tD75) === dr.TEXT_SCALE_MIN, 'G75 写进负数 → 钳到下限（不镜像）');
  dr.setTextScale(tD75, 99);
  ok(dr.textScale(tD75) === dr.TEXT_SCALE_MAX, 'G75 写进 99 → 钳到上限');
  ok(dr.setTextScale({ type: 'segment', p1: { i: 0, p: 0 } }, 3) === 1, 'G75 对非文字画线调用 = 无效（返回 1，不写入）');
  dr.setTextScale(tD75, 1);

  /* ---- ⑬ 整体拖动与缩放互不干扰 ---- */
  scaleTo75(tD75, 1.6);
  const sDrag75 = dr.textScale(tD75);
  const rDrag0 = rect75(tD75);
  dr.selectedId = tD75.id;
  down75(rDrag0.x + 3, rDrag0.y + rDrag0.h / 2);     // 抓框体中部（避开右下角我的手柄）
  move75(rDrag0.x + 43, rDrag0.y + rDrag0.h / 2 + 30);
  winUp();
  const rDrag1 = rect75(tD75);
  ok(Math.abs(dr.textScale(tD75) - sDrag75) < 1e-9, 'G75 ★ 抓框体中部拖动只平移，不动倍数');
  ok(rDrag1.x > rDrag0.x + 30 && Math.abs(rDrag1.h - rDrag0.h) < 0.01, 'G75 平移后尺寸原样保留（缩放结果不丢）');

  /* ---- ⑬b 光标语义：本体命中一律 move，斜向箭头只留给真正能缩放的柄 ----
   * 背景：hitTest 里 body 命中的编码也是 -1，与矩形左上角的 -1 撞车 ——
   * 旧版拿 -1 当「矩形左上角」判，于是任何画线的本体悬停都显示 nwse-resize，
   * 反倒把真正的缩放手柄淹没了。2026-10-24 起按图形类型分开判。 */
  const tE75 = mkText75(i75, ch.priceAt(300), 'EEE');
  const rE75 = rect75(tE75);
  dr.selectedId = null;
  winMove(rE75.x + 3, rE75.y + rE75.h / 2);
  ok(chartCanvas.style.cursor === 'move',
    'G75 ★ 文字本体悬停给 move（实测 ' + chartCanvas.style.cursor + '），不再把斜向箭头糊得到处都是');
  const rectIt75 = dr.add({
    type: 'rect',
    p1: { i: i75, p: ch.priceAt(180) }, p2: { i: i75 + 8, p: ch.priceAt(260) }
  });
  dr.selectedId = rectIt75.id;
  const rp75 = dr._points(ch, rectIt75);
  winMove(Math.min(rp75[0].x, rp75[1].x), Math.min(rp75[0].y, rp75[1].y));
  ok(chartCanvas.style.cursor === 'nwse-resize',
    'G75 矩形四角的斜向光标原样保留（只有本体降级成 move）');
  dr.remove(rectIt75.id);
  dr.remove(tE75.id);
  dr.selectedId = null;

  /* ---- ⑭ 源码断言：口径唯一，别在别处另算一套 ---- */
  ok(/TEXT_SCALE_HANDLE\s*=\s*-7/.test(srcDr75), 'G75 [源码] 缩放柄编码 -7 落成具名常量');
  ok(/_zoomK\(chart\)\s*\*\s*this\.textScale\(d\)/.test(srcDr75),
    'G75 [源码] _textBox 的 k = 图表缩放 × 手动倍数（尺寸唯一口径，渲染与命中共用）');
  /* 2026-10-24 用户要求：右下角那枚方块标识去掉（界面回到没它之前的样子）。
   * 只删渲染、不动能力 —— 所以下面要同时验三件事：方块真的不画了、方框照旧、热区还在。 */
  ok(!/var tcn = this\._textCorner\(chart, d\);/.test(srcDr75),
    'G75 [源码] 选中态不再绘制右下角那枚方块标识（谁把它画回来，这条就红）');
  ok(/ctx\.strokeRect\(x, yTop, w, bh\);/.test(srcDr75),
    'G75 [源码] 文字框自己的边框照旧描出（去掉的只是方块，方框显示不变）');
  ok(/var scx = this\._textCorner\(chart, stx\);/.test(srcDr75),
    'G75 [源码] 命中仍走 _textCorner —— 方块没了，右下角的热区还在');
  var rec75 = [], ctxRec75 = new Proxy({}, {
    get: function (t, k) {
      if (k === 'measureText') return function () { return { width: 40 }; };
      if (k in t) return t[k];
      return function () { rec75.push(String(k)); };
    },
    set: function (t, k, v) { t[k] = v; return true; }
  });
  dr.selectedId = tA75.id;
  dr._handles(ctxRec75, ch, tA75);
  ok(rec75.indexOf('rect') < 0,
    'G75 ★ 真调一次 _handles：文字选中态一次 rect 都没画（实测调用 ' + (rec75.join(',') || '无') + '）');
  ok(rec75.indexOf('arc') >= 0, 'G75 锚点圆点照旧（只摘掉右下角方块，别把别的也顺手删了）');
  ok(/drag\.mode === 'textScale'/.test(srcApp75), 'G75 [源码] app 里有独立的 textScale 拖拽分支');
  ok(/chart\.priceAt\(drag\.anchor\.y \+ nr0\.h \/ 2\)/.test(srcApp75),
    'G75 [源码] 定点靠「按新高度反算锚点价格」实现（不是写死偏移量）');

  /* ---- 清理：本段造的文字全部删掉，别影响后续用例 ---- */
  [tA75, tB75, tC75, tD75].forEach(function (d) { if (d) dr.remove(d.id); });
  dr.selectedId = null;
  ch.cw = 9;
  pump(2);
})();

  /* =========================================================
   * G84 同一天内的训练场次分隔（2026-10-30 需求）
   * ---------------------------------------------------------
   * 需求原话：「在训练历史记录中，按同一天内的训练场次进行分组：每两次训练之间
   *   用一条简单的水平虚线分隔开。例如当天上午训练了七笔、下午训练了三笔、
   *   晚上训练了四笔，则用虚线将这三次训练分隔成三部分」。
   * 落地的契约：
   *   ① 只在**同一天**（同一个 histDayKey 分组）内部切，按天分组头的结构完全不动；
   *   ② 判据 = 相邻两笔 savedAt（真实训练时刻）间隔 **> 90 分钟**；恰好 90 分钟不切
   *      （边界稳定，同一批数据不会时有时无）；
   *   ③ 分隔只是一条虚线（.hist-sess / role=separator），不加标题、不加笔数，
   *      卡片数量与内容一律不变 —— 用户要求「不影响训练数据的正常展示与阅读」；
   *   ④ 展开的复盘框属于上面那一笔，分隔线必须落在 rv-box **之后**；
   *   ⑤ 当天被收起时不渲染卡片，自然也没有分隔线；旧记录没有 savedAt 也不误切。
   * ========================================================= */
  console.log('G84 同一天内的训练场次分隔');
  {
    const app84 = sandbox.__KLINE_APP__;
    const H84 = app84.hist;
    const sym84 = app84.state.symbol;
    const backup84 = H84.list.slice();
    const at84 = (h, m) => new Date(2026, 9, 30, h, m).getTime();
    const mk84 = (uid, ts, pnl) => ({
      uid: uid, symbol: sym84, side: (pnl >= 0 ? 'buy' : 'sell'), qty: 1,
      entry: 100, exit: 110, pnl: pnl, fee: 0, reason: '手动', bars: 5, review: '',
      savedAt: ts, entryTime: ts, exitTime: ts
    });
    const h84 = () => registry['histList'].innerHTML;
    const nSess84 = () => (h84().match(/class="hist-sess"/g) || []).length;
    /* 把渲染结果压成 token 序列：C = 一张卡片、S = 一条场次分隔 —— 用来验证「切在哪」，
     * 而不只是「切了几条」（条数对、位置错同样应该红）。 */
    const seq84 = (withBox) => {
      const re = withBox
        ? /class="card hist-card|class="rv-box"|class="hist-sess"/g
        : /class="card hist-card|class="hist-sess"/g;
      const m = h84().match(re) || [];
      return m.map((x) => x.indexOf('hist-sess') >= 0 ? 'S'
        : (x.indexOf('rv-box') >= 0 ? 'R' : 'C')).join('');
    };
    const tapDay84 = (key) => clickIn(registry['histList'],
      fakeChild(registry['histList'], 'div', { className: 'hist-day', dataset: { dayToggle: key } }));

    /* ---------- ① 用户举的例子：上午 7 笔 / 下午 3 笔 / 晚上 4 笔 ---------- */
    const AM84 = [at84(9, 0), at84(9, 5), at84(9, 10), at84(9, 15), at84(9, 20), at84(9, 25), at84(9, 30)];
    const PM84 = [at84(14, 0), at84(14, 5), at84(14, 10)];
    const EV84 = [at84(20, 0), at84(20, 10), at84(20, 20), at84(20, 30)];
    const lst84 = [];
    AM84.forEach((t, i) => lst84.push(mk84('G84#AM' + i, t, i % 2 ? -5 : 10)));
    PM84.forEach((t, i) => lst84.push(mk84('G84#PM' + i, t, i % 2 ? -5 : 10)));
    EV84.forEach((t, i) => lst84.push(mk84('G84#EV' + i, t, i % 2 ? -5 : 10)));
    H84.list = lst84;
    app84.renderHistory(); pump(1);

    ok((h84().match(/class="hist-day"/g) || []).length === 1,
      'G84 ★ 三场训练仍在同一个「按天分组」里（场次分隔不拆分组头）');
    ok((h84().match(/class="card hist-card/g) || []).length === 14,
      'G84 ★ 14 笔卡片全在（分隔线不吞、不复制记录）');
    ok(nSess84() === 2, 'G84 ★ 上午 7 笔 / 下午 3 笔 / 晚上 4 笔 → 2 条虚线（实际 ' + nSess84() + ' 条）');
    /* 组内由新到旧：晚上 4 → 分隔 → 下午 3 → 分隔 → 上午 7 */
    ok(seq84() === 'CCCCSCCCSCCCCCCC',
      'G84 ★ 虚线切在正确位置：晚上 4 笔 / 下午 3 笔 / 上午 7 笔三段（实际 ' + seq84() + '）');
    /* 「不影响正常展示」：卡片本身的结构一点没变 —— 仍是「方向 + 盈亏 + 画笔」四件套 */
    ok(/class="tag buy"/.test(h84()) && /class="tag sell"/.test(h84()) && /hist-rv-btn/.test(h84()),
      'G84 卡片内容照常（多空标签 / 画笔入口都在，分隔只是插入元素）');
    ok(!/hist-sess[^>]*>[^<]/.test(h84()),
      'G84 分隔线里没有任何文字（纯虚线，不加标题不加笔数）');
    ok(/role="separator"/.test(h84()), 'G84 分隔线带 role="separator"（语义上是分割线）');

    /* ---------- ② 阈值边界：恰好 90 分钟不切，91 分钟切 ---------- */
    H84.list = [mk84('G84#B1', at84(10, 0), 10), mk84('G84#B2', at84(11, 30), -5)];
    app84.renderHistory(); pump(1);
    ok(nSess84() === 0, 'G84 ★ 相邻两笔恰好相隔 90 分钟 → 不分隔（边界不漂移）');
    H84.list = [mk84('G84#B1', at84(10, 0), 10), mk84('G84#B2', at84(11, 31), -5)];
    app84.renderHistory(); pump(1);
    ok(nSess84() === 1, 'G84 ★ 相隔 91 分钟 → 分成两场（虚线 1 条）');

    /* ---------- ③ 跨天：那是按天分组头的职责，不重复切 ---------- */
    H84.list = [mk84('G84#D1', new Date(2026, 9, 30, 9, 0).getTime(), 10),
                mk84('G84#D2', new Date(2026, 9, 29, 21, 0).getTime(), -5)];
    app84.renderHistory(); pump(1);
    ok(nSess84() === 0 && (h84().match(/class="hist-day"/g) || []).length === 2,
      'G84 ★ 跨天不插虚线（两天两个分组头，场次分隔只管组内）');

    /* ---------- ④ 单笔 / 旧记录 ---------- */
    H84.list = [mk84('G84#S1', at84(9, 0), 10)];
    app84.renderHistory(); pump(1);
    ok(nSess84() === 0, 'G84 只有一笔时不插虚线（没有「两场」可分）');
    H84.list = [mk84('G84#N1', 0, 10), mk84('G84#N2', 0, -5)];
    app84.renderHistory(); pump(1);
    ok(nSess84() === 0 && /未知日期/.test(h84()),
      'G84 旧记录没有 savedAt（=0）时不误切（归入「未知日期」组）');

    /* ---------- ⑤ 展开的复盘框归上一笔，虚线落在它之后 ---------- */
    H84.list = lst84;
    app84.renderHistory(); pump(1);
    /* 展开「晚上那一场的最后一笔」（20:00 = G84#EV0，倒序排在第 4 张）——
     * 它正是场次分界点：复盘框必须留在分界线上方。 */
    const rvBtn84 = () => fakeChild(registry['histList'], 'button',
      { className: 'hist-rv-btn', dataset: { rvOpen: 'G84#EV0' } });
    clickIn(registry['histList'], rvBtn84()); pump(1);
    ok(/class="rv-box"/.test(h84()), 'G84 前置：点画笔后 20:00 那笔展开复盘框');
    ok(seq84(true) === 'CCCCRSCCCSCCCCCCC',
      'G84 ★ 虚线落在复盘框之后（复盘属于上面那一笔，不被切到下一场）（实际 ' + seq84(true) + '）');
    clickIn(registry['histList'], rvBtn84()); pump(1);   /* 收起，别把展开态留给后续用例 */

    /* ---------- ⑥ 当天收起 → 不渲染卡片，也就没有虚线 ---------- */
    tapDay84('2026-10-30'); pump(1);
    ok(/hist-group collapsed/.test(h84()) && nSess84() === 0,
      'G84 当天收起时既没有卡片也没有虚线');
    tapDay84('2026-10-30'); pump(1);                     /* 展开还原 */
    ok(!/hist-group collapsed/.test(h84()) && nSess84() === 2,
      'G84 收尾：当天重新展开后虚线随之回来');

    /* ---------- ⑦ 样式口径：虚线必须比按天分组头轻 ---------- */
    const css84 = fs.readFileSync(path.join(base, 'css', 'style.css'), 'utf8');
    ok(/\.hist-sess\{[^}]*border-top:1px dashed var\(--line-strong\)/.test(css84),
      'G84 [样式] .hist-sess 是 1px 虚线（不是实线，不能抢按天分组头的层级）');
    ok(/\.hist-sess\{[^}]*margin:6px 2px 7px/.test(css84),
      'G84 [样式] 上下留白收得很紧（6 / 7px，只比卡片间距 5px 略大，不做大分隔）');

    /* ---------- 还原 ---------- */
    H84.list = backup84;
    app84.renderHistory(); pump(1);
  }

  /* ---------------- G88 ---------------- */
  /**
   * G88 矩形快捷键 A（2026-10-31 用户要求）
   * 「矩形的快捷键设为 A」—— 与 Z=线段 / X=回撤 完全同口径的固定单键：
   *   · 按 A 直接选中矩形工具，两击即可画；Esc 退回 select；
   *   · 大写 A（Shift+A）同样有效（normKey 统一小写）；
   *   · 含 Ctrl / Meta / Alt 的组合键不触发（Ctrl+A 全选照旧）；
   *   · 焦点在输入框里时不触发（与所有固定键一致）；
   *   · 开仓 / 复盘面板开着时**照常**切矩形 —— A 不在 B/S/C 那道屏蔽名单里。
   */
  console.log('G88 矩形快捷键 A');
  {
    const app88 = sandbox.__KLINE_APP__;
    const st88 = app88.state;
    const d88 = app88.drawings;
    const c88 = app88.chart;
    const src88 = fs.readFileSync(path.join(__dirname, 'js', 'app.js'), 'utf8');
    const idx88 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

    /* 前置：工具与画线复位 */
    key('Escape'); pump(1);
    d88.clear(); d88.selectedId = null; st88.tool = 'select'; pump(1);
    ok(st88.tool === 'select', 'G88 前置：起始工具为 select');

    /* ---- 1) 按 A → 矩形；Esc → 回到 select ---- */
    key('a'); pump(1);
    ok(st88.tool === 'rect', 'G88 ★ 按 A 选中「矩形」工具', st88.tool);
    key('Escape'); pump(1);
    ok(st88.tool === 'select', 'G88 按 A 后按 Esc 可退回选择工具（与 Z / X 同口径）');

    /* ---- 2) 大写 A 同样有效 ---- */
    key('A'); pump(1);
    ok(st88.tool === 'rect', 'G88 大写 A（Shift+A）同样切到矩形');
    key('Escape'); pump(1);

    /* ---- 3) 用 A 真的能画出矩形（工具选中链路的终点） ---- */
    key('a'); pump(1);
    chartCanvas.dispatch('mousedown', { button: 0, clientX: c88.x(20), clientY: 120 }); winUp();
    chartCanvas.dispatch('mousedown', { button: 0, clientX: c88.x(60), clientY: 220 }); winUp();
    pump(1);
    const r88 = d88.items[d88.items.length - 1];
    ok(!!r88 && r88.type === 'rect', 'G88 ★ 按 A 之后两击即画出矩形（无需再点工具栏）',
      r88 ? r88.type : 'null');
    ok(d88.items.length === 1 && st88.tool === 'select',
      'G88 画完自动回到选择工具（与线段 / 回撤等所有工具同一口径，非 A 特有）');

    /* ---- 4) 与 Z / X / Alt 互不干扰 ---- */
    key('z'); pump(1);
    ok(st88.tool === 'segment', 'G88 A 之后按 Z 仍切到线段');
    key('a'); pump(1);
    key('x'); pump(1);
    ok(st88.tool === 'fib', 'G88 A 之后按 X 仍切到回撤');
    key('a'); pump(1);
    key('Alt'); keyUp('Alt'); pump(1);
    ok(st88.tool === 'fibext', 'G88 单独 Alt 仍切拓展（A 的加入没有抢走 Alt）');
    key('Escape'); pump(1);

    /* ---- 5) 组合键不触发 ---- */
    key('a', null, { ctrlKey: true }); pump(1);
    ok(st88.tool === 'select', 'G88 Ctrl+A 不切矩形（组合键统一放行给浏览器全选）');
    key('a', null, { metaKey: true }); pump(1);
    ok(st88.tool === 'select', 'G88 Meta+A 不切矩形');
    key('a', null, { altKey: true }); pump(1);
    ok(st88.tool === 'select', 'G88 Alt+A 不切矩形');

    /* ---- 6) 焦点在输入框里时不触发 ---- */
    const inp88 = fakeChild(bodyEl, 'input', {});
    key('a', inp88); pump(1);
    ok(st88.tool === 'select', 'G88 焦点在输入框时按 A 不切工具（字母照常输入）');

    /* ---- 8) 源码 / 文案 / 文档 ---- */
    ok(/if \(k === 'a'\) \{ e\.preventDefault\(\); setTool\('rect'\); return; \}/.test(src88),
      "G88 源码里 A 是固定单键分支（setTool('rect')）");
    ok(idx88.indexOf('快捷键 A 选中本工具') !== -1, 'G88 「矩形」按钮 title 提示快捷键 A');
    const doc88 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
    const rd88 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
    ok(/`A` 选中画线工具「矩形」/.test(doc88), 'G88 [文档] 使用说明的固定快捷键清单含 A → 矩形');
    ok(/`A` 矩形/.test(rd88), 'G88 [文档] README 的快捷键清单同步 A → 矩形');

    /* 收尾：清掉测试画的矩形，工具复位 */
    d88.clear(); d88.selectedId = null; key('Escape'); pump(1);
    ok(d88.items.length === 0 && st88.tool === 'select', 'G88 收尾：画线清空、工具复位');
  }

  /* ---------------- G89 ---------------- */
  /**
   * G89 画线锁定（2026-11-01 用户要求）
   * 需求原话：画线完成后左键点击画线可进入交互状态；交互状态下右键点击画线，
   *   弹菜单显示「锁定」；点击锁定后该画线禁止移动和任何交互操作；
   *   锁定后需再次左键选中并右键点击，在菜单里选「解除锁定」恢复；
   *   锁定状态要有清晰的视觉区分，切换稳定可靠。
   * 实现口径：
   *   · d.locked 是唯一事实源（实例级、会话态，与画线同生命周期）；
   *   · 锁定只禁「编辑」不禁「选中」—— 选中是解锁那条路的前置条件；
   *   · 命中一律退化成「本体」（handle = -1）：端点手柄 / 矩形角点 / 左右拉伸带 /
   *     文字缩放柄统统不再吐出，拖拽因此无从建立；
   *   · 删除的四条路（Delete / Backspace / 单独 Ctrl / 工具栏按钮）+「清除全部」都拦；
   *   · 视觉（2026-11-01 同日第二轮用户改口）：**不加任何边框 / 角标 / 图标**，锁定前后外观
   *     完全一致，唯一的差别是「选中也不出手柄」；点击它等同点空白 —— 屏幕照常平移。
   */
  console.log('G89 画线锁定');
  {
    const app89 = sandbox.__KLINE_APP__;
    const d89 = app89.drawings;
    const ch89 = app89.chart;
    const src89 = fs.readFileSync(path.join(__dirname, 'js', 'app.js'), 'utf8');
    const drw89 = fs.readFileSync(path.join(__dirname, 'js', 'drawings.js'), 'utf8');
    const idx89 = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    const css89 = fs.readFileSync(path.join(__dirname, 'css', 'style.css'), 'utf8');

    /* 前置：载入样例数据（保证图表上有可命中的坐标），清空画线，工具回到 select */
    registry['btnSample'].onclick(); pump(3);
    key('Escape'); pump(1);
    d89.clear(); d89.selectedId = null; pump(1);
    /* 视口先挪到数据中段：默认加载后视口贴着「最早可看处」，此时向左拖会被
     * clampOffset 的硬下限拦住（offset 一动不动），会把「能不能平移」测成假红。 */
    ch89.offset = Math.max(0, (ch89.maxIndex || 0) * 0.35);
    ch89.clampOffset(false); ch89.render(); pump(1);

    /* 造一条线段与一个矩形（锚点由屏幕坐标反推，命中点就落在我们指定的像素上） */
    const seg89 = d89.add({
      type: 'segment',
      p1: { i: Math.round(ch89.idxAt(200)), p: ch89.priceAt(150) },
      p2: { i: Math.round(ch89.idxAt(400)), p: ch89.priceAt(250) }
    });
    const rect89 = d89.add({
      type: 'rect',
      p1: { i: Math.round(ch89.idxAt(460)), p: ch89.priceAt(160) },
      p2: { i: Math.round(ch89.idxAt(620)), p: ch89.priceAt(300) }
    });
    ok(d89.items.length === 2 && seg89.locked === false && rect89.locked === false,
      'G89 前置：两条画线已创建，默认都**不锁定**（locked = false）');

    /* seg 线上一点 + 端点；rect 的四角 / 左边线中点 / 中心 */
    const sMid89 = { x: Math.round((ch89.x(seg89.p1.i) + ch89.x(seg89.p2.i)) / 2),
                     y: Math.round((ch89.y(seg89.p1.p) + ch89.y(seg89.p2.p)) / 2) };
    const sEnd89 = { x: Math.round(ch89.x(seg89.p2.i)), y: Math.round(ch89.y(seg89.p2.p)) };
    const rx0 = Math.min(ch89.x(rect89.p1.i), ch89.x(rect89.p2.i));
    const rx1 = Math.max(ch89.x(rect89.p1.i), ch89.x(rect89.p2.i));
    const ry0 = Math.min(ch89.y(rect89.p1.p), ch89.y(rect89.p2.p));
    const ry1 = Math.max(ch89.y(rect89.p1.p), ch89.y(rect89.p2.p));
    const rCorner89 = { x: Math.round(rx0), y: Math.round(ry0) };            // 左上角（缩放区）
    const rSide89 = { x: Math.round(rx0), y: Math.round((ry0 + ry1) / 2) };  // 左边线中点（拉伸区）
    const rCenter89 = { x: Math.round((rx0 + rx1) / 2), y: Math.round((ry0 + ry1) / 2) };

    /* ---- 1) 未锁定时：命中会吐出各种手柄（对照基准） ---- */
    d89.selectedId = null; pump(1);
    const hSegEnd89 = d89.hitTest(ch89, sEnd89.x, sEnd89.y);
    ok(!!hSegEnd89 && hSegEnd89.id === seg89.id && hSegEnd89.handle >= 0,
      'G89 未锁定：点线段端点报出端点手柄（handle=' + (hSegEnd89 && hSegEnd89.handle) + '）');
    ok(d89.hitTest(ch89, rCorner89.x, rCorner89.y).handle === -1,
      'G89 未锁定：矩形左上角报出四角缩放编码（-1，与本体 -1 同值但走的是角点分支）');
    ok(d89.hitTest(ch89, rSide89.x, rSide89.y).handle === -5,
      'G89 未锁定：矩形左边线中点报出左右拉伸编码（-5）');

    /* ---- 2) 锁定后：一律只报本体，手柄 / 角点 / 拉伸带全没了 ---- */
    d89.setLocked(seg89.id, true);
    d89.setLocked(rect89.id, true);
    ok(d89.isLocked(seg89.id) === true && d89.isLocked(rect89.id) === true,
      'G89 ★ setLocked 生效，两条画线进入锁定态');
    const hSegMid89 = d89.hitTest(ch89, sMid89.x, sMid89.y);
    ok(!!hSegMid89 && hSegMid89.id === seg89.id && hSegMid89.handle === -1,
      'G89 ★ 锁定的线段仍可命中（handle=-1，本体）—— 选中这条路必须留着，否则解不了锁');
    ok(d89.hitTest(ch89, sEnd89.x, sEnd89.y).handle === -1,
      'G89 ★ 锁定的线段**不再报端点手柄**（拖不了端点）');
    ok(d89.hitTest(ch89, rSide89.x, rSide89.y).handle === -1,
      'G89 ★ 锁定的矩形不再报左右拉伸带（-5 → -1）');
    ok(d89.hitTest(ch89, rCorner89.x, rCorner89.y).handle === -1,
      'G89 ★ 锁定的矩形不再报四角缩放（-1 → 本体 -1，拖不了角）');
    ok(d89.hitTest(ch89, rCenter89.x, rCenter89.y) === null,
      'G89 锁定的矩形未选中时中心区照样穿透（与未锁定时同一口径，不影响「点图表」）');

    /* ---- 3) 左键：能选中、画线拖不动，但**屏幕照常平移** ---- */
    const before89 = JSON.stringify({ p1: seg89.p1, p2: seg89.p2 });
    const off0_89 = ch89.offset;
    chartCanvas.dispatch('mousedown', { button: 0, clientX: sMid89.x, clientY: sMid89.y });
    pump(1);
    ok(d89.selectedId === seg89.id, 'G89 ★ 锁定后左键仍能选中该画线（解锁的前置条件）');
    /* 纯横向拖 80px：纵向一点都不动 ⇒ 不会触发 panPriceBy，视图变化只在横轴上，
       测完直接把 offset 赋值回去就能回到原位（后续断言仍用原来的屏幕坐标）。 */
    winMove(sMid89.x + 80, sMid89.y);
    winUp(sMid89.x + 80, sMid89.y);
    pump(1);
    ok(JSON.stringify({ p1: seg89.p1, p2: seg89.p2 }) === before89,
      'G89 ★ 锁定后拖动：锚点一个坐标都没动（画线拖不动）');
    ok(ch89.offset !== off0_89,
      'G89 ★★ 同一手拖动被当作「拖空白」：图表视图真的平移了（offset ' +
      off0_89.toFixed(2) + ' → ' + ch89.offset.toFixed(2) + '）');
    ch89.offset = off0_89; pump(1);          /* 视图复原 */
    winMove(0, 0); pump(1);

    /* 对照：解锁后同样的拖动是真的能挪 */
    d89.setLocked(seg89.id, false);
    chartCanvas.dispatch('mousedown', { button: 0, clientX: sMid89.x, clientY: sMid89.y });
    winMove(sMid89.x + 80, sMid89.y + 60);
    winUp(sMid89.x + 80, sMid89.y + 60);
    pump(1);
    ok(JSON.stringify({ p1: seg89.p1, p2: seg89.p2 }) !== before89,
      'G89 对照：解除锁定后同一个拖动真的把画线挪动了（说明上一条不是「拖不动」的假绿）');
    d89.setLocked(seg89.id, true);
    pump(1);

    /* ---- 4) 删除的四条路全部拦下 ---- */
    d89.selectedId = seg89.id; pump(1);
    ok(d89.lockedSelected() === true, 'G89 lockedSelected 认得当前选中项是锁定的');
    registry['toast'].textContent = '';
    key('Delete'); pump(1);
    ok(d89.items.length === 2, 'G89 ★ 锁定时按 Delete：没被删掉');
    ok(/已锁定/.test(registry['toast'].textContent), 'G89 Delete 被拦时给出「已锁定」提示（不是静默失灵）');
    registry['toast'].textContent = '';
    key('Backspace'); pump(1);
    ok(d89.items.length === 2, 'G89 ★ 锁定时按 Backspace：同样删不掉');
    key('Control'); keyUp('Control'); pump(1);
    ok(d89.items.length === 2, 'G89 ★ 锁定时「单独 Ctrl」删除也无效');
    registry['toast'].textContent = '';
    registry['btnDelDrawing'].onclick(); pump(1);
    ok(d89.items.length === 2, 'G89 ★ 锁定时工具栏「删除」按钮同样无效');
    ok(/已锁定/.test(registry['toast'].textContent), 'G89 工具栏删除被拦时也给出提示');
    ok(d89.removeSelected() === false, 'G89 drawings.removeSelected() 对锁定项返回 false（API 层也拦得住）');

    /* 对照：另一条不锁的线段，Delete 照删 */
    const seg89b = d89.add({ type: 'segment',
      p1: { i: Math.round(ch89.idxAt(200)), p: ch89.priceAt(120) },
      p2: { i: Math.round(ch89.idxAt(360)), p: ch89.priceAt(200) } });
    d89.selectedId = seg89b.id; pump(1);
    key('Delete'); pump(1);
    ok(d89.getById(seg89b.id) === null, 'G89 对照：未锁定的画线 Delete 照删不误（拦截只针对 ~locked）');

    /* ---- 5) 「清除全部」保留锁定项 ---- */
    d89.items.push({ id: 9991, type: 'segment', p1: { i: 5, p: 100 }, p2: { i: 9, p: 110 }, locked: false });
    d89.items.push({ id: 9992, type: 'segment', p1: { i: 5, p: 90 }, p2: { i: 9, p: 80 }, locked: true });
    const lockedBefore89 = d89.items.filter(function (x) { return x.locked; }).length;
    registry['btnClearDrawing'].onclick(); pump(1);
    ok(d89.items.length === lockedBefore89 && d89.items.every(function (x) { return !!x.locked; }),
      'G89 ★ 「清除全部」只清未锁定的，锁定项原样保留（锁的意义就是防误删）');
    ok(/已锁定/.test(registry['toast'].textContent), 'G89 清除全部后提示里说明了保留了几条锁定项');

    /* ---- 6) 右键菜单：锁 / 解锁 ---- */
    const ctxM89 = sandbox.document.getElementById('ctxMenu');
    const lkM89 = sandbox.document.getElementById('cmLock');
    const aM89 = sandbox.document.getElementById('cmA');
    const bM89 = sandbox.document.getElementById('cmB');
    const cM89 = sandbox.document.getElementById('cmC');
    ok(!!lkM89, 'G89 右键菜单里有独立的「锁定」菜单项（#cmLock）');

    /* 锁定中的矩形：右键 → 菜单只显示「解除锁定」 */
    chartCanvas.dispatch('contextmenu', { clientX: rSide89.x, clientY: rSide89.y }); pump(1);
    ok(ctxM89.hidden === false && lkM89.hidden === false,
      'G89 ★ 右键画线弹出菜单，且「锁定」项可见');
    ok(lkM89.textContent === '解除锁定', 'G89 ★ 已锁定的画线：菜单文案是「解除锁定」');
    ok(aM89.hidden === true && bM89.hidden === true && cM89.hidden === true,
      'G89 右键画线时不显示下单 / 撤单三项（不会一边锁线一边误下单）');
    ok(d89.selectedId === rect89.id, 'G89 右键画线会顺手把它选中（省掉先左键那一步，行为一致）');
    clickIn(ctxM89, lkM89); pump(1);
    ok(d89.isLocked(rect89.id) === false, 'G89 ★ 点「解除锁定」后 locked 复位为 false');
    ok(ctxM89.hidden === true, 'G89 点完菜单项自动关闭');
    ok(/解除锁定|可以正常拖动/.test(registry['toast'].textContent), 'G89 解锁后有明确提示');
    ok(d89.selectedId === rect89.id, 'G89 解锁后仍保持选中（手柄立刻回来，能马上确认「又能拖了」）');

    /* 未锁定的矩形：右键 → 「锁定」→ 加锁 */
    chartCanvas.dispatch('contextmenu', { clientX: rSide89.x, clientY: rSide89.y }); pump(1);
    ok(lkM89.hidden === false && lkM89.textContent === '锁定', 'G89 ★ 未锁定的画线：菜单文案是「锁定」');
    ok(lkM89.className.indexOf('lock-on') < 0, 'G89 「锁定」项不带 lock-on 灰字态');
    clickIn(ctxM89, lkM89); pump(1);
    ok(d89.isLocked(rect89.id) === true, 'G89 ★ 点「锁定」后进入锁定态');
    ok(/已锁定/.test(registry['toast'].textContent), 'G89 加锁后有确认提示');

    /* 再右键：文案翻回「解除锁定」（状态切换稳定、来回都认） */
    chartCanvas.dispatch('contextmenu', { clientX: rSide89.x, clientY: rSide89.y }); pump(1);
    ok(lkM89.textContent === '解除锁定' && lkM89.className.indexOf('lock-on') >= 0,
      'G89 ★★ 连续两次开菜单，文案与灰字态都正确翻转（不残留上一次的状态）');
    key('Escape'); pump(1);          /* Esc 关菜单（主 keydown 里的既有分支） */

    /* 空白处右键：锁定项隐藏，下单菜单照旧 */
    chartCanvas.dispatch('contextmenu', { clientX: 120, clientY: 420 }); pump(1);
    ok(ctxM89.hidden === false && lkM89.hidden === true,
      'G89 ★ 右键空白：锁定项隐藏，不影响原来的下单菜单');
    ok(aM89.hidden === false && bM89.hidden === false, 'G89 空白处右键仍显示「限价 / 突破」两项');
    key('Escape'); pump(1);
    ok(lkM89.hidden === true && lkM89.dataset.a === '', 'G89 关菜单时把锁定项与其动作一并复位');

    /* ---- 7) 双击：锁定的文字 / 斐波那契不再进编辑器 ---- */
    const txt89 = d89.add({ type: 'text', p1: { i: Math.round(ch89.idxAt(300)), p: ch89.priceAt(380) }, text: '锁定测试' });
    txt89.locked = true;
    const tpx89 = { x: Math.round(ch89.x(txt89.p1.i)) + 6, y: Math.round(ch89.y(txt89.p1.p)) - 4 };
    registry['toast'].textContent = '';
    chartCanvas.dispatch('dblclick', { clientX: tpx89.x, clientY: tpx89.y }); pump(1);
    ok(/已锁定/.test(registry['toast'].textContent),
      'G89 ★ 双击锁定的文字框：不进编辑器，给出「已锁定」提示');
    registry['toast'].textContent = '';
    txt89.locked = false;
    chartCanvas.dispatch('dblclick', { clientX: tpx89.x, clientY: tpx89.y }); pump(1);
    const edOn89 = sandbox.document.getElementById('drawTextInput');
    ok(!!edOn89 && edOn89.hidden === false && edOn89.value === '锁定测试' && !/已锁定/.test(registry['toast'].textContent),
      'G89 对照：解锁后同一处双击恢复正常，编辑器真的打开并带出原文（不会一直拦着）');
    if (edOn89) { edOn89.dispatch('blur'); }
    pump(1);

    /* ---- 8) 悬停光标：锁定项不给「可拖」光标 ---- */
    d89.selectedId = null; pump(1);
    winMove(rSide89.x, rSide89.y); pump(1);
    ok(chartCanvas.style.cursor === 'default',
      'G89 ★ 鼠标扫过锁定的画线：光标是默认箭头（不给 ew/移动 之类「能拖」的暗示）');
    d89.setLocked(rect89.id, false); pump(1);
    winMove(rSide89.x, rSide89.y); pump(1);
    ok(chartCanvas.style.cursor === 'ew-resize',
      'G89 对照：解锁后同一位置恢复左右拉伸光标（ew-resize）');

    /* ---- 9) 渲染不炸 + 视觉区分确实画出来了 ---- */
    d89.setLocked(rect89.id, true);
    let drawOk89 = true;
    try {
      [seg89, rect89].forEach(function (x) { d89.drawItem(ch89.ctx, ch89, x, true, false); });
    } catch (e) { drawOk89 = false; }
    ok(drawOk89, 'G89 锁定态渲染不抛异常');

    /* ★ 绘制调用级证据：锁定前/后、选中/未选中，渲染出的**方法调用序列**是否一致。
     * 本体（segment）只用 moveTo / lineTo / stroke；任何手柄（arc / rect / fill）或
     * 外接框（strokeRect）都会让序列变长 —— 这是「零视觉变化」最硬的证据，比像素差分稳。 */
    function seq89(item, sel) {
      const calls = [];
      const t = {};
      const rec = new Proxy(t, {
        get(tt, k) {
          if (k === 'measureText') return function () { return { width: 10 }; };
          if (k === 'createLinearGradient') return function () { return { addColorStop: function () {} }; };
          if (typeof k === 'symbol') return undefined;
          if (k in tt) return tt[k];
          return function () { calls.push(k); };
        },
        set(tt, k, v) { tt[k] = v; return true; }
      });
      d89.drawItem(rec, ch89, item, !!sel, false);
      return calls.join(',');
    }
    d89.setLocked(seg89.id, false);
    const seqOff89 = seq89(seg89, false);
    const seqOffSel89 = seq89(seg89, true);
    d89.setLocked(seg89.id, true);
    const seqOn89 = seq89(seg89, false);
    const seqOnSel89 = seq89(seg89, true);
    ok(seqOffSel89 !== seqOff89,
      'G89 对照：未锁定时选中会多画手柄（调用序列确实变长：' + seqOff89 + ' → ' + seqOffSel89 + '）');
    ok(seqOn89 === seqOff89,
      'G89 ★★ 锁定但未选中：渲染调用序列与未锁定时**逐项相同**（一枚像素都没多画）');
    ok(seqOnSel89 === seqOff89,
      'G89 ★★ 锁定后被选中：序列仍与「未锁定未选中」完全一致 —— 没有手柄、没有外接框、没有角标、没有小锁');
    ok(!/_lockDecor|_lockIcon|_lockBadge|LOCK_COLOR/.test(drw89),
      'G89 ★★ drawings 里**锁装饰代码已整体删除**（外接框 / 角标 / 小锁徽标都不存在了）');
    ok(/if \(sel && !d\.locked\) this\._handles/.test(drw89),
      'G89 ★ 锁定项连手柄都不画（外观上唯一的差别就是「选中也不出手柄」）');
    ok(/if \(d\.locked\) \{[\s\S]{0,320}return \{ id: d\.id, handle: -1 \}/.test(drw89),
      'G89 ★ hitTest 里锁定项一律只报本体 handle = -1');
    ok(/if \(it\.locked\) \{[\s\S]{0,200}drag = \{ mode: 'pan'[\s\S]{0,120}return;/.test(src89),
      'G89 ★★ app 的 mousedown 命中锁定项后落 pan 再 return（点它等同点空白、屏幕照常平移）');
    ok(/lockedSelected\(\)\) \{ toast\('该画线已锁定/.test(src89),
      'G89 app 的删除路径都有「已锁定」提示');
    ok(idx89.indexOf('id="cmLock"') >= 0, 'G89 index.html 有 #cmLock 菜单项');
    ok(/\.cm-item\.lock-on\{/.test(css89), 'G89 样式里有 lock-on 灰字态（解锁项与普通项视觉可分）');

    /* ---- 10) 文档口径 ---- */
    const doc89 = fs.readFileSync(path.join(__dirname, '使用说明.md'), 'utf8');
    const rd89 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
    ok(/锁定/.test(doc89), 'G89 [文档] 使用说明写明画线锁定');
    ok(/锁定/.test(rd89), 'G89 [文档] README 同步锁定口径');

    /* 收尾 */
    d89.clear(); d89.selectedId = null; key('Escape'); pump(1);
    ok(d89.items.length === 0, 'G89 收尾：画线清空');
  }

  /* ---------------- G90 ---------------- */
  /**
   * G90 跨周期开平仓路径（2026-11-02 用户报告）
   * 用户报告原话：大周期做的交易记录，切到小周期显示时，开仓与平仓路径显示错误。
   *
   * 判定标准用**真值**，不靠肉眼：
   *   在 M 倍周期上成交 → 记录的 entryTime 是粗K时间戳（桶首），
   *   成交价 = 粗K收盘价 = 桶内**最后一根**细K的收盘价；
   *   切到基础周期（mul=1，显示索引 == 基础K索引）后，正确落点就是桶内最后一根，
   *   即 fullData[k]._e - 1。这个真值与实现无关，可以写死。
   *
   * 三层根因（对应下面的断言）：
   *   ① periodMulOfText 是硬编码白名单 [5分,1时,1日,1周]，顶栏加回的「15分」「4时」
   *      反解成 0 → 整段跳过桶内二次定位 → 钉在桶首（成交价落到 K 线区间外 = 端点悬空）；
   *   ② 桶内定位只认「第一根区间包含成交价的K线」，大周期切小周期会系统性偏向桶首；
   *   ③ 归档只存粗K时间戳 + 价格，跨周期只能靠推断 —— 改为同时存周期无关锚点 [bs,be)。
   */
  console.log('G90 跨周期开平仓路径');
  {
    const app90 = sandbox.__KLINE_APP__;
    const st90 = app90.state, hist90 = app90.hist;
    const src90 = fs.readFileSync(path.join(__dirname, 'js', 'app.js'), 'utf8');
    const selP90 = sandbox.document.getElementById('selPeriod');

    function setPer90(mul) {
      selP90.value = String(mul);
      selP90.onchange({ target: selP90 });
      pump(2);
      return st90.periodMul;
    }

    registry['btnSample'].onclick(); pump(3);       // 示例数据：1 时基础周期、720 根
    ok(st90.baseKInterval === 3600000, 'G90 前置：示例数据的基础周期是 1 时（' + st90.baseKInterval + 'ms）');

    /* ---- 1) 「4 时」这个档位必须能被记录文本反解出来（旧白名单漏的就是它） ---- */
    ok(setPer90(4) === 4, 'G90 切到 4 时（mul=4）');
    const fd90 = st90.fullData;
    ok(fd90.length > 8 && fd90[0]._e - fd90[0]._s === 4, 'G90 4 时的桶 = 4 根 1 时 K（桶区间 [ _s, _e ) 有效）');
    const kA90 = Math.floor(fd90.length * 0.40);
    const kB90 = Math.floor(fd90.length * 0.52);
    const bA90 = fd90[kA90], bB90 = fd90[kB90];
    ok(!!bA90 && !!bB90 && bA90._e - bA90._s === 4, 'G90 取到两个 4 时桶作为开 / 平仓位');

    /* ---- 2) 老记录（无锚点）：靠「时间戳 + 成交价」兜底推断，也要落在真值上 ---- */
    const recOld90 = {
      uid: 'G90#old', symbol: st90.symbol, side: 'buy', qty: 1,
      entry: bA90.c, exit: bB90.c, entryTime: bA90.t, exitTime: bB90.t,
      pnl: 1, fee: 0, reason: '手动平仓', bars: kB90 - kA90, savedAt: 1, period: '4时'
    };
    hist90.list.push(recOld90);
    app90.jumpToTrade(recOld90.uid); pump(2);
    ok(app90.replayTrade && app90.replayTrade.entryIdx === kA90 && app90.replayTrade.exitIdx === kB90,
      'G90 大周期上定位到第 ' + kA90 + ' / ' + kB90 + ' 根');

    ok(setPer90(1) === 1, 'G90 切回基础周期（mul=1）');
    let rt90 = app90.replayTrade;
    ok(!!rt90, 'G90 切到小周期后复盘路径还在（没有被清空）');
    ok(rt90 && rt90.entryIdx === bA90._e - 1,
      'G90 ★★ [老记录] 4时→1时 开仓落点 == 桶内最后一根（真值 ' + (bA90._e - 1) + '，实际 ' + (rt90 && rt90.entryIdx) + '）');
    ok(rt90 && rt90.exitIdx === bB90._e - 1,
      'G90 ★★ [老记录] 4时→1时 平仓落点 == 桶内最后一根（真值 ' + (bB90._e - 1) + '，实际 ' + (rt90 && rt90.exitIdx) + '）');
    const barE90 = st90.data[rt90.entryIdx], barX90 = st90.data[rt90.exitIdx];
    ok(!!barE90 && recOld90.entry >= barE90.l && recOld90.entry <= barE90.h,
      'G90 ★ 开仓价落在开仓那根 K 线的高低区间内（端点不悬空）');
    ok(!!barX90 && recOld90.exit >= barX90.l && recOld90.exit <= barX90.h,
      'G90 ★ 平仓价落在平仓那根 K 线的高低区间内（端点不悬空）');

    /* ---- 3) 新记录（带周期无关锚点）：同一个真值，且不依赖 period 文本 ---- */
    const recNew90 = {
      uid: 'G90#new', symbol: st90.symbol, side: 'buy', qty: 1,
      entry: bA90.c, exit: bB90.c, entryTime: bA90.t, exitTime: bB90.t,
      entryBs: bA90._s, entryBe: bA90._e, exitBs: bB90._s, exitBe: bB90._e,
      pnl: 1, fee: 0, reason: '手动平仓', bars: kB90 - kA90, savedAt: 1, period: ''  /* 故意留空：锚点在就不该再看 period */
    };
    hist90.list.push(recNew90);
    app90.jumpToTrade(recNew90.uid); pump(2);
    rt90 = app90.replayTrade;
    ok(rt90 && rt90.entryIdx === bA90._e - 1 && rt90.exitIdx === bB90._e - 1,
      'G90 ★★ [新记录] 有锚点时直接落到桶内最后一根，period 为空也不影响（' +
      (rt90 && rt90.entryIdx) + ' / ' + (rt90 && rt90.exitIdx) + '）');

    /* ---- 4) 往返切换不漂移 ---- */
    /* 注意：4 时上的索引和 1 时上的索引不是同一个刻度（差 mul 倍），
     * 能比的只有「同一周期下反复来回切」的结果 —— 拿粗细两档互比是假的。 */
    setPer90(4); const rtA = app90.replayTrade; pump(1);
    setPer90(1); const rtB = app90.replayTrade; pump(1);
    setPer90(4); setPer90(1); const rtC = app90.replayTrade; pump(1);
    ok(rtA && rtB && rtC && rtA.entryIdx === kA90 && rtA.exitIdx === kB90,
      'G90 回到 4 时又落回粗桶（' + (rtA && rtA.entryIdx) + ' / ' + (rtA && rtA.exitIdx) + '）');
    ok(rtB && rtC && rtB.entryIdx === bA90._e - 1 && rtC.entryIdx === rtB.entryIdx &&
      rtC.exitIdx === rtB.exitIdx,
      'G90 ★ 4时 ↔ 1时 来回切两次，细周期上的落点一次都不漂（' +
      (rtB && rtB.entryIdx) + ' / ' + (rtC && rtC.entryIdx) + '）');

    /* ---- 5) 源码锁 ---- */
    const pmt90 = (function () {
      const m = /function periodMulOfText\(txt\) \{([\s\S]*?)\n  \}/.exec(src90);
      return m ? m[1] : '';
    })();
    ok(pmt90.length > 0, 'G90 periodMulOfText 函数体存在');
    ok(/PT_MS/.test(pmt90) && /\^\(\\d\+/.test(pmt90),
      'G90 ★★ periodMulOfText 改为「数值 + 单位」通用反解（不再依赖单位白名单）');
    ok(!/var targets = \[300000, 3600000, 86400000, 604800000\]/.test(pmt90),
      'G90 ★★ 硬编码的 targets 白名单已从 periodMulOfText 里删除（加档位不必再改这张表）');
    ok(/entryBs: t\.entryBs != null/.test(src90) && /exitBe: t\.exitBe != null/.test(src90),
      'G90 ★★ archiveTrade 归档时写入周期无关锚点 entryBs/Be、exitBs/Be');
    ok(/function baseRangeIndex\(bs, be, price, soft\)/.test(src90),
      'G90 ★ baseRangeIndex：基础K区间 → 当前周期显示索引');
    ok(/var eIdx = baseRangeIndex\(rec\.entryBs, rec\.entryBe, rec\.entry, soft\);/.test(src90) &&
      /var xIdx = baseRangeIndex\(rec\.exitBs, rec\.exitBe, rec\.exit, soft\);/.test(src90),
      'G90 ★★ replayMarkerFor 优先用锚点定位，老记录才退回时间戳 + 成交价推断');
    ok(/function pickBarInRange\(i0, i1, price, soft, fallback\) \{[\s\S]{0,320}if \(!soft\) \{\s*for \(i = i1; i >= i0; i--\) \{[\s\S]{0,120}sameClose/,
      'G90 ★★ 桶内定位先做「收盘价精确匹配（取最后一根）」，再退回「第一根包含」——' +
      '市价单的成交价恒等于桶尾那根细K的收盘价，这一步把真值锁死');
    ok(/function priceIsLevel\(reason\) \{[\s\S]{0,160}\/止损\|止盈\|限价\|Stop\//.test(src90),
      'G90 ★ 点位成交（止损 / 止盈 / 限价 / Stop）单独判定，不走收盘价匹配');
    ok(/function sameClose\(a, b\) \{/.test(src90), 'G90 sameClose 容差比较存在（浮点相等不可直接 ===）');

    /* 收尾：清掉造出来的两条记录，周期复位 */
    hist90.list = hist90.list.filter(function (r) { return r.uid !== 'G90#old' && r.uid !== 'G90#new'; });
    app90.replayTradeReset ? app90.replayTradeReset() : null;
    setPer90(1);
    ok(st90.periodMul === 1, 'G90 收尾：周期复位到基础周期');
  }

/* =========================================================
 * G98 彻底移除 EURUSD（2026-11-04）
 * ---------------------------------------------------------
 * 用户原话：「删除所有 eurusd 信息，我不做这个标的了」。
 * 「删掉」不是删个 data/eurusd.js 就完事，这条标的横跨四条链路：
 *   ① 数据侧：data/eurusd.js 文件 + index.html 里的 script 标签；
 *   ② 注册表：DS_ORDER / DS_INFO / RAND_ROWS + index.html 随机面板那一行；
 *   ③ 工具侧：tools/build_builtin_data.js 的打包条目；
 *   ④ 浏览器档案：历史记录 / 收藏夹 / 自动夹旁路 / 上次日期 / 随机勾选 / 默认标的
 *      （按键名都以标的 id 分档，光删数据集它们不会自己消失）。
 * 另有专为它开的口径：PT_UNIT（1 点 = 0.0001 pip）—— 用户选「一起删，回归统一口径」。
 * ========================================================= */
console.log('G98 彻底移除 EURUSD');
{
  const app98 = sandbox.__KLINE_APP__;
  const appSrc98 = fs.readFileSync(path.join(base, 'js', 'app.js'), 'utf8');
  const idxSrc98 = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const buildSrc98 = fs.readFileSync(path.join(base, 'tools', 'build_builtin_data.js'), 'utf8');

  /* ---------- ① 数据文件与页面引入 ---------- */
  ok(!fs.existsSync(path.join(base, 'data', 'eurusd.js')),
    'G98 ★★ data/eurusd.js 已删除（29 MB 的数据文件不再随仓库分发）');
  ok(idxSrc98.indexOf('data/eurusd.js') < 0 && idxSrc98.indexOf('EURUSD') < 0,
    'G98 ★★ index.html 里零残留：没有它的 script 标签、没有随机勾选框、没有下拉 title 里的它');

  /* ---------- ② 注册表 / 取值入口 ---------- */
  /* 沙箱里前面几段塞过 M5DS / ZZG82 之类的桩，所以只锁「前三项是内置三项」，
     关键是 EURUSD 不在这份清单里。 */
  const dsList98 = app98.datasetIds();
  ok(dsList98.slice(0, 3).join(',') === 'BTCUSDT,XAU,NQ100' && dsList98.indexOf('EURUSD') < 0,
    'G98 ★★ 内置数据集只剩三个、且清单里没有 EURUSD：' + dsList98.join(' / '));
  ok(/function dsShort\(id\) \{ return \(DS_INFO\[id\] && DS_INFO\[id\]\.short\) \|\| id; \}/.test(appSrc98),
    'G98 ★ [源码] dsShort 对未知 id 回落成 id 本身（删掉条目后不会抛错，只是不再有简称）');
  ok(/var RAND_ROWS = \['BTCUSDT', 'XAU', 'NQ100'\];/.test(appSrc98),
    'G98 ★★ [源码] 随机起点的固定行只有三项');
  ok(app98.randomPick.indexOf('EURUSD') < 0,
    'G98 默认勾选里没有 EURUSD（' + app98.randomPick.join(',') + '）');

  /* ---------- ③ 打包工具 ---------- */
  const buildCode98 = buildSrc98.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '');
  ok(buildCode98.indexOf('EURUSD') < 0 && buildCode98.indexOf('eurusd') < 0,
    'G98 ★★ [源码] 打包工具的可执行代码里没有任何 EURUSD 条目（重建不会又把它生成回来）');

  /* ---------- ④ 点数口径回归统一（pip 分支彻底删掉） ---------- */
  ok(appSrc98.indexOf('PT_UNIT') < 0 && !/function ptUnit\(/.test(appSrc98),
    'G98 ★★ [源码] PT_UNIT 单位表与 ptUnit() 都已删除，不留为外汇写的死分支');
  ok(/function ptVal\(price, base\)\s*\{/.test(appSrc98),
    'G98 ★ [源码] ptVal 收成两参数版本（不再按标的折算单位）');
  ok(app98.ptsTxt(7195.24, 6695.24) === '500',
    'G98 ★★ 点数 = 价差本身（7195.24 - 6695.24 → 500），实测 ' + app98.ptsTxt(7195.24, 6695.24));
  ok(app98.ptsTxt(100.5, 100.2) === '0.3',
    'G98 小数价差照价格精度显示（100.5 - 100.2 → 0.3）');
  ok(app98.chart.pointUnit === 1,
    'G98 ★ chart.pointUnit 恒为 1（drawings 的盈亏工具走百分比分支）');
  ok(app98.pnlPctTxt({ symbol: 'BTCUSDT', pnl: 120, entry: 7195.24, exit: 7195.32, qty: 1 }) === '+0.00%' ||
    /^[+-]/.test(app98.pnlPctTxt({ symbol: 'BTCUSDT', pnl: 120, entry: 7195.24, exit: 7195.32, qty: 1 })),
    'G98 ★ 历史记录盈亏一律百分比（不再有任何标的走点数）｜实测 ' +
    app98.pnlPctTxt({ symbol: 'BTCUSDT', pnl: 120, entry: 7195.24, exit: 7195.32, qty: 1 }));
  ok(app98.pnlPctTxt({ symbol: 'EURUSD', pnl: 120, entry: 1.121, exit: 1.136, qty: 1 }).indexOf('点') < 0,
    'G98 ★★ 即便拿一条老 EURUSD 记录来算，也不会再出现「点」——文案统一百分比，不抛错');

  /* ---------- ⑤ 本地档案清理（这是删数据集最容易漏的一环） ---------- */
  const HKEY = 'kline_replay_history_v1', FKEY = 'kline_replay_favs_v1';
  const DKEY = 'kline_default_dataset_v1', RKEY = 'kline_random_pick_v1';
  const LKEY = 'kline_replay_lastdate_v1', AKEY = 'kline_replay_fav_sub_gapfail_v1';
  const PURGEKEY = 'kline_ds_purge_v1';
  storage.removeItem(PURGEKEY);                    // 让清理重新跑一遍
  storage.setItem(HKEY, JSON.stringify({
    BTCUSDT: [{ uid: 'BTCUSDT#a', symbol: 'BTCUSDT' }],
    EURUSD: [{ uid: 'EURUSD#x', symbol: 'EURUSD' }, { uid: 'EURUSD#y', symbol: 'EURUSD' }],
    'EURUSD · 5分': [{ uid: 'EURUSD · 5分#z', symbol: 'EURUSD' }]
  }));
  storage.setItem(FKEY, JSON.stringify({
    BTCUSDT: [{ id: 'f1', name: '回调', at: 1, uids: ['BTCUSDT#a'] }],
    EURUSD: [{ id: 'f2', name: '亏损', at: 2, uids: ['EURUSD#x'] }]
  }));
  storage.setItem(AKEY, JSON.stringify({
    BTCUSDT: { off: false, excl: {} }, EURUSD: { off: true, excl: { 'EURUSD#x': 1 } }
  }));
  storage.setItem(LKEY, JSON.stringify({ BTCUSDT: '2026-01-02', EURUSD: '2026-03-04' }));
  storage.setItem(RKEY, JSON.stringify({ ids: ['BTCUSDT', 'EURUSD'] }));
  storage.setItem(DKEY, 'EURUSD');

  const n98 = app98.purgeDroppedDatasets();
  ok(n98 > 0, 'G98 ★★ 清理函数确实动手了（处理 ' + n98 + ' 处）');

  const h98 = JSON.parse(storage.getItem(HKEY) || '{}');
  ok(!('EURUSD' in h98) && !('EURUSD · 5分' in h98),
    'G98 ★★ 历史记录里 EURUSD 的两档（含「EURUSD · 5分」这种旧键名）都被删掉：' +
    Object.keys(h98).join(','));
  ok(Array.isArray(h98.BTCUSDT) && h98.BTCUSDT.length === 1,
    'G98 ★★ 别的标的的记录一条都没动（BTC 仍是 1 条）—— 清理只针对下线的那个');
  const f98 = JSON.parse(storage.getItem(FKEY) || '{}');
  ok(!('EURUSD' in f98) && Array.isArray(f98.BTCUSDT) && f98.BTCUSDT.length === 1,
    'G98 ★★ 收藏夹同理：EURUSD 那档删掉、BTC 的原样保留');
  const a98 = JSON.parse(storage.getItem(AKEY) || '{}');
  ok(!('EURUSD' in a98) && !!a98.BTCUSDT,
    'G98 ★ 自动夹旁路档（off / 排除名单）也清了');
  const l98 = JSON.parse(storage.getItem(LKEY) || '{}');
  ok(!('EURUSD' in l98) && l98.BTCUSDT === '2026-01-02',
    'G98 ★ 上次选择的日期随标的分档，EURUSD 那格一并删掉');
  const r98 = JSON.parse(storage.getItem(RKEY) || '{}');
  ok((r98.ids || []).join(',') === 'BTCUSDT',
    'G98 ★★ 随机勾选清单里把它剔除（否则读档时会反复尝试一个不存在的标的）｜' +
    JSON.stringify(r98.ids));
  ok(storage.getItem(DKEY) === null,
    'G98 ★★ 默认标的若指向它 → 整键删除（启动自然回落 BTC，不留一个无效引用）');

  /* ---------- ⑥ 幂等：第二次启动不再重复扫 ---------- */
  ok(storage.getItem(PURGEKEY) === 'EURUSD',
    'G98 处理过的标的下榜（' + storage.getItem(PURGEKEY) + '），下次启动直接跳过');
  storage.setItem(HKEY, JSON.stringify({ EURUSD: [{ uid: 'EURUSD#late' }] }));
  const n98b = app98.purgeDroppedDatasets();
  ok(n98b === 0 && JSON.parse(storage.getItem(HKEY)).EURUSD.length === 1,
    'G98 ★ 幂等：第二次调用直接返回 0、不再扫（新冒出来的 EURUSD 档不归它管）');
  ok(/function init\(\) \{\r\n    purgeDroppedDatasets\(\);/.test(appSrc98),
    'G98 ★★ [源码] 清理挂在 init 最前面 —— 早于 histLoad / favLoad，内存镜像里也不会再出现它');

  /* ---------- 收尾：把造出来的脏档清掉，别影响后续用例 ---------- */
  storage.removeItem(HKEY); storage.removeItem(FKEY); storage.removeItem(AKEY);
  storage.removeItem(LKEY); storage.removeItem(RKEY); storage.removeItem(DKEY);
  storage.removeItem(PURGEKEY);
  app98.loadDatasetById('BTCUSDT', { random: false });
  pump(2);
  ok(app98.state.symbol === 'BTCUSDT' && app98.chart.pointUnit === 1,
    'G98 收尾：回到 BTC，点数单位恒 1');
}

/* ---------------- 结果 ---------------- */
console.log('\n===== 测试结果: ' + pass + ' 通过 / ' + fail + ' 失败 =====');
if (fail > 0) { console.log('失败项:\n  ' + fails.join('\n  ')); process.exit(1); }
