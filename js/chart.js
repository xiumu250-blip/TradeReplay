/* =========================================================
 * chart.js —— Canvas K线图表引擎
 *  · 蜡烛图 + 成交量
 *  · 滚轮缩放 / 拖拽平移 / 十字光标
 *  · maxIndex 控制可见的最后一根 K 线（回放隐藏未来数据）
 *  · viewLimit 控制可见的最早一根 K 线（回放中禁止向左翻阅更早的历史）
 * ========================================================= */
(function (global) {
  'use strict';

  /* 配色（涨红跌绿）。
   * 2026-10-19 起：底色、K 线实体、K 线边框、影线四组颜色交给用户改（见 setColors），
   * 其余「中性色」（网格 / 坐标轴 / 刻度文字 / 十字光标 / 标签底色）不再写死 ——
   * 而是按底色亮度在 NEUTRAL_DARK / NEUTRAL_LIGHT 之间自动切换：
   * 选深底用亮字面色、选浅底用深字面色，否则把背景改成白色后刻度会彻底看不见。 */
  var PALETTES = {
    dark: {
      bg: '#131722',
      grid: '#1e222d',
      gridStrong: '#2a2e39',
      axis: '#2a2e39',
      paneDivider: '#4a5163',   // 主图 / 副图分隔线：比网格线重，看得清又不抢戏
      axisText: '#787b86',
      text: '#d1d4dc',
      up: '#e34d59',      // 涨 红
      down: '#2ebd85',    // 跌 绿
      cross: '#758696',
      nowLine: '#4a4f5c',
      labelBg: '#363a45',
      labelText: '#d1d4dc',
      borderUp: '#e34d59',    // K 线描边（默认与实体同色）
      borderDown: '#2ebd85',
      wickUp: '#e34d59',      // 上下影线
      wickDown: '#2ebd85'
    }
  };
  var C = PALETTES.dark;

  /* 中性色两套：底色深 → 亮色网格；底色浅 → 深色网格（保证任何底色下刻度都读得出来） */
  var NEUTRAL_DARK = {
    grid: '#1e222d', gridStrong: '#2a2e39', axis: '#2a2e39', paneDivider: '#4a5163',
    axisText: '#787b86', text: '#d1d4dc', cross: '#758696', nowLine: '#4a4f5c',
    labelBg: '#363a45', labelText: '#d1d4dc'
  };
  var NEUTRAL_LIGHT = {
    grid: '#e4e8ef', gridStrong: '#d2d8e2', axis: '#d2d8e2', paneDivider: '#b3bbc9',
    axisText: '#5f6672', text: '#1f2430', cross: '#8a93a5', nowLine: '#b8bfcc',
    labelBg: '#e4e8ef', labelText: '#1f2430'
  };
  var NEUTRAL_KEYS = ['grid', 'gridStrong', 'axis', 'paneDivider', 'axisText', 'text',
    'cross', 'nowLine', 'labelBg', 'labelText'];
  /* 默认配色快照（PALETTES.dark 会被改写成用户色，所以先留一份原件给「恢复默认」） */
  var COLOR_DEFAULTS = {
    bg: '#131722', up: '#e34d59', down: '#2ebd85',
    borderUp: '#e34d59', borderDown: '#2ebd85',
    wickUp: '#e34d59', wickDown: '#2ebd85'
  };
  var HEX6 = /^#[0-9a-fA-F]{6}$/;
  /* 颜色规范化：<input type=color> 只认小写 #rrggbb；#abc 展开成 #aabbcc；坏值返回 null */
  function normHex(v) {
    v = String(v == null ? '' : v).trim();
    if (/^#[0-9a-fA-F]{3}$/.test(v)) v = '#' + v[1] + v[1] + v[2] + v[2] + v[3] + v[3];
    return HEX6.test(v) ? v.toLowerCase() : null;
  }
  /* 相对亮度（WCAG 口径）：只用来判「这块底色该配深字还是浅字」 */
  function luminance(hex) {
    var h = normHex(hex) || '#000000';
    var c = [1, 3, 5].map(function (i) {
      var v = parseInt(h.substr(i, 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }

  var FONT = '-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  /* ---- 设备像素对齐（2026-10-19）----------------------------------------
   * 画布按 dpr 放大、再 setTransform(dpr) 绘制，所以「1 个物理像素」= 1/dpr 个 CSS px。
   * 图形边界落在半像素上时，浏览器会把它摊到相邻两格、各取一半不透明度 ——
   * 缩小后每根柱子只有一两像素宽，这种摊薄叠在一起就是「一片发灰发糊」。
   * 因此实心图形一律吸附到**设备像素边界**，细线对齐到**设备像素中心**。 */
  function devEdge(v, d) { return Math.round(v * d) / d; }                 // 边界：吸附到整格
  function devCount(v, d) { return Math.max(1, Math.round(v * d)); }       // 长度：整格数（设备像素）
  function devLineAt(v, d) { return (Math.round(v * d - 0.5) + 0.5) / d; } // 1 设备像素线居中

  /* RSI 极值口径（Wilder）：平均跌幅为 0 ⇒ 100（全是涨）；
     两边都为 0（价格整段不动、RS 无定义）⇒ 50（中性），而不是抛 NaN 污染整条曲线。 */
  function rsiOf(avgG, avgL) {
    if (!(avgL > 0)) return avgG > 0 ? 100 : 50;
    return 100 - 100 / (1 + avgG / avgL);
  }

  function niceStep(range, target) {
    if (!(range > 0)) return 1;
    var raw = range / Math.max(1, target);
    var mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var n = raw / mag;
    var s = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
    return s * mag;
  }

  var NICE = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
  function niceIndexStep(x) {
    for (var i = 0; i < NICE.length; i++) if (NICE[i] >= x) return NICE[i];
    return Math.ceil(x / 5000) * 5000;
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  /* 本地自然日键（无交易日标记时的兜底口径） */
  function fmtDay(t) {
    var d = new Date(t);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  /* 时间轴上的交易日标注：月-日 */
  function fmtMD(t) {
    var d = new Date(t);
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function KLineChart(canvas) {
    this.c = canvas;
    this.ctx = canvas.getContext('2d');
    this.data = [];
    this.maxIndex = -1;          // 可见的最后一根K线索引
    this.offset = 0;             // 左边缘对应的K线索引（浮点）
    this.cw = 9;                 // 单根K线宽（px）
    this.pad = { l: 8, r: 74, t: 12, b: 24 };
    this.showEMA = true;           // EMA 均线默认开启
    this.emaLen = 20;              // EMA 周期（2026-10-10 起可在顶栏「指标」面板里调，2~200）
    this.emaColor = '#ffd700';        // EMA 颜色（可自定义，默认金）
    this.ema = [];
    /* ---- RSI 指标（2026-10-10 需求）-----------------------------------------
     * TradingView 同款：**独立副图**（0~100 与价格量纲不同，不能叠加在主图上），
     * 默认开启；周期 / 上轨 / 下轨 / 三个色槽都可在面板里调（见 index.html 的 #rsiModal）。
     * 副图高度固定占绘图区 25%（下限 90px），主图拿走剩余高度 ——
     * 只有 showRSI 为真时才让高，关掉即与「从来没有过副图」逐像素一致。 */
    this.showRSI = true;
    this.rsiLen = 14;               // 周期（TradingView 默认 14）
    this.rsiUpper = 70;             // 上轨（超买）
    this.rsiLower = 30;             // 下轨（超卖）
    this.rsiColor = '#7e57c2';      // RSI 线（TradingView 默认紫）
    this.rsiUpColor = '#787b86';    // 上轨
    this.rsiDownColor = '#787b86';  // 下轨（中轨 50 跟随此色、更淡）
    this.showRSISig = true;         // 信号线（RSI 的移动平均）——与主线组成「两根线」
    this.rsiSigLen = 14;            // 信号线周期（默认与 RSI 同期）
    this.rsiSigColor = '#ff9800';   // 信号线颜色（与紫线拉开对比）
    /* 超买 / 超卖区着色：曲线**穿出轨道**的那一段与轨道围成的区域上色
     * （不是整条横带）—— 超买红、超卖绿，沿用涨红跌绿的口径。
     * 浓度 0.55：2026-10-10 由 0.28 加重（用户反馈在深色副图上几乎看不出来）。 */
    this.showRSIZone = true;
    this.rsiZoneUpColor = 'rgba(227,77,89,0.55)';    // 超买（上轨之上）红
    this.rsiZoneDnColor = 'rgba(46,189,133,0.55)';   // 超卖（下轨之下）绿
    this.rsi = [];
    this.rsiSig = [];
    /* 副图高度：`RSI_PANE_RATIO` 是**默认**比例（0.25，TradingView 观感），
     * `rsiPaneRatio` 是**当前生效**比例 —— 2026-10-10 起可在副图上边界上下拖动，
     * 拖完写进 localStorage（'kline_rsi_v1'.paneRatio），下次打开自动恢复。 */
    this.RSI_PANE_RATIO = 0.25;      // 副图占绘图区高度的默认比例
    this.rsiPaneRatio = 0.25;        // 当前比例（可拖拽，持久化）
    this.RSI_PANE_RATIO_MIN = 0.10;  // 拖拽下限（再小就不成图了）
    this.RSI_PANE_RATIO_MAX = 0.70;  // 拖拽上限（主图必须还剩得下行情）
    this.RSI_PANE_GAP = 10;          // 主图与副图之间的留缝（px）
    this.RSI_PANE_MIN = 90;          // 副图高度下限（px）
    this.RSI_PANE_MAIN_MIN = 80;     // 主图至少要留的高度（px），否则不画副图

    /* ---- MACD 副图（2026-10-11 需求）----
     * 与 RSI **共用同一块「副图区」**：两个都开时 RSI 在上、MACD 在下各占一半，
     * 只开一个时独占整块（所以 rsiPaneRatio 管的是副图区总高，拖动条也还是那一条）。
     * 口径对齐 Pine 的 ta.macd(close, fast, slow, signal)：
     *   DIF = EMA(fast) − EMA(slow) ｜ DEA = EMA(DIF, signal) ｜ 柱 = DIF − DEA（**不乘 2**）。 */
    this.showMACD = false;           // 默认关闭：副图区默认只放 RSI，别一上来就把主图压扁
    this.macdFast = 12;
    this.macdSlow = 26;
    this.macdSig = 9;
    this.macdDifColor = '#42a5f5';   // DIF 线（蓝）
    this.macdDeaColor = '#ffa726';   // DEA 线（橙）
    this.macdUpColor = '#e34d59';    // 柱 > 0（沿用涨红跌绿）
    this.macdDnColor = '#2ebd85';    // 柱 < 0
    this.macdDif = [];
    this.macdDea = [];
    this.macdHist = [];
    this.MACD_PANE_GAP = 6;          // 副图区内部两块之间的留缝（px）
    this.mouse = null;
    this.priceDigits = 2;
    /* 1 个「点」等于多少价格（2026-10-20）：默认 1 = 1 个价格单位；
     * app 每次 setData 后按标的覆盖成 pip 口径（欧美 0.0001），drawings 的盈亏工具读它。 */
    this.pointUnit = 1;
    this.interval = 3600000;
    this.drawingsRender = null;  // function(ctx, chart)
    this.overlaysRender = null;  // function(ctx, chart)
    this.w = 0; this.h = 0; this.dpr = 1;
    this._minP = 0; this._maxP = 1;
    this.priceZoom = 1;          // 纵轴缩放系数：>1 拉近距离（显示为更小的价格区间）
    this.pricePan = 0;           // 纵轴平移量（价格单位）：正数 = 可视区间整体上移、画面内容下移
    this.priceFixed = true;      // 纵轴「固定」状态：true = 区间完全由可见 K 线自动决定（2026-09-21）
    /* 解除「纵轴固定」那一刻冻结下来的价格区间 [lo, hi]（2026-09-21 需求）。
     * 纵轴自由时用它当基准，使**竖直方向比例恒定**：左右平移换掉一批可见 K 线，
     * 竖向刻度也原样不动，只受 priceZoom（价格轴拖动缩放）与 pricePan（上下拖动平移）影响。
     * null = 尚未冻结（固定态，或刚换了数据）。 */
    this.priceFrozen = null;
    /* ---- 回放可视范围限制（2026-09-18 需求；2026-09-19 修正锚点；2026-10-14 收回「多延伸的一天」）----
     * 仅允许查看「回放起点所在交易日 + 前一个交易日」之后的 K 线，禁止翻阅更早的历史。
     * viewLimitMode 决定「往前多少」的算法：
     *   'prevDay'    —— 最早可看 = 锚点所在交易日的**前一个交易日**起点（默认）
     *   'rolling24h' —— 最早可看 = 锚点时刻往前滚动 24 小时
     * 默认 'prevDay'。
     *
     * limitAnchor = 锚点在数据里的索引（回放起点，由 app 写入）。为空则退回「当前回放点」。
     * 2026-09-19 修正：锚点从「当前回放点」改为「回放起点」——原先锚点随播放右移，
     * 会把已经播放过的 K 线逐段挤出可看范围（表现为「播一会儿之前的 K 线全被清除」）。
     * 锚定起点后已播放部分始终可回看，而起点之前的行情依旧看不到（防偷看的红线不变）。 */
    this.viewLimit = true;
    this.viewLimitMode = 'prevDay';
    this.limitAnchor = null;     // 可查看下限的锚点索引（null → 用 maxIndex，旧语义）
    this.leftLimited = false;    // 最近一次边界约束是否「因想看的更早而被拦下」（状态标志，到边界静默停住、不弹提示）

    /* ---- 用户配色（2026-10-19）----
     * 只有这 7 个色槽开放：背景、实体涨/跌、边框涨/跌、影线涨/跌。
     * 写进 C（全局调色板对象）后立刻对下一次 render 生效，无需重建实例。 */
    this.colors = {
      bg: COLOR_DEFAULTS.bg,
      up: COLOR_DEFAULTS.up, down: COLOR_DEFAULTS.down,
      borderUp: COLOR_DEFAULTS.borderUp, borderDown: COLOR_DEFAULTS.borderDown,
      wickUp: COLOR_DEFAULTS.wickUp, wickDown: COLOR_DEFAULTS.wickDown
    };
    this._applyColors();
  }

  KLineChart.prototype = {

    /* ---------------- 用户配色 ----------------
     * setColors(patch)：局部更新（只传要改的字段），非法值一律忽略 —— 一个坏存档
     * 不会把画布刷成全黑。改完调用方负责 requestRender。
     * 中性色（网格 / 刻度 / 十字光标 / 标签底）跟着底色亮度自动换，用户不用管。 */
    _applyColors: function () {
      var k = this.colors;
      C.bg = k.bg;
      C.up = k.up; C.down = k.down;
      C.borderUp = k.borderUp; C.borderDown = k.borderDown;
      C.wickUp = k.wickUp; C.wickDown = k.wickDown;
      var src = luminance(k.bg) > 0.45 ? NEUTRAL_LIGHT : NEUTRAL_DARK;
      for (var i = 0; i < NEUTRAL_KEYS.length; i++) {
        var key = NEUTRAL_KEYS[i];
        C[key] = src[key];
      }
    },
    setColors: function (patch) {
      if (!patch || typeof patch !== 'object') return;
      var k = this.colors;
      for (var key in k) {
        if (!Object.prototype.hasOwnProperty.call(k, key)) continue;
        if (patch[key] == null) continue;
        var v = normHex(patch[key]);
        if (v) k[key] = v;
      }
      this._applyColors();
    },
    /* 恢复默认配色（只重置这 7 个色槽，不动指标色） */
    resetColors: function () {
      for (var key in COLOR_DEFAULTS) this.colors[key] = COLOR_DEFAULTS[key];
      this._applyColors();
    },

    /* ---------------- 数据 ---------------- */
    setData: function (data) {
      this.data = data || [];
      this.maxIndex = this.data.length - 1;
      // 推断 K 线周期
      if (this.data.length > 2) {
        var d = [];
        for (var i = 1; i < Math.min(60, this.data.length); i++) {
          var gap = this.data[i].t - this.data[i - 1].t;
          if (gap > 0) d.push(gap);
        }
        d.sort(function (a, b) { return a - b; });
        this.interval = d.length ? d[Math.floor(d.length / 2)] : 3600000;
      }
      var mp = 0;
      for (var j = 0; j < this.data.length; j++) mp = Math.max(mp, this.data[j].h);
      this.priceDigits = mp >= 1000 ? 2 : mp >= 10 ? 2 : mp >= 1 ? 4 : 6;
      this.cw = 9;
      this.offset = 0;
      this.priceFrozen = null;   // 数据换了，旧的冻结区间作废（自由态下会按新数据重新冻一次）
      this._computeEMA(this.emaLen);
      this._computeRSI(this.rsiLen);
      this._computeMACD();
      this.clampOffset();     // 新数据也可能是「只截取了一段」的来源，统一过一遍范围约束
    },

    /* 切换主题配色（dark / light） —— 主题切换功能已移除 */

    /* ---------------- 尺寸 ---------------- */
    resize: function () {
      var host = this.c.parentElement;
      var rect = host.getBoundingClientRect();
      this.dpr = window.devicePixelRatio || 1;
      this.w = Math.max(60, Math.floor(rect.width));
      this.h = Math.max(60, Math.floor(rect.height));
      this.c.width = Math.floor(this.w * this.dpr);
      this.c.height = Math.floor(this.h * this.dpr);
      this.c.style.width = this.w + 'px';
      this.c.style.height = this.h + 'px';
    },

    /* ---------------- 布局 ---------------- */
    get plot() {
      var p = this.pad;
      return {
        x: p.l, y: p.t,
        w: Math.max(20, this.w - p.l - p.r),
        h: Math.max(20, this.h - p.t - p.b)
      };
    },
    get pricePane() {
      var pl = this.plot;
      var z = this._paneZoneBox(pl);
      /* 开了副图指标 → 主图让出「副图区高度 + 留缝」；一个都没开 → 与旧版完全一致地占满。
       * 下限 60px 只是防御性的：_paneZoneBox 已经保证不会把主图压到这个程度以下。 */
      if (!z) return { x: pl.x, y: pl.y, w: pl.w, h: Math.max(20, pl.h) };
      return { x: pl.x, y: pl.y, w: pl.w, h: Math.max(60, z.y - this.RSI_PANE_GAP - pl.y) };
    },
    /* 「副图区」高度（px）—— RSI 与 MACD **共用**这一块，`rsiPaneRatio` 管的是它的总高。
     * 按当前比例算并双向钳制：
     *   下限 RSI_PANE_MIN 保证曲线还画得出来；
     *   上限（绘图区高 − 留缝 − 主图下限）保证主图不会先被压没。
     * 绘图区矮到连下限都放不下时返回 null（调用方据此「不画副图」）。 */
    _rsiPaneHeight: function (plotH) {
      var maxH = plotH - this.RSI_PANE_GAP - this.RSI_PANE_MAIN_MIN;
      if (maxH < this.RSI_PANE_MIN) return null;
      return clamp(Math.round(plotH * this.rsiPaneRatio), this.RSI_PANE_MIN, maxH);
    },
    /* 副图区矩形：只要**至少开一个**副图指标就存在（开的是哪个都不影响它的位置）。
     * 它就是拖动条所贴的那条上边界，也是价格区让高的依据。 */
    _paneZoneBox: function (pl) {
      if (!this.showRSI && !this.showMACD) return null;
      pl = pl || this.plot;
      var h = this._rsiPaneHeight(pl.h);
      if (h == null) return null;
      return { x: pl.x, y: pl.y + pl.h - h, w: pl.w, h: h };
    },
    /* 副图区内部怎么分：只开一个 → 它独占整块；两个都开 → **RSI 在上、MACD 在下**，
     * 中间留 MACD_PANE_GAP 的缝（两块各自独立排版，不互相挤压）。 */
    _paneSplit: function (pl) {
      var z = this._paneZoneBox(pl);
      if (!z) return { rsi: null, macd: null };
      if (!(this.showRSI && this.showMACD)) {
        return this.showRSI ? { rsi: z, macd: null } : { rsi: null, macd: z };
      }
      var hR = Math.max(20, Math.round((z.h - this.MACD_PANE_GAP) / 2));
      return {
        rsi: { x: z.x, y: z.y, w: z.w, h: hR },
        macd: { x: z.x, y: z.y + hR + this.MACD_PANE_GAP, w: z.w, h: Math.max(20, z.h - this.MACD_PANE_GAP - hR) }
      };
    },
    /* RSI 副图的矩形；未开启（或绘图区太矮放不下窗格）时返回 null。 */
    _rsiPaneBox: function (pl) {
      if (!this.showRSI) return null;
      return this._paneSplit(pl).rsi;
    },
    /* 副图折线：RSI 主线 / 信号线、MACD 的 DIF / DEA **共用这一份实现**。
     * series 在 null / 非有限值处断笔（不跨缺口连线），只画可见区间；
     * yFn 是该副图自己的纵向映射（rsiY / macdY）——两个副图唯一的差别就只有它。
     * 2026-10-26：此前两处各抄了一份 12 行的内联 polyline，只有纵坐标不同。 */
    _paneLine: function (series, color, width, yFn) {
      if (!series || !series.length) return;
      var ctx = this.ctx;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash([]);
      var started = false;
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      for (var i = i0; i <= i1; i++) {
        var v = series[i];
        if (v == null || !isFinite(v)) { started = false; continue; }
        var x = this.x(i), y = yFn(v);
        if (!started) { ctx.beginPath(); ctx.moveTo(x, y); started = true; }
        else ctx.lineTo(x, y);
      }
      if (started) ctx.stroke();
    },

    /* MACD 副图的矩形；未开启时返回 null。 */
    _macdPaneBox: function (pl) {
      if (!this.showMACD) return null;
      return this._paneSplit(pl).macd;
    },
    /* 副图**槽位**：不管 RSI 开没开，都算出「副图若显示会占的那块矩形」。
     * 用途只有一个 —— 副图关闭后，设置入口 `#rsiHot` 仍然要有个合理的落脚点，
     * 否则用户把 RSI 关掉后就再也找不到开回来的入口（入口本身挂在副图上）。 */
    rsiPaneSlot: function (pl) {
      pl = pl || this.plot;
      var h = this._rsiPaneHeight(pl.h);
      if (h == null) return null;
      return { x: pl.x, y: pl.y + pl.h - h, w: pl.w, h: h };
    },
    /* 拖拽分隔条时用：把「想要的副图高度(px)」折算成比例（按上下限钳制）。 */
    rsiPaneRatioForHeight: function (h) {
      var pl = this.plot;
      if (!pl.h) return this.rsiPaneRatio;
      return clamp(h / pl.h, this.RSI_PANE_RATIO_MIN, this.RSI_PANE_RATIO_MAX);
    },
    get rsiPane() { return this._rsiPaneBox(); },
    get macdPane() { return this._macdPaneBox(); },
    /* 副图区（RSI + MACD 共用的那一块）—— 拖动条与「主图让高」都按它算 */
    get paneZone() { return this._paneZoneBox(); },
    /* RSI 的数值 ↔ 像素：0~100 固定满量程（TradingView 同款，不随数据自适应） */
    rsiY: function (v) { var rp = this.rsiPane; return rp ? rp.y + (100 - v) / 100 * rp.h : 0; },
    rsiAt: function (y) { var rp = this.rsiPane; return rp ? clamp(100 - (y - rp.y) / rp.h * 100, 0, 100) : 0; },
    /* MACD 的纵轴区间：按**当前可见** K 线自适应（DIF / DEA / 柱三条一起算）。
     * ★ 强制把 0 包进来 —— MACD 是围绕零轴震荡的，零轴不在画面里就分不清翻红翻绿。 */
    _macdRange: function () {
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      var lo = 0, hi = 0, series = [this.macdDif, this.macdDea, this.macdHist];
      for (var j = 0; j < series.length; j++) {
        var s = series[j];
        if (!s) continue;
        for (var i = i0; i <= i1; i++) {
          var v = s[i];
          if (v == null || !isFinite(v)) continue;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      if (hi - lo < 1e-12) hi = lo + 1e-6;    // 全平（没有波动）：给个极小的量程，别除零
      var pad = (hi - lo) * 0.08;
      return [lo - pad, hi + pad];
    },
    macdY: function (v) {
      var mp = this.macdPane;
      if (!mp) return 0;
      var r = this._macdRange();
      return mp.y + (r[1] - v) / (r[1] - r[0]) * mp.h;
    },
    macdAt: function (y) {
      var mp = this.macdPane;
      if (!mp) return 0;
      var r = this._macdRange();
      return r[1] - (y - mp.y) / mp.h * (r[1] - r[0]);
    },
    get volPane() {
      var pl = this.plot;
      return { x: pl.x, y: pl.y + pl.h, w: pl.w, h: 0 };
    },
    visibleCount: function () { return this.plot.w / this.cw; },

    /* ---------------- 坐标变换 ---------------- */
    x: function (i) { return this.plot.x + (i - this.offset) * this.cw + this.cw / 2; },
    idxAt: function (x) { return (x - this.plot.x) / this.cw + this.offset - 0.5; },
    y: function (p) {
      var pp = this.pricePane;
      return pp.y + (this._maxP - p) / (this._maxP - this._minP || 1) * pp.h;
    },
    priceAt: function (y) {
      var pp = this.pricePane;
      return this._maxP - (y - pp.y) / pp.h * (this._maxP - this._minP);
    },

    /* ---------------- 价格区间 ---------------- */
    /* 自动区间（按当前可见K线） */
    autoRange: function () {
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      var lo = Infinity, hi = -Infinity;
      for (var i = i0; i <= i1; i++) {
        var b = this.data[i];
        if (!b) continue;
        if (b.l < lo) lo = b.l;
        if (b.h > hi) hi = b.h;
      }
      if (!isFinite(lo)) {
        var k = this.data[clamp(this.maxIndex, 0, this.data.length - 1)] || { l: 0, h: 1 };
        lo = k.l; hi = k.h;
      }
      if (hi - lo < 1e-9) { hi = lo + Math.max(1, Math.abs(lo) * 0.01); }
      var padv = (hi - lo) * 0.08;
      return [lo - padv, hi + padv];
    },
    /* 纵轴「基准区间」——决定竖直方向的比例尺：
     *   固定态（priceFixed=true，默认）—— 完全由当前**可见** K 线自动决定（autoRange），
     *     左右平移换一批 K 线，竖向刻度就跟着重新适配（原有行为不变）；
     *   自由态（priceFixed=false，拖过价格轴之后）—— 用**解除固定那一刻冻结下来的区间**
     *     当基准，竖向比例尺由此恒定：左右怎么平移、可见 K 线换成哪一批，都不再改变它
     *     （2026-09-21 需求「竖直方向比例保持固定」）。
     * 冻结值缺失时（例如外部直接改 priceFixed）按当前自动区间补冻一次，保证不跳变。 */
    priceBase: function () {
      if (this.priceFixed) return this.autoRange();
      if (!this.priceFrozen) this.priceFrozen = this.autoRange();
      return this.priceFrozen;
    },
    /* 实际渲染区间 = 基准区间中心 + 纵轴平移，再按纵轴缩放系数围绕中心收窄 */
    priceRange: function () {
      var r = this.priceBase();
      var z = this.priceZoom || 1, pan = this.pricePan || 0;
      if (Math.abs(z - 1) < 1e-6 && Math.abs(pan) < 1e-9) return [r[0], r[1]];
      var c = (r[0] + r[1]) / 2 + pan;
      var half = (r[1] - r[0]) / 2 / z;
      return [c - half, c + half];
    },

    /* ---------------- 纵轴缩放 / 平移 ---------------- */
    /** 拖动价格轴：dy 为像素位移（向上拖为负 → 拉近/放大）。
     *  一旦拖过价格轴就**自动解除「纵轴固定」**（2026-09-21 需求）：纵轴不再只由可见
     *  K 线自动决定，此后上下拖动图表即可平移价格区间（见 panPriceBy）。
     *  解除的同时把当前区间**冻结**为基准（priceFrozen）—— 这一步保证「拉伸/压缩」
     *  的效果在左右平移过程中原样保持，不会被沿途的自动区间重算冲掉；
     *  冻结取的是解除前的自动区间，所以松手瞬间画面不会跳。 */
    zoomPriceBy: function (dy) {
      if (this.priceFixed) {
        this.priceFrozen = this.autoRange();
        this.priceFixed = false;
      }
      this.priceZoom = clamp(this.priceZoom * Math.pow(1.006, -dy), 0.25, 12);
    },
    /** 上下拖动图表：dy 为像素位移（向下拖为正）。
     *  与横向平移同一套「抓住图往哪拖、内容就往哪走」的手感：向下拖 = 画面内容下移
     *  = 可视价格区间整体抬高（区间中心上移），因此 pricePan 加上位移折算的价格量。
     *  位移折算：像素 → 价格，按「当前可视区间高度 ÷ 绘图区高度」1:1 换算。 */
    panPriceBy: function (dy) {
      var pp = this.pricePane;
      if (!pp.h) return;
      var r = this.priceRange();
      this.pricePan += dy * (r[1] - r[0]) / pp.h;
    },
    /** 纵轴复位：缩放与平移一起清零，丢弃冻结区间，并重新「固定」（区间交回自动计算） */
    resetPriceZoom: function () {
      this.priceZoom = 1; this.pricePan = 0; this.priceFixed = true; this.priceFrozen = null;
    },
    /** 是否命中右侧价格轴区域 */
    hitAxisY: function (x) {
      var pl = this.plot;
      return x > pl.x + pl.w && x <= this.w;
    },

    /* ---------------- 视图操作 ---------------- */

    /* 可查看的最早 K 线索引（回放范围限制）：
     * 以「回放起点」（limitAnchor）为锚，往前最多**一天**（2026-09-21 曾放宽到两天，2026-10-14 收回）。
     * 返回 0 表示数据本身就还没到边界（不设限）。
     * 2026-09-19 起「一天」= **一个交易日**（跳空分日）：最早可看 = 锚点所在交易日的
     *   前一个交易日的起点（跳空时刻），而非「前一天 00:00」。 */
    limitIndex: function () {
      if (!this.viewLimit) return 0;
      var ai = this.limitAnchor;
      if (ai == null || !isFinite(ai)) ai = this.maxIndex;      // 未指定锚点 → 退回当前回放点
      ai = clamp(Math.round(ai), 0, this.maxIndex);
      var cur = this.data[ai];
      if (!cur) return 0;
      if (this.viewLimitMode === 'rolling24h') {
        return this.indexOfTime(cur.t - 86400000);              // 滚动 24 小时
      }
      if (cur.d != null) {
        /* 跳空分日：锚点交易日 = cur.d，「回放当天 + 前一个交易日」= 它 - 1 */
        var pd = cur.d - 1;
        return pd <= 0 ? 0 : this.indexAtDay(pd);
      }
      var d = new Date(cur.t);
      return this.indexOfTime(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - 86400000);
    },
    /* 第一条时间 >= t 的 K 线索引（数据按时间升序，二分） */
    indexOfTime: function (t) {
      var lo = 0, hi = this.maxIndex, ans = -1;
      while (lo <= hi) {
        var mid = (lo + hi) >> 1;
        if (this.data[mid].t >= t) { ans = mid; hi = mid - 1; }
        else lo = mid + 1;
      }
      return ans < 0 ? 0 : ans;
    },
    /* 交易日序号 → 该交易日第一根 K 线的索引（二分；交易日不存在时返回 0） */
    indexAtDay: function (day) {
      var lo = 0, hi = this.maxIndex, ans = -1;
      while (lo <= hi) {
        var mid = (lo + hi) >> 1;
        var b = this.data[mid];
        if (b.d == null) return 0;
        if (b.d >= day) { ans = mid; hi = mid - 1; }
        else lo = mid + 1;
      }
      return ans < 0 ? 0 : ans;
    },

    /* 用户能把「最早可看的那根 K 线」向右拖到的最远位置所对应的 offset 下限（无限制时返回 null）
     * —— 2026-09-21 需求：最左侧 K 线的位置不再固定，可一路拖到绘图区**正中**。
     * 再往右只会留下大片空白（那根 K 线右边再无行情内容），所以仍以下限止住。
     * 注意放宽的只是「视口能停在哪」（offset 下限），**不是**可看范围本身：
     * 更早的行情依旧一根都不画 —— 绘制起点由 firstVisibleIndex / leftCutX 保证（防偷看的红线不变）。 */
    limitCenterFloor: function () {
      var lim = this.limitIndex();
      if (lim <= 0) return null;
      var pl = this.plot;
      return lim - (pl.w / 2 - this.cw / 2) / this.cw;
    },

    /* 当前视口内最早「可绘制」的 K 线索引（2026-09-18）：
     * 顶到左边界时 offset 会略小于可看下限（左侧留白），留白区内不得绘制任何行情内容，
     * 所以把绘制起点抬到可看下限，保证「留白就是留白」。 */
    firstVisibleIndex: function () {
      var i = Math.floor(this.offset);
      var lim = this.limitIndex();
      if (lim > i) i = lim;
      return i < 0 ? 0 : i;
    },
    /* 左边界（最早可看 K 线左沿）在屏幕上的 x 坐标；未触及留白时返回 0（无需裁剪） */
    leftCutX: function () {
      var lim = this.limitIndex();
      if (lim <= 0) return 0;
      var x = this.x(lim) - this.cw / 2;
      return x > this.plot.x ? x : 0;
    },

    /* 统一的范围约束（所有平移 / 缩放 / 跟随 / 定位的唯一出口）
     * hard = true  ：用户主动操作（拖动平移、滚轮缩放）——不得越过 offset 下限（limitCenterFloor）；
     * hard = false ：跟随 / 回放定位——只保证不越过数据两端，允许视口停在更靠右的位置
     *                （左侧自然留白，画布由 firstVisibleIndex / leftCutX 保证不画出
     *                被限制的更早 K 线），**绝不把视口往右推**。
     * 2026-09-19 修正：原先一律用 minOff = lim - 留白 硬推视口，跟随锚点（最新 K 线固定在
     *   82% 处）会被边界顶掉；当可看跨度小于一屏时（高周期、缩小后），前沿会被压到画布
     *   最左侧，右侧整片空白 —— 看起来就是「已播放的 K 线被清除」。现在限制只拦「继续
     *   向左拖/缩」，不再参与跟随定位。
     * 2026-09-21 修正：下限从「最早那根停在左缘 48px」放宽到「停在绘图区正中」——
     *   用户可以把最左侧那根 K 线拖到图表中间（见 limitCenterFloor）。
     * before：本次用户操作前的 offset（hard 模式下，「本来就在下限左侧」时不强行拉回）。 */
    clampOffset: function (hard, before) {
      var vc = this.visibleCount();
      var maxOff = Math.max(0, this.maxIndex - 1);
      var want = this.offset;
      var minOff = -vc * 0.7;                  // 数据开头允许左侧留白
      var floor = this.limitCenterFloor();
      if (floor != null) {
        var b = hard ? Math.min(floor, before == null ? want : before) : Math.min(floor, want);
        if (b > minOff) minOff = b;
      }
      this.offset = clamp(want, minOff, maxOff + 1);
      this.leftLimited = floor != null && this.offset <= floor + 1e-9;   // 视口已顶到（或越过）下限
    },
    panBy: function (dx) {
      var before = this.offset;
      this.offset -= dx / this.cw;
      this.clampOffset(true, before);          // 用户拖动：左边界硬拦（不把视口往右推）
    },
    zoomAt: function (x, factor) {
      var before = this.offset;
      var idx = this.idxAt(x);
      this.cw = clamp(this.cw * factor, 0.4, 90);
      this.offset = idx - (x - this.plot.x) / this.cw;
      this.clampOffset(true, before);          // 用户缩放：左边界硬拦（同样不往右推视口）
    },
    scrollToIndex: function (i, rightFrac) {
      var vc = this.visibleCount();
      this.offset = i - vc * (1 - (rightFrac == null ? 0.15 : rightFrac));
      this.clampOffset();
    },
    fitRange: function (count) {
      this.cw = clamp(this.plot.w / Math.max(1, count), 0.4, 90);
      this.scrollToIndex(this.maxIndex, 0.12);
    },

    /* ---------------- 指标：EMA 均线 ----------------
     * 周期由 this.emaLen 决定（默认 20，可在顶栏「指标」面板里改）。
     * 前 p−1 根没有值（null），首值用前 p 根的简单平均做种子，其后按标准 EMA 递推。 */
    _computeEMA: function (period) {
      var p = Math.max(2, Math.round(period || this.emaLen || 20));
      var ema = new Array(this.data.length);
      if (!this.data.length) { this.ema = ema; return; }
      var mult = 2 / (p + 1);
      var sum = 0;
      for (var i = 0; i < this.data.length; i++) {
        if (i < p - 1) { ema[i] = null; sum += this.data[i].c; }
        else if (i === p - 1) { sum += this.data[i].c; ema[i] = sum / p; }
        else { ema[i] = (this.data[i].c - ema[i - 1]) * mult + ema[i - 1]; }
      }
      this.ema = ema;
    },

    /* EMA 参数 / 颜色（顶栏「指标」面板调用）：改周期会重算曲线，改颜色只影响渲染。
     * 与 setRSI 同一口径 —— 非法值一律忽略，不抛错、不写脏数据。 */
    setEMA: function (opt) {
      if (!opt) return;
      if (opt.show != null) this.showEMA = !!opt.show;
      if (opt.len != null && isFinite(opt.len)) {
        var L = clamp(Math.round(opt.len), 2, 200);
        if (L !== this.emaLen) { this.emaLen = L; this._computeEMA(L); }
      }
      if (typeof opt.color === 'string' && opt.color) this.emaColor = opt.color;
    },

    /* ---------------- 指标：RSI（TradingView 同款口径） ----------------
     * 算法 = Wilder 平滑（即 Pine 里的 ta.rsi）：
     *   涨跌幅 gain = max(Δc,0) / loss = max(-Δc,0)；
     *   前 p 个变化量取**简单平均**（这就是 TradingView 的首值位置：第 p+1 根才出第一个 RSI），
     *   之后每个变化量按 RMA 递推：avg = (avg×(p−1) + x) / p；
     *   RSI = 100 − 100/(1 + avgGain/avgLoss)。
     * 注意：这不是「简单移动平均的 RS」—— 两者在真实行情上能差好几个点，
     *   换成简单平均就会与 TradingView 的读数对不上（回归里专门盯着这条）。
     * 只用到收盘价（source = close，与面板上标的一致）。 */
    _computeRSI: function (len) {
      var p = Math.max(2, Math.round(len || this.rsiLen || 14));
      var n = this.data.length;
      var out = new Array(n);
      var i;
      for (i = 0; i < n; i++) out[i] = null;
      if (n <= p) { this.rsi = out; this._computeRSISig(this.rsiSigLen); return; }
      var avgG = 0, avgL = 0;
      for (i = 1; i < n; i++) {
        var ch = this.data[i].c - this.data[i - 1].c;
        var g = ch > 0 ? ch : 0;
        var l = ch < 0 ? -ch : 0;
        if (i <= p) {
          avgG += g / p; avgL += l / p;
          if (i === p) out[i] = rsiOf(avgG, avgL);      // 第一个有效值
        } else {
          avgG = (avgG * (p - 1) + g) / p;
          avgL = (avgL * (p - 1) + l) / p;
          out[i] = rsiOf(avgG, avgL);
        }
      }
      this.rsi = out;
      this._computeRSISig(this.rsiSigLen);
    },

    /* ---------------- 指标：RSI 信号线 ----------------
     * 信号线 = RSI 的**简单移动平均**（SMA），与主线一起画成「两根线」，
     * 交叉用来过滤 RSI 的毛刺（这也是各平台「RSI + MA」脚本的通行口径）。
     * 取值区间仍是 0~100，跟随主线的满量程坐标，不需要额外刻度。
     * 首值落在「第 p+1 ≤ i ≤ p+k 根」——即主线出第一个值的 k 根之后。 */
    _computeRSISig: function (k) {
      k = Math.max(2, Math.round(k || this.rsiSigLen || 14));
      var src = this.rsi || [];
      var n = src.length;
      var out = new Array(n);
      var i;
      for (i = 0; i < n; i++) out[i] = null;
      var first = -1;
      for (i = 0; i < n; i++) { if (src[i] != null && isFinite(src[i])) { first = i; break; } }
      if (first < 0) { this.rsiSig = out; return; }
      var sum = 0;
      for (i = first; i < n; i++) {
        sum += src[i];
        if (i - first + 1 > k) sum -= src[i - k];       // 滑出窗口最旧的一个
        if (i - first + 1 >= k) out[i] = sum / k;
      }
      this.rsiSig = out;
    },

    /* RSI 参数 / 颜色（设置面板调用）：改周期会重算曲线，改颜色只影响渲染。
     * 所有数值都做边界钳制（周期 2~200、上下轨 1~99），非法输入一律忽略而不是写坏状态。 */
    setRSI: function (opt) {
      if (!opt) return;
      if (opt.show != null) this.showRSI = !!opt.show;
      if (opt.len != null && isFinite(opt.len)) {
        var L = Math.max(2, Math.min(200, Math.round(opt.len)));
        if (L !== this.rsiLen) { this.rsiLen = L; this._computeRSI(L); }
      }
      if (opt.upper != null && isFinite(opt.upper)) this.rsiUpper = clamp(Math.round(opt.upper), 1, 99);
      if (opt.lower != null && isFinite(opt.lower)) this.rsiLower = clamp(Math.round(opt.lower), 1, 99);
      if (opt.color) this.rsiColor = opt.color;
      if (opt.upColor) this.rsiUpColor = opt.upColor;
      if (opt.downColor) this.rsiDownColor = opt.downColor;
      if (opt.sigShow != null) this.showRSISig = !!opt.sigShow;
      if (opt.sigLen != null && isFinite(opt.sigLen)) {
        var K = Math.max(2, Math.min(200, Math.round(opt.sigLen)));
        if (K !== this.rsiSigLen) { this.rsiSigLen = K; this._computeRSISig(K); }
      }
      if (opt.sigColor) this.rsiSigColor = opt.sigColor;
      if (opt.zoneShow != null) this.showRSIZone = !!opt.zoneShow;
      if (opt.zoneUpColor) this.rsiZoneUpColor = opt.zoneUpColor;
      if (opt.zoneDnColor) this.rsiZoneDnColor = opt.zoneDnColor;
      /* 副图高度比例（拖拽分隔条 / 读存档时写入）：钳制在 [MIN, MAX]，
       * 非数字一律忽略 —— 和其余字段同一口径，坏值不会把副图弄成负高或占满整屏。 */
      if (opt.paneRatio != null && isFinite(opt.paneRatio)) {
        this.rsiPaneRatio = clamp(opt.paneRatio, this.RSI_PANE_RATIO_MIN, this.RSI_PANE_RATIO_MAX);
      }
    },

    /* ---------------- 指标：MACD（Pine `ta.macd` 同款口径，2026-10-11） ----------------
     *   DIF = EMA(close, fast) − EMA(close, slow)
     *   DEA = EMA(DIF, signal)
     *   柱  = DIF − DEA        ★ **不乘 2** —— TradingView 的 histogram 就是这个差值；
     *                           国内不少软件乘 2，这里跟 TradingView 对齐。
     * 首值位置：DIF 从第 slow 根起（EMA 要先攒够 slow 个数），DEA 再往后 signal−1 根。 */
    /* 通用 EMA：跳过前导 null，种子用「前 p 个有效值的简单平均」，其后按 alpha = 2/(p+1) 递推
     * —— 与 _computeEMA、与 TradingView 的 ta.ema 都是同一口径。 */
    _emaOver: function (src, p) {
      p = Math.max(1, Math.round(p || 1));
      var n = src.length, out = new Array(n), i;
      for (i = 0; i < n; i++) out[i] = null;
      var first = -1;
      for (i = 0; i < n; i++) { if (src[i] != null && isFinite(src[i])) { first = i; break; } }
      if (first < 0) return out;
      var mult = 2 / (p + 1), sum = 0;
      for (i = first; i < n; i++) {
        var k = i - first;
        if (k < p - 1) { sum += src[i]; out[i] = null; }
        else if (k === p - 1) { sum += src[i]; out[i] = sum / p; }
        else out[i] = (src[i] - out[i - 1]) * mult + out[i - 1];
      }
      return out;
    },
    _computeMACD: function () {
      var n = this.data.length, close = new Array(n), i;
      for (i = 0; i < n; i++) close[i] = this.data[i].c;
      var fast = this._emaOver(close, this.macdFast);
      var slow = this._emaOver(close, this.macdSlow);
      var dif = new Array(n), hist = new Array(n);
      for (i = 0; i < n; i++) {
        dif[i] = (fast[i] != null && slow[i] != null && isFinite(fast[i]) && isFinite(slow[i]))
          ? fast[i] - slow[i] : null;
      }
      var dea = this._emaOver(dif, this.macdSig);
      for (i = 0; i < n; i++) {
        hist[i] = (dif[i] != null && dea[i] != null && isFinite(dea[i])) ? dif[i] - dea[i] : null;
      }
      this.macdDif = dif; this.macdDea = dea; this.macdHist = hist;
    },

    /* MACD 参数 / 颜色（设置面板调用）：改周期会重算，改颜色只影响渲染。
     * ★ 快线周期必须**严格小于**慢线周期 —— 相等或倒挂的话 DIF 恒为 0，整块副图退化成一条直线。
     *   所以慢线的下限不是 3，而是「快线 + 1」；反过来把快线调大时，慢线也跟着被顶上去。 */
    setMACD: function (opt) {
      if (!opt) return;
      var recompute = false;
      if (opt.show != null) this.showMACD = !!opt.show;
      if (opt.fast != null && isFinite(opt.fast)) {
        var F = clamp(Math.round(opt.fast), 2, 200);
        if (F !== this.macdFast) { this.macdFast = F; recompute = true; }
      }
      if (opt.slow != null && isFinite(opt.slow)) {
        var S = clamp(Math.round(opt.slow), this.macdFast + 1, 400);
        if (S !== this.macdSlow) { this.macdSlow = S; recompute = true; }
      }
      if (this.macdSlow <= this.macdFast) { this.macdSlow = this.macdFast + 1; recompute = true; }
      if (opt.sig != null && isFinite(opt.sig)) {
        var K = clamp(Math.round(opt.sig), 2, 200);
        if (K !== this.macdSig) { this.macdSig = K; recompute = true; }
      }
      if (opt.difColor) this.macdDifColor = opt.difColor;
      if (opt.deaColor) this.macdDeaColor = opt.deaColor;
      if (opt.upColor) this.macdUpColor = opt.upColor;
      if (opt.dnColor) this.macdDnColor = opt.dnColor;
      if (recompute) this._computeMACD();
    },

    /* ---------------- 交易日分割线（跳空分日，2026-09-19） ----------------
     * 日界 = K 线「交易日序号 d」发生变化的位置。d / ds 由 DataUtil.markSessions 按**跳空时刻**
     * 写入（不再是本地 00:00），所以分割线恰好落在跳空发生的那根 K 线左沿，并在时间轴标出日期。
     * 没有 d 的数据（例如合成示例）退回旧的「自然日」口径。 */
    _daySeparators: function (pl, pp) {
      if (this.interval >= 86400000 || this.data.length < 2) return;
      /* 竖线只画在**价格区**（开了 RSI 副图后 pl.h 含副图，直接铺到底会横穿 RSI 曲线）；
       * 日期文字仍标在整块绘图区的底部（时间轴上方），所以下面那段裁剪仍用 pl。 */
      pp = pp || pl;
      var ctx = this.ctx;
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      var prev = null, labels = [];
      ctx.save();
      ctx.beginPath();
      ctx.rect(pp.x, pp.y, pp.w, pp.h);
      ctx.clip();
      ctx.strokeStyle = 'rgba(120,123,134,0.42)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      for (var i = i0; i <= i1; i++) {
        var b = this.data[i];
        if (!b) continue;
        var key = (b.d != null) ? b.d : fmtDay(b.t);
        if (prev != null && key !== prev) {
          var x = Math.round(this.x(i) - this.cw / 2) + 0.5;
          if (x >= pp.x && x <= pp.x + pp.w) {
            ctx.beginPath();
            ctx.moveTo(x, pp.y); ctx.lineTo(x, pp.y + pp.h);
            ctx.stroke();
            labels.push({ x: x, t: (b.ds != null ? b.ds : b.t) });
          }
        }
        prev = key;
      }
      ctx.restore();

      /* 日期标注：在每个交易日的第一根（= 跳空处）标出该交易日日期；
       * 位置记在 this._dayLabelX 上，供时间网格避让，避免两行文字叠在一起。 */
      this._dayLabelX = [];
      if (!labels.length) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(pl.x, pl.y, pl.w, pl.h + 20);
      ctx.clip();
      ctx.textAlign = 'center';
      ctx.fillStyle = C.axisText;
      var lastX = -1e9;
      for (var k = 0; k < labels.length; k++) {
        var L = labels[k];
        if (L.x - lastX < 40) continue;              // 太密就不标，宁可少标也不糊成一片
        ctx.fillText(fmtMD(L.t), L.x, pl.y + pl.h + 12);
        this._dayLabelX.push(L.x);
        lastX = L.x;
      }
      ctx.restore();
      ctx.textAlign = 'left';
    },

    /* ---------------- EMA 均线渲染 ---------------- */
    _emaLine: function (pp) {
      if (!this.showEMA || !this.ema || this.ema.length < this.emaLen) return;
      var ctx = this.ctx;
      ctx.save();
      ctx.beginPath();
      ctx.rect(pp.x, pp.y, pp.w, pp.h);
      ctx.clip();
      ctx.strokeStyle = this.emaColor || '#ffd700';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([]);
      var started = false;
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      for (var i = i0; i <= i1; i++) {
        var v = this.ema[i];
        if (v == null || !isFinite(v)) continue;
        var x = this.x(i), y = this.y(v);
        if (!started) { ctx.beginPath(); ctx.moveTo(x, y); started = true; }
        else ctx.lineTo(x, y);
      }
      if (started) ctx.stroke();
      ctx.restore();
    },

    /* ---------------- RSI 副图渲染（TradingView 同款观感） ----------------
     * 自上而下：超买/超卖着色 → 参考线（上轨 / 中轨 50 / 下轨）→ RSI 曲线与信号线
     *          → 与主图之间的分隔线 → 左上角指标名「RSI 14 close」。
     * 三条参考线里只有上轨与下轨有独立色槽，中轨 50 跟随下轨色、半透明虚线。 */
    _rsiView: function (pl) {
      var rp = this.rsiPane;
      if (!rp) return;
      var ctx = this.ctx;
      var vUp = clamp(this.rsiUpper, 1, 99), vDn = clamp(this.rsiLower, 1, 99);
      var colUp = this.rsiUpColor || '#787b86';
      var colDn = this.rsiDownColor || '#787b86';
      var colLine = this.rsiColor || '#7e57c2';
      var colSig = this.rsiSigColor || '#ff9800';
      var self = this;
      function hline(v, col, dash, alpha) {
        var y = Math.round(self.rsiY(v)) + 0.5;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        ctx.setLineDash(dash);
        ctx.beginPath();
        ctx.moveTo(rp.x, y);
        ctx.lineTo(rp.x + rp.w, y);
        ctx.stroke();
        ctx.restore();
      }

      /* 超买 / 超卖区着色（2026-10-10 追加）：曲线**穿出轨道**的那一段与轨道围成的区域填色。
       *   · 只填「越界段」而不是整条横带 —— 没有越界就不落笔，超买/超卖是一眼可辨的**信号**；
       *   · 越界段两端精确落在「曲线与轨道的交点」上（线性插值），不会切出直角缺口；
       *   · 数据断点（null）处自动收口，不会跨断点连出一大片。
       * 调用点必须在参考线之前 —— 填充是背景层，70/30 虚线要压在它上面才看得清。 */
      var zone = function (series, thr, above, color) {
        if (!series || !series.length) return;
        var i0 = self.firstVisibleIndex();
        var i1 = Math.min(self.maxIndex, Math.ceil(self.offset + self.visibleCount()));
        var yT = self.rsiY(thr);
        var pts = [], prev = null;
        var flush = function () {
          if (pts.length) {
            ctx.beginPath();
            ctx.moveTo(pts[0].x, yT);
            for (var j = 0; j < pts.length; j++) ctx.lineTo(pts[j].x, pts[j].y);
            ctx.lineTo(pts[pts.length - 1].x, yT);
            ctx.closePath();
            ctx.fillStyle = color;
            ctx.fill();
          }
          pts = [];
        };
        ctx.save();
        for (var i = i0; i <= i1; i++) {
          var v = series[i];
          if (v == null || !isFinite(v)) { flush(); prev = null; continue; }
          var x = self.x(i), y = self.rsiY(v);
          var now = above ? v > thr : v < thr;
          var was = prev ? (above ? prev.v > thr : prev.v < thr) : null;
          if (now) {
            if (was === false) {                       // 自外侧穿入 —— 从交点起笔
              var t = (thr - prev.v) / (v - prev.v);
              pts.push({ x: prev.x + (x - prev.x) * t, y: yT });
            }
            pts.push({ x: x, y: y });
          } else if (was === true) {                   // 自内侧穿出 —— 先补交点再收口
            var t2 = (thr - prev.v) / (v - prev.v);
            pts.push({ x: prev.x + (x - prev.x) * t2, y: yT });
            flush();
          }
          prev = { x: x, y: y, v: v };
        }
        flush();
        ctx.restore();
      };

      /* 1) 参考线与曲线都裁在副图矩形内 */
      ctx.save();
      ctx.beginPath();
      ctx.rect(rp.x, rp.y, rp.w, rp.h);
      ctx.clip();
      if (this.showRSIZone) {
        zone(this.rsi, vUp, true, this.rsiZoneUpColor || 'rgba(227,77,89,0.55)');
        zone(this.rsi, vDn, false, this.rsiZoneDnColor || 'rgba(46,189,133,0.55)');
      }
      hline(50, colDn, [4, 4], 0.5);
      hline(vUp, colUp, [], 0.85);
      hline(vDn, colDn, [], 0.85);
      if (this.rsi && this.rsi.length) {
        /* 先信号线（下层）后主线（上层）：交叉处主线保持清晰、不被盖住 */
        if (this.showRSISig) this._paneLine(this.rsiSig, colSig, 1.2, function (v) { return self.rsiY(v); });
        this._paneLine(this.rsi, colLine, 1.4, function (v) { return self.rsiY(v); });
      }
      ctx.restore();

      /* 2) 与上方窗格之间的分隔线（画在两块之间的留缝正中） */
      this._paneDivider(rp, rp.y - this.RSI_PANE_GAP / 2);

      /* 3) 左上角指标名。
       * ★ 右侧不再标任何数值（2026-10-10 需求）：副图右边既没有 70 / 50 / 30 刻度，
       *   也没有最新值的着色标签 —— 副图里只有曲线与轨道本身，右侧干干净净。
       *   主图价格轴的右侧刻度不受影响。 */
      ctx.save();
      ctx.textAlign = 'left';
      ctx.fillStyle = colLine;
      var legend = 'RSI ' + this.rsiLen + ' close';
      ctx.fillText(legend, rp.x + 8, rp.y + 10);
      if (this.showRSISig) {                    // 信号线开着就并排写出它的说明，各用自己的线色
        ctx.fillStyle = colSig;
        ctx.fillText('MA ' + this.rsiSigLen, rp.x + 8 + ctx.measureText(legend).width + 10, rp.y + 10);
      }
      ctx.restore();
    },

    /* 窗格之间的分隔线（主图↔RSI、RSI↔MACD 共用）：
     * 画在留缝正中，用独立的 paneDivider 色槽、**不走 C.axis**（后者与底色糊成一片）。
     * +0.5 对齐像素中心，1px 的线才不会被抗锯齿糊成两像素灰边。 */
    _paneDivider: function (box, y) {
      var ctx = this.ctx;
      ctx.save();
      ctx.strokeStyle = C.paneDivider;
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      var gy = Math.round(y) + 0.5;
      ctx.beginPath();
      ctx.moveTo(box.x - 0.5, gy);
      ctx.lineTo(box.x + box.w + 0.5, gy);
      ctx.stroke();
      ctx.restore();
    },

    /* ---------------- MACD 副图渲染（2026-10-11） ----------------
     * 自下而上：柱状（DIF − DEA，正值红 / 负值绿）→ 零轴虚线 → DEA 线 → DIF 线
     *          → 与上方窗格的分隔线 → 左上角图例「MACD 12 26 9」+ DEA。 */
    _macdView: function (pl) {
      var mp = this.macdPane;
      if (!mp) return;
      var ctx = this.ctx;
      var colDif = this.macdDifColor || '#42a5f5';
      var colDea = this.macdDeaColor || '#ffa726';
      var colUp = this.macdUpColor || '#e34d59';
      var colDn = this.macdDnColor || '#2ebd85';
      var self = this;
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      var yZero = Math.round(this.macdY(0)) + 0.5;

      ctx.save();
      ctx.beginPath();
      ctx.rect(mp.x, mp.y, mp.w, mp.h);
      ctx.clip();

      /* 1) 柱状：从零轴画到柱值，正值红、负值绿（沿用涨红跌绿的口径）。
       *    宽度跟着 K 线宽度走但留出间隙，密集时不至于连成一整片色块。 */
      var bw = Math.max(1, Math.round(Math.min(this.cw * 0.6, 6)));
      for (var i = i0; i <= i1; i++) {
        var h = this.macdHist[i];
        if (h == null || !isFinite(h)) continue;
        var yv = this.macdY(h);
        var top = Math.round(Math.min(yv, yZero));
        var bot = Math.round(Math.max(yv, yZero));
        ctx.fillStyle = h >= 0 ? colUp : colDn;
        ctx.fillRect(Math.round(this.x(i) - bw / 2), top, bw, Math.max(1, bot - top));
      }

      /* 2) 零轴：MACD 的基准线，压在柱状之上才看得清 */
      ctx.strokeStyle = C.axisText;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(mp.x, yZero);
      ctx.lineTo(mp.x + mp.w, yZero);
      ctx.stroke();
      ctx.globalAlpha = 1;

      /* 3) 先 DEA（下层）后 DIF（上层）：交叉处 DIF 保持清晰，与 RSI 主/副线同一套层序 */
      this._paneLine(this.macdDea, colDea, 1.2, function (v) { return self.macdY(v); });
      this._paneLine(this.macdDif, colDif, 1.4, function (v) { return self.macdY(v); });
      ctx.restore();

      /* 4) 与**上方窗格**的分隔线：上面是 RSI 就走副图区内部的窄缝，
       *    RSI 没开（MACD 独占副图区）时走主图那条宽缝。 */
      var gapUp = (this.showRSI && this.rsiPane) ? this.MACD_PANE_GAP : this.RSI_PANE_GAP;
      this._paneDivider(mp, mp.y - gapUp / 2);

      /* 5) 左上角图例 —— 右侧与 RSI 副图同一口径：不标任何数值 */
      ctx.save();
      ctx.textAlign = 'left';
      ctx.fillStyle = colDif;
      var legend = 'MACD ' + this.macdFast + ' ' + this.macdSlow + ' ' + this.macdSig;
      ctx.fillText(legend, mp.x + 8, mp.y + 10);
      ctx.fillStyle = colDea;
      ctx.fillText('DEA ' + this.macdSig, mp.x + 8 + ctx.measureText(legend).width + 10, mp.y + 10);
      ctx.restore();
    },

    barAt: function (x) {
      var i = Math.round(this.idxAt(x));
      var f = this.firstVisibleIndex();
      if (i < f) i = f;                        // 左侧留白区归到最早可看的那根，不暴露更早的 K 线
      if (i > this.maxIndex) return -1;
      return i;
    },

    /* ---------------- 渲染 ---------------- */
    render: function () {
      var ctx = this.ctx;
      /* 浏览器缩放（Ctrl + 加减）会改 devicePixelRatio，而画布只在 resize 时重建过尺寸；
       * 两边对不上时画布被 CSS 拉伸，整屏就发虚。这里补一道守卫，代价只是一次数值比较。 */
      if (Math.abs((window.devicePixelRatio || 1) - this.dpr) > 1e-6) this.resize();
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, this.w, this.h);
      ctx.fillStyle = C.bg;
      ctx.fillRect(0, 0, this.w, this.h);
      ctx.font = '11px ' + FONT;
      ctx.textBaseline = 'middle';

      if (!this.data.length || this.maxIndex < 0) { this._empty(); return; }

      var pr = this.priceRange();
      this._minP = pr[0]; this._maxP = pr[1];

      var pl = this.plot, pp = this.pricePane;

      this._daySeparators(pl, pp);   // 先定交易日分割线与日期标注，时间刻度随后避让
      this._timeGrid(pl);
      this._priceGrid(pp);
      /* 左侧留白：顶到可看边界时，边界左侧一律不画行情内容（K 线 / EMA / 持仓浮盈 / 画线），
       * 只保留坐标刻度，视觉上是一段干净的空白（不贴左缘）。 */
      var cut = this.leftCutX();
      if (cut > 0) { ctx.save(); ctx.beginPath(); ctx.rect(cut, 0, this.w - cut, this.h); ctx.clip(); }
      this._candles(pp);
      this._emaLine(pp);
      if (this.overlaysRender) this.overlaysRender(ctx, this);
      if (this.drawingsRender) this.drawingsRender(ctx, this);
      /* RSI 副图同样受「左侧留白不画行情」约束，所以放在同一处裁剪内 */
      this._rsiView(pl);
      this._macdView(pl);
      if (cut > 0) ctx.restore();
      this._nowLine(pl);
      if (this.mouse) this._crosshair(pl);
      /* 外框（左 / 下那一圈 1px 实线）已按需求撤掉（2026-10-19）：没有边框托底，画面更透气 */
    },

    _empty: function () {
      var ctx = this.ctx;
      ctx.fillStyle = C.axisText;
      ctx.font = '13px ' + FONT;
      ctx.textAlign = 'center';
      ctx.fillText('导入 CSV 或点击「示例数据」开始复盘', this.w / 2, this.h / 2);
      ctx.textAlign = 'left';
    },

    _priceGrid: function (pl) {
      var ctx = this.ctx;
      var rng = this._maxP - this._minP;
      var step = niceStep(rng, Math.max(3, Math.floor(pl.h / 46)));
      var start = Math.ceil(this._minP / step) * step;
      var d = this.priceDigits;
      ctx.textAlign = 'left';
      /* 只出右侧价格刻度，横向网格线已按需求撤掉（2026-10-19）：
       * 满屏网格会把 K 线压得嘈杂，去掉后图形自己说话、画面也干净。 */
      ctx.fillStyle = C.axisText;
      for (var p = start; p <= this._maxP; p += step) {
        var y = this.y(p);
        if (y < pl.y || y > pl.y + pl.h) continue;
        ctx.fillText(p.toFixed(d), pl.x + pl.w + 7, y);
      }
    },

    _fmtTime: function (t) {
      var d = new Date(t);
      if (this.interval < 86400000) {
        return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      }
      return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    },

    _timeGrid: function (pl) {
      var ctx = this.ctx;
      var vc = this.visibleCount();
      var step = niceIndexStep(Math.max(1, Math.ceil(64 / this.cw)));
      var first = Math.ceil(this.offset / step) * step;
      var dayLbl = this._dayLabelX || [];      // 交易日日期标注的位置，避让不入画
      ctx.textAlign = 'center';
      ctx.fillStyle = C.axisText;
      /* 纵向网格线同样撤掉（2026-10-19），只留时间刻度文字；
       * 交易日分割线不在此处，由 _daySeparators 单独负责。 */
      for (var i = first; i <= this.offset + vc; i += step) {
        if (i < this.firstVisibleIndex() || i > this.maxIndex) continue;   // 左侧留白区内不画时间刻度
        var x = this.x(i);
        if (x < pl.x || x > pl.x + pl.w) continue;
        var hit = false;
        for (var q = 0; q < dayLbl.length; q++) if (Math.abs(dayLbl[q] - x) < 34) { hit = true; break; }
        if (hit) continue;                      // 让日期标注独占该处，避免两行字重叠
        ctx.fillText(this._fmtTime(this.data[i].t), x, pl.y + pl.h + 12);
      }
      ctx.textAlign = 'left';
    },

    /* 蜡烛：整根按设备像素网格绘制（见文件头的 devEdge / devCount / devLineAt）。
     * 柱宽 = 格宽 × 0.68 再取整到物理像素 —— 浮点柱宽会被抗锯齿摊到两格上，
     * 一屏几十根叠起来就是那层「灰雾」，缩小后最明显。
     * 边框不再用 strokeRect：它以路径为中心、向柱外各扩半个线宽，柱子整体变胖、
     * 间距被吃掉，这正是「边框太粗」。改成「先铺整块边框色，再内缩 1 个物理像素铺实体色」，
     * dpr=2 时那圈边只有 0.5 个 CSS px，是真正的细线。 */
    _candles: function (pp) {
      var ctx = this.ctx;
      var d = this.dpr || 1;
      var px = 1 / d;                                   // 1 个物理像素 = 多少 CSS px
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      var bwDev = devCount(this.cw * 0.68, d);
      for (var i = i0; i <= i1; i++) {
        var b = this.data[i];
        if (!b) continue;
        var up = b.c >= b.o;
        /* 三个色槽各管一段：实体填充 / 边框 / 影线互不牵连 */
        var bodyCol = up ? C.up : C.down;
        var bordCol = up ? C.borderUp : C.borderDown;
        var wickCol = up ? C.wickUp : C.wickDown;
        var yo = this.y(b.o), yc = this.y(b.c);
        var yh = this.y(b.h), yl = this.y(b.l);

        // 影线：1 个物理像素宽，居中在设备像素格心上，上下端同样吸到整格
        ctx.lineWidth = px;
        ctx.strokeStyle = wickCol;
        ctx.beginPath();
        var xw = devLineAt(this.x(i), d);
        ctx.moveTo(xw, devEdge(yh, d));
        ctx.lineTo(xw, devEdge(yl, d));
        ctx.stroke();

        // 实体：左右按整格数居中，上下吸到整格，最矮也留 1 个物理像素
        var leftDev = Math.round(this.x(i) * d - bwDev / 2);
        var topDev = Math.round(Math.min(yo, yc) * d);
        var botDev = Math.round(Math.max(yo, yc) * d);
        if (botDev - topDev < 1) botDev = topDev + 1;
        var hDev = botDev - topDev;
        var left = leftDev * px, top = topDev * px;
        var wCss = bwDev * px, hCss = hDev * px;

        /* 边框色与实体色相同（默认就是如此）时不内缩，省下整整一层填充；
         * 柱子窄到 3 个物理像素以下、或扁成 3 个以下时也不内缩 —— 那点地方套框只会糊成一坨。 */
        if (bordCol !== bodyCol && bwDev >= 3 && hDev >= 3) {
          ctx.fillStyle = bordCol;
          ctx.fillRect(left, top, wCss, hCss);
          ctx.fillStyle = bodyCol;
          ctx.fillRect(left + px, top + px, (bwDev - 2) * px, (hDev - 2) * px);
        } else {
          ctx.fillStyle = bodyCol;
          ctx.fillRect(left, top, wCss, hCss);
        }
      }
    },

    /* 当前回放位置：最新价标签（不绘制竖直虚线） */
    _nowLine: function (pl) {
      var ctx = this.ctx;
      var b = this.data[this.maxIndex];
      if (!b) return;
      var col = b.c >= b.o ? C.up : C.down;
      var y = this.y(b.c);
      // 最新价标签
      ctx.save();
      ctx.fillStyle = col;
      var label = b.c.toFixed(this.priceDigits);
      var tw = ctx.measureText(label).width + 10;
      ctx.fillRect(pl.x + pl.w + 2, y - 9, tw, 18);
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'left';
      ctx.fillText(label, pl.x + pl.w + 7, y + 1);
      ctx.restore();
    },

    _crosshair: function (pl) {
      var ctx = this.ctx;
      var m = this.mouse;
      if (m.x < pl.x || m.x > pl.x + pl.w || m.y < pl.y || m.y > pl.y + pl.h) return;
      ctx.save();
      ctx.strokeStyle = C.cross;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      var x = Math.round(m.x) + 0.5, y = Math.round(m.y) + 0.5;
      ctx.beginPath(); ctx.moveTo(pl.x, y); ctx.lineTo(pl.x + pl.w, y); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x, pl.y); ctx.lineTo(x, pl.y + pl.h); ctx.stroke();
      ctx.restore();

      /* 数值标签：鼠标落在副图里时改显该处的指标读数（底色跟随对应线色）——
       * MACD 副图显示 DIF，RSI 副图显示 RSI，主图仍是价格。
       * 这三条都只是**悬停读数**，不是常驻刻度：副图右侧的静态数值已按需求去掉。 */
      var mp = this.macdPane, rp = this.rsiPane;
      var inMacd = !!(mp && m.y >= mp.y);
      var inRsi = !inMacd && !!(rp && m.y >= rp.y - this.RSI_PANE_GAP / 2);
      var lp, labBg;
      if (inMacd) { lp = this.macdAt(m.y).toFixed(4); labBg = this.macdDifColor || '#42a5f5'; }
      else if (inRsi) { lp = this.rsiAt(m.y).toFixed(2); labBg = this.rsiColor || '#7e57c2'; }
      else { lp = this.priceAt(m.y).toFixed(this.priceDigits); labBg = C.labelBg; }
      ctx.fillStyle = labBg;
      var w = ctx.measureText(lp).width + 10;
      ctx.fillRect(pl.x + pl.w + 2, y - 9, w, 18);
      ctx.fillStyle = (inMacd || inRsi) ? '#fff' : C.labelText;
      ctx.textAlign = 'left';
      ctx.fillText(lp, pl.x + pl.w + 7, y + 1);

      // 时间标签
      var idx = this.barAt(m.x);
      if (idx >= 0) {
        var ts = this._fmtTime(this.data[idx].t);
        ctx.fillStyle = C.labelBg;
        var w2 = ctx.measureText(ts).width + 12;
        ctx.fillRect(x - w2 / 2, pl.y + pl.h + 3, w2, 16);
        ctx.fillStyle = C.labelText;
        ctx.textAlign = 'center';
        ctx.fillText(ts, x, pl.y + pl.h + 11.5);
        ctx.textAlign = 'left';
      }
    }
  };

  global.KLineChart = KLineChart;
  global.ChartConst = C;                       // 当前生效的调色板（会被用户配色改写）
  global.ChartPaletteDefaults = COLOR_DEFAULTS; // 配色默认值（「恢复默认」与存档兜底共用）
  global.ChartColorUtil = { normHex: normHex, luminance: luminance };
})(window);
