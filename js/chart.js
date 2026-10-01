/* =========================================================
 * chart.js —— Canvas K线图表引擎
 *  · 蜡烛图 + 成交量
 *  · 滚轮缩放 / 拖拽平移 / 十字光标
 *  · maxIndex 控制可见的最后一根 K 线（回放隐藏未来数据）
 *  · viewLimit 控制可见的最早一根 K 线（回放中禁止向左翻阅更早的历史）
 * ========================================================= */
(function (global) {
  'use strict';

  /* 配色（涨红跌绿）；深色 / 浅色两套，运行时可切换 */
  var PALETTES = {
    dark: {
      bg: '#131722',
      grid: '#1e222d',
      gridStrong: '#2a2e39',
      axis: '#2a2e39',
      axisText: '#787b86',
      text: '#d1d4dc',
      up: '#e34d59',      // 涨 红
      down: '#2ebd85',    // 跌 绿
      cross: '#758696',
      nowLine: '#4a4f5c',
      labelBg: '#363a45',
      labelText: '#d1d4dc',
      wickUp: '#e34d59',
      wickDown: '#2ebd85'
    }
    /* 主题切换（白天/黑夜）功能已移除，仅保留深色交易终端配色 */
  };
  var C = PALETTES.dark;
  var FONT = '-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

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
    this.showEMA = true;           // EMA20 默认开启
    this.emaColor = '#ffd700';        // EMA20 颜色（可自定义，默认金）
    this.ema = [];
    this.mouse = null;
    this.priceDigits = 2;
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
    /* ---- 回放可视范围限制（2026-09-18 需求；2026-09-19 修正锚点；2026-09-21 放宽为「多延伸一天」）----
     * 仅允许查看「回放起点所在交易日 + 前两个交易日」之后的 K 线，禁止翻阅更早的历史。
     * viewLimitMode 决定「往前多少」的算法：
     *   'prevDay'    —— 最早可看 = 锚点当天 00:00 再往前两天（字面语义，默认）
     *   'rolling24h' —— 最早可看 = 锚点时刻往前滚动 48 小时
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
  }

  KLineChart.prototype = {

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
      this._computeEMA(20);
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
      return { x: pl.x, y: pl.y, w: pl.w, h: Math.max(20, pl.h) };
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
     * 以「回放起点」（limitAnchor）为锚，往前最多**两天**（2026-09-21 由「一天」放宽）。
     * 返回 0 表示数据本身就还没到边界（不设限）。
     * 2026-09-19 起「一天」= **一个交易日**（跳空分日）：最早可看 = 锚点所在交易日的
     *   前一个交易日的起点（跳空时刻），而非「前一天 00:00」；
     *   现在是「前两个交易日」的起点。 */
    limitIndex: function () {
      if (!this.viewLimit) return 0;
      var ai = this.limitAnchor;
      if (ai == null || !isFinite(ai)) ai = this.maxIndex;      // 未指定锚点 → 退回当前回放点
      ai = clamp(Math.round(ai), 0, this.maxIndex);
      var cur = this.data[ai];
      if (!cur) return 0;
      if (this.viewLimitMode === 'rolling24h') {
        return this.indexOfTime(cur.t - 2 * 86400000);          // 滚动 48 小时
      }
      if (cur.d != null) {
        /* 跳空分日：锚点交易日 = cur.d，「回放当天 + 前两个交易日」= 它 + 前两个交易日 */
        var pd = cur.d - 2;
        return pd <= 0 ? 0 : this.indexAtDay(pd);
      }
      var d = new Date(cur.t);
      return this.indexOfTime(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - 2 * 86400000);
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
    /* 可查看范围的下限索引（无限制时为 0） */
    viewLimitIndex: function () { return this.limitIndex(); },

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

    /* ---------------- 指标：EMA20 ---------------- */
    _computeEMA: function (period) {
      var p = period || 20;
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

    /* ---------------- 交易日分割线（跳空分日，2026-09-19） ----------------
     * 日界 = K 线「交易日序号 d」发生变化的位置。d / ds 由 DataUtil.markSessions 按**跳空时刻**
     * 写入（不再是本地 00:00），所以分割线恰好落在跳空发生的那根 K 线左沿，并在时间轴标出日期。
     * 没有 d 的数据（例如合成示例）退回旧的「自然日」口径。 */
    _daySeparators: function (pl) {
      if (this.interval >= 86400000 || this.data.length < 2) return;
      var ctx = this.ctx;
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      var prev = null, labels = [];
      ctx.save();
      ctx.beginPath();
      ctx.rect(pl.x, pl.y, pl.w, pl.h);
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
          if (x >= pl.x && x <= pl.x + pl.w) {
            ctx.beginPath();
            ctx.moveTo(x, pl.y); ctx.lineTo(x, pl.y + pl.h);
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

    /* ---------------- EMA20 渲染 ---------------- */
    _emaLine: function (pp) {
      if (!this.showEMA || !this.ema || this.ema.length < 20) return;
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

      this._daySeparators(pl);      // 先定交易日分割线与日期标注，时间网格随后避让
      this._timeGrid(pl);
      this._priceGrid(pl);
      /* 左侧留白：顶到可看边界时，边界左侧一律不画行情内容（K 线 / EMA / 持仓浮盈 / 画线），
       * 只保留坐标网格与外框，视觉上是一段干净的空白（不贴左缘）。 */
      var cut = this.leftCutX();
      if (cut > 0) { ctx.save(); ctx.beginPath(); ctx.rect(cut, 0, this.w - cut, this.h); ctx.clip(); }
      this._candles(pp);
      this._emaLine(pp);
      if (this.overlaysRender) this.overlaysRender(ctx, this);
      if (this.drawingsRender) this.drawingsRender(ctx, this);
      if (cut > 0) ctx.restore();
      this._nowLine(pl);
      if (this.mouse) this._crosshair(pl);
      this._border(pl);
    },

    _empty: function () {
      var ctx = this.ctx;
      ctx.fillStyle = C.axisText;
      ctx.font = '13px ' + FONT;
      ctx.textAlign = 'center';
      ctx.fillText('导入 CSV 或点击「示例数据」开始复盘', this.w / 2, this.h / 2);
      ctx.textAlign = 'left';
    },

    _border: function (pl) {
      var ctx = this.ctx;
      ctx.strokeStyle = C.axis;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pl.x - 0.5, pl.y);
      ctx.lineTo(pl.x - 0.5, pl.y + pl.h + 0.5);
      ctx.lineTo(pl.x + pl.w + 0.5, pl.y + pl.h + 0.5);
      ctx.stroke();
    },

    _priceGrid: function (pl) {
      var ctx = this.ctx;
      var rng = this._maxP - this._minP;
      var step = niceStep(rng, Math.max(3, Math.floor(pl.h / 46)));
      var start = Math.ceil(this._minP / step) * step;
      var d = this.priceDigits;
      ctx.textAlign = 'left';
      for (var p = start; p <= this._maxP; p += step) {
        var y = Math.round(this.y(p)) + 0.5;
        if (y < pl.y || y > pl.y + pl.h) continue;
        ctx.strokeStyle = C.grid;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pl.x, y); ctx.lineTo(pl.x + pl.w, y);
        ctx.stroke();
        ctx.fillStyle = C.axisText;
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
    _fmtTimeShort: function (t) {
      var d = new Date(t);
      if (this.interval < 86400000) return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    },

    _timeGrid: function (pl) {
      var ctx = this.ctx;
      var vc = this.visibleCount();
      var step = niceIndexStep(Math.max(1, Math.ceil(64 / this.cw)));
      var first = Math.ceil(this.offset / step) * step;
      var dayLbl = this._dayLabelX || [];      // 交易日日期标注的位置，避让不入画
      ctx.textAlign = 'center';
      for (var i = first; i <= this.offset + vc; i += step) {
        if (i < this.firstVisibleIndex() || i > this.maxIndex) continue;   // 左侧留白区内不画时间网格
        var x = Math.round(this.x(i)) + 0.5;
        if (x < pl.x || x > pl.x + pl.w) continue;
        ctx.strokeStyle = C.grid;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, pl.y); ctx.lineTo(x, pl.y + pl.h);
        ctx.stroke();
        var hit = false;
        for (var q = 0; q < dayLbl.length; q++) if (Math.abs(dayLbl[q] - x) < 34) { hit = true; break; }
        if (hit) continue;                      // 让日期标注独占该处，避免两行字重叠
        ctx.fillStyle = C.axisText;
        ctx.fillText(this._fmtTime(this.data[i].t), x, pl.y + pl.h + 12);
      }
      ctx.textAlign = 'left';
    },

    _candles: function (pp) {
      var ctx = this.ctx;
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      var bw = Math.max(1, this.cw - Math.max(1, this.cw * 0.24));
      for (var i = i0; i <= i1; i++) {
        var b = this.data[i];
        if (!b) continue;
        var cx = this.x(i);
        var up = b.c >= b.o;
        var col = up ? C.up : C.down;
        var yo = this.y(b.o), yc = this.y(b.c);
        var yh = this.y(b.h), yl = this.y(b.l);
        ctx.strokeStyle = col;
        ctx.fillStyle = col;
        var xc = Math.round(cx) + 0.5;
        // 影线
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(xc, yh); ctx.lineTo(xc, yl);
        ctx.stroke();
        // 实体
        var top = Math.min(yo, yc);
        var hgt = Math.max(1, Math.abs(yc - yo));
        if (bw <= 2) {
          ctx.fillRect(Math.round(cx - bw / 2), Math.round(top), Math.max(1, Math.round(bw)), Math.max(1, Math.round(hgt)));
        } else {
          ctx.fillRect(cx - bw / 2, top, bw, hgt);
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

      // 价格标签
      var p = this.priceAt(m.y);
      var lp = p.toFixed(this.priceDigits);
      ctx.fillStyle = C.labelBg;
      var w = ctx.measureText(lp).width + 10;
      ctx.fillRect(pl.x + pl.w + 2, y - 9, w, 18);
      ctx.fillStyle = C.labelText;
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
  global.ChartConst = C;
})(window);
