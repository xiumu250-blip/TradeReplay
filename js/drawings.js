/* =========================================================
 * drawings.js —— 画线工具
 *  支持：线段 / 射线 / 水平线 / 测量 / 矩形 / 斐波那契回撤 / 斐波那契扩展(AB=CD) / 文字 / 箭头 / 做多盈亏 / 做空盈亏
 *  锚点以 (K线索引 i, 价格 p) 存储，缩放平移后位置自动保持正确
 *  每种工具可自定义颜色与线型（实线/虚线），设置保存在本地
 * ========================================================= */
(function (global) {
  'use strict';

  var HANDLE_R = 5;
  var HIT = 6;
  var FONT = '-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';
  var FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
  var FIBEXT_LEVELS = [0.618, 1, 1.618, 2, 2.618];
  var CFG_KEY = 'kline_replay_toolcfg_v1';
  var DEFAULT_COLOR = '#f0a020';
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
  function distToLine(px, py, x1, y1, x2, y2) {
    var dx = x2 - x1, dy = y2 - y1;
    var L = dx * dx + dy * dy;
    if (L === 0) return dist(px, py, x1, y1);
    return Math.abs((px - x1) * dy - (py - y1) * dx) / Math.sqrt(L);
  }
  /* hex 颜色转 rgba（半透明填充用） */
  function hexA(hex, a) {
    var h = String(hex || DEFAULT_COLOR).replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h, 16);
    if (isNaN(n)) return 'rgba(240,160,32,' + a + ')';
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  /* 每种工具需要的锚点数 */
  var NEED = { segment: 2, ray: 2, hline: 1, fib: 2, fibext: 3, text: 1, arrowup: 1, arrowdown: 1, measure: 2, rect: 2, longpnl: 3, shortpnl: 3 };
  var RECT_FILL_A = 0.14;     // 矩形内部填充透明度（浅淡半透明，随颜色可调）
  /* 矩形交互区（无边框设计）：
   *  RECT_CORNER_R —— 四角缩放半径（px）：距角点 < RECT_CORNER_R 为「角部缩放区」，
   *                  拖动时同时改变该角的横纵坐标（对角固定）；
   *  RECT_EDGE_W   —— 左右拉伸带宽（px）：距左/右边线 < RECT_EDGE_W 的整条竖边为「左右拉伸区」，
   *                  对应左右边线中点那枚正方形手柄；拖动仅横向伸缩，上下宽度恒定；
   *  RECT_BAND     —— 边缘抓取带宽（px）：距矩形任一边 < RECT_BAND 视为「边缘区」，可选中；
   *                  其中上/下边线区域为「整体拖动」，左右边线的余量同样整体拖动；
   * 中心填充区（距各边均 ≥ RECT_BAND）不参与命中——直接点击视为点击图表。
   * 优先级：四角 > 左右拉伸 > 整体拖动 > 中心穿透（故 RECT_CORNER_R < RECT_EDGE_W）。 */
  var RECT_BAND = 8;
  var RECT_EDGE_W = 8;
  var RECT_CORNER_R = 5;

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

  function Drawings() {
    this.items = [];
    this.seq = 1;
    this.selectedId = null;
    this.hoverId = null;
    this.color = DEFAULT_COLOR;
    this.dash = false;
    this.tool = 'segment';
    /* 画线层可见性（2026-09-30 新增）：Tab 键切换。
     * false = 正常显示；true = 「隐藏全部画线」——渲染阶段整层跳过、命中检测一律返回 null，
     * 于是隐藏的线条既看不见、也点不中（避免盲操作到看不见的图形）。
     * 只影响「显示与交互」，不删除任何数据：items 原样保留，再按一次 Tab 完整还原。
     * 纯会话态，不写 localStorage（刷新回到显示态）。 */
    this.hidden = false;
    /* 文字框缩放的三件常量对外暴露：app 里判「是不是缩放柄」不必再硬编码 -7 */
    this.TEXT_SCALE_MIN = TEXT_SCALE_MIN;
    this.TEXT_SCALE_MAX = TEXT_SCALE_MAX;
    this.TEXT_SCALE_HANDLE = TEXT_SCALE_HANDLE;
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
      return (type === 'fibext' ? FIBEXT_LEVELS : FIB_LEVELS).slice();
    },
    setDefaultLevels: function (type, levels) {
      var c = this.toolCfg[type] || {};
      c.levels = levels.slice();
      this.toolCfg[type] = c;
      this._saveCfg();
    },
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
      item.width = item.width || 1.6;
      item.locked = !!item.locked;     // 锁定标记（2026-11-01）：新建的画线默认不锁
      if ((item.type === 'fib' || item.type === 'fibext') && (!item.levels || !item.levels.length)) {
        item.levels = this.getDefaultLevels(item.type);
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

    /* ---------- 画线层可见性（Tab 切换，2026-09-30） ----------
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
      /* 隐藏态（Tab 切换）：画线上不可见即不可交互 —— 直接判定「没命中」，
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
        if (sel && sel.type !== 'rect' && sel.p1 && !sel.locked) {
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
        for (var pi = 0; pi < pts.length; pi++) {
          /* 盈亏工具：开仓点固定，不提供单独手柄（点开仓线 = 整体拖动） */
          if ((d.type === 'longpnl' || d.type === 'shortpnl') && pi === 0) continue;
          if (dist(x, y, pts[pi].x, pts[pi].y) <= HANDLE_R + 3) {
            return { id: d.id, handle: pi };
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
       *    保证只有在真正落在角上时才缩放；离角稍远一点即回落到左右拉伸/整体拖动） */
      if (nearL <= RECT_CORNER_R && nearT <= RECT_CORNER_R) return -1;   // 左上
      if (nearR <= RECT_CORNER_R && nearT <= RECT_CORNER_R) return -2;   // 右上
      if (nearR <= RECT_CORNER_R && nearB <= RECT_CORNER_R) return -3;   // 右下
      if (nearL <= RECT_CORNER_R && nearB <= RECT_CORNER_R) return -4;   // 左下
      /* 2) 左右拉伸：命中左右边线整条竖边（与正方形手柄位置一致，仅左右方向生效） */
      if (nearL <= RECT_EDGE_W || nearR <= RECT_EDGE_W) {
        if (y >= y0 - RECT_BAND && y <= y1 + RECT_BAND) return -5;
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
        // 仅命中锚点右侧（射线延伸方向）的水平段
        var hx = chart.x(d.p1.i);
        return x >= hx - HIT && Math.abs(y - chart.y(d.p1.p)) <= HIT;
      }
      if (d.type === 'measure') {
        // 测量工具：命中半透明矩形内部（含边缘容差）
        var mx0 = Math.min(p[0].x, p[1].x), mx1 = Math.max(p[0].x, p[1].x);
        var my0 = Math.min(p[0].y, p[1].y), my1 = Math.max(p[0].y, p[1].y);
        return x >= mx0 - HIT && x <= mx1 + HIT && y >= my0 - HIT && y <= my1 + HIT;
      }
      if (d.type === 'longpnl' || d.type === 'shortpnl') {
        // 盈亏工具：命中三条线（开仓/止盈/止损）覆盖的整个垂直范围
        var pnYs = [p[0].y];
        if (p[1]) pnYs.push(p[1].y);
        if (p[2]) pnYs.push(p[2].y);
        var pmx0 = Math.min(p[0].x, p[1] ? p[1].x : p[0].x), pmx1 = Math.max(p[0].x, p[1] ? p[1].x : p[0].x);
        var pmy0 = Math.min.apply(null, pnYs), pmy1 = Math.max.apply(null, pnYs);
        return x >= pmx0 - HIT && x <= pmx1 + HIT && y >= pmy0 - HIT && y <= pmy1 + HIT;
      }
      if (d.type === 'rect') {
        /* 矩形（无边框）：统一走 _hitRect 判定——未选中时仅边缘区可命中（中心穿透），
         * 已选中时整块可命中（中心区整体拖动）；此处仅作兜底，语义与 hitTest 保持一致 */
        return this._hitRect(chart, d, x, y, this.selectedId === d.id) != null;
      }
      if (d.type === 'segment' || d.type === 'ray' || d.type === 'trend') {
        if (d.type === 'ray') {
          // 射线：只命中 p1→p2 方向的延长线上
          var dx = p[1].x - p[0].x, dy = p[1].y - p[0].y;
          var L = dx * dx + dy * dy;
          if (!L) return false;
          var t = ((x - p[0].x) * dx + (y - p[0].y) * dy) / L;
          if (t < 0) return false;
          return distToLine(x, y, p[0].x, p[0].y, p[1].x, p[1].y) <= HIT;
        }
        return distToSeg(x, y, p[0].x, p[0].y, p[1].x, p[1].y) <= HIT;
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
      if (d.type === 'fibext') {
        // 仅命中实际绘制的元素：A→B→C 参考折线 与 各比例投影水平线（从 C 的 x 画到右边界）
        if (!d.p3) {
          // 绘制中预览（只点了 A、B）：仅命中 A→B 参考线
          return distToSeg(x, y, p[0].x, p[0].y, p[1].x, p[1].y) <= HIT;
        }
        var A = d.p1, B = d.p2, Cc = d.p3;
        var diff = B.p - A.p;                       // 定向价差（与绘制一致）
        var levels = (d.levels && d.levels.length) ? d.levels : FIBEXT_LEVELS;
        var xe = chart.plot.x + chart.plot.w;        // 投影水平线右端点（与 _fibext 渲染一致）
        // A→B 与 B→C 参考折线
        if (distToSeg(x, y, p[0].x, p[0].y, p[1].x, p[1].y) <= HIT) return true;
        if (distToSeg(x, y, p[1].x, p[1].y, p[2].x, p[2].y) <= HIT) return true;
        // 投影水平线
        for (var ei = 0; ei < levels.length; ei++) {
          var ep = Cc.p + diff * levels[ei];
          var ey = chart.y(ep);
          if (distToSeg(x, y, p[2].x, ey, xe, ey) <= HIT) return true;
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
      var a = [{ x: chart.x(d.p1.i), y: chart.y(d.p1.p) }];
      if (d.p2) a.push({ x: chart.x(d.p2.i), y: chart.y(d.p2.p) });
      if (d.p3) a.push({ x: chart.x(d.p3.i), y: chart.y(d.p3.p) });
      return a;
    },

    /* ---------- 渲染 ---------- */
    render: function (ctx, chart) {
      var pl = chart.plot;
      ctx.save();
      ctx.beginPath();
      ctx.rect(pl.x, pl.y, pl.w, pl.h);
      ctx.clip();
      /* 画线层被隐藏时（Tab 切换）整层跳过：连选中手柄、悬停高亮都不画。
       * clip / restore 照常成对执行，保证调用方的画布状态栈不被破坏。 */
      if (this.hidden) { ctx.restore(); return; }
      for (var i = 0; i < this.items.length; i++) {
        var d = this.items[i];
        if (!d || !d.p1) continue;
        this.drawItem(ctx, chart, d, d.id === this.selectedId, d.id === this.hoverId);
      }
      ctx.restore();
    },

    /* 单条画线渲染（绘制中的预览也走这里） */
    drawItem: function (ctx, chart, d, sel, hov) {
      var pl = chart.plot;
      ctx.save();
      ctx.lineWidth = (d.width || 1.6) + (sel ? 0.8 : 0) + (hov ? 0.4 : 0);
      ctx.strokeStyle = d.color;
      ctx.fillStyle = d.color;
      ctx.setLineDash(d.dash ? [6, 4] : []);
      switch (d.type) {
        case 'segment': case 'trend': this._segment(ctx, chart, d, d.type === 'trend'); break;
        case 'ray': this._ray(ctx, chart, d); break;
        case 'hline': this._hline(ctx, chart, d); break;
        case 'fib': this._fib(ctx, chart, d); break;
        case 'fibext': this._fibext(ctx, chart, d); break;
        case 'text': this._text(ctx, chart, d); break;
        case 'arrowup': case 'arrowdown': this._arrow(ctx, chart, d); break;
        case 'measure': this._measure(ctx, chart, d); break;
        case 'rect': this._rect(ctx, chart, d); break;
        case 'longpnl': case 'shortpnl': this._pnl(ctx, chart, d); break;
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

    /* 射线：从 p1 经 p2 方向延伸到图表边缘 */
    _ray: function (ctx, chart, d) {
      var x1 = chart.x(d.p1.i), y1 = chart.y(d.p1.p);
      var x2 = chart.x(d.p2.i), y2 = chart.y(d.p2.p);
      var dx = x2 - x1, dy = y2 - y1;
      if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return;
      var pl = chart.plot;
      // 取足够大的延伸系数到达边界
      var t = 1e5;
      if (dx > 0) t = Math.min(t, (pl.x + pl.w + 20 - x1) / dx);
      else if (dx < 0) t = Math.min(t, (pl.x - 20 - x1) / dx);
      if (dy > 0) t = Math.min(t, (pl.y + pl.h + 20 - y1) / dy);
      else if (dy < 0) t = Math.min(t, (pl.y - 20 - y1) / dy);
      ctx.beginPath();
      ctx.moveTo(x1, y1); ctx.lineTo(x1 + dx * t, y1 + dy * t);
      ctx.stroke();
    },

    _hline: function (ctx, chart, d) {
      var y = chart.y(d.p1.p);
      var pl = chart.plot;
      var xl = chart.x(d.p1.i);   // 射线起点：锚点所在的K线中央竖轴
      ctx.beginPath();
      ctx.moveTo(xl, y); ctx.lineTo(pl.x + pl.w, y);   // 仅向右延伸的水平射线
      ctx.stroke();
    },

    _fmtLv: function (lv) {
      return String(Math.round(lv * 1000) / 1000);
    },

    /* 斐波那契回撤：比例可用 d.levels 自定义
     * 无背景填充，水平线只覆盖 A→B 的横向范围，不向右无限延长 */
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
        ctx.strokeStyle = d.color;
        ctx.lineWidth = (lv === 0.5 ? 1.4 : 0.9) * (d.width || 1.6);
        ctx.setLineDash(d.dash && (lv === 0 || lv === 1) ? [6, 4] : (lv === 0 || lv === 1) ? [] : [4, 3]);
        ctx.beginPath();
        ctx.moveTo(xs, y); ctx.lineTo(xe, y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.font = '10px ' + FONT;
        ctx.fillStyle = d.color;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText(this._fmtLv(lv), xs + 4, y - 2);   // 线左侧仅显示比例，不含价格
      }
      ctx.restore();
    },

    /* 斐波那契扩展（AB=CD）：A=p1, B=p2, C=p3
     * 以 B→A 的价差（带方向）从 C 投影：D = C + ratio × (B - A) */
    _fibext: function (ctx, chart, d) {
      var pl = chart.plot;
      var A = d.p1, B = d.p2, C = d.p3;
      if (!A || !B) return;
      var ax = chart.x(A.i), ay = chart.y(A.p);
      var bx = chart.x(B.i), by = chart.y(B.p);
      // 缺 C 点（绘制中预览，只点了 A、B）：先画 A→B 参考线
      if (!C) {
        ctx.save();
        ctx.globalAlpha = 0.85;
        ctx.beginPath();
        ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.font = '10px ' + FONT;
        ctx.fillStyle = d.color;
        ctx.textAlign = 'center'; ctx.textBaseline = 'top';
        ctx.fillText('A', ax, ay + 4); ctx.fillText('B', bx, by + 4);
        ctx.restore();
        return;
      }
      var cx = chart.x(C.i), cy = chart.y(C.p);
      var levels = (d.levels && d.levels.length) ? d.levels : FIBEXT_LEVELS;
      var diff = B.p - A.p;   // 定向价差
      ctx.save();

      // A→B→C 参考折线
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.lineTo(cx, cy);
      ctx.stroke();
      ctx.globalAlpha = 1;

      // 比例投影水平线（从 C 的 x 画到右边界）
      for (var i = 0; i < levels.length; i++) {
        var lv = levels[i];
        var price = C.p + diff * lv;
        var y = chart.y(price);
        ctx.strokeStyle = d.color;
        ctx.lineWidth = (lv === 1 ? 1.4 : 0.9) * (d.width || 1.6);
        ctx.setLineDash(d.dash ? [6, 4] : (lv === 1 ? [] : [4, 3]));
        ctx.beginPath();
        ctx.moveTo(cx, y); ctx.lineTo(pl.x + pl.w, y);
        ctx.stroke();
        ctx.setLineDash([]);
        var label = (lv === 1 ? '1' : this._fmtLv(lv));   // 线左侧仅显示比例/标识，不含价格；1.0 线标简洁「1」，避免 AB=CD 冗长遮挡
        ctx.font = '10px ' + FONT;
        ctx.fillStyle = d.color;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText(label, cx + 4, y - 2);
      }
      // A/B/C 端点小标签
      ctx.font = '10px ' + FONT;
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillStyle = d.color;
      ctx.fillText('A', ax, ay + 4); ctx.fillText('B', bx, by + 4); ctx.fillText('C', cx, cy + 4);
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
     * 其余画线工具（斐波那契回撤 / 斐波那契拓展 / 测量 / 盈亏）的标签一律固定小号，不乘 k。 */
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
     * 其他画线工具（斐波那契回撤 / 斐波那契拓展 / 测量 / 盈亏 + 右上角盈亏比数值）的标签固定小号，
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

    /* 测量工具：半透明矩形（虚线边缘）+ 中央标注「K线根数 + 波动百分比」
     * 两点对角确定矩形；根数 = |i2-i1| + 1（含两端）；百分比 = (p2-p1)/p1 × 100，带正负号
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
      // 中央统计标注：K线根数 + 波动百分比
      var n = Math.round(Math.abs(d.p2.i - d.p1.i)) + 1;      // 含两端的K线根数
      var base = d.p1.p || 1;
      var pct = (d.p2.p - d.p1.p) / base * 100;
      var txt1 = n + ' 根';
      var txt2 = (pct >= 0 ? '+' : '-') + Math.abs(pct).toFixed(2) + '%';
      ctx.font = '10px ' + FONT;
      var w1 = ctx.measureText(txt1).width, w2 = ctx.measureText(txt2).width;
      var w = Math.max(w1, w2) + 12, h = 30;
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
      ctx.restore();
    },

    /* 矩形：两点确定对角，内部浅淡半透明填充（随当前工具颜色可调），边框沿用线型设置 */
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
    _pnl: function (ctx, chart, d) {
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
      var cx = rx + rw / 2;
      var pl = chart.plot;

      /* 价格与幅度计算 */
      var entryPrice = d.p1.p;
      var tpPrice = d.p2 ? d.p2.p : entryPrice;
      var slPrice = d.p3 ? d.p3.p : entryPrice;
      var tpAmt = Math.abs(tpPrice - entryPrice);
      var slAmt = Math.abs(slPrice - entryPrice);
      var tpPct = tpAmt / (entryPrice || 1) * 100;
      var slPct = slAmt / (entryPrice || 1) * 100;
      /* 点数口径（2026-10-20 需求）：chart.pointUnit 由 app 在每次 setData 后写入 ——
       * 欧美 1 点 = 0.0001（pip），其余标的 1 点 = 1 个价格单位。
       * unit ≠ 1 时止盈 / 止损标签改标「+150点」，其余标的照旧标百分比（行为不变）。 */
      var ptU = chart.pointUnit > 0 ? chart.pointUnit : 1;
      var ptLabel = function (name, amt, pct, sign) {
        if (ptU === 1) return name + ' ' + sign + pct.toFixed(2) + '%';
        return name + ' ' + sign + String(Math.round(amt / ptU * 10) / 10) + '点';
      };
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
        /* 止盈标签：仅「止盈」+ 百分比（不显示价格与绝对幅度） */
        ctx.font = '10px ' + FONT;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        var tpSign = long ? '+' : '-';
        var tpTxt = ptLabel('止盈', tpAmt, tpPct, tpSign);
        ctx.fillStyle = C_TP;
        ctx.fillText(tpTxt, cx, yTP_line);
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
        /* 止损标签：仅「止损」+ 百分比（不显示价格与绝对幅度） */
        ctx.font = '10px ' + FONT;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        var slSign = long ? '-' : '+';
        var slTxt = ptLabel('止损', slAmt, slPct, slSign);
        ctx.fillStyle = C_SL;
        ctx.fillText(slTxt, cx, ySL_line);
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

      ctx.restore();
    }
  };

  global.Drawings = Drawings;
  global.FIB_LEVELS = FIB_LEVELS;
  global.FIBEXT_LEVELS = FIBEXT_LEVELS;
  global.DRAW_NEED = NEED;
  global.DRAW_TEXT_SCALE = { MIN: TEXT_SCALE_MIN, MAX: TEXT_SCALE_MAX, HANDLE: TEXT_SCALE_HANDLE };
})(window);
