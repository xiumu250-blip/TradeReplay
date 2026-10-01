/* =========================================================
 * app.js —— 主程序：回放控制、图表交互、面板渲染
 *  · 回放栏在图表上方：随机起点 / 起始日期
 *  · 右键菜单两项随价格位置动态变化
 *  · 画线：单击定起点、再单击结束（斐波扩展三点）
 *  · 历史成交记录持久化 + 详情弹窗（K线波段 + 备注）
 *  · 快捷键可自定义并持久化
 * ========================================================= */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var FONT = '-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';

  var state = {
    data: [], rawData: [], symbol: 'default',
    idx: 0, startIdx: 60,
    fullData: [],                 // 当前周期的自然对齐完整缓存（含每根 _s/_e 基础区间元数据）
    basePos: 61,                  // 回放呈现位置：已消费的基础K线根数（跨周期不漂移）
    startBase: 61,                // 回放起点：复位时回到的基础K线根数（周期无关）
    capIdx: -1,                   // 当前处于"未走完周期"的显示索引（K线仅按已播放基础K合成），-1=无
    capPristine: null,            // 该索引的完整闭合K线（用于走完后恢复）
    /* 2026-09-24 六次调整：自动播放功能整体删除 —— playing / speed（10x 倍速）/
     * baseInterval（播放间隔）三个字段随 play / pause / togglePlay 一并移除，
     * 帧循环里再没有任何自动推进分支，回放只能逐根前进（空格 = 下一根）。 */
    periodMul: 1,                                  // 周期聚合倍数（合并几根基础K线）
    baseKInterval: 3600000,                        // 基础K线周期(ms)
    follow: true,                                  // 向前步进时隐式跟随（手动平移后暂停跟随）
    sessions: null,               // 跳空分日扫描结果（mode / times / timesAll / gapMs / count），见 loadData
    datasetId: null,              // 当前标的内置数据集 id（BTCUSDT / XAU）；CSV / 示例数据为 null
    tool: 'select',
    /* 日期跳转后的可看范围模式（2026-09-24）：
     *   'prev2' = 与「随机起点」一致，只看回放起点所在交易日 + 前两个交易日；
     *   'all'   = 不限制，该日期之前与之后的全部 K 线都可查看。
     * 只影响「显示范围」，不改动回放起点本身（进度条 / 撮合 / 盈亏照旧）。
     * ★ 「生效中」的值：只有「选择日期跳转」（dateStart）与复位路径会改写它 ——
     *   随机起点、切周期、换数据集都不会拿日历里的选项去改它。
     * 初始 / 复位后恒为 'prev2'（受限）：页面刚打开、换数据集、点随机起点时都还没有
     * 「日期跳转」这个动作，保持看不到未来行情更稳妥；只有用户真去选日期才按 dayScopeNext 落地。 */
    dayScope: 'prev2',
    /* 日历里选中的「下一次日期跳转用」的值（2026-09-24 二次改版；2026-09-25 默认值 prev2 → all）：
     * 点「两日 / 全部」只改这个值 + 刷新按钮态，**不碰当前图表**；
     * 真正落地发生在下一次 dateStart 里（state.dayScope = state.dayScopeNext）。
     * ★ 默认 'all'（用户定稿：「选择日期进行跳转时」默认就是「全部」）——
     *   否则每次跳转前都要先在日历里手动点一下「全部」才不被限制。 */
    dayScopeNext: 'all',
    calDate: null,                                // 日历当前选中的日期文本（YYYY-MM-DD）
    side: 'buy', orderType: 'market',
    snapEvery: 1,
    snapCursor: true                            // 光标横向吸附到K线中央（默认开启）
  };

  var chart, engine, drawings, host, canvas;
  var snapshots = {};
  /* 快照键序（递增数组）+ 保留上限（2026-09-23）
   * 旧实现里 snapshots 是个无上界的普通对象：正向播放只写不删，长会话会攒下成千上万个
   * engine 全量 JSON 快照（成交越多单份越大），堆里动辄几百 MB，GC 一启动主线程整块卡住
   * （表现为播放卡顿、十字光标跟不上鼠标）。这里：
   *   ① 用递增数组 snapKeys 维护键序，restoreTo 二分/前扫即可，不再每次 Object.keys().sort()；
   *   ② 超过 SNAP_MAX 就淘汰**最旧**的快照——回放只能往回退到还留着的最早快照，
   *      更早的位置退回「无快照 → 回到回放起点」这条既有分支，语义不变。 */
  var SNAP_MAX = 1200, snapKeys = [];
  function resetSnapshots() { snapshots = {}; snapKeys = []; }
  var needsRender = true, uiDirty = true, structureDirty = true, historyDirty = true;
  var drag = null, toastTimer = null;
  var hoverOverlay = null;   // 悬停中的挂单/持仓线（用于开仓线提示文案）
  var ctxPrice = null;       // 右键菜单对应的价格
  var pending = null;        // 画线待确认状态 {type, pts:[{i,p}], cur:{i,p}}
  var drawArm = null;        // 当前按下的画线手势 {need, isText, prev, downAt} —— 点击提交 / 移出取消
  var lastMouse = null;      // 最近一次光标位置（供 mouseup 取落点，兼容不带坐标的场景）
  var lastMoveEvt = null;    // 最近一次 mousemove 的原始坐标 {clientX,clientY}
                             // —— 供「拖动中按下/松开 Shift」时重放一次移动，
                             //    使水平约束无需再挪动鼠标即可立即生效/解除
  var CLICK_TOL = 6;         // 像素阈值：按下→松开位移小于此值视为一次「点击」（提交一个锚点），否则视为按住拖动（不提交）
  var shiftHeld = false;     // Shift 键是否按住：线段/趋势线/射线锁定水平

  // 受 Shift 水平锁定的画线类型
  function isHorizType(t) { return t === 'segment' || t === 'trend' || t === 'ray'; }
  // 蘑菇箭头（单锚点图标）：锚点吸附K线中央竖轴，拖动/移动时同样须取整到最近K线中心
  function isArrowType(t) { return t === 'arrowup' || t === 'arrowdown'; }
  /* 「锁定 K 线中心」的图形类型（2026-09-20 需求扩展）：
   * 这些类型的锚点索引**永远只能是整数** —— 也就是只能落在某根 K 线的竖直中心轴线上，
   * 不会停在两根 K 线之间。约束贯穿图形的整个生命周期，而不只是首次落点：
   *   ① 首次绘制（drawPointAt / onToolUp）：Math.round(chart.idxAt(x))；
   *   ② 二次交互 · 拖端点（drag.mode='handle'）：被拖端索引取整；
   *   ③ 二次交互 · 拖本体（drag.mode='body'）：位移量取整到「整数根 K 线」，
   *      两端始终保持创建时的整数间距 ⇒ 平移后依旧双双压在 K 线中心；
   *   ④ 十字光标：拖动这类图形时 x 强制吸附 K 线中央竖轴，
   *      避免出现「图形锁了、光标没锁」的视觉错位。
   * —— 蘑菇箭头（单锚点）与 线段 segment 属于此类；
   *    射线 / 测量 / 斐波 / 矩形仍保留「弱磁吸 + 自由定位」，如需扩投只需加进这里。 */
  /* 2026-09-20 晚：二次交互的「锁定 K 线中心」机制整体撤销（用户要求）——
   * 线段 / 箭头拖端点、整体平移一律**自由拖动**（索引可为小数），松手不再吸附回
   * K 线中心，吸附提示线（chart.snapHintX）一并删除。保留的规则只剩：
   *   · **首次落点**仍取整到 K 线中央竖轴（画线确认那一刻）；
   *   · 未拖动时十字光标横向吸附（与画线无关，恒开启）；
   *   · 弱磁吸（7px 内吸附 OHLC）对所有工具照常生效。 */
  var fibEditing = null;     // 正在编辑比例的斐波画线对象

  /* ================= 工具 ================= */
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function d() { return chart ? chart.priceDigits : 2; }
  function fmt(n) { return (n == null || !isFinite(n)) ? '--' : Number(n).toFixed(d()); }
  /* 金额格式化 sgn() 已随「盈亏只显示百分比」一并删除（2026-09-20 需求）。
   * 需要带符号的数值文本时一律走下面的 pctTxtOf() —— 保留一个「带正负号的金额函数」
   * 只会给日后误用留口子，与需求直接冲突。 */
  function pnlCls(n) { return n >= 0 ? 'pnl-up' : 'pnl-down'; }
  /* ---- 盈亏百分比：全应用唯一口径（2026-09-20 需求） ----
   * 需求：各处的盈亏信息**只显示百分比、不显示具体金额**，且在不同列表之间必须一致。
   * 公式：盈亏 ÷ 持仓名义价值（|entry| × |qty|）× 100 —— 多空统一取绝对值，
   *       所以「做多 +20 / 做空 -20」在同一名义价值下得到同样的百分比量级。
   * 历史列表卡片、收藏夹成员行、移出确认框、图表上的持仓浮动盈亏**全部**走这几个函数，
   * 任意一处改了公式，别处立刻跟着变，不存在两套算法漂移的可能。
   * 旧记录缺 entry / qty（名义价值无法计算）时返回 null → 调用方**留空占位**，
   * 既不退回显示金额，也不伪造 0.00%。 */
  function pctOf(pnl, entry, qty) {
    if (typeof pnl !== 'number' || !isFinite(pnl)) return null;
    var base = Math.abs(Number(entry)) * Math.abs(Number(qty));
    if (!(base > 0)) return null;
    return pnl / base * 100;
  }
  /* 百分比文本：带符号 + 固定两位小数（如 +12.34% / -5.60%）；无法计算时返回空串 */
  function pctTxtOf(pnl, entry, qty) {
    var v = pctOf(pnl, entry, qty);
    return v == null ? '' : (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
  }
  /* 历史记录版（列表 / 收藏夹 / 确认框共用同一个入参结构） */
  function pnlPctTxt(rec) { return rec ? pctTxtOf(rec.pnl, rec.entry, rec.qty) : ''; }
  function fmtTime(t) {
    if (!t) return '--';
    var x = new Date(t), p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return (x.getMonth() + 1) + '-' + p(x.getDate()) + ' ' + p(x.getHours()) + ':' + p(x.getMinutes());
  }
  function fmtFull(t) {
    if (!t) return '--';
    var x = new Date(t), p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate()) + ' ' + p(x.getHours()) + ':' + p(x.getMinutes());
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function requestRender() { needsRender = true; }
  function markStructure() {
    structureDirty = true; uiDirty = true;
    histSync();
  }
  function toast(msg, type) {
    var el = $('toast');
    el.textContent = msg;
    el.className = 'toast on' + (type ? ' ' + type : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = 'toast'; }, 2200);
  }

  /* ================= 初始化 ================= */
  function init() {
    canvas = $('chart');
    host = $('canvasHost');
    chart = new KLineChart(canvas);
    drawings = new Drawings();
    engine = new TradingEngine({ onChange: function () { markStructure(); } });

    chart.drawingsRender = function (ctx, c) {
      drawings.render(ctx, c);
      /* 隐藏态（Tab 切换）下连「绘制中的预览」也不画 —— 既然是「隐藏全部画线」，
       * 半成品预览同样属于画线内容；见 onDown 里的自动恢复，正常不会走到这里。 */
      if (drawings.hidden) return;
      var pv = previewItem();
      if (pv) drawings.drawItem(ctx, c, pv, false, true);
    };
    chart.overlaysRender = drawOverlays;

    chart.resize();
    keysLoad();
    bindTopbar();
    bindToolbar();
    bindReplay();
    bindPanels();
    bindChart();
    bindContextMenu();
    bindHist();
    bindHistWipe();
    bindFibModal();
    bindKeyModal();
    bindKeys();
    bindMouseSideButton();   // 鼠标侧前键 = 测量（2026-09-30 四次调整，替代收不到事件的 Fn）
    bindFavPanel();          // 收藏夹：新建 / 重命名 / 删除（2026-09-20 取代「统计」页）

    // 同步已保存的画线工具配置到 UI（颜色 / 线型）
    setTool('select');

    window.addEventListener('resize', function () { chart.resize(); requestRender(); });
    document.addEventListener('fullscreenchange', afterLayoutChange);
    document.addEventListener('webkitfullscreenchange', afterLayoutChange);

    /* 调试 / 自动化测试用的只读句柄（不影响正常功能） */
    window.__KLINE_APP__ = {
      get state() { return state; },
      get chart() { return chart; },
      get drawings() { return drawings; },
      get engine() { return engine; },
      get pending() { return pending; },
      get replayTrade() { return replayTrade; },
      get hist() { return hist; },
      renderHistory: function () { return renderHistory(); },
      /* 回放快照（2026-09-23 起限量保留，见 SNAP_MAX） */
      get snapKeys() { return snapKeys.slice(); },
      get snapMax() { return SNAP_MAX; },
      jumpToTrade: function (uid) { return jumpToTradeByUid(uid); },
      /* 回放定位（2026-09-24 起对外唯一入口）：顶部进度滑块与自动播放都已移除，
       * 界面上的回放位置只能靠 空格 / 随机起点 / 起始日期 / 点历史记录 改变；
       * 本句柄保留 seek()，供自动化验证与调试直接定位（正/反向均可，反向走快照回滚）。 */
      seek: function (i) { return seek(i); },
      /* 回到回放起点：⏮ 按钮（五次调整）与 ▶ 自动播放（六次调整）都已从界面删除，
       * 本句柄保留同一动作（内部就是 ⏮ 按钮原先直接绑定的 resetReplay），
       * 供调试 / 自动化复用。 */
      reset: function () { return resetReplay(); },
      /* 删除能力（2026-09-17 开放：用户本人显式撤销了 2026-09-14 的禁删规则）：
       * deleteHist(uid) 删单条（直接执行，无二次确认）；
       * requestDeleteAllHist() 一键批量删除的界面入口（先弹确认，确认后才落盘）；
       * deleteAllHist() 一键批量删除的「已确认」执行体（自动跳过星标 / 备注记录）；
       * undoHistDelete() 撤销上一批。 */
      deleteHist: function (uid) { return deleteHist(uid); },
      requestDeleteAllHist: function () { return openHistWipeConfirm(); },
      deleteAllHist: function () { return deleteAllHist(); },
      undoHistDelete: function () { return undoHistDelete(); },
      get histTrash() { return histTrash; },
      histDeletePolicy: HIST_DELETE_POLICY,
      /* 保护判定：已归入收藏夹（带星标）/ 已写备注的记录在一键删除时自动跳过并保留 */
      histProtected: function (rec) { return histProtected(rec); },
      histDeletableCount: function () { return histDeletableItems().length; },
      get histWipeOpen() { var m = $('histWipeModal'); return !!(m && !m.hidden); },
      /* 星标已改为收藏夹的派生指示（2026-09-20），原来的 toggleHistFav 手动收藏句柄随之删除 */
      openNoteEditor: function (uid) { return openNoteEditor(uid); },
      closeNoteEditor: function () { return closeNoteEditor(); },
      saveHistNote: function () { return saveHistNote(); },
      setNoteDraft: function (t) { noteDraft = String(t == null ? '' : t); },
      /* 收藏夹（2026-09-20 取代原「统计」页）：供控制台 / 自动化验证使用 */
      get fav() { return fav; },
      get favDirty() { return favDirty; },
      favLoad: function () { return favLoad(); },
      favFolders: function () { return fav.folders; },
      favMembers: function (id) { return favMembers(favFind(id)); },
      favFoldersOf: function (uid) { return favFoldersOf(uid); },
      createFav: function (name, uid) { return createFav(name, uid); },
      renameFav: function (id, name) { return renameFav(id, name); },
      requestDeleteFav: function (id) { return openFavDelConfirm(id); },
      deleteFav: function (id) { return deleteFav(id); },
      toggleFavMember: function (fid, uid) { return toggleFavMember(fid, uid); },
      renderFavList: function () { return renderFavList(); },
      openFavModal: function (mode, id, uid) { return openFavModal(mode, id, uid); },
      saveFavModal: function () { return saveFavModal(); },
      closeFavModal: function () { return closeFavModal(); },
      get favModalOpen() { var m = $('favModal'); return !!(m && !m.hidden); },
      get favDelOpen() { var m = $('favDelModal'); return !!(m && !m.hidden); },
      /* 移出成员的二次确认（2026-09-20） */
      requestRemoveFavMember: function (fid, uid) { return openFavRmConfirm(fid, uid); },
      confirmRemoveFavMember: function () { return confirmFavRm(); },
      closeRemoveFavMember: function () { return closeFavRmConfirm(); },
      get favRmOpen() { var m = $('favRmModal'); return !!(m && !m.hidden); },
      /* 星标（2026-09-20 改为收藏夹的派生指示，不再是可点收藏按钮） */
      isFavMember: function (uid) { return isFavMember(uid); },
      syncHistStarFields: function () { return syncHistStarFields(); },
      /* 收藏夹里的备注：就地编辑（2026-09-22 起取消只读展开/收起，打开即编辑） */
      openFavNoteEditor: function (uid) { return openFavNoteEditor(uid); },
      closeFavNoteEditor: function () { return closeFavNoteEditor(); },
      saveFavNote: function () { return flushFavNote(false); },
      closeFavNoteEditorAndSave: function () { return flushFavNoteClose(); },
      setFavNoteDraft: function (t) { favNoteDraft = String(t == null ? '' : t); },
      get favNoteUid() { return favNoteUid; },
      /* 点成员 = 定位 + 打开备注编辑器（2026-09-22 交互改版） */
      expandFavNoteOnJump: function (uid) { return expandFavNoteOnJump(uid); },
      /* 盈亏百分比（2026-09-20 统一口径：列出不再显示金额） */
      pnlPctOf: function (rec) { return rec ? pctOf(rec.pnl, rec.entry, rec.qty) : null; },
      pnlPctTxt: function (rec) { return pnlPctTxt(rec); },
      /* 日交易记录区域的收起 / 展开（2026-09-20；键 = 训练日期，如 '2026-09-20'） */
      toggleHistDay: function (key) { return toggleHistDay(key); },
      collapsedHistDays: function () {
        var out = [];
        for (var k in histDayCollapsed) if (histDayCollapsed[k]) out.push(k);
        return out;
      },
      openHistMenu: function (x, y, uid, fromFav) { return openHistMenu(x, y, uid, fromFav); },
      closeHistMenu: function () { return closeHistMenu(); },
      toggleHistFavPanel: function () { return toggleHistFavMenuPanel(); },
      renderHistFavMenu: function (uid) { return renderHistFavMenu(uid); },
      followLatest: function (i) { return followLatest(i); },
      /* 默认数据（2026-09-19）：入口在顶栏「标的」控件旁的「设为默认」按钮，
       * 不再有启动弹窗；这里放出的句柄供控制台 / 自动化使用。 */
      setDefaultDataset: function (id) { return setDefaultDataset(id); },
      syncDefaultBtn: function () { return syncDefaultBtn(); },
      defaultDatasetId: function () { return rememberedDataset(); },
      currentDatasetId: function () { return state.datasetId || null; },
      loadDatasetById: function (id, opts) { return loadDatasetById(id, opts); },
      datasetIds: function () { return datasetIds(); },
      loadSample: function (force) { return loadSample(force); },
      /* 起始日期（2026-09-24 三次调整：原生日期框 + 两个范围选项）：
       * calSetNext 只改「下次日期跳转用」的值、不碰图表；
       * calPick = 选某一天，是范围模式唯一会落地到图表的入口（等价于原生控件的 change）。 */
      get dayScope() { return state.dayScope; },
      get dayScopeNext() { return state.dayScopeNext; },
      get calDate() { return state.calDate; },
      calRange: function () {
        var di = $('inpDate');
        return { min: di ? (di.min || null) : null, max: di ? (di.max || null) : null };
      },
      calSetNext: function (v) { return setDayScopeNext(v); },
      calPick: function (d) { return calPick(d); }
    };

    /* 删除策略公示（控制台可见）：历史记录可自由删除 —— 用户本人于 2026-09-17 显式撤销了
     * 2026-09-14 设定的禁删规则。删除会立即写入 localStorage，无云端备份、不可找回。 */
    try { console.log('[历史记录删除策略] ' + HIST_DELETE_POLICY.note); } catch (e) { }

    loadSample();                     // 直接载入「默认数据」（首次为 BTC），**不弹任何窗口**
    syncDefaultBtn();                 // 同步顶栏「设为默认」按钮的状态
    requestAnimationFrame(frame);
  }

  /* ================= 数据载入 ================= */
  /* 将内置数据集的 [t,o,h,l,c,v] 数组统一转换为对象行 */
  function normalizeRows(rows) {
    if (!rows || !rows.length) return rows;
    if (Array.isArray(rows[0])) {
      var out = new Array(rows.length);
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        out[i] = { t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: r[5], i: i };
      }
      return out;
    }
    return rows;
  }
  /* =========================================================
   * 周期合成（自然边界对齐）与「未走完周期」实时封顶
   *  - fullData：当前周期自然对齐完整缓存，每根带 _s/_e（覆盖的基础K索引区间，_e 开区间）
   *  - basePos ：回放已播放的基础K根数（周期无关的“时钟”）
   *  - 播放位置每到达一个周期桶的完整结束（arriveBase）才会把该桶当完整K线撮合；
   *    若当前前沿落在桶内部（basePos < _e），该桶以“仅含已播放基础K”的实时形态显示，
   *    绝不提前显示完整闭合K线（符合 1时/1日/1周 自然边界 + 实时合成需求）。
   * ========================================================= */
  /* 显示K索引 → 该K完整闭合结束时的“已播放基础K根数”（到达即整根走完） */
  function arriveBase(displayIdx) {
    var fd = state.fullData;
    if (!fd || !fd.length) return state.basePos;
    var k = Math.max(0, Math.min(Math.round(displayIdx || 0), fd.length - 1));
    return Math.min(state.rawData.length, fd[k]._e);
  }
  /* 基础K序号 → 当前周期中所在桶的显示索引（二分） */
  function bucketIndexOf(baseIdx) {
    var fd = state.fullData, N = state.rawData.length;
    if (!fd || !fd.length) return 0;
    var x = Math.max(0, Math.min(baseIdx | 0, N - 1));
    var lo = 0, hi = fd.length - 1, ans = 0;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (fd[mid]._e > x) { ans = mid; hi = mid - 1; }
      else lo = mid + 1;
    }
    return ans;
  }
  /* 已播放基础根数 → 当前前沿显示索引（包含“最后已播放基础K”的周期桶） */
  function displayIndexFor(basePos) {
    var N = state.rawData.length || 1;
    var bp = Math.max(1, Math.min(basePos | 0, N));
    return bucketIndexOf(bp - 1);
  }

  /* ---------- 画线锚点的周期无关坐标（bi = 基础K索引，rawData 空间） ----------
   * 锚点显示索引 p.i 随周期变化，换算必须可逆，否则「5分→1时→5分」后位置漂移：
   * 桶内小数偏移按该桶覆盖的基础K区间宽度比例折算，保证双向换算精确互逆。 */
  /* 指定周期空间的显示索引 → 基础K索引（fd/mul 为参数版，供旧周期换算复用） */
  function anchorBaseIndexIn(fd, mul, di) {
    if (!fd || !fd.length) return di;
    if (!mul || mul <= 1) return di;                        // 基础周期：显示索引即基础K索引
    var k = Math.floor(di);
    if (k < 0) {                                            // 左侧越界：按周期宽外推（保持相对位置）
      var s0 = (fd[0]._s != null) ? fd[0]._s : 0;
      return s0 + di * mul;
    }
    if (k >= fd.length) {                                   // 右侧越界（回放空白区）：从末桶起点外推
      var ls = (fd[fd.length - 1]._s != null) ? fd[fd.length - 1]._s : (fd.length - 1) * mul;
      return ls + (di - (fd.length - 1)) * mul;
    }
    var b = fd[k];
    var s = (b._s != null) ? b._s : k * mul;
    var w = (b._e != null && b._e > b._s) ? (b._e - b._s) : mul;
    return s + (di - k) * w;                                // 桶内小数偏移 → 基础K坐标
  }
  /* 当前周期空间的显示索引 → 基础K索引 */
  function anchorBaseIndex(di) {
    return anchorBaseIndexIn(state.fullData, state.periodMul, di);
  }
  /* 基础K索引 → 当前周期显示索引（anchorBaseIndexIn 的精确逆变换） */
  function anchorDisplayIndex(bi) {
    var fd = state.fullData, mul = state.periodMul;
    if (!fd || !fd.length) return bi;
    if (!mul || mul <= 1) return bi;
    var N = state.rawData ? state.rawData.length : 0;
    if (bi < 0) return bi / mul;                            // 左侧越界外推的逆变换
    if (bi >= N) {                                          // 右侧越界外推的逆变换
      var ls = (fd[fd.length - 1]._s != null) ? fd[fd.length - 1]._s : (fd.length - 1) * mul;
      return (fd.length - 1) + (bi - ls) / mul;
    }
    var k = bucketIndexOf(bi);
    var b = fd[k];
    var s = (b._s != null) ? b._s : k * mul;
    var w = (b._e != null && b._e > b._s) ? (b._e - b._s) : mul;
    return k + (bi - s) / w;                                // 恢复桶内相对偏移（低周期下精确落回原位）
  }
  /* 锚点位移后同步规范坐标：p.i 在当前周期空间变化 → 重算 bi */
  function syncAnchorBi(p) {
    if (p && p.i != null) p.bi = anchorBaseIndex(p.i);
    return p;
  }

  /* ---------- 视口中心（切周期时保持视图位置，2026-09-24 修复） ----------
   * 需求：切换K线周期后，视口中心必须停在**切换前那个日期/时间**上。
   * 旧实现切周期末尾用 chart.scrollToIndex(state.idx, 0.18) 定位 —— 那是按「根数」定位：
   * 把回放点钉在视口 82% 处、左边固定留 0.82×可见根数 根。而新周期的一根 = 旧的 mul 根，
   * 同样「0.82 屏的根数」在时间上被拉长 mul 倍 ⇒ 中心时间整体向左倒退
   * （5分 → 1日 退约 0.32×可见根数×288 根基础K；当回放点本身靠前时 offset 变负，
   * 数据开头那几根直接落到视口正中，看起来就是「中心跳到第一根K线」）。
   * 修法：切前把视口中心记成**周期无关的基础K坐标**（含小数，见 anchorBaseIndexIn），
   * 重建新周期后把它放回视口正中 —— 中心时间因此逐位相同。 */
  /* 当前视口中心（左边缘 + 半屏）对应的基础K坐标，fd/mul 为参数版以便用旧周期调用 */
  function viewCenterBase(fd, mul) {
    return anchorBaseIndexIn(fd, mul, chart.offset + chart.visibleCount() / 2);
  }
  /* 把某个基础K坐标放回视口正中（重建周期后调用；约束仍走软口径，不往右推视口） */
  function restoreViewCenter(centerBase) {
    if (!state.data.length || !isFinite(centerBase)) return;
    chart.offset = anchorDisplayIndex(centerBase) - chart.visibleCount() / 2;
    chart.clampOffset();
  }
  /* 用基础K实时合成“未走完”周期K线（覆盖 [_s, bp) 已播放部分，bp < _e） */
  function buildPartialBar(k, bp) {
    var fd = state.fullData, raw = state.rawData, base = fd[k];
    var s = base._s, e = Math.min(bp, base._e);
    var o = raw[s].o, h = -Infinity, l = Infinity, c = 0, v = 0;
    for (var j = s; j < e; j++) {
      var b = raw[j];
      if (b.h > h) h = b.h;
      if (b.l < l) l = b.l;
      c = b.c; v += b.v || 0;
    }
    if (h === -Infinity) h = o;
    if (l === Infinity) l = o;
    /* d / ds 必须跟着带上：前沿那根实时合成的桶同样要有交易日标记，
     * 否则它恰好是交易日首根时，图表日期分割线 / 可查看范围下限会读不到 d 而退化成自然日口径。 */
    return { t: base.t, o: o, h: h, l: l, c: c, v: v, _s: s, _e: e, _bk: base._bk, _full: false, i: k,
      d: base.d, ds: base.ds };
  }
  /* 前沿封顶：idx 所在周期桶若“未走完”→ state.data[idx] 换成实时合成K线；
     已走完 → 还原成完整闭合K线（capPristine）。state.data 与 chart 共享同一数组。 */
  function syncFrontierCap() {
    var fd = state.fullData, bp = state.basePos, k = state.idx, partial;
    if (state.capIdx >= 0 && state.capIdx !== k) {        // 前沿已移动，先清理旧封顶
      state.data[state.capIdx] = state.capPristine;
      state.capIdx = -1; state.capPristine = null;
    }
    partial = state.periodMul > 1 && bp < fd[k]._e;       // 位于桶内部 = 该周期尚未走完
    if (partial) {
      if (state.capIdx !== k) { state.capIdx = k; state.capPristine = fd[k]; }
      state.data[k] = buildPartialBar(k, bp);
    } else if (state.capIdx >= 0) {                       // 同一位置但已走完 → 还原闭合K线
      state.data[k] = state.capPristine;
      state.capIdx = -1; state.capPristine = null;
    }
  }
  /* 由 basePos 推导 idx / startIdx（起点镜像）并应用前沿封顶 */
  function applyCapAtCurrent() {
    state.basePos = Math.max(1, Math.min(state.basePos, state.rawData.length));
    state.idx = displayIndexFor(state.basePos);
    state.startIdx = displayIndexFor(state.startBase);
    syncFrontierCap();
  }
  /* 重建当前周期的自然对齐缓存与显示数据；返回是否成功（不足 2 根返回 false） */
  function rebuildDisplay() {
    var rows = state.rawData;
    if (!rows || rows.length < 2) return false;
    var spec = DataUtil.specOf(state.periodMul, state.baseKInterval);
    var fd = DataUtil.aggNatural(rows, spec);
    if (!fd || fd.length < 2) {
      toast('聚合后不足 2 根K线，请减小合并根数', 'err');
      return false;
    }
    state.fullData = fd;
    state.data = fd.slice();          // 与 chart 共享同一数组（后续封顶只替换数据入口）
    state.capIdx = -1;
    state.capPristine = null;
    state.snapEvery = fd.length > 20000 ? 10 : 1;
    return true;
  }
  function resetEngineKeepFee() {
    var f = engine.feePerLot;
    engine.reset(); engine.feePerLot = f;
    histCursor = 0;                  // 引擎清空 → 归档游标同步回到 0
  }

  /* 原始数据载入（会重置周期为 1） */
  function loadData(rows, label) {
    rows = normalizeRows(rows);
    if (!rows || rows.length < 2) { toast('数据不足，至少需要 2 根K线', 'err'); return; }
    state.rawData = rows;
    state.symbol = label || 'default';
    state.periodMul = 1;
    state.baseKInterval = medianInterval(rows);
    /* 跳空分日（2026-09-19）：以**跳空（gap）发生的时刻**划定每个交易日的边界，取代本地 00:00。
     * 扫描是数据驱动的（不同标的的日界时刻不同，且随夏令时漂移），结果写回每根 K 线的 d / ds，
     * 后续所有「按日」环节（日线聚合、日期分割线、日期标注、可查看范围下限、起始日期跳转）
     * 都读这一份标记。7×24 无跳空的数据（BTC）自动退回自然日。 */
    state.sessions = DataUtil.markSessions(rows);
    pending = null; drawArm = null;
    buildPeriodOptions();
    if (!rebuildDisplay()) { toast('数据不足，至少需要 2 根K线', 'err'); return; }
    state.startBase = Math.min(61, Math.max(1, rows.length - 1));   // 默认起点（保留可前进空间）
    state.basePos = state.startBase;
    applyCapAtCurrent();              // idx / startIdx 就绪（mul=1 无封顶）
    chart.setData(state.data);
    chart.limitAnchor = state.startIdx;   // 可查看下限锚定回放起点（见 syncChart 注释）
    chart.resetPriceZoom();
    chart.resize();
    resetEngineKeepFee();
    snapshots = {}; snapKeys = [];
    engine.setBar(state.data[state.idx], state.idx);
    snapshots[state.idx] = engine.snapshot(); snapKeys.push(state.idx);
    /* 2026-09-24：顶部回放进度滑块（#progress）已整根移除 —— 原来在这里写
       pg.min/max/value，现在回放位置只对外体现为图表前沿与左上角时间标签。 */
    chart.fitRange(140);
    if (state.follow) chart.scrollToIndex(state.idx, 0.18);
    updateDataInfo();
    markStructure(); requestRender();
    histLoad();
    favLoad();                       // 收藏夹与历史记录一样按标的各自存档（见「收藏夹」段）
    replayTrade = null;              // 换数据集时清空复盘标记
    resetDayScope();                 // 换数据集：生效态复位为受限、选项复位为默认「全部」
  }

  /* 切换周期：basePos（已播放基础K根数）周期无关，直接换算显示索引并实时封顶；
     画线锚点按"基础K区间"平移（规范坐标 bi），原始数据保留可切回。

     交易状态保留（任意时刻自由切换，不再弹确认框）：
       切换前对引擎做一次「完整状态快照」（含 orders/positions/fills/trades/equity/realized
       及 currentIndex），切后原样 restore —— 不重放撮合、不重置盈亏、不丢任何挂单/持仓/历史成交。
       浮动盈亏由 setBar(state.data[idx], idx) 立即重算（沿用 currentBar 价格，不重新撮合）。 */
  function switchPeriod(mul) {
    if (!state.rawData.length) return;
    mul = clamp(Math.round(mul) || 1, 1, 100000);
    if (mul === state.periodMul) return;

    var prevMul = state.periodMul;
    var oldFull = state.fullData;          // 画线锚点换算基准（旧周期完整缓存）
    /* 0) 切前记下两件「视口状态」：用户当前的横向缩放（每根像素宽）与**视口中心的时间位置**
     *    （周期无关的基础K坐标）。chart.setData() 会把 cw 重置为 9、offset 归零，
     *    若不在切后还原，切周期就等于「缩放被重置 + 视图位置被按根数重算」——
     *    后者正是「中心跳到第一根K线」的根因（见 viewCenterBase 注释）。 */
    var prevCw = chart.cw;
    var centerBase = viewCenterBase(oldFull, prevMul);
    /* 1) 切前保存引擎完整状态（含 orders/positions/fills/trades/equity/realized/currentIndex） */
    var engineSnap = engine.snapshot();
    state.periodMul = mul;
    if (!rebuildDisplay()) {               // 新周期聚合后根数不足 → 回滚
      state.periodMul = prevMul;
      rebuildDisplay();
      applyCapAtCurrent();
      syncChart();                     // 内含 applyDayScope：前沿按当前范围模式收回
      chart.cw = prevCw;               // 回滚路径同样保住缩放
      restoreViewCenter(centerBase);
      syncPeriodInputs();
      return;
    }
    /* 保持当前位置（basePos 不变）：换算显示索引；若起点/当前位置落在"未走完"桶则实时封顶 */
    applyCapAtCurrent();
    remapDrawings(oldFull, prevMul);
    chart.setData(state.data);
    chart.cw = prevCw;                     // 保住用户的横向缩放（setData 会重置为 9）
    chart.resetPriceZoom();
    chart.resize();
    /* 2) 原样恢复引擎状态：所有挂单/持仓/历史成交/盈亏全部保留，不重放撮合 */
    engine.restore(engineSnap);
    /* 2.5) 把引擎内部的**显示索引**换算到新周期（2026-09-23，见 remapEngineIndices 注释）。
     *      少了这一步，切到 1 时后开/平仓箭头与开平仓连线会按旧的 5 分索引去定位，
     *      整段交易路径画到毫不相干的 K 线上（用户报的「点击历史记录回放时路径也会错乱」）。 */
    remapEngineIndices(oldFull, prevMul);
    /* 2.6) 复盘路径（回看模式下的交易路径 + 高亮标记）同样按新周期重算 —— 见 remapReplayTrade
     *      注释。少了这一步，replayTrade 会继续用旧周期的显示索引定位：切到更细周期整段路径
     *      塌到很早位置、切到更粗周期索引越界 → 路径与高亮标记**整体消失**。 */
    remapReplayTrade(oldFull, prevMul);
    /* 3) 重建回放快照：旧显示索引已失效，从当前位置起重新累积（用新周期 currentBar 驱动浮动盈亏） */
    snapshots = {}; snapKeys = [];
    if (state.data.length) {
      engine.setBar(state.data[state.idx], state.idx);
      snapshots[state.idx] = engine.snapshot(); snapKeys.push(state.idx);
    }
    /* 2026-09-24：顶部进度滑块已移除（原来在此同步 pg.min/max/value） */
    /* 回放前沿与视口定位：setData 会把 chart.maxIndex 重置为 length-1（全量可见），
       fitRange 又会把视口滚到该前沿（数据末尾）——必须在此收回：
       maxIndex 按当前范围模式收回（受限态 = 当前 idx，恢复右侧待播放空白区；
       「不限制」态 = 数据末尾），再把视口**中心**按时间还原（不再按根数锚定回放点）。 */
    syncChart();
    /* 视口中心还原：建新周期前记下的中心基础K坐标，现在放回视口正中 ——
       中心时间与切换前逐位相同（切到更粗周期也不会再退到数据开头）。 */
    restoreViewCenter(centerBase);
    syncPeriodInputs();
    /* 画线挂起态保留；复盘标记（replayTrade）按新周期重算而非原样留旧索引，见 remapReplayTrade */
    markStructure(); requestRender();
    updateDataInfo();
    var posCnt = engine.positions.length, ordCnt = engine.pendingOrders().length, trdCnt = engine.trades.length;
    var hint = DataUtil.periodText(chart.interval) + ' · 保持当前位置';
    if (posCnt || ordCnt || trdCnt) hint += ' · 已保留 ' + posCnt + ' 仓位/' + ordCnt + ' 挂单/' + trdCnt + ' 历史成交';
    toast(hint, 'ok');
  }

  /* 画线锚点换算（周期切换时调用）：
   * 锚点的周期无关规范坐标 bi（基础K索引）在创建/拖动时始终与 p.i 同步保持最新，
   * 切换周期后直接由 bi 推导新周期的显示索引 —— 与换算路径无关，任意次数往返精确还原。
   * 旧数据兼容：无 bi 的锚点用旧周期显示索引 + 旧周期 fullData 做一次性迁移。 */
  function remapDrawings(oldFull, prevMul) {
    if (!oldFull || !oldFull.length || oldFull === state.fullData) return;
    var items = drawings.items;
    for (var n = 0; n < items.length; n++) {
      remapAnchor(items[n], 'p1', oldFull, prevMul);
      remapAnchor(items[n], 'p2', oldFull, prevMul);
      remapAnchor(items[n], 'p3', oldFull, prevMul);
    }
  }
  function remapAnchor(it, key, oldFull, prevMul) {
    var p = it[key];
    if (!p || p.i == null) return;
    if (typeof p.bi !== 'number' || !isFinite(p.bi)) {
      p.bi = anchorBaseIndexIn(oldFull, prevMul, p.i);   // 旧锚点一次性迁移到规范坐标
    }
    p.i = anchorDisplayIndex(p.bi);                      // 由规范坐标推导新周期显示索引
  }

  /* 引擎内部索引的周期换算（2026-09-23 新增 / 2026-09-23 第四次修复升级）
   * ---------------------------------------------------------
   * TradingEngine 里的 createdIdx / filledIdx / entryIdx / exitIdx / equity.idx / currentIndex
   * 存的都是**当前周期空间的显示索引**。切换周期后显示索引整体换了刻度（5分 → 1时 缩 12 倍），
   * 这些数字若原样留着，就会被当成新周期的索引去用：
   *   · drawMarks / drawOverlays 拿它算 c.x() → 开仓箭头、平仓叉号、开平仓虚线全部画到
   *     毫不相干的 K 线上（用户报的「点击历史记录回放时路径也会错乱」）；
   *   · onNewBar 里「当根开的仓不参与止盈止损」的 pos.entryIdx === idx 判定失真；
   *   · trades[].bars（持仓根数）变成跨周期的负数 / 无意义差值。
   * 旧实现：旧显示索引 → 基础K索引（旧 fullData）→ 新显示索引（新 fullData，bucketIndexOf 整数舍入），
   * 只落回桶首那一根，切到更细周期（如 1时→5分）或往返切换时丢失桶内位置 → 标记飘到错误K线。
   * 第四次修复：每条成交在 _fill / _close 时记录了**周期无关的桶基础K区间 [bs, be)**（来自当时
   * 那根K线的 _s/_e）。换算时直接用 bs/be（而非旧显示索引反解）→ bucketIndexOf 落到新周期桶首，
   * 再在 [bs, be) 覆盖的当前周期K线内**按成交价二次定位**（refineEngineIdx，类比复盘路径的
   * refineIndexByPrice）。这样「5分→1时→5分」任意往返都能精确还原，且信息不随多次切换丢失。 */
  function refineEngineIdx(idx, price, bs, be) {
    if (idx == null || !isFinite(idx)) return idx;
    if (bs == null || be == null) return idx;
    var i0 = bucketIndexOf(bs);
    var i1 = bucketIndexOf(Math.max(bs, be - 1));
    i0 = Math.max(0, Math.min(i0, state.data.length - 1));
    i1 = Math.max(0, Math.min(i1, state.data.length - 1));
    if (i1 < i0) i1 = i0;
    if (price == null) return idx;
    var best = idx, bestD = Infinity;
    for (var i = i0; i <= i1; i++) {
      var b = state.data[i];
      if (!b) continue;
      if (price >= b.l && price <= b.h) return i;          // 成交价恰好落在某根K线区间
      var d = price < b.l ? (b.l - price) : (price - b.h);
      if (d < bestD) { bestD = d; best = i; }              // 否则取最近的一根兜底
    }
    return best;
  }
  function remapEngineIndices(oldFull, prevMul) {
    if (!oldFull || !oldFull.length || !state.fullData || !state.fullData.length) return;
    /* conv：优先用成交时记录的周期无关桶区间 [bs, be) 做精确还原；
     * 没有记录的（旧订单/权益点）退回整数 bucketIndexOf 近似（桶首），不影响渲染定位。 */
    function conv(di, price, bs, be) {
      if (di == null || !isFinite(di)) return di;
      var baseIdx = (bs != null && be != null) ? bs : anchorBaseIndexIn(oldFull, prevMul, di);
      var nd = bucketIndexOf(baseIdx);
      if (price != null && bs != null && be != null) return refineEngineIdx(nd, price, bs, be);
      return nd;
    }
    var i;
    for (i = 0; i < engine.orders.length; i++) {
      engine.orders[i].createdIdx = conv(engine.orders[i].createdIdx, null, null, null);
      engine.orders[i].filledIdx = conv(engine.orders[i].filledIdx, null, null, null);
    }
    for (i = 0; i < engine.positions.length; i++)
      engine.positions[i].entryIdx = conv(engine.positions[i].entryIdx, engine.positions[i].entry, engine.positions[i].entryBs, engine.positions[i].entryBe);
    for (i = 0; i < engine.fills.length; i++)
      engine.fills[i].idx = conv(engine.fills[i].idx, engine.fills[i].price, engine.fills[i].bs, engine.fills[i].be);
    for (i = 0; i < engine.trades.length; i++) {
      var t = engine.trades[i];
      t.entryIdx = conv(t.entryIdx, t.entry, t.entryBs, t.entryBe);
      t.exitIdx = conv(t.exitIdx, t.exit, t.exitBs, t.exitBe);
      if (t.entryIdx != null && t.exitIdx != null) t.bars = t.exitIdx - t.entryIdx;
    }
    for (i = 0; i < engine.equity.length; i++) engine.equity[i].idx = conv(engine.equity[i].idx, null, null, null);
    engine.currentIndex = conv(engine.currentIndex, null, null, null);
  }

  /* 复盘路径（回看模式下的交易路径 + 高亮标记）的周期换算（2026-09-23 第五次修复）
   * ---------------------------------------------------------
   * replayTrade 存的是**复盘当时那个周期的显示索引**（entryIdx/exitIdx），主图据此画
   * 「进场箭头 + 平仓箭头 + 高亮虚线」。切换周期时若不换算，这两个索引会被当成新周期的
   * 索引继续参与 c.x() 定位：
   *   · 切到更细周期（1时→5分）：旧索引远小于新周期根数 → 整段路径塌到很早的历史位置；
   *   · 切到更粗周期（5分→1时）：旧索引超出新数据长度 → state.data[idx] 取不到、x 落到
   *     绘图区外 → 交易路径与高亮标记**整体消失**（用户报的「回看模式切周期后路径不消失」）。
   * 这里按与 jumpToTradeByUid 完全相同的口径重算：
   *   ① 正常路径 —— 用 uid 从 hist.list 找到记录，走 replayMarkerFor（时间戳定位 +
   *      成交价二次定位 refineIndexByPrice），保证「切换前后路径连续、高亮状态一致」；
   *   ② 兜底 —— 记录已不在历史里（程序化设置 / 被删）时，用旧显示索引做近似换算
   *      （anchorBaseIndexIn → bucketIndexOf → refineEngineIdx），尽力保持路径不丢。
   * 新周期里确实定位不到（返回 null）时明确清除，绝不留一段错位的残留标记。 */
  function remapReplayTrade(oldFull, prevMul) {
    if (!replayTrade) return;
    var uid = replayTrade.uid, rec = null;
    if (uid) {
      for (var i = 0; i < hist.list.length; i++) {
        if (hist.list[i] && hist.list[i].uid === uid) { rec = hist.list[i]; break; }
      }
    }
    if (rec) {
      var mk = replayMarkerFor(rec);
      if (mk) { mk.uid = uid; replayTrade = mk; return; }
      replayTrade = null;
      return;
    }
    if (!oldFull || !oldFull.length || !state.data.length) return;
    function convRT(di, price) {
      if (di == null || !isFinite(di)) return di;
      var bs = anchorBaseIndexIn(oldFull, prevMul, di);
      var be = anchorBaseIndexIn(oldFull, prevMul, Math.floor(di) + 1);
      var nd = bucketIndexOf(bs);
      return refineEngineIdx(nd, price, bs, be);
    }
    replayTrade.entryIdx = convRT(replayTrade.entryIdx, replayTrade.entry);
    replayTrade.exitIdx = convRT(replayTrade.exitIdx, replayTrade.exit);
    if (replayTrade.entryIdx != null && replayTrade.exitIdx != null && replayTrade.exitIdx < replayTrade.entryIdx)
      replayTrade.exitIdx = replayTrade.entryIdx;
  }

  /* 周期下拉：初始周期 + 5分 / 1时 / 1天 / 1周（按基础周期换算，聚合后不足30根不显示） */
  function buildPeriodOptions() {
    var sel = $('selPeriod');
    var base = state.baseKInterval;
    var targets = [300000, 3600000, 86400000, 604800000];
    var opts = [{ mul: 1, label: '初始 · ' + DataUtil.periodText(base) }];
    for (var i = 0; i < targets.length; i++) {
      var m = targets[i] / base;
      if (m <= 1 || Math.abs(m - Math.round(m)) > 1e-9) continue;   // 非整数倍或更小 → 不支持
      if (state.rawData.length / m < 30) continue;   // 聚合后至少保留 30 根
      var label = DataUtil.periodText(base * m);
      if (opts.some(function (o) { return o.label === label; })) continue;
      opts.push({ mul: Math.round(m), label: label });
    }
    var html = '';
    for (var j = 0; j < opts.length; j++) {
      html += '<option value="' + opts[j].mul + '">' + opts[j].label + '</option>';
    }
    sel.innerHTML = html;
    syncPeriodInputs();
  }

  function syncPeriodInputs() {
    $('selPeriod').value = String(state.periodMul);
  }

  /* 顶栏数据信息行（2026-09-20 简化）
   * ---------------------------------------------------------
   * 需求：只保留标的简称 —— **BTC / XAU / NQ100**，不再写「BTCUSDT」这种内部 id，
   * 也不再显示「跳空日界 06:00/07:00」「自然日」这类日界信息（日界规则照旧生效，
   * 只是不在顶栏罗列：它属于实现细节，日常看盘用不到）。
   * 根数与周期没有丢：挪到悬停提示里，鼠标停在标的上即可看到。 */
  function updateDataInfo() {
    var per = DataUtil.periodText(chart.interval);
    var sym = dsShort(state.symbol) || state.symbol || '';
    var detail = state.symbol + ' · ' + state.data.length + '根 · ' + per;
    if (state.periodMul > 1) detail += '（' + state.periodMul + '合1，原始 ' + state.rawData.length + '根）';
    var el = $('dataInfo');
    el.textContent = sym;
    el.title = detail;
    /* 日期控件可选范围限定在数据集内（用交易日起点，选到的日期必定有该交易日的 K 线）。
     * 2026-09-24 三次调整：重新写回原生 <input type=date> 的 min/max（calSetRange）。 */
    if (state.data.length) {
      var raw = state.rawData, n = raw.length;
      var t0 = (n && raw[0].ds != null) ? raw[0].ds : state.data[0].t;
      var t1 = (n && raw[n - 1].ds != null) ? raw[n - 1].ds : state.data[state.data.length - 1].t;
      calSetRange(t0, t1);
    }
    syncCalUI();
  }

  function medianInterval(rows) {
    var gaps = [];
    for (var i = 1; i < Math.min(80, rows.length); i++) {
      var g = rows[i].t - rows[i - 1].t;
      if (g > 0) gaps.push(g);
    }
    gaps.sort(function (a, b) { return a - b; });
    return gaps.length ? gaps[Math.floor(gaps.length / 2)] : 3600000;
  }

  /* =========================================================
   * 内置数据集注册表（data/*.js 通过 window.__KLINE_DATASETS__ 注入）
   * 2026-09-20：SP500 与 ETH 已按用户要求彻底移除（data/sp500.js、data/eth.js 已删除，
   *   页面不再引入，打包工具里也没有它们的条目）。「移除」= 从可选列表里消失；用户此前存的
   *   SP500 / ETH 历史记录仍留在 localStorage 里没动（各自一个键），但已无法在界面里切回去查看。
   * 2026-09-21：**加入 NQ100（纳指100）**，现有 3 套内置数据 = BTC / XAU / NQ100。
   * 三套一律按「跳空分日」划分交易日（见 DataUtil.markSessions / detectSessions）；
   * BTC 7×24 连续交易、无日界跳空 → detectSessions 找不到合格日界，自动退回自然日 00:00。
   *
   * 「默认数据」的入口 = 顶栏左上角「标的」控件（2026-09-19 由启动弹窗改过来）：
   *   · 「标的」下拉框   → 本次会话切到哪个标的，**不改变默认**；
   *   · 「设为默认」按钮 → 把当前标的写成默认（存 localStorage 的 DS_KEY）；
   *   · 启动时**不再弹窗询问**，直接载入 DS_KEY 里的默认数据；从未设置过 → BTCUSDT。
   * ========================================================= */
  var DS_KEY = 'kline_default_dataset_v1';
  var DS_ORDER = ['BTCUSDT', 'XAU', 'NQ100'];
  var DS_INFO = {
    BTCUSDT: { short: 'BTC', desc: '比特币 · 7×24 连续交易，无日界跳空' },
    XAU: { short: 'XAU', desc: '黄金 · 每日跳空收在北京时间 06:00 / 06:05（冬令时 07:00）' },
    NQ100: { short: 'NQ100', desc: '纳指100 · 每日跳空收在北京时间 06:00 / 06:05（冬令时 07:00）' }
  };
  function dsShort(id) { return (DS_INFO[id] && DS_INFO[id].short) || id; }
  function dsDesc(id) { return (DS_INFO[id] && DS_INFO[id].desc) || ''; }
  function rememberedDataset() {
    try { return localStorage.getItem(DS_KEY); } catch (e) { return null; }
  }
  function rememberDataset(id) {
    try { localStorage.setItem(DS_KEY, id); } catch (e) { }
  }

  function loadDatasets() {
    var ds = window.__KLINE_DATASETS__ || {};
    if (!ds.BTCUSDT && window.__KLINE_DEFAULT__) {
      ds.BTCUSDT = { label: 'BTCUSDT · 5分', rows: window.__KLINE_DEFAULT__ };
    }
    return ds;
  }
  /* 下拉 / 选择器的条目顺序：先 BTC / XAU / NQ100，其余按注册顺序追加 */
  function datasetIds() {
    var ds = loadDatasets();
    var ids = DS_ORDER.filter(function (id) { return !!ds[id]; });
    Object.keys(ds).forEach(function (id) { if (ids.indexOf(id) < 0) ids.push(id); });
    return ids;
  }
  /* 填充顶栏数据集下拉（默认选中「上次使用的」，首次为 BTCUSDT）
   * 2026-09-20 简化：条目只写简称 BTC / XAU / NQ100（原来写 "BTCUSDT · 5分" 这类长标签），
   * 完整名称与说明放进 title 悬停提示，下拉框本身保持最短。 */
  function buildDatasetOptions() {
    var ds = loadDatasets();
    var ids = datasetIds();
    var sel = $('selDataset');
    if (!sel) return;
    sel.innerHTML = '';
    for (var i = 0; i < ids.length; i++) {
      var o = document.createElement('option');
      o.value = ids[i];
      o.textContent = dsShort(ids[i]);
      o.title = ds[ids[i]].label || ids[i];
      sel.appendChild(o);
    }
    var want = rememberedDataset();
    sel.value = (want && ids.indexOf(want) >= 0) ? want : (ids[0] || '');
  }
  function loadDatasetById(id, opts) {
    var ds = loadDatasets();
    var d = ds[id];
    if (!d || !d.rows || d.rows.length < 2) { toast('该数据集不可用', 'err'); return false; }
    loadData(d.rows, id);   // 用稳定的数据集 id 作 symbol（label 改了也不会丢历史记录）
    state.datasetId = id;   // 当前标的（只有它才能被「设为默认」）
    var sel = $('selDataset');
    if (sel) sel.value = id;
    syncDefaultBtn();
    /* 开启页面 / 切换品种：载入后自动进行一次随机跳转（随机起点） */
    if (!opts || opts.random !== false) randomStart();
    /* 2026-09-19：切换数据不再弹文字提示 —— 顶栏数据信息行已经写明
     * 「标的 · 周期 · 根数 · 跳空日界 …」，再弹一次属于重复打扰。 */
    return true;
  }
  /* 启动默认数据集：读 localStorage 里的「默认数据」，从未设置过用 BTCUSDT。
   * 全程不询问、不弹窗 —— 默认项由顶栏「标的」旁的「设为默认」按钮指定。 */
  function loadDefault() {
    var ds = loadDatasets();
    var ids = datasetIds();
    if (!ids.length) return false;
    var want = rememberedDataset();
    var id = (want && ids.indexOf(want) >= 0) ? want : (ds.BTCUSDT ? 'BTCUSDT' : ids[0]);
    /* 默认项指向已被移除的标的（SP500 / ETH 于 2026-09-20 移除）→ 顺手改写成本次真正载入的那个，
     * 免得按钮永远停在「设为默认」态、让人以为默认设置丢了。 */
    if (want && ids.indexOf(want) < 0) rememberDataset(id);
    return loadDatasetById(id) !== false;
  }

  /* ---------------- 默认数据：入口在顶栏「标的」控件旁（2026-09-19 改版） ----------------
   * 旧版是「启动弹窗每次询问」，现改为「在左上角指定一次、以后静默沿用」：
   *   · 「标的」下拉框        → 切当前标的（本次会话有效，**不影响默认**）；
   *   · 「设为默认」按钮（★） → 把当前标的写成默认，存 localStorage；
   *   · 启动时 loadSample → loadDefault 直接读默认项，不弹窗、不询问。
   * 只有内置数据集（BTC / XAU / NQ100）可以设为默认；导入的 CSV、示例数据不行。 */
  function setDefaultDataset(id) {
    var ids = datasetIds();
    var target = id || state.datasetId;
    if (!target || ids.indexOf(target) < 0) {
      toast('只有内置数据集可以设为默认（' + ids.map(dsShort).join(' / ') + '）', 'err');
      return false;
    }
    rememberDataset(target);
    syncDefaultBtn();
    toast('已把 ' + dsShort(target) + ' 设为默认数据 · 以后打开自动载入，不再询问', 'ok');
    return true;
  }
  /* 同步按钮状态：当前标的 == 默认数据 → 显示「默认」；否则高亮成「设为默认」提示可点。
   * 当前是导入的 CSV / 示例数据（不在内置注册表里）→ 置灰禁用。 */
  function syncDefaultBtn() {
    var btn = $('btnSetDefault');
    if (!btn) return;
    var cur = state.datasetId, def = rememberedDataset();
    var ids = datasetIds();
    var curOk = !!cur && ids.indexOf(cur) >= 0;
    var isDef = curOk && cur === def;
    btn.hidden = !ids.length;             // 没有任何内置数据集时整条控件隐藏
    btn.classList.toggle('on', isDef);
    btn.disabled = !curOk;
    var txt = $('dsDefTxt');
    if (txt) txt.textContent = isDef ? '默认' : '设为默认';
    btn.title = !curOk
      ? '当前数据（导入的 CSV / 示例数据）不是内置数据集，无法设为默认'
      : (isDef
        ? dsShort(cur) + ' 已是默认数据：以后每次打开都会自动载入'
        : '把当前标的 ' + dsShort(cur) + ' 设为默认数据，以后打开自动载入、不再询问');
  }
  /* forceSample=true 时忽略内置默认数据，强制载入合成示例 */
  function loadSample(forceSample) {
    if (!forceSample && loadDefault()) return;
    var rows = DataUtil.generateSample(720, 20260830);
    state.datasetId = null;              // 示例数据不是内置数据集，不能被设为默认
    loadData(rows, '示例数据 DEMO');
    syncDefaultBtn();
  }

  function readFile(file) {
    var fr = new FileReader();
    fr.onload = function () {
      var rows = DataUtil.parseCSV(fr.result);
      if (!rows.length) { toast('未能解析出K线数据，请检查文件格式', 'err'); return; }
      state.datasetId = null;            // 导入的数据不属于内置数据集
      loadData(rows, file.name.replace(/\.[^.]+$/, ''));
      syncDefaultBtn();
      toast('已导入 ' + rows.length + ' 根K线', 'ok');
    };
    fr.readAsText(file, 'utf-8');
  }

  function bindTopbar() {
    buildDatasetOptions();
    /* 2026-09-19：示例数据也属于「切换数据」，不再弹提示（顶栏数据信息行会直接变）。
     * 2026-09-22：「示例数据 / CSV模板 / 帮助」三个按钮已从顶栏移除（腾位给座右铭），
     * 页面上不再存在这三个元素 —— 绑定全部加空守卫；测试桩仍会创建它们以驱动
     * loadSample 复位流程，真机里这三段绑定自然跳过，不报错。
     * 2026-09-30：帮助面板（#helpCard / #btnHelpClose）整体删除 —— 顶栏「帮助」按钮
     * 早已移除，面板本来就打不开（死 UI），现把 DOM、绑定与样式一并清掉。 */
    var bSample = $('btnSample');
    if (bSample) bSample.onclick = function () { loadSample(true); };
    $('selPeriod').onchange = function (e) { switchPeriod(parseInt(e.target.value, 10) || 1); };
    var dsSel = $('selDataset');
    if (dsSel) dsSel.onchange = function (e) {
      if (e.target.value) loadDatasetById(e.target.value);
    };
    /* 默认数据的唯一设置入口：把当前标的写成「以后每次打开都用它」。
     * 这里**不做**「切换即改默认」—— 下拉框只切当前会话，避免误改。 */
    var btnDef = $('btnSetDefault');
    if (btnDef) btnDef.onclick = function () { setDefaultDataset(state.datasetId); };
    syncDefaultBtn();
    $('fileInput').onchange = function (e) {
      if (e.target.files && e.target.files[0]) readFile(e.target.files[0]);
      e.target.value = '';
    };
    var bTpl = $('btnTemplate');
    if (bTpl) bTpl.onclick = function () {
      var rows = DataUtil.generateSample(20, 777);
      DataUtil.download('kline_template.csv', DataUtil.toCSV(rows));
      toast('模板已下载', 'ok');
    };
    // 拖拽导入
    ['dragenter', 'dragover'].forEach(function (ev) {
      host.addEventListener(ev, function (e) { e.preventDefault(); $('dropHint').classList.add('on'); });
    });
    ['dragleave', 'dragend'].forEach(function (ev) {
      host.addEventListener(ev, function (e) {
        if (ev === 'dragleave' && host.contains(e.relatedTarget)) return;
        $('dropHint').classList.remove('on');
      });
    });
    host.addEventListener('drop', function (e) {
      e.preventDefault();
      $('dropHint').classList.remove('on');
      if (e.dataTransfer.files && e.dataTransfer.files[0]) readFile(e.dataTransfer.files[0]);
    });
  }

  /* ================= 画线层显隐（Tab 切换） ================= */
  /* 2026-09-30：Tab = 隐藏 / 显示全部已绘制线条。
   * 只切「显示与交互」这一层开关（drawings.hidden），不碰任何数据：
   * 隐藏时整层不渲染、命中检测返回 null，再按一次 Tab 原样还原。
   * 隐藏过程中若正在两段式画线（pending），一并中断 —— 看不见的半成品没法继续点。 */
  function toggleDrawingsVisible() {
    var visible = drawings.toggleVisible();      // true = 切换后可见
    if (!visible) { pending = null; drawArm = null; }
    requestRender();
    toast(visible ? '已显示全部画线' : '已隐藏全部画线（再按 Tab 可恢复）', visible ? 'ok' : '');
    return visible;
  }

  /* ================= 画线工具栏 ================= */
  function setTool(t) {
    if (state.tool !== t) { pending = null; drawArm = null; }
    state.tool = t;
    var btns = $('toolGroup').querySelectorAll('.tool');
    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('active', btns[i].dataset.tool === t);
    canvas.style.cursor = t === 'select' ? 'default' : 'crosshair';
    if (t !== 'select') { drawings.useTool(t); }
    syncToolUI();
    requestRender();
  }
  function syncToolUI() {
    var cp = $('colorPick');
    if (cp) cp.value = /^[0-9a-fA-F]{6}$/.test(drawings.color) ? drawings.color : (drawings.color || '#f0a020');
    $('btnDash').textContent = drawings.dash ? '虚线' : '实线';
    $('btnDash').classList.toggle('active', drawings.dash);
  }
  function bindToolbar() {
    $('toolGroup').addEventListener('click', function (e) {
      var b = e.target.closest('.tool');
      if (!b || !b.dataset.tool) return;
      setTool(b.dataset.tool);
    });
    // 自定义颜色（色板）：任意颜色均可，按当前工具记忆
    var colorPick = $('colorPick');
    if (colorPick) colorPick.addEventListener('input', function () {
      drawings.setToolColor(this.value);
      var sel = drawings.selectedId != null ? drawings.getById(drawings.selectedId) : null;
      if (sel) { sel.color = drawings.color; }
      requestRender();
    });
    $('btnDash').onclick = function () {
      drawings.setToolDash(!drawings.dash);
      syncToolUI();
      var sel = drawings.selectedId != null ? drawings.getById(drawings.selectedId) : null;
      if (sel) { sel.dash = drawings.dash; requestRender(); }
    };
    $('btnDelDrawing').onclick = function () {
      if (drawings.removeSelected()) { requestRender(); }
      else toast('请先选中一条画线');
    };
    $('btnClearDrawing').onclick = function () {
      if (!drawings.items.length) { toast('当前没有画线'); return; }
      drawings.clear(); pending = null; drawArm = null; requestRender();
    };
    /* EMA20：工具栏上的「EMA20」开关与调色入口已移除（为工具栏腾出空间），
     * 但功能与参数完整保留为默认配置：默认开启（chart.showEMA 默认 true），
     * 颜色沿用已保存的自定义色（无保存则用内置默认金），此处照常加载生效。 */
    try {
      var ec = localStorage.getItem('kline_ema_color_v1');
      if (ec) chart.emaColor = ec;
    } catch (e) { }
    var emaColor = $('emaColor');       // 若界面恢复该入口，绑定逻辑仍然可用
    if (emaColor) {
      emaColor.value = chart.emaColor || 'gold';
      emaColor.classList.add('ema-pick');
      emaColor.addEventListener('input', function () {
        chart.emaColor = this.value;
        try { localStorage.setItem('kline_ema_color_v1', this.value); } catch (e) { }
        requestRender();
      });
    }
    $('btnFullscreen').onclick = toggleFullscreen;
  }

  /* ---- 全屏 ---- */
  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement) ||
      $('chartWrap').classList.contains('fs');
  }
  function toggleFullscreen() {
    var el = $('chartWrap');
    if (isFullscreen()) {
      if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen();
      else if (document.webkitFullscreenElement && document.webkitExitFullscreen) document.webkitExitFullscreen();
      else { el.classList.remove('fs'); afterLayoutChange(); }
      return;
    }
    var req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (req) {
      try {
        var r = req.call(el);
        // 某些浏览器/文件协议下 Promise 会 reject，降级为 CSS 全屏
        if (r && typeof r.catch === 'function') {
          r.catch(function () { el.classList.add('fs'); afterLayoutChange(); });
        }
      } catch (e) { el.classList.add('fs'); afterLayoutChange(); }
    } else {
      el.classList.add('fs');
      afterLayoutChange();
    }
    setTimeout(updateFsButton, 50);
  }
  function afterLayoutChange() {
    chart.resize();
    requestRender();
    updateFsButton();
  }
  function updateFsButton() {
    var on = isFullscreen();
    $('btnFullscreen').textContent = on ? '退出全屏' : '全屏';
    $('btnFullscreen').classList.toggle('active', on);
  }

  /* ================= 回放控制 ================= */
  /* 回放控制条的绑定（2026-09-24 六次调整后只剩一件事）
   *   · 🎲 btnRandom —— 随机起点
   * 六次调整（用户圈画后要求）删掉的：▶ 自动播放按钮与整套播放逻辑 ——
   *   play / pause / togglePlay / setPlayVisual、10x 倍速、帧循环里的自动推进分支、
   *   固定快捷键「=」、快捷键设置里的「播放 / 暂停」项。
   * 五次调整删掉的：⏮ 回到起点、⏭ 下一根、1x / 2x / 5x / 10x 倍速档、时间信息与播放状态文本；
   * 进度滑块更早一次已整根移除。现在回放条上没有任何「播放」类控件。
   * 回放只能逐根前进：空格 = 下一根（固定快捷键，见 bindKeys；长按 = 连续快速步进），
   * 定位靠 随机起点 / 起始日期 / 点历史记录；
   * 回到起点 → __KLINE_APP__.reset()（调试 / 自动化入口；界面入口按用户要求取消）。 */
  function bindReplay() {
    $('btnRandom').onclick = randomStart;
    bindCalendar();
  }

  /* ---------------- 起始日期控件的事件绑定（2026-09-24 四次调整） ----------------
   * 日期选择 = 浏览器原生 <input type=date>（点开就是系统日历，点顶部标题可在
   * 「年 → 月 → 日」之间逐层逐级切换）；原生弹层不可扩展、没有插槽，所以
   * 「两日 / 全部」做成**随日历一起出现**的浮条：
   *   聚焦（= 系统日历弹出）→ 浮出；选完日期 / 失焦（日历关闭）→ 收起。
   * 点浮条本身不让日期框失焦（mousedown 阻止默认行为），否则系统日历会当场关闭、
   * 按钮点不动 —— 这样它用起来就跟挂在日历弹层上一样。
   * 控件缺失时整体静默跳过（DOM 桩 / 旧页面结构兼容）。 */
  function bindCalendar() {
    var di = $('inpDate');
    var sc = $('calScope');
    /* ★「两日 / 全部」：只改「下次跳转用」的值 + 刷新按钮态，**当前图表纹丝不动** ——
     *   这就是「跳转完成后改选项不再影响现有图表」的落点。 */
    if (sc) {
      sc.onclick = function (e) {
        var b = e.target && e.target.closest ? e.target.closest('button[data-scope]') : null;
        if (!b || !b.dataset) return;
        setDayScopeNext(b.dataset.scope);
      };
      if (sc.addEventListener) {
        /* 保住日期框焦点：否则点选项的瞬间系统日历关闭、blur 把浮条一起收走 */
        sc.addEventListener('mousedown', function (e) { if (e.preventDefault) e.preventDefault(); });
      }
    }
    if (!di) return;
    function showScope() { if (sc && sc.classList) sc.classList.add('show'); }
    function hideScope() { if (sc && sc.classList) sc.classList.remove('show'); }
    di.onchange = function (e) { hideScope(); dateStart(e.target.value); };
    if (di.addEventListener) {
      di.addEventListener('focus', showScope);
      di.addEventListener('click', showScope);
      di.addEventListener('blur', function () { setTimeout(hideScope, 120); });
      di.addEventListener('keydown', function (e) { if (e.key === 'Escape') hideScope(); });
    }
  }

  /* ================= 日期跳转的「可看范围」选项（2026-09-24 · 二次改版） =================
   * 用户需求：在**日历弹层内部**给出两个选项 —— 「两日」/「全部」，并且：
   *   ① 只在「通过选择日期触发跳转」时生效 —— 随机起点永远只看前两日，不受它影响；
   *   ② 跳转完成后改它**不影响当前图表**，只决定下一次日期跳转；
   *   ③ （2026-09-25 追加）日期跳转的**默认档 = 「全部」** —— 不必每次跳转前手动点一下。
   * 因此拆成两个值（这是「只在日期跳转时生效」与「改它不动当前图表」的唯一实现点）：
   *   state.dayScope     —— **生效中**的范围模式；只有 dateStart（日期跳转）与复位路径改写它；
   *   state.dayScopeNext —— 日历里选中的「下次跳转用」的值；点「两日 / 全部」只改它，不碰图表。
   * 两档语义：
   *   'prev2' 与「随机起点」完全一致：只看回放起点所在交易日 + 前两个交易日
   *           （日界按跳空时刻计），右侧照旧只画到回放点、未来 K 线不可见；
   *   'all'（★ 日期跳转的**默认档**，2026-09-25 起）：不再限制 —— 该日期**之前**的全部历史
   *           可自由向左翻阅，同时把右侧前沿放开到数据末尾，该日期**之后**的所有 K 线也一并显示。
   * 只作用于「显示范围」：回放起点、进度条、撮合与盈亏一概不受影响。
   * 状态不写 localStorage —— 「全部」能看到未来行情，刷新后**生效态**回到受限的 prev2 更安全
   * （待用值仍是默认的 all，下次选日期依旧按「全部」落地）。 */
  function applyDayScope() {
    var all = state.dayScope === 'all';
    /* viewLimit=false → chart.limitIndex() 恒返回 0：可看下限归零，向左不再被拦 */
    chart.viewLimit = !all;
    /* 右侧前沿：受限时只画到回放点（隐藏未来数据）；解除后画到数据末尾。
     * 注意不能用 chart.setData 的默认值代替 —— 交换周期 / 定位回放点后都要靠这里收回。 */
    chart.maxIndex = all ? Math.max(0, state.data.length - 1) : state.idx;
  }
  /* 切回受限模式 / 换起点后，把视口从「已不可看」的更早位置显式拉回下限。
   * 软约束本身只拦「继续往左」、绝不把视口往右推，否则左侧会留一片空白。 */
  function pullToLimit() {
    if (state.dayScope === 'all' || !state.data.length) return;
    var floor = chart.limitCenterFloor();
    if (floor != null && chart.offset < floor) chart.offset = floor;
  }
  /* 日历里「两日 / 全部」两个选项的**唯一**入口：只改「下次跳转用」的值 + 刷新按钮态。
   * 绝不调用 applyDayScope —— 这正是「跳转完成后改选项不影响当前图表」的保证。 */
  function setDayScopeNext(v) {
    state.dayScopeNext = (v === 'all') ? 'all' : 'prev2';
    syncCalUI();
  }
  /* 复位：随机起点 / 换数据集时调用。
   * dayScope → 立刻生效的受限态：这两条路径都不是「日期跳转」，没有理由把「能看到未来行情」的
   *            状态带过去（随机起点更是必须防止偷看未来）。注意 dayScopeNext 是**待用值**，
   *            复位它不需要动图表，所以把 dayScope 收回来是安全的。
   * dayScopeNext → 回到**默认值 'all'**（2026-09-25 定稿）：日期跳转默认就是「全部」，
   *            复位只是把用户手动改过的值清回默认，语义上不再等于「强制收回受限」。 */
  function resetDayScope() {
    state.dayScope = 'prev2';
    state.dayScopeNext = 'all';
    state.calDate = null;
    syncCalUI();
  }

  /* ---------------- 起始日期：原生日期框（2026-09-24 三次调整） ----------------
   * 用户要求恢复「年 → 月 → 日」逐层逐级的选择方式，故整套自绘弹层撤除：
   * 控件 = 浏览器原生 <input type=date id=inpDate>，可选区间（min/max）随数据集更新，
   * 点顶部标题即可在「年 → 月 → 日」之间逐层切换；选定即 change = 一次日期跳转。
   * 右侧「两日 / 全部」两个选项只管「下一次」日期跳转的可看范围（见 setDayScopeNext）。 */
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtD(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  /* 数据集时间范围 → 日期控件的可选区间（由 updateDataInfo 调用）。
   * 超出范围的日子浏览器自带弹层会直接拦住；真越界仍由 dateStart 兜底提示并回退到最后一根。 */
  function calSetRange(t0, t1) {
    var di = $('inpDate');
    if (!di) return;
    di.min = t0 != null ? fmtD(new Date(t0)) : '';
    di.max = t1 != null ? fmtD(new Date(t1)) : '';
  }
  /* 同步日期框显示与「两日 / 全部」高亮（UI 唯一出口） */
  function syncCalUI() {
    var di = $('inpDate');
    if (di) {
      var v = state.calDate || '';
      if (di.value !== v) di.value = v;
      di.title = '从指定日期开始播放（点开系统日历，点顶部标题可在「年 → 月 → 日」之间逐层切换）'
        + '\n右侧「两日 / 全部」= 下一次日期跳转的可看范围（本次生效：'
        + (state.dayScope === 'all' ? '全部' : '两日') + '）';
    }
    var p2 = $('calScopePrev2'), al = $('calScopeAll');
    if (p2) p2.classList.toggle('active', state.dayScopeNext !== 'all');
    if (al) al.classList.toggle('active', state.dayScopeNext === 'all');
  }
  /* 选中某一天 = 一次「日期跳转」（唯一入口；原生控件的 change 也走同一个 dateStart）。
   * 不在这里拦范围外的日期 —— 控件本身已按 min/max 限制，这里保持与旧 date 控件同语义
   * （越界交给 dateStart 提示并回退到最后一根）。 */
  function calPick(ds) {
    if (!ds) return;
    dateStart(ds);
  }

  /* 随机起点：清空画线并跳到随机位置重新开始 */
  function randomStart() {
    var n = state.data.length;
    if (n < 10) { toast('数据不足', 'err'); return; }
    var lo = Math.min(60, n - 2);
    var idx = lo + Math.floor(Math.random() * (n - 1 - lo));
    pending = null; drawArm = null;
    drawings.clear();
    replayTrade = null;          // 开启新起点复盘时清除旧交易标记
    /* 「随机起点」按用户定稿始终只看前两日 —— 这里只把**生效**模式强制复位为受限态，
     * 避免上一个「全部」状态悄悄延续到新的随机起点上、让回放能偷看未来行情。
     * ★ 刻意不碰 dayScopeNext（日历里「两日 / 全部」那个值）：它是「下次日期跳转用」
     *   的设置，随机起点不是日期跳转，无权改写它 —— 否则就等于让该选项对随机起点生效了。 */
    state.dayScope = 'prev2';
    syncCalUI();
    setStart(idx);
    pullToLimit();
    chart.clampOffset();
    /* 2026-09-19：随机跳转不再弹文字提示（位置由回放进度条 / 图表直接体现）。 */
  }

  /* 指定起始日期：在基础K线上二分定位（高级别周期也能精确落在“未走完”位置）。
   * 2026-09-19 起按**交易日**定位：从「交易日起点日期 >= 所选日期」的第一个交易日开始，
   * 即落到该交易日的跳空开盘那一刻；不再落到某个自然日的 00:00（那是上一个交易日的盘中）。 */
  function dateStart(v) {
    if (!v) return;
    var raw = state.rawData;
    if (!raw.length) { toast('请先载入数据', 'err'); return; }
    var ts = new Date(v + 'T00:00:00').getTime();
    if (isNaN(ts)) { toast('日期格式无效', 'err'); return; }

    /* ★ 可看范围只在**这一次日期跳转**上落地：把日历里选中的「下次跳转用」值提交为生效值。
     *   其它任何入口（随机起点 / 切周期 / 换数据集 / 点那两个选项）都不会改 state.dayScope，
     *   所以跳转完成后再去改「两日 / 全部」，当前图表不会有任何变化 —— 只影响下次跳转。
     *   必须在 setStartBase 之前赋值：它内部的 resetReplay → applyDayScope 会读这个值。 */
    state.dayScope = state.dayScopeNext;
    state.calDate = v;
    syncCalUI();

    var marked = raw[0].ds != null;            // 是否已按跳空分日标记
    var last = marked ? raw[raw.length - 1].ds : raw[raw.length - 1].t;
    if (ts > last) {                           // 超出数据末尾：落到最后一根
      toast('该日期之后没有数据，已跳到最后一根K线', 'err');
      setStart(Math.max(0, state.data.length - 2));
      return;
    }
    var lo = 0, hi = raw.length - 1, b = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      var ref = marked ? raw[mid].ds : raw[mid].t;
      if (ref >= ts) { b = mid; hi = mid - 1; }
      else lo = mid + 1;
    }
    if (b < 0) b = 0;
    b = Math.min(b, raw.length - 2);           // 起点至少保留 1 根基础K可前进
    setStartBase(b + 1);
    /* 受限模式下把视口从「已不可看」的更早位置拉回下限（软约束只拦向左、绝不往右推） */
    pullToLimit();
    chart.clampOffset();
    requestRender();
    var t = state.data[state.idx].t;
    var dayTxt = marked ? '（交易日 ' + fmtDayKey(raw[Math.min(b, raw.length - 1)].ds) + '）' : '';
    /* 「不限制」模式下补一句范围说明：此时前后全部 K 线都可查看（见 applyDayScope）。 */
    var scopeTxt = state.dayScope === 'all' ? ' · 范围不限（前后全部可看）' : '';
    toast('已从 ' + fmtFull(t) + ' 开始' + dayTxt + scopeTxt, 'ok');
  }
  /* 交易日起点的日期文本（YYYY-MM-DD） */
  function fmtDayKey(t) {
    var d = new Date(t), p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /* 设置起点（以已播放基础K根数表达，允许落在“未走完”周期桶内）并重置回放 */
  function setStartBase(basePos) {
    state.startBase = clamp(Math.round(basePos) || 1, 1, state.rawData.length);
    state.basePos = state.startBase;
    state.startIdx = displayIndexFor(state.startBase);   // 同步镜像，防止复位误判
    state.follow = true;         // 换起点后重新跟随，避免视口停在旧位置
    resetReplay();
  }
  /* 兼容入口：以当前周期显示索引设起点（落到该K线完整闭合结束处） */
  function setStart(idx) {
    var maxStart = Math.max(0, state.data.length - 2);   // 保留至少 1 根可前进空间
    setStartBase(arriveBase(clamp(Math.round(idx), 0, maxStart)));
  }

  /* 2026-09-24 六次调整（用户要求）：togglePlay / play / pause / setPlayVisual 四个函数
     连同 ▶ 按钮、10x 倍速、帧循环自动推进一起整体删除，回放不再有「自动播放」。
     回放只能逐根前进 —— step()（空格 / 长按空格）是唯一的推进入口。 */
  function step(n) {
    if (n > 0) state.follow = true;   // 手动向前推进时自动跟随最新K线
    seek(state.idx + n);
  }
  function resetReplay() {
    /* 兼容直接改写 state.startIdx（测试/调试入口）：若与起点镜像不一致，视为指定新起点 */
    if (state.startIdx !== displayIndexFor(state.startBase)) {
      state.startBase = clamp(arriveBase(state.startIdx), 1, state.rawData.length);
    }
    state.basePos = state.startBase;                  // 回到回放起点（周期无关的基础K时钟）
    applyCapAtCurrent();                              // idx / startIdx 镜像 + 前沿封顶（起点可落在未走完桶）
    resetEngineKeepFee();
    snapshots = {}; snapKeys = [];
    if (state.data.length) {
      engine.setBar(state.data[state.idx], state.idx);
      snapshots[state.idx] = engine.snapshot(); snapKeys.push(state.idx);
    }
    /* 2026-09-24：顶部进度滑块已移除（原来在此同步 pg.min/max/value） */
    syncChart();
    /* 无论当前是否跟随，都强制把视口定位到起点：
     * 手动平移过（follow=false）或向后跳转时，否则视口会停在旧位置甚至空白 */
    applyDayScope();
    chart.scrollToIndex(state.idx, 0.18);
    chart.clampOffset();
    markStructure(); requestRender();
  }

  /* ---- seek：前进逐根撮合，后退用快照回滚 ----
   * 回放位置以 basePos（已播放基础K根数）为准，显示按“当前周期桶”推进：
   * 一步 = 一根当前周期K线；途经的“未走完”桶先补完为完整闭合再逐根撮合。 */
  function shouldSave(i) { return (i % state.snapEvery) === 0; }
  /* 保存快照（2026-09-23：写入键序数组并限量淘汰最旧，见 SNAP_MAX 注释） */
  function saveSnapshot(i) {
    if (snapshots[i] === undefined) {
      var at = snapLowerBound(i);
      if (snapKeys[at] !== i) snapKeys.splice(at, 0, i);
    }
    snapshots[i] = engine.snapshot();
    while (snapKeys.length > SNAP_MAX) delete snapshots[snapKeys.shift()];
  }
  /* snapKeys 中第一个 >= x 的下标 */
  function snapLowerBound(x) {
    var lo = 0, hi = snapKeys.length;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (snapKeys[mid] < x) lo = mid + 1; else hi = mid; }
    return lo;
  }

  function restoreTo(target) {
    /* 2026-09-23：直接走维护好的递增键序 snapKeys，不再每次 Object.keys().map(Number).sort()
     * （长会话下那是 O(K log K)，K 可达上万，单次回退就是几毫秒的主线程阻塞）。 */
    var best = null, i;
    for (i = 0; i < snapKeys.length; i++) { if (snapKeys[i] <= target) best = snapKeys[i]; else break; }
    /* 丢弃 target 之后的快照（严格大于，target 自身要留着——原实现也是 keys[j] > target） */
    var cut = snapKeys.length;
    for (i = snapKeys.length - 1; i >= 0; i--) { if (snapKeys[i] > target) cut = i; else break; }
    for (i = cut; i < snapKeys.length; i++) delete snapshots[snapKeys[i]];
    snapKeys.length = cut;
    if (best != null) {
      engine.restore(snapshots[best]);
      state.basePos = arriveBase(best);               // 快照均落在完整闭合桶
    } else {
      resetEngineKeepFee();
      state.basePos = state.startBase;                // 无快照：回到回放起点
    }
    state.idx = displayIndexFor(state.basePos);
    applyCapAtCurrent();
  }

  /* 把当前“未走完”前沿桶补完：还原完整闭合K线并撮合一次（等价该周期走完闭合） */
  function completePartial() {
    if (state.capIdx < 0) return;
    var k = state.capIdx, fd = state.fullData;
    var pristine = state.capPristine || fd[k];
    state.basePos = Math.min(state.rawData.length, fd[k]._e);
    state.data[k] = pristine;
    state.capIdx = -1; state.capPristine = null;
    engine.setBar(pristine, k);
    engine.onNewBar(pristine, k);                     // 周期完整闭合：撮合挂单 / 止盈止损
    if (shouldSave(k)) saveSnapshot(k);
  }

  /* 正向推进到显示索引 target：每根途经K都以完整闭合形态撮合；
     若起点就是“未走完”桶，先补完再继续 */
  function forwardSeek(target) {
    if (state.capIdx >= 0 && state.capIdx === state.idx) completePartial();
    for (var i = state.idx + 1; i <= target; i++) {
      engine.setBar(state.data[i], i);
      engine.onNewBar(state.data[i], i);
      if (shouldSave(i)) saveSnapshot(i);
    }
    state.idx = target;
    state.basePos = arriveBase(target);               // 到达桶 target 的完整结束
    applyCapAtCurrent();                              // 同步镜像（无封顶）
  }

  function seek(target) {
    if (!state.data.length) return;
    target = clamp(Math.round(target), state.startIdx, state.data.length - 1);
    if (target === state.idx) {
      /* 同显示位：若前沿桶“未走完”，把该周期K补完（一步推进到周期闭合）；
         否则仅刷新当前K */
      if (state.capIdx >= 0) completePartial();
      else {
        engine.setBar(state.data[state.idx], state.idx);
        if (shouldSave(state.idx)) saveSnapshot(state.idx);
      }
    } else if (target > state.idx) {
      forwardSeek(target);
    } else {
      restoreTo(target);
      if (state.idx < target) forwardSeek(target);    // 快照后仍差几步 → 正向补齐
      else engine.setBar(state.data[state.idx], state.idx);
    }
    syncChart();
    markStructure(); requestRender();
  }

  function syncChart() {
    /* 前沿与可看范围：受限模式 = 只到回放点 + 下限锚定回放起点；解除模式 = 全量可见（见 applyDayScope） */
    applyDayScope();
    /* 可查看范围的下限锚定「回放起点」而不是当前回放点（2026-09-19 修正）：
     * 原实现锚在回放点上，锚点随播放右移，已播放过的 K 线会被一段段挤出可看范围
     * （即「随机播放一会儿后之前的 K 线全被清除」）。锚定起点后，播过的行情始终可回看，
     * 起点之前的历史仍然看不到。 */
    chart.limitAnchor = state.startIdx;
    /* 2026-09-24：顶部进度滑块已移除（原来在此回写 $('progress').value = state.idx） */
    if (state.follow) followLatest(state.idx);
    /* 软约束（hard=false）：范围限制只拦「用户继续向左拖/缩」，
     * 绝不把视口往右推 —— 否则跟随锚点被顶掉，已画出的 K 线会整片消失。 */
    chart.clampOffset();
    updateLegend();          // 状态提示已从顶栏并入图表左上角时间标签
  }

  /* 回放可视范围限制（2026-09-18 起；2026-09-21 放宽为「回放起点 + 前两个交易日」），
   * 拖动/缩放到「最早可看位置」时静默停住，不做文字提示
   * （用户 2026-09-18 要求：到边界极限不需要提示语）。
   * 边界由 chart.limitCenterFloor()/clampOffset(true) 在用户平移与缩放时拦住；
   * 跟随与回放定位走软约束，绝不会被边界推着走（2026-09-19 修正）。 */

  /* 跟随最新K线（向前步进）：仅当最新K线位于「固定位置」右侧时才回卷到该固定位置；
   * 若最新K线仍在该固定位置左侧，则保持视口当前位置不做移动。
   * 固定位置 = scrollToIndex(idx, 0.18) 时最新K线所在的屏幕横坐标。 */
  function followLatest(idx) {
    var frac = 0.18;
    var anchorX = chart.plot.x + chart.plot.w * (1 - frac);
    if (chart.x(idx) > anchorX) chart.scrollToIndex(idx, frac);
    chart.clampOffset();
  }

  /* updateBarInfo() 已于 2026-09-24 五次调整删除：顶栏那处「时间 + 纵轴状态」文本
     随回放条收敛一并移除（用户要求回放条只留 ▶ 一个按键）。它承载的三类状态提示
     ——「周期未走完」「纵轴×N」「纵轴自由」—— 一项没丢，全部并入图表左上角的
     时间标签，见下面的 updateLegend()；原先调用它的地方一律改调 updateLegend()。 */

  /* ================= 两段式画线状态机 ================= */
  /* 按下鼠标确定起点并进入待确认状态（拖动实时预览）→ 松开鼠标确认；
     一次拖拽即可成图，也可先单击起点再单击终点；斐波扩展需 A/B/C 三点；
     按下后指针移出图表再松开 = 取消本次操作（回滚，无副作用）。 */
  function previewItem() {
    if (!pending || !pending.pts.length) return null;
    var need = window.DRAW_NEED[pending.type] || 2;
    var it = {
      type: pending.type, color: drawings.color, dash: drawings.dash, width: 1.6,
      p1: pending.pts[0]
    };
    /* 斐波预览使用已保存的默认比例，确认后与预览一致 */
    if (pending.type === 'fib' || pending.type === 'fibext') {
      it.levels = drawings.getDefaultLevels(pending.type);
    }
    /* 盈亏工具预览：开仓 = 首击位置（固定），止盈/止损 = 默认价，
     * 矩形右边界 = 鼠标当前位置（pending.cur.i），随右移实时拉伸 */
    if (isPnlType(pending.type)) {
      var ri = (pending.cur && pending.cur.i != null) ? pending.cur.i : pending.pts[0].i;
      var rb = (pending.cur && pending.cur.bi != null) ? pending.cur.bi : pending.pts[0].bi;
      it.p2 = { i: ri, p: pending.tpP, bi: rb };
      it.p3 = { i: ri, p: pending.slP, bi: rb };
      return it;
    }
    if (pending.pts[1]) it.p2 = pending.pts[1];
    if (pending.pts[2]) it.p3 = pending.pts[2];
    if (pending.cur && pending.pts.length < need) {
      if (pending.pts.length === 1 && need >= 2) it.p2 = pending.cur;
      else if (pending.pts.length === 2 && need >= 3) it.p3 = pending.cur;
    }
    return it;
  }

  /* 取光标处的数据点：含弱磁吸（O/C/L/H）与 Shift 水平约束 */
  function drawPointAt(x, y, baseType, baseP) {
    var sn = (state.tool !== 'select') ? snapPriceAt(x, y) : null;
    var py = sn ? sn.y : y;
    var pr = chart.priceAt(py);
    // Shift 锁定水平：线段/趋势线/射线的后续点价格对齐首个点
    if (shiftHeld && baseP != null && isHorizType(baseType)) pr = baseP;
    // K线中央竖轴吸附：锚点索引取整到最近K线中心（与十字光标 Math.round 吸附一致），
    // 保证箭头/端点/文字等落点精确落在K线的竖直中心轴线上，而非两根K线之间的位置
    var pt = { i: Math.round(chart.idxAt(x)), p: pr, y: py };
    pt.bi = anchorBaseIndex(pt.i);   // 周期无关规范坐标：切周期后据此精确还原
    return pt;
  }

  /* 盈亏工具默认止盈/止损距离：开仓价 ±2%（且不小于可视价格范围的 2%），
   * 并裁剪到可视价格区内（留 15% 边距），确保初始止盈/止损线「合适且可见」。
   * 做多：止盈在上(entry+d)、止损在下(entry-d)；做空反之 */
  function defaultPnlPrices(entry, long) {
    var pp = chart.pricePane;
    var vTop = chart.priceAt(pp.y), vBot = chart.priceAt(pp.y + pp.h);
    var range = Math.abs(vBot - vTop);
    var d = Math.max(entry * 0.02, range * 0.02);
    var maxD = Math.min(entry - vBot, vTop - entry);   // 止损/止盈仍留在可视区内
    if (maxD > 0) d = Math.min(d, maxD * 0.85);
    else d = Math.max(d, range * 0.03);                // 开仓贴边时保底可见
    return long ? { tp: entry + d, sl: entry - d } : { tp: entry - d, sl: entry + d };
  }
  function isPnlType(t) { return t === 'longpnl' || t === 'shortpnl'; }

  /* 两段式点击交互（统一模式）：
   * 每次「点击」（按下后在原位松开，位移 < CLICK_TOL）提交一个锚点：
   *   - 单点工具（need=1：hline/text/arrow…）：点击一下即完成画线；
   *   - 多点工具（need=2/3：线段/测量/斐波回撤/拓展…）：点击开始设第 1 点，再次点击确认完成；
   *   - 盈亏工具：点击开仓(定左边界/默认止盈止损) → 再次点击确认右边界成图。
   * 不再支持「点击开始、按住拖动、松开确认」的拖拽成图：按住拖动的松开不提交锚点，
   * 仅在指针相对按下位置位移小于阈值时（即干净点击）才提交。 */

  /* 第一段：按下鼠标 —— 仅启动画线手势 / 刷新预览，不立即确定锚点 */
  function onToolDown(p) {
    var need = window.DRAW_NEED[state.tool] || 2;
    /* Shift 水平约束基准：若已有首锚点（正在绘制中），按下时的预览也须以首锚点价为基准；
     * 否则再次点击确认的瞬间，预览会先跳向光标自由高度（倾斜），随后才拉回水平 —— 明显抖动 */
    var baseP = (pending && pending.pts.length) ? pending.pts[0].p : null;
    var pt = drawPointAt(p.x, p.y, state.tool, baseP);
    lastMouse = { x: p.x, y: p.y };
    // 记录手势开始前的状态（供指针移出图表 = 取消时回滚）与按下起点（供判定「是否干净点击」）
    drawArm = {
      need: need,
      isText: state.tool === 'text',
      downAt: { x: p.x, y: p.y },
      prev: pending ? JSON.parse(JSON.stringify({
        type: pending.type, pts: pending.pts, cur: pending.cur,
        tpP: pending.tpP, slP: pending.slP
      })) : null
    };
    if (drawArm.isText) { requestRender(); return; }
    if (!pending) {
      pending = { type: state.tool, pts: [], cur: { i: pt.i, p: pt.p, bi: pt.bi } };
    } else {
      pending.cur = { i: pt.i, p: pt.p, bi: pt.bi };   // 预览随按下点实时更新
    }
    requestRender();
  }

  /* 第二段：松开鼠标 —— 若为「干净点击」则提交该位置为一个锚点 */
  function onToolUp() {
    if (!drawArm) return;
    var arm = drawArm;
    drawArm = null;
    var pos = lastMouse;
    if (!pos) { requestRender(); return; }

    if (arm.isText) {
      var tp = drawPointAt(pos.x, pos.y, 'text', null);
      openTextEditor(pos.x, tp.y, tp.i, tp.p, null, null, tp.bi);
      return;
    }
    if (!pending) { requestRender(); return; }

    /* 点击判定：指针从按下到松开发生了明显位移 = 按住拖动，非干净点击。
     * 按需求已取消「点击开始、松开确认」的拖拽成图，故拖动松开不提交锚点；
     * 预览已在拖动中实时显示，仅需在目标处再干净地点击一次即可确认该点。 */
    if (arm.downAt) {
      var dx = pos.x - arm.downAt.x, dy = pos.y - arm.downAt.y;
      if (Math.abs(dx) >= CLICK_TOL || Math.abs(dy) >= CLICK_TOL) { requestRender(); return; }
    }

    /* 盈亏工具：首击=固定开仓(左边界)+默认止盈/止损预览，次击=确认右边界成图 */
    if (isPnlType(pending.type)) {
      if (!pending.pts.length) {
        var e0 = drawPointAt(pos.x, pos.y, pending.type, null);
        pending.pts.push({ i: e0.i, p: e0.p, bi: e0.bi });             // p1 = 开仓
        var def = defaultPnlPrices(e0.p, pending.type === 'longpnl');
        pending.tpP = def.tp;                                          // 默认止盈（预览）
        pending.slP = def.sl;                                          // 默认止损（预览）
        pending.cur = { i: e0.i, p: e0.p, bi: e0.bi };
        requestRender();                                               // 保持预览，等待第二次点击确认右边界
        return;
      }
      var cp2 = drawPointAt(pos.x, pos.y, pending.type, null);
      var rightI = Math.max(cp2.i, pending.pts[0].i + 1);   // 右边界至少向右 1 根K线，保证矩形可见
      pending.pts.push({ i: rightI, p: pending.tpP, bi: anchorBaseIndex(rightI) });   // p2 = 止盈（默认价，索引 = 右边界）
      pending.cur = { i: rightI, p: pending.tpP, bi: anchorBaseIndex(rightI) };
      finishPending();
      return;
    }

    /* 通用工具：每次点击提交一个锚点 */
    var baseP = pending.pts.length ? pending.pts[0].p : null;
    var cp = drawPointAt(pos.x, pos.y, pending.type, baseP);
    var last = pending.pts[pending.pts.length - 1];
    // 与已提交的上一锚点几乎重合：忽略本次重复点击，继续等待
    if (last && Math.abs(chart.x(cp.i) - chart.x(last.i)) < 4 && Math.abs(chart.y(cp.p) - chart.y(last.p)) < 4) {
      requestRender();
      return;
    }
    pending.pts.push({ i: cp.i, p: cp.p, bi: cp.bi });
    pending.cur = { i: cp.i, p: cp.p, bi: cp.bi };
    if (pending.pts.length >= arm.need) finishPending();
    else requestRender();
  }

  /* 按下后指针移出图表：取消本次操作，回滚到按下前的状态（无副作用） */
  function cancelDrawArm() {
    if (!drawArm) return;
    var prev = drawArm.prev;
    drawArm = null;
    pending = prev ? { type: prev.type, pts: prev.pts, cur: prev.cur, tpP: prev.tpP, slP: prev.slP } : null;
    state.snap = null;
    requestRender();
  }

  function finishPending() {
    if (!pending) return;
    var need = window.DRAW_NEED[pending.type] || 2;
    /* 盈亏工具仅需 2 个用户锚点（开仓 p1 + 止盈 p2），止损 p3 由下方自动对称生成，
     * 因此完成门槛按 2 点计算，而非 NEED=3 */
    var minPts = (pending.type === 'longpnl' || pending.type === 'shortpnl') ? 2 : need;
    if (pending.pts.length < minPts) return;
    var it = { type: pending.type, p1: pending.pts[0] };
    if (need >= 2) it.p2 = pending.pts[1];
    if (need >= 3) it.p3 = pending.pts[2];   // 盈亏工具无第三用户锚点，保持 undefined，由下方自动生成
    /* 盈亏工具：自动生成止损点 p3（以开仓价 p1 为轴，止盈 p2 的对称位置）
     * 例如做多：p1=entry, p2=TP(上方)，则 p3=SL(下方)，距离 ≈ |TP-entry|
     * p3 与 p2 同索引（右边界），保证止损线与止盈线一样横贯整个矩形 */
    if ((it.type === 'longpnl' || it.type === 'shortpnl') && it.p2 && !it.p3) {
      var entryP = it.p1.p, tpP = it.p2.p;
      var dist = tpP - entryP;              // 止盈距离（正=上方，负=下方）
      var slP = entryP - dist;             // 对称止损
      it.p3 = { i: it.p2.i, p: slP, bi: it.p2.bi };   // 与 p2 同一显示位置，规范坐标直接沿用
    }
    drawings.add(it);
    pending = null;
    setTool('select');
    requestRender();
  }

  /* ================= 画图光标弱磁吸（OHLC） ================= */
  var SNAP_PX = 7;   // 弱磁吸阈值（像素）：仅在该范围内轻微吸附，超出则自由定位
  /* 返回光标附近最近的 K 线 开/收/低/高 价吸附点 {i,p,y,dist}，否则 null */
  function snapPriceAt(x, y) {
    if (!state.data.length) return null;
    var i = Math.round(chart.idxAt(x));
    if (i < 0 || i > chart.maxIndex) return null;
    /* 左侧留白区（顶到可看边界时的空白段）归到最早可看的那根之前，不参与磁吸，
     * 否则光标停在留白区也会吸附出更早 K 线的 OHLC，等于泄漏了被限制的行情。 */
    if (i < chart.firstVisibleIndex()) return null;
    var b = state.data[i];
    if (!b) return null;
    var cands = [b.o, b.c, b.l, b.h];
    var bestY = 0, bestP = 0, bestD = Infinity;
    for (var k = 0; k < cands.length; k++) {
      var yy = chart.y(cands[k]);
      var d = Math.abs(yy - y);
      if (d < bestD) { bestD = d; bestP = cands[k]; bestY = yy; }
    }
    if (bestD <= SNAP_PX) return { i: i, p: bestP, y: bestY, dist: bestD };
    return null;
  }

  /* ================= 图表内文字输入（替代 prompt，全屏下不退出） ================= */
  function openTextEditor(sx, sy, i, pr, initial, item, bi) {
    var inp = $('drawTextInput');
    if (!inp) return;
    inp.value = initial || '';
    inp.dataset.i = i;
    inp.dataset.pr = pr;
    /* 周期无关规范坐标随锚点一起传递，确认创建时写回 p1.bi（编辑已有文字时不变位置） */
    inp.dataset.bi = (typeof bi === 'number' && isFinite(bi)) ? bi : '';
    inp._editing = item || null;
    var host = $('canvasHost');
    var rect = host ? host.getBoundingClientRect() : { width: 800, height: 500 };
    var W = rect.width || (chart.w || 800), H = rect.height || (chart.h || 500);
    var left = Math.max(4, Math.min(sx, W - 150));
    var top = Math.max(4, Math.min(sy - 12, H - 36));
    inp.style.left = left + 'px';
    inp.style.top = top + 'px';
    // 关键修复：移除 hidden 属性，否则 [hidden]{display:none !important} 会覆盖 .on 的显示，
    // 导致文字输入框在真实浏览器中不可见（“点击文字选项后无反应”）
    inp.hidden = false;
    inp.classList.add('on');
    setTimeout(function () { try { inp.focus(); inp.select(); } catch (e) { } }, 0);
  }
  function commitText() {
    var inp = $('drawTextInput');
    if (!inp || !inp.classList.contains('on')) return;
    var t = inp.value;
    var editing = inp._editing;
    inp.classList.remove('on');
    inp.hidden = true;
    inp._editing = null;
    if (editing) {
      if (String(t).trim() !== '') { editing.text = t; requestRender(); }
      else requestRender();
      return;
    }
    if (String(t).trim() === '') { setTool('select'); return; }
    var biV = parseFloat(inp.dataset.bi);
    if (!isFinite(biV)) biV = anchorBaseIndex(+inp.dataset.i);   // 兼容旧入口：无 bi 时按当前周期换算
    drawings.add({ type: 'text', p1: { i: +inp.dataset.i, p: +inp.dataset.pr, bi: biV }, text: t });
    setTool('select');
    requestRender();
  }
  function cancelText() {
    var inp = $('drawTextInput');
    if (!inp || !inp.classList.contains('on')) return;
    var editing = inp._editing;
    inp.classList.remove('on');
    inp.hidden = true;
    inp._editing = null;
    if (editing) { requestRender(); return; }
    setTool('select');
  }

  /* ================= 图表交互 ================= */
  function mousePos(e) {
    var r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function bindChart() {
    canvas.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    canvas.addEventListener('mouseleave', function () {
      cancelDrawArm();                       // 按下后移出图表：取消本次画线操作
      chart.mouse = null; hoverOverlay = null; state.snap = null; requestRender(); updateLegend();
    });
    canvas.addEventListener('wheel', function (e) {
      e.preventDefault();
      var p = mousePos(e);
      chart.zoomAt(p.x, e.deltaY < 0 ? 1.12 : 1 / 1.12);
      // 滚轮缩放后的回卷跟随：复用 followLatest 的判断——
      // 只有当最新K线已越过「固定位置」右侧时才回卷到该位置；
      // 若是手动平移（最新K线在固定位置左侧）则保持视口不动，不被强行拽回。
      if (state.follow) followLatest(state.idx);
      requestRender();
    }, { passive: false });
    canvas.addEventListener('dblclick', function (e) {
      var p = mousePos(e);
      // 双击价格轴：纵轴复位（缩放与平移一起清零，并恢复「固定」= 区间交回自动计算）
      if (chart.hitAxisY(p.x)) {
        chart.resetPriceZoom();
        updateLegend();
        requestRender();
        toast('纵轴已复位（恢复自动区间）');
        return;
      }
      var hit = drawings.hitTest(chart, p.x, p.y);
      if (!hit) return;
      var it = drawings.getById(hit.id);
      if (!it) return;
      if (it.type === 'text') {
        openTextEditor(chart.x(it.p1.i), chart.y(it.p1.p), it.p1.i, it.p1.p, it.text || '', it);
      } else if (it.type === 'fib' || it.type === 'fibext') {
        openFibModal(it);
      }
    });
    canvas.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      var p = mousePos(e);
      // 命中挂单线 → 菜单仅「撤销此挂单」；命中空白图表 → 菜单仅「限价/突破」下单（均不显示价格）
      var hit = overlayHitTest(p.x, p.y);
      var orderId = (hit && hit.kind === 'order') ? hit.id : null;
      openCtxMenu(p.x, p.y, chart.priceAt(p.y), orderId);
    });
    // 图表内文字输入框：回车仅换行（textarea 默认行为，不拦截）；Esc 取消；点击输入框外（失焦）提交确认
    var textInput = $('drawTextInput');
    if (textInput) {
      textInput.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') { e.preventDefault(); cancelText(); }
      });
      // 随输入自动增高（支持多行文字）
      textInput.addEventListener('input', function () {
        textInput.style.height = 'auto';
        textInput.style.height = Math.min(textInput.scrollHeight, 160) + 'px';
      });
      textInput.addEventListener('blur', function () { commitText(); });
    }
  }

  /* ================= 右键菜单（空白=两项下单 / 挂单线=仅撤销，均不显示价格） ================= */
  function openCtxMenu(x, y, price, orderId) {
    if (!state.data.length || price == null || !isFinite(price)) return;
    var menu = $('ctxMenu');
    var a = $('cmA'), b = $('cmB'), c = $('cmC');
    ctxPrice = price;
    if (orderId != null) {
      // 命中挂单线：只显示「撤销此挂单」，隐藏两个下单入口
      if (a) a.hidden = true;
      if (b) b.hidden = true;
      if (c) {
        c.hidden = false;
        c.textContent = '撤销此挂单 #' + orderId;
        c.dataset.a = 'cancel-' + orderId;
        c.className = 'cm-item danger';
      }
    } else {
      // 空白图表：只显示「限价 xx / 突破 xx」两个下单项（精简，不含价格尾注）
      var mkt = engine.price();
      if (a) {
        a.hidden = false;
        if (mkt != null && price > mkt) {
          a.textContent = '限价做空'; a.dataset.a = 'limit-sell'; a.className = 'cm-item sell';
        } else {
          a.textContent = '限价做多'; a.dataset.a = 'limit-buy'; a.className = 'cm-item buy';
        }
      }
      if (b) {
        b.hidden = false;
        if (mkt != null && price > mkt) {
          b.textContent = '突破做多'; b.dataset.a = 'stop-buy'; b.className = 'cm-item buy';
        } else {
          b.textContent = '突破做空'; b.dataset.a = 'stop-sell'; b.className = 'cm-item sell';
        }
      }
      if (c) { c.hidden = true; c.dataset.a = ''; }
    }
    menu.hidden = false;
    var mw = menu.offsetWidth || 180, mh = menu.offsetHeight || 60;
    var hw = host.clientWidth || 800, hh = host.clientHeight || 500;
    menu.style.left = Math.max(0, Math.min(x + 2, hw - mw - 4)) + 'px';
    menu.style.top = Math.max(0, Math.min(y + 2, hh - mh - 4)) + 'px';
  }
  function closeCtxMenu() {
    var m = $('ctxMenu'); if (m) m.hidden = true;
    var c = $('cmC'); if (c) c.hidden = true;   // 复位撤销入口，避免残留显示
  }

  function bindContextMenu() {
    var menu = $('ctxMenu');
    menu.addEventListener('click', function (e) {
      var b = e.target.closest('.cm-item');
      if (!b) return;
      ctxAction(b.dataset.a);
    });
    // 点击别处 / Esc / 滚动 关闭
    document.addEventListener('mousedown', function (e) {
      if (menu.hidden) return;
      if (e.target && e.target.closest && e.target.closest('#ctxMenu')) return;
      closeCtxMenu();
    });
    canvas.addEventListener('wheel', closeCtxMenu);
  }

  function ctxAction(a) {
    closeCtxMenu();
    if (!a) return;
    // 撤销单笔挂单：cancel-<id>
    var parts = String(a).split('-');
    if (parts[0] === 'cancel') {
      var id = Number(parts.slice(1).join('-'));
      if (!isFinite(id)) return;
      var ok = engine.cancelOrder(id);
      if (ok) { afterMutation(); toast('已撤销挂单 #' + id, 'ok'); }
      else toast('挂单 #' + id + ' 已不可撤销', 'err');
      return;
    }
    if (ctxPrice == null) return;
    if (parts.length !== 2) return;
    submitCtxOrder(parts[0], parts[1]);
  }

  function submitCtxOrder(type, side) {
    if (ctxPrice == null || !state.data.length) return;
    var r = engine.submit({
      type: type, side: side,
      qty: 1,
      price: ctxPrice
    });
    if (!r.ok) { toast(r.msg, 'err'); return; }
    afterMutation();
    toast((type === 'limit' ? '限价' : 'Stop') + (side === 'buy' ? '买入' : '卖出') +
      '挂单 #' + r.id + ' @' + fmt(ctxPrice), 'ok');
  }

  function onDown(e) {
    if (e.button !== 0) return;
    // 文字编辑器打开时，先提交/关闭，避免重复触发
    if ($('drawTextInput') && $('drawTextInput').classList.contains('on')) { commitText(); return; }
    shiftHeld = e.shiftKey;
    var p = mousePos(e);
    lastMouse = { x: p.x, y: p.y };

    // 右侧价格轴：上下拖动缩放纵轴
    if (chart.hitAxisY(p.x)) { drag = { mode: 'axisY', lastY: p.y }; return; }

    // 画线模式：两段式点击交互（第一次点击开始 → 再次点击确认）
    if (state.tool !== 'select') {
      /* 隐藏态（Tab）下用画线工具落笔 —— 先把画线层显示回来再画。
       * 否则第一笔的预览、第二笔的确认全在「看不见」的状态下发生，等于白点。
       * 这是隐藏唯一的自动恢复入口：选中 / 拖动 / 右键等操作都不会触发它。 */
      if (drawings.hidden) toggleDrawingsVisible();
      onToolDown(p);
      return;
    }

    // 拖拽挂单 / 止损止盈线 / 开仓线（拖开仓线到目标位 = 设置止盈或止损）
    var oh = overlayHitTest(p.x, p.y);
    if (oh) { drawings.removeMeasure(); drag = { mode: 'overlay', hit: oh, startY: p.y, moved: false, price: null }; return; }

    // 选中画线
    var hit = drawings.hitTest(chart, p.x, p.y);
    if (hit) {
      if (drawings.getById(hit.id).type !== 'measure' && drawings.removeMeasure()) requestRender();
      drawings.selectedId = hit.id;
      var it = drawings.getById(hit.id);
      /* 矩形（无边框）专属拖动模式（两套并存）：
       *   handle -1~-4 = 四角缩放（自由改变横纵尺寸，对角固定）
       *   handle -5    = 左右拉伸（仅横向伸缩，上下宽度恒定）
       *   其余边缘     = 整体拖动 */
      var rmode = null;
      if (it.type === 'rect') {
        rmode = (hit.handle <= -1 && hit.handle >= -4) ? 'rectCorner'
              : (hit.handle === -5) ? 'rectSide' : 'rectMove';
      }
      /* 2026-09-20 晚：旧版在这里会顺手把历史遗留的小数索引取整回 K 线中心——
       * 那是「二次交互锁中心」机制的一部分。现在二次交互完全自由（小数索引合法），
       * 该规范化随之删除；历史数据里的小数索引原样保留、拖动如常。 */
      drag = {
        mode: rmode || (hit.handle >= 0 ? 'handle' : 'body'),
        id: hit.id, handle: hit.handle,
        start: { x: p.x, y: p.y },
        orig: JSON.parse(JSON.stringify({ p1: it.p1, p2: it.p2, p3: it.p3 }))
      };
      requestRender();
      return;
    }

    drawings.selectedId = null;
    if (drawings.removeMeasure()) requestRender();   // 测量标注：点击图表其他位置自动消失
    drag = { mode: 'pan', lastX: p.x, lastY: p.y };
    state.follow = false;                    // 手动平移后暂停跟随，向前步进时恢复
    requestRender();
  }

  function onMove(e) {
    if (!state.data.length) return;
    shiftHeld = !!e.shiftKey;
    var p = mousePos(e);
    lastMouse = { x: p.x, y: p.y };
    if (e.clientX != null) lastMoveEvt = { clientX: e.clientX, clientY: e.clientY };
    var inside = p.x >= 0 && p.y >= 0 && p.x <= chart.w && p.y <= chart.h;
    /* 光标横向吸附：**仅在未拖动时生效** —— 十字光标 x 对齐最近K线的中央竖轴
     * （最小步进 = 一根K线宽），游标不会落在K线之间的空隙；纵向 y 始终自由。
     *
     * ⚠ 拖动期间刻意不吸附（2026-09-20 手感修复）：吸附的最小步进是一整根 K 线
     *   （实测 5 分钟周期 cw≈7.4px），拖动时光标会「每 7.4px 才跳一格、中间完全静止」，
     *   手上就是一卡一卡的顿挫。拖动是鼠标的直接延伸，必须逐像素连续跟随。
     * 2026-09-20 晚：松手也不再吸附回 K 线中心（用户要求二次交互完全自由），
     *   早先的「松手吸附 + 金色提示线」机制已整体删除；拖动中与松手后的锚点
     *   都可以落在两根K线之间。松手后 drag 清空，十字光标恢复横向吸附。 */
    var mx = p.x;
    var snapX = !drag && state.snapCursor;
    if (inside && snapX) {
      var pl0 = chart.plot;
      if (p.x >= pl0.x && p.x <= pl0.x + pl0.w) mx = chart.x(Math.round(chart.idxAt(p.x)));
    }
    chart.mouse = inside ? { x: mx, y: p.y } : null;
    updateLegend();

    // 弱磁吸：画图工具激活 或 正在拖动图形/挂单线（二次编辑）时，
    // 光标价格轻微吸附到该 K 线 开/收/低/高 价（阈值内，不强制对齐）
    state.snap = null;
    var editDrag = drag && (drag.mode === 'handle' || drag.mode === 'body' || drag.mode === 'overlay');
    if (inside && (state.tool !== 'select' || editDrag)) {
      var sn0 = snapPriceAt(p.x, p.y);
      if (sn0) {
        state.snap = sn0;
        chart.mouse = { x: mx, y: sn0.y };   // 十字光标也轻微吸附，提供视觉反馈
      }
    }

    // 画线预览：跟随鼠标
    if (pending) {
      var curP = chart.priceAt(p.y);
      if (state.snap) curP = state.snap.p;
      if (shiftHeld && pending.pts.length >= 1 && isHorizType(pending.type)) curP = pending.pts[0].p;
      pending.cur = { i: Math.round(chart.idxAt(p.x)), p: curP };   // 预览同样对齐K线中央竖轴
      requestRender();
      return;
    }

    if (!drag) {
      if (inside && state.tool === 'select') {
        // 价格轴 / 挂单持仓线 / 画线 的光标反馈
        var onAxis = chart.hitAxisY(p.x);
        var oh = onAxis ? null : overlayHitTest(p.x, p.y);
        hoverOverlay = oh;
        var hh = oh ? null : drawings.hitTest(chart, p.x, p.y);
        drawings.hoverId = hh ? hh.id : null;
        if (onAxis) canvas.style.cursor = 'ns-resize';
        else if (hh && hh.handle === -5) canvas.style.cursor = 'ew-resize';   // 矩形左右拉伸区
        /* 矩形四角缩放：左上/右下 = 斜向光标，右上/左下 = 另一斜向（与左右拉伸区分） */
        else if (hh && (hh.handle === -1 || hh.handle === -3)) canvas.style.cursor = 'nwse-resize';
        else if (hh && (hh.handle === -2 || hh.handle === -4)) canvas.style.cursor = 'nesw-resize';
        /* 其余命中（含已选中矩形的整块拖动区 -6）统一为 move */
        else canvas.style.cursor = (oh || hh) ? (oh ? 'ns-resize' : 'move') : 'default';
      } else {
        hoverOverlay = null;
        drawings.hoverId = null;
      }
      requestRender();
      return;
    }

    if (drag.mode === 'pan') {
      chart.panBy(p.x - drag.lastX);
      drag.lastX = p.x;
      /* 纵向：纵轴一旦被拖过右侧价格轴（priceFixed=false，2026-09-21 需求），
       * 上下拖动图表即平移整个价格区间；仍处于「固定」态则纵向不动
       * （区间完全由可见 K 线自动决定，拖动不会把它带偏）。
       * 注意此时竖向比例尺已冻结（chart.priceFrozen，见 zoomPriceBy/priceBase），
       * 所以本次横向平移**不会**改动竖直方向的比例，只把内容左右挪动。 */
      if (!chart.priceFixed) {
        chart.panPriceBy(p.y - drag.lastY);
        updateLegend();
      }
      drag.lastY = p.y;
    } else if (drag.mode === 'axisY') {
      // 价格轴上下拖动：向上拖 = 拉近（价格方向放大）
      chart.zoomPriceBy(p.y - drag.lastY);
      drag.lastY = p.y;
      updateLegend();    // 时间标签实时显示纵轴缩放倍数
    } else if (drag.mode === 'handle') {
      var dh = drawings.getById(drag.id);
      if (dh) {
        var pt = drag.handle === 0 ? dh.p1 : (drag.handle === 1 ? dh.p2 : dh.p3);
        if (pt) {
          if (isPnlType(dh.type) && drag.handle >= 1) {
            /* 盈亏工具：止盈/止损线「自由拖动」——
             * 水平分量移动「右边界」（p2/p3 索引同步，≥ p1.i+1，扩大/缩小盈亏计算范围）
             * 垂直分量调整该线价格（磁吸优先）；开仓线与左边界固定不动 */
            var rbI = Math.max(chart.idxAt(p.x), dh.p1.i + 1);
            dh.p2.i = rbI;
            if (dh.p3) dh.p3.i = rbI;
            var rbB = anchorBaseIndex(rbI);        // 右边界变更后同步规范坐标（周期无关）
            dh.p2.bi = rbB;
            if (dh.p3) dh.p3.bi = rbB;
            pt.p = state.snap ? state.snap.p : chart.priceAt(p.y);
          } else {
            /* 拖端点（二次交互）：**全程自由**——索引不取整、松手也不吸附
             * （2026-09-20 晚用户要求：二次交互不需要锁定 K 线中心）。
             * 拖动中逐帧取整会导致最小步进=一整根 K 线（一卡一卡），早已废除；
             * 现在连松手吸附也一并撤销，锚点落在哪就是哪，只受 7px 弱磁吸影响。 */
            pt.i = chart.idxAt(p.x);
            syncAnchorBi(pt);                      // 索引变更后同步规范坐标（周期无关）
            /* Shift 水平约束：线段/趋势线/射线拖端点时，把「被拖端」的价格对齐「静止端」，
             * 两端等高 → 线段立即被拉平（无论原线段是否倾斜）。
             * 旧逻辑取的是被拖端自身的原价（价格不变），斜线段拖完仍然是斜的，故改为对齐静止端。
             * 静止端在拖动中不会被修改，因此直接读 dh 上的实时值即为它的原始价格。 */
            if (shiftHeld && isHorizType(dh.type)) {
              var stillP = (drag.handle === 0) ? dh.p2 : dh.p1;   // 另一端 = 静止端
              if (stillP && stillP.p != null) pt.p = stillP.p;
              else pt.p = (drag.handle === 0 ? drag.orig.p1 : drag.orig.p2).p;   // 理论上不可达，兜底
            } else {
              // 磁吸优先：吸附到该 K 线最近的 开/收/低/高 价，否则自由定位
              pt.p = state.snap ? state.snap.p : chart.priceAt(p.y);
            }
          }
        }
      }
    } else if (drag.mode === 'body') {
      var db = drawings.getById(drag.id);
      if (db) {
        if (isPnlType(db.type)) {
          /* 盈亏工具：开仓/左边界固定，禁止整体平移（只能调整右边界） */
        } else if (isArrowType(db.type)) {
          /* 箭头是单点标记（图形整体以 p1 为中心）：拖动箭身时直接把箭头中心绑定到光标上，
           * 横向**自由跟手**（不取整、松手也不吸附）、纵向取光标所在价位（磁吸优先）——
           * 忽略抓取点偏移，箭头中心与十字光标逐帧重合、零滞后不错位。 */
          db.p1.i = chart.idxAt(p.x);
          db.p1.p = state.snap ? state.snap.p : chart.priceAt(p.y);
          syncAnchorBi(db.p1);                 // 索引变更后同步规范坐标（周期无关）
        } else {
          var di = chart.idxAt(p.x) - chart.idxAt(drag.start.x);
          /* 整体平移（二次交互）：**全程自由**——位移量不取整、松手也不吸附
           * （2026-09-20 晚用户要求：二次交互不需要锁定 K 线中心）。
           * 拖动中取整会把位移粒度变成整根 K 线（顿挫感极强），早已废除；
           * 现在松手同样保持自由，两端位移一致、跨度与形状原样保持。 */
          // Shift 锁定水平：整体只沿水平轴平移（价格位移归零）；否则按磁吸后的落点计算位移
          var dp = (shiftHeld && isHorizType(db.type))
            ? 0
            : chart.priceAt(state.snap ? state.snap.y : p.y) - chart.priceAt(drag.start.y);
          db.p1.i = drag.orig.p1.i + di;
          db.p1.p = drag.orig.p1.p + dp;
          if (db.p2 && drag.orig.p2) {
            db.p2.i = drag.orig.p2.i + di;
            db.p2.p = drag.orig.p2.p + dp;
          }
          if (db.p3 && drag.orig.p3) {
            db.p3.i = drag.orig.p3.i + di;
            db.p3.p = drag.orig.p3.p + dp;
          }
          syncAnchorBi(db.p1); syncAnchorBi(db.p2); syncAnchorBi(db.p3);   // 平移后同步规范坐标
        }
      }
    } else if (drag.mode === 'rectMove' || drag.mode === 'rectSide' || drag.mode === 'rectCorner') {
      /* 矩形（无边框）专属拖动（两套缩放方式并存）：
       *  rectMove   —— 整体平移：p1/p2 同步位移，形状完全不变；
       *  rectSide   —— 左右拉伸：仅改变被抓左/右边界的索引，两端价格原样保留
       *                → 上下宽度绝对恒定，任何上下拖动都不产生纵向伸缩；
       *  rectCorner —— 四角缩放：被拖角的横纵坐标随光标自由变化（对角固定不动），
       *                可同时改变宽度与高度。 */
      var rb = drawings.getById(drag.id);
      if (rb) {
        var o1 = drag.orig.p1, o2 = drag.orig.p2;
        /* 抓取边在按下时一次性判定（用原始锚点位置），拖动过程中不再翻转，
         * 否则边界互相越过会导致「抓的那条边」跳变 */
        if (drag.grabLeft == null) {
          drag.grabLeft = Math.abs(drag.start.x - chart.x(o1.i)) <= Math.abs(drag.start.x - chart.x(o2.i));
        }
        if (drag.mode === 'rectMove') {
          var mdi = chart.idxAt(p.x) - chart.idxAt(drag.start.x);
          var mdp = chart.priceAt(state.snap ? state.snap.y : p.y) - chart.priceAt(drag.start.y);
          rb.p1.i = o1.i + mdi; rb.p2.i = o2.i + mdi;
          rb.p1.p = o1.p + mdp; rb.p2.p = o2.p + mdp;
          syncAnchorBi(rb.p1); syncAnchorBi(rb.p2);
        } else if (drag.mode === 'rectSide') {
          /* 左右拉伸：只更新被抓边界的索引，两端价格恒定（o1.p / o2.p 原样保留）。
           * 尺寸下限 + 定向钳制：被抓边与对边至少相距 1 根 K 线，且只停在对边
           * 的己侧——拖过对边时停在对边内侧一根处，不翻转、不缩成竖线。 */
          var tx = chart.idxAt(p.x);
          var fixI5 = drag.grabLeft ? o2.i : o1.i;          // 对边（固定侧）索引
          if (drag.grabLeft ? tx > fixI5 - 1 : tx < fixI5 + 1) tx = drag.grabLeft ? fixI5 - 1 : fixI5 + 1;
          if (drag.grabLeft) {
            rb.p2.i = o2.i; rb.p2.p = o2.p;      // 右边界固定
            rb.p1.i = tx; rb.p1.p = o1.p; syncAnchorBi(rb.p1);
          } else {
            rb.p1.i = o1.i; rb.p1.p = o1.p;      // 左边界固定
            rb.p2.i = tx; rb.p2.p = o2.p; syncAnchorBi(rb.p2);
          }
        } else {
          /* 四角缩放：handle 按「外接盒几何方位」编码（-1 左上 / -2 右上 / -3 右下 / -4 左下）。
           *
           * ⚠ 关键：矩形只有 p1/p2 两个**对角**锚点，「右上 / 左下」是**虚拟角**——
           * 由「一侧锚点的索引 + 另一侧锚点的价格」拼成，并不存在对应的真实锚点。
           * 旧版按「被拖的是 p1 还是 p2」一刀切（cornerPt），拖右上/左下时会把
           * 对角锚点**整体**搬向光标：比如 p1=左上、p2=右下的矩形，拖右上角实际
           * 移动的是右下锚点 → 其价格跟着光标跑到顶边 → 高度瞬间塌成 0（左下同理
           * 塌宽度/高度）。2026-09-20 修复：**横纵两轴各自独立选锚点**——
           *   索引轴跟随被抓角的左右侧、价格轴跟随被抓角的上下侧，互不干扰；
           *   拖右上 = 「右侧锚点的索引」+「上侧锚点的价格」随光标走，
           *   对角（左侧索引 + 下侧价格）保持原值 → 宽高恒等于「光标 − 对角」。
           * 另加尺寸下限（合理范围）：宽度 ≥ 1 根 K 线、高度 ≥ 4px，
           * 被拖边永远不会塌进对角，矩形不会缩成一条线或一个点。 */
          if (drag.idxIsP1 === undefined) {
            /* 按下时一次性定档（用原始锚点位置），拖动中不翻转 */
            var leftIsP1 = chart.x(o1.i) <= chart.x(o2.i);
            var topIsP1 = chart.y(o1.p) <= chart.y(o2.p);
            var isLeft = drag.handle === -1 || drag.handle === -4;   // 左上 / 左下
            var isTop  = drag.handle === -1 || drag.handle === -2;   // 左上 / 右上
            drag.idxIsP1 = isLeft ? leftIsP1 : !leftIsP1;   // 索引跟随光标的锚点
            drag.prcIsP1 = isTop ? topIsP1 : !topIsP1;      // 价格跟随光标的锚点
            drag.idxLeft = isLeft;                          // 被拖边在对角的哪一侧（钳制定向用）
            drag.prcTop = isTop;
          }
          var fixI = drag.idxIsP1 ? o2.i : o1.i;            // 对角锚点：索引固定
          var fixP = drag.prcIsP1 ? o2.p : o1.p;            // 对角锚点：价格固定
          /* 尺寸下限 + 定向钳制：宽度 ≥ 1 根 K 线、高度 ≥ 4px，且被拖边只停在对角的
           * **己侧**——光标即使甩到对角另一边也不会翻转矩形、更不会缩成线/点。
           * ⚠ 方向必须来自被抓角的方位（drag.idxLeft / drag.prcTop），不能看光标
           * 在对角哪一侧——否则甩过对角的瞬间钳制方向反转，矩形会翻转。 */
          var cix = chart.idxAt(p.x);
          if (drag.idxLeft ? cix > fixI - 1 : cix < fixI + 1) cix = drag.idxLeft ? fixI - 1 : fixI + 1;
          /* 价格钳制在像素空间做（priceAt↔y 互逆且单调）：弱磁吸价先转回像素，
           * 离对边不足 4px 就推到己侧 4px 处，再换算回价格 */
          var cpy = chart.y(state.snap ? state.snap.p : chart.priceAt(p.y));
          var fixY = chart.y(fixP);
          if (drag.prcTop ? cpy > fixY - 4 : cpy < fixY + 4) cpy = drag.prcTop ? fixY - 4 : fixY + 4;
          var cpx = chart.priceAt(cpy);
          if (drag.idxIsP1) {
            rb.p1.i = cix; rb.p2.i = fixI; syncAnchorBi(rb.p1); syncAnchorBi(rb.p2);
          } else {
            rb.p2.i = cix; rb.p1.i = fixI; syncAnchorBi(rb.p1); syncAnchorBi(rb.p2);
          }
          if (drag.prcIsP1) { rb.p1.p = cpx; rb.p2.p = fixP; }
          else { rb.p2.p = cpx; rb.p1.p = fixP; }
        }
      }
    } else if (drag.mode === 'overlay') {
      // 磁吸：拖动挂单 / 止盈止损 / 开仓线时同样吸附到最近 OHLC
      var price = state.snap ? state.snap.p : chart.priceAt(p.y);
      if (price > 0) {
        if (drag.hit.kind === 'order') engine.modifyOrder(drag.hit.id, { price: price });
        else if (drag.hit.part === 'sl') engine.modifyPosition(drag.hit.id, { sl: price });
        else if (drag.hit.part === 'tp') engine.modifyPosition(drag.hit.id, { tp: price });
        else if (drag.hit.part === 'entry') {
          // 拖开仓线：不立即生效，先记录预览价；超过阈值才算有意拖动
          if (Math.abs(p.y - drag.startY) > 4) drag.moved = true;
          drag.price = price;
        }
      }
    }
    requestRender();
  }

  function onUp(e) {
    /* 用松开瞬间的鼠标坐标刷新 lastMouse：
     * 快速甩动/快速拖拽画线时，最后一次 mousemove 可能未及时送达，导致
     * onToolUp 里读到的 lastMouse 仍停留在起点附近，造成终点与起点几乎重合
     * （测量/斐波/盈亏等工具"两点重叠"）。直接用 mouseup 事件的坐标最可靠。 */
    if (e && e.clientX != null && canvas) {
      var r = canvas.getBoundingClientRect();
      if (r && r.width) lastMouse = { x: e.clientX - r.left, y: e.clientY - r.top };
    }
    // 画线：松开鼠标 = 确认（未在按下状态则忽略，不影响拖拽逻辑）
    if (drawArm) { onToolUp(); }
    if (!drag) return;
    if (drag.mode === 'overlay') {
      // 松手：若拖的是开仓线，按拖动方向决定设置止盈还是止损
      if (drag.hit.kind === 'position' && drag.hit.part === 'entry' && drag.moved && drag.price > 0) {
        var pos = null;
        for (var pi = 0; pi < engine.positions.length; pi++) {
          if (engine.positions[pi].id === drag.hit.id) { pos = engine.positions[pi]; break; }
        }
        if (pos) {
          var isTP = (pos.side === 'buy') === (drag.price > pos.entry);
          var patch = {};
          patch[isTP ? 'tp' : 'sl'] = drag.price;
          engine.modifyPosition(drag.hit.id, patch);
          toast('已设置' + (isTP ? '止盈' : '止损') + ' ' + fmt(drag.price), 'ok');
        }
      }
      saveSnapshot(state.idx);
      markStructure();
    }
    /* 2026-09-20 晚：松手吸附已整体撤销——二次交互落点保持拖动中的自由位置，
     * 不再吸回 K 线中心；早先的 snappedUp / 提示线复位逻辑一并删除。 */
    drag = null;
    state.snap = null;
    requestRender();
  }

  /* ---- 挂单 / 持仓线命中 ---- */
  function overlayHitTest(x, y) {
    if (!engine || !state.data.length) return null;
    var pl = chart.plot;
    if (x < pl.x || x > pl.x + pl.w) return null;
    var tol = 5, i;
    var pend = engine.pendingOrders();
    for (i = 0; i < pend.length; i++) {
      if (Math.abs(chart.y(pend[i].price) - y) <= tol) return { kind: 'order', id: pend[i].id, part: 'price' };
    }
    var pos = engine.positions;
    for (i = 0; i < pos.length; i++) {
      var parts = [['entry', pos[i].entry], ['sl', pos[i].sl], ['tp', pos[i].tp]];
      for (var k = 0; k < parts.length; k++) {
        var v = parts[k][1];
        if (v == null || !(v > 0)) continue;
        if (Math.abs(chart.y(v) - y) <= tol) return { kind: 'position', id: pos[i].id, part: parts[k][0] };
      }
    }
    return null;
  }

  /* ---- 绘制挂单 / 持仓覆盖层 ---- */
  function drawOverlays(ctx, c) {
    if (!engine || !state.data.length) return;
    var pl = c.plot, pp = c.pricePane;
    ctx.save();
    ctx.beginPath();
    ctx.rect(pl.x, pl.y, pl.w, pl.h);
    ctx.clip();
    ctx.font = '10px ' + FONT;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    function line(price, color, dashed, label, thick) {
      var y = c.y(price);
      if (y < pp.y - 4 || y > pp.y + pp.h + 4) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = thick ? 2.2 : 1.3;
      ctx.setLineDash(dashed ? [5, 4] : []);
      ctx.beginPath();
      ctx.moveTo(pl.x, y);
      ctx.lineTo(pl.x + pl.w, y);
      ctx.stroke();
      ctx.setLineDash([]);
      var w = ctx.measureText(label).width + 10;
      ctx.fillStyle = color;
      ctx.fillRect(pl.x + 4, y - 8, w, 16);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, pl.x + 9, y + 1);
    }

    // 持仓
    var cur = engine.price();
    engine.positions.forEach(function (p) {
      var hot = drag && drag.mode === 'overlay' && drag.hit.kind === 'position' && drag.hit.id === p.id;
      var dir = p.side === 'buy' ? 1 : -1;
      var fl = (cur - p.entry) * p.qty * dir;
      /* 浮动盈亏同样只显示百分比（2026-09-20 需求：盈亏信息统一用百分比，不显示金额），
       * 与历史列表 / 收藏夹走同一个 pctTxtOf()，名义价值 = |开仓价| × |手数|。 */
      var flTxt = pctTxtOf(fl, p.entry, p.qty);
      var base = (p.side === 'buy' ? '多 ' : '空 ') + trimNum(p.qty) + ' @' + fmt(p.entry);
      // 悬停开仓线时提示可拖动设置止盈止损
      var hov = hoverOverlay && hoverOverlay.kind === 'position' && hoverOverlay.id === p.id && hoverOverlay.part === 'entry';
      line(p.entry, '#4c8dff', false, base + (flTxt ? '  ' + flTxt : '') + (hov ? '  ↕拖动设止盈/止损' : ''), hot && drag.hit.part === 'entry');
      if (p.sl > 0) line(p.sl, '#fa541c', true, '止损 ' + fmt(p.sl), hot && drag.hit.part === 'sl');
      if (p.tp > 0) line(p.tp, '#a855f7', true, '止盈 ' + fmt(p.tp), hot && drag.hit.part === 'tp');

      // 拖开仓线的实时预览：按拖到开仓价的哪一侧，显示将设置的止盈/止损
      if (hot && drag.hit.part === 'entry' && drag.moved && drag.price > 0) {
        var isTP = (p.side === 'buy') === (drag.price > p.entry);
        line(drag.price, isTP ? '#a855f7' : '#fa541c', true,
          '松手设置' + (isTP ? '止盈 ' : '止损 ') + fmt(drag.price), true);
      }

      // 开仓标记
      var mx = c.x(p.entryIdx), my = c.y(p.entry);
      if (mx >= pl.x - 10 && mx <= pl.x + pl.w + 10) {
        ctx.fillStyle = p.side === 'buy' ? '#4c8dff' : '#a855f7';
        ctx.beginPath();
        if (p.side === 'buy') { ctx.moveTo(mx, my + 3); ctx.lineTo(mx - 4, my + 11); ctx.lineTo(mx + 4, my + 11); }
        else { ctx.moveTo(mx, my - 3); ctx.lineTo(mx - 4, my - 11); ctx.lineTo(mx + 4, my - 11); }
        ctx.closePath();
        ctx.fill();
      }
    });

    // 挂单
    engine.pendingOrders().forEach(function (o) {
      var hot = drag && drag.mode === 'overlay' && drag.hit.kind === 'order' && drag.hit.id === o.id;
      var tn = o.type === 'limit' ? '限价' : 'Stop';
      var label = (o.side === 'buy' ? '多 ' : '空 ') + tn + ' ' + trimNum(o.qty) + ' @' + fmt(o.price);
      if (o.sl > 0) label += ' SL' + fmt(o.sl);
      if (o.tp > 0) label += ' TP' + fmt(o.tp);
      line(o.price, '#f0a020', true, label, hot);
    });

    // 历史成交标记（开仓箭头 / 平仓叉号 / 开平仓连线，默认常开）
    drawMarks(ctx, c);

    // 弱磁吸提示：画图或二次编辑拖动时，光标吸附到 K 线 O/C/L/H 时画一条淡线 + 圆点
    if (state.snap) {
      var sy = c.y(state.snap.p);
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,.28)';
      ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(pl.x, sy); ctx.lineTo(pl.x + pl.w, sy); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#ffd54a';
      ctx.beginPath(); ctx.arc(c.x(state.snap.i), sy, 3.2, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    // 两段式画线「待确认」反馈：按下期间高亮已确定锚点（黄）与当前光标点（蓝）
    if (drawArm) {
      var marks = [];
      if (pending) {
        for (var mi = 0; mi < pending.pts.length; mi++) marks.push(pending.pts[mi]);
        marks.push(pending.cur);
      } else if (lastMouse) {
        marks.push({ i: c.idxAt(lastMouse.x), p: c.priceAt(lastMouse.y) });
      }
      ctx.save();
      for (var mk = 0; mk < marks.length; mk++) {
        var q = marks[mk];
        if (!q) continue;
        var qx = c.x(q.i), qy = c.y(q.p);
        ctx.beginPath(); ctx.arc(qx, qy, 3.6, 0, Math.PI * 2);
        ctx.fillStyle = mk === 0 ? '#ffd54a' : '#4c8dff';
        ctx.fill();
        ctx.strokeStyle = 'rgba(10,14,21,.85)'; ctx.lineWidth = 1; ctx.stroke();
      }
      ctx.restore();
    }

    ctx.restore();
  }
  function trimNum(n) { return String(Math.round(n * 10000) / 10000); }

  /* ---- 历史成交标记 ---- */
  var MK = { buy: '#e34d59', sell: '#2ebd85', win: '#e34d59', loss: '#2ebd85' };

  function drawMarks(ctx, c) {
    var pl = c.plot, cur = state.idx;
    /* 可见索引区间（含 60px 余量）——先把区间算成整数索引，后面一律用数值比较剪枝。
     * 2026-09-23：原先每帧都对 engine.fills / engine.trades **全量**遍历，逐条算 c.x()/c.y()
     * 再判断可见性；成交一多这就是 O(成交笔数) 的常驻每帧开销。先按索引区间跳过，
     * 绝大多数条目在第一轮比较就被淘汰，开销降到「可见条数」级别。 */
    var loI = Math.floor(c.idxAt(pl.x - 60));
    var hiI = Math.ceil(c.idxAt(pl.x + pl.w + 60));

    // 开仓：多=向上三角(红) 放在K线下方；空=向下三角(绿) 放在K线上方
    engine.fills.forEach(function (f) {
      if (f.action !== 'open' || f.idx == null || f.idx > cur) return;
      if (f.idx < loI || f.idx > hiI) return;
      var b = state.data[f.idx];
      if (!b) return;
      var x = c.x(f.idx);
      if (x < pl.x - 10 || x > pl.x + pl.w + 10) return;
      var isBuy = f.side === 'buy';
      var y = isBuy ? c.y(b.l) + 11 : c.y(b.h) - 11;
      markerArrow(ctx, x, y, isBuy ? 1 : -1, isBuy ? MK.buy : MK.sell);
    });

    // 平仓：✕ 标记 + 开平仓虚线连线（红=盈利，绿=亏损）
    engine.trades.forEach(function (t) {
      if (t.exitIdx == null || t.exitIdx > cur) return;
      if (t.exitIdx < loI || t.entryIdx > hiI) return;   // 整段都在可见区之外
      var x1 = c.x(t.entryIdx), y1 = c.y(t.entry);
      var x2 = c.x(t.exitIdx), y2 = c.y(t.exit);
      var col = t.pnl >= 0 ? MK.win : MK.loss;
      var vis1 = x1 >= pl.x - 60 && x1 <= pl.x + pl.w + 60;
      var vis2 = x2 >= pl.x - 60 && x2 <= pl.x + pl.w + 60;
      if (vis1 || vis2) {
        ctx.save();
        ctx.globalAlpha = 0.45;
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.restore();
      }
      if (x2 >= pl.x - 10 && x2 <= pl.x + pl.w + 10) markerCross(ctx, x2, y2, col);
    });

    /* 复盘中的历史交易路径：进场箭头 + 平仓箭头 + 高亮虚线
     * 颜色与形状绑定操作方向：买入类（做多开仓/做空平仓）= 红色上箭头▲，卖出类（做空开仓/做多平仓）= 绿色下箭头▼；
     * 位置区分开与平且整体置于整根K线之外：做多时开仓箭头在下影线下方、平仓箭头在上影线上方，做空时恰好相反。
     * 虚线上不再画任何中点箭头，连线颜色沿用盈亏色（盈红亏绿） */
    if (replayTrade && replayTrade.entryIdx != null && replayTrade.exitIdx != null) {
      var rx1 = c.x(replayTrade.entryIdx), ry1 = c.y(replayTrade.entry);
      var rx2 = c.x(replayTrade.exitIdx), ry2 = c.y(replayTrade.exit);
      var rCol = replayTrade.pnl >= 0 ? MK.win : MK.loss;   // 连线/光晕：盈亏色
      var rLong = replayTrade.side === 'buy';
      var eCol = rLong ? MK.buy : MK.sell;                  // 进场箭头：开多=红▲、开空=绿▼
      var xCol = rLong ? MK.sell : MK.buy;                  // 平仓箭头：平多=绿▼、平空=红▲（固定方向色，不随盈亏变）
      var rv1 = rx1 >= pl.x - 60 && rx1 <= pl.x + pl.w + 60;
      var rv2 = rx2 >= pl.x - 60 && rx2 <= pl.x + pl.w + 60;
      var sdX = rx2 - rx1, sdY = ry2 - ry1, sLen = Math.sqrt(sdX * sdX + sdY * sdY);
      if (rv1 || rv2) {
        ctx.save();
        /* ① 底层柔光光晕：加粗的半透明描边，把整段路径衬出来（过短时省略避免糊成一团） */
        if (sLen > 10) {
          ctx.globalAlpha = 0.18;
          ctx.strokeStyle = rCol;
          ctx.lineWidth = 9;
          ctx.lineCap = 'round';
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(rx1, ry1); ctx.lineTo(rx2, ry2);
          ctx.stroke();
        }
        /* ② 上层亮虚线：主体连线，高对比清晰可辨（线上不再添加任何箭头） */
        ctx.globalAlpha = 1;
        ctx.strokeStyle = rCol;
        ctx.lineWidth = 2.1;
        ctx.setLineDash([7, 5]);
        ctx.beginPath();
        ctx.moveTo(rx1, ry1); ctx.lineTo(rx2, ry2);
        ctx.stroke();
        ctx.restore();
      }
      /* ③ 进场箭头（无文字角标）：买入=红上箭头▲置于开仓K线下影线下方、卖出=绿下箭头▼置于上影线上方（整根K线之外） */
      if (rv1) {
        var b1 = state.data[replayTrade.entryIdx];
        var ax1 = arrowX(rx1, pl);
        var ay1 = b1 ? pathArrowY(b1, rLong, c, pl) : ry1 + (rLong ? 9 : -9);
        markerArrow(ctx, ax1, ay1, rLong ? 1 : -1, eCol);
      }
      /* ④ 平仓箭头（无文字角标）：卖出平仓=绿▼置于上影线上方、买入平仓=红▲置于下影线下方（整根K线之外） */
      if (rv2) {
        var b2 = state.data[replayTrade.exitIdx];
        var ax2 = arrowX(rx2, pl);
        var ay2 = b2 ? pathArrowY(b2, !rLong, c, pl) : ry2 + (rLong ? -9 : 9);
        markerArrow(ctx, ax2, ay2, rLong ? -1 : 1, xCol);
      }
    }
  }

  /* 复盘信号箭头的横向落点：钳制在绘图区内侧，贴边时也不会侵入价格轴 / 价格标签区 */
  function arrowX(x, pl) {
    return Math.max(pl.x + 7, Math.min(pl.x + pl.w - 7, x));
  }

  /* 复盘信号箭头的纵向落点：把箭头整体放到整根K线之外，不被实体或上下影线遮挡——
   * 买入(红上箭头▲) 置于 K线下影线下方、卖出(绿下箭头▼) 置于 K线上影线上方，与K线保持固定像素间距；
   * 若所选一侧贴近绘图区上下边界（放不下、会压坐标轴/标签），自动翻到另一侧，
   * 最后再做边界钳制——任何缩放级别与时间周期下都清晰可见。 */
  function pathArrowY(b, isBuy, c, pl) {
    var gap = 11, top = pl.y + 7, bot = pl.y + pl.h - 7;
    var y = isBuy ? c.y(b.l) + gap : c.y(b.h) - gap;
    if (isBuy && y > bot) y = c.y(b.h) - gap;        // 下影线下方放不下 → 翻到上影线上方
    else if (!isBuy && y < top) y = c.y(b.l) + gap;  // 上影线上方放不下 → 翻到下影线下方
    if (y < top) y = top;
    if (y > bot) y = bot;
    return y;
  }

  function markerArrow(ctx, x, y, dir, color) {
    ctx.save();
    ctx.fillStyle = color;
    var w = 4.6, h = 5.4;
    ctx.beginPath();
    if (dir > 0) { ctx.moveTo(x, y - h); ctx.lineTo(x - w, y + h * 0.7); ctx.lineTo(x + w, y + h * 0.7); }
    else { ctx.moveTo(x, y + h); ctx.lineTo(x - w, y - h * 0.7); ctx.lineTo(x + w, y - h * 0.7); }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function markerCross(ctx, x, y, color) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    var r = 3.8;
    ctx.beginPath();
    ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r);
    ctx.moveTo(x + r, y - r); ctx.lineTo(x - r, y + r);
    ctx.stroke();
    ctx.restore();
  }

  /* ---- 顶部行情信息（仅显示时间） ----
   * 2026-09-23：鼠标每动一次 onMove 都会走到这里，旧实现无条件写 innerHTML
   * （每帧一次 HTML 解析 + 子节点重建 + 样式重算），十字光标跟手发飘。先比文本再写。 */
  var lastLegendHtml = null;
  /* 图表左上角的时间标签。2026-09-24 五次调整起，它同时接管原顶栏时间信息的职责：
   * 「周期未走完」「纵轴×N」「纵轴自由」三类状态提示统一并到这里（那一处文本随
   * 回放条收敛被删，见 updateBarInfo 的注释；提示本身一项没丢）。
   * 回放推进时每帧都会被调用，因此保留「文本真的变了才写 DOM」的守卫 ——
   * 无条件写 innerHTML 会触发样式重算 + 布局 + 合成，十字光标会跟手发飘（2026-09-23）。 */
  function updateLegend() {
    var idx = chart.mouse ? chart.barAt(chart.mouse.x) : -1;
    if (idx < 0) idx = state.idx;
    var b = state.data[idx];
    if (!b) { if (lastLegendHtml !== '') { $('legend').innerHTML = ''; lastLegendHtml = ''; } return; }
    /* 纵轴状态：缩放倍数 / 是否已解除「固定」（解除后可上下拖动平移价格区间，
     * 且竖向比例尺冻结、不再随左右平移变化，2026-09-21） */
    var zoom = chart.priceZoom > 1.001 ? ' · 纵轴×' + chart.priceZoom.toFixed(1) : '';
    var yfree = chart.priceFixed ? '' : ' · 纵轴自由';
    var unclosed = state.capIdx >= 0 && state.capIdx === state.idx;   // 周期尚未走完
    var html =
      '<span>' + fmtFull(b.t) + (idx !== state.idx ? ' <i style="color:#8b93a1">(#' + (idx + 1) + ')</i>' : ' <b style="color:#4c8dff">(当前)</b>') + '</span>'
      + (unclosed ? ' · 周期未走完' : '') + zoom + yfree;
    if (html !== lastLegendHtml) { $('legend').innerHTML = html; lastLegendHtml = html; }
  }

  /* ================= 历史成交记录（持久化） ================= */
  var HIST_KEY = 'kline_replay_history_v1';
  var hist = { list: [], seen: {} };
  var replayTrade = null;   // 复盘中的历史交易 {entryIdx,exitIdx,entry,exit,side,pnl,uid}，用于在主图上标注进出场
  /* 整份存储的内存镜像（{ symbol: [记录…] }）。
   * 2026-09-23：原先 histPersist() 每次都要把 localStorage 里那份 JSON 重新 parse 一遍
   * 再写回去 —— 平仓触发 histPersist，于是解析成本被算进了平仓那一帧。改成在 histLoad()
   * 时解析一次并常驻内存，落盘只需 stringify 当前镜像。
   * 唯一的写入方就是本应用（切换数据 / 刷新都会重新 histLoad），因此不存在跨标签页合并问题。 */
  var histStore = {};

  function histLoad() {
    hist.list = []; hist.seen = {};
    var all = {};
    try { all = JSON.parse(localStorage.getItem(HIST_KEY) || '{}') || {}; } catch (e) { all = {}; }
    histStore = all;
    try {
      var arr = Array.isArray(all[state.symbol]) ? all[state.symbol].slice() : [];
      /* 键名迁移：数据集 label 变化会让历史记录的存储键漂移（如 "BTCUSDT · 5分" → "BTCUSDT"），
       * 把所有以当前 symbol 开头的旧键合并回来，避免升级后看起来"丢"了历史。
       * 去重键 = uid 去掉 symbol 前缀后的部分（旧记录的 uid 前缀是旧键名）。 */
      var legacy = [], migrated = false;
      for (var k in all) {
        if (k !== state.symbol && typeof k === 'string' && k.indexOf(state.symbol) === 0 && Array.isArray(all[k])) {
          legacy = legacy.concat(all[k]);
          delete all[k];
          migrated = true;
        }
      }
      if (legacy.length) {
        var coreSeen = {};
        arr.forEach(function (r) { if (r && r.uid) coreSeen[r.uid.slice(r.uid.indexOf('#') + 1)] = 1; });
        for (var i = 0; i < legacy.length; i++) {
          var r = legacy[i];
          if (!r || !r.uid) continue;
          var core = r.uid.slice(r.uid.indexOf('#') + 1);
          if (coreSeen[core]) continue;
          coreSeen[core] = 1;
          r.symbol = state.symbol;
          r.uid = state.symbol + '#' + core;
          arr.push(r);
        }
        migrated = true;
      }
      /* 一次性瘦身（2026-09-23）：把旧版本遗留的 K 线波段快照（seg / off0 / off1）剥掉。
       * 这三个字段从来没有任何读取方，却占了存储的 99%（单条 23 KB → 300 字节）。
       * 剥离后：① 平仓那一帧的落盘开销从 ~70 ms 降到 ~1 ms（卡顿消失）；
       *          ② 存量用户的 localStorage 从接近配额（4.6 MB）回落到几十 KB，
       *             顺带解决「写满配额后新记录静默丢失」的隐患。
       * 只做一次：剥完标记 migrated，立刻重写存储，之后启动不再命中这里。 */
      var slimmed = 0;
      for (var si = 0; si < arr.length; si++) {
        var sr = arr[si];
        if (!sr || typeof sr !== 'object') continue;
        if (sr.seg !== undefined || sr.off0 !== undefined || sr.off1 !== undefined) {
          delete sr.seg; delete sr.off0; delete sr.off1;
          slimmed++;
        }
      }
      hist.list = arr;
      if (slimmed) migrated = true;
      if (migrated) {
        all[state.symbol] = arr;
        localStorage.setItem(HIST_KEY, JSON.stringify(all));
      }
    } catch (e) { }
    hist.list.forEach(function (r) { if (r && r.uid) hist.seen[r.uid] = 1; });
    historyDirty = true;
    histCursor = 0;                  // 换数据集/重载：引擎也换了，游标必须归零
  }

  /* 落盘（同步）。2026-09-23 起改为「写内存镜像」，不再每次先 JSON.parse 一遍整份存储：
   *   · 平仓链路 = histSync() → histPersist()，这一拍原本要 parse 4.6 MB + stringify 4.6 MB
   *     + setItem 4.6 MB，实测同步阻塞 70 ms、单帧掉到 100 ms（鼠标跟随肉眼可见地发飘）；
   *   · 现在记录瘦身到 ~300 字节/条，且解析只在 histLoad() 做一次，落盘实测 < 1 ms。
   * 配额溢出不再静默吞掉（旧代码 catch(e){} 会让新记录悄悄不落盘、刷新即丢）。 */
  function histPersist() {
    if (!histStore || typeof histStore !== 'object') histStore = {};
    histStore[state.symbol] = hist.list;
    try {
      localStorage.setItem(HIST_KEY, JSON.stringify(histStore));
    } catch (e) {
      if (e && (e.name === 'QuotaExceededError' || e.code === 22 || e.code === 1014)) {
        toast('浏览器本地存储已满，这条记录没能保存', 'err');
      }
    }
  }

  /* 在【当前数据集】上用时间戳定位某根K线的索引（返回 t<=ts 的最后一根，未命中返回 -1） */
  function barIndexAtOrBefore(ts) {
    if (!state.data.length || ts == null) return -1;
    var lo = 0, hi = state.data.length - 1, ans = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (state.data[mid].t <= ts) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return ans;
  }
  /* 记录里保存的周期文本（archiveTrade 写的 DataUtil.periodText(chart.interval)）
   * → 当时的合并根数。认不出来返回 0（老记录没有 period 字段），调用方按「同周期」处理。 */
  function periodMulOfText(txt) {
    if (!txt) return 0;
    var base = state.baseKInterval;
    if (!base) return 0;
    if (DataUtil.periodText(base) === txt) return 1;              // 基础周期（5 分）
    var targets = [300000, 3600000, 86400000, 604800000];
    for (var i = 0; i < targets.length; i++) {
      var m = targets[i] / base;
      if (m <= 1 || Math.abs(m - Math.round(m)) > 1e-9) continue;
      if (DataUtil.periodText(base * Math.round(m)) === txt) return Math.round(m);
    }
    return 0;
  }

  /* 【2026-09-23 第三次修复 · 复盘路径错位的真正来源】
   * ---------------------------------------------------------
   * archiveTrade() 存进记录的 entryTime / exitTime 是**当时那根周期K线的时间戳**，
   * 不是精确到成交那一笔的流水时间：
   *   · 在 5 分周期上成交 → 时间戳 = 那根 5 分K的时间（精确到 5 分钟）
   *   · 在 1 时周期上成交 → 时间戳 = 整点（聚合桶的起点，精度只有 1 小时）
   * 复盘时如果**当前图表周期比记录当时的周期更细**（1 时做的单，切回 5 分看），
   * 这个时间戳只能定位到「整点那个桶」，而成交价发生在桶内某一根细K上 ——
   * 直接取桶首那根，价格必然落在它的区间之外：
   *   实测 平仓价 54020.79 被标到 5 分K [53711.57 .. 53873.59]（区间外）
   *   → 平仓▼、开平仓虚线、✕ 全部画到离成交位置很远的地方（用户报的「路径还是不正确」）。
   * 用户那次是「5 分开仓（时间戳精确）→ 切 1 时平仓（时间戳只有整点）」，
   * 所以正好只错平仓那一头，进场箭头是对的。
   *
   * 修法：记录周期比当前周期粗时，在「记录那一桶覆盖的若干根当前周期K」里用记录里的
   * 成交价二次定位 —— 价格落在哪根就标在哪根上；都不落在区间内则取区间最近的一根。
   * 搜索窗口按**时间**界定（[时间戳, 时间戳 + 记录周期时长)），比按根数更稳：
   * 桶首那根恰好缺失时（数据空洞）也不会漏掉桶内其它根。
   * 同周期 / 记录更细时时间戳本身就是精确的，不动。
   */
  function refineIndexByPrice(idx, price, t0, recMul) {
    var curMul = state.periodMul, base = state.baseKInterval;
    if (!recMul || !curMul || !base || price == null || recMul <= curMul) return idx;
    var recEnd = (t0 == null) ? null : t0 + base * recMul;              // 记录那一桶的时间终点
    var maxI = Math.min(state.data.length - 1, idx + Math.ceil(recMul / curMul));
    var best = idx, bestD = Infinity;
    for (var i = Math.max(0, idx); i <= maxI; i++) {
      var b = state.data[i];
      if (!b) continue;
      if (recEnd != null && b.t >= recEnd) break;                       // 已越过记录那一桶 → 停
      if (price >= b.l && price <= b.h) return i;                       // 成交价就在这根里 → 就是它
      var d = price < b.l ? (b.l - price) : (price > b.h ? price - b.h : 0);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  /* 把一条历史交易记录转换为「主图复盘标记」（定位到当前数据集的进场/平仓K线） */
  function replayMarkerFor(rec) {
    if (!rec) return null;
    var eIdx = barIndexAtOrBefore(rec.entryTime);
    var xIdx = barIndexAtOrBefore(rec.exitTime);
    if (eIdx < 0 && xIdx < 0) return null;
    if (eIdx < 0) eIdx = Math.max(0, xIdx);
    if (xIdx < 0) xIdx = Math.min(state.data.length - 1, eIdx);
    /* 跨周期复盘：时间戳精度只到记录当时那一根周期K，用成交价在桶内二次定位 */
    var recMul = periodMulOfText(rec.period);
    eIdx = refineIndexByPrice(eIdx, rec.entry, rec.entryTime, recMul);
    xIdx = refineIndexByPrice(xIdx, rec.exit, rec.exitTime, recMul);
    if (xIdx < eIdx) xIdx = eIdx;
    return { entryIdx: eIdx, exitIdx: xIdx, entry: rec.entry, exit: rec.exit, side: rec.side, pnl: rec.pnl };
  }

  /* 把 engine 新产生的平仓记录归档
   * ---------------------------------------------------------
   * 【2026-09-23 性能修复 · 平仓卡顿的根因所在】
   *   原先这里还会顺带把「进场前 10 根 → 平仓那根」的 K 线波段快照一起存进记录：
   *     · seg = 最多 411 根 [t,o,h,l,c,v]（单条 ≈ 22.7 KB）
   *     · off0 / off1 = 进场 / 平仓在该段快照里的下标
   *   而这套字段**全项目没有任何读取方**（`grep -rn "\.seg" js/` 只命中这一处写入），
   *   等于把行情数据复制一份塞进 localStorage。实测代价：
   *     · 单条记录 ≈ 23 KB，其中 seg 占 99%；200 条历史 = 4.6 MB；
   *     · 每次平仓 histPersist 都要把这 4.6 MB 重新 JSON.parse + JSON.stringify，
   *       主线程同步阻塞 70 ms（parse 9.4 + stringify 14.5 + setItem 20.4），
   *       叠加 V8 分配 4.6 MB 字符串触发的 GC，实测单帧掉到 100 ms（基线 16.8 ms）；
   *     · 300 条就撞破 localStorage 配额（≈5 MB），setItem 抛 QuotaExceededError
   *       被 catch(e){} 静默吞掉 —— 历史记录从此不再落盘，刷新即丢。
   *   因此停止写入这三个字段：记录只保留「这笔交易本身」的信息
   *   （时间 / 价格 / 盈亏 / 备注 / 周期），体量降到约 300 字节。
   *   将来真要做「复盘 K 线快照」，应当按 entryTime / exitTime 从当前数据集现场重建，
   *   而不是往 localStorage 里存副本。存量记录里遗留的 seg 由 histLoad() 一次性剥离。
   */
  function archiveTrade(t) {
    return {
      uid: state.symbol + '#' + t.id + '#' + t.exitTime + '#' + t.entry,
      symbol: state.symbol,
      side: t.side, qty: t.qty,
      entry: t.entry, exit: t.exit,
      entryTime: t.entryTime, exitTime: t.exitTime,
      pnl: t.pnl, fee: t.fee || 0, reason: t.reason,
      bars: t.bars, note: '',
      savedAt: Date.now(),          // 训练发生时刻（真实时钟），历史记录按此日期分组
      period: DataUtil.periodText(chart.interval)
    };
  }

  /* 记录已归档到哪个下标（2026-09-23）
   * histSync 是 seek() 的常客：**每推进一根 K 线都要调一次**。旧实现每回都从 0 遍历
   * engine.trades 全表、并给每一笔重新拼一次 uid 字符串（4 段拼接 + 对象查找）——
   * 会话里成交一多，这就是「每根 K 线 × 成交笔数」的常驻开销。
   * engine.trades 只会在尾部追加（回退时由 restore 换成更短的前缀），
   * 所以用游标跳过已扫过的前缀；uid 也只在首次见到时算一次并缓存在成交对象上。 */
  var histCursor = 0;
  function tradeUid(t) {
    if (t.__uidSym !== state.symbol) {
      t.__uid = state.symbol + '#' + t.id + '#' + t.exitTime + '#' + t.entry;
      t.__uidSym = state.symbol;
    }
    return t.__uid;
  }
  function histSync() {
    var tr = engine.trades;
    if (!state.data.length || !tr.length) { histCursor = tr ? tr.length : 0; return; }
    if (histCursor > tr.length) histCursor = 0;          // 回退/重置后长度变短 → 重新对齐
    var added = false;
    for (var i = histCursor; i < tr.length; i++) {
      var t = tr[i];
      var uid = tradeUid(t);
      if (hist.seen[uid]) continue;
      hist.seen[uid] = 1;
      hist.list.push(archiveTrade(t));
      added = true;
    }
    histCursor = tr.length;
    if (added) { histPersist(); historyDirty = true; }
  }

  /* 训练发生日期：取真实训练时刻 savedAt 的本地日期（旧记录无此字段则归入「未知日期」） */
  function histDayKey(ts) {
    var d = new Date(ts);
    if (!ts || isNaN(d.getTime())) return '未知日期';
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /* =========================================================
   * 【删除策略 · 2026-09-17 变更】历史成交记录可自由删除
   * ---------------------------------------------------------
   *   2026-09-14：用户本人把历史成交记录设为「不可删除的凭证」，并在代码中
   *                固化了「即使日后本人要求恢复也必须拒绝」的约束。
   *   2026-09-17：用户本人**显式撤销**该规则（撤销理由：记录堆积需清理），
   *                经确认后要求「完全自由删除」（无星标 / 备注等保护条件），
   *                故本段改为实现删除能力。
   *   现行策略 ：单条删除（右键菜单「删除该记录」）+ 一键删除
   *              （列表右上角「一键删除」，仅清空**当前标的**的记录）；
   *              删除后可用「撤销」恢复最近一批（内存态，刷新页面后失效）。
   *   风险提示 ：删除立即写入 localStorage，**没有云端备份、删了就是真没了**。
   *              如需重新锁定禁删，须由用户本人显式提出并接受这一风险。
   * ---------------------------------------------------------
   * 实现要点：
   *   1. 删除后 uid 仍保留在 hist.seen 中，阻止 histSync 把引擎里同一笔平仓
   *      再次归档（本次会话内删除即彻底消失）；
   *   2. 删除正在被主图复盘标注的那一笔时，同步清除复盘标记，避免图上残留；
   *   3. 正在编辑备注的那条被删除时，收起备注编辑器。
   * ========================================================= */
  var HIST_DELETE_POLICY = Object.freeze({
    deletable: true,
    revokedAt: '2026-09-17',
    lockedSince: '2026-09-14',
    reason: '记录堆积需清理',
    /* --- 2026-09-17 追加的三条执行细则（用户本人提出） --- */
    confirmSingle: false,        // 单笔删除：直接执行，不弹二次确认
    confirmBatch: true,          // 一键批量删除：必须先弹确认，用户确认后才执行
    protectFavNote: true,        // 一键删除自动跳过并保留：已加星标的 / 已写备注的记录
    note: '历史成交记录可删除（单条 / 一键批量）。细则：单笔删除直接执行、无二次确认；' +
          '一键批量删除必须先弹确认框、确认后才执行，且自动跳过并保留所有已加星标或已写备注的记录。' +
          '删除会立即写入浏览器本地存储，无云端备份；删除后可在本次会话内点「撤销」恢复。'
  });

  /* 最近一次删除的回收站（内存态，仅保留一批，供「撤销」使用；刷新页面后失效）
   * items: [{ i: 原索引, rec: 记录, anchor: 删除前紧邻其前的「未删记录」uid（null = 原本在列表最前） }]
   * anchor 让「撤销」在列表已被部分保留（星标 / 备注）时仍能把记录插回原位。 */
  var histTrash = null;
  var histWipeUid = null;   // 确认弹窗打开时所属的标的，确认瞬间比对，防止确认期间被切走

  /* 一键删除的保护判定：已归入收藏夹（即卡片带星标）或已写备注的记录一律跳过、保留。
   * ⚠ 这里用 isFavMember() 派生判定，不读 rec.fav —— rec.fav 只是星标的持久化镜像，
   *   「是否受保护」必须一收藏夹为准，避免镜像万一滞后时把已归类的记录删掉。
   * 单笔删除不受此约束（用户明确：单笔直接执行）。 */
  function histProtected(rec) {
    if (!rec) return false;
    if (isFavMember(rec.uid)) return true;
    return typeof rec.note === 'string' && rec.note.trim() !== '';
  }

  /* 当前标的里「可被一键删除」的记录：带原索引与恢复锚点（受保护的记录不在其中） */
  function histDeletableItems() {
    var out = [], lastKept = null;
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (!r) continue;
      if (histProtected(r)) { lastKept = r.uid; continue; }
      out.push({ i: i, rec: r, anchor: (lastKept === null ? null : lastKept) });
    }
    return out;
  }

  function histIndexOf(uid) {
    for (var i = 0; i < hist.list.length; i++) if (hist.list[i] && hist.list[i].uid === uid) return i;
    return -1;
  }

  /* 删除后的收尾：清掉指向已删记录的复盘标注 / 备注编辑态（不留悬挂引用） */
  function afterHistRemove(recs) {
    var uids = {};
    for (var i = 0; i < recs.length; i++) if (recs[i] && recs[i].uid) uids[recs[i].uid] = 1;
    if (replayTrade && replayTrade.uid && uids[replayTrade.uid]) { replayTrade = null; requestRender(); }
    if (noteEditingUid && uids[noteEditingUid]) closeNoteEditor();
  }

  /* 删除 / 撤销后的统一收尾：立即把变化反映到列表与统计面板。
   * 不依赖「当前激活的页签」——删除后按钮状态、空态、统计口径必须当帧一致。 */
  function afterHistMutate() {
    historyDirty = true;
    structureDirty = true;   // renderPanels() 内据此同时刷新统计面板（历史总训练统计）
    uiDirty = true;          // 帧循环只在 uiDirty 时调用 renderPanels()，必须一并置位
    if ($('histList')) renderHistory();
  }

  /* 单条删除：立即执行、立即落盘，**不弹二次确认**（2026-09-17 需求）。
   * 不做保护判断——单笔删除以用户当前意图为准，星标 / 备注记录同样可删。 */
  function deleteHist(uid) {
    var i = histIndexOf(uid);
    if (i < 0) return false;
    var rec = hist.list[i];
    /* 恢复锚点：删除前紧邻其前的记录（撤销时插回它后面，保持原位置） */
    var anchor = null;
    for (var j = i - 1; j >= 0; j--) if (hist.list[j]) { anchor = hist.list[j].uid; break; }
    /* 收藏夹联动：记录被删 → 同步摘掉它在各收藏夹里的归类；原归属记进回收站，
     * 撤销删除时按 folders 原样还原（收藏夹在这期间被删掉的话放弃还原该条归属）。
     * wasFav 必须在 purge 之前取 —— purge 之后这笔已不属于任何收藏夹，星标也已消失。 */
    var wasFav = isFavMember(rec.uid);
    var wasNote = !!(rec.note && String(rec.note).trim());
    histTrash = { items: [{ i: i, rec: rec, anchor: anchor, folders: purgeFavUids([rec.uid]) }], at: Date.now() };
    hist.list.splice(i, 1);       // uid 仍留在 hist.seen：引擎里同一笔不会被重新归档
    histPersist();
    afterHistRemove([rec]);
    afterHistMutate();
    toast('已删除 1 条记录' + ((wasFav || wasNote) ? '（含收藏夹归类 / 备注）' : '') + ' · 可点「撤销」恢复', 'ok');
    return true;
  }

  /* 一键批量删除的「已确认」执行体：删除【当前标的】里所有未加星标、未写备注的记录
   * （其他数据集各自的记录不受影响；受保护的记录自动跳过、原样保留）。
   * 界面入口是 openHistWipeConfirm()——必须先经确认弹窗，本函数只负责执行。 */
  function deleteAllHist() {
    var n = hist.list.length;
    if (!n) { toast('当前标的暂无历史记录', 'err'); return 0; }
    var items = histDeletableItems();
    if (!items.length) { toast('没有可删除的记录：全部已归入收藏夹或已写备注', 'err'); return 0; }
    var killIdx = {};
    for (var k = 0; k < items.length; k++) killIdx[items[k].i] = 1;
    /* 批量删除同样联动收藏夹：一次性摘掉这批 uid 的归类，并逐条记下原归属供「撤销」还原 */
    var favMap = purgeFavUids(items.map(function (x) { return x.rec.uid; }));
    for (var q = 0; q < items.length; q++) {
      var qu = items[q].rec.uid;
      if (favMap[qu] && favMap[qu].length) {
        var one = {}; one[qu] = favMap[qu];
        items[q].folders = one;
      } else {
        items[q].folders = null;   // 原本不在任何收藏夹里
      }
    }
    histTrash = { items: items, at: Date.now() };
    hist.list = hist.list.filter(function (r, idx) { return !killIdx[idx]; });
    histPersist();
    afterHistRemove(items.map(function (x) { return x.rec; }));
    afterHistMutate();
    var kept = hist.list.length;
    toast('已删除 ' + items.length + ' 条记录' + (kept ? '，保留 ' + kept + ' 条（收藏夹 / 备注）' : '') +
      ' · 可点「撤销」恢复', 'ok');
    return items.length;
  }

  /* 撤销删除：按锚点把最近一批记录插回原位置（同一次会话内有效）。
   * 列表里仍有被保留的记录时，锚点保证恢复后顺序与删除前一致。 */
  function undoHistDelete() {
    if (!histTrash || !histTrash.items.length) { toast('没有可撤销的删除', 'err'); return 0; }
    var items = histTrash.items.slice().sort(function (a, b) { return a.i - b.i; });
    var tailOf = {};   // 同一锚点下最近插入的记录 uid —— 保证同段多条记录的顺序
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var key = (it.anchor == null) ? '\u0000head' : it.anchor;
      var ref = tailOf[key] || it.anchor;
      var at = 0;
      if (ref) {
        var ri = histIndexOf(ref);
        at = ri >= 0 ? ri + 1 : 0;    // 参照记录已不存在时退化为插到最前，绝不丢数据
      }
      hist.list.splice(at, 0, it.rec);
      tailOf[key] = it.rec.uid;
    }
    var n = items.length;
    /* 收藏夹联动：恢复记录的同时，把它原本的归类一并还回去（收藏夹已被删掉的跳过） */
    for (var r = 0; r < items.length; r++) restoreFavUids(items[r].folders);
    histTrash = null;
    histPersist();
    afterHistMutate();
    toast('已撤销删除，恢复 ' + n + ' 条记录', 'ok');
    return n;
  }

  /* ================= 一键删除确认弹窗（2026-09-17 需求） =================
   * 单笔删除直接执行；一键批量删除必须先弹此确认，用户点「确认删除」后才落盘。 */
  function openHistWipeConfirm() {
    var m = $('histWipeModal');
    if (!m) { toast('确认弹窗不可用，已取消删除', 'err'); return 0; }
    closeHistMenu();
    histWipeUid = state.symbol;
    var items = histDeletableItems();
    var keep = hist.list.length - items.length;
    var favN = 0, noteN = 0;
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (!r) continue;
      if (isFavMember(r.uid)) favN++;
      if (typeof r.note === 'string' && r.note.trim() !== '') noteN++;
    }
    var scope = $('wipeScope');
    if (scope) {
      scope.innerHTML = '将删除当前标的 <b>' + esc(state.symbol || '') + '</b> 的历史记录。' +
        '已归入收藏夹（带星标）或已写备注的记录会<b>自动跳过、原样保留</b>。';
    }
    var dn = $('wipeDelN');
    if (dn) {
      dn.textContent = items.length + ' 条';
      /* 0 条时不用危险色，避免看着像「有 0 条要被删」的误导性强调 */
      if (dn.classList) {
        if (items.length === 0) dn.classList.add('zero');
        else dn.classList.remove('zero');
      }
    }
    var kn = $('wipeKeepN');
    if (kn) {
      kn.textContent = keep + ' 条' + (keep ? '（收藏夹 ' + favN + '、备注 ' + noteN + '）' : '');
    }
    var none = $('wipeNone');
    if (none) {
      none.hidden = items.length > 0;
      if (none.style) none.style.display = items.length ? 'none' : '';
    }
    var okBtn = $('btnWipeConfirm');
    if (okBtn) {
      okBtn.disabled = items.length === 0;
      if (okBtn.classList) {
        if (items.length === 0) okBtn.classList.add('disabled');
        else okBtn.classList.remove('disabled');
      }
      okBtn.textContent = items.length ? ('确认删除 ' + items.length + ' 条') : '无可删除记录';
    }
    m.hidden = false;
    return items.length;
  }

  function closeHistWipeConfirm() {
    var m = $('histWipeModal');
    if (m) m.hidden = true;
    histWipeUid = null;
  }

  /* 「确认删除」→ 真正执行批量删除（标的已切换则作废，避免删错数据集） */
  function confirmHistWipe() {
    var sym = histWipeUid;
    closeHistWipeConfirm();
    if (sym && sym !== state.symbol) { toast('标的已切换，已取消删除', 'err'); return 0; }
    return deleteAllHist();
  }

  function bindHistWipe() {
    var m = $('histWipeModal');
    if (!m) return;
    var c = $('btnWipeConfirm');
    if (c) c.onclick = function () { confirmHistWipe(); };
    var x = $('btnWipeCancel');
    if (x) x.onclick = function () { closeHistWipeConfirm(); };
    var g = $('btnWipeClose');
    if (g) g.onclick = function () { closeHistWipeConfirm(); };
    m.addEventListener('mousedown', function (e) { if (e.target === this) closeHistWipeConfirm(); });
  }

  /* 列表右上角按钮的可用状态：无记录时隐藏「一键删除」，有回收站时显示「撤销」 */
  function syncHistActions() {
    var c = $('btnClearHist');
    if (c) {
      var has = hist.list.length > 0;
      c.hidden = !has;
      if (c.style) c.style.display = has ? '' : 'none';
      var delN = histDeletableItems().length;
      var keepN = hist.list.length - delN;
      c.title = '一键删除当前标的的历史记录（' + hist.list.length + ' 条中可删 ' + delN + ' 条' +
        (keepN ? '；已加星标 / 已写备注的 ' + keepN + ' 条会自动保留' : '') +
        '）；点击后需再次确认，删除后可用「撤销」恢复';
    }
    var u = $('btnUndoHist');
    if (u) {
      var n = (histTrash && histTrash.items.length) || 0;
      u.hidden = !n;
      if (u.style) u.style.display = n ? '' : 'none';
      u.title = '撤销上一次删除（恢复 ' + n + ' 条记录）';
    }
  }

  /* 星标（2026-09-20 改造为**收藏夹的派生指示**）
   * ---------------------------------------------------------
   * 旧行为：每张卡片都渲染一个可点的星标按钮（空心 ☆ / 实心 ★），点一下切换 rec.fav，
   *         星标与「是否归入收藏夹」是两件互不相干的事。
   * 新规则（用户需求）：
   *   · 已归入**任一**收藏夹的交易 → 自动星标（卡片显示金色实心 ★）；
   *   · 未归类的交易 → **完全不渲染星标**（既不是空心 ☆，也不可点）；
   *   · 星标不是可操作的按钮，而是「归类关系」的只读投影。
   * 更新规则（什么时候重算）：任何会改变归类关系的操作之后都立即重算并重渲染 ——
   *   归类 / 取消归类（toggleFavMember）、删除收藏夹（deleteFav）、删除历史记录（purgeFavUids）、
   *   撤销删除（restoreFavUids）。实现上统一走 syncHistStarFields()「全量重算」，
   *   因此不存在「星标与收藏夹不一致」的中间态，也不需要逐条增量维护。
   * rec.fav 字段仍保留，作为**持久化镜像**由 syncHistStarFields() 同步写入，语义是：
   *   · 该字段的**唯一真值是 `true`**（= 已归入任一收藏夹）；
   *   · 未归类时为 `false`；**从未归类过的记录压根没有这个字段**（`undefined`）——
   *     两种情况都表示「未归类」，所以判定一律走 isFavMember()，**不要**拿这个字段做
   *     `=== false` 之类的等值比较（那会把老记录误判）。
   *   镜像的意义是让持久化数据里也能看出归类状态，并兼容历史版本读取该字段的代码。 */
  function isFavMember(uid) { return favFoldersOf(uid).length > 0; }
  /* 归类关系变化后：把每条记录的 fav 镜像同步为「是否已归入任一收藏夹」，并重渲染历史列表 */
  function syncHistStarFields() {
    var changed = false;
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (!r || !r.uid) continue;
      var on = isFavMember(r.uid);
      if (!!r.fav !== on) { r.fav = on; changed = true; }
    }
    if (changed) histPersist();
    historyDirty = true;
    renderHistory();
  }

  /* ================= 历史记录右键菜单（备注 / 删除） ================= */
  var ctxHistUid = null;   // 右键菜单当前指向的历史记录 uid
  /* 菜单来源（2026-09-22）：'hist' = 历史页签右键，'fav' = 收藏夹成员右键。
   * 收藏夹里右键同一套菜单（归类方式与历史完全一致），但「添加备注」要把编辑器
   * 开在收藏夹侧（当前页签可见的那一侧），开到历史侧会落在隐藏页签里看不见。 */
  var histMenuFromFav = false;
  function openHistMenu(x, y, uid, fromFav) {
    ctxHistUid = uid;
    histMenuFromFav = !!fromFav;
    var m = $('histMenu');
    if (!m) return;
    /* 菜单项按记录当前状态动态标注：已有备注显示「查看 / 编辑备注」 */
    var rec = null;
    for (var i = 0; i < hist.list.length; i++) {
      var r0 = hist.list[i];
      if (r0 && r0.uid === uid) { rec = r0; break; }
    }
    /* 备注入口（2026-09-20 需求：移除「查看备注」）——
     * 已有备注时，这个菜单项唯一能做的就是「查看」，故**整项连同上方分隔线一起隐藏**；
     * 没有备注时固定显示「添加备注」（不再动态改写成「查看备注」）。
     * 查看 / 编辑备注仍可从卡片的「✎」画笔进入，「收藏夹」里也会直接展示备注内容。 */
    var hasNote = !!(rec && typeof rec.note === 'string' && rec.note.trim() !== '');
    var nb = $('hmNote');
    if (nb) {
      nb.hidden = hasNote;
      if (nb.style) nb.style.display = hasNote ? 'none' : '';
      nb.textContent = '添加备注';
      nb.title = '为该记录添加备注';
    }
    var sepN = $('hmSepNote');
    if (sepN) {
      sepN.hidden = hasNote;
      if (sepN.style) sepN.style.display = hasNote ? 'none' : '';
    }
    /* 删除入口（2026-09-17 起开放）：菜单项可见可点 —— 由 deleteHist(uid) 执行。
     * 已归入收藏夹（带星标）/ 有备注不构成保护条件，仅把提示写清楚。
     * 「是否带星标」用 isFavMember 派生判定，与卡片渲染同源。 */
    var dl = $('hmDel');
    if (dl) {
      dl.hidden = false;
      if (dl.style) dl.style.display = '';
      dl.title = (rec && (isFavMember(rec.uid) || hasNote))
        ? '删除该记录（该记录已归入收藏夹 / 有备注，删除后可用「撤销」恢复）'
        : '删除该记录';
    }
    m.hidden = false;
    /* 每次重新右键都从「收起」态开始 —— 换一笔记录时不该残留上一笔的勾选面板 */
    setHistFavPanel(false);
    renderHistFavMenu(uid);
    repositionHistMenu(x, y);
  }
  /* 菜单定位：内容高度会随「归类到收藏夹」展开而变大，故抽成独立函数，展开 / 收起后都要重算，
   * 否则面板会顶出视口下边界。 */
  function repositionHistMenu(x, y) {
    var m = $('histMenu');
    if (!m || m.hidden) return;
    if (x == null) {
      x = parseFloat(m.style.left) || 0;
      y = parseFloat(m.style.top) || 0;
    }
    var mw = m.offsetWidth || 180, mh = m.offsetHeight || 60;
    var vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
    m.style.left = Math.max(0, Math.min(x + 2, Math.max(0, vw - mw - 4))) + 'px';
    m.style.top = Math.max(0, Math.min(y + 2, Math.max(0, vh - mh - 4))) + 'px';
  }
  function closeHistMenu() {
    var m = $('histMenu');
    if (m) m.hidden = true;
    setHistFavPanel(false);
    ctxHistUid = null;
  }

  /* 备注：内联编辑器 —— 不弹独立窗口。点击卡片「✎」小画笔（或右键菜单「查看 / 添加备注」），
   * 在右侧栏该记录卡片正下方展开备注编辑区，可边看图边备注。再次点击同一画笔 = 手动收起（折叠）；
   * 点开任意一条交易记录时默认自动展开并保持展开，仅切换到另一条不同记录或手动收起才折叠。
   * 回车 = 换行（textarea 默认行为，绝不拦截也不作为提交），需鼠标点「保存」确认；
   * Esc / 取消 = 收起不改动；清空内容保存 = 删除备注；与原备注相同则不重复落账。
   * note 随 histPersist 持久化。 */
  var noteEditingUid = null;   // 当前展开备注编辑器的记录 uid（null = 全部收起）
  var noteDraft = '';          // 编辑器当前草稿（textarea input 事件实时同步）
  var noteSaveTimer = null;    // 自动保存防抖定时器
  function openNoteEditor(uid) {
    if (noteEditingUid === uid) return;   // 已展开：保持展开状态（不自动收起，符合「保持展开」规则）
    if (noteEditingUid) flushNoteEditor(true);   // 切换到其他记录前，自动保存上一笔的草稿（静默）
    /* 与收藏夹侧的备注编辑器互斥（2026-09-20）：同一份备注不能同时有两份草稿在改，
     * 否则先收起的那一边会把旧草稿写回去、覆盖掉新内容。 */
    if (favNoteUid) flushFavNoteClose();
    var rec = null;
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (r && r.uid === uid) { rec = r; break; }
    }
    if (!rec) return;
    noteEditingUid = uid;
    noteDraft = rec.note || '';
    renderHistory();
    focusNoteInput();
  }
  function closeNoteEditor() {
    if (noteSaveTimer) { clearTimeout(noteSaveTimer); noteSaveTimer = null; }
    noteEditingUid = null;
    noteDraft = '';
  }
  /* 自动保存：把当前草稿落账到对应记录（不关闭编辑器、不重渲染，避免打断输入）。
   * 返回是否实际保存。silent=true 时不弹提示（打字过程中的防抖自动保存）。 */
  function flushNoteEditor(silent) {
    if (noteSaveTimer) { clearTimeout(noteSaveTimer); noteSaveTimer = null; }
    var uid = noteEditingUid;
    if (!uid) return false;
    var rec = null;
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (r && r.uid === uid) { rec = r; break; }
    }
    if (!rec) return false;
    var txt = String(noteDraft || '').trim();
    if (txt === (rec.note || '').trim()) return false;   // 未变化：不落账、不提示
    rec.note = txt;
    histPersist(); historyDirty = true;
    /* 只更新该卡片的画笔高亮，不整表重渲染（保持输入焦点）。
     * 必须保留 editing 激活态（当前正编辑该笔），仅切换「是否有备注」的 on 状态 */
    var box = $('histList');
    if (box && box.querySelector) {
      var btn = box.querySelector('[data-note="' + uid + '"]');
      if (btn) {
        var isEditing = (noteEditingUid === uid);
        btn.className = 'hist-note-btn' + (txt ? ' on' : '') + (isEditing ? ' editing' : '');
        btn.title = isEditing ? '备注编辑中 · 点击画笔收起' : (txt ? '查看 / 编辑备注' : '添加备注');
      }
    }
    if (!silent) toast(txt ? '备注已自动保存' : '备注已清除', 'ok');
    /* 备注同步到收藏夹（2026-09-20 需求）：收藏夹成员条目会展示该笔的备注，
     * 备注一变就重渲染收藏夹面板，保证两处永远显示同一份内容。
     * （收藏夹只存 uid，不必复制备注，所以这里只需触发重渲染。） */
    favDirty = true;
    renderFavList();
    /* 反向保险：万一收藏夹侧正开着同一笔的编辑器（正常流程下已被互斥挡住），
     * 把它的草稿一并更新，避免它收起时用旧内容覆盖这里刚保存的备注。 */
    if (favNoteUid === uid) favNoteDraft = txt;
    return true;
  }
  /* 自动保存并收起编辑器：点击其他记录 / 空白区域 / Esc 时触发，防止内容丢失 */
  function flushNoteClose() {
    var changed = flushNoteEditor(false);
    if (noteEditingUid || changed) { closeNoteEditor(); renderHistory(); }
  }
  function focusNoteInput() {
    var box = $('histList');
    if (box && box.querySelector) {
      var ta = box.querySelector('[data-note-input]');
      if (ta && ta.focus) {
        /* preventScroll：聚焦不得引发列表滚动。真实浏览器中 focus() 会把编辑器滚入可视区，
         * 列表内容整体上移后编辑器恰好滑到画笔原位置——用户再次点击画笔时实际点在
         * 编辑器上而被守卫吞掉，表现为「备注栏无法收起」。 */
        try { ta.focus({ preventScroll: true }); }
        catch (e) { ta.focus(); }
      }
    }
  }
  function saveHistNote() { flushNoteEditor(false); }   // 显式落账（编辑器保持打开），供调试/兼容

  /* 视口定位：把一整笔交易（进场→平仓）带进可见区域。
   * seek() 只在 state.follow 时才滚动，且 followLatest 仅处理「最新K线越过固定位置」的情形，
   * 因此往回跳到更早的交易时视口不会移动 —— 这里显式把该笔交易滚入画面。 */
  function revealTrade(eI, xI) {
    if (eI < 0) eI = xI;
    if (xI < 0) xI = eI;
    if (eI < 0) return;
    var lo = Math.min(eI, xI), hi = Math.max(eI, xI);
    var vc = chart.visibleCount();
    var span = hi - lo + 1;
    if (span <= vc * 0.82) chart.scrollToIndex(hi, 0.18);        // 宽松：平仓点落在回放固定位置，进出场同屏
    else if (span <= vc * 0.96) chart.scrollToIndex(lo, 0.97);   // 稍紧：进场点靠左边缘，尽量同屏
    else chart.scrollToIndex(hi, 0.18);                          // 放不下：优先保证平仓点（当前回放位置）可见
    chart.clampOffset();
    requestRender();
  }

  /* 分组头一行放得下吗？dateEl 自己的 scrollWidth 不受裁剪影响（拿得到完整宽度），
   * 右侧「N 笔 · 胜率」是原子块（flex:0 0 auto），7px 是两栏间距。
   * extra = 折叠箭头占的宽度（含间距）—— 2026-09-20 分组头加箭头后必须计入，否则会误判「放得下」。 */
  function headFits(dateEl, nEl, el, extra) {
    return dateEl.scrollWidth + nEl.offsetWidth + 7 + (extra || 0) <= el.clientWidth + 1;
  }

  /* 分组头「单行且不溢出」的兜底（2026-09-20）
   * ---------------------------------------------------------
   * 为什么不能只靠调 CSS 字号：同一段文案在不同机器上的渲染宽度差异极大 ——
   * 系统「最小字号」设置、字体替换（Segoe UI / 微软雅黑 / 苹方回退不同）都能让
   * 宽度轻松涨到 1.5 倍以上。实测侧栏内容宽固定 199px，10.5px 时正常字体只需
   * 138px（很宽裕），但被放大到约 1.5 倍就会开始折行 —— 用户截图里的
   * 「2026-09- / 20」「11 笔 · 胜率 / 63.6%」正是这么来的。
   * 所以结构上用 CSS 锁死「不可能换行/溢出」（flex-wrap:nowrap + overflow:hidden），
   * 这里再按实测宽度分三级退让，保证任何环境下都单行、且尽量把话说全：
   *   ① 降字号：9.5px → 8px，0.5px 一档；② 同年份时把「2026-09-20」压成「09-20」；
   *   ③ 仍放不下才交给 CSS 省略号（完整日期始终在 title 里可悬停查看）。
   * 事实上在正常环境里 9.5px 只需 125px（可用 199px），连 ① 都不会触发。 */
  function fitHistDayHeads(root) {
    /* 布局测量依赖浏览器能力：无 getComputedStyle（测试用的极简 DOM 桩）时直接跳过，
     * 不影响渲染 —— 字号兜底纯属「锦上添花」，结构上不换行由 CSS 保证。 */
    if (!root || !root.querySelectorAll || typeof getComputedStyle !== 'function') return;
    var rows = root.querySelectorAll('.hist-day');
    if (!rows.length) return;
    /* 只有全部分组同属一年时，才允许把年份省掉（否则 09-20 会出现歧义） */
    var years = {}, ykeys = 0;
    for (var y = 0; y < rows.length; y++) {
      var tEl = rows[y].querySelector ? rows[y].querySelector('.hist-day-d') : null;
      var yTxt = tEl && tEl.getAttribute ? (tEl.getAttribute('title') || '') : '';
      var yk = yTxt.slice(0, 4);
      if (yk && !years[yk]) { years[yk] = 1; ykeys++; }
    }
    var canDropYear = ykeys === 1;
    for (var i = 0; i < rows.length; i++) {
      var el = rows[i];
      /* 面板隐藏（display:none）时量不到布局，clientWidth 为 0 —— 直接跳过，
       * 等切到「历史」页签重新渲染时再量，避免把字号误降到下限。 */
      if (!el.clientWidth) continue;
      var dateEl = el.querySelector ? el.querySelector('.hist-day-d') : null;
      var nEl = el.querySelector('.hist-day-n');
      if (!dateEl || !nEl) continue;
      /* 折叠箭头也占宽度（8px 宽 + 4px 间距），必须计入「一行放得下」的判定 */
      var cEl = el.querySelector('.hist-caret');
      var cw = cEl ? ((cEl.offsetWidth || 8) + 4) : 0;
      var full = (dateEl.getAttribute && dateEl.getAttribute('title')) || dateEl.textContent;
      /* 2026-09-23：只在真的需要时才写 DOM。
       * 原先无条件执行 `el.style.fontSize = ''` 与 `dateEl.textContent = full`，而
       * textContent 赋值**一定会重建子节点** → 布局失效；紧接着 headFits() 又要读
       * scrollWidth / offsetWidth / clientWidth → 浏览器被迫为【每一个】日期分组做一次
       * 同步强制布局（写→读→写→读 交替，典型的 layout thrashing）。
       * 分组数 = 训练过的天数，攒到几十上百天时渲染一帧就是上百次强制布局。
       * 首屏与每次重渲染时，日期文本本就等于完整日期、字号也是空的，加判断后
       * 这两次写入都被跳过，headFits 读到的就是干净的缓存布局，成本接近 0。 */
      if (el.style.fontSize) el.style.fontSize = '';
      if (dateEl.textContent !== full) dateEl.textContent = full;
      var size = parseFloat(getComputedStyle(el).fontSize) || 9.5;
      var guard = 0;
      while (!headFits(dateEl, nEl, el, cw) && size > 8 && guard++ < 14) {
        size = Math.max(8, size - 0.5);
        el.style.fontSize = size + 'px';
      }
      if (!headFits(dateEl, nEl, el, cw) && canDropYear && full.length > 5) dateEl.textContent = full.slice(5);
    }
  }

  /* 日期分组（「日交易记录区域」）的收起 / 展开状态（2026-09-20 需求）
   * ---------------------------------------------------------
   * 触发方式：点击**分组头**（那一行「▾ 2026-09-20   11 笔 · 胜率 63.6%」）切换，
   *           箭头 ▾ / ▸ 直接反映当前状态；分组头始终保留日期与「N 笔 · 胜率」标注。
   * 默认状态：**全部展开** —— 这里只在用户主动收起时才写入 key，
   *           所以首次进入、切换标的、切换数据源都是展开态（不会残留上次的折叠）。
   * 存储：仅会话内的界面态，**不持久化**（刷新页面回到全部展开）。
   * 与备注的联动：正在编辑的那条记录若被折叠进收起的分组，会先自动保存再收起，
   *           避免出现「编辑器被藏起来但 noteEditingUid 还挂着」的假编辑态。 */
  var histDayCollapsed = {};   // histDayKey -> true（仅收起态才登记）

  function renderHistory() {
    var box = $('histList');
    if (!hist.list.length) {
      box.innerHTML = '<div class="empty">暂无历史成交记录<br><span style="font-size:11px">平仓后自动记录并保存到本地</span></div>';
      syncHistActions();
      /* 2026-09-23：空态也必须清掉 dirty，否则 renderPanels() 会**每一帧**重渲染这个空态
       * （innerHTML 重建 + syncHistActions 改两个按钮属性 → 每帧 style/layout/合成失效）。
       * 实测：600 条量级下正常路径只渲染 2 次，而空态路径是 134 帧 × 2 个按钮属性写入。 */
      historyDirty = false;
      return;
    }
    /* 按训练发生日期分组（真实时钟 savedAt，而非图表中的K线时间）：
     * 同一天的训练归入一组并标注日期，组内/组间均按训练时间倒序 */
    var groups = [], gmap = {};
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (!r || !r.uid) continue;
      var ts = r.savedAt || 0;
      var key = histDayKey(ts);
      var g = gmap[key];
      if (!g) { g = { key: key, ts: ts, items: [] }; gmap[key] = g; groups.push(g); }
      if (ts > g.ts) g.ts = ts;
      g.items.push(r);
    }
    groups.sort(function (a, b) { return b.ts - a.ts; });
    var html = '';
    for (var gi = 0; gi < groups.length; gi++) {
      var gg = groups[gi];
      var arr = gg.items.slice().sort(function (a, b) { return (b.savedAt || 0) - (a.savedAt || 0); });
      /* 当天胜率（2026-09-20 需求）：日期分组头在「N 笔」后补一个**当日**胜率。
       *   · 口径与右侧「统计」页完全一致 —— 直接复用 briefStats（pnl > 0 记胜、< 0 记亏、
       *     = 0 只计入总笔数不计胜负），避免两处算法漂移出现「同一天两个胜率」；
       *   · 统计范围严格限定为本组（同一个 histDayKey）的记录，与分组头日期一一对应；
       *   · 全部记录都没有可用的 pnl 时不显示胜率，避免出现无意义的 0.0%。 */
      var bs = briefStats(arr);
      var rateTxt = bs.count ? '<span class="hist-day-rate">· 胜率 ' + bs.rate.toFixed(1) + '%</span>' : '';
      /* 分组头 = 收起 / 展开开关（默认展开）：data-day-toggle 让 bindHist 的事件委托统一处理 */
      var folded = !!histDayCollapsed[gg.key];
      html += '<div class="hist-group' + (folded ? ' collapsed' : '') + '">' +
        '<div class="hist-day" data-day-toggle="' + esc(gg.key) + '" title="' +
        esc(gg.key) + ' · ' + (folded ? '点击展开当天记录' : '点击收起当天记录') + '">' +
        '<span class="hist-caret">&#9662;</span>' +
        '<span class="hist-day-d" title="' + esc(gg.key) + '">' + esc(gg.key) + '</span>' +
        '<span class="hist-day-n">' + arr.length + ' 笔' + rateTxt + '</span></div>';
      if (folded) { html += '</div>'; continue; }   // 收起：不渲染当天的卡片
      for (var k = 0; k < arr.length; k++) {
        var r2 = arr[k];
        /* 星标（2026-09-20 改造）：**不再是可点的收藏按钮**，而是「是否已归入任一收藏夹」的派生指示 ——
         * 归类过的显示金色实心 ★，未归类的不渲染星标（既不是空心 ☆、也没有 data-star 可点）。
         * 归类关系一变化就由 syncHistStarFields() 全量重算并重渲染，所以星标永远与收藏夹一致。 */
        var starred = isFavMember(r2.uid);
        /* 精简：只显示开单方向、盈亏百分比与收藏星标（隐藏价格、时间、备注等冗余信息）
         * 备注文本不直接展示在卡片上：点击卡片上的「✎」小画笔即可展开备注编辑区查看/修改
         * （有备注时画笔高亮；备注内容在「收藏夹」成员条目里也会同步展示） */
        /* 盈亏**只显示百分比**（2026-09-20 需求）：原先「金额 + (百分比)」两栏合并为一栏，
         * 与收藏夹成员行 / 移出确认框共用 pnlPctTxt()，两处列表口径完全一致。
         * 旧记录缺 entry/qty 时留空占位，保持「画笔 / 星标」两列水平对齐。 */
        var hpct = pnlPctTxt(r2);
        /* 画笔按钮：editing=当前正在编辑（激活态，强提示）；note=该笔已有备注（高亮）；
         * 二者独立——「有备注」不等于「正在编辑」，避免用户混淆当前选中项 */
        var nbEditing = (noteEditingUid === r2.uid);
        var nbCls = 'hist-note-btn' + (r2.note ? ' on' : '') + (nbEditing ? ' editing' : '');
        var nbTitle = nbEditing ? '备注编辑中 · 点击画笔收起' : (r2.note ? '查看 / 编辑备注' : '添加备注');
        var nbGlyph = nbEditing ? '&#9999;' : '&#9998;';   // 激活态切换为更醒目的铅笔图标
        html += '<div class="card hist-card' + (starred ? ' fav' : '') + '" data-uid="' + esc(r2.uid) + '">' +
          '<span class="tag ' + (r2.side === 'buy' ? 'buy' : 'sell') + '">' + (r2.side === 'buy' ? '多' : '空') + '</span>' +
          '<span class="mono ' + pnlCls(r2.pnl) + ' hist-pnl">' + hpct + '</span>' +
          '<button class="' + nbCls + '" data-note="' + esc(r2.uid) + '" title="' + nbTitle + '">' + nbGlyph + '</button>' +
          (starred ? '<span class="hist-star" title="已归入收藏夹">&#9733;</span>' : '') +
          '</div>';
        /* 内联备注编辑器：展开在该卡片正下方（右侧栏内，不弹独立窗口），可边看图边备注。
         * 自动保存：输入停顿后自动落账；切换到其他记录 / 再次点击画笔 / Esc 收起时也会先自动保存，
         * 因此无需「保存」按钮，忘点保存也不会丢内容。点击图表或列表空白处不会收起（保持展开）。 */
        if (noteEditingUid === r2.uid) {
          html += '<div class="note-editor" data-note-editor="' + esc(r2.uid) + '">' +
            '<textarea id="noteInput" data-note-input="' + esc(r2.uid) + '" rows="3" placeholder="输入备注，自动保存…">' + esc(noteDraft || '') + '</textarea>' +
            '</div>';
        }
      }
      html += '</div>';
    }
    box.innerHTML = html;
    fitHistDayHeads(box);   // 分组头「日期 + N 笔 · 胜率」必须单行且不溢出侧栏
    fitNoteInput();
    syncHistActions();      // 同步「一键删除 / 撤销」按钮的可用状态
    historyDirty = false;
  }

  /* 点击日期分组头 = 收起 / 展开当天的交易记录。
   * · 展开态不写 histDayCollapsed（只在收起时才登记），所以「默认展开」不依赖初始化；
   * · 折叠时若正在编辑的记录属于该分组，先自动保存并收起编辑器（不留假编辑态）；
   * · 只重渲染列表：不影响图表、不影响其它分组的折叠状态。 */
  function histDayKeyOfUid(uid) {
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (r && r.uid === uid) return histDayKey(r.savedAt || 0);
    }
    return null;
  }
  function toggleHistDay(key) {
    if (!key) return false;
    if (histDayCollapsed[key]) {
      delete histDayCollapsed[key];           // 展开
    } else {
      if (noteEditingUid && histDayKeyOfUid(noteEditingUid) === key) flushNoteClose();
      histDayCollapsed[key] = true;           // 收起
    }
    historyDirty = true;
    renderHistory();
    return !!histDayCollapsed[key];
  }

  /* 备注输入框自动高度：按内容撑开，保证文字全部展示（不出现内部滚动条） */
  function fitNoteInput() {
    var ta = $('noteInput');
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.max(ta.scrollHeight, 0) + 'px';
  }

  function bindHist() {
    $('histList').addEventListener('click', function (e) {
      /* 备注编辑器内部点击（textarea 聚焦/定位光标等）：直接放行输入，
       * 不触发收起、不触发「定位交易」。注意 .note-editor 是卡片的兄弟节点
       * 而非其内部子节点——若不排除，点击输入框会被误判为「点击空白处」而收起编辑器。 */
      if (e.target.closest && e.target.closest('[data-note-editor]')) {
        e.stopPropagation();
        return;
      }
      /* 小画笔：仅负责展开 / 收起对应的备注栏，绝不触发视图定位（与点击卡片严格区分）。
       * 再次点击同一画笔 = 手动收起备注（显式手动折叠）；
       * 点击其他记录的画笔 = 仅切换备注（旧备注先自动保存、新备注展开），不跳转图表。 */
      var nb = e.target.closest('[data-note]');
      if (nb) {
        e.stopPropagation();
        var penUid = nb.dataset.note;
        if (noteEditingUid === penUid) { flushNoteClose(); return; }   // 手动收起（当前已展开）
        openNoteEditor(penUid);   // 仅展开/收起备注，不触发任何定位操作
        return;
      }
      /* 日期分组头（「日交易记录区域」）：点击 = 收起 / 展开当天的记录。
       * 放在卡片判断之前 —— 分组头不是卡片，但必须优先拦下，避免冒泡去触发定位。 */
      var dh = e.target.closest('[data-day-toggle]');
      if (dh) { e.stopPropagation(); toggleHistDay(dh.dataset.dayToggle); return; }
      /* 星标已改造为「是否已归入收藏夹」的派生指示（只读），不再是可点按钮，
       * 因此这里不再有星标点击分支 —— 归类请走右键菜单「归类到收藏夹」。 */
      var card = e.target.closest('[data-uid]');
      /* 点击列表空白处：不再收起备注（保持展开，符合「保持展开」规则；草稿仍有输入防抖自动保存） */
      if (!card) { return; }
      /* 点击卡片 = 定位该笔交易 + 自动展开备注编辑器；已展开则保持展开（仅重新定位，不收起） */
      var uid = card.dataset.uid;
      if (noteEditingUid === uid) { jumpToTradeByUid(uid); return; }   // 同一条记录：保持展开
      jumpToTradeByUid(uid);
      openNoteEditor(uid);
    });
    /* 备注输入实时同步草稿并自动撑高；输入停顿 ~0.8s 后自动保存（无需点保存按钮） */
    $('histList').addEventListener('input', function (e) {
      var ta = e.target && e.target.closest && e.target.closest('[data-note-input]');
      if (!ta) return;
      noteDraft = ta.value || '';
      fitNoteInput();
      if (noteSaveTimer) clearTimeout(noteSaveTimer);
      noteSaveTimer = setTimeout(function () { noteSaveTimer = null; flushNoteEditor(true); }, 800);
    });
    /* 编辑区内 Esc = 自动保存并收起（不再丢弃内容），不冒泡给全局快捷键 */
    $('histList').addEventListener('keydown', function (e) {
      var ta = e.target && e.target.closest && e.target.closest('[data-note-input]');
      if (!ta) return;
      var kk = (e.key || '').toLowerCase();
      if (kk === 'escape' || kk === 'esc') {
        if (e.preventDefault) e.preventDefault();
        if (e.stopPropagation) e.stopPropagation();
        flushNoteClose();
      }
      /* 回车不拦截：textarea 默认换行，不作为提交 */
    });
    /* 注意：不再因「点击 / 拖动图表（侧栏以外）」而自动收起备注。
     * 需求：点开交易记录后备注栏保持展开；仅「切换到另一条不同记录」或「手动收起
     * （再次点击同一画笔 / Esc）」才收起。内容不会丢失——输入停顿 ~0.8s 自动保存，
     * 切换 / 手动收起时也会先自动保存。 */
    /* 右键卡片 → 菜单（备注 / 删除该记录；删除能力于 2026-09-17 由用户本人撤销禁删规则后开放） */
    $('histList').addEventListener('contextmenu', function (e) {
      var card = e.target.closest('[data-uid]');
      if (!card) return;
      if (e.preventDefault) e.preventDefault();
      e.stopPropagation();
      openHistMenu(e.clientX || 0, e.clientY || 0, card.dataset.uid);
    });
    var hm = $('histMenu');
    if (hm) {
      hm.addEventListener('click', function (e) {
        /* ① 收藏夹勾选面板内的条目（归类 / 取消归类、或新建后归类）——不能关菜单 */
        var fchip = e.target.closest('[data-fav-pick]');
        if (fchip) {
          e.stopPropagation();
          toggleFavMember(fchip.dataset.favPick, ctxHistUid);
          renderHistFavMenu(ctxHistUid);
          repositionHistMenu();
          return;
        }
        if (e.target.closest('[data-act="newfav"]')) {
          e.stopPropagation();
          openFavModal('new', null, ctxHistUid);   // 新建成功后自动把该笔归入
          return;
        }
        /* ② 「归类到收藏夹 ▸」：就地展开 / 收起勾选面板（不跳二级浮层，小屏不会被裁切） */
        var fv = e.target.closest('[data-act="fav"]');
        if (fv) {
          e.stopPropagation();
          toggleHistFavMenuPanel();
          return;
        }
        /* ③ 其余普通菜单项：关菜单后执行 */
        var b = e.target.closest('.cm-item');
        if (!b) return;
        var uid = ctxHistUid;
        closeHistMenu();
        if (b.dataset.act === 'note' && uid) {
          /* 从收藏夹右键进来的：编辑器开在收藏夹侧（当前页签）；历史侧照旧 */
          if (histMenuFromFav) openFavNoteEditor(uid); else openNoteEditor(uid);
        }
        else if (b.dataset.act === 'del' && uid) deleteHist(uid);   // 删除该记录（2026-09-17 起开放）
      });
      /* 点击菜单外 / Esc 关闭 */
      document.addEventListener('mousedown', function (e) {
        if (hm.hidden) return;
        if (e.target && e.target.closest && e.target.closest('#histMenu')) return;
        closeHistMenu();
      });
      window.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && !hm.hidden) closeHistMenu();
      });
    }
    /* 列表右上角操作：一键删除（清空当前标的）+ 撤销上一次删除 —— 2026-09-17 起开放。
     * 一键删除走确认弹窗（openHistWipeConfirm → 用户确认 → deleteAllHist）；
     * 单笔删除（右键菜单）不弹确认，直接执行。 */
    var bch = $('btnClearHist');
    if (bch) bch.onclick = function () { openHistWipeConfirm(); };
    var buh = $('btnUndoHist');
    if (buh) buh.onclick = function () { undoHistDelete(); };
    syncHistActions();
  }

  /* =========================================================
   * 收藏夹（2026-09-20 取代原「统计」页）
   * ---------------------------------------------------------
   * 需求：把右侧第 2 个页签从「统计」整体改成「收藏夹管理界面」——
   *   ① 原统计页的当次胜率 / 总胜率 / 权益曲线 / 面板快捷键清单**全部移除**；
   *   ② 支持创建、命名（重命名）、删除收藏夹；
   *   ③ 在「历史」页签里右键单笔成交 → 归类到指定收藏夹（可多选，再点取消）；
   *   ④ 每个收藏夹标题必须标注其包含的交易笔数与胜率。
   * 2026-09-22 增补（同日交互改版）：
   *   ⑤ 点击成员（含点击收起态的备注文字）= 定位该笔交易 + 打开备注编辑器（expandFavNoteOnJump）；
   *   ⑥ 收藏夹里右键成员 = 弹出与「历史」页签**完全同一套**的右键菜单（归类 / 备注 / 删除），
   *      「按分类查看与管理」由收藏夹分组视图承担（每组 = 一个分类）。
   *
   * 数据存储（localStorage 'kline_replay_favs_v1'）
   *   { "BTCUSDT": [ { id, name, at, uids: [...] } ], "XAU": [ ... ] }
   *   · 与历史记录同样**按标的存档**（键 = state.symbol）——历史列表只显示当前标的的
   *     记录，收藏夹成员也必然同属一个标的，切标的时各看各的，不会串味；
   *   · 收藏夹**只存 uid、不复制记录内容**：记录本体仍在 HIST_KEY 里，因此不存在
   *     「两份数据谁为准」的问题 —— 记录没了，归类自然不会指向任何东西（渲染时过滤）。
   *
   * 联动逻辑（见 deleteHist / deleteAllHist / undoHistDelete 内的调用）
   *   · 归类 / 取消归类：只改收藏夹的 uids，绝不触碰历史记录；
   *   · 删除收藏夹    ：只丢这一层归类，历史记录原样保留（确认弹窗里写明，避免误以为删记录）；
   *   · 删除历史记录  ：单条 / 批量都会调用 purgeFavUids() 把 uid 从所有收藏夹摘掉，
   *                     并把「原归属」记进 histTrash；撤销删除时由 restoreFavUids() 原样还原；
   *   · 胜率口径      ：与历史分组头「当日胜率」共用 briefStats()，两处永远一致。
   * ========================================================= */
  var FAV_KEY = 'kline_replay_favs_v1';
  var FAV_NAME_MAX = 20;
  var fav = { folders: [] };    // 当前标的的收藏夹列表
  var favDirty = true;          // 收藏夹面板需要重渲染
  var favOpen = {};             // folderId -> true（成员列表展开态，纯界面态、不持久化）
  /* 收藏夹里的备注：就地编辑（2026-09-22 交互改版）
   * ---------------------------------------------------------
   * 2026-09-22 起取消「点备注行展开全文 / 再点收起」的只读展开态（favNoteOpen 已删）：
   *   备注只有两种打开方式 —— ① 点击成员（或点击收起态的备注文字，视为点击成员）
   *   = 定位该笔 + 直接展开备注编辑器；② 单独点成员行的「✎」= 就地展开编辑器。
   *   备注行平时恒为 1 行收起显示（悬停看全文），编辑器收起即回到 1 行，无残留态。
   * 就地编辑：成员行右侧的「✎」在同一位置展开内联编辑器（复用历史侧那套自动保存），
   *   写的是**同一条历史记录的 note 字段** —— 两处只是同一份数据的两个视图，
   *   因此「历史里改 → 收藏夹跟着变」「收藏夹里改 → 历史跟着变」天然成立。
   * 同一时刻全应用只允许一个备注编辑器处于打开状态（见 openNoteEditor / openFavNoteEditor
   *   的互斥处理）：两边各存一份草稿，若同时开着，先收起的那一边会把旧草稿写回去。 */
  var favNoteUid = null;        // 当前在收藏夹里编辑备注的记录 uid（null = 未编辑）
  var favNoteDraft = '';        // 收藏夹侧编辑器的草稿
  var favNoteTimer = null;      // 自动保存防抖定时器
  var favModalMode = 'new';     // 'new' | 'rename'
  var favModalId = null;        // 重命名目标收藏夹 id
  var favModalUid = null;       // 「新建后顺手归类」的目标记录 uid
  var favDelId = null;          // 待删除的收藏夹 id（确认弹窗中）

  function favLoad() {
    fav.folders = [];
    try {
      var all = JSON.parse(localStorage.getItem(FAV_KEY) || '{}') || {};
      var arr = Array.isArray(all[state.symbol]) ? all[state.symbol] : [];
      for (var i = 0; i < arr.length; i++) {
        var f = arr[i];
        if (!f || !f.id) continue;
        fav.folders.push({
          id: String(f.id),
          name: String(f.name || '未命名'),
          at: f.at || 0,
          uids: Array.isArray(f.uids) ? f.uids.slice() : []
        });
      }
    } catch (e) { }
    favOpen = {};
    favDirty = true;
    renderFavList();
  }

  function favPersist() {
    try {
      var all = {};
      try { all = JSON.parse(localStorage.getItem(FAV_KEY) || '{}') || {}; } catch (e) { }
      var out = [];
      for (var i = 0; i < fav.folders.length; i++) {
        var f = fav.folders[i];
        out.push({ id: f.id, name: f.name, at: f.at, uids: f.uids });
      }
      all[state.symbol] = out;
      localStorage.setItem(FAV_KEY, JSON.stringify(all));
    } catch (e) { }
  }

  function favNewId() {
    return 'fav' + Date.now().toString(36) + Math.floor(Math.random() * 46656).toString(36);
  }
  function favIndexOf(id) {
    for (var i = 0; i < fav.folders.length; i++) if (fav.folders[i].id === id) return i;
    return -1;
  }
  function favFind(id) { var i = favIndexOf(id); return i < 0 ? null : fav.folders[i]; }
  /* 同一标的下不允许重名（忽略大小写与首尾空格），避免两个同名夹子无法区分 */
  function favNameTaken(name, exceptId) {
    var n = String(name == null ? '' : name).trim().toLowerCase();
    for (var i = 0; i < fav.folders.length; i++) {
      var f = fav.folders[i];
      if (f.id === exceptId) continue;
      if (f.name.trim().toLowerCase() === n) return true;
    }
    return false;
  }
  /* 收藏夹的「有效成员」：uid → 当前标的的历史记录（记录已被删的自动忽略），按训练时间倒序 */
  function favMembers(folder) {
    if (!folder) return [];
    var map = {};
    for (var k = 0; k < hist.list.length; k++) {
      var r = hist.list[k];
      if (r && r.uid) map[r.uid] = r;
    }
    var out = [];
    for (var i = 0; i < folder.uids.length; i++) {
      var rec = map[folder.uids[i]];
      if (rec) out.push(rec);
    }
    out.sort(function (a, b) { return (b.savedAt || 0) - (a.savedAt || 0); });
    return out;
  }
  /* 该笔当前是否「可见地」挂在某个已展开的收藏夹里（决定备注编辑器的落脚点是否还在） */
  function favUidVisible(uid) {
    if (!uid || !findHistRec(uid)) return false;
    for (var i = 0; i < fav.folders.length; i++) {
      var f = fav.folders[i];
      if (favOpen[f.id] && f.uids.indexOf(uid) !== -1) return true;
    }
    return false;
  }
  /* uid → 所属收藏夹 id 列表（右键菜单勾选态 + 删除联动都要用） */
  function favFoldersOf(uid) {
    var out = [];
    if (!uid) return out;
    for (var i = 0; i < fav.folders.length; i++) {
      if (fav.folders[i].uids.indexOf(uid) >= 0) out.push(fav.folders[i].id);
    }
    return out;
  }

  /* ---- 创建 / 命名 / 删除 ---- */
  function createFav(name, uid) {
    var n = String(name == null ? '' : name).trim();
    if (!n) { toast('收藏夹名称不能为空', 'err'); return null; }
    if (n.length > FAV_NAME_MAX) n = n.slice(0, FAV_NAME_MAX);
    if (favNameTaken(n, null)) { toast('已有同名收藏夹「' + n + '」', 'err'); return null; }
    var f = { id: favNewId(), name: n, at: Date.now(), uids: [] };
    fav.folders.push(f);
    if (uid && f.uids.indexOf(uid) < 0) f.uids.push(uid);
    favPersist();
    favDirty = true;
    renderFavList();
    if (uid) syncHistStarFields();   // 建夹时顺手归类的那笔 → 立刻带星标
    toast('已新建收藏夹「' + n + '」' + (uid ? '，并把这笔归入其中' : ''), 'ok');
    return f;
  }
  function renameFav(id, name) {
    var f = favFind(id);
    if (!f) { toast('收藏夹不存在', 'err'); return false; }
    var n = String(name == null ? '' : name).trim();
    if (!n) { toast('收藏夹名称不能为空', 'err'); return false; }
    if (n.length > FAV_NAME_MAX) n = n.slice(0, FAV_NAME_MAX);
    if (favNameTaken(n, id)) { toast('已有同名收藏夹「' + n + '」', 'err'); return false; }
    if (n === f.name) return true;             // 名称没变：静默放行（关弹窗即可）
    f.name = n;
    favPersist();
    favDirty = true;
    renderFavList();
    toast('已重命名为「' + n + '」', 'ok');
    return true;
  }
  /* 删除收藏夹：先弹确认（openFavDelConfirm → 用户确认 → deleteFav）。
   * 只丢这一层归类，**不动任何历史成交记录**。 */
  function openFavDelConfirm(id) {
    var f = favFind(id);
    if (!f) return false;
    favDelId = id;
    var n = favMembers(f).length;
    var t = $('favDelText');
    if (t) t.innerHTML = '将删除收藏夹 <b>' + esc(f.name) + '</b>（当前包含 <b>' + n + '</b> 笔成交）。';
    var m = $('favDelModal');
    if (m) m.hidden = false;
    return true;
  }
  function closeFavDelConfirm() {
    var m = $('favDelModal');
    if (m) m.hidden = true;
    favDelId = null;
  }
  function confirmFavDel() {
    var id = favDelId;
    closeFavDelConfirm();
    if (!id) return false;
    return deleteFav(id);
  }
  function deleteFav(id) {
    var i = favIndexOf(id);
    if (i < 0) return false;
    var f = fav.folders[i];
    var n = f.uids.length;
    fav.folders.splice(i, 1);
    delete favOpen[id];
    favPersist();
    favDirty = true;
    renderFavList();
    /* 这一夹里的记录不再属于任何收藏夹 → 星标要跟着消失 */
    syncHistStarFields();
    toast('已删除收藏夹「' + f.name + '」' + (n ? '（' + n + ' 笔归类已取消，历史记录仍在）' : ''), 'ok');
    return true;
  }

  /* ---- 从收藏夹移出成员：二次确认（2026-09-20 需求，防误触） ----
   * 在收藏夹成员条目上点 ✕ 不再立即移出，而是先弹确认框写明「哪一笔、从哪个夹子移出」；
   * 取消 / 关闭 / Esc / 点遮罩 一律**不执行**，只有点「确认移出」才真正移出。
   * 注：右键菜单里的勾选面板（取消勾选）仍是即时的 —— 那是归类入口本身，
   *     加一道确认反而会把「连续勾选」这个主流程打断。 */
  var favRmFid = null;    // 待移出的收藏夹 id
  var favRmUid = null;    // 待移出的记录 uid
  function openFavRmConfirm(fid, uid) {
    var f = favFind(fid);
    if (!f || !uid) return false;
    favRmFid = fid; favRmUid = uid;
    var rec = null;
    for (var i = 0; i < hist.list.length; i++) {
      if (hist.list[i] && hist.list[i].uid === uid) { rec = hist.list[i]; break; }
    }
    var side = rec ? (rec.side === 'buy' ? '多' : '空') : '';
    /* 盈亏只显示百分比（2026-09-20 需求）：确认框里也不再出现金额，与列表口径一致 */
    var pnlTxt = rec ? pnlPctTxt(rec) : '';
    var t = $('favRmText');
    if (t) {
      t.innerHTML = '将把 ' + (side ? '<b>' + side + ' ' + esc(pnlTxt) + '</b> ' : '') +
        '这笔成交从收藏夹 <b>' + esc(f.name) + '</b> 移出。';
    }
    var m = $('favRmModal');
    if (m) m.hidden = false;
    return true;
  }
  function closeFavRmConfirm() {
    var m = $('favRmModal');
    if (m) m.hidden = true;
    favRmFid = null; favRmUid = null;
  }
  function confirmFavRm() {
    var fid = favRmFid, uid = favRmUid;
    closeFavRmConfirm();
    if (!fid || !uid) return false;
    toggleFavMember(fid, uid);          // 真正移出（内部会同步星标并重渲染）
    return true;
  }

  /* ---- 归类 / 取消归类 ---- */
  function toggleFavMember(fid, uid) {
    var f = favFind(fid);
    if (!f || !uid) return false;
    var i = f.uids.indexOf(uid);
    var added = i < 0;
    if (added) f.uids.push(uid); else f.uids.splice(i, 1);
    favPersist();
    favDirty = true;
    renderFavList();
    /* 归类关系变了 → 立刻重算星标（已归入的自动带★，移出后星标消失） */
    syncHistStarFields();
    toast(added ? ('已归入「' + f.name + '」') : ('已从「' + f.name + '」移出'), 'ok');
    return added;
  }

  /* ---- 与「删除历史记录」的联动 ---- */
  /* 把 uid 从所有收藏夹摘掉，返回 { uid: [原所属收藏夹 id] } 供撤销还原 */
  function purgeFavUids(uids) {
    var map = {};
    var changed = false;
    for (var u = 0; u < uids.length; u++) {
      var uid = uids[u];
      if (!uid) continue;
      for (var i = 0; i < fav.folders.length; i++) {
        var f = fav.folders[i];
        var k = f.uids.indexOf(uid);
        if (k < 0) continue;
        f.uids.splice(k, 1);
        if (!map[uid]) map[uid] = [];
        map[uid].push(f.id);
        changed = true;
      }
    }
    if (changed) { favPersist(); favDirty = true; renderFavList(); syncHistStarFields(); }
    return map;
  }
  /* 撤销删除时把归类还回去（收藏夹在这期间已被删掉的，放弃还原该条归属） */
  function restoreFavUids(map) {
    if (!map) return false;
    var changed = false;
    for (var uid in map) {
      if (!Object.prototype.hasOwnProperty.call(map, uid)) continue;
      var ids = map[uid] || [];
      for (var i = 0; i < ids.length; i++) {
        var f = favFind(ids[i]);
        if (!f) continue;
        if (f.uids.indexOf(uid) < 0) { f.uids.push(uid); changed = true; }
      }
    }
    if (changed) { favPersist(); favDirty = true; renderFavList(); syncHistStarFields(); }
    return changed;
  }

  /* ---- 收藏夹里的备注：展开 / 收起 + 就地编辑（2026-09-20） ----
   * 数据侧只有一条规则：**备注永远存在历史记录的 note 字段上**，收藏夹从不复制它。
   * 所以这里的「编辑」与「历史」页签里的备注编辑器写的是同一个字段，
   * 两个方向都自动同步，不需要任何拷贝 / 合并逻辑。 */
  function findHistRec(uid) {
    if (!uid) return null;
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (r && r.uid === uid) return r;
    }
    return null;
  }
  /* 就地更新成员的「✎」状态（不整表重渲染 —— 正在输入的 textarea 会被重建而丢焦点） */
  function syncFavNoteBtn(uid, txt, editing) {
    var box = $('favList');
    if (!box || !box.querySelector) return;
    var btn = box.querySelector('[data-fav-note="' + uid + '"]');
    if (!btn) return;
    btn.className = 'fav-note-btn' + (txt ? ' on' : '') + (editing ? ' editing' : '');
    btn.title = editing ? '备注编辑中 · 点击收起编辑器' : (txt ? '查看 / 编辑该笔备注' : '添加备注');
  }
  /* 展开收藏夹里的备注编辑器。与历史侧互斥：打开前先把历史侧的编辑器落账收起，
   * 避免两份草稿同时存在（后收起的那一份会用旧内容覆盖新内容）。 */
  function openFavNoteEditor(uid) {
    if (favNoteUid === uid) return true;      // 已展开：保持展开
    if (favNoteUid) {
      flushFavNote(true);                     // 切换记录前先落账上一份草稿
    }
    if (noteEditingUid) flushNoteClose();     // 历史侧编辑器让位（先自动保存再收起）
    var rec = findHistRec(uid);
    if (!rec) return false;
    favNoteUid = uid;
    favNoteDraft = rec.note || '';
    favDirty = true;
    renderFavList();
    focusFavNoteInput();
    return true;
  }
  /* 收起编辑器 —— 备注回到**默认的收起 1 行**（2026-09-22 起没有只读展开态，
   * 收起即回到 1 行，天然不残留任何展开状态）。 */
  function closeFavNoteEditor() {
    if (favNoteTimer) { clearTimeout(favNoteTimer); favNoteTimer = null; }
    favNoteUid = null;
    favNoteDraft = '';
  }
  /* 自动保存草稿到历史记录本体。silent=true 用于打字过程中的防抖保存（不弹提示）。 */
  function flushFavNote(silent) {
    if (favNoteTimer) { clearTimeout(favNoteTimer); favNoteTimer = null; }
    var uid = favNoteUid;
    if (!uid) return false;
    var rec = findHistRec(uid);
    if (!rec) return false;
    var txt = String(favNoteDraft || '').trim();
    if (txt === (rec.note || '').trim()) return false;   // 未变化：不落账、不提示
    rec.note = txt;
    histPersist();
    historyDirty = true;      // 历史列表下次渲染即取到新备注（此刻它多半是隐藏的）
    /* 不重渲染收藏夹：textarea 正在输入，重建会丢焦点。只就地刷新「✎」的高亮态。 */
    syncFavNoteBtn(uid, txt, favNoteUid === uid);
    /* 反向同步：若「历史」页签里正开着同一笔的编辑器，把它的草稿与文本域一起改掉，
     * 否则它之后收起时会把旧草稿写回去、覆盖掉这里刚保存的内容。 */
    if (noteEditingUid === uid) {
      noteDraft = txt;
      var hta = $('noteInput');
      if (hta) hta.value = txt;
    }
    if (!silent) toast(txt ? '备注已自动保存' : '备注已清除', 'ok');
    return true;
  }
  /* 自动保存并收起：点同一支画笔 / Esc / 收起所在收藏夹 / 切页签时触发 */
  function flushFavNoteClose() {
    var changed = flushFavNote(false);
    if (favNoteUid || changed) { closeFavNoteEditor(); favDirty = true; renderFavList(); }
  }
  function focusFavNoteInput() {
    var ta = $('favNoteInput');
    if (ta && ta.focus) {
      try { ta.focus({ preventScroll: true }); }
      catch (e) { ta.focus(); }
    }
  }
  /* 收藏夹侧编辑器的自动高度（与历史侧 fitNoteInput 同款：按内容撑开，不出现内部滚动条） */
  function fitFavNoteInput() {
    var ta = $('favNoteInput');
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.max(ta.scrollHeight, 0) + 'px';
  }
  /* ---- 收藏夹面板渲染 ---- */
  /* 侧栏可用宽仅 199px，标题与「N 笔 · 胜率 X%」挤一行必然折行 / 溢出，故标题区固定两行：
   *  ① 折叠箭头 + 名称（唯一可收缩项，超长省略号）+ 重命名 / 删除按钮；
   *  ② 「N 笔 · 胜率 X%」（需求要求的标注，独占一行，10px）。
   * 结构上 nowrap + overflow:hidden，任何字体环境下都不会换行。 */
  function renderFavList() {
    var box = $('favList');
    favDirty = false;
    if (!box) return;
    /* 正在编辑备注的那一笔若已不在任何「展开着」的收藏夹里（夹子被删 / 被收起 / 该笔被移出），
     * 编辑器就没有落脚点了 —— 先落账再收起，避免留下「编辑器不可见但状态还挂着」的假编辑态。 */
    if (favNoteUid && !favUidVisible(favNoteUid)) { flushFavNote(true); closeFavNoteEditor(); }
    /* 空列表不再渲染任何说明文案（2026-09-20 需求：收藏夹界面里不放文字说明）——
     * 新建入口就是面板右上角的「+ 新建」按钮。 */
    if (!fav.folders.length) {
      box.innerHTML = '';
      return;
    }
    var html = '';
    for (var i = 0; i < fav.folders.length; i++) {
      var f = fav.folders[i];
      var mem = favMembers(f);
      /* 笔数 = 该收藏夹当前包含的成交笔数（记录被删后自动减少）；
       * 胜率复用 briefStats —— 口径与历史分组头「当日胜率」完全一致；
       * 没有任何可统计的记录时显示「胜率 —」，不伪造 0.0%。 */
      var bs = briefStats(mem);
      var rTxt = bs.count ? ('胜率 ' + bs.rate.toFixed(1) + '%') : '胜率 —';
      var open = !!favOpen[f.id];
      html += '<div class="card fav-card' + (open ? ' open' : '') + '" data-fid="' + esc(f.id) + '">' +
        '<div class="fav-title" data-fav-toggle="' + esc(f.id) + '" title="' + esc(f.name) + ' · 点击展开 / 收起成员">' +
          '<span class="fav-caret">&#9656;</span>' +
          '<span class="fav-name">' + esc(f.name) + '</span>' +
          '<span class="fav-acts2">' +
            '<button class="fav-btn" data-fav-ren="' + esc(f.id) + '" title="重命名该收藏夹">&#9998;</button>' +
            '<button class="fav-btn del" data-fav-del="' + esc(f.id) + '" title="删除该收藏夹（只取消归类，不删历史记录）">&#10005;</button>' +
          '</span>' +
        '</div>' +
        '<div class="fav-meta">' +
          '<span class="fav-n">' + mem.length + ' 笔</span>' +
          '<span class="fav-rate' + (bs.count ? '' : ' none') + '">· ' + rTxt + '</span>' +
        '</div>';
      if (open) {
        html += '<div class="fav-member-list">';
        /* 空成员不再渲染说明文案（2026-09-20 需求）——收起 / 展开与笔数在标题行已能看出 */
        for (var k = 0; k < mem.length; k++) {
          var r = mem[k];
          var nTxt = (typeof r.note === 'string') ? r.note.trim() : '';
          var nEdit = (favNoteUid === r.uid);         // 该笔正在收藏夹里编辑备注
          /* 备注行 + 编辑器（2026-09-22 交互改版）：
           *  · 备注只有两种打开方式 —— ① 点击成员（含点击收起态的备注文字，同属成员点击）
           *    = 定位该笔 + 直接展开备注编辑器；② 单独点成员行的「✎」= 就地编辑。
           *  · 备注行恒为 1 行收起显示（悬停看全文），不再有只读展开 / 收起开关（caret 已删）；
           *  · 收起态的备注行也挂 data-fav-jump —— 点它的文字部分 = 点击该成员；
           *  · 编辑中不显示只读的备注行 —— 编辑器就在原位，避免「旧文本 + 编辑器」两份内容并存。
           * 备注本体只存一份（在历史记录上），这里只是它的一个视图，两处天然一致。 */
          html += '<div class="fav-member" data-uid="' + esc(r.uid) + '">' +
            '<div class="fav-member-row" data-fav-jump="' + esc(r.uid) + '" title="点击定位到该笔交易的平仓位置，并打开该笔备注编辑器">' +
              '<span class="tag ' + (r.side === 'buy' ? 'buy' : 'sell') + '">' + (r.side === 'buy' ? '多' : '空') + '</span>' +
              /* 盈亏只显示百分比（2026-09-20 需求）：与历史卡片共用 pnlPctTxt()，两处列表完全一致 */
              '<span class="fav-pnl ' + pnlCls(r.pnl) + '">' + pnlPctTxt(r) + '</span>' +
              '<button class="fav-note-btn' + (nTxt ? ' on' : '') + (nEdit ? ' editing' : '') +
                '" data-fav-note="' + esc(r.uid) + '" title="' +
                (nEdit ? '备注编辑中 · 点击收起编辑器' : (nTxt ? '查看 / 编辑该笔备注' : '添加备注')) + '">' +
                (nEdit ? '&#9999;' : '&#9998;') + '</button>' +
              '<button class="fav-rm" data-fav-rm="' + esc(r.uid) + '" data-fav-rmf="' + esc(f.id) + '" title="移出该收藏夹（不删除历史记录）">&#10005;</button>' +
            '</div>' +
            /* 备注默认只显示 1 行（收起态）+ 悬停看全文，绝不横向溢出 199px 的侧栏；
             * 点击备注文字 = 点击该成员（定位 + 打开备注编辑器），故同挂 data-fav-jump */
            (nTxt && !nEdit ? '<div class="fav-member-note" data-fav-jump="' + esc(r.uid) +
              '" title="' + esc(nTxt) + '（点击定位该笔并打开备注）">' +
              '<span class="fav-note-txt">' + esc(nTxt) + '</span>' +
              '</div>' : '') +
            (nEdit ? '<div class="note-editor fav-note-editor" data-fav-note-editor="' + esc(r.uid) + '">' +
              '<textarea id="favNoteInput" data-fav-note-input="' + esc(r.uid) + '" rows="3" placeholder="输入备注，自动保存…">' +
              esc(favNoteDraft || '') + '</textarea>' +
              '</div>' : '') +
            '</div>';
        }
        html += '</div>';
      }
      html += '</div>';
    }
    box.innerHTML = html;
    fitFavNoteInput();      // 收藏夹里正开着的备注编辑器按内容自适应高度
  }

  function bindFavPanel() {
    var box = $('favList');
    if (box) {
      box.addEventListener('click', function (e) {
        /* 备注编辑器内部（textarea 聚焦 / 定位光标）：放行输入，不触发展开、不触发定位。
         * 与历史侧同理：.fav-note-editor 是成员条目的子节点，不排除的话点输入框
         * 会被 [data-fav-jump] 命中而跳到图表去。 */
        if (e.target.closest && e.target.closest('[data-fav-note-editor]')) {
          e.stopPropagation();
          return;
        }
        /* 成员行「✎」= 在收藏夹里就地编辑该笔备注（与历史里的画笔同一份数据、双向同步）。
         * 再次点击同一支画笔 = 自动保存并收起编辑器。 */
        var ne = e.target.closest('[data-fav-note]');
        if (ne) {
          e.stopPropagation();
          var nu = ne.dataset.favNote;
          if (favNoteUid === nu) flushFavNoteClose(); else openFavNoteEditor(nu);
          return;
        }
        /* 备注行（收起态）也挂了 data-fav-jump：点击备注文字 = 点击该成员，
         * 落到下面的 [data-fav-jump] 分支 —— 定位 + 打开备注编辑器（2026-09-22 需求）。
         * （2026-09-22 起不再有「点备注行展开 / 收起」的只读开关，无独立分支。） */
        /* 移出成员（✕）：只取消归类，且**先弹二次确认**（2026-09-20 需求：防止在收藏夹里误触），
         * 不触发展开 / 定位。确认后才真正移出。 */
        var rm = e.target.closest('[data-fav-rm]');
        if (rm) { e.stopPropagation(); openFavRmConfirm(rm.dataset.favRmf, rm.dataset.favRm); return; }
        var ren = e.target.closest('[data-fav-ren]');
        if (ren) { e.stopPropagation(); openFavModal('rename', ren.dataset.favRen); return; }
        var del = e.target.closest('[data-fav-del]');
        if (del) { e.stopPropagation(); openFavDelConfirm(del.dataset.favDel); return; }
        /* 点成员 = 在主图上定位该笔交易（复用历史记录同一套定位逻辑），
         * 并直接打开该笔的备注编辑器（2026-09-22 交互改版：打开即编辑） */
        var jp = e.target.closest('[data-fav-jump]');
        if (jp) { e.stopPropagation(); var ju = jp.dataset.favJump; jumpToTradeByUid(ju); expandFavNoteOnJump(ju); return; }
        var tg = e.target.closest('[data-fav-toggle]');
        if (tg) {
          var id = tg.dataset.favToggle;
          if (favOpen[id]) delete favOpen[id]; else favOpen[id] = true;
          /* 收起该收藏夹时，里面开着的备注编辑器会跟着消失 ——
           * 交给 renderFavList() 的「编辑器落脚点已不可见」守卫自动落账并收起。 */
          renderFavList();
        }
      });
      /* 右键成员 → 弹「归类到收藏夹 / 添加备注 / 删除该记录」菜单（2026-09-22 交互改版：
       * 与「历史」页签**完全同一套右键菜单**（同一个 #histMenu、同一份勾选面板），
       * 不再使用成员行上的「⚑」按钮。fromFav=true 让「添加备注」把编辑器开在收藏夹侧。 */
      box.addEventListener('contextmenu', function (e) {
        var row = e.target.closest('[data-fav-jump]');
        if (!row) return;
        if (e.preventDefault) e.preventDefault();
        e.stopPropagation();
        openHistMenu(e.clientX || 0, e.clientY || 0, row.dataset.favJump, true);
      });
      /* 收藏夹侧备注编辑器：草稿实时同步 + 输入停顿 ~0.8s 自动保存（与历史侧同一套体验） */
      box.addEventListener('input', function (e) {
        var ta = e.target && e.target.closest && e.target.closest('[data-fav-note-input]');
        if (!ta) return;
        favNoteDraft = ta.value || '';
        fitFavNoteInput();
        if (favNoteTimer) clearTimeout(favNoteTimer);
        favNoteTimer = setTimeout(function () { favNoteTimer = null; flushFavNote(true); }, 800);
      });
      /* Esc = 自动保存并收起（不丢弃内容），不冒泡给全局快捷键；回车仍是换行 */
      box.addEventListener('keydown', function (e) {
        var ta = e.target && e.target.closest && e.target.closest('[data-fav-note-input]');
        if (!ta) return;
        var kk = (e.key || '').toLowerCase();
        if (kk === 'escape' || kk === 'esc') {
          if (e.preventDefault) e.preventDefault();
          if (e.stopPropagation) e.stopPropagation();
          flushFavNoteClose();
        }
      });
    }
    var nb = $('btnNewFav');
    if (nb) nb.onclick = function () { openFavModal('new', null); };
    bindFavModal();
  }

  /* ---- 新建 / 重命名弹窗 ---- */
  function openFavModal(mode, id, uid) {
    var isRen = (mode === 'rename');
    var f = isRen ? favFind(id) : null;
    if (isRen && !f) return false;
    favModalMode = isRen ? 'rename' : 'new';
    favModalId = isRen ? id : null;
    favModalUid = uid || null;
    var ti = $('favModalTitle');
    if (ti) ti.textContent = isRen ? '重命名收藏夹' : (uid ? '新建收藏夹并归类' : '新建收藏夹');
    var inp = $('favNameInput');
    if (inp) inp.value = isRen ? f.name : '';
    var hm = $('histMenu');
    if (hm) { hm.hidden = true; setHistFavPanel(false); }   // 从右键菜单进来时先收起菜单
    var m = $('favModal');
    if (m) m.hidden = false;
    if (inp && inp.focus) inp.focus();
    return true;
  }
  function closeFavModal() {
    var m = $('favModal');
    if (m) m.hidden = true;
    favModalId = null;
    favModalUid = null;
  }
  function saveFavModal() {
    var inp = $('favNameInput');
    var name = inp ? inp.value : '';
    var mode = favModalMode, id = favModalId, uid = favModalUid;
    var good = (mode === 'rename') ? renameFav(id, name) : !!createFav(name, uid);
    if (!good) return false;          // 名称为空 / 重名：弹窗保持打开，用户可继续改
    closeFavModal();
    return true;
  }
  function bindFavModal() {
    var m = $('favModal');
    if (m) {
      var s = $('btnFavSave'); if (s) s.onclick = function () { saveFavModal(); };
      var c = $('btnFavCancel'); if (c) c.onclick = function () { closeFavModal(); };
      var x = $('btnFavClose'); if (x) x.onclick = function () { closeFavModal(); };
      m.addEventListener('mousedown', function (e) { if (e.target === this) closeFavModal(); });
    }
    var inp = $('favNameInput');
    if (inp) {
      inp.addEventListener('keydown', function (e) {
        var k = e.key || '';
        if (k === 'Enter') {
          if (e.preventDefault) e.preventDefault();
          if (e.stopPropagation) e.stopPropagation();
          saveFavModal();
        } else if (k === 'Escape') {
          if (e.preventDefault) e.preventDefault();
          if (e.stopPropagation) e.stopPropagation();
          closeFavModal();
        }
      });
    }
    var dm = $('favDelModal');
    if (dm) {
      var ok = $('btnFavDelOk'); if (ok) ok.onclick = function () { confirmFavDel(); };
      var cc = $('btnFavDelCancel'); if (cc) cc.onclick = function () { closeFavDelConfirm(); };
      var xx = $('btnFavDelClose'); if (xx) xx.onclick = function () { closeFavDelConfirm(); };
      dm.addEventListener('mousedown', function (e) { if (e.target === this) closeFavDelConfirm(); });
    }
    /* 移出成员的二次确认：只有点「确认移出」才执行，其余出口（取消 / ✕ / 点遮罩 / Esc）一律不执行 */
    var rmm = $('favRmModal');
    if (rmm) {
      var rok = $('btnFavRmOk'); if (rok) rok.onclick = function () { confirmFavRm(); };
      var rcc = $('btnFavRmCancel'); if (rcc) rcc.onclick = function () { closeFavRmConfirm(); };
      var rxx = $('btnFavRmClose'); if (rxx) rxx.onclick = function () { closeFavRmConfirm(); };
      rmm.addEventListener('mousedown', function (e) { if (e.target === this) closeFavRmConfirm(); });
    }
  }

  /* ---- 右键菜单里的「归类到收藏夹」勾选面板（就地展开，不另开浮层） ---- */
  function setHistFavPanel(open) {
    var p = $('hmFavList');
    if (p) { p.hidden = !open; if (p.style) p.style.display = open ? '' : 'none'; }
    var head = $('hmFav');
    if (head && head.classList) head.classList.toggle('open', !!open);
  }
  function toggleHistFavMenuPanel() {
    var p = $('hmFavList');
    var willOpen = !(p && !p.hidden);
    if (willOpen) renderHistFavMenu(ctxHistUid);
    setHistFavPanel(willOpen);
    repositionHistMenu();   // 面板高度变化 → 重新夹住视口，避免顶出下边界
  }
  function renderHistFavMenu(uid) {
    var p = $('hmFavList');
    if (!p) return;
    p.innerHTML = favPickListHtml(uid);
  }
  /* 「归类到收藏夹」勾选列表的渲染本体 —— 历史 / 收藏夹两侧的右键菜单（hmFavList）
   * 共用同一份结构：已归入的显示勾选态（✔ + on 类），底部恒有「＋新建收藏夹…」入口。
   * 两个入口改的也是同一份数据（fav.folders[].uids），所以互相天然同步。 */
  function favPickListHtml(uid) {
    var mine = {};
    var ids = favFoldersOf(uid);
    for (var i = 0; i < ids.length; i++) mine[ids[i]] = 1;
    var html = '';
    /* 没有收藏夹时不再渲染「还没有收藏夹」说明（2026-09-20 需求：收藏夹界面不放文字说明），
     * 只保留下面的「＋新建收藏夹…」入口 —— 能否归类一眼就能从选项看出来。 */
    if (fav.folders.length) {
      for (var j = 0; j < fav.folders.length; j++) {
        var f = fav.folders[j];
        var on = !!mine[f.id];
        html += '<button class="cm-fav' + (on ? ' on' : '') + '" data-fav-pick="' + esc(f.id) + '" title="' +
          (on ? '点击移出「' : '点击归入「') + esc(f.name) + '」">' +
          '<span class="cm-chk">' + (on ? '&#10003;' : '') + '</span>' +
          '<span class="cm-fname">' + esc(f.name) + '</span>' +
          '<span class="cm-fav-n">' + favMembers(f).length + '</span>' +
          '</button>';
      }
    }
    html += '<button class="cm-fav cm-fav-new" data-act="newfav" title="新建一个收藏夹，并把这笔归入">' +
      '<span class="cm-chk">&#43;</span><span class="cm-fname">新建收藏夹…</span></button>';
    return html;
  }

  /* 点击收藏夹成员（含点击收起态的备注文字，2026-09-22 需求）= 定位该笔交易 + 打开备注编辑器
   * —— 点击即展开为可编辑状态（不再有只读展开态）；
   *    该笔正在编辑：本身即编辑器，不做任何切换。 */
  function expandFavNoteOnJump(uid) {
    if (!uid || favNoteUid === uid) return;
    if (!findHistRec(uid)) return;
    openFavNoteEditor(uid);
  }

  /* ---- 点击历史记录 → 直接在当前图表定位该笔交易 ----
   * 不弹详情、不进额外界面：把回放位置跳到平仓K线，并在主图上以
   * 「进场箭头 + 平仓箭头 + 高亮虚线」标注整段交易路径。 */
  function jumpToTradeByUid(uid) {
    var rec = null;
    for (var i = 0; i < hist.list.length; i++) if (hist.list[i] && hist.list[i].uid === uid) { rec = hist.list[i]; break; }
    if (!rec) return;
    var marker = replayMarkerFor(rec);
    if (!marker) { toast('当前数据中找不到该时间', 'err'); return; }
    var eI = marker.entryIdx, xI = marker.exitIdx;
    if (xI < 0 || !state.fullData || !state.fullData[xI]) { toast('当前数据中找不到该平仓位', 'err'); return; }
    /* 精准停在平仓K线这一终点：当前回放位置 = 平仓桶的完整闭合终点（已播放基础K根数），
     * 画面只显示到该桶为止，绝不越过/延伸出平仓之后的K线。 */
    var xBase = state.fullData[xI]._e;
    /* 若平仓位落在当前回放起点（startBase）之前，seek 无法回退到该处；
     * 把起点下移到进场桶开头，确保能真实重放到平仓，且端点恰为平仓K线、不往前越界显示。 */
    if (xBase < state.startBase) {
      var sBase = (eI >= 0 && state.fullData[eI]) ? Math.max(1, state.fullData[eI]._s + 1) : Math.max(1, xBase);
      setStartBase(sBase);   // 内部会 resetReplay()，重置到新起点
    }
    seek(xI);                 // idx == xI，chart.maxIndex == xI → 只显示到平仓K线为止
    /* 记录该笔历史交易的进出场位置，供主图标注回溯 */
    replayTrade = marker;
    replayTrade.uid = rec.uid;
    /* 关键：把整段交易滚进可见区域，且平仓点优先落在回放固定位置 */
    revealTrade(eI, xI);
    toast('已定位平仓处，路径已高亮', 'ok');
  }

  /* ================= 右侧面板 ================= */
  function bindPanels() {
    $('tabs').addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      var all = $('tabs').querySelectorAll('button');
      for (var i = 0; i < all.length; i++) all[i].classList.toggle('active', all[i] === b);
      var ps = document.querySelectorAll('.panel');
      for (var j = 0; j < ps.length; j++) ps[j].classList.toggle('active', ps[j].dataset.panel === b.dataset.tab);
      uiDirty = true;
      /* 切页签时把「另一侧」开着的备注编辑器先自动保存再收起（2026-09-20）：
       * 备注只有一份数据，同一时刻只允许一处编辑，否则先收起的旧草稿会覆盖新内容。 */
      if (b.dataset.tab === 'fav') {
        if (noteEditingUid) flushNoteClose();
        renderFavList();                 // 切到收藏夹页签时重渲染（笔数 / 胜率 / 备注取最新）
      }
      if (b.dataset.tab === 'hist') {
        if (favNoteUid) flushFavNoteClose();
        renderHistory();                 // 历史侧同样取最新（收藏夹里刚改过的备注要立刻体现）
      }
    });

  }

  function afterMutation() {
    saveSnapshot(state.idx);
    markStructure();
    requestRender();
  }

  /* 快捷开单：市价买入/卖出，数量固定 1 手（B 键买入、S 键卖出） */
  function quickOrder(side) {
    if (!state.data.length) { toast('暂无行情数据', 'err'); return; }
    var r = engine.submit({ type: 'market', side: side, qty: 1 });
    if (!r.ok) { toast(r.msg, 'err'); return; }
    afterMutation();
    toast('市价' + (side === 'buy' ? '买入' : '卖出') + ' 1手 #' + r.id + ' @' + fmt(engine.price()), 'ok');
  }
  /* 快捷全部平仓（C 键） */
  function quickCloseAll() {
    if (!engine.positions.length) { toast('当前没有持仓', 'err'); return; }
    var n = engine.closeAll();
    afterMutation();
    toast('已市价平仓 ' + n + ' 笔持仓', 'ok');
  }

  /* ---- 面板渲染 ---- */
  /* 2026-09-20：原「统计」页（当次胜率 / 总胜率 / 权益曲线 / 面板快捷键清单）已整体移除，
   * 该页签改为收藏夹管理，不再参与每帧刷新 —— 收藏夹只在自身数据变化时重渲染。 */
  /* 【2026-09-23 二次修复 · 回放中持续卡顿的真正来源】
   * ---------------------------------------------------------
   * 原先：`if (structureDirty || ...) { if (histActive || historyDirty) renderHistory(); }`
   *   structureDirty = 「引擎结构变了」，而回放**每推进一步**（seek → onNewBar / 撮合 / 平仓）
   *   都会 markStructure() 置位。于是只要页签停在「历史」，**回放每根 K 线都整表重建一次
   *   历史列表**：600 条记录实测 83 ms/帧，连续播放时帧间隔飙到 400~500 ms —— 鼠标指针
   *   肉眼可见地发飘、拖不动，正是用户报的「卡顿 + 指针延迟明显升高」。
   *   触发止盈止损那一拍更重：既新增记录（historyDirty）又要落盘（histPersist），
   *   「1 时周期播放 + 平仓」叠加后实测平均帧 299 ms（无持仓基线仅 113 ms）。
   * 现在：历史列表的内容只由 hist.list / 收藏夹归类 / 备注 / 折叠态决定，**与引擎状态无关**；
   *   这些变化点各自都显式置 historyDirty（histSync 新增记录、afterHistMutate、删除/撤销、
   *   备注保存、归类变更…），所以这里只认 historyDirty，且**只在页签可见时才重建**
   *   （不可见时不渲染、dirty 保持为 true，切回页签那一帧由 uiDirty 自动补上）。 */
  function renderPanels() {
    var histActive = document.querySelector('.panel[data-panel="hist"]').classList.contains('active');
    if (historyDirty && histActive) renderHistory();
    /* 历史记录变化会连带影响收藏夹的笔数 / 胜率（删记录 → 成员被摘除），一并刷新；
     * favDirty 由 renderFavList 自身清除，故这里不会逐帧重入。 */
    if (favDirty) renderFavList();
    structureDirty = false;
    updateLegend();
  }

  /* 精简统计：只算胜率 / 盈亏次数 / 盈亏金额（可作用于任意成交列表）。
   * 历史分组头「当日胜率」与收藏夹标题「胜率」共用本函数，保证两处口径永远一致。 */
  function briefStats(list) {
    var n = 0, win = 0, loss = 0, total = 0;
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (!r || typeof r.pnl !== 'number') continue;
      n++; total += r.pnl;
      if (r.pnl > 0) win++;
      else if (r.pnl < 0) loss++;
    }
    return { count: n, wins: win, losses: loss, rate: n ? win / n * 100 : 0, total: total };
  }

  /* 【2026-09-20 移除】原「统计」页的三块内容已随该页签一并彻底删除：
   *   · renderStats()  —— 当次训练统计 / 历史总训练统计（含当次胜率、总胜率）
   *   · drawEquity()   —— 「权益曲线（当次训练已实现）」画布
   *   · renderKbdList()—— 面板底部的只读快捷键清单（自定义键仍由工具栏「快捷键」弹窗管理）
   * briefStats() 保留：历史分组头的「当日胜率」与收藏夹标题的「胜率」共用它，口径唯一。 */

  /* ================= 自定义快捷键 ================= */
  var KEY_STORE = 'kline_replay_keys_v1';
  var KEY_ACTIONS = [
    { id: 'next', name: '下一根K线', def: ' ' },
    { id: 'fullscreen', name: '图表全屏', def: 'f' }
  ];
  /* 固定快捷键（始终生效、优先级高于自定义 keymap）：B/S/C 交易、Z/X 画线工具、空格 下一根。
   * 2026-09-24 六次调整：'=' 随自动播放功能一起从固定键中删除。
   * 2026-09-24 七次调整：Alt（单独按）= 选中画线工具。它是**修饰键**，本来就在
   *   按键捕获阶段被拒绝（见 handleKeyCapture 的 Shift/Control/Alt/Meta 守卫），
   *   不需要也不可能进这份单字符表，故不列举在 FIXED_KEYS 里。
   *   （2026-09-30 四次调整后：Alt 指向「拓展」，**测量的入口改为鼠标侧前键**；
   *     CapsLock 与 Fn 均已停用 —— 前者应用内零响应，后者键盘根本不上报键码。）
   *   鼠标侧键不属于键盘单字符表，自然不列举在 FIXED_KEYS 里。
   * 这些键不允许被自定义绑定——绑了也不会生效（固定分支先 return），所以在捕获时直接拒绝。 */
  var FIXED_KEYS = ['b', 's', 'c', 'z', 'x', ' '];
  var keymap = {};        // action -> key（生效中）
  var keyDraft = null;    // 编辑中的副本
  var keyCapturing = null;// 正在等待按键的 action
  var altSolo = false;    // Alt 是否处于「单独按住」中（Alt = 斐波那契拓展工具）
  var altPrevTool = 'select'; // 按 Alt 之前用的工具（按着 Alt 失焦时回滚用）

  function keysLoad() {
    keymap = {};
    KEY_ACTIONS.forEach(function (a) { keymap[a.id] = a.def; });
    try {
      var o = JSON.parse(localStorage.getItem(KEY_STORE) || '{}');
      KEY_ACTIONS.forEach(function (a) { if (o[a.id]) keymap[a.id] = o[a.id]; });
    } catch (e) { }
  }
  function keysPersist() {
    try { localStorage.setItem(KEY_STORE, JSON.stringify(keymap)); } catch (e) { }
  }
  function normKey(e) {
    return e.key.length === 1 ? e.key.toLowerCase() : e.key;
  }
  function keyName(k) {
    var m = { ' ': '空格', 'ArrowLeft': '←', 'ArrowRight': '→', 'ArrowUp': '↑', 'ArrowDown': '↓', 'Enter': '回车' };
    return m[k] || (k && k.length === 1 ? k.toUpperCase() : k);
  }

  function renderKeyRows() {
    var html = '';
    KEY_ACTIONS.forEach(function (a) {
      var k = keyDraft[a.id];
      html += '<div class="km-row">' +
        '<span class="km-name">' + a.name + '</span>' +
        '<button class="km-key' + (keyCapturing === a.id ? ' capturing' : '') + '" data-act="' + a.id + '">' +
        (keyCapturing === a.id ? '按键…' : esc(keyName(k))) + '</button>' +
        '</div>';
    });
    $('keyRows').innerHTML = html;
  }

  /* ================= 斐波那契比例设置弹窗 ================= */
  var FIB_PRESETS = {
    fib: [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1],
    fibext: [0.618, 1, 1.618, 2, 2.618],
    abcd: [1]
  };
  function openFibModal(it) {
    fibEditing = it;
    $('chkFibDefault').checked = false;
    renderFibLevels(it.levels && it.levels.length ? it.levels.slice() : drawings.getDefaultLevels(it.type).slice());
    $('fibModal').hidden = false;
  }
  function closeFibModal() {
    $('fibModal').hidden = true;
    fibEditing = null;
  }
  function renderFibLevels(arr) {
    var html = '';
    for (var i = 0; i < arr.length; i++) {
      html += '<div class="fib-row">' +
        '<input type="number" step="any" class="fib-input" value="' + esc(arr[i]) + '" placeholder="0.618">' +
        '<button class="fib-del" title="删除" data-idx="' + i + '">&#10005;</button>' +
        '</div>';
    }
    $('fibLevelList').innerHTML = html;
  }
  function readFibLevels() {
    var rows = $('fibLevelList').querySelectorAll('.fib-input');
    var arr = [];
    for (var i = 0; i < rows.length; i++) {
      var n = parseFloat(rows[i].value);
      if (isFinite(n)) arr.push(n);
    }
    arr.sort(function (a, b) { return a - b; });
    return arr;
  }
  function bindFibModal() {
    $('btnFibClose').onclick = closeFibModal;
    $('btnFibCancel').onclick = closeFibModal;
    $('fibModal').addEventListener('mousedown', function (e) { if (e.target === this) closeFibModal(); });
    $('btnFibAdd').onclick = function () {
      var arr = readFibLevels();
      arr.push(0.5);
      renderFibLevels(arr);
      var inputs = $('fibLevelList').querySelectorAll('input');
      if (inputs.length) inputs[inputs.length - 1].focus();
    };
    $('fibLevelList').addEventListener('click', function (e) {
      var b = e.target.closest('.fib-del');
      if (!b) return;
      var arr = readFibLevels();
      var idx = +b.dataset.idx;
      if (idx >= 0 && idx < arr.length) arr.splice(idx, 1);
      renderFibLevels(arr);
    });
    var presets = $('fibModal').querySelectorAll('[data-preset]');
    for (var pi = 0; pi < presets.length; pi++) {
      presets[pi].onclick = function () {
        var p = FIB_PRESETS[this.dataset.preset];
        if (p) renderFibLevels(p.slice());
      };
    }
    $('btnFibSave').onclick = function () {
      if (!fibEditing) return;
      var arr = readFibLevels();
      if (arr.length < 1) { toast('至少需要 1 个有效比例', 'err'); return; }
      fibEditing.levels = arr;
      if ($('chkFibDefault').checked) {
        drawings.setDefaultLevels(fibEditing.type, arr);
      }
      requestRender();
      closeFibModal();
      toast('斐波比例已更新', 'ok');
    };
  }

  function bindKeyModal() {
    $('btnKeys').onclick = function () {
      keyDraft = {};
      KEY_ACTIONS.forEach(function (a) { keyDraft[a.id] = keymap[a.id]; });
      keyCapturing = null;
      renderKeyRows();
      $('keyModal').hidden = false;
    };
    $('btnKeyClose').onclick = closeKeyModal;
    $('keyRows').addEventListener('click', function (e) {
      var b = e.target.closest('.km-key');
      if (!b) return;
      keyCapturing = (keyCapturing === b.dataset.act) ? null : b.dataset.act;
      renderKeyRows();
    });
    $('btnKeyReset').onclick = function () {
      keyDraft = {};
      KEY_ACTIONS.forEach(function (a) { keyDraft[a.id] = a.def; });
      keyCapturing = null;
      renderKeyRows();
    };
    $('btnKeySave').onclick = function () {
      keymap = {};
      KEY_ACTIONS.forEach(function (a) { keymap[a.id] = keyDraft[a.id]; });
      keysPersist();
      closeKeyModal();
      toast('快捷键已保存', 'ok');
    };
    $('keyModal').addEventListener('mousedown', function (e) {
      if (e.target === this) closeKeyModal();
    });
  }
  function closeKeyModal() {
    $('keyModal').hidden = true;
    keyCapturing = null;
  }

  /* 快捷键设置弹窗内的按键捕获 */
  function handleKeyCapture(e) {
    e.preventDefault();
    e.stopPropagation();
    var k = normKey(e);
    if (e.key === 'Escape') { keyCapturing = null; renderKeyRows(); return; }
    if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta') return;
    /* CapsLock 已于 2026-09-30 彻底停用：这里**静默忽略**（既不 toast、也不写绑定），
     * 与 Shift / Ctrl / Alt / Meta 同一口径 —— 它在应用内不产生任何响应。 */
    if (e.key === 'CapsLock') return;
    /* Fn / FnLock 已于 2026-09-30 四次调整时整体删除（键盘不上报，快捷键不可用），
     * 现在它就是个普通键：愿意绑就能绑（反正按不出事件，属于用户自己的选择）。 */
    if (k === 'Tab') { toast('「Tab」是固定快捷键，不可绑定', 'err'); return; }
    if (k === 'Delete' || k === 'Backspace') { toast('Delete / Backspace 为固定功能，不可绑定', 'err'); return; }
    if (FIXED_KEYS.indexOf(k) !== -1) { toast('「' + keyName(k) + '」是固定快捷键，不可绑定', 'err'); return; }
    if (!keyCapturing) return;
    // 冲突检测
    for (var i = 0; i < KEY_ACTIONS.length; i++) {
      var a = KEY_ACTIONS[i];
      if (a.id !== keyCapturing && keyDraft[a.id] === k) {
        toast('「' + keyName(k) + '」已绑定给「' + a.name + '」', 'err');
        return;
      }
    }
    keyDraft[keyCapturing] = k;
    keyCapturing = null;
    renderKeyRows();
  }

  function runAction(id) {
    switch (id) {
      case 'next': step(1); break;
      case 'fullscreen': toggleFullscreen(); break;
    }
  }

  /* ================= 鼠标侧键 ================= */
  /* 侧前键（鼠标拇指前方那一颗；浏览器里 MouseEvent.button === 4，系统默认功能是「前进」）
   * = 选中画线工具「测量」（2026-09-30 四次调整：由 Fn 换成鼠标键 —— Fn 在键盘固件层
   * 就被消化掉了，根本不向操作系统上报，实测不可用；鼠标侧键则是标准 HID 按键，
   * 浏览器一定收得到）。
   *
   * 三条必须遵守的约束：
   *  1) **浏览器默认把侧键当成「前进 / 后退」历史导航**，必须在**捕获阶段**
   *     preventDefault 才能拦掉导航；同时 stopPropagation 让事件不再往下传，避免画布
   *     把它当左键处理（画布 onDown 里本身还有 `e.button !== 0` 兜底，双保险）。
   *  2) mousedown / mouseup / auxclick **三处都要拦** —— 不同平台触发导航的时机不同
   *     （Chrome 在 mouseup 之后还会补一次 auxclick）。
   *  3) 任一弹窗打开时不响应，与键盘快捷键同一口径。
   * 注：按键编号只认 4（侧前 / 前进）。侧后键（button === 3，后退）保持系统原样，
   *     不做拦截 —— 否则会把用户的浏览器返回手势一起废掉。 */
  var SIDE_KEY_BTN = 4;
  var SIDE_BLOCK_MODALS = ['keyModal', 'histWipeModal', 'favModal', 'favDelModal', 'favRmModal', 'fibModal'];
  function bindMouseSideButton() {
    function block(e) { e.preventDefault(); e.stopPropagation(); }
    document.addEventListener('mousedown', function (e) {
      if (e.button !== SIDE_KEY_BTN) return;
      block(e);
      for (var i = 0; i < SIDE_BLOCK_MODALS.length; i++) {
        var m = $(SIDE_BLOCK_MODALS[i]);
        if (m && !m.hidden) return;
      }
      setTool('measure');
    }, true);
    document.addEventListener('mouseup', function (e) { if (e.button === SIDE_KEY_BTN) block(e); }, true);
    document.addEventListener('auxclick', function (e) { if (e.button === SIDE_KEY_BTN) block(e); }, true);
  }

  /* ================= 键盘 ================= */
  function bindKeys() {
    /* Alt 是画线工具「拓展（斐波那契拓展）」的固定快捷键（单独按）。但 Alt 在浏览器里另有默认行为：
     * 「单独按 Alt」会把焦点交给菜单栏，此后应用再也收不到空格 / B / S 等按键 —— 必须吞掉。
     * 只在**干净的 Alt**（未同时按 Shift / Ctrl / Meta）时吞：Alt+← 返回、Alt+D 地址栏这类
     * 组合键由「后续那个键」的事件触发，与本监听无关，因此不受影响。
     * 捕获阶段注册：焦点在输入框里、或某个面板的 handler 调了 stopPropagation 时这里依然生效；
     * keydown / keyup 两处都拦（各浏览器激活菜单栏的时机不完全一致）。 */
    function swallowAltMenu(e) {
      if (e.key === 'Alt' && !e.shiftKey && !e.ctrlKey && !e.metaKey) e.preventDefault();
    }
    document.addEventListener('keydown', swallowAltMenu, true);
    document.addEventListener('keyup', swallowAltMenu, true);

    document.addEventListener('keydown', function (e) {
      // 快捷键设置弹窗：捕获按键
      if (!$('keyModal').hidden) { handleKeyCapture(e); return; }
      // 一键删除确认弹窗：只响应 Esc（= 取消），其余快捷键一律不生效
      var wipeM = $('histWipeModal');
      if (wipeM && !wipeM.hidden) {
        if (e.key === 'Escape') closeHistWipeConfirm();
        return;
      }
      // 收藏夹弹窗（新建 / 重命名 / 删除确认）：同样只响应 Esc，屏蔽其它快捷键
      var favM = $('favModal');
      if (favM && !favM.hidden) {
        if (e.key === 'Escape') closeFavModal();
        return;
      }
      var favDM = $('favDelModal');
      if (favDM && !favDM.hidden) {
        if (e.key === 'Escape') closeFavDelConfirm();
        return;
      }
      // 收藏夹「移出成员」二次确认：Esc = 取消（**不是**确认），绝不因为关弹窗而误移出
      var favRM = $('favRmModal');
      if (favRM && !favRM.hidden) {
        if (e.key === 'Escape') closeFavRmConfirm();
        return;
      }
      // 输入框 / 下拉框内不响应快捷键，避免与输入冲突
      var tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

      var k = normKey(e);

      // 固定功能：Delete 删画线，Esc 取消/关闭
      if (k === 'Delete' || k === 'Backspace') {
        if (drawings.removeSelected()) { requestRender(); }
        return;
      }
      if (k === 'Escape') {
        closeCtxMenu();
        if (pending) { pending = null; drawArm = null; setTool('select'); toast('已取消画线'); }
        else { setTool('select'); drawings.selectedId = null; }
        requestRender();
        return;
      }
      /* 固定快捷键 Alt（单独按）= 选中画线工具「拓展（斐波那契拓展 AB=CD）」
       * —— 与 Z→线段 / X→回撤 同一口径，再按 Esc 可回到 select。
       * 位置必须在那句「含 Alt 的组合键一律不处理」之前。
       * 只认「干净的 Alt」：同时按住 Shift / Ctrl / Meta 的组合键一律不触发（Alt+Shift 切输入法、
       * Ctrl+Alt+… 等都不会误切工具）。代价是系统级组合键（Alt+Tab / Alt+F4）会先切到拓展，
       * 为此在下面的「单独 Alt」块里做了失焦回滚：若 Alt 还没松开就切走了窗口，工具自动还原。
       * 2026-09-30 三次调整：与测量工具的快捷键分开（原二次调整曾与 CapsLock 互换）。 */
      if (k === 'Alt' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        if (!altSolo) { altPrevTool = state.tool; altSolo = true; }
        setTool('fibext');
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      /* 固定快捷键（不受自定义 keymap 影响，始终生效）：
       * B 买入 1 手 / S 卖出 1 手 / C 全部平仓 / 空格 下一根（只前进，无上一根）
       * Z 选中画线工具「线段」 / X 选中画线工具「回撤（斐波那契回撤）」（再按 Esc 可回 select） */
      if (k === 'b') { e.preventDefault(); quickOrder('buy'); return; }
      if (k === 's') { e.preventDefault(); quickOrder('sell'); return; }
      if (k === 'c') { e.preventDefault(); quickCloseAll(); return; }
      if (k === 'z') { e.preventDefault(); setTool('segment'); return; }
      if (k === 'x') { e.preventDefault(); setTool('fib'); return; }
      /* 【2026-09-30 四次调整】此处原为「Fn / FnLock = 测量」。
       * 实测本机键盘按下 Fn **不向操作系统上报任何键码**（Fn 是键盘固件层的功能键，
       * 多数键盘只在硬件内部用它切换 F1~F12 的媒体功能，Windows 更没有 VK_FN 虚拟键码），
       * 浏览器永远收不到 keydown ⇒ 该快捷键等同不可用，遂整体换成**鼠标侧前键**
       * （见本文件 bindMouseSideButton()），Fn / FnLock 分支连同捕获阶段的拒绝一并删除。 */
      if (k === ' ') { e.preventDefault(); step(1); return; }   // 空格只前进，不回退
      /* Tab = 隐藏 / 显示全部已绘制线条（2026-09-30 新增）。
       * 放在「含 Ctrl / Meta / Alt 的组合键一律 return」之后：Ctrl+Tab 切浏览器标签页照旧；
       * preventDefault 必须调 —— 否则焦点会被 Tab 键移到下一个可聚焦元素上，
       * 后续空格 / B / S 全部失效。 */
      if (k === 'Tab') { e.preventDefault(); toggleDrawingsVisible(); return; }

      for (var i = 0; i < KEY_ACTIONS.length; i++) {
        if (keymap[KEY_ACTIONS[i].id] === k) {
          e.preventDefault();
          runAction(KEY_ACTIONS[i].id);
          return;
        }
      }
    });

    /* 固定快捷键：单独按下 Ctrl（按下→松开之间未触碰任何其他键）→ 删除当前选中的画线。
     * 触发条件：
     *  1) 画线处于选中态（selectedId != null，即用 select 工具点击过该画线）；
     *  2) 是「单独 Ctrl」：keydown('Control') 与 keyup('Control') 之间没有按下任何其他键，
     *     且未同时按住 Shift/Alt/Meta——保证 Ctrl+C / Ctrl+V / Ctrl+A 等组合键绝不误删；
     *  3) 焦点不在输入框/下拉框（与现有快捷键同一约束）；
     *  4) 不在快捷键设置弹窗中（避免与按键捕获冲突）；
     *  5) 没有进行中的两段式画线（pending 为空）。
     * 与 Delete / Backspace 行为一致：仅删除选中项，不影响其他画线与交易数据。 */
    var ctrlSoloArmed = false;
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Control' && !e.shiftKey && !e.altKey && !e.metaKey) {
        ctrlSoloArmed = true;            // 单独按下 Ctrl：武装（等待松开时判定）
      } else {
        ctrlSoloArmed = false;           // 按下了任何其他键（含组合）：解除武装
      }
    });
    document.addEventListener('keyup', function (e) {
      if (e.key !== 'Control') return;
      var armed = ctrlSoloArmed;
      ctrlSoloArmed = false;             // 一次性判定，松开即复位
      if (!armed || e.shiftKey || e.altKey || e.metaKey) return;
      if (!$('keyModal').hidden) return;                       // 快捷键设置捕获中
      var wmC = $('histWipeModal');
      if (wmC && !wmC.hidden) return;                          // 一键删除确认弹窗打开中
      var tag = ((e.target && e.target.tagName) || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (pending) return;                                     // 两段式画线进行中
      if (drawings.selectedId == null) return;                 // 未选中任何画线
      if (drawings.removeSelected()) { requestRender(); }      // 同 Delete：删除选中项
    });

    /* 固定快捷键：单独按下 Alt → 选中画线工具「拓展（斐波那契拓展）」（切换动作在上面的主 keydown 里）。
     * 这里只做两件收尾工作：
     *  1) 松开 Alt → 复位「按住中」标记（下一次按 Alt 才会重新记录 prevTool）；
     *  2) 失焦回滚 —— 按着 Alt 切走了窗口（Alt+Tab / 点到别的应用）时，
     *     把工具还原成按 Alt 之前那个。否则回来时工具莫名其妙停在「拓展」上，
     *     随手一点就在图表上留下一个 A 点。只有「Alt 尚未松开」才回滚，
     *     正常按 Alt 切工具后 Alt 已松开，切窗口不受影响。 */
    document.addEventListener('keyup', function (e) {
      if (e.key === 'Alt') altSolo = false;
    });
    window.addEventListener('blur', function () {
      if (!altSolo) return;
      altSolo = false;
      setTool(altPrevTool);
    });

    /* Shift 水平约束的「实时重放」：
     * 拖动线段/趋势线/射线的端点时，若鼠标静止不动，按下或松开 Shift 不会产生 mousemove，
     * 水平约束就不会立即生效/解除（要再挪一下鼠标才反应）。这里在 Shift 按下/松开时，
     * 用最近一次 mousemove 的坐标重放一次移动，于是：
     *   · 按下 Shift → 被拖端立刻对齐静止端，线段即时变水平；
     *   · 松开 Shift → 被拖端立刻恢复自由跟随光标（磁吸仍生效）。
     * 仅在「正在拖动画线」时重放；pan / axisY / overlay 与水平约束无关，直接跳过。 */
    function replayShiftDrag(held) {
      if (!drag || !lastMoveEvt) return;
      if (drag.mode !== 'handle' && drag.mode !== 'body') return;
      shiftHeld = held;
      onMove({ clientX: lastMoveEvt.clientX, clientY: lastMoveEvt.clientY, shiftKey: held });
    }
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Shift') replayShiftDrag(true);      // 按住 Shift：立即施加水平约束
    });
    document.addEventListener('keyup', function (e) {
      if (e.key === 'Shift') replayShiftDrag(false);     // 松开 Shift：立即解除，恢复自由跟随
    });
  }

  /* ================= 主循环 ================= */
  function frame() {
    /* 2026-09-24 六次调整：这里原有一段自动播放的推进分支（按 speed × 帧间隔累加、
       逐根 seek、到末尾自动复位），随自动播放功能整体删除。
       frame 现在只干两件事：把标脏的面板与画布渲染出来（rAF 仍作为统一的渲染节拍）。 */
    if (uiDirty) { renderPanels(); uiDirty = false; }
    if (needsRender) { chart.render(); needsRender = false; }
    requestAnimationFrame(frame);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
