/* =========================================================
 * drawings.js —— 画线工具
 *  支持：线段 / 路径(折线) / 弧形 / 水平射线 / 水平线(横贯全图) / 测量 / 矩形 / 斐波那契回撤 / 文字 / 箭头 / 做多盈亏 / 做空盈亏
 *  锚点以 (K线索引 i, 价格 p) 存储，缩放平移后位置自动保持正确
 *  每种工具可自定义颜色与线型（实线/虚线），设置保存在本地
 * ========================================================= */
(function (global) {
  'use strict';

  var HANDLE_R = 5;
  var HIT = 6;
  var FONT = '-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';
  var FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
  /* 斐波那契每根水平线的独立颜色（2026-12-25 用户要求：「允许对斐波那契回调的每根线单独设置颜色」）。
   * 存在画线自己的 d.levelColors 上，与 d.levels 等长、按下标一一对应：
   *   ''        = 跟随整条画线的颜色 d.color（旧数据 / 新画线默认都是这个）
   *   '#rrggbb' = 该根线的独立颜色
   * 不改 d.levels 的元素类型（命中 / 框选 / 拖动 / 预览都按数字读它），
   * 旧数据零迁移、旧画线外观逐像素不变。 */
  var FIB_HEX6 = /^#[0-9a-fA-F]{6}$/;
  function normLevelColors(levels, colors) {
    var out = [], n = (levels && levels.length) ? levels.length : 0;
    for (var i = 0; i < n; i++) {
      var v = (colors && typeof colors[i] === 'string') ? colors[i].trim() : '';
      out.push(FIB_HEX6.test(v) ? v.toLowerCase() : '');
    }
    return out;
  }
  function levelColorAt(d, i) {
    var c = (d && d.levelColors && typeof d.levelColors[i] === 'string') ? d.levelColors[i] : '';
    return FIB_HEX6.test(c) ? c : (d.color || DEFAULT_COLOR);
  }
  var CFG_KEY = 'kline_replay_toolcfg_v1';
  var DEFAULT_COLOR = '#f0a020';
  /* 画线粗细（G139，2026-11-22 定稿）：**固定 1px，不设任何调整入口**。
   *  G136 曾做过「工具级可选线宽 + 工具栏下拉」，同日按用户要求整体撤掉 ——
   *  模型、存档字段、UI 三处一并删除，只留这个常量。所有画线工具
   *  （线段 / 趋势 / 水平射线 / 测量 / 矩形 / 文字 / 箭头 / 回撤）
   *  统一走它；斐波那契的 0.9× / 1.4× 倍数也乘它（→ 0.9 / 1.4，档间粗细关系不变）。
   *  选中 +0.8 / 悬停 +0.4 是「高亮手感」不是可配项，照旧留着。
   *  G139：0.8 → 1，与指标的 1px（G138）统一成同一个视觉厚度。 */
  var LINE_W = 1;
  /* 画布底色（与 chart.js PALETTES.dark.bg 一致）—— 只用于给「盈亏比数值」描一圈光晕，
   * 使其在无实心底色的前提下依然能压在 K 线 / 色带之上清晰可读 */
  var BG = '#131722';

  function dist(ax, ay, bx, by) {
    var dx = ax - bx, dy = ay - by;
    return Math.sqrt(dx * dx + dy * dy);
  }
  function distToSeg(px, py, x1, y1, x2, y2) {
    var dx = x2 - x1, dy = y2 - y1;
    var L = dx * dx + dy * dy;
    if (L === 0) return dist(px, py, x1, y1);
    var t = ((px - x1) * dx + (py - y1) * dy) / L;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return dist(px, py, x1 + t * dx, y1 + t * dy);
  }

  /* ---------- 框选删除的几何基元（G104，2026-11-06） ----------
   * 矩形统一用 {x0,y0,x1,y1}，且**保证 x0 ≤ x1 / y0 ≤ y1**（构造时归一）。
   * 只有四个小函数：点是否在框内 / 两矩形是否相交 / 两线段是否相交 /
   * 单条线段是否碰框（端点入框 **或** 与四条边线任一相交）。 */
  function rectNorm(ax, ay, bx, by) {
    return {
      x0: Math.min(ax, bx), y0: Math.min(ay, by),
      x1: Math.max(ax, bx), y1: Math.max(ay, by)
    };
  }
  function ptInRect(x, y, r) {
    return x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1;
  }
  function rectsOverlap(a, b) {
    return a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0;
  }
  /* 标准「跨立」判定：两条线段真正穿过彼此才算交（端点恰好落在对方身上由
   * 调用方先用 ptInRect 兜住，这里不必再管共线 / 相切那几种退化情形）。 */
  function segCross(ax, ay, bx, by, cx, cy, dx2, dy2) {
    function cr(ox, oy, px, py, qx, qy) { return (px - ox) * (qy - oy) - (py - oy) * (qx - ox); }
    var d1 = cr(cx, cy, dx2, dy2, ax, ay), d2 = cr(cx, cy, dx2, dy2, bx, by);
    var d3 = cr(ax, ay, bx, by, cx, cy), d4 = cr(ax, ay, bx, by, dx2, dy2);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
  }
  /* 线段 [x1,y1]→[x2,y2] 是否「碰」到框：端点入框，或从框边掠过（两端都在框外也算）。 */
  function segHitRect(x1, y1, x2, y2, r) {
    if (ptInRect(x1, y1, r) || ptInRect(x2, y2, r)) return true;
    return segCross(x1, y1, x2, y2, r.x0, r.y0, r.x1, r.y0)   // 上边
        || segCross(x1, y1, x2, y2, r.x1, r.y0, r.x1, r.y1)   // 右边
        || segCross(x1, y1, x2, y2, r.x0, r.y1, r.x1, r.y1)   // 下边
        || segCross(x1, y1, x2, y2, r.x0, r.y0, r.x0, r.y1);  // 左边
  }
  /* hex 颜色转 rgba（半透明填充用） */
  function hexA(hex, a) {
    var h = String(hex || DEFAULT_COLOR).replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h, 16);
    if (isNaN(n)) return 'rgba(240,160,32,' + a + ')';
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  /* 每种工具需要的锚点数
   * ★ path（G200，2026-12-13）：顶点数**不封顶** —— 999 表示「永远不自动成图」，
   *   点击只追加顶点、由右键收尾（app 的 contextmenu 分支）。别改成 2/3：
   *   app 里 `pts.length >= need` 一到就 finishPending，折线会被截成两点。 */
  var NEED = { segment: 2, path: 999, arc: 2, hline: 1, hlinefull: 1, fib: 2, text: 1, arrowup: 1, arrowdown: 1, measure: 2, rect: 2, longpnl: 3, shortpnl: 3 };

  /* 路径末端箭头（G201，2026-12-13）
   * 用户原话：「路径结尾带上箭头」。
   *  · 只画在**最后一个顶点**处，方向沿**最后一段**（p[n-2] → p[n-1]）；
   *  · 尺寸是固定像素（不乘 _zoomK）—— 与「线宽恒 1px」同一口径，
   *    缩放图表时折线和箭头一起停在同一个视觉重量上；
   *  · 末段比箭头还短时按「段长的 60%」缩箭头（下限 3px），
   *    免得一条小短线末尾挂着一只跟它一样长的大箭头。 */
  var PATH_HEAD_L = 10;        // 箭头长度（px，顶点到箭尖）
  var PATH_HEAD_RATIO = 0.4;   // 半宽 / 长度（总宽 = 0.8 × 长度）

  /* 画线归属：2026-11-29 起只有一张图，每条画线都画、都能点中 ——
   * 曾经为 SMT 分屏右图加的 d.side 归属与按侧过滤（G169）已随分屏功能整体删除，
   * 老数据里若还残留 side:'R' 字段，按普通字段忽略即可（不读、不判）。 */
  var RECT_FILL_A = 0.14;     // 矩形内部填充透明度（浅淡半透明，随颜色可调）
  /* 矩形中虚线（G200，2026-12-13）
   * 用户原话：「为矩形框提供一条非常淡的中虚线」。
   *  · 位置 = 矩形**垂直中点**的那一条横线（区域中价线），横跨整个矩形宽度；
   *  · 只有视觉，没有交互：不参与命中、没有手柄、锁不锁都一样画 ——
   *    它表达的是「这块区域的中位价」，不是可编辑的第三条边；
   *  · 「非常淡」是用透明度做出来的（透明度 0.3，只有填充色的两倍多），
   *    不靠加粗/改色，所以换成任何工具颜色都不会突然变抢眼；
   *  · 恒为虚线（与工具箱里的「实线/虚线」开关无关 —— 那条只管矩形填充的边框，
   *    而矩形本身无边框，中虚线若跟着变成实线就成了「中间横穿一条实线」，太吵）。 */
  var RECT_MID_A = 0.3;
  var RECT_MID_DASH = [4, 4];
  /* 矩形交互区（无边框设计）：
   *  RECT_CORNER_R —— 四角缩放半径（px）：距角点 < RECT_CORNER_R 为「角部缩放区」，
   *                  拖动时同时改变该角的横纵坐标（对角固定）；
   *  RECT_EDGE_W   —— 左右拉伸带宽（px）：距左/右边线 < RECT_EDGE_W 的整条竖边为「左右拉伸区」，
   *                  对应左右边线中点那枚正方形手柄；拖动仅横向伸缩，上下宽度恒定；
   *  RECT_BAND     —— 边缘抓取带宽（px）：距矩形任一边 < RECT_BAND 视为「边缘区」，可选中；
   *                  其中上/下边线区域为「整体拖动」，左右边线的余量同样整体拖动；
   *  RECT_EDGE_W_MIN —— 窄矩形（宽 ≤ 2×RECT_EDGE_W）的拉伸带宽（px）：这种矩形两侧边带
   *                  会互相重叠、盖满整条内部，收窄到 3px 后中间那段才能留给「整体拖动」。
   * 中心填充区（距各边均 ≥ RECT_BAND）不参与命中——直接点击视为点击图表。
   * 优先级：四角 > 左右拉伸 > 整体拖动 > 中心穿透（故 RECT_CORNER_R < RECT_EDGE_W）。 */
  var RECT_BAND = 8;
  var RECT_EDGE_W = 8;
  var RECT_EDGE_W_MIN = 3;
  var RECT_CORNER_R = 5;

  /* 弧形（2026-12-31 新增）：
   *  · 两点定弦（p1 → p2），第三个自由度是弧度 bulge（带符号，单位 = 弦长的倍数，0 = 直线）；
   *  · 渲染成二次贝塞尔：A=p1、B=p2，弧线中点 M = 弦中点 + 法线 × bulge × 弦长，
   *    控制点 C = 2M − 弦中点 ⇒ 曲线在 t=0.5 处精确穿过 M（拖拽时曲线中点贴着光标走）；
   *  · bulge 是比例而不是锚点 ⇒ 平移 / 缩放 / 切周期后随两端点一起变形，形状比例不变；
   *  · 成图默认带一点弧度（ARC_DEFAULT_BULGE），之后在「选择」态拖动弧线中间部分即可调弧度。 */
  var ARC_DEFAULT_BULGE = 0.11;   // 默认弧度平缓（2027-01-01：0.22 → 0.11，弧中点偏离弦约 11%）
  var ARC_BULGE_MIN = -3;
  var ARC_BULGE_MAX = 3;
  var ARC_SEGS = 40;          // 命中 / 框选时的采样段数（二次曲线极平缓，40 段误差 < 1px）

  /* 画线锁定（2026-11-01）：
   *  · 存在每条画线自己的 d.locked 上 —— 实例级、会话态，与画线数据同生命周期（不落盘）；
   *  · 锁定后：拖不动、缩不了、双击不进编辑器、Delete / 单独 Ctrl / 工具栏删除统统无效；
   *  · 仍然可以**左键选中**（否则「选中后右键菜单解除锁定」这条路就断了）；
   *  · **外观零变化**（2026-11-01 同日第二轮，用户要求「不要再加任何边框或图标标识」）：
   *    本体照常画，**不加外接框、不加四角角标、不加小锁徽标**，选中也不出手柄。
   *    锁定的唯一可见差别是「选中了也没有手柄」；点击它等同点空白 —— 屏幕照常平移，
   *    要解锁就走右键菜单（文案会变成「解除锁定」）。 */

  /* 文字框手动缩放（2026-10-24）：
   *  · 倍数存在**该条画线自己的** d.scale 上 —— 不进 toolCfg、不落 localStorage，
   *    故新建文字永远是默认尺寸，改一个框不会牵连任何别的框（一次性、实例级）；
   *  · 倍数与图表自身缩放 _zoomK 相乘 ⇒ 手动调过的框在图表放大缩小时仍按比例跟随；
   *  · 字号 / 行高 / 内边距 / 背景框全部由同一个 k 推导 ⇒ 内容与框同步伸缩，
   *    不会出现「框变大了字没变、里面一片空」或「字溢出框外」。 */
  var TEXT_SCALE_MIN = 0.4;    // 最小 40%：再小连手柄都抓不住，字也糊成一团
  var TEXT_SCALE_MAX = 6;      // 最大 600%：再大一块标注就吃掉整个绘图区
  var TEXT_SCALE_HANDLE = -7;  // 命中编码：文字框右下角缩放柄（与矩形 -1~-6 不冲突）
  /* 盈亏工具的「右边界水平拉伸柄」（G182，2026-11-30）。
   * 位置固定在 (矩形右边界 x = x(p2.i), 开仓线 y = y(p1.p)) 的交点 ——
   * 也就是用户圈出来的那一处。它只改**右边界索引**，一点价都不碰：
   *   · 上下界（止盈价 / 止损价）恒定 ⇒ 盈亏比、右侧刻度、离场判定全都不受影响；
   *   · 与「拖止盈/止损端点」（handle 1/2，横纵都能动）是两回事，互不抢：
   *     端点在右边界上但 y 是止盈/止损价，本柄的 y 是开仓价，除非价格退化否则不重合。
   * 命中半径比端点略大（方形 9px 半宽）：它是唯一的横向编辑入口，抓不准就等于没有。 */
  var PNL_EDGE_HANDLE = -8;    // 命中编码：盈亏工具右边界水平拉伸柄（与矩形 / 文字不冲突）
  var PNL_EDGE_R = 9;          // 命中半宽（px，方形判定）
  /* 拉伸柄的可用性判据（绘制与命中共用，一处改两处同时生效）。
   * **窄矩形让位**：左右边界相距不到 2×PNL_EDGE_R 时，右边缘上已经挤着止盈 / 止损两枚端点圆点，
   * 再塞一枚 9px 半宽的方头会互相抢命中 —— 而那种宽度下拉 TP / SL 端点本来就能改右边界
   * （handle 1/2 横纵通吃）。所以「空间不够就不提供这枚柄」，画也不画、判也不判。
   * 这条同时保住了既有语义：点矩形中部（含开仓线中点）永远不产生任何横向位移。 */
  function pnlEdgeOk(chart, d) {
    if (!d || !d.p1 || !d.p2) return false;
    return Math.abs(chart.x(d.p2.i) - chart.x(d.p1.i)) >= PNL_EDGE_R * 2;
  }

  function Drawings() {
    this.items = [];
    this.seq = 1;
    this.selectedId = null;
    this.hoverId = null;
    this.color = DEFAULT_COLOR;
    this.dash = false;
    this.tool = 'segment';
    /* 画线层可见性（2026-09-30 新增，原 Tab 键切换，2026-12-30 Tab 改绑路径工具）。
     * false = 正常显示；true = 「隐藏全部画线」——渲染阶段整层跳过、命中检测一律返回 null，
     * 于是隐藏的线条既看不见、也点不中（避免盲操作到看不见的图形）。
     * 只影响「显示与交互」，不删除任何数据：items 原样保留，可用 setVisible(true) 还原。
     * 纯会话态，不写 localStorage（刷新回到显示态）。 */
    this.hidden = false;
    /* 文字框缩放的三件常量对外暴露：app 里判「是不是缩放柄」不必再硬编码 -7 */
    this.TEXT_SCALE_MIN = TEXT_SCALE_MIN;
    this.TEXT_SCALE_MAX = TEXT_SCALE_MAX;
    this.TEXT_SCALE_HANDLE = TEXT_SCALE_HANDLE;
    /* 盈亏工具右边界拉伸柄：app 判命中 / 拿光标样式都走这个出口，不硬编码 -8 */
    this.PNL_EDGE_HANDLE = PNL_EDGE_HANDLE;
    /* 拉伸柄是否正被拖动（G182 的视觉反馈开关）。
     * app 在进入 pnlEdge 拖拽时置 true、onUp 第一行置 false —— 画线层只读它，不猜。 */
    this.pnlEdgeActive = false;
    this.toolCfg = this._loadCfg();
    this._applyCfg();
  }

  Drawings.prototype = {

    /* ---------- 工具配置（颜色 / 线型，按工具独立保存） ---------- */
    _loadCfg: function () {
      try {
        var o = JSON.parse(localStorage.getItem(CFG_KEY) || '{}');
        return o && typeof o === 'object' ? o : {};
      } catch (e) { return {}; }
    },
    _saveCfg: function () {
      try { localStorage.setItem(CFG_KEY, JSON.stringify(this.toolCfg)); } catch (e) { }
    },
    _applyCfg: function () {
      var c = this.toolCfg[this.tool];
      this.color = (c && c.color) || DEFAULT_COLOR;
      this.dash = !!(c && c.dash);
    },
    /* 切换当前工具（app.setTool 调用） */
    useTool: function (t) {
      this.tool = t;
      this._applyCfg();
      return { color: this.color, dash: this.dash };
    },
    /* 斐波那契默认比例（按工具类型独立保存） */
    getDefaultLevels: function (type) {
      var c = this.toolCfg[type];
      if (c && c.levels && c.levels.length) return c.levels.slice();
      return FIB_LEVELS.slice();
    },
    setDefaultLevels: function (type, levels) {
      var c = this.toolCfg[type] || {};
      c.levels = levels.slice();
      this.toolCfg[type] = c;
      this._saveCfg();
    },
    /* 每根线的默认颜色（与默认比例等长；'' = 跟随整条画线颜色） */
    getDefaultLevelColors: function (type) {
      var c = this.toolCfg[type];
      var levels = this.getDefaultLevels(type);
      return normLevelColors(levels, (c && c.levelColors) ? c.levelColors : null);
    },
    setDefaultLevelColors: function (type, colors) {
      var c = this.toolCfg[type] || {};
      var levels = (c.levels && c.levels.length) ? c.levels : this.getDefaultLevels(type);
      c.levelColors = normLevelColors(levels, colors);
      this.toolCfg[type] = c;
      this._saveCfg();
    },
    normLevelColors: normLevelColors,
    setToolColor: function (color) {
      this.color = color;
      var c = this.toolCfg[this.tool] || {};
      c.color = color;
      this.toolCfg[this.tool] = c;
      this._saveCfg();
    },
    setToolDash: function (dash) {
      this.dash = !!dash;
      var c = this.toolCfg[this.tool] || {};
      c.dash = this.dash;
      this.toolCfg[this.tool] = c;
      this._saveCfg();
    },

    /* ---------- 增删改 ---------- */
    add: function (item) {
      item.id = this.seq++;
      item.color = item.color || this.color;
      item.dash = (item.dash == null) ? this.dash : !!item.dash;
      item.locked = !!item.locked;     // 锁定标记（2026-11-01）：新建的画线默认不锁
      if (item.type === 'arc' && !(typeof item.bulge === 'number' && isFinite(item.bulge))) {
        item.bulge = ARC_DEFAULT_BULGE;   // 新弧形默认带一点弯（0 会看成直线段）
      }
      if (item.type === 'fib') {
        if (!item.levels || !item.levels.length) {
          item.levels = this.getDefaultLevels(item.type);
          item.levelColors = this.getDefaultLevelColors(item.type);
        } else {
          item.levelColors = normLevelColors(item.levels, item.levelColors);
        }
      }
      this.items.push(item);
      this.selectedId = item.id;
      return item;
    },
    remove: function (id) {
      this.items = this.items.filter(function (d) { return d.id !== id; });
      if (this.selectedId === id) this.selectedId = null;
    },
    removeSelected: function () {
      if (this.selectedId == null) return false;
      /* 锁定的画线不可删（2026-11-01）：Delete / Backspace / 单独 Ctrl / 工具栏「删除」
       * 全都经过这里 —— 一个闸门管住四条路。要删先解除锁定。 */
      if (this.isLocked(this.selectedId)) return false;
      this.remove(this.selectedId);
      return true;
    },
    clear: function () { this.items = []; this.selectedId = null; },

    /* ---------- 锁定（2026-11-01） ---------- */
    isLocked: function (id) {
      var d = this.getById(id);
      return !!(d && d.locked);
    },
    /* 当前选中项是否锁定 —— app 用它决定要不要给「已锁定」的提示文案 */
    lockedSelected: function () {
      return this.isLocked(this.selectedId);
    },
    setLocked: function (id, on) {
      var d = this.getById(id);
      if (!d) return false;
      d.locked = !!on;
      return true;
    },
    toggleLock: function (id) {
      var d = this.getById(id);
      if (!d) return null;
      d.locked = !d.locked;
      return d.locked;
    },
    /* 「清除全部画线」用：锁定项一律保留（2026-11-01）。
     * 锁定的本意就是防误删，若全清按钮能把锁定的线一起抹掉，锁就白上了。
     * 返回被真正清掉的条数，调用方据此提示「另有 N 条已锁定未清除」。 */
    clearUnlocked: function () {
      var keep = [], n = 0;
      for (var i = 0; i < this.items.length; i++) {
        if (this.items[i] && this.items[i].locked) keep.push(this.items[i]);
        else n++;
      }
      this.items = keep;
      if (this.selectedId != null && !this.getById(this.selectedId)) this.selectedId = null;
      return n;
    },

    /* ---------- 画线层可见性（原 Tab 切换，2026-09-30） ----------
     * setVisible(on)：on=false 隐藏、true 显示；toggleVisible() 翻转并返回「切换后是否可见」。
     * 隐藏时顺带清掉选中态与悬停态 —— 线条已经看不见，留着高亮只会让下一次显示时
     * 莫名冒出一个「上次选中的」框。数据（items）一个字都不动。 */
    setVisible: function (on) {
      this.hidden = !on;
      if (this.hidden) { this.selectedId = null; this.hoverId = null; }
      return !this.hidden;
    },
    toggleVisible: function () {
      return this.setVisible(this.hidden);
    },
    isHidden: function () { return !!this.hidden; },

    /* 删除全部测量标注（临时标注：点击其他位置自动消失），返回是否有删除 */
    removeMeasure: function () {
      var hit = false;
      for (var i = this.items.length - 1; i >= 0; i--) {
        /* 锁定的测量标注同样不自动消失（2026-11-01）：锁定＝不再被任何隐式规则动到 */
        if (this.items[i].type === 'measure' && !this.items[i].locked) { this.items.splice(i, 1); hit = true; }
      }
      if (hit && this.selectedId != null && !this.getById(this.selectedId)) this.selectedId = null;
      return hit;
    },
    getById: function (id) {
      for (var i = 0; i < this.items.length; i++) if (this.items[i].id === id) return this.items[i];
      return null;
    },

    /* ---------- 命中测试 ----------
     * 返回 {id, handle}  handle: 0/1/2 = 端点，-1 = 整体；
     * 矩形专属：-1~-4 四角缩放 / -5 左右拉伸 / -6 整体拖动
     * 文字专属：-7 右下角缩放（只改该条画线的 d.scale，不动锚点语义）
     *
     * 2026-09-27 重构（重叠图形命中优先级修复）：
     *  旧版把矩形放在所有工具之前全局判定，线段与矩形重叠时拖线会被矩形截胡
     *  （尤其矩形处于选中态时整块 -6 可命中，压住了实际位于上层的线段）。
     *  新版统一按「绘制顺序自顶向下」判定——items 数组顺序即绘制顺序，
     *  末尾元素渲染在最上层，命中检测也从最上层向下逐个尝试，谁在最上层且
     *  被实际命中谁就获胜；每个图形内部仍保持 手柄 → 盈亏止盈/止损整线 → 本体
     *  的优先级。矩形自身语义不变：未选中时中心穿透（视为点击图表）、
     *  已选中时整块可拖。
     *  另：当前选中项的端点手柄在全局最先判定——端点手柄是极小的编辑目标，
     *  选中态下即使被上层图形的边缘带/本体覆盖也必须能抓到（与用户拖动意图
     *  一致），其余情况一律以最上层实际命中为准。 */
    hitTest: function (chart, x, y) {
      /* 隐藏态：画线上不可见即不可交互 —— 直接判定「没命中」，
       * 否则用户会点中一条看不见的线、并在上面拖动而不自知。 */
      if (this.hidden) return null;
      /* 0a) 「文字」右下角缩放柄：**全图最高优先级**。
       *     只有选中的文字才有这枚柄，而它是画布上最小的编辑目标（方形 5px，
       *     且紧贴自己的 body 命中盒），若不抢在上层图形之前判定、不被 body 吞掉，
       *     用户几乎不可能拖到它。未选中的文字不参与 —— 先点选、再拖角。 */
      if (this.selectedId != null) {
        var stx = this.getById(this.selectedId);
        if (stx && stx.type === 'text' && stx.p1 && !stx.locked) {
          var scx = this._textCorner(chart, stx);
          if (dist(x, y, scx.x, scx.y) <= HANDLE_R + 4) {
            return { id: stx.id, handle: TEXT_SCALE_HANDLE };
          }
        }
      }
      /* 0) 选中项端点手柄全局优先（矩形无独立端点手柄，仍走统一 z 序判定） */
      if (this.selectedId != null) {
        var sel = this.getById(this.selectedId);
        if (sel && sel.type !== 'rect' && sel.type !== 'hlinefull' && sel.p1 && !sel.locked) {
          var spts = this._points(chart, sel);
          for (var si = 0; si < spts.length; si++) {
            if ((sel.type === 'longpnl' || sel.type === 'shortpnl') && si === 0) continue;
            if (dist(x, y, spts[si].x, spts[si].y) <= HANDLE_R + 3) {
              return { id: sel.id, handle: si };
            }
          }
        }
      }
      /* 1) 自顶向下逐个判定（items 末尾 = 最上层） */
      for (var i = this.items.length - 1; i >= 0; i--) {
        var d = this.items[i];
        if (!d || !d.p1) continue;
        /* 锁定项（2026-11-01）：只报「本体命中 handle = -1」，一个手柄都不吐。
         * 理由：所有负编码（矩形角点 / 左右拉伸 / 文字缩放柄）与端点索引在 app 里
         * 都会被翻译成「拖拽模式」，而锁定的第一原则是拖不动；本体命中足以让
         * 左键选中它（解锁的前置条件），也足以让右键菜单认出点的是哪一条。 */
        if (d.locked) {
          if (d.type === 'rect') {
            if (this._hitRect(chart, d, x, y, this.selectedId === d.id) != null) {
              return { id: d.id, handle: -1 };
            }
          } else if (this._hitBody(chart, d, x, y)) {
            return { id: d.id, handle: -1 };
          }
          continue;
        }
        if (d.type === 'rect') {
          /* 无边框矩形：未选中仅边缘区可命中，中心穿透；已选中整块可拖 */
          var hr = this._hitRect(chart, d, x, y, this.selectedId === d.id);
          if (hr != null) return { id: d.id, handle: hr };
          continue;
        }
        var pts = this._points(chart, d);
        /* 盈亏工具：**右边界水平拉伸柄**（G182）—— 判在端点之前。
         * 它固定在 (右边界, 开仓线) 交点，与止盈/止损端点的 y 不同，正常情况下互不抢占；
         * 退化情形（止盈价 == 开仓价）时让位给端点 —— 那不是「拉宽窄」的场景。
         * 未选中也参与判定：和端点圆点同一口径（图上本来就看得到那枚方头），
         * 先点选再拖没有必要多一步。 */
        if ((d.type === 'longpnl' || d.type === 'shortpnl') && pnlEdgeOk(chart, d)) {
          var exX = chart.x(d.p2.i), exY = chart.y(d.p1.p);
          if (Math.abs(x - exX) <= PNL_EDGE_R && Math.abs(y - exY) <= PNL_EDGE_R &&
              Math.abs(y - chart.y(d.p2.p)) > PNL_EDGE_R) {
            return { id: d.id, handle: PNL_EDGE_HANDLE };
          }
        }
        /* 水平线横贯全图，不提供端点手柄 */
        if (d.type !== 'hlinefull') {
          for (var pi = 0; pi < pts.length; pi++) {
            /* 盈亏工具：开仓点固定，不提供单独手柄（点开仓线 = 整体拖动） */
            if ((d.type === 'longpnl' || d.type === 'shortpnl') && pi === 0) continue;
            if (dist(x, y, pts[pi].x, pts[pi].y) <= HANDLE_R + 3) {
              return { id: d.id, handle: pi };
            }
          }
        }
        /* 盈亏工具：命中整条「止盈线 / 止损线」（不限于端点）即可单独拖动调整 */
        if (d.type === 'longpnl' || d.type === 'shortpnl') {
          var pp = pts;
          if (pp[0] && pp[1]) {
            var pxa = Math.min(pp[0].x, pp[1].x) - HIT, pxb = Math.max(pp[0].x, pp[1].x) + HIT;
            if (x >= pxa && x <= pxb) {
              if (pp[2] && Math.abs(y - pp[2].y) <= HIT) return { id: d.id, handle: 2 };   // 止损线
              if (Math.abs(y - pp[1].y) <= HIT) return { id: d.id, handle: 1 };           // 止盈线
              /* 开仓线/左边界：固定不动，不提供拖动（命中后落到矩形 body 仅选中） */
            }
          }
        }
        if (this._hitBody(chart, d, x, y)) return { id: d.id, handle: -1 };
      }
      return null;
    },
    /* 矩形（无边框）专属命中：返回 handle 语义编码，未命中返回 null
     *  判定区域（全部以矩形外接盒为基准）：
     *   1) 四角缩放区：距角点 < RECT_CORNER_R（同时贴近纵边与横边）→ 沿该角自由缩放
     *      -1 左上 / -2 右上 / -3 右下 / -4 左下；
     *   2) 左右拉伸区：距左/右边线 < RECT_EDGE_W 的整条竖边（角点区之外）
     *      → -5，拖拽仅左右拉伸、上下宽度恒定；
     *   3) 上/下边缘区及左右边线余量 → -6 整体拖动；
     *   4) 中心填充区（距四边均 ≥ RECT_BAND）：
     *      · 未选中（selected=false）→ 返回 null，视为点击图表，不触发矩形交互；
     *      · 已选中（selected=true） → 返回 -6，整块任意位置均可整体拖动平移。
     *        （矩形无边框，边缘带不可见，若选中后仍要求精确点中 8px 窄带才能平移，
     *          用户几乎无法完成整体拖动——故选中态下放开中心区。）
     *  优先级：四角 > 左右拉伸 > 整体拖动 > 中心（未选中时穿透 / 已选中时整体拖动）。 */
    _hitRect: function (chart, d, x, y, selected) {
      var p = this._points(chart, d);
      var x0 = Math.min(p[0].x, p[1].x), x1 = Math.max(p[0].x, p[1].x);
      var y0 = Math.min(p[0].y, p[1].y), y1 = Math.max(p[0].y, p[1].y);
      var wn = x1 - x0, hn = y1 - y0;
      var nearL = Math.abs(x - x0), nearR = Math.abs(x - x1);
      var nearT = Math.abs(y - y0), nearB = Math.abs(y - y1);
      /* 1) 四角缩放：距角点 RECT_CORNER_R 内 → 优先级最高（该半径小于左右拉伸带宽度，
       *    保证只有在真正落在角上时才缩放；离角稍远一点即回落到左右拉伸/整体拖动）
       * ★ 2026-11-30（G174）窄矩形修复：矩形比 2×RECT_CORNER_R 还窄时，左右两侧会**同时**
       *   落进角点半径，旧版按写死的 -1/-2/-3/-4 顺序判定 ⇒ 恒定「左优先」，抓右上角被抓成
       *   左上角，于是被拖的是左边缘、右边缘不动，看着就是「抓右边结果左边跳」。
       *   这里改成：两侧都够得着时取**更近的那一侧**；上下同理。宽矩形两侧只有一侧够得着，
       *   结果与旧版逐字一致。 */
      var sideX = null;
      if (nearL <= RECT_CORNER_R && nearR <= RECT_CORNER_R) sideX = (nearL <= nearR) ? 'L' : 'R';
      else if (nearL <= RECT_CORNER_R) sideX = 'L';
      else if (nearR <= RECT_CORNER_R) sideX = 'R';
      var sideY = null;
      if (nearT <= RECT_CORNER_R && nearB <= RECT_CORNER_R) sideY = (nearT <= nearB) ? 'T' : 'B';
      else if (nearT <= RECT_CORNER_R) sideY = 'T';
      else if (nearB <= RECT_CORNER_R) sideY = 'B';
      if (sideX && sideY) {
        if (sideX === 'L') return sideY === 'T' ? -1 : -4;   // 左上 / 左下
        return sideY === 'T' ? -2 : -3;                      // 右上 / 右下
      }
      /* 2) 左右拉伸：命中左右边线整条竖边（与正方形手柄位置一致，仅左右方向生效）
       * ★ G174：窄矩形（宽 ≤ 2×RECT_EDGE_W）里两侧边带会**互相重叠、盖满整条内部**。
       *   若还是一律报 -5，已选中的窄矩形一按就变拉伸、边缘立刻跳一格 —— 想挪位置
       *   却变成改宽度，这就是「错位」的另一半来源。窄矩形的拉伸带因此收窄到
       *   RECT_EDGE_W_MIN（真的贴着某条边才算拉伸），中间那段让给「整体拖动」。 */
      if (nearL <= RECT_EDGE_W || nearR <= RECT_EDGE_W) {
        var narrow5 = (wn <= RECT_EDGE_W * 2);
        var tol5 = narrow5 ? RECT_EDGE_W_MIN : RECT_EDGE_W;
        var nearEdge5 = (nearL <= tol5 || nearR <= tol5);
        if (!(narrow5 && selected && x > x0 && x < x1 && !nearEdge5) &&
            y >= y0 - RECT_BAND && y <= y1 + RECT_BAND) return -5;
      }
      /* 3) 上/下边缘区：整体拖动（不改变形状） */
      if ((nearT <= RECT_BAND || nearB <= RECT_BAND) && x >= x0 - RECT_BAND && x <= x1 + RECT_BAND) return -6;
      /* 4) 左右边线的边缘余量（超出拉伸带的宽度）→ 整体拖动 */
      if (nearL <= RECT_BAND || nearR <= RECT_BAND) {
        if (y >= y0 - RECT_BAND && y <= y1 + RECT_BAND) return -6;
      }
      /* 矩形过小（长或宽不足 2*RECT_BAND）时边缘带可能完全覆盖 → 兜底整体拖动 */
      if (wn <= RECT_BAND * 2 || hn <= RECT_BAND * 2) {
        return (x >= x0 - RECT_BAND && x <= x1 + RECT_BAND && y >= y0 - RECT_BAND && y <= y1 + RECT_BAND) ? -6 : null;
      }
      /* 5) 中心填充区：已选中时可整体拖动；未选中时穿透（视为点击图表） */
      if (selected && x >= x0 && x <= x1 && y >= y0 && y <= y1) return -6;
      return null;
    },
    _hitBody: function (chart, d, x, y) {
      var p = this._points(chart, d);
      if (d.type === 'hline') {
        // 仅命中锚点右侧（延伸方向）的水平段
        var hx = chart.x(d.p1.i);
        return x >= hx - HIT && Math.abs(y - chart.y(d.p1.p)) <= HIT;
      }
      if (d.type === 'hlinefull') {
        // 水平线：横贯整个价格区，任意横向位置都可命中
        var hpl = chart.plot;
        return x >= hpl.x - HIT && x <= hpl.x + hpl.w + HIT && Math.abs(y - chart.y(d.p1.p)) <= HIT;
      }
      if (d.type === 'arc') {
        /* 弧形：命中 = 落在弧线（按二次贝塞尔采样成折线）任意一段上；
         * 命中后走 body 拖动 —— 对弧形来说那就是「拉中间调弧度」。 */
        var asg = this._arcSegs(chart, d, ARC_SEGS);
        for (var asi = 0; asi < asg.length; asi++) {
          if (distToSeg(x, y, asg[asi][0], asg[asi][1], asg[asi][2], asg[asi][3]) <= HIT) return true;
        }
        return false;
      }
      if (d.type === 'measure') {
        // 测量工具：命中半透明矩形内部（含边缘容差）
        var mx0 = Math.min(p[0].x, p[1].x), mx1 = Math.max(p[0].x, p[1].x);
        var my0 = Math.min(p[0].y, p[1].y), my1 = Math.max(p[0].y, p[1].y);
        return x >= mx0 - HIT && x <= mx1 + HIT && y >= my0 - HIT && y <= my1 + HIT;
      }
      if (d.type === 'longpnl' || d.type === 'shortpnl') {
        /* 盈亏工具（2026-12-30，用户要求）：**仅边缘算交互**，背景填充区视为交互屏幕。
         * 可交互的边缘 = 开仓 / 止盈 / 止损三条横线（容差 HIT）
         *              + 左边界 / 右边界两条竖边（容差 HIT）。
         * 红 / 绿半透明填充内部（含离场虚线所覆盖的背景）一律不再命中 ——
         * 于是点 / 拖背景 = 点空白：清选中、拖屏幕平移、右键弹限价单菜单。
         * （止盈 / 止损线本身在 hitTest 里先被判成端点整线 handle 1/2；
         *   这里的三横只兜底开仓线与锁定态。） */
        var pX1 = p[0].x, pX2 = p[1] ? p[1].x : p[0].x;
        var pnX0 = Math.min(pX1, pX2), pnX1 = Math.max(pX1, pX2);
        var pnYs = [p[0].y];
        if (p[1]) pnYs.push(p[1].y);
        if (p[2]) pnYs.push(p[2].y);
        var pnY0 = Math.min.apply(null, pnYs), pnY1 = Math.max.apply(null, pnYs);
        /* 横边：三条水平线 ±HIT */
        if (x >= pnX0 - HIT && x <= pnX1 + HIT) {
          for (var yh = 0; yh < pnYs.length; yh++) {
            if (Math.abs(y - pnYs[yh]) <= HIT) return true;
          }
        }
        /* 竖边：左右边界 ±HIT（上下不超过三线覆盖的高度） */
        if (y >= pnY0 - HIT && y <= pnY1 + HIT) {
          if (Math.abs(x - pnX0) <= HIT || Math.abs(x - pnX1) <= HIT) return true;
        }
        return false;
      }
      if (d.type === 'rect') {
        /* 矩形（无边框）：统一走 _hitRect 判定——未选中时仅边缘区可命中（中心穿透），
         * 已选中时整块可命中（中心区整体拖动）；此处仅作兜底，语义与 hitTest 保持一致 */
        return this._hitRect(chart, d, x, y, this.selectedId === d.id) != null;
      }
      if (d.type === 'segment' || d.type === 'trend') {
        return distToSeg(x, y, p[0].x, p[0].y, p[1].x, p[1].y) <= HIT;
      }
      /* 路径（G200）：命中 = 落在**任意一段**线上 */
      if (d.type === 'path') {
        for (var qi = 0; qi + 1 < p.length; qi++) {
          if (distToSeg(x, y, p[qi].x, p[qi].y, p[qi + 1].x, p[qi + 1].y) <= HIT) return true;
        }
        return false;
      }
      if (d.type === 'fib') {
        var p1p = d.p1.p, p2p = d.p2.p;
        var levels = (d.levels && d.levels.length >= 2) ? d.levels : FIB_LEVELS;
        var fx0 = Math.min(p[0].x, p[1].x), fx1 = Math.max(p[0].x, p[1].x);
        for (var li = 0; li < levels.length; li++) {
          var price = p1p + (p2p - p1p) * levels[li];
          var ly = chart.y(price);
          if (distToSeg(x, y, fx0, ly, fx1, ly) <= HIT) return true;
        }
        return false;
      }
      if (d.type === 'text') {
        /* 命中盒与渲染共用 _textBox（同一套尺寸，含统一缩放系数 k），不会再漂移 */
        var tb = this._textBox(chart.ctx, chart, d);
        var yc = p[0].y - tb.bh / 2;
        return x >= p[0].x && x <= p[0].x + tb.w && y >= yc && y <= yc + tb.bh;
      }
      if (d.type === 'arrowup' || d.type === 'arrowdown') {
        /* 命中盒随箭头一起缩放：下限 6px 保证极小箭头仍能被点中 */
        var tol = Math.max(6, 13 * this._zoomK(chart));
        return Math.abs(x - p[0].x) <= tol && Math.abs(y - p[0].y) <= tol;
      }
      return false;
    },
    _points: function (chart, d) {
      /* ★ 路径（G200，2026-12-13）：顶点是一整组数组（d.pts），逐点映射 ——
       * 这里做成**唯一入口**，于是手柄、命中、框选、预览全都自动跟着变长，
       * 不必在每处各写一遍「路径有多少个点」。p1 / p2 只是首尾别名（同对象引用），
       * 给那些「只知道 p1/p2」的老代码留个落脚点。 */
      if (d.pts && d.pts.length) {
        var arr = [];
        for (var q = 0; q < d.pts.length; q++) {
          var v = d.pts[q];
          if (v && v.i != null) arr.push({ x: chart.x(v.i), y: chart.y(v.p) });
        }
        return arr;
      }
      var a = [{ x: chart.x(d.p1.i), y: chart.y(d.p1.p) }];
      if (d.p2) a.push({ x: chart.x(d.p2.i), y: chart.y(d.p2.p) });
      if (d.p3) a.push({ x: chart.x(d.p3.i), y: chart.y(d.p3.p) });
      return a;
    },

    /* ================= 框选删除（G104，2026-11-06） =================
     * 命中口径 = **穿框即算**（与 Windows 资源管理器框选、AutoCAD 的「交叉选择」一致）：
     *   · 画线有任何一段落进框内 → 命中；
     *   · 只是从框边掠过、两端都在框外（框边经过这条线）→ 同样命中；
     *   · 完全在框外 → 保留。
     * 因此判定必须走**真实几何**，不能只比外接盒：一条从左上划到右下的长斜线，
     * 外接盒整个罩住选框，但它本身根本不经过框 —— 只比外接盒就会把它误删。
     *
     * 两类图形按「可见即所占区域」处理（走 _areaOf 的面积相交，而不是线几何）：
     *   · rect    —— 无边框设计，画面上只有中间那层半透明填充，**没有可"掠过"的边线**；
     *   · measure / text / arrow —— 有半透明块 / 方框 / 实心图标，占的是面积。
     *   面积相交 = 外接盒相交，对这几个类型就是最贴近眼睛的判据。
     *
     * 锁定项**不在这里过滤**：几何判定只回答「碰没碰到」，
     * 「锁定的不删」由 boxDelete 按 d.locked 统一执行（与 removeSelected /
     * clearUnlocked 同一口径 —— 全项目只有这一条铁律：锁住的不被任何规则删掉）。
     * ============================================================== */

    /* 一条画线在屏幕上实际画出的**线段**集合（判定「框边擦过」用）。
     * 没有线段可言的类型（rect / text / arrow / measure）返回空数组，交给 _areaOf。 */
    _segsOf: function (chart, d) {
      var p = this._points(chart, d), pl = chart.plot, out = [], i;
      switch (d.type) {
        case 'segment':
          if (p[1]) out.push([p[0].x, p[0].y, p[1].x, p[1].y]);
          break;
        /* 弧形：按贝塞尔采样成折线段，框选「擦过弧线任一段」即算碰到 */
        case 'arc':
          out = this._arcSegs(chart, d, 24);
          break;
        /* 路径（G200）：每一段都是真实线段 —— 框选才能「擦过任意一段就算碰到」 */
        case 'path':
          for (i = 0; i + 1 < p.length; i++) {
            out.push([p[i].x, p[i].y, p[i + 1].x, p[i + 1].y]);
          }
          break;
        /* trend = 双向延伸（仅历史数据里还有）：与 _segment(extend=true) 同一套算法 */
        case 'trend':
          if (!p[1]) break;
          var dxT = p[1].x - p[0].x, dyT = p[1].y - p[0].y;
          if (Math.abs(dxT) < 0.01) {
            out.push([p[0].x, pl.y - 20, p[0].x, pl.y + pl.h + 20]);
          } else {
            var kT = dyT / dxT, xa = pl.x - 20, xb = pl.x + pl.w + 20;
            out.push([xa, p[0].y + (xa - p[0].x) * kT, xb, p[0].y + (xb - p[0].x) * kT]);
          }
          break;
        /* 水平射线：锚点 K 线 → 主图右边界（与 _hline 一致，只向右） */
        case 'hline':
          out.push([chart.x(d.p1.i), chart.y(d.p1.p), pl.x + pl.w, chart.y(d.p1.p)]);
          break;
        /* 水平线：横贯整个价格区（与 _hlinefull 一致，左右都延伸） */
        case 'hlinefull':
          out.push([pl.x, chart.y(d.p1.p), pl.x + pl.w, chart.y(d.p1.p)]);
          break;
        case 'fib': {
          if (!p[1]) break;
          var lv1 = (d.levels && d.levels.length >= 2) ? d.levels : FIB_LEVELS;
          var xsF = Math.min(p[0].x, p[1].x);
          var xeF = Math.max(Math.max(p[0].x, p[1].x), xsF + 28);   // 与 _fib 同口径
          for (i = 0; i < lv1.length; i++) {
            var yF = chart.y(d.p1.p + (d.p2.p - d.p1.p) * lv1[i]);
            out.push([xsF, yF, xeF, yF]);
          }
          break;
        }
        /* 盈亏工具：开仓 / 止盈 / 止损三条横线（横向范围 = 开仓 x → 右边界 x） */
        case 'longpnl':
        case 'shortpnl': {
          if (!p[1]) break;
          var x0N = Math.min(p[0].x, p[1].x), x1N = Math.max(p[0].x, p[1].x);
          out.push([x0N, p[0].y, x1N, p[0].y]);
          out.push([x0N, p[1].y, x1N, p[1].y]);
          if (p[2]) out.push([x0N, p[2].y, x1N, p[2].y]);
          break;
        }
      }
      return out;
    },

    /* 一条画线在屏幕上占据的**面积**（矩形框选判定用）；纯线类返回 null。 */
    _areaOf: function (chart, d) {
      var p = this._points(chart, d);
      if (d.type === 'rect' || d.type === 'measure') {
        if (!p[1]) return null;
        return rectNorm(p[0].x, p[0].y, p[1].x, p[1].y);
      }
      if (d.type === 'text') {
        var tr = this._textRect(chart, d);
        return rectNorm(tr.x, tr.y, tr.x + tr.w, tr.y + tr.h);
      }
      if (d.type === 'arrowup' || d.type === 'arrowdown') {
        /* 与 _arrow 的几何同口径：整体半高 = (头部 9s + 箭身 13s) / 2，半宽 = 头部 8s */
        var s = this._zoomK(chart);
        return rectNorm(p[0].x - 8 * s, p[0].y - 11 * s, p[0].x + 8 * s, p[0].y + 11 * s);
      }
      return null;
    },

    /* 单条画线是否被框「碰到」——线段穿框，或面积与框相交，二者任一成立即算命中 */
    intersectsRect: function (chart, d, r) {
      if (!d || !d.p1 || !r) return false;
      var segs = this._segsOf(chart, d), i;
      for (i = 0; i < segs.length; i++) {
        var s = segs[i];
        if (segHitRect(s[0], s[1], s[2], s[3], r)) return true;
      }
      var a = this._areaOf(chart, d);
      return !!(a && rectsOverlap(a, r));
    },

    /* 框选删除的**判定入口**：返回 { ids, locked }
     *   ids    —— 要删的画线 id（已排除锁定项）
     *   locked —— 落在框内、但因锁定而保留的条数
     * 只判定、不落地：删不删、怎么删、清不清选中态，由 app 拿 ids 走 removeIds()。
     * 这样「锁定不删」这条规则只有一处实现（下面的 d.locked 判断），
     * 与 removeSelected / clearUnlocked 完全同口径。 */
    boxDelete: function (chart, r) {
      var ids = [], locked = 0, i, d;
      for (i = 0; i < this.items.length; i++) {
        d = this.items[i];
        if (!this.intersectsRect(chart, d, r)) continue;
        if (d.locked) locked++;
        else ids.push(d.id);
      }
      return { ids: ids, locked: locked };
    },

    /* 批量删除（按 id）：返回真正删掉的条数；若选中项在其中，顺带清空 selectedId */
    removeIds: function (ids) {
      if (!ids || !ids.length) return 0;
      var set = {}, i;
      for (i = 0; i < ids.length; i++) set[ids[i]] = 1;
      var before = this.items.length;
      this.items = this.items.filter(function (d) { return !set[d.id]; });
      if (this.selectedId != null && set[this.selectedId]) this.selectedId = null;
      return before - this.items.length;
    },

    /* ---------- 渲染 ---------- */
    render: function (ctx, chart) {
      /* 裁剪到**价格区**（chart.pricePane）而不是整块绘图区：画线的 y 是按价格算的 ——
       * 价位若落在主图可见区间之外（典型是锁定后视口移动），整条线会越过价格区穿帮。
       * 副图指标已删除，pricePane 现在等同于 plot，逐像素与从前一致。 */
      var pl = chart.pricePane || chart.plot;
      ctx.save();
      ctx.beginPath();
      ctx.rect(pl.x, pl.y, pl.w, pl.h);
      ctx.clip();
      /* 画线层被隐藏时整层跳过：连选中手柄、悬停高亮都不画。
       * clip / restore 照常成对执行，保证调用方的画布状态栈不被破坏。 */
      if (this.hidden) { ctx.restore(); return; }
      for (var i = 0; i < this.items.length; i++) {
        var d = this.items[i];
        if (!d || !d.p1) continue;
        this.drawItem(ctx, chart, d, d.id === this.selectedId, d.id === this.hoverId);
      }
      ctx.restore();
    },

    /* 交互「水平射线」时，在右侧价格轴打一条价位标签（G150，2026-11-24；2026-12-27 改口径）
     * 现口径（用户原话）：「水平射线价格标签显示逻辑修改，当我交互时即显示标签」——
     *   不再要求锁定态：只要与水平射线发生交互（悬停 / 点选 / 拖动），无论锁定与否，
     *   都在轴栏标出它所在位置的价位；移开鼠标且未选中时标签消失。
     * 分工：**这里只决定「该标谁」**，实际的轴栏绘制交给 chart.drawPriceTag() ——
     *   轴的字号 / 几何 / 配色本来就归 chart 管，画线层不重复维护一套轴坐标。
     * 调用方：chart.axisTagRender（app 接线，render 末尾回调）—— 它排在十字光标之后，
     *   所以点线那一刻光标标签不会把这条价位压掉。
     * 只管 type === 'hline' / 'hlinefull'：其余画线（线段 / 矩形 / 斐波…）交互时轴栏保持干净。 */
    axisTag: function (ctx, chart) {
      if (this.hidden) return;
      if (typeof chart.drawPriceTag !== 'function') return;
      /* 悬停优先（当前正指着哪条标哪条），其次选中态（含拖动中的那一条） */
      var ids = [this.hoverId, this.selectedId];
      for (var i = 0; i < ids.length; i++) {
        if (ids[i] == null) continue;
        var d = this.getById(ids[i]);
        if (d && (d.type === 'hline' || d.type === 'hlinefull') && d.p1) {
          chart.drawPriceTag(ctx, d.p1.p, d.color || DEFAULT_COLOR);
          return;
        }
      }
    },

    /* 单条画线渲染（绘制中的预览也走这里） */
    drawItem: function (ctx, chart, d, sel, hov) {
      var pl = chart.plot;
      ctx.save();
      /* 统一线宽 LINE_W（G139 固定 1px）；选中 / 悬停的高亮加厚是固定手感 */
      ctx.lineWidth = LINE_W + (sel ? 0.8 : 0) + (hov ? 0.4 : 0);
      ctx.strokeStyle = d.color;
      ctx.fillStyle = d.color;
      ctx.setLineDash(d.dash ? [6, 4] : []);
      switch (d.type) {
        case 'segment': case 'trend': this._segment(ctx, chart, d, d.type === 'trend'); break;
        case 'path': this._path(ctx, chart, d); break;
        case 'arc': this._arc(ctx, chart, d); break;
        case 'hline': this._hline(ctx, chart, d); break;
        case 'hlinefull': this._hlinefull(ctx, chart, d); break;
        case 'fib': this._fib(ctx, chart, d); break;
        case 'text': this._text(ctx, chart, d); break;
        case 'arrowup': case 'arrowdown': this._arrow(ctx, chart, d); break;
        case 'measure': this._measure(ctx, chart, d); break;
        case 'rect': this._rect(ctx, chart, d); break;
        case 'longpnl': case 'shortpnl': this._pnl(ctx, chart, d, sel, hov); break;
      }
      ctx.setLineDash([]);
      /* 锁定态（2026-11-01，同日第二轮）：**什么都不加画** ——
       * 手柄（＝「可拖」的暗示）不给，外接框 / 角标 / 小锁徽标也一概不画（用户明确要求）。
       * 于是锁定前后外观完全一致，只有「拖不动」这一点是实际的；点了它等于点空白，
       * 屏幕照常平移（见 app 的 mousedown）。 */
      if (sel && !d.locked) this._handles(ctx, chart, d);
      ctx.restore();
    },

    _handles: function (ctx, chart, d) {
      var p = this._points(chart, d);
      ctx.save();
      /* 矩形（无边框）：两套手柄共存——
       *  1) 四角圆点：角部拖拽缩放（自由改变横纵尺寸，对角固定）；
       *  2) 左右边线中点正方形：仅左右拉伸（上下宽度恒定）。 */
      if (d.type === 'rect') {
        var x0 = Math.min(p[0].x, p[1].x), x1 = Math.max(p[0].x, p[1].x);
        var y0 = Math.min(p[0].y, p[1].y), y1 = Math.max(p[0].y, p[1].y);
        var corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
        for (var ci = 0; ci < corners.length; ci++) {
          this._knob(ctx, corners[ci][0], corners[ci][1], false, d);
        }
        /* 左右边线中点：仅左右拉伸（上下宽度恒定） */
        var midY = (y0 + y1) / 2;
        this._knob(ctx, x0, midY, true, d);
        this._knob(ctx, x1, midY, true, d);
        ctx.restore();
        return;
      }
      for (var i = 0; i < p.length; i++) {
        this._knob(ctx, p[i].x, p[i].y, false, d);
      }
      /* 弧形：两端点之外在弧线中点再画一枚圆点手柄（提示「中间可拉」）；
       * 它没有独立命中编码 —— 点它等同于点到弧线本体（body），拖动即调弧度。 */
      if (d.type === 'arc') {
        var agk = this._arcGeom(chart, d);
        if (agk) this._knob(ctx, agk.mx, agk.my, false, d);
      }
      /* 文字框的缩放柄**不画**（2026-10-24 用户要求：右下角那枚方块碍眼，去掉）。
       * 只删渲染，不动能力：命中编码 / 斜向光标 / 拖拽缩放全都照旧，
       * 右下角依然是「可拖大小的热区」，只是不再有那枚方形标记；
       * 文字框自身的边框仍由 _text() 正常描出（方框显示保持原样）。 */
      ctx.restore();
    },

    /* 选中态手柄：**圆点**（端点 / 矩形四角）与**方头**（矩形左右拉伸）两种形状。
     * 两者除了画圆形与方形，配色与描边完全一致 —— 原本在 _handles 里散着抄了三遍，
     * 夹具（坐标取整到设备像素中心）也只在该函数里维护一处。 */
    _knob: function (ctx, x, y, square, d) {
      var r = HANDLE_R;
      ctx.beginPath();
      if (square) ctx.rect(Math.round(x) - r + 0.5, Math.round(y) - r + 0.5, r * 2, r * 2);
      else ctx.arc(Math.round(x) + 0.5, Math.round(y) + 0.5, r, 0, Math.PI * 2);
      ctx.fillStyle = '#131722';
      ctx.fill();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = d.color;
      ctx.stroke();
    },

    /* 线段（trend=双向延伸，兼容旧数据） */
    _segment: function (ctx, chart, d, extend) {
      var x1 = chart.x(d.p1.i), y1 = chart.y(d.p1.p);
      var x2 = chart.x(d.p2.i), y2 = chart.y(d.p2.p);
      if (Math.abs(x2 - x1) < 0.01 && Math.abs(y2 - y1) < 0.01) return;
      if (!extend) {
        ctx.beginPath();
        ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
        ctx.stroke();
        return;
      }
      var pp = chart.pricePane;
      var dx = x2 - x1, dy = y2 - y1;
      var k = dy / (dx || 0.0001);
      var xa = chart.plot.x - 20, xb = chart.plot.x + chart.plot.w + 20;
      ctx.beginPath();
      if (Math.abs(dx) < 0.01) {
        ctx.moveTo(x1, pp.y - 20); ctx.lineTo(x1, pp.y + pp.h + 20);
      } else {
        ctx.moveTo(xa, y1 + (xa - x1) * k); ctx.lineTo(xb, y1 + (xb - x1) * k);
      }
      ctx.stroke();
    },

    /* 路径 / 折线（G200，2026-12-13）
     * 用户原话：「提供路径工具，允许我绘制折线路径，以右键结束最后一波」。
     *  · 顶点存在 d.pts 里（长度不封顶），p1/p2 只是首尾别名；
     *  · 渲染 = 顶点间直连的折线（一条 path 一次 stroke，拐点不额外加圆点、不加文字）；
     *  · 绘制中（预览）由 previewItem 拼出「已落顶点 + 光标」再走同一个函数，
     *    所以橡皮筋段和成品长得一模一样，不会到收尾那一下突然变形；
     *  · 线型（实线/虚线）与颜色沿用工具的通用设置，与线段一致。
     * G201（2026-12-13，同日）**末端带箭头**：
     *  · 箭头尖就是最后一个顶点，方向沿最后一段；
     *  · 折线本体在**箭头底边内侧**就收笔（不是画到顶点再盖一层），
     *    否则半透明颜色下「线 + 箭头」叠在一起会比别处更浓，看着像接了个头；
     *  · 箭头是 fill（实心三角），与线的 dash 无关 —— 虚线路径的箭头照样实心；
     *  · 末两点重合（长度为 0）时只连线不画箭头，方向无从谈起，画了也是乱指。 */
    _path: function (ctx, chart, d) {
      var p = this._points(chart, d);
      if (p.length < 2) return;
      var n = p.length;
      var a = p[n - 2], b = p[n - 1];
      var dx = b.x - a.x, dy = b.y - a.y;
      var len = Math.sqrt(dx * dx + dy * dy);
      if (!(len > 0.001)) {
        ctx.beginPath();
        ctx.moveTo(p[0].x, p[0].y);
        for (var j = 1; j < n; j++) ctx.lineTo(p[j].x, p[j].y);
        ctx.stroke();
        return;
      }
      var ux = dx / len, uy = dy / len;
      var hl = Math.min(PATH_HEAD_L, Math.max(len * 0.6, 3));   // 箭头长度
      var hw = hl * PATH_HEAD_RATIO;                            // 箭头半宽
      var baseX = b.x - ux * hl, baseY = b.y - uy * hl;         // 底边中点
      ctx.beginPath();
      ctx.moveTo(p[0].x, p[0].y);
      for (var i = 1; i < n - 1; i++) ctx.lineTo(p[i].x, p[i].y);
      ctx.lineTo(baseX + ux * hl * 0.15, baseY + uy * hl * 0.15);   // 收在底边里侧，接缝不留缝
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);                                      // 箭尖 = 末顶点
      ctx.lineTo(baseX - uy * hw, baseY + ux * hw);
      ctx.lineTo(baseX + uy * hw, baseY - ux * hw);
      ctx.closePath();
      ctx.fill();
    },

    /* ---------- 弧形（2026-12-31 新增） ----------
     * 几何唯一口径：_arcGeom 算屏幕几何，渲染 / 命中 / 框选 / app 拖拽全读它，
     * 免得各处各算一套、缩放或拖端点时对不上。
     *   A、B 两端点（p1 / p2 的屏幕坐标）；L = 弦长；
     *   n = 弦的单位法线（水平左→右时朝上，y 为负）；
     *   mid = 弦中点；M = mid + n × bulge × L（弧线在 t = 0.5 处的点）；
     *   C = 2M − mid（二次贝塞尔控制点），保证曲线过 M 且左右对称。 */
    _arcGeom: function (chart, d) {
      if (!d || !d.p1 || !d.p2) return null;
      var ax = chart.x(d.p1.i), ay = chart.y(d.p1.p);
      var bx = chart.x(d.p2.i), by = chart.y(d.p2.p);
      var dx = bx - ax, dy = by - ay, L = Math.sqrt(dx * dx + dy * dy);
      var bulge = (typeof d.bulge === 'number' && isFinite(d.bulge)) ? d.bulge : ARC_DEFAULT_BULGE;
      var nx = L > 1e-6 ? dy / L : 0, ny = L > 1e-6 ? -dx / L : -1;
      var midx = (ax + bx) / 2, midy = (ay + by) / 2;
      var mx = midx + nx * bulge * L, my = midy + ny * bulge * L;
      return {
        ax: ax, ay: ay, bx: bx, by: by, dx: dx, dy: dy, len: L, nx: nx, ny: ny,
        midx: midx, midy: midy, mx: mx, my: my,
        cx: 2 * mx - midx, cy: 2 * my - midy, bulge: bulge
      };
    },
    /* 把弧线按二次贝塞尔采样成折线段数组 [[x0,y0,x1,y1], …]（命中 / 框选用） */
    _arcSegs: function (chart, d, n) {
      var g = this._arcGeom(chart, d);
      if (!g || g.len < 0.5) return [];
      var N = n || ARC_SEGS, out = [], px = g.ax, py = g.ay;
      for (var k = 1; k <= N; k++) {
        var t = k / N, u = 1 - t;
        var x = u * u * g.ax + 2 * u * t * g.cx + t * t * g.bx;
        var y = u * u * g.ay + 2 * u * t * g.cy + t * t * g.by;
        out.push([px, py, x, y]);
        px = x; py = y;
      }
      return out;
    },
    _arc: function (ctx, chart, d) {
      var g = this._arcGeom(chart, d);
      if (!g || g.len < 0.5) return;
      ctx.beginPath();
      ctx.moveTo(g.ax, g.ay);
      ctx.quadraticCurveTo(g.cx, g.cy, g.bx, g.by);
      ctx.stroke();
    },

    _hline: function (ctx, chart, d) {
      var y = chart.y(d.p1.p);
      var pl = chart.plot;
      var xl = chart.x(d.p1.i);   // 水平射线起点：锚点所在的K线中央竖轴
      ctx.beginPath();
      ctx.moveTo(xl, y); ctx.lineTo(pl.x + pl.w, y);   // 仅向右延伸的水平射线
      ctx.stroke();
    },

    /* 水平线：与水平射线不同，横贯整个价格区（左右两端都延伸），价格由 p1.p 决定 */
    _hlinefull: function (ctx, chart, d) {
      var y = chart.y(d.p1.p);
      var pl = chart.plot;
      ctx.beginPath();
      ctx.moveTo(pl.x, y); ctx.lineTo(pl.x + pl.w, y);
      ctx.stroke();
    },

    /* 斐波那契回撤：比例可用 d.levels 自定义
     * 无背景填充，水平线只覆盖 A→B 的横向范围，不向右无限延长。
     * G136（2026-11-22）：**不再标比例数字** —— 用户要求「纯线条即可」，
     * 故这里只画线（0 / 1 两条边界线依旧实线、中间档虚线，线宽随「粗细」档位缩放）。 */
    _fib: function (ctx, chart, d) {
      var p1 = d.p1.p, p2 = d.p2.p;
      var levels = (d.levels && d.levels.length >= 2) ? d.levels : FIB_LEVELS;
      var x1 = chart.x(d.p1.i), x2 = chart.x(d.p2.i);
      var xs = Math.min(x1, x2);
      var xe = Math.max(Math.max(x1, x2), xs + 28);   // 两点重合时也保留最小可视宽度
      ctx.save();
      for (var i = 0; i < levels.length; i++) {
        var lv = levels[i];
        var price = p1 + (p2 - p1) * lv;
        var y = chart.y(price);
        ctx.strokeStyle = levelColorAt(d, i);   // 每根线可独立设色；未单独设色则跟随 d.color
        ctx.lineWidth = (lv === 0.5 ? 1.4 : 0.9) * LINE_W;
        ctx.setLineDash(d.dash && (lv === 0 || lv === 1) ? [6, 4] : (lv === 0 || lv === 1) ? [] : [4, 3]);
        ctx.beginPath();
        ctx.moveTo(xs, y); ctx.lineTo(xe, y);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
    },

    /* ---------- 文字框尺寸（实例级） ----------
     * textScale(d)：取该条文字的手动倍数，缺省 / 非法值一律回到 1（= 默认尺寸）。
     * setTextScale(d, s)：**唯一写入口**，只写 d.scale 一个字段，顺带钳进 [MIN, MAX]。
     * 取值走同一函数 ⇒ 存档 / 旧数据里即使出现 0、负数、NaN 也不会把框缩没。 */
    textScale: function (d) {
      var s = (d && typeof d.scale === 'number' && isFinite(d.scale)) ? d.scale : 1;
      return s < TEXT_SCALE_MIN ? TEXT_SCALE_MIN : s > TEXT_SCALE_MAX ? TEXT_SCALE_MAX : s;
    },
    setTextScale: function (d, s) {
      if (!d || d.type !== 'text') return 1;
      var v = this.textScale({ scale: s });
      d.scale = v;
      return v;
    },
    /* 文字框的屏幕外接盒（左上角 + 宽高）。锚点 p1 落在「左侧垂直中线」上，
     * 所以左上角 = (x, y − 高/2)；拖右下角缩放时以这个左上角为定点。 */
    _textRect: function (chart, d) {
      var b = this._textBox(chart.ctx, chart, d);
      var x = chart.x(d.p1.i), y = chart.y(d.p1.p);
      return { x: x, y: y - b.bh / 2, w: b.w, h: b.bh, box: b };
    },
    /* 右下角屏幕坐标（命中 / 手柄绘制 / 拖拽起始几何，三处共用一套算法）。
     * 传入已算好的 box 可直接复用，避免同一帧里重复 measureText。 */
    _textCorner: function (chart, d, box) {
      var b = box || this._textBox(chart.ctx, chart, d);
      return { x: chart.x(d.p1.i) + b.w, y: chart.y(d.p1.p) + b.bh / 2 };
    },

    /* 「文字」画线的几何尺寸（**唯一口径**：渲染 / 命中共用，避免两处各算一套而漂移）。
     * 只有「文字」工具随图表缩放：字号、行高、内边距、背景框一起乘 k。
     * 其余画线工具（斐波那契回撤 / 测量 / 盈亏）的标签一律固定小号，不乘 k。 */
    _textBox: function (ctx, chart, d) {
      /* k = 图表缩放 × 该框的手动倍数。两处缩放**相乘**：手动调过的框在图表
       * 放大/缩小时仍按原来的比例跟着变，不会「一缩放就回到默认大小」。 */
      var k = this._zoomK(chart) * this.textScale(d);
      var size = (d.fontSize || 13) * k;
      var lh = size + 4 * k;
      var lines = String(d.text || '').split('\n');
      ctx.font = size + 'px ' + FONT;
      var w = 12 * k;
      for (var i = 0; i < lines.length; i++) w = Math.max(w, ctx.measureText(lines[i] || ' ').width + 10 * k);
      return { k: k, size: size, lh: lh, lines: lines, w: w, bh: lines.length * lh + 8 * k };
    },

    _text: function (ctx, chart, d) {
      var x = chart.x(d.p1.i), y = chart.y(d.p1.p);
      var b = this._textBox(ctx, chart, d);
      var lines = b.lines, lh = b.lh, w = b.w, bh = b.bh, k = b.k;
      var yTop = y - bh / 2;
      ctx.save();
      ctx.fillStyle = 'rgba(19,23,34,.86)';
      ctx.fillRect(x, yTop, w, bh);
      ctx.strokeStyle = d.color;
      ctx.lineWidth = 1;
      ctx.strokeRect(x, yTop, w, bh);
      ctx.fillStyle = d.color;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      var yc = yTop + 4 * k + lh / 2;
      for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], x + 5 * k, yc + i * lh);
      ctx.restore();
    },

    /* 缩放系数 k：以「默认 K 线宽 9px」为基准，随图表横向缩放（cw）线性变化，钳在 [0.3, 3]。
     * 只有两个使用者 —— 「文字」工具（字号 / 行高 / 内边距 / 背景框）与「箭头」工具（整体几何）。
     * 二者共用同一个 k，任何缩放层级下「文字 ↔ 箭头 ↔ K 线宽度」的比例都恒定
     *（2026-09-24 修正：此前箭头用 cw/9 且下限钳在 0.5，文字则完全不缩放，于是缩小时
     *  K 线变细、文字/箭头却停在原处「永远过大」）。
     * 其他画线工具（斐波那契回撤 / 测量 / 盈亏 + 右上角盈亏比数值）的标签固定小号，
     * **不**乘 k（2026-09-24 二次调整，用户要求：字体缩放仅对「文字」工具生效）。 */
    _zoomK: function (chart) {
      var cw = (chart && typeof chart.cw === 'number' && chart.cw > 0) ? chart.cw : 9;
      var s = cw / 9;
      return s < 0.3 ? 0.3 : s > 3 ? 3 : s;
    },

    /* 蘑菇状箭头：三角箭头头部 + 矩形箭身，单击即放置；arrowup=看涨，arrowdown=看跌
     * 尺寸整体乘 _zoomK —— 图表缩放时箭头同步等比放大/缩小，比例自然、不变形 */
    _arrow: function (ctx, chart, d) {
      var p = this._points(chart, d)[0];
      var s = this._zoomK(chart);
      var capW = 8 * s;     // 三角头部半宽
      var capH = 9 * s;     // 三角头部高度
      var bodyW = 4 * s;    // 矩形箭身半宽
      var bodyH = 13 * s;   // 矩形箭身高度
      var half = (capH + bodyH) / 2;   // 整体半高，整体以 p 为中心
      ctx.save();
      ctx.fillStyle = d.color;
      if (d.type === 'arrowdown') {
        // 三角头部朝下（在底部），矩形箭身在上方
        ctx.beginPath();
        ctx.moveTo(p.x, p.y + half);                       // 顶点（朝下）
        ctx.lineTo(p.x - capW, p.y + half - capH);         // 头部左上
        ctx.lineTo(p.x + capW, p.y + half - capH);         // 头部右上
        ctx.closePath();
        ctx.fill();
        var topY = p.y - half, botY = p.y + half - capH;   // 箭身：头部基线到顶端
        ctx.fillRect(p.x - bodyW, topY, bodyW * 2, botY - topY);
      } else {
        // 三角头部朝上（在顶部），矩形箭身在下方
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - half);                       // 顶点（朝上）
        ctx.lineTo(p.x - capW, p.y - half + capH);         // 头部左下
        ctx.lineTo(p.x + capW, p.y - half + capH);         // 头部右下
        ctx.closePath();
        ctx.fill();
        var y0 = p.y - half + capH, y1 = p.y + half;       // 箭身：头部基线到底端
        ctx.fillRect(p.x - bodyW, y0, bodyW * 2, y1 - y0);
      }
      ctx.restore();
    },

    /* 测量工具：半透明矩形（虚线边缘）+ 中央标注「K线根数 + 波动百分比 + 变化金额」
     * 两点对角确定矩形；根数 = |i2-i1| + 1（含两端）；百分比 = (p2-p1)/p1 × 100，带正负号；
     * 金额 = p2-p1 的价格差，精度跟随价格轴（chart.priceDigits），同样带正负号。
     * 临时标注：保留在图表上，点击其他位置自动消失 */
    _measure: function (ctx, chart, d) {
      var x1 = chart.x(d.p1.i), y1 = chart.y(d.p1.p);
      var x2 = chart.x(d.p2.i), y2 = chart.y(d.p2.p);
      if (Math.abs(x2 - x1) < 0.01 && Math.abs(y2 - y1) < 0.01) return;
      var rx = Math.min(x1, x2), rw = Math.abs(x2 - x1);
      var ry = Math.min(y1, y2), rh = Math.abs(y2 - y1);
      ctx.save();
      // 半透明填充矩形
      ctx.fillStyle = hexA(d.color, 0.16);
      ctx.fillRect(rx, ry, rw, rh);
      // 虚线边缘
      ctx.strokeStyle = d.color;
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(rx + 0.5, ry + 0.5, Math.max(0, rw - 1), Math.max(0, rh - 1));
      ctx.setLineDash([]);
      // 端点圆点（拖动手柄）
      ctx.fillStyle = d.color;
      ctx.beginPath(); ctx.arc(x1, y1, 2.6, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(x2, y2, 2.6, 0, Math.PI * 2); ctx.fill();
      // 中央统计标注：K线根数 + 波动百分比 + 变化金额（三行，同一竖列居中）
      var n = Math.round(Math.abs(d.p2.i - d.p1.i)) + 1;      // 含两端的K线根数
      var base = d.p1.p || 1;
      var pct = (d.p2.p - d.p1.p) / base * 100;
      var diff = d.p2.p - d.p1.p;                             // 变化金额 = 两端价格差
      var pd = chart.priceDigits > 0 ? chart.priceDigits : 2; // 精度跟随价格轴（缺省 2 位）
      var txt1 = n + ' 根';
      var txt2 = (pct >= 0 ? '+' : '-') + Math.abs(pct).toFixed(2) + '%';
      var txt3 = (diff >= 0 ? '+' : '-') + Math.abs(diff).toFixed(pd);
      ctx.font = '10px ' + FONT;
      var w1 = ctx.measureText(txt1).width, w2 = ctx.measureText(txt2).width;
      var w3 = ctx.measureText(txt3).width;
      var w = Math.max(Math.max(w1, w2), w3) + 12, h = 42;
      var mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
      // 标注框夹在图表区内：默认中点上方，放不下换下方
      var pl = chart.plot;
      var bx = Math.max(pl.x + 2, Math.min(mx - w / 2, pl.x + pl.w - w - 2));
      var by = my - h - 10;
      if (by < pl.y + 2) by = my + 10;
      if (by + h > pl.y + pl.h - 2) by = my - h - 10;
      ctx.fillStyle = 'rgba(19,23,34,.85)';
      ctx.fillRect(bx, by, w, h);
      ctx.strokeStyle = d.color;
      ctx.strokeRect(bx, by, w, h);
      ctx.fillStyle = d.color;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(txt1, bx + w / 2, by + 9);
      ctx.fillText(txt2, bx + w / 2, by + 21);
      ctx.fillText(txt3, bx + w / 2, by + 33);
      ctx.restore();
    },

    /* 矩形：两点确定对角，内部浅淡半透明填充（随当前工具颜色可调），边框沿用线型设置
     * G200（2026-12-13）：填充之上再加一条**非常淡的中虚线**（矩形垂直中点，横跨整个宽度）。 */
    _rect: function (ctx, chart, d) {
      var x1 = chart.x(d.p1.i), y1 = chart.y(d.p1.p);
      var x2 = chart.x(d.p2.i), y2 = chart.y(d.p2.p);
      var rx = Math.min(x1, x2), rw = Math.abs(x2 - x1);
      var ry = Math.min(y1, y2), rh = Math.abs(y2 - y1);
      if (rw < 0.5 || rh < 0.5) return;                 // 尚未拉开面积时只显示手柄
      ctx.save();
      /* 无边框设计：仅绘制中间填充颜色，不描边（填充色随当前工具颜色与透明度可调） */
      ctx.fillStyle = hexA(d.color, RECT_FILL_A);
      ctx.fillRect(rx, ry, rw, rh);
      ctx.restore();
      /* 中虚线：垂直中点 + 半像素对齐（1px 线压在像素中心才不糊），恒为虚线、恒为淡色 */
      var midY = Math.round(ry + rh / 2) + 0.5;
      ctx.save();
      ctx.strokeStyle = hexA(d.color, RECT_MID_A);
      ctx.lineWidth = LINE_W;
      ctx.setLineDash(RECT_MID_DASH);
      ctx.beginPath();
      ctx.moveTo(rx, midY); ctx.lineTo(rx + rw, midY);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    },

    /* 盈亏工具：计算「离场位置」——预设止盈/止损价位在 [开仓+1, 右边界] 区间内
     * 首次被K线触发（打到）的K线索引与价位（离场位置不由用户手动绘制）。
     * 规则：
     *   做多：止盈 = 最高价 ≥ 止盈价；止损 = 最低价 ≤ 止损价
     *   做空：止盈 = 最低价 ≤ 止盈价；止损 = 最高价 ≥ 止损价
     * 互斥规则（关键，避免「同时出现两条离场连线」）：
     *   ① 「先行触发即平仓」：从开仓后第一根K线开始逐根扫描，**第一个被触发的
     *      价位就是该笔交易的离场**；其后序K线不再判定另一价位。
     *   ② 同根K线若同时打穿 TP 与 SL，按行业「不利方先行」惯例——
     *      取距离开仓价更近的那个价位作为该K线的触发方向（爆仓K线视为止损）。
     *   ③ 区间内任一价位均未触发 → 对应连线不绘制。
     * 返回 {tp, sl}：仅有一个非 null，另一个保持 null；互斥时另一条绝不画虚线。 */
    pnlExit: function (chart, d) {
      var long = d.type === 'longpnl';
      var data = chart.data || [];
      if (!data.length || !d.p1 || !d.p2) return { tp: null, sl: null };
      var i0 = Math.max(0, Math.round(d.p1.i));
      var i1 = Math.max(i0 + 1, Math.round(d.p2.i));
      // 触发判断只看「当前回放可见范围」内的K线（chart.maxIndex）——
      // 未解锁的未来K线不得参与触发，否则会"未触止损已画连线"。
      // 未提供 maxIndex（单元测试桩等）时回退到 data.length - 1。
      var maxI = (typeof chart.maxIndex === 'number' && chart.maxIndex >= 0) ? chart.maxIndex : data.length - 1;
      i1 = Math.min(i1, maxI);
      var tpP = d.p2 ? d.p2.p : null;
      var slP = d.p3 ? d.p3.p : null;
      var entryP = d.p1.p;
      var tp = null, sl = null;
      for (var i = i0 + 1; i <= i1; i++) {
        var b = data[i];
        if (!b) continue;
        /* 单根K线分别判断两个价位是否被这根K线触及 */
        var hitTp = tpP != null && (long ? b.h >= tpP : b.l <= tpP);
        var hitSl = slP != null && (long ? b.l <= slP : b.h >= slP);
        if (!hitTp && !hitSl) continue;
        /* 同一根K线同时打穿两个价位 → 「更靠近开仓者先行」——
         * 假设价位同时被打到，K线先打到更近的那个价位（爆仓K线视为止损） */
        if (hitTp && hitSl) {
          if (Math.abs(tpP - entryP) < Math.abs(slP - entryP)) hitSl = false;
          else hitTp = false;
        }
        if (hitTp && !tp) { tp = { i: i, p: tpP }; break; }
        if (hitSl && !sl) { sl = { i: i, p: slP }; break; }
      }
      return { tp: tp, sl: sl };
    },

    /* 盈亏比 = 止盈距离 ÷ 止损距离（纯数值，无「1:」前缀）。
     *   止盈距离 = |止盈价 - 开仓价|，止损距离 = |止损价 - 开仓价|。
     *   - 做多：止盈在上、止损在下 → 止盈距离 = 止盈价-开仓价，止损距离 = 开仓价-止损价
     *   - 做空：止盈在下、止损在上 → 止盈距离 = 开仓价-止盈价，止损距离 = 止损价-开仓价
     * 距离统一取绝对值，与方向无关、同一公式。止损距离≈0 时返回 null（防止除零）。 */
    pnlRatio: function (d) {
      if (!d || !d.p1) return null;
      var entry = d.p1.p;
      var tp = d.p2 ? d.p2.p : entry;
      var sl = d.p3 ? d.p3.p : entry;
      var slAmt = Math.abs(sl - entry);
      if (slAmt < 1e-9) return null;
      return Math.abs(tp - entry) / slAmt;
    },

    /* 做多盈亏 / 做空盈亏：矩形区域（开仓线 + 止盈线 + 止损线）
     * p1 = 开仓（首次点击，固定），p2 = 止盈（默认价，索引 = 矩形右边界），p3 = 止损（自动对称生成或手动拖动）
     * 布局：矩形横跨 [左边界 x(p1.i), 右边界 x(p2.i)]，三条水平线横贯矩形宽度，中间填充半透明色带
     * 颜色规则「盈红亏绿」：
     *   做多：止盈在开仓上方(红色区)、止损在开仓下方(绿色区)
     *   做空：止盈在开仓下方(红色区)、止损在开仓上方(绿色区)
     *   开仓线始终为紫色虚线 */
    _pnl: function (ctx, chart, d, sel, hov) {
      var long = d.type === 'longpnl';
      var x1 = chart.x(d.p1.i), yEntry = chart.y(d.p1.p);
      var yTP = d.p2 ? chart.y(d.p2.p) : yEntry;
      var ySL = d.p3 ? chart.y(d.p3.p) : yEntry;
      var x2 = d.p2 ? chart.x(d.p2.i) : x1;

      /* 确定三条线的 Y 顺序（屏幕坐标） */
      var yMid, yTP_line, ySL_line;
      if (long) {
        /* 做多：止盈在上（红），止损在下（绿），开仓在中 */
        yTP_line = Math.min(yTP, yEntry);       // 止盈线在上方
        ySL_line = Math.max(ySL, yEntry);       // 止损线在下方
        yMid = yEntry;
      } else {
        /* 做空：止盈在下（红），止损在上（绿），开仓在中 */
        yTP_line = Math.max(yTP, yEntry);       // 止盈线在下方
        ySL_line = Math.min(ySL, yEntry);       // 止损线在上方
        yMid = yEntry;
      }

      /* 矩形左右边界：左 = 开仓列，右 = 止盈索引列 */
      var rx = Math.min(x1, x2), rw = Math.max(1, Math.abs(x2 - x1));
      var pl = chart.plot;

      /* G136（2026-11-22）：止盈 / 止损的**文字标注整体下线**（用户要求「不需要标注这些文字」）——
       * 原先那两行「止盈 +0.08% / 止损 -0.06%」（点数标的下为「+150点」）连同
       * ptU / ptLabel 与百分比计算一并删除；止盈止损的价位只由红/绿两条横线表达，
       * 唯一的文字只剩右上角的盈亏比纯数值（见 4b）。 */
      /* 盈亏比 = 止盈距离 ÷ 止损距离（纯数值），见 pnlRatio() */
      var rrRatio = this.pnlRatio(d);

      /* 固定颜色 */
      var C_TP = '#e34d59';          // 止盈 = 红（盈利色）
      var C_SL = '#2ebd85';          // 止损 = 绿（亏损色）
      var C_ENTRY = '#a855f7';       // 开仓 = 紫

      ctx.save();
      ctx.beginPath();
      ctx.rect(pl.x, pl.y, pl.w, pl.h);
      ctx.clip();

      /* ---- 1. 止盈带（淡红透明填充 + 实线上边框）---- */
      if (Math.abs(yTP_line - yMid) > 0.5) {
        var tpFillTop = long ? yTP_line : yMid;
        var tpFillBot = long ? yMid : yTP_line;
        var tpH = Math.abs(tpFillBot - tpFillTop);
        ctx.fillStyle = hexA(C_TP, 0.18);
        ctx.fillRect(rx, Math.min(tpFillTop, tpFillBot), rw, tpH);
        ctx.strokeStyle = C_TP;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(rx, yTP_line); ctx.lineTo(rx + rw, yTP_line);
        ctx.stroke();
      }

      /* ---- 2. 止损带（淡绿透明填充 + 实线下边框）---- */
      if (Math.abs(ySL_line - yMid) > 0.5) {
        var slFillTop = long ? yMid : ySL_line;
        var slFillBot = long ? ySL_line : yMid;
        var slH = Math.abs(slFillBot - slFillTop);
        ctx.fillStyle = hexA(C_SL, 0.18);
        ctx.fillRect(rx, Math.min(slFillTop, slFillBot), rw, slH);
        ctx.strokeStyle = C_SL;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(rx, ySL_line); ctx.lineTo(rx + rw, ySL_line);
        ctx.stroke();
      }

      /* ---- 3. 开仓 → 止盈/止损 离场路径虚线 ----
       * 离场位置不由用户手动绘制：按K线高低价，取「预设止盈/止损价位在 [开仓+1, 右边界]
       * 区间内首次被触发」的K线位置自动生成连线（区间内未触发则该条连线不绘制） */
      var exit = this.pnlExit(chart, d);
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      if (exit.tp && Math.abs(chart.y(exit.tp.p) - yEntry) > 0.5) {
        var exTpX = chart.x(exit.tp.i), exTpY = chart.y(exit.tp.p);
        ctx.strokeStyle = hexA(C_TP, 0.7);
        ctx.beginPath(); ctx.moveTo(x1, yEntry); ctx.lineTo(exTpX, exTpY); ctx.stroke();
        ctx.fillStyle = C_TP;
        ctx.beginPath(); ctx.arc(exTpX, exTpY, 3, 0, Math.PI * 2); ctx.fill();   // 止盈触发离场标记
      }
      if (exit.sl && Math.abs(chart.y(exit.sl.p) - yEntry) > 0.5) {
        var exSlX = chart.x(exit.sl.i), exSlY = chart.y(exit.sl.p);
        ctx.strokeStyle = hexA(C_SL, 0.7);
        ctx.beginPath(); ctx.moveTo(x1, yEntry); ctx.lineTo(exSlX, exSlY); ctx.stroke();
        ctx.fillStyle = C_SL;
        ctx.beginPath(); ctx.arc(exSlX, exSlY, 3, 0, Math.PI * 2); ctx.fill();   // 止损触发离场标记
      }
      ctx.setLineDash([]);

      /* ---- 4. 开仓成本线（紫色虚线，横贯整个矩形宽度）---- */
      ctx.strokeStyle = C_ENTRY;
      ctx.lineWidth = 1;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(rx, yEntry); ctx.lineTo(rx + rw, yEntry);
      ctx.stroke();
      ctx.setLineDash([]);
      /* 开仓线不带文字标注（价格/盈亏比以纯文字数值标在区域右上角） */

      /* ---- 4b. 盈亏比数值：区域右上角，纯文字 + 底色描边光晕 ----
       * 只显示纯数值：止盈距离 ÷ 止损距离（不用「1:xx」比例格式）。
       * 2026-09-24 起：先是随 k 缩放、后收紧为固定小号 10px，但**始终是一个「深色实心块 + 描边方框」**。
       * 2026-09-25 四次调整：用户反馈「一旦缩放，徽章就会变得过大，而且实心背景会遮挡K线」——
       *   ① 实心底色是唯一会**成块**遮挡 K 线的东西：矩形越缩越小、这块底色却尺寸固定，占比越来越夸张；
       *   ② 方框（描边）同样把一条完整的矩形轮廓压在 K 线上。
       *   ⇒ 改为「无底色、无边框」：先按画布底色把数字**描一圈粗边**（halo），再填数字色。
       *      遮挡面积从「整块矩形」降到「数字笔画本身」，压在任何 K 线/色带上都依然清晰。
       *   ③ 尺寸与图表缩放**完全无关**：font 固定 bold 10px，位置只由矩形上边缘与右边界的屏幕坐标决定，
       *      不引用 _zoomK / cw，放大缩小图表都不会变大变小。
       *   ④ 默认标在矩形**上边缘之外**（止盈/止损目标尚未触及的那一侧，通常为空档），
       *      上方顶到画布边缘时才回落到矩形内侧 —— 优先「不压住矩形里的 K 线」。 */
      var rrTxt = rrRatio == null ? '—' : rrRatio.toFixed(2);
      ctx.font = 'bold 10px ' + FONT;
      ctx.textAlign = 'right';                           // 右对齐到矩形右边界
      ctx.textBaseline = 'bottom';
      var rrW = ctx.measureText(rrTxt).width;
      var topY = Math.min(yTP_line, ySL_line, yEntry);   // 矩形上边缘（屏幕坐标最小 y）
      var rrX = Math.min(rx + rw, pl.x + pl.w - 2);
      if (rrX < pl.x + rrW + 2) rrX = pl.x + rrW + 2;    // 左边界兜底（整条数字留在绘图区内）
      var rrY = topY - 4;                                // 默认贴在上边缘之外（不压矩形内的 K 线）
      if (rrY - 11 < pl.y) rrY = topY + 15;              // 上方放不下 → 回落到矩形内侧上沿下方
      if (rrY > pl.y + pl.h - 2) rrY = pl.y + pl.h - 2;  // 下边界兜底
      if (rrY - 11 < pl.y) rrY = pl.y + 11;              // 极端窄视口兜底
      ctx.lineJoin = 'round';
      ctx.miterLimit = 2;
      ctx.lineWidth = 3;                                 // 光晕：底色描粗一圈
      /* 光晕要跟着用户改过的图表底色走（2026-10-19），否则浅底下会浮出一圈深色描边 */
      ctx.strokeStyle = (chart && chart.colors && chart.colors.bg) || BG;
      ctx.strokeText(rrTxt, rrX, rrY);
      ctx.lineWidth = 1;
      ctx.fillStyle = '#f5c542';
      ctx.fillText(rrTxt, rrX, rrY);

      /* ---- 5. 端点拖动手柄（开仓在左边界，止盈/止损在右边界）---- */
      ctx.fillStyle = d.color;
      ctx.beginPath(); ctx.arc(x1, yEntry, 3, 0, Math.PI * 2); ctx.fill();   // handle 0: 开仓（左侧固定）
      if (d.p2) { ctx.beginPath(); ctx.arc(x2, yTP, 3, 0, Math.PI * 2); ctx.fill(); }  // handle 1: 止盈（右端点）
      if (d.p3) { ctx.beginPath(); ctx.arc(x2, ySL, 3, 0, Math.PI * 2); ctx.fill(); }  // handle 2: 止损（右端点）

      /* ---- 6. 右边界水平拉伸柄（G182，2026-11-30）----
       * 用户原话：「请在盈亏比工具当前指定的位置新增一个可左右拖拽的拉伸控件……
       *   拖动该控件时，仅沿水平方向拉伸或调整区域位置，保持上下界数值不变，
       *   不影响纵向刻度、已有数据和相关计算逻辑。」
       * 位置 = (矩形右边界, 开仓线) 交点 —— 与截图上圈出的地方一致。
       * 造型特意做成「方头 + 左右双向箭头」：方头区别于止盈/止损的圆点（那两个是拖价格的），
       * 箭头明示只有水平一个方向。
       * ★★ 同日第二轮（用户：「不要直接显示，互动是显示按钮即可」）—— **默认不画**，
       *   只在「互动中」才浮出来，三种情形任一成立即算互动：
       *     · 悬停在该图形上（hov：鼠标扫过矩形本体或柄的命中区都算）；
       *     · 已选中它（sel：点一下就进入交互状态，触摸端没有 hover，靠这条才摸得到）；
       *     · 正在拖它（this.pnlEdgeActive，由 app 在进入 / 结束 pnlEdge 拖拽时拨）。
       *   于是画布静止时干干净净，不再挂着一枚常驻小方框。
       *   ⚠ hitTest 里的命中判定**不跟着隐去**（仍是那 9px 方框）：悬停到那儿照样给
       *   ew-resize 光标并用 hov 把柄画出来，否则「先看见才能摸到、摸不到就看不见」成死结。
       * 手柄只表达「能拖」；真正改数据的逻辑在 app 的 drag.mode === 'pnlEdge'。 */
      var showEdge = (this.pnlEdgeActive === true) || !!sel || !!hov;
      if (d.p2 && showEdge && pnlEdgeOk(chart, d)) {
        var hX = Math.round(x2) + 0.5, hY = Math.round(yEntry) + 0.5, hR = 4;
        /* 拖动中（G182 的视觉反馈）：方头填半透明同色 + 描边加粗，箭头也加粗一点。
         * 由 app 在进入 / 结束 pnlEdge 拖拽时拨 this.pnlEdgeActive —— 画线层不去猜拖动状态。
         * 矩形本来就会随拖动实时变宽，这层高亮只是让「我现在抓的就是它」更明确。 */
        var act = (this.pnlEdgeActive === true);
        ctx.beginPath();
        ctx.rect(hX - hR, hY - hR, hR * 2, hR * 2);
        ctx.fillStyle = act ? hexA(d.color, 0.4) : BG;
        ctx.fill();
        ctx.lineWidth = act ? 2.4 : 1.6;
        ctx.strokeStyle = d.color;
        ctx.stroke();
        /* 左右各一段横线 + 两个箭头尖 */
        ctx.beginPath();
        ctx.moveTo(hX - hR - 5, hY); ctx.lineTo(hX + hR + 5, hY);
        ctx.moveTo(hX - hR - 5, hY); ctx.lineTo(hX - hR - 1.5, hY - 2.4);
        ctx.moveTo(hX - hR - 5, hY); ctx.lineTo(hX - hR - 1.5, hY + 2.4);
        ctx.moveTo(hX + hR + 5, hY); ctx.lineTo(hX + hR + 1.5, hY - 2.4);
        ctx.moveTo(hX + hR + 5, hY); ctx.lineTo(hX + hR + 1.5, hY + 2.4);
        ctx.lineWidth = act ? 1.6 : 1;
        ctx.stroke();
      }

      ctx.restore();
    }
  };

  global.Drawings = Drawings;
  global.FIB_LEVELS = FIB_LEVELS;
  global.DRAW_NEED = NEED;
  /* 路径末端箭头尺寸（G201）：只读，供测试与外部探针复算箭头几何 */
  global.DRAW_PATH_HEAD = { L: PATH_HEAD_L, RATIO: PATH_HEAD_RATIO };
  global.DRAW_TEXT_SCALE = { MIN: TEXT_SCALE_MIN, MAX: TEXT_SCALE_MAX, HANDLE: TEXT_SCALE_HANDLE };
  /* 弧形弧度默认值与可调范围（app 的拖拽钳制与探针共用） */
  global.DRAW_ARC = { DEFAULT_BULGE: ARC_DEFAULT_BULGE, MIN: ARC_BULGE_MIN, MAX: ARC_BULGE_MAX };
  /* 对外只报「画线粗细是个固定值」，不提供任何写入口（G137） */
  global.DRAW_LINE_W = LINE_W;
})(window);
