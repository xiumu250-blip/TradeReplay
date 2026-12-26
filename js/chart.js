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
  /* ZigZag 单次回看的硬上限（原 G183）：Pine 官方脚本声明 max_bars_back=4900 ——
   * 走势一路单边时「上一次确认以来」可能横跨十几万根，不设上限的话每翻一次都要倒扫很久。 */
  var ZZ_BARS_BACK = 4900;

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
    /* ---- BOS / CHoCH（2026-12-22，G224）：用户提供的 Pine v6「BOS & CHoCH」移植 ----
     * 配置由 app 侧 BOS 归一层推过来（setBOS）；这里只存、算、画。
     *   on 总开关 / piv 摆动左右长度 / lbl 标签显隐（Pine showLabels）/
     *   colBull·colBear 两色 / w 线宽；G228 起线型固定（BOS 虚线 / CHoCH 实线，无可调项）。
     *   ★ 2026-12-24：新增「级别」level —— 跨级别判定（如在 1 分钟图上看 5 分钟级别的 CHoCH）：
     *     app 把目标级别（如 5 分）的自然聚合 K 线连同每根覆盖的基础K区间 { starts, ends } 推来，
     *     这里在目标级别 K 线上跑同一份 _bosBuild，再把每条事件换算成当前图表显示K坐标画出来。
     *     level = null ⇒ 按当前周期（原路径逐字不变）。判定口径见 _bosBuild 注释。
     * bosBars = app 写入的「当前周期闭合 K 线」（state.fullData），null 时退回 this.data；
     * bosLimit = 已确认的最后一根（回放前沿那个未走完的桶要扣掉，app 写 idx-1；否则 Infinity）。 */
    this.bos = {
      on: false, piv: 5, lbl: true,
      colBull: '#f77c80', colBear: '#42bda8', w: 1,
      level: null                  // 跨级别：{ mul, ms, bars, starts, ends }；null = 按当前周期
    };
    this._bosCache = null;         // { rows, n, sig, evs, ... }：摆动长度 / 数据 / 级别变了才重算
    this.bosBars = null;
    this.bosLimit = Infinity;
    this.ema = [];                 // 第一条（当前级别）的序列，_computeEMA 维护（旧测试读它）
    this._emaCache = {};           // 当前级别序列缓存：len → 数组
    /* ---- ZigZag 结构指标（2026-12-25 按用户要求加回；算法沿用 G183/G186 的官方库口径）----
     * 参数：depth（Pivot legs，默认 10）/ dev（反转幅度 %，默认 5）/
     *   project（投影枢轴，默认 true）/ show（显示折线，默认 true）/ col.zig（折线色，''=自动）。
     * ★ 2026-12-26 起严格无未来函数：序列按「已播放前缀 0..maxIndex」计算（只读 ≤ maxIndex 的 K 线），
     *   右侧 legs 根走完并确认前只画虚线投影，确认后才变实线；图上不写任何文字。
     * 默认关；关着时主图与从前逐像素一致。 */
    this.zz = {
      on: false, depth: 10, dev: 5, project: true, show: true,
      col: { zig: '' }
    };
    this._zzCache = null;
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
      this._zzCache = null;      // ZigZag 枢轴序列同样作废（按数据引用 + 参数签名重算）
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
    /* 主图占满整块绘图区（2026-12-24：MACD 副图已按用户要求永久删除，不再有主 / 副分区）。 */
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
    /* 跨级别取值（G225 从 _emaValAt 抽出，均线跨级别取样用）：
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
      /* 跨级别数据（app 侧算好推来）：字段不全一律当「不跨级」处理；null 显式传 = 退回当前周期 */
      if (opt.level !== undefined) {
        var lv = opt.level;
        c.level = (lv && typeof lv === 'object' && lv.bars && lv.starts && lv.ends &&
          lv.bars.length && lv.starts.length === lv.bars.length && lv.ends.length === lv.bars.length) ? lv : null;
      }
      if (this._bosSigOf(c) !== sig0) this._bosCache = null;
    },
    _bosSigOf: function (c) {
      var lv = c && c.level;
      return [c.piv, lv ? ('lv' + (lv.ms || 0)) : 'cur'].join('|');
    },
    /* 基础K下标 → 当前显示K下标（二分：第一根 _e > b 的显示K）。
     * 跨级别 BOS 把「目标级别的摆动点 / 突破根」换算到当前图表 K 线坐标时用；
     * 显示K没带 _s/_e（图表独立使用的老用法）⇒ 退化为同下标钳制。 */
    _dispIdxOfBase: function (b) {
      var d = this.data || [], n = d.length;
      if (!n) return 0;
      if (d[0]._s == null || d[0]._e == null) return clamp(Math.round(b) || 0, 0, n - 1);
      if (b < d[0]._s) return 0;
      var lo = 0, hi = n - 1, ans = n - 1;
      while (lo <= hi) {
        var mid = (lo + hi) >> 1;
        if (d[mid]._e > b) { ans = mid; hi = mid - 1; } else lo = mid + 1;
      }
      return ans;
    },
    _bosEvents: function () {
      var c = this.bos;
      if (!c || !c.on) return [];
      var lv = c.level || null;
      var rows = lv ? lv.bars : (this.bosBars || this.data || []);
      var n = rows.length;
      var sig = this._bosSigOf(c);
      var ca = this._bosCache;
      var dataRef = this.data;
      if (ca && ca.rows === rows && ca.n === n && ca.sig === sig && ca.dataRef === dataRef &&
          ca.barsRef === (lv ? lv.bars : null) && ca.startsRef === (lv ? lv.starts : null) &&
          ca.endsRef === (lv ? lv.ends : null)) return ca.evs;
      var evs;
      if (lv) {
        /* 跨级别：先在目标级别 K 线上跑同一份 Pine 口径，再把每条事件的
         *   t0 = 摆动点目标K  → 当前显示K（该目标K覆盖的第一根基K所在那根）
         *   t1 = 突破目标K    → 当前显示K（该目标K覆盖的最后一根基K所在那根 = 突破K收盘那根）
         * 原目标级别下标留在 lv0 / lv1（绘制时用 lv1 查目标K有没有收完 —— 见 _bosDraw）。
         * 映射单调不减 ⇒ t1 仍按升序，_bosDraw 里的二分照样成立。 */
        var m0 = new Array(n), m1 = new Array(n);
        for (var i = 0; i < n; i++) {
          m0[i] = this._dispIdxOfBase(lv.starts[i]);
          m1[i] = this._dispIdxOfBase(lv.ends[i]);
        }
        var raw = this._bosBuild(rows, c);
        evs = new Array(raw.length);
        for (var j = 0; j < raw.length; j++) {
          var e = raw[j];
          var d0 = m0[e.t0], d1 = m1[e.t1];
          if (d1 < d0) d1 = d0;
          evs[j] = { t0: d0, t1: d1, p: e.p, dir: e.dir, kind: e.kind, lv0: e.t0, lv1: e.t1 };
        }
      } else {
        evs = this._bosBuild(rows, c);
      }
      this._bosCache = {
        rows: rows, n: n, sig: sig, evs: evs, dataRef: dataRef,
        barsRef: lv ? lv.bars : null, startsRef: lv ? lv.starts : null, endsRef: lv ? lv.ends : null
      };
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


    /* ================= ZigZag 结构（2026-12-01 G183；同日 G186 换官方库逻辑）================= */
    /* 开关与参数（app 面板调用）—— 与 setEMA / setBOS 同一套口径：
     * 非法值一律忽略、不抛错、不写脏数据；改任何一项都让序列缓存失效。 */
    setZigZag: function (opt) {
      if (!this.zz) {
        this.zz = { on: false, depth: 10, dev: 5, project: true, show: true, col: { zig: '' } };
      }
      var z = this.zz;
      if (!opt || typeof opt !== 'object') return z;
      if (opt.on != null) z.on = !!opt.on;
      /* show 只管「折线本身」：关掉后投影虚线照画（官方 Show Zigzag 同义） */
      if (opt.show != null) z.show = !!opt.show;
      if (opt.project != null) z.project = !!opt.project;
      /* depth（Pivot legs）：官方 minval=2；上限 200 与本应用其它指标同一档。
       *   改大只是枢轴更少、线更粗，不会把算法喂爆。 */
      if (opt.depth != null && isFinite(opt.depth)) z.depth = clamp(Math.round(opt.depth), 2, 200);
      /* dev（Price deviation for reversals %）：官方 minval=0.00001、maxval=100 */
      if (opt.dev != null && isFinite(opt.dev)) z.dev = clamp(Number(opt.dev), 0.00001, 100);
      if (opt.col && typeof opt.col === 'object') {
        if (!z.col) z.col = { zig: '' };
        var raw = opt.col.zig;
        if (typeof raw === 'string') {
          if (raw === '') z.col.zig = '';                     // 空串＝自动，合法值
          else { var hex = normHex(raw); if (hex) z.col.zig = hex; }
        }
      }
      this._zzCache = null;
      return z;
    },
    /* 折线实际生效色：留空＝跟当前中性色的文字色（深底亮灰 / 浅底深灰，永远读得出） */
    zzLineColor: function () {
      var c = (this.zz && this.zz.col) || {};
      return normHex(c.zig) || C.text;
    },
    /* ---- 官方 Zig Zag 主体（2026-12-26 起严格「无未来」口径）----------------------
     * 两步（与官方库 ZigZag/9 同口径；唯一差别是右侧 legs 根必须已经走完才算确认）：
     *   ① 找枢轴：第 i 根是枢轴高 ⟺ 它 >= 左边 legs 根的最高价、且 > 右边 legs 根的最高价
     *      （低点同理取反）。左右各扫一遍单调队列，O(n)。
     *      「>= 左、> 右」这条不对等是刻意的：平台期（几根同价顶）取**最右**那根，
     *      免得同一段行情连出两个等高枢轴。
     *      ★ 候选只在 i + legs ≤ limit 时成立 —— 右侧 legs 根还没走完的点不算已确认枢轴，
     *        只由 _zzProject 画虚线；等后面的 K 把右侧补齐、条件仍满足，才变成实线枢轴。
     *   ② 走状态机：同向更极端就把段端点挪过来（官方 line.set_xy2 的语义）；
     *      反向必须走出 dev% 才确认新枢轴 —— 这就是 Zig Zag 与「连所有极值」的分水岭。
     * ★ 只读 data[0..limit]（limit = 已播放前沿 maxIndex，钳到数据末尾），limit 之后一根不看。
     * ---------------------------------------------------------------------------- */
    _zzStep: function (st, k, p, isHigh) {
      var ext = st.ext;
      if (!ext) {
        st.ext = { i: k, p: p, hi: isHigh };
        st.pivots.push(st.ext);
        st.dir = isHigh ? 1 : -1;
        return;
      }
      if (isHigh === ext.hi) {
        /* 同向：更极端 ⇒ 把这一段端点挪过来（替换末尾枢轴，不新增） */
        if (isHigh ? p > ext.p : p < ext.p) {
          st.ext = { i: k, p: p, hi: isHigh };
          st.pivots[st.pivots.length - 1] = st.ext;
        }
        return;
      }
      /* 反向：走出 dev% 才算反转成立，走不够就只当盘整，忽略这个枢轴 */
      var base = Math.abs(ext.p) || 1;
      var chg = isHigh ? (p - ext.p) / base * 100 : (ext.p - p) / base * 100;
      if (chg + 1e-12 < st.dev) return;
      st.ext = { i: k, p: p, hi: isHigh };
      st.pivots.push(st.ext);
      st.dir = isHigh ? 1 : -1;
    },
    /* 前缀构建：只读 data[0..limit]。候选确认要求右侧 legs 根都已在前缀内（i + legs ≤ limit）。
     * 返回状态机快照 { pivots, ext, dir, dev, undo }；undo 记录最后一个候选（= limit − legs）
     * 的那一步操作，供「最后一根实时K被改写」时原地撤销并重算这一个候选。 */
    _zzBuild: function (depth, dev, limit) {
      var L = (limit == null) ? (this.data.length - 1) : limit;
      if (L > this.data.length - 1) L = this.data.length - 1;
      var st = { pivots: [], ext: null, dir: 0, dev: dev, undo: null };
      if (L < 1) return st;
      var n = L + 1, d = this.data;
      var legs = Math.max(1, Math.floor(depth / 2));
      var candMax = L - legs;
      if (candMax < 0) return st;
      var cap = Math.min(legs, n - 1);
      var leftMaxH = new Float64Array(n), leftMinL = new Float64Array(n);
      var rightMaxH = new Float64Array(n), rightMinL = new Float64Array(n);
      var q = new Int32Array(n), head = 0, tail = 0, i;
      /* 正向：左边 cap 根的最高 / 最低（不含本根） */
      for (i = 0; i < n; i++) {
        while (head < tail && q[head] < i - cap) head++;
        leftMaxH[i] = head < tail ? d[q[head]].h : -Infinity;
        while (tail > head && d[q[tail - 1]].h <= d[i].h) tail--;
        q[tail++] = i;
      }
      head = 0; tail = 0;
      for (i = 0; i < n; i++) {
        while (head < tail && q[head] < i - cap) head++;
        leftMinL[i] = head < tail ? d[q[head]].l : Infinity;
        while (tail > head && d[q[tail - 1]].l >= d[i].l) tail--;
        q[tail++] = i;
      }
      /* 反向：右边 cap 根的最高 / 最低 */
      head = 0; tail = 0;
      for (i = n - 1; i >= 0; i--) {
        while (head < tail && q[head] > i + cap) head++;
        rightMaxH[i] = head < tail ? d[q[head]].h : -Infinity;
        while (tail > head && d[q[tail - 1]].h <= d[i].h) tail--;
        q[tail++] = i;
      }
      head = 0; tail = 0;
      for (i = n - 1; i >= 0; i--) {
        while (head < tail && q[head] > i + cap) head++;
        rightMinL[i] = head < tail ? d[q[head]].l : Infinity;
        while (tail > head && d[q[tail - 1]].l >= d[i].l) tail--;
        q[tail++] = i;
      }
      /* 状态机：候选按 i 递增进入（右侧 legs 根全部落在前缀内） */
      for (i = 0; i <= candMax; i++) {
        var up = d[i].h >= leftMaxH[i] && d[i].h > rightMaxH[i];
        var dn = d[i].l <= leftMinL[i] && d[i].l < rightMinL[i];
        if (!up && !dn) continue;
        /* 同一根两头都够（极窄的内包线）时按当前方向取舍：上行认高、下行认低 */
        if (up && dn) { if (st.dir < 0) up = false; else dn = false; }
        var len0 = st.pivots.length, ext0 = st.ext, dir0 = st.dir;
        if (up) this._zzStep(st, i, d[i].h, true);
        else this._zzStep(st, i, d[i].l, false);
        if (i === candMax) {
          if (st.pivots.length > len0) st.undo = { type: 1, oldExt: ext0, oldDir: dir0 };
          else if (st.ext !== ext0) st.undo = { type: 2, oldExt: ext0, oldDir: dir0 };
        }
      }
      return st;
    },
    /* 单个候选的增量判定（O(legs)：窗口直接扫；与批量构建的单调队列逐位等价） */
    _zzTryCandidate: function (c, i) {
      var d = this.data, legs = c.legs;
      var lh = -Infinity, ll = Infinity, rh = -Infinity, rl = Infinity;
      var j, b, a = i - legs; if (a < 0) a = 0;
      for (j = a; j < i; j++) { b = d[j]; if (b.h > lh) lh = b.h; if (b.l < ll) ll = b.l; }
      for (j = i + 1; j <= i + legs; j++) { b = d[j]; if (b.h > rh) rh = b.h; if (b.l < rl) rl = b.l; }
      var di = d[i];
      var up = di.h >= lh && di.h > rh;
      var dn = di.l <= ll && di.l < rl;
      if (!up && !dn) return null;
      if (up && dn) { if (c.dir < 0) up = false; else dn = false; }
      var len0 = c.pivots.length, ext0 = c.ext, dir0 = c.dir;
      if (up) this._zzStep(c, i, di.h, true); else this._zzStep(c, i, di.l, false);
      if (c.pivots.length > len0) return { type: 1, oldExt: ext0, oldDir: dir0 };
      if (c.ext !== ext0) return { type: 2, oldExt: ext0, oldDir: dir0 };
      return null;
    },
    _zzUndoLast: function (c) {
      var r = c.undo;
      if (!r) { c.undo = null; return; }
      if (r.type === 1) c.pivots.pop();
      else if (r.type === 2) c.pivots[c.pivots.length - 1] = r.oldExt;
      c.ext = r.oldExt; c.dir = r.oldDir; c.undo = null;
    },
    /* 前缀向前延伸（单步 / 少量推进）：只判新增候选，每根 O(legs) */
    _zzExtend: function (c, newL) {
      var end = newL - c.legs;
      if (end < 0) { c.candMax = -1; c.undo = null; }
      else if (end > c.candMax) {
        var start = Math.max(0, c.candMax + 1);
        for (var i = start; i <= end; i++) {
          var rec = this._zzTryCandidate(c, i);
          if (i === end) c.undo = rec;
        }
        c.candMax = end;
      }
      c.limit = newL;
      var lb = this.data[newL];
      c.lastH = lb ? lb.h : null; c.lastL = lb ? lb.l : null; c.lastC = lb ? lb.c : null;
    },
    /* 序列缓存：参数 / 数据引用 / 根数 / 前缀长度 limit 任一变化才重算。
     * ★ 2026-12-26：limit = 已播放前沿（maxIndex），只读 data[0..limit]，绝不引用未来 K 线；
     *   单步前进只增量确认新候选（O(legs)）；最后一张实时K被改写时只撤销并重算受影响的那一个候选。
     * ★ project 不进 key —— 它只影响渲染时的投影虚线，不改变已确认的枢轴。 */
    _zzSeq: function (limit) {
      var z = this.zz || {};
      var depth = clamp(Math.round(z.depth || 10), 2, 200);
      var dev = Number(z.dev);
      if (!isFinite(dev)) dev = 5;
      dev = clamp(dev, 0.00001, 100);
      var key = depth + '|' + dev;
      var n = this.data.length;
      var L = (limit == null) ? (n - 1) : Math.floor(limit);
      if (L > n - 1) L = n - 1;
      if (L < 0) L = 0;
      var legs = Math.max(1, Math.floor(depth / 2));
      var c = this._zzCache;
      if (c && c.key === key && c.raw === this.data && c.n === n && c.legs === legs) {
        if (c.limit === L) {
          var lb = this.data[L];
          var lh = lb ? lb.h : null, ll = lb ? lb.l : null, lc = lb ? lb.c : null;
          if (c.lastH !== lh || c.lastL !== ll || c.lastC !== lc) {
            /* 同一条前沿上最后一根被改写（实时合成中的周期K）：只重算受影响的那一个候选 */
            if (c.candMax >= 0) {
              this._zzUndoLast(c);
              c.undo = this._zzTryCandidate(c, c.candMax);
            }
            c.lastH = lh; c.lastL = ll; c.lastC = lc;
          }
          return c;
        }
        if (L > c.limit && (L - c.limit) <= 256) { this._zzExtend(c, L); return c; }
      }
      var st = this._zzBuild(depth, dev, L);
      st.key = key; st.raw = this.data; st.n = n; st.limit = L; st.legs = legs;
      st.candMax = (L >= legs) ? (L - legs) : -1;
      var b = this.data[L];
      st.lastH = b ? b.h : null; st.lastL = b ? b.l : null; st.lastC = b ? b.c : null;
      this._zzCache = st;
      return st;
    },
    /* 投影枢轴（官方 v9 的 projectionPivots）：最后一个已确认枢轴之后，
     * 找一个「左侧已是窗口极值、右侧还没确认」的候选点，且已走出 dev%，返回它。
     * ★ 2026-12-26：seq 是「前缀 ≤ maxIndex」算出来的（不含任何未来 K），这里再按视图右沿
     *   limit（≤ maxIndex）现算 —— 候选点只用 [last.i+1, limit] 这段已播放行情，不偷看未来。 */
    _zzProject: function (seq, limit) {
      var z = this.zz || {};
      if (!z.project) return null;
      var pv = seq.pivots;
      if (!pv.length) return null;
      var d = this.data, n = d.length;
      var last = null, li;
      for (li = pv.length - 1; li >= 0; li--) { if (pv[li].i <= limit) { last = pv[li]; break; } }
      if (!last) return null;
      var end = Math.min(limit, n - 1);
      var start = Math.max(last.i + 1, end - ZZ_BARS_BACK + 1);
      if (end < start) return null;
      var findHigh = !last.hi;                     // 最后枢轴是低点 ⇒ 现在找未确认的高点
      var legs = Math.max(1, Math.floor((z.depth || 10) / 2));
      var k = -1, best = findHigh ? -Infinity : Infinity, i;
      for (i = start; i <= end; i++) {
        if (findHigh) { if (d[i].h > best) { best = d[i].h; k = i; } }
        else { if (d[i].l < best) { best = d[i].l; k = i; } }
      }
      if (k < 0) return null;
      /* 候选点左侧不能有更极端的 —— 否则它只是半山腰一根普通 K 线，不是枢轴 */
      for (i = Math.max(0, k - legs); i < k; i++) {
        if (findHigh ? d[i].h > best : d[i].l < best) return null;
      }
      var base = Math.abs(last.p) || 1;
      var chg = findHigh ? (best - last.p) / base * 100 : (last.p - best) / base * 100;
      var dev = Number(z.dev);
      if (!isFinite(dev)) dev = 5;
      if (chg + 1e-12 < dev) return null;          // 还没走出反转幅度 ⇒ 不投影（官方同理）
      return { i1: last.i, p1: last.p, i2: k, p2: best, hi: findHigh };
    },
    /* 渲染：已确认折线（实线）+ 投影枢轴（虚线），全部落在价格区裁剪内、只用 maxIndex 以内的行情。
     * ★ 2026-12-26：实线枢轴与虚线候选都来自「前缀 ≤ maxIndex」的序列（无未来函数），
     *   虚线 = 右侧 legs 根还没走完 / 尚未被确认的候选，走完后确认即进实线。
     * 放在 _emaLine 之后：指标层叠在 K 线之上、又在画线层之下。
     * ★ 图上零文字（G184 用户口径）—— 别再往这里加 fillText。 */
    _zzDraw: function (pp) {
      if (!this.zz || !this.zz.on) return;
      if (this.hideIndicators) return;          // 「隐藏指标」门帘与均线 / BOS 同一个开关
      var seq = this._zzSeq(this.maxIndex);     // ★ 只算到已播放前沿：不引用任何未来 K 线
      var ctx = this.ctx;
      var i1 = Math.min(this.maxIndex, Math.ceil(this.offset + this.visibleCount()));
      if (i1 < 0) return;
      var i0 = this.firstVisibleIndex();
      var pv = seq.pivots;
      ctx.save();
      ctx.beginPath();
      ctx.rect(pp.x, pp.y, pp.w, pp.h);
      ctx.clip();
      ctx.strokeStyle = this.zzLineColor();
      ctx.lineWidth = 1.5;
      ctx.setLineDash([]);
      /* ---- 1. 已确认的 ZigZag 折线 ---- */
      if (this.zz.show && pv.length > 1) {
        var loB = 0, hiB = pv.length - 1, st = pv.length;
        while (loB <= hiB) {
          var mid = (loB + hiB) >> 1;
          if (pv[mid].i >= i0 - 1) { st = mid; hiB = mid - 1; } else loB = mid + 1;
        }
        ctx.beginPath();
        var started = false, cnt = 0;
        for (var q = Math.max(0, st - 1); q < pv.length; q++) {
          var pt = pv[q];
          if (pt.i > i1) break;
          var X = this.x(pt.i), Y = this.y(pt.p);
          if (!started) { ctx.moveTo(X, Y); started = true; } else ctx.lineTo(X, Y);
          cnt++;
        }
        if (cnt > 1) ctx.stroke();
      }
      /* ---- 2. 投影枢轴（虚线）：官方 v9 的 projectionPivots ---- */
      var pj = this._zzProject(seq, i1);
      if (pj && pj.i1 <= i1 && pj.i2 >= i0 - 1) {
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(this.x(pj.i1), this.y(pj.p1));
        ctx.lineTo(this.x(pj.i2), this.y(pj.p2));
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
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
     * ★ 2026-12-24：跨级别（如在 1 分图上看 5 分级别）时 evs 的 t0/t1 已由 _bosEvents 换算成
     *   当前显示K下标（另带 lv0 / lv1 = 目标级别下标）。额外一道确认：目标级别那根突破K
     *   必须已经收完（其覆盖的最后一根基K < baseLimit，即已播放）才画 —— 与 Pine 的
     *   barstate.isconfirmed 同一口径；目标级别低于当前周期、事件塌成同一根显示K时，
     *   线段至少给一根K宽，免得退化成零宽看不见。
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
      var lv = c.level || null;
      var cap = this.baseLimit;
      var capOn = (cap != null && isFinite(cap));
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
        /* 跨级别：目标级别那根突破K还没收完（它的最后一根基K尚未播放）⇒ 不画，不偷看未来 */
        if (lv && ev.lv1 != null && capOn && !(lv.ends[ev.lv1] < cap)) continue;
        if (ev.t1 < i0 || ev.t0 > i1 + 1) continue;       // 不在视野里
        var x0 = this.x(ev.t0), x1 = this.x(ev.t1), yy = this.y(ev.p);
        if (!isFinite(x0) || !isFinite(x1) || !isFinite(yy)) continue;
        if (ev.lv1 != null && ev.t1 === ev.t0) x1 = x0 + this.cw;   // 塌成同一根：至少画一根K宽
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

      /* 交易日分割线：竖线画在主图上，日期标在整块绘图区底部 */
      this._daySeparators(pl, pp);
      this._timeGrid(pl);
      this._priceGrid(pp);
      /* 左侧留白：顶到可看边界时，边界左侧一律不画行情内容（K 线 / EMA / 持仓浮盈 / 画线），
       * 只保留坐标刻度，视觉上是一段干净的空白（不贴左缘）。 */
      var cut = this.leftCutX();
      if (cut > 0) { ctx.save(); ctx.beginPath(); ctx.rect(cut, 0, this.w - cut, this.h); ctx.clip(); }
      this._candles(pp);
      this._emaLine(pp);
      this._zzDraw(pp);                // ZigZag 结构折线（叠在 K 线与均线之上、BOS / 画线之下）
      this._bosDraw(pp);               // G224：BOS / CHoCH 结构线（压在均线之上、画线与持仓之下）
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
      var y0 = pl.y, y1 = pl.y + pl.h;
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

      /* 数值标签：右轴按鼠标所在 y 换算成价格读数 */
      var lp = this.priceAt(m.y).toFixed(this.priceDigits);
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
