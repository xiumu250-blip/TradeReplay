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
    playing: false, speed: 1, baseInterval: 300,   // baseInterval = 播放间隔(ms)
    periodMul: 1,                                  // 周期聚合倍数（合并几根基础K线）
    baseKInterval: 3600000,                        // 基础K线周期(ms)
    follow: true,                                  // 播放时隐式跟随（手动平移后暂停跟随）
    sessions: null,               // 跳空分日扫描结果（mode / times / timesAll / gapMs / count），见 loadData
    datasetId: null,              // 当前标的内置数据集 id（BTCUSDT / XAU / SP500）；CSV / 示例数据为 null
    tool: 'select',
    side: 'buy', orderType: 'market',
    snapEvery: 1,
    snapCursor: true                            // 光标横向吸附到K线中央（默认开启）
  };

  var chart, engine, drawings, host, canvas;
  var snapshots = {};
  var needsRender = true, uiDirty = true, structureDirty = true, historyDirty = true;
  var drag = null, lastT = 0, acc = 0, toastTimer = null;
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
  var fibEditing = null;     // 正在编辑比例的斐波画线对象

  /* ================= 工具 ================= */
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function d() { return chart ? chart.priceDigits : 2; }
  function fmt(n) { return (n == null || !isFinite(n)) ? '--' : Number(n).toFixed(d()); }
  function sgn(n) { return (n >= 0 ? '+' : '') + Number(n).toFixed(d()); }
  function pnlCls(n) { return n >= 0 ? 'pnl-up' : 'pnl-down'; }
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
    renderKbdList();

    // 同步已保存的画线工具配置到 UI（颜色 / 线型）
    setTool('select');

    window.addEventListener('resize', function () { chart.resize(); requestRender(); drawEquity(); });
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
      jumpToTrade: function (uid) { return jumpToTradeByUid(uid); },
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
      /* 保护判定：已加星标 / 已写备注的记录在一键删除时自动跳过并保留 */
      histProtected: function (rec) { return histProtected(rec); },
      histDeletableCount: function () { return histDeletableItems().length; },
      get histWipeOpen() { var m = $('histWipeModal'); return !!(m && !m.hidden); },
      toggleHistFav: function (uid) { return toggleHistFav(uid); },
      openNoteEditor: function (uid) { return openNoteEditor(uid); },
      closeNoteEditor: function () { return closeNoteEditor(); },
      saveHistNote: function () { return saveHistNote(); },
      setNoteDraft: function (t) { noteDraft = String(t == null ? '' : t); },
      followLatest: function (i) { return followLatest(i); },
      /* 默认数据（2026-09-19）：入口在顶栏「标的」控件旁的「设为默认」按钮，
       * 不再有启动弹窗；这里放出的句柄供控制台 / 自动化使用。 */
      setDefaultDataset: function (id) { return setDefaultDataset(id); },
      syncDefaultBtn: function () { return syncDefaultBtn(); },
      defaultDatasetId: function () { return rememberedDataset(); },
      currentDatasetId: function () { return state.datasetId || null; },
      loadDatasetById: function (id, opts) { return loadDatasetById(id, opts); },
      datasetIds: function () { return datasetIds(); },
      loadSample: function (force) { return loadSample(force); }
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
    snapshots = {};
    engine.setBar(state.data[state.idx], state.idx);
    snapshots[state.idx] = engine.snapshot();
    var pg = $('progress');
    pg.min = state.startIdx;
    pg.max = Math.max(state.startIdx, state.data.length - 1);
    pg.value = state.idx;
    chart.fitRange(140);
    if (state.follow) chart.scrollToIndex(state.idx, 0.18);
    updateDataInfo();
    pause();
    markStructure(); requestRender();
    histLoad();
    replayTrade = null;              // 换数据集时清空复盘标记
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
    /* 1) 切前保存引擎完整状态（含 orders/positions/fills/trades/equity/realized/currentIndex） */
    var engineSnap = engine.snapshot();
    state.periodMul = mul;
    if (!rebuildDisplay()) {               // 新周期聚合后根数不足 → 回滚
      state.periodMul = prevMul;
      rebuildDisplay();
      applyCapAtCurrent();
      syncChart();
      chart.maxIndex = state.idx;
      chart.scrollToIndex(state.idx, 0.18);
      chart.clampOffset();
      syncPeriodInputs();
      return;
    }
    /* 保持当前位置（basePos 不变）：换算显示索引；若起点/当前位置落在"未走完"桶则实时封顶 */
    applyCapAtCurrent();
    remapDrawings(oldFull, prevMul);
    chart.setData(state.data);
    chart.resetPriceZoom();
    chart.resize();
    /* 2) 原样恢复引擎状态：所有挂单/持仓/历史成交/盈亏全部保留，不重放撮合 */
    engine.restore(engineSnap);
    /* 3) 重建回放快照：旧显示索引已失效，从当前位置起重新累积（用新周期 currentBar 驱动浮动盈亏） */
    snapshots = {};
    if (state.data.length) {
      engine.setBar(state.data[state.idx], state.idx);
      snapshots[state.idx] = engine.snapshot();
    }
    var pg = $('progress');
    pg.min = state.startIdx;
    pg.max = Math.max(state.startIdx, state.data.length - 1);
    pg.value = state.idx;
    /* 回放前沿与视口定位：setData 会把 chart.maxIndex 重置为 length-1（全量可见），
       fitRange 又会把视口滚到该前沿（数据末尾）——必须在此收回：
       maxIndex 收回到当前 idx（恢复右侧待播放空白区），并把视口锚定回当前时间位置 */
    syncChart();
    chart.maxIndex = state.idx;
    chart.scrollToIndex(state.idx, 0.18);
    chart.clampOffset();
    syncPeriodInputs();
    /* 画线挂起态、复盘标记也保留（不重置） */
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

  function updateDataInfo() {
    var per = DataUtil.periodText(chart.interval);
    var txt = state.symbol + ' · ' + state.data.length + '根 · ' + per;
    if (state.periodMul > 1) txt += '（' + state.periodMul + '合1，原始 ' + state.rawData.length + '根）';
    /* 交易日划分方式（跳空分日）：日界取自数据里反复出现的「跳空时刻」，不是 00:00 */
    var si = state.sessions;
    var dayNote = '';
    if (si && si.mode === 'gap') {
      dayNote = ' · 跳空日界 ' + si.times.join('/');
      txt += dayNote;
    } else if (si) {
      txt += ' · 自然日';
    }
    var el = $('dataInfo');
    el.textContent = txt;
    el.title = si ? (si.mode === 'gap'
      ? '交易日边界取自跳空（gap）发生的时刻：每个交易日从 ' + si.times.join(' / ') +
        ' 的跳空开盘开始，共 ' + si.count + ' 个交易日；日线、日期分割线、日期标注、可查看范围下限均按此划分。'
        + '夏令时窗口内该时刻会整体前后搬移 1 小时，已按容差自动兼容；'
        + '全部实际用到的日界时刻：' + ((si.timesAll && si.timesAll.length) ? si.timesAll.join(' / ') : si.times.join(' / ')) + '。'
      : '该数据没有日界跳空（连续交易），日期划分退回自然日（本地 00:00）。') : '';
    // 日期跳转范围限定在数据集内（用交易日起点，选到的日期必定有该交易日的 K 线）
    var di = $('inpDate');
    if (state.data.length) {
      var raw = state.rawData, n = raw.length;
      var t0 = (n && raw[0].ds != null) ? raw[0].ds : state.data[0].t;
      var t1 = (n && raw[n - 1].ds != null) ? raw[n - 1].ds : state.data[state.data.length - 1].t;
      var d0 = new Date(t0), d1 = new Date(t1);
      var pz = function (x) { return x < 10 ? '0' + x : '' + x; };
      var fmtD = function (x) { return x.getFullYear() + '-' + pz(x.getMonth() + 1) + '-' + pz(x.getDate()); };
      di.min = fmtD(d0); di.max = fmtD(d1);
    }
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
   * 2026-09-19：ES500 已替换为 SP500；三套数据一律按「跳空分日」划分交易日
   * （见 DataUtil.markSessions / detectSessions）。
   *
   * 「默认数据」的入口 = 顶栏左上角「标的」控件（2026-09-19 由启动弹窗改过来）：
   *   · 「标的」下拉框   → 本次会话切到哪个标的，**不改变默认**；
   *   · 「设为默认」按钮 → 把当前标的写成默认（存 localStorage 的 DS_KEY）；
   *   · 启动时**不再弹窗询问**，直接载入 DS_KEY 里的默认数据；从未设置过 → BTCUSDT。
   * ========================================================= */
  var DS_KEY = 'kline_default_dataset_v1';
  var DS_ORDER = ['BTCUSDT', 'XAU', 'SP500'];
  var DS_INFO = {
    BTCUSDT: { short: 'BTC', desc: '比特币 · 7×24 连续交易，无日界跳空' },
    XAU: { short: 'XAU', desc: '黄金 · 每日跳空收在北京时间 01:00 / 01:05' },
    SP500: { short: 'SP500', desc: '标普500 · 日界跳空对应 18:00 美东（北京 06:00 / 07:00）' }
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
  /* 下拉 / 选择器的条目顺序：先 BTC / XAU / SP500，其余按注册顺序追加 */
  function datasetIds() {
    var ds = loadDatasets();
    var ids = DS_ORDER.filter(function (id) { return !!ds[id]; });
    Object.keys(ds).forEach(function (id) { if (ids.indexOf(id) < 0) ids.push(id); });
    return ids;
  }
  /* 填充顶栏数据集下拉（默认选中「上次使用的」，首次为 BTCUSDT） */
  function buildDatasetOptions() {
    var ds = loadDatasets();
    var ids = datasetIds();
    var sel = $('selDataset');
    if (!sel) return;
    sel.innerHTML = '';
    for (var i = 0; i < ids.length; i++) {
      var o = document.createElement('option');
      o.value = ids[i];
      o.textContent = ds[ids[i]].label || ids[i];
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
    return loadDatasetById(id) !== false;
  }

  /* ---------------- 默认数据：入口在顶栏「标的」控件旁（2026-09-19 改版） ----------------
   * 旧版是「启动弹窗每次询问」，现改为「在左上角指定一次、以后静默沿用」：
   *   · 「标的」下拉框        → 切当前标的（本次会话有效，**不影响默认**）；
   *   · 「设为默认」按钮（★） → 把当前标的写成默认，存 localStorage；
   *   · 启动时 loadSample → loadDefault 直接读默认项，不弹窗、不询问。
   * 只有内置数据集（BTC / XAU / SP500）可以设为默认；导入的 CSV、示例数据不行。 */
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
    /* 2026-09-19：示例数据也属于「切换数据」，不再弹提示（顶栏数据信息行会直接变） */
    $('btnSample').onclick = function () { loadSample(true); };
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
    $('btnTemplate').onclick = function () {
      var rows = DataUtil.generateSample(20, 777);
      DataUtil.download('kline_template.csv', DataUtil.toCSV(rows));
      toast('模板已下载', 'ok');
    };
    $('btnHelp').onclick = function () { $('helpCard').hidden = !$('helpCard').hidden; };
    $('btnHelpClose').onclick = function () { $('helpCard').hidden = true; };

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
    drawEquity();
    updateFsButton();
  }
  function updateFsButton() {
    var on = isFullscreen();
    $('btnFullscreen').textContent = on ? '退出全屏' : '全屏';
    $('btnFullscreen').classList.toggle('active', on);
  }

  /* ================= 回放控制 ================= */
  function bindReplay() {
    $('btnPlay').onclick = togglePlay;
    $('btnNext').onclick = function () { pause(); step(1); };
    $('btnReset').onclick = resetReplay;
    $('speeds').addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      state.speed = +b.dataset.speed;
      var all = $('speeds').querySelectorAll('button');
      for (var i = 0; i < all.length; i++) all[i].classList.toggle('active', all[i] === b);
    });
    $('progress').addEventListener('input', function (e) { seek(+e.target.value); });
    $('btnRandom').onclick = randomStart;
    $('inpDate').onchange = function (e) { dateStart(e.target.value); };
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
    setStart(idx);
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
    var t = state.data[state.idx].t;
    var dayTxt = marked ? '（交易日 ' + fmtDayKey(raw[Math.min(b, raw.length - 1)].ds) + '）' : '';
    toast('已从 ' + fmtFull(t) + ' 开始' + dayTxt, 'ok');
  }
  /* 交易日起点的日期文本（YYYY-MM-DD） */
  function fmtDayKey(t) {
    var d = new Date(t), p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /* 设置起点（以已播放基础K根数表达，允许落在“未走完”周期桶内）并重置回放 */
  function setStartBase(basePos) {
    pause();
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

  function togglePlay() { state.playing ? pause() : play(); }
  function play() {
    if (!state.data.length) return;
    /* 真正播到末尾（显示索引到顶且基础K全部播放完）才从头复位；若仅是“最后一根未走完”则继续补完 */
    if (state.idx >= state.data.length - 1 && state.basePos >= state.rawData.length) resetReplay();
    state.playing = true; acc = 0; lastT = performance.now();
    state.follow = true;                          // 播放时隐式跟随最新K线
    chart.scrollToIndex(state.idx, 0.18);
    $('btnPlay').innerHTML = '&#10073;&#10073;';
    $('playStatus').className = 'status play';
    $('playStatus').textContent = '回放中';
  }
  function pause() {
    state.playing = false;
    acc = 0;                                          // 暂停时清零帧累加器，避免恢复播放时瞬间跳跃
    $('btnPlay').innerHTML = '&#9654;';
    $('playStatus').className = 'status';
    var ended = state.data.length && state.idx >= state.data.length - 1 && state.basePos >= state.rawData.length;
    $('playStatus').textContent = ended ? '已结束' : '已暂停';
  }
  function step(n) {
    if (n > 0) state.follow = true;   // 手动向前推进时自动跟随最新K线
    seek(state.idx + n);
  }
  function resetReplay() {
    pause();
    acc = 0;                                          // 复位帧累加器，避免日期跳转等操作后残留值导致播放异常
    /* 兼容直接改写 state.startIdx（测试/调试入口）：若与起点镜像不一致，视为指定新起点 */
    if (state.startIdx !== displayIndexFor(state.startBase)) {
      state.startBase = clamp(arriveBase(state.startIdx), 1, state.rawData.length);
    }
    state.basePos = state.startBase;                  // 回到回放起点（周期无关的基础K时钟）
    applyCapAtCurrent();                              // idx / startIdx 镜像 + 前沿封顶（起点可落在未走完桶）
    resetEngineKeepFee();
    snapshots = {};
    if (state.data.length) {
      engine.setBar(state.data[state.idx], state.idx);
      snapshots[state.idx] = engine.snapshot();
    }
    var pg = $('progress');
    pg.min = state.startIdx;
    pg.max = Math.max(state.startIdx, state.data.length - 1);
    pg.value = state.idx;
    syncChart();
    /* 无论当前是否跟随，都强制把视口定位到起点：
     * 手动平移过（follow=false）或向后跳转时，否则视口会停在旧位置甚至空白 */
    chart.maxIndex = state.idx;
    chart.scrollToIndex(state.idx, 0.18);
    chart.clampOffset();
    markStructure(); requestRender();
  }

  /* ---- seek：前进逐根撮合，后退用快照回滚 ----
   * 回放位置以 basePos（已播放基础K根数）为准，显示按“当前周期桶”推进：
   * 一步 = 一根当前周期K线；途经的“未走完”桶先补完为完整闭合再逐根撮合。 */
  function saveSnapshot(i) { snapshots[i] = engine.snapshot(); }
  function shouldSave(i) { return (i % state.snapEvery) === 0; }

  function restoreTo(target) {
    var keys = Object.keys(snapshots).map(Number).sort(function (a, b) { return a - b; });
    var best = null;
    for (var i = 0; i < keys.length; i++) if (keys[i] <= target) best = keys[i];
    for (var j = 0; j < keys.length; j++) if (keys[j] > target) delete snapshots[keys[j]];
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
    chart.maxIndex = state.idx;
    /* 可查看范围的下限锚定「回放起点」而不是当前回放点（2026-09-19 修正）：
     * 原实现锚在回放点上，锚点随播放右移，已播放过的 K 线会被一段段挤出可看范围
     * （即「随机播放一会儿后之前的 K 线全被清除」）。锚定起点后，播过的行情始终可回看，
     * 起点之前的历史仍然看不到。 */
    chart.limitAnchor = state.startIdx;
    $('progress').value = state.idx;
    if (state.follow) followLatest(state.idx);
    /* 软约束（hard=false）：范围限制只拦「用户继续向左拖/缩」，
     * 绝不把视口往右推 —— 否则跟随锚点被顶掉，已画出的 K 线会整片消失。 */
    chart.clampOffset();
    updateBarInfo();
  }

  /* 回放可视范围限制（2026-09-18 起）：可看下限 = 回放起点当天 + 前一整天，
   * 拖动/缩放到「最早可看位置」时静默停住，不做文字提示
   * （用户 2026-09-18 要求：到边界极限不需要提示语）。
   * 边界由 chart.limitWall()/clampOffset(true) 在用户平移与缩放时拦住；
   * 跟随与回放定位走软约束，绝不会被边界推着走（2026-09-19 修正）。 */

  /* 跟随最新K线（播放/下一根）：仅当最新K线位于「固定位置」右侧时才回卷到该固定位置；
   * 若最新K线仍在该固定位置左侧，则保持视口当前位置不做移动。
   * 固定位置 = scrollToIndex(idx, 0.18) 时最新K线所在的屏幕横坐标。 */
  function followLatest(idx) {
    var frac = 0.18;
    var anchorX = chart.plot.x + chart.plot.w * (1 - frac);
    if (chart.x(idx) > anchorX) chart.scrollToIndex(idx, frac);
    chart.clampOffset();
  }

  function updateBarInfo() {
    var b = state.data[state.idx];
    var unclosed = state.capIdx >= 0 && state.capIdx === state.idx;
    var zoom = chart.priceZoom > 1.001 ? ' · 纵轴×' + chart.priceZoom.toFixed(1) : '';
    $('barInfo').textContent = b ? (fmtFull(b.t) + (unclosed ? ' · 周期未走完' : '') + zoom) : '--';
  }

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
      // 双击价格轴：纵轴缩放复位
      if (chart.hitAxisY(p.x)) {
        chart.resetPriceZoom();
        updateBarInfo();
        requestRender();
        toast('纵轴缩放已复位');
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
    drag = { mode: 'pan', lastX: p.x };
    state.follow = false;                    // 手动平移后暂停跟随，再次播放时恢复
    requestRender();
  }

  function onMove(e) {
    if (!state.data.length) return;
    shiftHeld = !!e.shiftKey;
    var p = mousePos(e);
    lastMouse = { x: p.x, y: p.y };
    if (e.clientX != null) lastMoveEvt = { clientX: e.clientX, clientY: e.clientY };
    var inside = p.x >= 0 && p.y >= 0 && p.x <= chart.w && p.y <= chart.h;
    // 光标横向吸附：开启时十字光标 x 强制对齐最近K线中央竖轴（最小步进=一根K线宽度），
    // 游标不会落在K线之间的空隙；纵向 y 保持自由，不受限制。常规拖拽（平移/价格轴）中不吸附
    // （避免步进卡顿），但拖动「箭头」这类锚点已锁定在K线中央的图形时，十字光标 x 同步吸附，
    // 与箭头锁定一致，避免"箭头锁了、光标没锁"的错位。
    var mx = p.x;
    var snapX = !drag && state.snapCursor;
    if (!snapX && drag && state.snapCursor && (drag.mode === 'handle' || drag.mode === 'body')) {
      var dragIt = drawings.getById(drag.id);
      if (dragIt && isArrowType(dragIt.type)) snapX = true;
    }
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
    } else if (drag.mode === 'axisY') {
      // 价格轴上下拖动：向上拖 = 拉近（价格方向放大）
      chart.zoomPriceBy(p.y - drag.lastY);
      drag.lastY = p.y;
      updateBarInfo();   // 状态栏实时显示纵轴缩放倍数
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
            pt.i = chart.idxAt(p.x);
            // 箭头：拖动手柄（=移动整个箭头）时索引取整，保持锁定在K线中央竖轴上
            if (isArrowType(dh.type)) pt.i = Math.round(pt.i);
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
           * 横向取整锁定在最近K线中央竖轴、纵向取光标所在价位（磁吸优先）——
           * 忽略抓取点偏移，箭头中心与（已同步吸附的）十字光标逐帧同格，不滞后、不错位。 */
          db.p1.i = Math.round(chart.idxAt(p.x));
          db.p1.p = state.snap ? state.snap.p : chart.priceAt(p.y);
          syncAnchorBi(db.p1);                 // 索引变更后同步规范坐标（周期无关）
        } else {
          var di = chart.idxAt(p.x) - chart.idxAt(drag.start.x);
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
          /* 左右拉伸：只更新被抓边界的索引，两端价格恒定（o1.p / o2.p 原样保留） */
          var tx = chart.idxAt(p.x);
          if (drag.grabLeft) {
            rb.p2.i = o2.i; rb.p2.p = o2.p;      // 右边界固定
            rb.p1.i = tx; rb.p1.p = o1.p; syncAnchorBi(rb.p1);
          } else {
            rb.p1.i = o1.i; rb.p1.p = o1.p;      // 左边界固定
            rb.p2.i = tx; rb.p2.p = o2.p; syncAnchorBi(rb.p2);
          }
        } else {
          /* 四角缩放：被拖角由 handle 决定（-1 左上 / -2 右上 / -3 右下 / -4 左下），
           * 注意 handle 是按「外接盒几何方位」编码的，而 p1/p2 谁在左上取决于用户
           * 的绘制方向——因此按几何位置一次性算出「被拖的是 p1 还是 p2」（按下时定档，
           * 拖动中不翻转）；该角的索引与价格均随光标更新，对角锚点保持原值不变。 */
          if (drag.cornerPt == null) {
            /* true = 拖动 p1；false = 拖动 p2 */
            var leftIsP1 = chart.x(o1.i) <= chart.x(o2.i);
            var topIsP1 = chart.y(o1.p) <= chart.y(o2.p);
            if (drag.handle === -1) drag.cornerPt = leftIsP1 && topIsP1;          // 左上
            else if (drag.handle === -2) drag.cornerPt = !leftIsP1 && topIsP1;    // 右上
            else if (drag.handle === -3) drag.cornerPt = !leftIsP1 && !topIsP1;   // 右下
            else drag.cornerPt = leftIsP1 && !topIsP1;                           // 左下
          }
          var cpx = state.snap ? state.snap.p : chart.priceAt(p.y);
          var cix = chart.idxAt(p.x);
          if (drag.cornerPt) {
            /* 拖动 p1 角：p2 的价格保持原值 → 高度由 p1 侧变化 */
            rb.p1.i = cix; rb.p1.p = cpx; rb.p2.i = o2.i; rb.p2.p = o2.p; syncAnchorBi(rb.p1);
          } else {
            /* 拖动 p2 角：p1 保持原值 */
            rb.p2.i = cix; rb.p2.p = cpx; rb.p1.i = o1.i; rb.p1.p = o1.p; syncAnchorBi(rb.p2);
          }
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
      var base = (p.side === 'buy' ? '多 ' : '空 ') + trimNum(p.qty) + ' @' + fmt(p.entry);
      // 悬停开仓线时提示可拖动设置止盈止损
      var hov = hoverOverlay && hoverOverlay.kind === 'position' && hoverOverlay.id === p.id && hoverOverlay.part === 'entry';
      line(p.entry, '#4c8dff', false, base + '  ' + sgn(fl) + (hov ? '  ↕拖动设止盈/止损' : ''), hot && drag.hit.part === 'entry');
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

    // 开仓：多=向上三角(红) 放在K线下方；空=向下三角(绿) 放在K线上方
    engine.fills.forEach(function (f) {
      if (f.action !== 'open' || f.idx == null || f.idx > cur) return;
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

  /* ---- 顶部行情信息（仅显示时间） ---- */
  function updateLegend() {
    var idx = chart.mouse ? chart.barAt(chart.mouse.x) : -1;
    if (idx < 0) idx = state.idx;
    var b = state.data[idx];
    if (!b) { $('legend').innerHTML = ''; return; }
    $('legend').innerHTML =
      '<span>' + fmtFull(b.t) + (idx !== state.idx ? ' <i style="color:#8b93a1">(#' + (idx + 1) + ')</i>' : ' <b style="color:#4c8dff">(当前)</b>') + '</span>';
  }

  /* ================= 历史成交记录（持久化） ================= */
  var HIST_KEY = 'kline_replay_history_v1';
  var hist = { list: [], seen: {} };
  var replayTrade = null;   // 复盘中的历史交易 {entryIdx,exitIdx,entry,exit,side,pnl,uid}，用于在主图上标注进出场

  function histLoad() {
    hist.list = []; hist.seen = {};
    try {
      var all = JSON.parse(localStorage.getItem(HIST_KEY) || '{}');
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
      hist.list = arr;
      if (migrated) {
        all[state.symbol] = arr;
        localStorage.setItem(HIST_KEY, JSON.stringify(all));
      }
    } catch (e) { }
    hist.list.forEach(function (r) { if (r && r.uid) hist.seen[r.uid] = 1; });
    historyDirty = true;
  }

  function histPersist() {
    try {
      var all = {};
      try { all = JSON.parse(localStorage.getItem(HIST_KEY) || '{}') || {}; } catch (e) { }
      all[state.symbol] = hist.list;
      localStorage.setItem(HIST_KEY, JSON.stringify(all));
    } catch (e) { }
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
  /* 把一条历史交易记录转换为「主图复盘标记」（定位到当前数据集的进场/平仓K线） */
  function replayMarkerFor(rec) {
    if (!rec) return null;
    var eIdx = barIndexAtOrBefore(rec.entryTime);
    var xIdx = barIndexAtOrBefore(rec.exitTime);
    if (eIdx < 0 && xIdx < 0) return null;
    if (eIdx < 0) eIdx = Math.max(0, xIdx);
    if (xIdx < 0) xIdx = Math.min(state.data.length - 1, eIdx);
    return { entryIdx: eIdx, exitIdx: xIdx, entry: rec.entry, exit: rec.exit, side: rec.side, pnl: rec.pnl };
  }

  /* 把 engine 新产生的平仓记录归档（含K线波段快照） */
  function archiveTrade(t) {
    var from = Math.max(0, t.entryIdx - 10);
    var to = Math.min(state.data.length - 1, t.exitIdx == null ? t.entryIdx : t.exitIdx);
    if (to - from > 400) from = Math.max(0, to - 400);
    var seg = [];
    for (var i = from; i <= to; i++) {
      var b = state.data[i];
      if (b) seg.push([b.t, b.o, b.h, b.l, b.c, b.v]);
    }
    return {
      uid: state.symbol + '#' + t.id + '#' + t.exitTime + '#' + t.entry,
      symbol: state.symbol,
      side: t.side, qty: t.qty,
      entry: t.entry, exit: t.exit,
      entryTime: t.entryTime, exitTime: t.exitTime,
      pnl: t.pnl, fee: t.fee || 0, reason: t.reason,
      bars: t.bars, note: '',
      savedAt: Date.now(),          // 训练发生时刻（真实时钟），历史记录按此日期分组
      period: DataUtil.periodText(chart.interval),
      seg: seg,
      off0: clamp(t.entryIdx - from, 0, Math.max(0, seg.length - 1)),
      off1: clamp((t.exitIdx == null ? t.entryIdx : t.exitIdx) - from, 0, Math.max(0, seg.length - 1))
    };
  }

  function histSync() {
    if (!state.data.length || !engine.trades.length) return;
    var added = false;
    for (var i = 0; i < engine.trades.length; i++) {
      var t = engine.trades[i];
      var uid = state.symbol + '#' + t.id + '#' + t.exitTime + '#' + t.entry;
      if (hist.seen[uid]) continue;
      hist.seen[uid] = 1;
      hist.list.push(archiveTrade(t));
      added = true;
    }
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

  /* 一键删除的保护判定：已加星标（fav）或已写备注（note 非空白）的记录一律跳过、保留。
   * 单笔删除不受此约束（用户明确：单笔直接执行）。 */
  function histProtected(rec) {
    if (!rec) return false;
    if (rec.fav === true) return true;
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
    histTrash = { items: [{ i: i, rec: rec, anchor: anchor }], at: Date.now() };
    hist.list.splice(i, 1);       // uid 仍留在 hist.seen：引擎里同一笔不会被重新归档
    histPersist();
    afterHistRemove([rec]);
    afterHistMutate();
    toast('已删除 1 条记录' + ((rec && (rec.fav || rec.note)) ? '（含星标 / 备注）' : '') + ' · 可点「撤销」恢复', 'ok');
    return true;
  }

  /* 一键批量删除的「已确认」执行体：删除【当前标的】里所有未加星标、未写备注的记录
   * （其他数据集各自的记录不受影响；受保护的记录自动跳过、原样保留）。
   * 界面入口是 openHistWipeConfirm()——必须先经确认弹窗，本函数只负责执行。 */
  function deleteAllHist() {
    var n = hist.list.length;
    if (!n) { toast('当前标的暂无历史记录', 'err'); return 0; }
    var items = histDeletableItems();
    if (!items.length) { toast('没有可删除的记录：全部已加星标或已写备注', 'err'); return 0; }
    var killIdx = {};
    for (var k = 0; k < items.length; k++) killIdx[items[k].i] = 1;
    histTrash = { items: items, at: Date.now() };
    hist.list = hist.list.filter(function (r, idx) { return !killIdx[idx]; });
    histPersist();
    afterHistRemove(items.map(function (x) { return x.rec; }));
    afterHistMutate();
    var kept = hist.list.length;
    toast('已删除 ' + items.length + ' 条记录' + (kept ? '，保留 ' + kept + ' 条（星标 / 备注）' : '') +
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
      if (r.fav === true) favN++;
      if (typeof r.note === 'string' && r.note.trim() !== '') noteN++;
    }
    var scope = $('wipeScope');
    if (scope) {
      scope.innerHTML = '将删除当前标的 <b>' + esc(state.symbol || '') + '</b> 的历史记录。' +
        '已加星标或已写备注的记录会<b>自动跳过、原样保留</b>。';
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
      kn.textContent = keep + ' 条' + (keep ? '（星标 ' + favN + '、备注 ' + noteN + '）' : '');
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

  /* 星标收藏：点亮 = 收藏该笔记录，随历史一起持久化（fav 字段）。
   * 收藏状态不影响统计口径 —— 统计始终基于现存记录。 */
  function toggleHistFav(uid) {
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (r && r.uid === uid) {
        r.fav = !r.fav;
        histPersist(); historyDirty = true; renderHistory();
        toast(r.fav ? '已收藏该记录' : '已取消收藏', 'ok');
        return;
      }
    }
  }

  /* ================= 历史记录右键菜单（备注 / 删除） ================= */
  var ctxHistUid = null;   // 右键菜单当前指向的历史记录 uid
  function openHistMenu(x, y, uid) {
    ctxHistUid = uid;
    var m = $('histMenu');
    if (!m) return;
    /* 菜单项按记录当前状态动态标注：已有备注显示「查看 / 编辑备注」 */
    var rec = null;
    for (var i = 0; i < hist.list.length; i++) {
      var r0 = hist.list[i];
      if (r0 && r0.uid === uid) { rec = r0; break; }
    }
    var nb = $('hmNote');
    if (nb) {
      if (rec && rec.note) { nb.textContent = '查看备注'; nb.title = '查看 / 编辑该记录的备注'; }
      else { nb.textContent = '添加备注'; nb.title = '为该记录添加备注'; }
    }
    /* 删除入口（2026-09-17 起开放）：菜单项可见可点 —— 由 deleteHist(uid) 执行。
     * 星标 / 备注不构成保护条件，仅在有标记时把提示写清楚。 */
    var dl = $('hmDel');
    if (dl) {
      dl.hidden = false;
      if (dl.style) dl.style.display = '';
      dl.title = (rec && (rec.fav || rec.note))
        ? '删除该记录（该记录有星标 / 备注，删除后可用「撤销」恢复）'
        : '删除该记录';
    }
    m.hidden = false;
    var mw = m.offsetWidth || 150, mh = m.offsetHeight || 60;
    var vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
    m.style.left = Math.max(0, Math.min(x + 2, vw - mw - 4)) + 'px';
    m.style.top = Math.max(0, Math.min(y + 2, vh - mh - 4)) + 'px';
  }
  function closeHistMenu() {
    var m = $('histMenu');
    if (m) m.hidden = true;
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

  function renderHistory() {
    var box = $('histList');
    if (!hist.list.length) {
      box.innerHTML = '<div class="empty">暂无历史成交记录<br><span style="font-size:11px">平仓后自动记录并保存到本地</span></div>';
      syncHistActions();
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
      html += '<div class="hist-group">' +
        '<div class="hist-day"><span>' + esc(gg.key) + '</span><span class="hist-day-n">' + arr.length + ' 笔</span></div>';
      for (var k = 0; k < arr.length; k++) {
        var r2 = arr[k];
        /* 精简：只显示开单方向与盈亏 + 收藏星标，隐藏价格、时间、备注等冗余信息
         * 备注文本不直接展示在卡片上：点击卡片上的「✎」小画笔即可直接打开备注弹窗查看/修改
         * （有备注时画笔高亮；右键菜单「查看/添加备注」入口同样保留） */
        /* 盈亏百分比 = 盈亏 ÷ 持仓名义价值（|entry|×|qty|）×100；旧记录缺 entry/qty 时留空占位，
         * 保证各卡片「画笔/星标」两列水平对齐 */
        var hpct = '<span class="mono ' + pnlCls(r2.pnl) + ' hist-pnl-pct">';
        if (r2.entry && r2.qty) {
          var hpBase = Math.abs(Number(r2.entry)) * Math.abs(Number(r2.qty));
          if (hpBase > 0) hpct += '(' + (r2.pnl >= 0 ? '+' : '') + (r2.pnl / hpBase * 100).toFixed(2) + '%)';
        }
        hpct += '</span>';
        /* 画笔按钮：editing=当前正在编辑（激活态，强提示）；note=该笔已有备注（高亮）；
         * 二者独立——「有备注」不等于「正在编辑」，避免用户混淆当前选中项 */
        var nbEditing = (noteEditingUid === r2.uid);
        var nbCls = 'hist-note-btn' + (r2.note ? ' on' : '') + (nbEditing ? ' editing' : '');
        var nbTitle = nbEditing ? '备注编辑中 · 点击画笔收起' : (r2.note ? '查看 / 编辑备注' : '添加备注');
        var nbGlyph = nbEditing ? '&#9999;' : '&#9998;';   // 激活态切换为更醒目的铅笔图标
        html += '<div class="card hist-card' + (r2.fav ? ' fav' : '') + '" data-uid="' + esc(r2.uid) + '">' +
          '<span class="tag ' + (r2.side === 'buy' ? 'buy' : 'sell') + '">' + (r2.side === 'buy' ? '多' : '空') + '</span>' +
          '<span class="mono ' + pnlCls(r2.pnl) + ' hist-pnl">' + sgn(r2.pnl) + '</span>' + hpct +
          '<button class="' + nbCls + '" data-note="' + esc(r2.uid) + '" title="' + nbTitle + '">' + nbGlyph + '</button>' +
          '<button class="hist-star' + (r2.fav ? ' on' : '') + '" data-star="' + esc(r2.uid) + '" title="' + (r2.fav ? '取消收藏' : '收藏这条记录') + '">' + (r2.fav ? '&#9733;' : '&#9734;') + '</button>' +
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
    fitNoteInput();
    syncHistActions();      // 同步「一键删除 / 撤销」按钮的可用状态
    historyDirty = false;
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
      /* 星标收藏优先，且不冒泡触发「定位交易」 */
      var star = e.target.closest('[data-star]');
      if (star) { e.stopPropagation(); toggleHistFav(star.dataset.star); return; }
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
        var b = e.target.closest('.cm-item');
        if (!b) return;
        var uid = ctxHistUid;
        closeHistMenu();
        if (b.dataset.act === 'note' && uid) openNoteEditor(uid);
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
      setStartBase(sBase);   // 内部会 pause()+resetReplay()，重置到新起点
    }
    pause();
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
      if (b.dataset.tab === 'stats') setTimeout(drawEquity, 0);
      if (b.dataset.tab === 'hist') renderHistory();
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
  function renderPanels() {
    var histActive = document.querySelector('.panel[data-panel="hist"]').classList.contains('active');
    if (structureDirty || (histActive && historyDirty)) {
      renderStats();
      if (histActive || historyDirty) renderHistory();
      structureDirty = false;
    } else {
      updateLiveCells();
    }
    updateBarInfo();
  }

  function updateLiveCells() {
    // 持仓面板已移除，此处只需维持统计面板的实时刷新
    var st = document.querySelector('.panel[data-panel="stats"]').classList.contains('active');
    if (st) renderStats();
  }

  /* 精简统计：只算胜率 / 盈亏次数 / 盈亏金额（可作用于任意成交列表） */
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

  function renderStats() {
    var cur = briefStats(engine.trades);          // 当次训练（本轮回放产生的平仓）
    var all = briefStats(hist.list);              // 历史总训练（本地保存的全部记录）
    function cell(k, v, cls) {
      return '<div class="stat"><div class="k">' + k + '</div><div class="v ' + (cls || '') + '">' + v + '</div></div>';
    }
    function block(title, s) {
      return '<div class="stats-block">' +
        '<div class="sec-title">' + title + '<span class="stats-block-n">' + s.count + ' 笔</span></div>' +
        '<div class="stats-grid">' +
        cell('胜率', s.rate.toFixed(1) + '%') +
        cell('盈亏次数', s.wins + ' 盈 / ' + s.losses + ' 亏') +
        cell('盈亏金额', sgn(s.total), pnlCls(s.total)) +
        '</div></div>';
    }
    $('statsBox').innerHTML =
      block('当次训练统计', cur) +
      block('历史总训练统计', all);
    drawEquity();
  }

  function drawEquity() {
    var cv = $('equityCanvas');
    if (!cv) return;
    var w = cv.clientWidth || 290, h = 120;
    var dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    cv.style.height = h + 'px';
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = '10px ' + FONT;

    var eq = engine.equity;
    if (eq.length < 2) {
      ctx.fillStyle = '#666e80'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('暂无平仓记录', w / 2, h / 2);
      return;
    }
    var lo = 0, hi = 0;
    for (var i = 0; i < eq.length; i++) { if (eq[i].v < lo) lo = eq[i].v; if (eq[i].v > hi) hi = eq[i].v; }
    var cur = engine.equityNow();
    lo = Math.min(lo, cur); hi = Math.max(hi, cur, 0);
    var span = (hi - lo) || 1;
    var padY = 12, padX = 6;
    function px(i) { return padX + i / (eq.length - 1) * (w - padX * 2); }
    function py(v) { return padY + (hi - v) / span * (h - padY * 2); }

    // 零轴
    ctx.strokeStyle = '#2a2e39'; ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(padX, py(0)); ctx.lineTo(w - padX, py(0)); ctx.stroke();
    ctx.setLineDash([]);

    // 面积
    ctx.beginPath();
    ctx.moveTo(px(0), py(eq[0].v));
    for (var j = 1; j < eq.length; j++) ctx.lineTo(px(j), py(eq[j].v));
    var lastX = px(eq.length - 1);
    ctx.lineTo(lastX, py(cur));
    var grad = ctx.createLinearGradient(0, padY, 0, h - padY);
    grad.addColorStop(0, 'rgba(76,141,255,.30)');
    grad.addColorStop(1, 'rgba(76,141,255,.03)');
    ctx.lineTo(lastX, py(Math.max(lo, 0)));
    ctx.lineTo(px(0), py(Math.max(lo, 0)));
    ctx.closePath();
    ctx.fillStyle = grad; ctx.fill();

    // 折线
    ctx.beginPath();
    ctx.moveTo(px(0), py(eq[0].v));
    for (var k = 1; k < eq.length; k++) ctx.lineTo(px(k), py(eq[k].v));
    ctx.strokeStyle = '#4c8dff'; ctx.lineWidth = 1.6; ctx.stroke();

    // 当前总权益点
    ctx.fillStyle = cur >= 0 ? '#ff7a85' : '#42d69b';
    ctx.beginPath(); ctx.arc(lastX, py(cur), 3, 0, Math.PI * 2); ctx.fill();

    ctx.fillStyle = '#666e80'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillText('高 ' + hi.toFixed(2), padX + 2, 2);
    ctx.textBaseline = 'bottom';
    ctx.fillText('低 ' + lo.toFixed(2), padX + 2, h - 2);
    ctx.textAlign = 'right'; ctx.textBaseline = 'top';
    ctx.fillText('当前 ' + sgn(cur), w - padX - 2, 2);
  }

  /* ================= 自定义快捷键 ================= */
  var KEY_STORE = 'kline_replay_keys_v1';
  var KEY_ACTIONS = [
    { id: 'play', name: '播放 / 暂停', def: '=' },
    { id: 'next', name: '下一根K线', def: ' ' },
    { id: 'fullscreen', name: '图表全屏', def: 'f' }
  ];
  /* 固定快捷键（始终生效、优先级高于自定义 keymap）：B/S/C 交易、Z/X 画线工具、= 播放、空格 下一根。
   * 这些键不允许被自定义绑定——绑了也不会生效（固定分支先 return），所以在捕获时直接拒绝。 */
  var FIXED_KEYS = ['b', 's', 'c', 'z', 'x', '=', ' '];
  var keymap = {};        // action -> key（生效中）
  var keyDraft = null;    // 编辑中的副本
  var keyCapturing = null;// 正在等待按键的 action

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

  function renderKbdList() {
    var rows = [
      ['play', '播放'], ['next', '下一根'], ['fullscreen', '全屏']
    ];
    var html = '';
    for (var i = 0; i < rows.length; i++) {
      html += '<div class="kh-row"><kbd>' + esc(keyName(keymap[rows[i][0]])) + '</kbd> ' + rows[i][1] + '</div>';
    }
    $('kbdList').innerHTML = html;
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
      renderKbdList();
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
      case 'play': togglePlay(); break;
      case 'next': pause(); step(1); break;
      case 'fullscreen': toggleFullscreen(); break;
    }
  }

  /* ================= 键盘 ================= */
  function bindKeys() {
    document.addEventListener('keydown', function (e) {
      // 快捷键设置弹窗：捕获按键
      if (!$('keyModal').hidden) { handleKeyCapture(e); return; }
      // 一键删除确认弹窗：只响应 Esc（= 取消），其余快捷键一律不生效
      var wipeM = $('histWipeModal');
      if (wipeM && !wipeM.hidden) {
        if (e.key === 'Escape') closeHistWipeConfirm();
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
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      /* 固定快捷键（不受自定义 keymap 影响，始终生效）：
       * B 买入 1 手 / S 卖出 1 手 / C 全部平仓 / = 播放·暂停 / 空格 下一根（只前进，无上一根）
       * Z 选中画线工具「线段」 / X 选中画线工具「回撤（斐波那契回撤）」（再按 Esc 可回 select） */
      if (k === 'b') { e.preventDefault(); quickOrder('buy'); return; }
      if (k === 's') { e.preventDefault(); quickOrder('sell'); return; }
      if (k === 'c') { e.preventDefault(); quickCloseAll(); return; }
      if (k === 'z') { e.preventDefault(); setTool('segment'); return; }
      if (k === 'x') { e.preventDefault(); setTool('fib'); return; }
      if (k === '=') { e.preventDefault(); togglePlay(); return; }
      if (k === ' ') { e.preventDefault(); pause(); step(1); return; }   // 空格只前进，不回退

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
  function frame(now) {
    var dt = now - lastT; lastT = now;
    if (state.playing) {
      acc += dt * state.speed;
      var stepMs = state.baseInterval, guard = 0;
      while (acc >= stepMs && guard < 400) {
        acc -= stepMs; guard++;
        if (state.idx < state.data.length - 1) seek(state.idx + 1);
        else if (state.basePos < state.rawData.length) seek(state.idx);   // 补齐最后一根“未走完”周期K
        else { pause(); acc = 0; break; }
      }
    }
    if (uiDirty) { renderPanels(); uiDirty = false; }
    if (needsRender) { chart.render(); needsRender = false; }
    requestAnimationFrame(frame);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
