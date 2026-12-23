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

  /* 回退竖线（G161）的固定色：不跟底色、不跟用户配色走 —— 它是「临时操作态」的标记。
   * ★ 2026-11-26 凭用户要求由琥珀 #ffb43c 改为**纯白**：回退态一律不带颜色倾向，
   *   白线是"中性标尺"，不会被误读成某种信号（琥珀在盘面上更像提示/警告色）。
   *   ★ 与后面的「回退态不出任何文字」是同一条口径：状态由线条本身表达，不再靠配色/文案提示。 */
  var REWIND_COLOR = '#ffffff';

  /* BOS / CHoCH（G224）：最多同时画的线数 / 标签数 = Pine 的 max_lines_count / max_labels_count。
   * ★ 基准是「可见右端」（突破根 ≤ min(maxIndex, bosLimit, 视野右沿) 的最后 BOS_MAX 条；
   *   G227 起不再用全局 maxIndex —— 显示全部档下那是数据末尾，跳到中段就一条都取不到），
   *   不是整份数据末尾那 500 条 —— 否则回放在数据中段时整段都看不见一条线。 */
  var BOS_MAX = 500;
  /* G228（2026-12-23）：BOS 结构线固定画虚线（[6,4] px，不随线宽缩放）；CHoCH 仍画实线。 */
  var BOS_DASH = [6, 4];

  /* 中性色两套：底色深 → 亮色网格；底色浅 → 深色网格（保证任何底色下刻度都读得出来） */
  var NEUTRAL_DARK = {
    grid: '#1e222d', gridStrong: '#2a2e39', axis: '#2a2e39',
    axisText: '#787b86', text: '#d1d4dc', cross: '#758696', nowLine: '#4a4f5c',
    labelBg: '#363a45', labelText: '#d1d4dc'
  };
  var NEUTRAL_LIGHT = {
    grid: '#e4e8ef', gridStrong: '#d2d8e2', axis: '#d2d8e2',
    axisText: '#5f6672', text: '#1f2430', cross: '#8a93a5', nowLine: '#b8bfcc',
    labelBg: '#e4e8ef', labelText: '#1f2430'
  };
  var NEUTRAL_KEYS = ['grid', 'gridStrong', 'axis', 'axisText', 'text',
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
  /* 星期（2026-12-02 用户要求：底部时间标签最前方带上周几）。
   * 口径与项目其它时间显示一致 —— 走 Date 的**本地**时间，不另做时区换算。 */
  var WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  function fmtWeek(t) { return WEEK[new Date(t).getDay()]; }

  function KLineChart(canvas) {
    this.c = canvas;
    this.ctx = canvas.getContext('2d');
    this.data = [];
    this.maxIndex = -1;          // 可见的最后一根K线索引
    /* 回退模式（G161，2026-11-26）：非 null 时在那一根 K 线中央画一条贯穿全高的竖线。
     * 由 app 写入（指针位置 → 显示索引）、离开回退模式时置回 null；
     * 图表这边只负责"把这一根指出来"，不参与任何回放定位。 */
    this.rewindIdx = null;
    this.offset = 0;             // 左边缘对应的K线索引（浮点）
    this.cw = 9;                 // 单根K线宽（px）
    this.pad = { l: 8, r: 74, t: 12, b: 24 };
    /* ---- EMA 均线（2026-11-13：支持多条 + 每条独立设置周期与级别）----
     * 每条 = { on, len, mul, color, vals, starts, ends }：
     *   on / len / color 与旧版单条时的三件套一致（开关 / 周期 2~200 / 颜色）；
     *   mul = 这条均线的**级别**（基础K线倍数，0 = 跟随图表当前周期）；
     *   vals + starts = 由 app 预先算好的「目标级别 EMA 序列」：starts[k] 是第 k 根目标级别
     *     K 线覆盖的第一根基K索引，vals[k] 是那根上的 EMA 值。渲染时按「本根显示K线的
     *     最后一根基K落在哪个目标桶」二分查表 —— 于是 1 分钟图上也能画出 5 分钟级别的
     *     EMA，值来自目标级别自己的收盘价序列，与图表周期互不干扰。
     * 第一条恒存在；旧字段 showEMA / emaLen / emaColor 在 prototype 上映射到它，
     * 老调用（setEMA / 面板三件套 / 自动化）照旧只作用于第一条。 */
    /* ★ 2026-11-30（G178）：构造默认也改成 on:false —— 与 app 的 EMA_DEFAULTS.show 同口径。
     *   页面侧本来就会用 setEMAs 覆盖，这条只是让「没有 app 喂配置」的场合（新建 chart、
     *   初始化窗口期）同样不画均线；要显示由调用方显式给 on:true。 */
    this.emas = [{ on: false, len: 20, mul: 0, color: '#ffd700', vals: null, starts: null }];
    /* 临时隐藏全部指标（2026-11-19，面板顶部「隐藏指标」按钮）。
     * 它是**渲染层**的一道门，不是配置：各条均线的 on / len / color 一律不动，
     * 所以「隐藏 → 再点一下」能原样回来，用户不必重新勾一遍。
     * 状态只活在内存里（app 侧 indHidden），刷新页面即恢复显示。 */
    this.hideIndicators = false;
    /* 均线交叉点亮点（2026-11-21 需求）：两条不同均线相交的位置画一个小亮点。
     * 纯装饰层 —— 均线怎么算、K 线怎么画一概不动，只是「多描几笔」。
     * 与 hideIndicators 是 AND 关系：门帘一拉，亮点跟着均线一起消失（它属于指标）。 */
    this.showEmaCross = true;
    /* ---- MACD 副图（2026-11-25 G155 加入；G172 精简到「快线 + 零轴」；G209 加回慢线；
     *      2026-12-22 G221 恢复）----
     * 参数口径照搬 TradingView 官方 Pine v6（"Moving average convergence divergence"）：
     *   maFast = MA(close, fast)  maSlow = MA(close, slow)  ma 类型 osc = 'ema' | 'sma'
     *   macd   = maFast − maSlow   （快线，副图第一条线）
     *   signal = MA(macd, sig)     （慢线 / 信号线，G209 加回；MA 类型 sigType）
     * 不画柱状图、不算 hist（G172 删掉、未恢复）。
     * 序列只算**当前周期**（MACD 语义就是同一级别两条均线之差），全量算、只画到 maxIndex 以内 ——
     * 回放看不到未来。on 默认 false；关着时 pricePane 与「从来没有过 MACD」逐像素一致。
     * 三色可配：line 快线 / sig 慢线 / zero 零轴，默认 ''＝自动（按底色亮度取，见 macd*Color）。
     * ★ G225（2026-12-22）：新增「级别」字段 ms（0 = 跟随当前周期；正数 = 固定按该级别算，
     *   如 300000 = 5 分）与跨级别序列 level（app 算好并推来：{ mul, macd, signal, starts, ends }）。 */
    this.macd = {
      on: false, fast: 12, slow: 26, sig: 9, sigType: 'ema', osc: 'ema',
      ms: 0, level: null,
      lineOn: true, sigOn: true,
      col: { line: '', sig: '', zero: '' }
    };
    this._macdCache = null;        // { key, raw, n, macd, signal }
    this._macdLo = 0;              // 最近一次渲染的副图纵轴下限（十字光标反算用）
    this._macdHi = 1;              // 同上，上限
    /* ---- BOS / CHoCH（2026-12-22，G224）：用户提供的 Pine v6「BOS & CHoCH」移植 ----
     * 配置由 app 侧 BOS 归一层推过来（setBOS）；这里只存、算、画。
     *   on 总开关 / piv 摆动左右长度 / lbl 标签显隐（Pine showLabels）/
     *   colBull·colBear 两色 / w 线宽；G228 起线型固定（BOS 虚线 / CHoCH 实线，无可调项）。
     *   判定口径见 _bosBuild 注释。
     * bosBars = app 写入的「当前周期闭合 K 线」（state.fullData），null 时退回 this.data；
     * bosLimit = 已确认的最后一根（回放前沿那个未走完的桶要扣掉，app 写 idx-1；否则 Infinity）。 */
    this.bos = {
      on: false, piv: 5, lbl: true,
      colBull: '#f77c80', colBear: '#42bda8', w: 1
    };
    this._bosCache = null;         // { rows, n, sig, evs }：摆动长度 / 数据变了才重算
    this.bosBars = null;
    this.bosLimit = Infinity;
    this.ema = [];                 // 第一条（当前级别）的序列，_computeEMA 维护（旧测试读它）
    this._emaCache = {};           // 当前级别序列缓存：len → 数组
    /* 已播放的基K根数（由 app 在每次前沿封顶时写入）：跨级别查表时用它把「本根显示K线的
     * 采样位置」钳在过去 —— 否则未走完的那根会取到未来目标K线的 EMA，等于偷看行情。
     * Infinity = 不钳制（图表独立使用 / 「全部」范围模式）。 */
    this.baseLimit = Infinity;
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
      /* ★ 2026-11-28：小额报价品种的位数补足。
       * 报价只有几十块的品种（23.812 / 41.056 这种），最高价 41 → 按上面那行只给 2 位小数，
       * 于是 23.812 与 23.819 在轴上都会印成 23.81 / 23.82，最小变动单位被抹平：
       *   · 价格轴相邻两个刻度可能印出同一个数字（刻度「重影」）；
       *   · 十字光标 / K 线标签的标价与 MT5 差一位，对账时对不上。
       * 这里在**低价档**（< 1000，大盘期指不会进）再扫一遍真实数据，看最小价格增量
       * 到底要几位小数，只在「数据更细」时往上加、**绝不往下减**：
       *   · 增量 0.1 / 1 的品种 → 需要 0~1 位 < 2 ⇒ 结果仍是 2，行为不变；
       *   · 增量 0.01 → 需要 2 位 ⇒ 不变；
       *   · 增量 0.001 → 需要 3 位 ⇒ 由 2 提升到 3。
       * 只扫前 400 根（百万级数据全扫得不偿失，报价粒度是全品种一致的）。
       * 上限 4 位：更细的品种（5 位外汇）另有 mp>=1 ? 4 : 6 那条档位兜着。 */
      if (mp < 1000 && this.data.length) {
        var need = this.priceDigits;
        var lim = Math.min(this.data.length, 400);
        for (var q = 0; q < lim && need < 4; q++) {
          var row = this.data[q];
          var vals = [row.o, row.h, row.l, row.c];
          for (var w = 0; w < 4; w++) {
            var pv = vals[w];
            if (!isFinite(pv)) continue;
            for (var dg = 2; dg <= 4; dg++) {
              var scaled = pv * Math.pow(10, dg);
              if (Math.abs(scaled - Math.round(scaled)) < 1e-6) {
                if (dg > need) need = dg;
                break;
              }
            }
          }
        }
        this.priceDigits = need;
      }
      this.cw = 9;
      this.offset = 0;
      this.priceFrozen = null;   // 数据换了，旧的冻结区间作废（自由态下会按新数据重新冻一次）
      this._emaCache = {};       // 换了数据，所有按周期缓存的均线序列全部作废
      this._bosCache = null;     // G224：BOS / CHoCH 结构事件缓存跟着作废（按数据引用 + 参数签名重算）
      this._macdCache = null;    // G221：MACD 序列（快线 + 慢线）绑在当前这份数据上
      this._computeEMA(this.emaLen);
      this.clampOffset();     // 新数据也可能是「只截取了一段」的来源，统一过一遍范围约束
    },

    /* 切换主题配色（dark / light） —— 主题切换功能已移除 */

    /* ---------------- 尺寸 ---------------- */
    resize: function () {
      var host = this.c.parentElement;
      var rect = host.getBoundingClientRect();
      var dpr = window.devicePixelRatio || 1;
      var w = Math.max(60, Math.floor(rect.width));
      var h = Math.max(60, Math.floor(rect.height));
      var pw = Math.floor(w * dpr), ph = Math.floor(h * dpr);
      var sw = w + 'px', sh = h + 'px';
      this.dpr = dpr;
      this.w = w;
      this.h = h;
      /* ★ G230（2026-12-23）全屏白闪：给 canvas.width / height 赋值（哪怕值和原来一样）
       *   会清空位图、重置 ctx 状态。全屏切换时 afterLayoutChange 会被 Promise / fullscreenchange /
       *   60·120·260·500ms 定时器连打 5~6 次，原来每次 resize 都重新赋值 ⇒ 画布连着被清空
       *   好几次、每两次之间漏出空帧，屏幕上就是白闪一下。现在尺寸（像素 + style）没变就
       *   直接 return false，一个字节都不碰 canvas；真变了才重设，并立刻用底色铺满。
       *   返回 true / false 告诉调用方「这一下到底有没有动过画布」。 */
      if (this.c.width === pw && this.c.height === ph &&
          this.c.style && this.c.style.width === sw && this.c.style.height === sh) return false;
      this.c.width = pw;
      this.c.height = ph;
      if (this.c.style) { this.c.style.width = sw; this.c.style.height = sh; }
      if (this.ctx && typeof this.ctx.setTransform === 'function') {
        this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this.ctx.fillStyle = C.bg;
        if (typeof this.ctx.fillRect === 'function') this.ctx.fillRect(0, 0, w, h);
      }
      return true;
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
    /* 主图 / 副图的高度分配（2026-11-25 G155；G213 删、G221 恢复）。
     * MACD 打开时：底部让出一块固定高度的副图（绘图区高度的 24%，夹在 52~132px），
     *   中间留 6px 空当；关着（或按下「隐藏指标」门帘）时主图重新占满。 */
    get macdPane() {
      if (!this.macdShown()) return null;
      var pl = this.plot;
      var h = clamp(Math.round(pl.h * 0.24), 52, 132);
      if (h > pl.h - 110) h = Math.max(40, pl.h - 110);   // 窗格太矮时优先保住主图
      if (!(h > 0)) return null;
      return { x: pl.x, y: pl.y + pl.h - h, w: pl.w, h: h };
    },
    get pricePane() {
      var pl = this.plot;
      var mp = this.macdPane;
      if (!mp) return { x: pl.x, y: pl.y, w: pl.w, h: Math.max(20, pl.h) };
      return { x: pl.x, y: pl.y, w: pl.w, h: Math.max(20, mp.y - 6 - pl.y) };
    },
    /* 副图是否占位：开关打开 + 有数据 + 没被「隐藏指标」盖住 */
    macdShown: function () {
      return !!(this.macd && this.macd.on) && !this.hideIndicators && this.data && this.data.length > 0;
    },
    /* 点是否落在 MACD 副图里（app 侧据此把「以价格为准」的交互挡在外面） */
    inMacdPane: function (x, y) {
      var mp = this.macdPane;
      if (!mp) return false;
      var pl = this.plot;
      return x >= pl.x && x <= pl.x + pl.w && y >= mp.y && y <= mp.y + mp.h;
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
     * 单条 EMA 的正统口径：前 p−1 根没有值（null），首值用前 p 根的简单平均做种子，
     * 其后按标准 EMA 递推（与 TradingView 的 ta.ema 一致）。 */
    _emaArr: function (period) {
      var p = Math.max(2, Math.round(period || 20));
      var n = this.data.length, ema = new Array(n);
      if (!n) return ema;
      var mult = 2 / (p + 1);
      var sum = 0;
      for (var i = 0; i < n; i++) {
        if (i < p - 1) { ema[i] = null; sum += this.data[i].c; }
        else if (i === p - 1) { sum += this.data[i].c; ema[i] = sum / p; }
        else { ema[i] = (this.data[i].c - ema[i - 1]) * mult + ema[i - 1]; }
      }
      return ema;
    },
    _computeEMA: function (period) {
      var p = Math.max(2, Math.round(period || 20));
      var arr = this._emaArr(p);
      this.ema = arr;
      this._emaCache[p] = arr;
      return arr;
    },
    /* 当前级别的序列（按 len 缓存）：图表独立使用 / 第一条没有 vals 时走这里 */
    _emaSeries: function (len) {
      var p = Math.max(2, Math.round(len || 20));
      var c = this._emaCache[p];
      if (!c) { c = this._emaArr(p); this._emaCache[p] = c; }
      return c;
    },
    /* 第 j 根**显示K线**上，某条均线的取值。
     * 跨级别（item.vals + item.starts 存在）时：先算本根显示K线的采样基K下标
     *   bi = min(该桶最后一根基K, baseLimit) − 1，再二分找 bi 落在哪个目标桶 k。
     * 取值口径 = **平滑插值**（G114）：桶 k 收完了，就在
     *   (ends[k−1], vals[k−1]) 与 (ends[k], vals[k]) 之间按 bi 线性过渡 ——
     *   同一桶内的几根低级别K因此不再取同一个数（不是台阶），而是连成斜坡。
     *   没收完（回放前沿还在它里面）就退回 k−1，且 t 会被钳到 1 → 前沿保持最后一格的平段。
     * 两个端点都是「已经收完」的桶，所以仍然只用 baseLimit 以内的收盘，不偷看未来。
     * 没给 vals 时退回「当前级别序列」（老用法 / 图表独立实例）。 */
    /* 跨级别取值（G225 从 _emaValAt 抽出；均线与 MACD 共用同一套采样口径）：
     * 第 j 根显示K线上，取目标级别序列 vals[starts/ends] 的值。
     *   bi = min(该桶最后一根基K, baseLimit) − 1 → 二分找 bi 落在哪个目标桶 k；
     *   桶 k 未收完（ends[k] >= cap）退回 k−1；在 (ends[k−1], vals[k−1]) 与 (ends[k], vals[k])
     *   之间按 bi 线性过渡（G114 平滑口径，全是已收完的桶，不偷看未来）。
     * 调用方保证 vals / starts / ends 是数组；返回 null 表示这一段没有值。 */
    _lvValAt: function (vals, starts, ends, bar, j) {
      if (!bar || !vals || !starts || !ends) return null;
      /* cap = 已播放的基K根数；Infinity 表示整段数据都算「已发生」（日界为 all） */
      var cap = (this.baseLimit == null || !isFinite(this.baseLimit)) ? Infinity : this.baseLimit;
      var end = (bar._e != null) ? bar._e : (j + 1);
      var lim = Math.min(end, cap);
      var bi = Math.floor(lim) - 1;
      if (bi < 0) return null;
      if (!(starts.length && vals.length >= starts.length)) return null;
      var lo = 0, hi = starts.length - 1, k = -1;
      while (lo <= hi) {
        var mid = (lo + hi) >> 1;
        if (starts[mid] <= bi) { k = mid; lo = mid + 1; } else hi = mid - 1;
      }
      if (k < 0) return null;
      /* ★ 平滑口径（G114）：两端只能用「已经收完」的目标K。
       *   ends[k] >= cap 说明第 k 根目标K还在走，它的收盘价根本没发生 —— 退回 k−1。
       *   接着在 ends[k−1] → ends[k] 之间按 bi 线性过渡：同一桶内的几根低级别K
       *   连成一条斜坡（不再是没有过渡的台阶）。
       *   回放前沿那一桶尚未收完，bi 超出 ends[k−1] 后 t 被钳到 1，最右一格保持平段；
       *   等它收完，那一段才回填成斜坡 —— 全程只看 cap 以内的收盘。
       *   历史（2026-11-13 修）：更早是「按截至本根的收盘递推补一步」(c − prev) × α + prev，
       *   每根低级别K都把上一根高级别均线往现价拉 9.5%，抖成锯齿 + 前沿尖刺。 */
      if (ends.length > k && ends[k] >= cap) {
        k -= 1;
        if (k < 0) return null;
      }
      var e0 = (k > 0) ? ends[k - 1] : null;
      var e1 = (ends.length > k) ? ends[k] : null;
      var a = (k > 0) ? vals[k - 1] : null;
      var b = vals[k];
      if (e0 != null && e1 != null && e1 > e0 && a != null && b != null &&
          isFinite(a) && isFinite(b)) {
        var t = (bi - e0) / (e1 - e0);
        if (t <= 0) return a;
        if (t >= 1) return b;
        return a + (b - a) * t;
      }
      return b;
    },
    _emaValAt: function (item, j) {
      if (!item) return null;
      var bar = this.data[j];
      if (!bar) return null;
      if (item.starts && item.starts.length && item.vals && item.vals.length >= item.starts.length) {
        return this._lvValAt(item.vals, item.starts, item.ends, bar, j);
      }
      if (item.mul) return null;              // 跨级别但没有预算好的序列 → 宁可不画
      return this._emaSeries(item.len)[j];
    },



    /* EMA 参数 / 颜色（顶栏「指标」面板调用）：改周期会重算曲线，改颜色只影响渲染。
     * 面板那套口径 —— 非法值一律忽略，不抛错、不写脏数据。
     * ★ 2026-11-13 起**只作用于第一条**（旧 API 兼容）；多条走 setEMAs。 */
    setEMA: function (opt) {
      if (!opt) return;
      var e = this.emas && this.emas[0];
      if (!e) return;
      if (opt.show != null) e.on = !!opt.show;
      if (opt.len != null && isFinite(opt.len)) {
        var L = clamp(Math.round(opt.len), 2, 200);
        if (L !== e.len) { e.len = L; this._computeEMA(L); }
      }
      if (typeof opt.color === 'string' && opt.color) e.color = opt.color;
      if (opt.mul != null && isFinite(opt.mul)) e.mul = Math.max(0, Math.round(opt.mul));
    },
    /* 整体替换多条均线（app 侧算好 vals / starts 后调用）。
     * 只认白名单字段、非法值回落默认 —— 坏存档不会把主图弄花。 */
    setEMAs: function (list) {
      if (!list || !list.length) return;
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var o = list[i] || {};
        out.push({
          on: (o.on != null) ? !!o.on : false,     // G178：缺 on 时按「不显示」处理
          len: isFinite(o.len) ? clamp(Math.round(o.len), 2, 200) : 20,
          mul: isFinite(o.mul) ? Math.max(0, Math.round(o.mul)) : 0,
          color: (typeof o.color === 'string' && o.color) ? o.color : '#ffd700',
          vals: (o.vals && o.vals.length) ? o.vals : null,
          starts: (o.starts && o.starts.length) ? o.starts : null,
          ends: (o.ends && o.ends.length) ? o.ends : null
        });
      }
      this.emas = out;
      this._emaCache = {};
      this._computeEMA(out[0].len);          // 第一条的序列（旧断言语义：chart.ema）
    },

    /* ---------------- 指标：MACD 副图（2026-11-25 G155；G209 加回慢线；G221 恢复） ----------------
     *   ma(source, length, maType) = maType == 'sma' ? sma(source, len) : ema(source, len)
     *   macd = maFast − maSlow；signal = MA(macd, sig, sigType)
     * 两条 MA 的递推与 ta.ema 同口径（前 len−1 个没有值，首值用 len 个的简单平均做种子）。 */
    _maOn: function (src, len, type) {
      var n = src.length, out = new Array(n), i;
      var p = Math.max(1, Math.round(len || 1));
      var s0 = 0;
      /* 头部允许有 null：signal 要在「前面 slow−1 根没有 MACD 值」的序列上再算一次 MA */
      while (s0 < n && (src[s0] == null || !isFinite(src[s0]))) { out[s0] = null; s0++; }
      if (n - s0 < p) {
        for (i = s0; i < n; i++) out[i] = null;
        return out;
      }
      var sum = 0;
      for (i = s0; i < s0 + p; i++) sum += src[i];
      for (i = s0; i < s0 + p - 1; i++) out[i] = null;
      out[s0 + p - 1] = sum / p;
      if (type === 'sma') {
        for (i = s0 + p; i < n; i++) {
          sum += src[i] - src[i - p];
          out[i] = sum / p;
        }
        return out;
      }
      var mult = 2 / (p + 1);
      for (i = s0 + p; i < n; i++) out[i] = (src[i] - out[i - 1]) * mult + out[i - 1];
      return out;
    },
    /* G225：跨级别序列是否生效（app 推来 level 且级别不是当前周期） */
    _macdLvActive: function () {
      var m = this.macd;
      return !!(m && m.ms > 0 && m.level && m.level.macd && m.level.signal && m.level.starts && m.level.ends);
    },
    /* 跨级别时第 j 根显示K上的 MACD 取值（which: 'macd' 快线 / 'signal' 慢线） */
    _macdLvValAt: function (which, j) {
      var lv = this.macd && this.macd.level;
      if (!lv) return null;
      var bar = this.data[j];
      if (!bar) return null;
      var vals = (which === 'signal') ? lv.signal : lv.macd;
      return this._lvValAt(vals, lv.starts, lv.ends, bar, j);
    },
    /* MACD 序列（带缓存）：参数没变、数据没换、根数没变就直接复用。
     * G209 起多算一条 signal（慢线）；不画柱状图、不算 hist。
     * ★ G225：级别 = 当前周期时（或没有跨级别序列）走这里；跨级别走 _macdLvValAt。 */
    _macdSeq: function () {
      var d = this.macd || {};
      var fast = clamp(Math.round(d.fast || 12), 1, 400);
      var slow = clamp(Math.round(d.slow || 26), 1, 400);
      var sig = clamp(Math.round(d.sig || 9), 1, 400);
      var osc = (d.osc === 'sma') ? 'sma' : 'ema';
      var sigType = (d.sigType === 'sma') ? 'sma' : 'ema';
      var key = fast + '|' + slow + '|' + sig + '|' + osc + '|' + sigType;
      var n = this.data.length;
      var c = this._macdCache;
      if (c && c.key === key && c.raw === this.data && c.n === n) return c;
      var closes = new Array(n), macd = new Array(n), i;
      for (i = 0; i < n; i++) closes[i] = this.data[i].c;
      var mf = this._maOn(closes, fast, osc);
      var ms = this._maOn(closes, slow, osc);
      for (i = 0; i < n; i++) {
        macd[i] = (mf[i] == null || ms[i] == null) ? null : mf[i] - ms[i];
      }
      var signal = this._maOn(macd, sig, sigType);
      this._macdCache = {
        key: key, raw: this.data, n: n, macd: macd, signal: signal,
        fast: fast, slow: slow, sig: sig, osc: osc, sigType: sigType
      };
      return this._macdCache;
    },
    /* 副图纵轴刻度的取值格式：步长越小给的小数位越多（MACD 值域随标的价格尺度变）。 */
    _fmtInd: function (v, step) {
      var a = Math.abs(step);
      var d = a >= 10 ? 0 : a >= 1 ? 1 : a >= 0.1 ? 2 : a >= 0.01 ? 3 : 4;
      return Number(v).toFixed(d);
    },
    /* 开关与参数（app 侧面板调用）—— 非法值一律忽略，不抛错、不写脏数据。
     * 只认 on / fast / slow / sig / osc / sigType / lineOn / sigOn 与 col.line / col.sig / col.zero；
     * 老存档里传进来的柱色等字段一律忽略（不报错也不留坑）。 */
    setMACD: function (opt) {
      if (!this.macd) {
        this.macd = {
          on: false, fast: 12, slow: 26, sig: 9, sigType: 'ema', osc: 'ema',
          ms: 0, level: null,
          lineOn: true, sigOn: true, col: { line: '', sig: '', zero: '' }
        };
      }
      var m = this.macd;
      if (!opt || typeof opt !== 'object') return m;
      if (opt.on != null) m.on = !!opt.on;
      if (opt.fast != null && isFinite(opt.fast)) m.fast = clamp(Math.round(opt.fast), 1, 400);
      if (opt.slow != null && isFinite(opt.slow)) m.slow = clamp(Math.round(opt.slow), 1, 400);
      if (opt.sig != null && isFinite(opt.sig)) m.sig = clamp(Math.round(opt.sig), 1, 400);
      if (typeof opt.osc === 'string') m.osc = (opt.osc === 'sma') ? 'sma' : 'ema';
      if (typeof opt.sigType === 'string') m.sigType = (opt.sigType === 'sma') ? 'sma' : 'ema';
      /* G225：级别（非负毫秒；0 = 跟随当前周期）与跨级别序列（app 推来的目标级别数组） */
      if (opt.ms != null && isFinite(opt.ms)) m.ms = Math.max(0, Math.round(opt.ms));
      if (opt.level !== undefined) {
        var lv = opt.level;
        m.level = (lv && typeof lv === 'object' && lv.macd && lv.signal && lv.starts && lv.ends) ? lv : null;
      }
      if (opt.lineOn != null) m.lineOn = !!opt.lineOn;
      if (opt.sigOn != null) m.sigOn = !!opt.sigOn;
      if (opt.col && typeof opt.col === 'object') {
        if (!m.col) m.col = { line: '', sig: '', zero: '' };
        var keys = ['line', 'sig', 'zero'];
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i], raw = opt.col[k];
          if (typeof raw !== 'string') continue;
          if (raw === '') { m.col[k] = ''; continue; }      // 自动色
          var hex = normHex(raw);
          if (hex) m.col[k] = hex;
        }
      }
      this._macdCache = null;
      return m;
    },
    /* 快线实际生效色（col.line 为空＝自动：深底 #42a5f5 / 浅底 #2962ff） */
    macdLineColor: function () {
      var c = (this.macd && this.macd.col) || {};
      return normHex(c.line) || (luminance(this.colors.bg) > 0.45 ? '#2962ff' : '#42a5f5');
    },
    /* 慢线（信号线）实际生效色（G209；空＝自动：深底 #ff6d00 / 浅底 #e65100） */
    macdSigColor: function () {
      var c = (this.macd && this.macd.col) || {};
      return normHex(c.sig) || (luminance(this.colors.bg) > 0.45 ? '#e65100' : '#ff6d00');
    },
    /* 零轴色（G162；空＝自动跟随轴线色 C.axis） */
    macdZeroColor: function () {
      var c = (this.macd && this.macd.col) || {};
      return normHex(c.zero) || C.axis;
    },

    /* ---------------- BOS / CHoCH 结构突破（2026-12-22，G224） ----------------
     * 移植自用户提供的 Pine v6 指标「BOS & CHoCH」：
     *   · 摆动点 = ta.pivothigh(high, p, p) / ta.pivotlow(low, p, p)：中心柱严格高于（低于）
     *     左右各 p 根，在其「确认那根」（中心柱右侧 p 根走完时）才登记 —— 与 Pine 的
     *     ph / pl 取值时点一致（Pine 拿到的是 high[length] / bar_index[length]）；
     *   · 摆动高 / 低各自一个「最近确认值」，新确认的会覆盖旧的（Pine 直接赋值），
     *     被突破后清空（Pine 的 swingHighPrice := na）—— 同一个摆动点只出一次线；
     *   · 状态机 trend 初值 0（Pine 的 0 = Start）：
     *     收盘 > 摆动高点 → trend 原为 -1 画 CHoCH，否则画 BOS；然后 trend := 1；
     *     收盘 < 摆动低点 → trend 原为 1 画 CHoCH，否则画 BOS；然后 trend := -1。
     *     同一根 K 先看多突破、再看空突破（Pine 两块代码的顺序），所以一根 K 可能连出两条；
     *     第一条永远是 BOS（trend 初值 0，两个方向都不是「反向」）。
     *   · 每条线 = 从「摆动点本体那根」到「突破那根」的水平线，价位 = 该摆动点；
     *     文字标签 BOS / CHoCH 画在线的中点：多头在上方（Pine label.style_label_down），
     *     空头在下方（Pine label.style_label_up），颜色同线、无底色；
     *   · G228（2026-12-23）：线型固定区分 —— BOS 画虚线（BOS_DASH = [6,4]），CHoCH 仍画实线。
     *     最多画最近 BOS_MAX = 500 条（Pine 的 max_lines_count / max_labels_count）——
     *     计数以**当前回放前沿**为准（突破根 ≤ maxIndex / bosLimit 的最后 500 条；
     *     对应 Pine 实时推进中超过上限就删最早那条）。_bosBuild 保留全部事件，500 条这道口子
     *     只在绘制时收（回放中段才看得见结构）。
     * ★ 有意不搬的部分：Pine 的 alert() / alertcondition()（本站没有提醒系统）。
     * ★ 数据源：this.bosBars（app 写入的当前周期闭合 K 线 state.fullData）；没给时退回
     *   this.data。回放前沿那根还没走完的桶不在闭合序列里 ⇒ 状态机只在已确认的 K 上推进
     *   （Pine 的 barstate.isconfirmed 同一口径）。绘制再按 maxIndex / bosLimit 收口，不偷看未来。
     * ★ 缓存：{ rows 引用, n, sig } —— 数据引用 / 根数 / 摆动长度一变就整段重算；
     *   颜色、线宽、标签开关不进 sig（只影响绘制，不触发重算）。 */
    setBOS: function (opt) {
      if (!opt || typeof opt !== 'object') return;
      var c = this.bos;
      if (!c) return;
      var sig0 = this._bosSigOf(c);
      if (opt.on != null) c.on = !!opt.on;
      if (opt.piv != null && isFinite(opt.piv)) c.piv = clamp(Math.round(opt.piv), 1, 50);
      if (opt.lbl != null) c.lbl = !!opt.lbl;
      if (typeof opt.colBull === 'string' && opt.colBull) c.colBull = opt.colBull;
      if (typeof opt.colBear === 'string' && opt.colBear) c.colBear = opt.colBear;
      if (opt.w != null && isFinite(opt.w)) c.w = clamp(Math.round(opt.w), 1, 10);
      if (this._bosSigOf(c) !== sig0) this._bosCache = null;
    },
    _bosSigOf: function (c) {
      return [c.piv].join('|');
    },
    _bosEvents: function () {
      var c = this.bos;
      if (!c || !c.on) return [];
      var rows = this.bosBars || this.data || [];
      var n = rows.length;
      var sig = this._bosSigOf(c);
      var ca = this._bosCache;
      if (ca && ca.rows === rows && ca.n === n && ca.sig === sig) return ca.evs;
      var evs = this._bosBuild(rows, c);
      this._bosCache = { rows: rows, n: n, sig: sig, evs: evs };
      return evs;
    },
    _bosBuild: function (rows, c) {
      var evs = [];
      var n = rows.length;
      if (n < 3) return evs;
      var p = clamp(Math.round(c.piv || 5), 1, 50);
      var trend = 0;                                   // 0 = Start / 1 = 多头 / -1 = 空头
      var hiP = NaN, hiBar = -1, loP = NaN, loBar = -1;
      for (var t = 0; t < n; t++) {
        var bt = rows[t];
        /* 摆动点：中心柱 = t − p，确认时点 = t（右侧 p 根都走完了） */
        if (t >= 2 * p) {
          var ci = t - p;
          var hc = rows[ci].h, lc = rows[ci].l;
          var okH = true, okL = true;
          for (var k = t - 2 * p; k <= t; k++) {
            if (k === ci) continue;
            if (okH && rows[k].h >= hc) okH = false;   // 严格最高（等高于邻柱不算）
            if (okL && rows[k].l <= lc) okL = false;   // 严格最低
            if (!okH && !okL) break;
          }
          if (okH) { hiP = hc; hiBar = ci; }
          if (okL) { loP = lc; loBar = ci; }
        }
        /* 向上突破（Pine: close > swingHighPrice）→ 原为空头结构是 CHoCH，否则 BOS */
        if (hiP === hiP && bt.c > hiP) {
          evs.push({ t0: hiBar, t1: t, p: hiP, dir: 1, kind: (trend === -1) ? 'choch' : 'bos' });
          trend = 1;
          hiP = NaN; hiBar = -1;
        }
        /* 向下突破（Pine: close < swingLowPrice）→ 原为多头结构是 CHoCH，否则 BOS */
        if (loP === loP && bt.c < loP) {
          evs.push({ t0: loBar, t1: t, p: loP, dir: -1, kind: (trend === 1) ? 'choch' : 'bos' });
          trend = -1;
          loP = NaN; loBar = -1;
        }
      }
      return evs;
    },

    /* ---------------- 交易日分割线（跳空分日，2026-09-19） ----------------
     * 日界 = K 线「交易日序号 d」发生变化的位置。d / ds 由 DataUtil.markSessions 按**跳空时刻**
     * 写入（不再是本地 00:00），所以分割线恰好落在跳空发生的那根 K 线左沿，并在时间轴标出日期。
     * 没有 d 的数据（例如合成示例）退回旧的「自然日」口径。 */
    _daySeparators: function (pl, pp) {
      if (this.interval >= 86400000 || this.data.length < 2) return;
      /* 竖线只画在**价格区**；日期文字标在整块绘图区的底部（时间轴上方），
       * 所以下面那段裁剪仍用 pl。 */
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

    /* ---------------- EMA 均线渲染（多条，每条可有自己的级别） ----------------
     * 逐条画：开关 / 颜色各自独立。跨级别的值由 _emaValAt 查表得到，所以同一张图上
     * 既能画「当前周期 EMA20」，也能同时画「4 时级别 EMA50」，互不干扰。 */
    _emaLine: function (pp) {
      /* 临时总开关：面板顶部「隐藏指标」按下后整组跳过。将来若有别的叠加指标，
       * 也从这个门进 —— 「隐藏全部指标」才有统一语义。
       * 交叉点亮点也在门内（它属于指标的一部分），门帘一拉就跟着一起走。 */
      if (this.hideIndicators) return;
      var list = this.emas || [];
      for (var k = 0; k < list.length; k++) this._emaOne(pp, list[k]);
      /* 亮点画在均线**之后**：压在线上，但半径只有几像素、比一根 K 线窄，不会盖住行情 */
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      this._emaCrossMark(pp, i0, i1);
    },
    _emaOne: function (pp, item) {
      if (!item || !item.on) return;
      var ctx = this.ctx;
      ctx.save();
      ctx.beginPath();
      ctx.rect(pp.x, pp.y, pp.w, pp.h);
      ctx.clip();
      ctx.strokeStyle = item.color || '#ffd700';
      /* 线宽（2026-11-22 G138 定稿）：**固定 1px**，不设调整入口。
       * G135 曾做过每条均线可选粗细（item.w + 面板五档下拉），同日按用户要求撤掉 ——
       * 现在不管对象上还残留什么 w 字段，一律按这条常量画。 */
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      var pts = [];
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      for (var i = i0; i <= i1; i++) {
        var v = this._emaValAt(item, i);
        if (v == null || !isFinite(v)) continue;
        pts.push(this.x(i), this.y(v));
      }
      /* \u2605 \u5e73\u6ed1\u66f2\u7ebf\uff08G114\uff09\uff1a\u5148\u628a\u53ef\u89c1\u6bb5\u7684\u70b9\u5168\u6536\u8d77\u6765\uff0c\u518d\u7528\u4e2d\u70b9\u4e8c\u6b21\u8d1d\u585e\u5c14\u4e32\u6210\u4e00\u6761\u66f2\u7ebf\uff08\u6bcf\u6bb5\u4ee5\u76f8\u90bb\u4e24\u70b9\u7684\u4e2d\u70b9\u4e3a\u7aef\u70b9\u3001\u5f53\u524d\u70b9\u4e3a\u63a7\u5236\u70b9\uff09\u3002
       * \u76f4\u63a5 lineTo \u7684\u8bdd\u8de8\u7ea7\u522b\u7684\u659c\u5761\u6bb5\u4f1a\u5728\u6876\u8fb9\u754c\u7559\u4e0b\u6298\u89d2\uff0c\u4e0a\u4e00\u773c\u5c31\u662f\u6298\u7ebf\u3002
       * \u6869\u91cc\u6ca1\u5b9e\u73b0 quadraticCurveTo \u65f6\u81ea\u52a8\u9000\u56de\u6298\u7ebf\uff08\u4e0d\u62a5\u9519\u3001\u4e0d\u5f71\u54cd\u65ad\u8a00\uff09\u3002 */
      var n = pts.length >> 1;
      if (n === 1) {
        ctx.beginPath();
        ctx.moveTo(pts[0], pts[1]);
        ctx.lineTo(pts[0] + 0.5, pts[1]);
        ctx.stroke();
      } else if (n >= 2) {
        ctx.beginPath();
        ctx.moveTo(pts[0], pts[1]);
        if (n === 2 || typeof ctx.quadraticCurveTo !== 'function') {
          for (var q = 1; q < n; q++) ctx.lineTo(pts[q * 2], pts[q * 2 + 1]);
        } else {
          for (var q2 = 1; q2 < n - 1; q2++) {
            var mx = (pts[q2 * 2] + pts[q2 * 2 + 2]) / 2;
            var my = (pts[q2 * 2 + 1] + pts[q2 * 2 + 3]) / 2;
            ctx.quadraticCurveTo(pts[q2 * 2], pts[q2 * 2 + 1], mx, my);
          }
          ctx.lineTo(pts[(n - 1) * 2], pts[(n - 1) * 2 + 1]);
        }
        ctx.stroke();
      }
      ctx.restore();
    },

    /* ---------------- 均线交叉点（2026-11-21 需求） ----------------
     * 需求原话：保持原有均线计算和图表结构不变，自动检测不同均线之间的交叉位置，
     *   并在这些交叉点绘制醒目的亮点标记；亮点要清晰突出、大小适中，
     *   避免遮挡 K 线和其他指标。
     *
     * 口径（只加一层装饰，不动任何既有计算）：
     * ① 只比**当前显示中**的均线（item.on 为真）：关掉的线不参与，否则会冒出
     *    「和一条看不见的线交叉」的亮点。
     * ①b 只比**均线一和均线二**（emas[0] 与 emas[1]）这一对：2026-11-25 用户
     *    「均线交叉亮点标记设置为只对均线一和均线二的交叉生效」。
     *    取的是**列表里的前两位**，不是「前两条开着的」—— 均线一被关掉就整层不标，
     *    不会自动拿均线三顶上来；只挂了一条线时也没有交叉可言。
     * ② 交叉判据 = 相邻两根**显示K线**上的差值 d = A − B 变号：d[k−1]、d[k] 都有限、
     *    都不为 0，且符号相反。恰好等于 0（两线粘在一起）既不算交叉、也不做
     *    「穿过零点又折返」的容差判定 —— 宁可漏掉一个粘着的点，也不要在两条贴死的
     *    均线上撒一片点。
     * ③ 交点按 d 线性插值到零点：t = d0 / (d0 − d1)，价格用 A 在同处插值（此处 A≈B），
     *    x 落在两根K线中心之间。于是亮点永远**压在两条线的交会处**，不会偏一格。
     * ④ 按像素去重（4px 以内只留一个）仍然保留：只剩一对线以后基本不会再触发，
     *    留着是为了「同一条线对在同一处折返两次」这种极端窄距下不叠点。
     * ⑤ 半径跟 K 线宽度走：cw 的 19%，夹在 1.2~2.6px。恒比一根 K 线的实体宽度（cw×0.7）窄得多，
     *    所以放大不糊、缩到最小也不盖住行情。**一颗实心小圆，无光晕、无过渡层、无描边**，
     *    配色随底色亮度切（深底亮金 / 浅底深金）—— 只要「这儿交了一下」看得见就够。
     * 计算量：可见区间内「条数 × 根数」一次取值 + 两两比较，与逐帧画 K 线同一个量级；
     *   EMA 递推、跨级别取值（_emaValAt）一行没改，这里只是它的消费者。 */
    _emaCrossPts: function (i0, i1) {
      var list = this.emas || [], k;
      var n = i1 - i0 + 1;
      if (n < 2) return [];
      /* G153（2026-11-25，用户）：「均线交叉亮点标记设置为只对均线一和均线二的交叉生效」。
       *   这里取的是**列表里的第 1、第 2 条**（emas[0] / emas[1]）—— 不是「前两条开着的」：
       *   均线一关掉就整层不标，绝不拿均线三顶上来凑一对；只挂了一条线也无交叉可言。
       *   两条都必须 on：关掉其中任何一条 ⇒ 0 个点（与 ①「不跟看不见的线交叉」同一条理）。 */
      if (list.length < 2) return [];
      var itA = list[0], itB = list[1];
      if (!itA || !itB || !itA.on || !itB.on) return [];
      var self = this;
      var rowOf = function (it) {
        var row = new Array(n), any = false;
        for (var j = 0; j < n; j++) {
          var v = self._emaValAt(it, i0 + j);
          if (v == null || !isFinite(v)) { row[j] = null; continue; }
          row[j] = v; any = true;
        }
        return any ? row : null;
      };
      var A = rowOf(itA), B = rowOf(itB);
      if (!A || !B) return [];               // 任一条在可见区没有值，交叉无从谈起
      var pts = [];
      for (k = 1; k < n; k++) {
        var a0 = A[k - 1], b0 = B[k - 1], a1 = A[k], b1 = B[k];
        if (a0 == null || b0 == null || a1 == null || b1 == null) continue;
        var d0 = a0 - b0, d1 = a1 - b1;
        if (!d0 || !d1) continue;                  // 某根上两线正好重合：不当交叉
        if ((d0 > 0) === (d1 > 0)) continue;        // 同号 = 没穿过去
        var t = d0 / (d0 - d1);
        if (!(t >= 0 && t <= 1)) continue;
        var p = a0 + (a1 - a0) * t;
        if (!isFinite(p)) continue;
        var x = this.x(i0 + k - 1) + this.cw * t;
        var y = this.y(p);
        if (!isFinite(x) || !isFinite(y)) continue;
        var dup = false;
        for (var q = 0; q < pts.length; q++) {
          if (Math.abs(pts[q].x - x) < 4 && Math.abs(pts[q].y - y) < 4) { dup = true; break; }
        }
        if (!dup) pts.push({ x: x, y: y });
      }
      return pts;
    },
    _emaCrossMark: function (pp, i0, i1) {
      if (!this.showEmaCross) return;
      var pts = this._emaCrossPts(i0, i1);
      if (!pts.length) return;
      var ctx = this.ctx;
      /* 2026-11-21 追加需求（用户：「不要光晕效果，而且点太大了，小一些，简单一些」）：
       *   ★ 只画一颗实心小圆 —— 没有光晕、没有过渡层、没有描边。就是「两线这儿交了一下」的记号。
       *   半径 clamp(cw × 0.19, 1.2, 2.6)：cw 默认 7~9 时直径 2.7~3.4px，
       *   一眼看得见，却仍**比一根 K 线的实体宽度（cw×0.7）窄得多**，压在行情上也盖不住走势。
       * 配色随底色亮度切：深底亮金 / 浅底深金，白底和夜底都分得开。 */
      var r = clamp(this.cw * 0.19, 1.2, 2.6);
      var lightBg = luminance(C.bg) > 0.45;
      var core = lightBg ? '#c98600' : '#ffe066';
      var hasArc = typeof ctx.arc === 'function';
      ctx.save();
      ctx.beginPath();
      ctx.rect(pp.x, pp.y, pp.w, pp.h);
      ctx.clip();
      ctx.fillStyle = core;
      for (var i = 0; i < pts.length; i++) {
        var x = pts[i].x, y = pts[i].y;
        /* 有 arc 就画真圆，桩里没有 arc 时退化成方点（不报错、断言照常） */
        ctx.beginPath();
        if (hasArc) ctx.arc(x, y, r, 0, Math.PI * 2);
        else ctx.rect(x - r, y - r, r * 2, r * 2);
        ctx.fill();
      }
      ctx.restore();
      return pts.length;
    },


    /* ---------------- BOS / CHoCH 渲染（G224） ----------------
     * 每条事件一条**水平线**：x 从摆动点本体那根到突破那根，y = 该摆动点价位；
     * 与 Pine 的 line.new(swingHighIndex, swingHighPrice, bar_index, swingHighPrice) 同一画法
     * （不是一直延伸的射线）。标签 BOS / CHoCH 画在线的中点：多头在线**上方**（Pine
     * label.style_label_down），空头在线**下方**（label.style_label_up），颜色同线、无底色；
     * 受 lbl 开关控制。G228 起线型固定：BOS 虚线（BOS_DASH）、CHoCH 实线（颜色仍按多空方向 colBull / colBear）。
     * 两套收口：maxIndex（可见前沿）与 bosLimit（当前周期桶没走完时 app
     * 写 idx−1）—— 突破那根还没走到的事件一律不画，不回放未发生的结构。
     * ★ G227（2026-12-23）：「最后 BOS_MAX 条」的右端基准从 lim 改成 i1（视野右沿，已按 lim
     *   钳过）—— 否则「显示全部」档 + 日期跳转（maxIndex = 数据末尾）时尾 500 条全在数据尾部，
     *   视野里一条结构线都取不到。详见函数内注释。
     * 「隐藏指标」门帘一拉，BOS / CHoCH 跟着均线一起藏（它属于指标）。 */
    _bosDraw: function (pp) {
      if (this.hideIndicators) return 0;
      var c = this.bos;
      if (!c || !c.on) return 0;
      var evs = this._bosEvents();
      if (!evs.length) return 0;
      var lim = this.maxIndex;
      if (this.bosLimit != null && this.bosLimit < lim) lim = this.bosLimit;
      if (!(lim >= 0)) return 0;
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(lim, Math.ceil(this.offset + this.visibleCount()));
      /* 突破根 ≤ 可见右端 的最后 BOS_MAX 条（事件按突破根升序 ⇒ 二分找右端，再往回数 BOS_MAX 条）
       * ★ G227（2026-12-23）：基准用 i1（视野右沿，已按 lim 钳过）而不是 lim 本身 ——
       *   「显示全部」档下 maxIndex 摊到数据末尾，若仍以 lim 为基准取尾 500 条，那 500 条全在
       *   数据尾部、与当前视野隔着几十万根 K 线，日期跳转（默认 'all'）到中段后视野里的事件
       *   一条也进不了窗口 ⇒ 结构线整片不画（真机：跳到 2026-06-01，视野内 5 条、画出 0 条）。
       *   'prevAll' 档下 lim = state.idx 通常比视野右沿更靠左 ⇒ i1 == lim，与旧口径逐字一致；
       *   视口内事件超过 500 条时仍只画最靠右的 500 条（Pine max_lines_count 同义）。 */
      var hiEv = Math.max(0, i1);
      var bLo = 0, bHi = evs.length - 1, last = -1;
      while (bLo <= bHi) {
        var bMid = (bLo + bHi) >> 1;
        if (evs[bMid].t1 <= hiEv) { last = bMid; bLo = bMid + 1; } else bHi = bMid - 1;
      }
      if (last < 0) return 0;                      // 一条都没走到 ⇒ 不画（不偷看未来）
      var from = last - BOS_MAX + 1;
      if (from < 0) from = 0;
      var ctx = this.ctx;
      var lw = clamp(Math.round(c.w || 1), 1, 10);
      var drawn = 0, lastStroke = '';
      ctx.save();
      ctx.beginPath();
      ctx.rect(pp.x, pp.y, pp.w, pp.h);
      ctx.clip();
      ctx.setLineDash([]);
      ctx.lineWidth = lw;
      ctx.font = '600 10px ' + FONT;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (var i = from; i <= last; i++) {
        var ev = evs[i];
        if (ev.t1 > lim) continue;                // 兜底（二分已保证不越界）
        if (ev.t1 < i0 || ev.t0 > i1 + 1) continue;       // 不在视野里
        var x0 = this.x(ev.t0), x1 = this.x(ev.t1), yy = this.y(ev.p);
        if (!isFinite(x0) || !isFinite(x1) || !isFinite(yy)) continue;
        var col = (ev.dir === 1) ? c.colBull : c.colBear;
        ctx.strokeStyle = col;
        ctx.setLineDash(ev.kind === 'bos' ? BOS_DASH : []);   // G228：BOS 虚线 / CHoCH 实线
        ctx.beginPath();
        ctx.moveTo(x0, yy);
        ctx.lineTo(x1, yy);
        ctx.stroke();
        drawn++;
        lastStroke = col;
        if (c.lbl) {
          var mx = (x0 + x1) / 2;
          var ty = yy + (ev.dir === 1 ? -9 : 9);
          if (ty > pp.y + 6 && ty < pp.y + pp.h - 6) {
            ctx.fillStyle = col;
            ctx.fillText(ev.kind === 'choch' ? 'CHoCH' : 'BOS', mx, ty);
          }
        }
      }
      ctx.restore();
      return drawn;
    },

    /* ---------------- MACD 副图渲染（G155；G209 两条线可选；G221 恢复） ----------------
     * 画：**零轴 + 快线（MACD 线）+ 慢线（信号线）**，两条线各自受 lineOn / sigOn 控制；
     * 不画柱状图。值域只按**显示中的线**在可见区间内的极值算（并把 0 括进来），
     * 平移 / 缩放时副图自动重新适配。线宽固定 1px。 */
    _macdPaneDraw: function () {
      var mp = this.macdPane;
      if (!mp) return;
      var ctx = this.ctx, self = this;
      /* G225：跨级别时逐根从目标级别序列采样（_macdLvValAt），否则用当前级别的 _macdSeq */
      var cross = this._macdLvActive();
      var seq = cross ? null : this._macdSeq();
      var lineAt = cross ? function (j) { return self._macdLvValAt('macd', j); }
        : function (j) { return seq.macd[j]; };
      var sigAt = cross ? function (j) { return self._macdLvValAt('signal', j); }
        : function (j) { return seq.signal[j]; };
      var i0 = this.firstVisibleIndex();
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      var i, v;
      var cLine = this.macdLineColor();
      var cSig = this.macdSigColor();
      var cZero = this.macdZeroColor();
      var showLine = !!this.macd.lineOn, showSig = !!this.macd.sigOn;

      /* ① 值域：显示中的线在可见区间内的极值，并把 0 括进来 */
      var lo = 0, hi = 0, any = false;
      for (i = i0; i <= i1; i++) {
        if (showLine) {
          v = lineAt(i);
          if (v != null && isFinite(v)) { any = true; if (v < lo) lo = v; if (v > hi) hi = v; }
        }
        if (showSig) {
          v = sigAt(i);
          if (v != null && isFinite(v)) { any = true; if (v < lo) lo = v; if (v > hi) hi = v; }
        }
      }
      if (!any) { lo = -1; hi = 1; }
      if (hi - lo < 1e-9) {
        var pad0 = Math.max(1e-6, Math.abs(hi) * 0.5);
        lo -= pad0; hi += pad0;
      }
      var pd = (hi - lo) * 0.08;
      lo -= pd; hi += pd;
      this._macdLo = lo; this._macdHi = hi;
      var span = hi - lo;
      var yOf = function (p) { return mp.y + (hi - p) / span * mp.h; };
      var y0 = yOf(0);

      ctx.save();
      ctx.beginPath();
      ctx.rect(mp.x, mp.y, mp.w, mp.h);
      ctx.clip();

      /* ② 零轴 */
      ctx.strokeStyle = cZero;
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      ctx.beginPath();
      var yz = Math.round(y0) + 0.5;
      ctx.moveTo(mp.x, yz); ctx.lineTo(mp.x + mp.w, yz);
      ctx.stroke();

      /* ③ 两条线：各自按显示开关画（取值函数 lineAt / sigAt：同级直读数组，跨级逐根采样） */
      var drawSeries = function (get, color) {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.setLineDash([]);
        ctx.beginPath();
        var started = false;
        for (var j = i0; j <= i1; j++) {
          var w = get(j);
          if (w == null || !isFinite(w)) { started = false; continue; }
          var xx = self.x(j), yy = yOf(w);
          if (!started) { ctx.moveTo(xx, yy); started = true; }
          else ctx.lineTo(xx, yy);
        }
        ctx.stroke();
      };
      if (showLine) drawSeries(lineAt, cLine);
      if (showSig) drawSeries(sigAt, cSig);
      ctx.restore();

      /* ④ 右侧轴栏读数 + 与主图之间的 1px 分隔线 */
      var step = niceStep(span, Math.max(2, Math.floor(mp.h / 34)));
      var start = Math.ceil(lo / step) * step;
      ctx.save();
      ctx.fillStyle = C.axisText;
      ctx.textAlign = 'left';
      for (var t = start, guard = 0; t <= hi + 1e-9 && guard < 40; t += step, guard++) {
        var ty = yOf(t);
        if (ty < mp.y + 8 || ty > mp.y + mp.h - 2) continue;
        ctx.fillText(this._fmtInd(t, step), mp.x + mp.w + 7, ty);
      }
      ctx.restore();

      ctx.strokeStyle = C.gridStrong;
      ctx.lineWidth = 1;
      ctx.beginPath();
      var ysep = Math.round(mp.y - 3) + 0.5;
      ctx.moveTo(mp.x, ysep); ctx.lineTo(mp.x + mp.w, ysep);
      ctx.stroke();
      return { lo: lo, hi: hi, n: Math.max(0, i1 - i0 + 1) };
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

      /* 交易日分割线：有副图时竖线一路画到底（跨主图 + 副图），日期仍标在整块绘图区底部 */
      this._daySeparators(pl, this.macdPane ? pl : pp);
      this._timeGrid(pl);
      this._priceGrid(pp);
      /* 左侧留白：顶到可看边界时，边界左侧一律不画行情内容（K 线 / EMA / 持仓浮盈 / 画线），
       * 只保留坐标刻度，视觉上是一段干净的空白（不贴左缘）。 */
      var cut = this.leftCutX();
      if (cut > 0) { ctx.save(); ctx.beginPath(); ctx.rect(cut, 0, this.w - cut, this.h); ctx.clip(); }
      this._candles(pp);
      this._emaLine(pp);
      this._bosDraw(pp);               // G224：BOS / CHoCH 结构线（压在均线之上、画线与持仓之下）
      this._macdPaneDraw();            // G221：MACD 副图（零轴 + 快线 + 慢线）
      if (this.overlaysRender) this.overlaysRender(ctx, this);
      if (this.drawingsRender) this.drawingsRender(ctx, this);
      if (cut > 0) ctx.restore();
      this._nowLine(pl);
      if (this.mouse) this._crosshair(pl);
      /* 回退竖线（G161）：画在十字光标之后 —— 回退态下 app 会把 this.mouse 置空，
       * 两者本来也不会同时出现；放在这里是为了让它永远压在行情与画线之上。 */
      if (this.rewindIdx != null) this._rewindLine(pl);
      /* 画线层的轴栏价位标签（G150，2026-11-24）：由调用方挂上来，**必须画在十字光标之后** ——
       * 点中一条水平射线的那一刻，光标正好停在这条线的价位上，两个标签会重叠；
       * 要读到的是「这条线自己的价格」，所以它得压在光标标签（与最新价标签）上面。 */
      if (this.axisTagRender) this.axisTagRender(ctx, this);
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
      /* 周几放在最前方（2026-12-02 用户要求）。时间轴刻度与十字光标的时间标签共用这个格式，
       * 两处自然一致，不会出现「轴上带周几、光标上不带」。 */
      var wk = fmtWeek(t) + ' ';
      if (this.interval < 86400000) {
        return wk + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      }
      return wk + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    },

    _timeGrid: function (pl) {
      var ctx = this.ctx;
      var vc = this.visibleCount();
      /* 步长不再按固定 64px 估：标签前面多了「周X 」之后宽度涨了约 1/3，
       * 固定基数会让相邻刻度贴在一起。改成**实测一条标签的宽度**（+12px 间隙）再换算成根数，
       * 取整仍交给 niceIndexStep；64 作下限，保证不至于因为测到短样本反而变密。 */
      var sIdx = Math.min(this.maxIndex, Math.max(this.firstVisibleIndex(), 0));
      var sW = (this.data[sIdx] ? ctx.measureText(this._fmtTime(this.data[sIdx].t)).width : 64) + 12;
      var step = niceIndexStep(Math.max(1, Math.ceil(Math.max(64, sW) / this.cw)));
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
        /* 避让半径跟着标签实际宽度走（旧值 34 是按「MM-DD HH:MM」的半宽拍的） */
        for (var q = 0; q < dayLbl.length; q++) if (Math.abs(dayLbl[q] - x) < sW / 2 + 22) { hit = true; break; }
        if (hit) continue;                      // 让日期标注独占该处，避免两行字重叠
        var lbl = this._fmtTime(this.data[i].t);
        /* 边缘那一条本来是居中画、左右各裁掉半截 —— 标签加宽后，被裁掉的正好是「周X」。
         * 把文字横坐标钳进绘图区（两侧各留 2px），保证一条都读得全；刻度本身的位置不动。 */
        var halfW = ctx.measureText(lbl).width / 2;
        var tx = Math.min(Math.max(x, pl.x + halfW + 2), pl.x + pl.w - halfW - 2);
        ctx.fillText(lbl, tx, pl.y + pl.h + 12);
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

    /* 右侧轴栏的价格标签（G150，2026-11-24）：给画线层调用 —— 选中「水平射线」时
     * 在价格轴上标出它所在位置的价位（锁定后拖不动，只能靠这条标签读数）。
     * 几何 / 字号与上面「最新价」「十字光标」两个标签完全一致（贴 plot 右缘 +2、高 18、
     * 文字内缩 7、11px）；底色用调用方给的颜色（= 那条线自己的颜色，与线一眼对得上），
     * 字色按底色亮度自动取深 / 浅，浅色线（黄 / 青）也读得清。
     * 返回是否真的画了：价位不在可视区内 ⇒ false，轴栏不留悬空标签。 */
    drawPriceTag: function (ctx, price, color) {
      var p = Number(price);
      if (!isFinite(p) || !color) return false;
      var pl = this.plot;
      var y = this.y(p);
      if (!(y >= pl.y && y <= pl.y + pl.h)) return false;
      var label = p.toFixed(this.priceDigits);
      var dark = luminance(color) > 0.55;          // 浅底色 → 深字；深底色 → 白字
      ctx.save();
      ctx.font = '11px ' + FONT;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      var tw = ctx.measureText(label).width + 10;
      ctx.fillStyle = color;
      ctx.fillRect(pl.x + pl.w + 2, y - 9, tw, 18);
      ctx.fillStyle = dark ? '#131722' : '#fff';
      ctx.fillText(label, pl.x + pl.w + 7, y + 1);
      ctx.restore();
      return true;
    },

    /* ---------------- 回退竖线（G161，2026-11-26） ----------------
     * 回退模式下把「当前指针指着的那一根 K 线」标出来：一条贯穿主图 + 副图的长竖线。
     * 与十字光标刻意做出区分（否则用户分不清自己在挑起点还是在读数）：
     *   · 十字光标 = 虚线 + 灰色 + 横线 + 右轴价格 + 底部时间；
     *   · 回退竖线 = **实线 + 纯白 + 只有竖向**。
     * ★ 2026-11-26 凭用户要求：**这条线上不带任何文字**（原底部时间标签已删）。
     *   "指着哪一根"改由图例左侧那行时间/开高低收报出来 —— 那里本来就是读数区，
     *   再在盘面上压一个标签，既挡 K 线又和十字光标的时间标签混在一起。
     * 线宽固定 1px（与全局画线口径一致，不随缩放变粗）。
     * 只画在绘图区里（横向按 plot 裁剪）：右侧价格轴、左侧留白区都不画 ——
     * 竖线要落在一根真实 K 线上，落到留白里等于指着空气。 */
    _rewindLine: function (pl) {
      if (!this.data.length) return;
      var i = clamp(Math.round(this.rewindIdx), 0, this.data.length - 1);
      var ctx = this.ctx;
      var x = Math.round(this.x(i)) + 0.5;      // +0.5 压在设备像素中心，1px 才不会发虚
      var mp = this.macdPane || this.pricePane; // 有副图就一路画到副图底部
      var y0 = pl.y, y1 = mp.y + mp.h;
      ctx.save();
      ctx.beginPath();
      ctx.rect(pl.x, 0, pl.w, this.h);
      ctx.clip();
      ctx.strokeStyle = REWIND_COLOR;
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(x, y0);
      ctx.lineTo(x, y1);
      ctx.stroke();
      /* 顶端一个小三角：竖线很长，视线容易从中段飘出去，给个"这是选点线"的头 */
      ctx.fillStyle = REWIND_COLOR;
      ctx.beginPath();
      ctx.moveTo(x - 4, y0);
      ctx.lineTo(x + 4, y0);
      ctx.lineTo(x, y0 + 6);
      ctx.closePath();
      ctx.fill();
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

      /* 数值标签（G155 / G221）：主图区报价格、MACD 副图区报该处的指标读数 ——
       * 两个 pane 的纵轴不是同一个坐标系，若在副图里照报「价格」会给出远超区间的胡话。 */
      var mp = this.macdPane;
      var lp;
      if (mp && m.y >= mp.y) {
        var mlo = this._macdLo, mhi = this._macdHi;
        var mv = mhi - (m.y - mp.y) / (mp.h || 1) * (mhi - mlo);
        lp = this._fmtInd(mv, Math.abs(mhi - mlo) / 4);
      } else {
        lp = this.priceAt(m.y).toFixed(this.priceDigits);
      }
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

  /* ---- 旧字段兼容层（2026-11-13）----
   * 多条均线上线后，showEMA / emaLen / emaColor 这三个老名字统一映射到**第一条**：
   * 「指标」面板上那套静态控件管的仍然是第一条，自动化与回归用例也照旧读这三个名字。
   * 写到 emaLen 会走 setEMA（钳制 + 重算），与以前的语义逐字一致。 */
  Object.defineProperty(KLineChart.prototype, 'showEMA', {
    get: function () { var e = this.emas && this.emas[0]; return !!(e && e.on); },
    set: function (v) { var e = this.emas && this.emas[0]; if (e) e.on = !!v; },
    configurable: true
  });
  Object.defineProperty(KLineChart.prototype, 'emaLen', {
    get: function () { var e = this.emas && this.emas[0]; return e ? e.len : 20; },
    set: function (v) { this.setEMA({ len: v }); },
    configurable: true
  });
  Object.defineProperty(KLineChart.prototype, 'emaColor', {
    get: function () { var e = this.emas && this.emas[0]; return e ? e.color : '#ffd700'; },
    set: function (v) { this.setEMA({ color: v }); },
    configurable: true
  });

  global.KLineChart = KLineChart;
  global.ChartConst = C;                       // 当前生效的调色板（会被用户配色改写）
  global.ChartPaletteDefaults = COLOR_DEFAULTS; // 配色默认值（「恢复默认」与存档兜底共用）
  global.ChartColorUtil = { normHex: normHex, luminance: luminance };
})(window);
