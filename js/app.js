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
    /* 2026-09-24 六次调整：state.playing / speed（10x 倍速）/ baseInterval 三个字段删除；
     * ★ G217（2026-12-22）自动播放改以模块级开关 autoOn / autoAcc / autoLast 实现
     *   （不占 state 字段）；★ G218：空格 = 单步 + 按住连播（松开即停），「=」= 开关自动播放。 */
    periodMul: 1,                                  // 周期聚合倍数（合并几根基础K线）
    baseKInterval: 3600000,                        // 基础K线周期(ms)
    follow: true,                                  // 向前步进时隐式跟随（手动平移后暂停跟随）
    sessions: null,               // 跳空分日扫描结果（mode / times / timesAll / gapMs / count），见 loadData
    datasetId: null,              // 当前标的内置数据集 id（XAU）；CSV / 示例数据为 null
    tool: 'select',
    /* 显示范围模式（2026-11-22 G134 定稿：**只剩两档**）：
     *   'prevAll' = 「仅显示所选日期之前的数据」：左侧不设下限（可一直翻到数据开头），
     *               右侧前沿封顶在回放点 —— 该日期**之后**的行情一根都不给看；
     *   'all'     = 「显示全部数据」：前后都不限，数据末尾的 K 线一并显示。
     * 只影响「显示范围」，不改动回放起点本身（回放 / 撮合 / 盈亏照旧）。
     * ★ 原先的 'prev1'（只看回放起点所在交易日 + 前一个交易日）**已整体下线**：
     *   三档变两档之后它既不是日历选项、也不再是初始 / 复位态，代码里一次都不出现；
     *   连带 pullToLimit()（把视口从「已不可看」处拉回下限）一并删除 —— 两档都没有左下限。
     * ★ 「生效中」的值：只有「选择日期跳转」（dateStart）与复位路径会改写它 ——
     *   随机起点（固定 prevAll）、切周期、换数据集都不会拿日历里的选项去改它。
     * 初始 / 复位后恒为 'prevAll'（受限但不遮历史）：页面刚打开、换数据集时都还没有
     * 「日期跳转」这个动作，保持看不到未来行情更稳妥。 */
    dayScope: 'prevAll',
    /* 日历里选中的「下一次日期跳转用」的值（2026-11-22 起两档：'prevAll' / 'all'）：
     * 点「之前 / 全部」只改这个值 + 刷新按钮态，**不碰当前图表**；
     * 真正落地发生在下一次 dateStart 里（state.dayScope = state.dayScopeNext）。
     * ★ 默认 'all'（用户 2026-09-25 定稿并沿用至今：「选择日期进行跳转时」默认就是「全部」）——
     *   否则每次跳转前都要先在日历里手动点一下才不被限制。 */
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
  /* 清空快照表，并以「当前这根 K 线」为起点重新拍一张。
     snapshots 与 snapKeys 必须成对重置，否则键序数组里会残留已失效的索引。
     换数据集（loadCSV）与回到回放起点（resetReplay）两处原本各抄了一份，现统一走这里。 */
  function reseedSnapshots() {
    snapshots = {}; snapKeys = [];
    if (state.data.length) {
      engine.setBar(state.data[state.idx], state.idx);
      snapshots[state.idx] = engine.snapshot(); snapKeys.push(state.idx);
    }
  }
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
  var shiftHeld = false;     // Shift 键是否按住：线段/趋势线锁定水平
  /* ---------- 框选删除（G104，2026-11-06） ----------
   * capsHeld：CapsLock 是否**物理按着**（keydown 置位 / keyup 复位 / 窗口失焦复位）。
   *   ★ 只看「按住」，绝不看「大写锁定是否打开」—— 后者是系统级开关，网页只能读到
   *     开关状态（getModifierState('CapsLock')），读不到"这一下正按着"。
   *     若拿开关状态当触发条件，大写档一直开着的用户每次拖屏幕都会误删一片画线。
   * BOX_MIN：框的宽与高**都**小于它时视为「点了一下」，不删任何东西。
   *   只判一条边不够 —— 用户完全可能故意拉一条很窄的横条去横扫一排水平线。
   * 删除只在 mouseup 发生一次；拖动过程只画框、不删（见 onUp 的 boxSel 分支）。 */
  var capsHeld = false;
  var BOX_MIN = 4;

  // 受 Shift 水平锁定的画线类型
  function isHorizType(t) { return t === 'segment' || t === 'trend'; }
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
   *    测量 / 斐波 / 矩形仍保留「弱磁吸 + 自由定位」，如需扩投只需加进这里。 */
  /* 2026-09-20 晚：二次交互的「锁定 K 线中心」机制整体撤销（用户要求）——
   * 线段 / 箭头拖端点、整体平移一律**自由拖动**（索引可为小数），松手不再吸附回
   * K 线中心，吸附提示线（chart.snapHintX）一并删除。保留的规则只剩：
   *   · **首次落点**仍取整到 K 线中央竖轴（画线确认那一刻）；
   *   · 未拖动时十字光标横向吸附（与画线无关，恒开启）；
   *   · 弱磁吸（7px 内吸附 OHLC）对所有工具照常生效。 */
  /* 2026-11-15（G120）：「鼠标箭头回归横轴磁吸」—— 用户要求**蘑菇箭头的二次交互
   * 仍然保持横轴磁吸**，把上面②③④对箭头单独恢复（线段等其余图形维持自由拖动）：
   *   · 拖端点手柄 / 拖箭身 → 索引一律走 arrowSnapIndex（取整并夹进数据范围）；
   *   · 拖动期间十字光标 x 同步锁到同一根 K 线中心（onMove 的 arrowDrag）。
   * 与 2026-09-20 那次整体撤销的差别只在范围：**只有单点图标箭头要「一格一根」**，
   * 因为它的语义就是「指着某一根 K 线」；有跨度的图形（线段 / 测量 / 矩形…）
   * 一旦跳格反而难对齐，仍保持逐像素自由。 */
  var fibEditing = null;     // 正在编辑比例的斐波画线对象

  /* ================= 工具 ================= */
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function d() { return chart ? chart.priceDigits : 2; }
  function fmt(n) { return (n == null || !isFinite(n)) ? '--' : Number(n).toFixed(d()); }
  /* 金额格式化 sgn() 已随「盈亏只显示百分比」一并删除（2026-09-20 需求）。 */
  function pnlCls(n) { return n >= 0 ? 'pnl-up' : 'pnl-down'; }
  /* ---- 盈亏点数：全应用唯一口径（2026-11-22 需求） ----
   * 需求：历史记录面板的盈亏**按点数统计**，不再显示百分比。
   * 公式：点数 = (出场价 − 开仓价) × 方向（做空取反），也就是「行情实走了多少点」——
   *       与图上「止损 / 止盈 N 点」完全同源（1 点 = 1 个价格单位，见下方 ptVal）。
   *       不含手续费：点数说的是价格走了多远，金额层面的事不混进来。
   * 历史列表卡片、收藏夹成员行、移出确认框、复盘弹窗标题、持仓浮动盈亏**全部**走这几个
   * 函数，任意一处改了公式，别处立刻跟着变，不存在两套算法漂移的可能。
   * 旧记录缺开仓价 / 平仓价（价格算不出来）时返回 null → 调用方**留空占位**，
   * 既不退回显示金额，也不伪造 0 点。 */
  function ptsOfTrade(entry, exit, side) {
    var e = Number(entry), x = Number(exit);
    if (!(e > 0) || !(x > 0) || !isFinite(e) || !isFinite(x)) return null;
    var v = (x - e) * (side === 'sell' ? -1 : 1);
    var k = Math.pow(10, d());
    return Math.round(v * k) / k;
  }
  /* 点数文本：赢利带「+」、亏损自带「−」、恰好持平写 0；
   * 末尾多余的 0 去掉（+500 而不是 +500.00）——
   * 2026-11-22：**不带任何单位后缀**，「点」字整条下线（用户：「不要加上点，就写变动的数字」），
   * 图上止盈 / 止损标签同样是裸数字，全场只有数字本身。 */
  function ptsSignedTxt(v) {
    if (v == null || !isFinite(v)) return '';
    return (v > 0 ? '+' : '') + trimNum(v);
  }
  /* 历史记录版（列表 / 收藏夹 / 确认框 / 复盘标题共用同一个入参结构） */
  function pnlPtsOf(rec) {
    return rec ? ptsOfTrade(rec.entry, rec.exit, rec.side) : null;
  }
  function pnlPtsTxt(rec) {
    return ptsSignedTxt(pnlPtsOf(rec));
  }

  /* ---- 盈亏比（R 倍数，2026-11-24 G148 需求）----
   * 口径：1R = 这一笔自己承担的初始风险（止损距离），记录里只存**结果倍数**。
   *   · 亏损单：归档即 -1R —— 用户明确「无需手动输入」；
   *   · 持平单：归档即 0R —— 既没赚也没亏，不算盈利交易，不该拦着人填；
   *   · 盈利单：归档时留空（null），**必须在平仓面板手填正数**，否则面板不放行。
   * 展示格式：1R / 2R / 2.5R（去尾零）/ -1R / 0R —— **不加「+」号**，正数裸写倍数。
   * ★ 老记录没有 rMultiple：亏损与持平按同一规则**派生**（读的时候算，不写盘），
   *   盈利一律留空 —— 不替用户猜「赚了几倍」，也不伪造数据。
   * ★ 盈亏比与盈亏点数是**两个独立字段**：点数说行情走了多远，R 说这笔交易赚了几倍
   *   风险，两者不互相推导（止损距离因人而异，没有可比对的唯一分母）。
   * ★ G211（2026-12-20）：判据只看**离场时的盈亏 pnl**，不看 reason —— 止损离场同样适用：
   *   亏损状态（pnl<0）才自动 -1R；止损被抬高后以盈利状态离场（pnl>0）不自动记 -1R，
   *   留空待填（"待填"）。 */
  function rMulOf(rec) {
    if (!rec) return null;
    if (typeof rec.rMultiple === 'number' && isFinite(rec.rMultiple)) return rec.rMultiple;
    if (typeof rec.pnl === 'number' && isFinite(rec.pnl)) {
      if (rec.pnl < 0) return -1;
      if (rec.pnl === 0) return 0;
    }
    return null;
  }
  function rMulTxt(rec) {
    var v = rMulOf(rec);
    return v == null ? '' : trimNum(v) + 'R';
  }
  /* 这一笔**该不该让用户填**：只有盈利单要填（亏损 / 持平是系统给定）。
   * G211：只看 pnl > 0，不按 reason 豁免 —— 止损被抬高后盈利离场同样待填。
   * 缺开平仓价（pnl 非数值）的老记录不必填。 */
  function rMulNeed(rec) {
    return !!rec && typeof rec.pnl === 'number' && isFinite(rec.pnl) && rec.pnl > 0;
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
  function requestRender() {
    needsRender = true;
  }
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
    purgeDroppedDatasets();   // 早于 histLoad / favLoad：先把已下线标的的本地档案清掉
    /* 随机起点的「勾选品种」存档随功能一起下线（2026-11-13）：老档案里可能还留着这份 JSON，
     * 随机已改为恒用顶栏当前标的，这份清单既不会被读也不会再被写，清掉免得日后被人翻出来误解。 */
    try { localStorage.removeItem('kline_random_pick_v1'); } catch (e) { }
    /* 同上：RSI 副图 2026-11-19 整体下线，'kline_rsi_v1' 不再被读也不再被写，
     * 清掉免得日后翻出来以为还有这套指标（清的是配置，不涉及任何历史成交 / 画线）。
     * ★ G213（2026-12-21）：MACD 副图整体删除（G155 加入 → G172 精简 → G209 加回慢线 → G213 删）；
     * ★ G221（2026-12-22）：按用户「把macd指标加回来」恢复 —— 'kline_macd_v1' 重新启用为它的配置档，
     *   这里**不再清它**（清掉就等于每次启动都把用户的 MACD 设置抹回默认）。 */
    try { localStorage.removeItem('kline_rsi_v1'); } catch (e) { }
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
      /* 框选删除的选择框（G104）：画线层之后、十字光标之前 ——
       * 压在 K 线与全部画线之上，拖动时一定看得见 */
      drawBoxSel(ctx, c);
    };
    chart.overlaysRender = drawOverlays;
    /* 画线层的「右侧轴栏价位标签」（G150，2026-11-24）：选中水平射线时在价格轴上标出它的价位。
     * 由 chart 在**十字光标之后**回调 —— 点中这条线的那一刻光标正停在同一价位上，
     * 两个标签会重叠，压在下面就会被光标标签盖住（要读的是这条线自己的价格）。 */
    chart.axisTagRender = function (ctx, c) { drawings.axisTag(ctx, c); };

    chart.resize();
    bindTopbar();
    bindToolbar();
    bindReplay();
    bindPanels();
    bindChart();
    bindContextMenu();
    bindQtyModal();          // 数量输入弹窗（G187）：右键止盈线设数量 / Ctrl+C 按量平仓
    bindHist();
    bindHistWipe();
    bindFibModal();
    bindIndicatorModal();    // 顶栏「指标」面板（EMA 均线的参数 / 颜色 / 色卡）+ 已保存配置的恢复
    bindThemeModal();        // 顶栏「外观」面板（背景 / K 线实体 / 边框 / 影线 / 座右铭）+ 已保存配色的恢复
    bindKeys();
    bindMouseSideButton();   // 鼠标侧前键 = 测量（该工具没有工具栏按钮，侧键是唯一入口）
    bindFavPanel();          // 收藏夹：新建 / 重命名 / 删除（2026-09-20 取代「统计」页）
    /* 调色板（2026-10-21）：把「指标」「外观」和画线工具栏里所有取色控件都包成方格色块入口，
     * 点开是我们的色卡面板（基础色卡 + 常用色 + 自定义），不再是系统取色器。
     * 必须在各面板完成绑定之后 —— 它只改 DOM 结构，不动任何监听器。 */
    bindPalette();

    // 同步已保存的画线工具配置到 UI（颜色 / 线型）
    setTool('select');

    window.addEventListener('resize', function () {
      chart.resize();
      requestRender();
    });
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
      /* 播放键（G217 定稿 + G218 空格长按连播 + G220 长按门槛，2026-12-22）：
       * 空格 = 单击推一根、按住满 0.5s 后连续播放（松开即停）；「=」= 持续自动播放开关。 */
      get stepKey() { return STEP_KEY; },
      get autoKey() { return AUTO_KEY; },
      get autoPlay() { return { on: autoOn, interval: AUTO_STEP_MS }; },
      get spaceHold() { return holdOn; },
      get spaceHoldDelay() { return HOLD_DELAY_MS; },
      toggleAutoPlay: function () { return autoToggle(); },
      /* 播放前的止损守卫（G140）：只读状态，供自动化验证。
       * missing() 返回**首个缺止损的持仓组**（null = 放行），blocked() 是它的布尔版。 */
      get stopGuard() {
        return {
          missing: function () {
            var g = missingStopGroup();
            return g ? { id: g.id, side: g.side, qty: g.qty, sl: g.sl } : null;
          },
          blocked: function () { return !!missingStopGroup(); },
          /* 有没有未平仓持仓（与 sl 设没设无关；旧 G146 的「持仓不连播」闸已随长按机制在 G215 删除，
           * 这个口径仍被 addonBlockReason / 加仓阻断用到）。 */
          hasPosition: function () { return hasOpenPosition(); }
        };
      },
      /* 高周期禁播守卫（G197，2026-12-09；G203 撤闸）：只读状态，供自动化验证。
       * cur()   = 当前周期毫秒；
       * entry() = 第一笔未平仓持仓的开仓周期（null = 持仓没带周期 / 没有持仓）；
       * cond() = 条件本身（当前周期 > 开仓周期）；blocked() = 闸开着且条件成立（G203 起恒 false）；
       * higher() = 条件成立时那个「更细的开仓周期」。 */
      get periodGuard() {
        return {
          /* G203（2026-12-19）：gate = 闸开着没（false = 高周期照常能播）；
           * cond = 条件本身（当前周期比开仓周期粗），与闸无关，留着供对账；
           * blocked = 真的会拦（闸开着 且 条件成立）。 */
          gate: HIGHER_PERIOD_GATE,
          cond: function () { return !!higherPeriodPos(); },
          cur: function () { return curPeriodMs(); },
          entry: function () {
            var ps = (engine && engine.positions) || [];
            for (var i = 0; i < ps.length; i++) {
              if (ps[i] && ps[i].qty > 1e-9) return ps[i].periodMs == null ? null : ps[i].periodMs;
            }
            return null;
          },
          blocked: function () { return HIGHER_PERIOD_GATE && !!higherPeriodPos(); },
          higher: function () {
            var p = higherPeriodPos();
            return p ? p.periodMs : null;
          }
        };
      },
      /* 回退（G161，2026-11-26）：只读状态 + 三个显式动作。
       * 界面上只有 #btnRewind 一个按钮 + 鼠标竖线，自动化需要能直接驱动状态机，
       * 所以把「进 / 出 / 落点 / 可用态 / 当前竖线索引 / 当前光标」都摊开。 */
      get rewind() {
        return {
          on: function () { return rewindOn; },
          idx: function () { return chart ? chart.rewindIdx : null; },
          available: function () {
            return !hasOpenPosition() && state.data.length > 1 && state.idx > 0;
          },
          targetAt: function (x) { return rewindTargetAt(x); },
          enter: function () { return rewindEnter(); },
          exit: function () { return rewindExit(); },
          pick: function (i) { return rewindPick(i); },
          cursor: function () { return canvas ? String(canvas.style.cursor || '') : ''; }
        };
      },
      /* 框选删除（G104）：只读状态 + 拖动中的选择框。
       * 供自动化验证三件事：CAPS 状态认的是「按住」、拖动中框存在、松手后框消失。 */
      get boxSelect() {
        return {
          minSide: BOX_MIN,
          caps: function () { return capsHeld; },
          active: function () { return !!(drag && drag.mode === 'boxSel'); },
          rect: function () { return boxRect(); }
        };
      },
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
      openRvBox: function (uid) { return openRvBox(uid); },
      closeRvBox: function () { return closeRvBox(); },
      saveRvBox: function () { return saveRvBox(); },
      setRvDraft: function (t) { rvBoxDraft = String(t == null ? '' : t); },
      /* 收藏夹（2026-09-20 取代原「统计」页）：供控制台 / 自动化验证使用 */
      get fav() { return fav; },
      get favDirty() { return favDirty; },
      favLoad: function () { return favLoad(); },
      /* 已下线标的的本地档案清理（2026-11-04）。启动时自动跑一次；这里再暴露出来，
         好让回归能直接构造脏数据验证它到底删了什么。 */
      purgeDroppedDatasets: function () { return purgeDroppedDatasets(); },
      favFolders: function () { return fav.folders; },
      favMembers: function (id) { return favMembers(favFind(id)); },
      favFoldersOf: function (uid) { return favFoldersOf(uid); },
      createFav: function (name, uid) { return createFav(name, uid); },
      renameFav: function (id, name) { return renameFav(id, name); },
      requestDeleteFav: function (id) { return openFavDelConfirm(id); },
      deleteFav: function (id) { return deleteFav(id); },
      toggleFavMember: function (fid, uid) { return toggleFavMember(fid, uid); },
      renderFavList: function () { return renderFavList(); },
      /* 收藏夹手动排序（2026-10-18）：顺序就存在 fav.folders 的数组顺序里 */
      favMoveFolder: function (from, to) { return favMoveFolder(from, to); },
      favDropSlot: function (y, rects) { return favDropSlot(y, rects); },
      get favDrag() { return favDrag; },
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
      /* 系统自动收藏夹（2026-10-20「亏损」→ 2026-11-23 收敛为六类）：
       * 系统检测到符合判据的成交就自动收录，自动收录不点亮星标。
       * ★ early「提前离场」的入口在 G143 一并删除（夹子下线），别再对外暴露。 */
      favLossSync: function () { return favLossSync(); },
      autoSyncAll: function () { return autoSyncAll(); },
      lossFolder: function () { return lossFolder(); },
      isLossRecord: function (rec) { return isLossRecord(rec); },
      get favLossState() { return { off: !!autoStateOf('loss').off, excl: Object.keys(autoStateOf('loss').excl) }; },
      /* 自动收录的开关（true = 暂停）。等价于「删掉那个自动夹之后的状态」——
       * 测试与排查用：关掉后对应的 sync 什么都不做，收藏夹列表回到纯手动的状态。 */
      setFavLossOff: function (v) { return setFavLossOff(v); },
      /* 交易类型大类夹（G92，2026-11-02）：各夹子走**同一个**通用入口，
       * 参数就是大类值（sweep / resstack / mastrat，G159 起 3 个）。
       * 定义表也一并放出来，测试与排查不必再抄一份名字清单。 */
      favSubSync: function (sub) { return favSubSync(sub); },
      favSubFolder: function (sub) { return favSubFolder(sub); },
      setFavSubOff: function (sub, v) { return setFavSubOff(sub, v); },
      autoDefs: function () { return AUTO_DEFS; },
      autoOrder: function () { return AUTO_ORDER.slice(); },
      favSubState: function (sub) {
        var st = autoStateOf(sub);
        return { off: !!st.off, excl: Object.keys(st.excl) };
      },
      isTradeSubRecord: function (rec, sub) {
        var d = AUTO_DEFS[sub];
        if (!isTradeTypeDef(d)) return false;
        return recHasAnySub(rec, d.subs && d.subs.length ? d.subs : [d.sub]);
      },
      removeFavMember: function (fid, uid) { return removeFavMember(fid, uid); },
      /* 收藏夹里的备注：就地编辑（2026-09-22 起取消只读展开/收起，打开即编辑） */
      openFavRvBox: function (uid) { return openFavRvBox(uid); },
      closeFavRvBox: function () { return closeFavRvBox(); },
      saveFavRv: function () { return flushFavRvSave(false); },
      closeFavRvBoxAndSave: function () { return flushFavRvClose(); },
      setFavRvDraft: function (t) { favRvDraft = String(t == null ? '' : t); },
      get favRvUid() { return favRvUid; },
      /* 点成员 = 定位 + 打开备注编辑器（2026-09-22 交互改版） */
      expandFavNoteOnJump: function (uid) { return expandFavNoteOnJump(uid); },
      /* 盈亏点数（G141 · 2026-11-22 统一口径：列表 / 确认框 / 浮盈都不再显示金额或百分比） */
      pnlPtsOf: function (rec) { return pnlPtsOf(rec); },
      pnlPtsTxt: function (rec) { return pnlPtsTxt(rec); },
      rMulOf: function (rec) { return rMulOf(rec); },
      rMulTxt: function (rec) { return rMulTxt(rec); },
      rMulNeed: function (rec) { return rMulNeed(rec); },
      /* 调色板（2026-10-21）：常用色 / 基础色卡 / 开关面板。色块是用户自己攒的那一组，
       * 存档 kline_palette_v1，所有颜色控件共用同一份。 */
      paletteFavs: function () { return window.Palette ? window.Palette.favs() : []; },
      setPaletteFavs: function (arr) { return window.Palette ? window.Palette.setFavs(arr) : []; },
      togglePaletteFav: function (h) { return window.Palette ? window.Palette.toggleFav(h) : false; },
      clearPaletteFavs: function () { return window.Palette ? window.Palette.clearFavs() : 0; },
      paletteSwatches: function () { return window.Palette ? window.Palette.baseSwatches() : []; },
      paletteMaxFavs: function () { return window.Palette ? window.Palette.maxFavs : 0; },
      openPalette: function (id) { return window.Palette ? window.Palette.open($(id), null) : false; },
      closePalette: function () { return paletteClose(); },
      paletteOpen: function () { return paletteOn(); },
      applyPaletteHex: function (h) { return window.Palette ? window.Palette.applyHex(h) : false; },
      /* 点数文本（统一口径 1 点 = 1 个价格单位；单位表已随 EURUSD 一起移除） */
      ptsTxt: function (price, base) { return ptsTxt(price, base); },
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
      calPick: function (d) { return calPick(d); },
      /* 日期有效性（G193）：'ok' / 'closed'（休市） / 'out'（旧年份等越界） / 'bad'（格式）。
       * 自动化直接核对日期框该显示什么，不必自己去猜 min/max 与交易日的对应关系。 */
      calDayStatus: function (d) { return calDayStatus(d); },
      /* Enter「回到最新一根K线」（G134，2026-11-22）：与键盘 Enter 走同一个 gotoLatestBar，
       * 自动化不必合成键盘事件；返回是否真的滚动了（无数据时为 false）。 */
      gotoLatestBar: function () { return gotoLatestBar(); },
      /* 外观（2026-10-19）：配色与座右铭。setTheme 是**局部更新**，只传要改的字段；
       * theme 返回当前生效值；themeDefaults 是内置默认（测试与「恢复默认」共用同一份）。
       * 随机起点（2026-10-19）：randomStart 走界面同一个入口，sessionOpens 给出
       * 「当前周期里各交易日开盘那几根」的索引，供自动化核对「起点之前确有前一日」。
       * 2026-11-16 起落点不再是开盘那根（改为交易时段内任意一根），sessionOpens 的用途
       * 只剩分日核对，别拿它当落点白名单。 */
      setTheme: function (p) { return applyTheme(p); },
      /* 指标：EMA 均线（2026-11-13）—— emaConfig 给出全部均线的配置（含「级别」），
       * setEmaConfig 整体替换（与面板走同一套归一 / 落盘 / 重算），emaAdd / emaRemove
       * 对应面板上的「+ 添加均线」与行尾删除。 */
      emaConfig: function () { return emaRead(); },
      setEmaConfig: function (list) {
        emaList = emaNormList({ list: list });
        /* 传进来的配置里有开着的那就显示出来（总闸也一并打开），否则保持关闭口径 */
        emaAllOn = emaList.some(function (x) { return !!x.on; });
        rebuildEmaRows(); syncEmaUI(); emaPushToChart(); emaPersist(); requestRender();
        return emaRead();
      },
      reloadEma: function () { emaLoad(); return emaRead(); },
      emaAdd: function () { return emaAdd(); },
      emaRemove: function (i) { return emaRemove(i); },
      emaReset: function () { return emaResetAll(); },
      /* 指标总开关（G125，2026-11-19）：面板顶部「隐藏 / 显示指标」那一键。
       * 只读状态 + 切换入口，与按钮走同一个 indHideApply，自动化不必模拟点击。
       * 注意它**不改** emaConfig 里的 on —— 门帘而已，刷新即恢复显示。 */
      get indicatorsHidden() { return indHidden; },
      setIndicatorsHidden: function (v) { return indHideApply(v); },
      /* G223（2026-12-22）：均线交叉点亮点恒开（不再是可选项）⇒ 面板开关、存档键与
       * 两个对外句柄一并退役（无 emaCrossMark / setEmaCrossMark）。 */
      /* 指标面板的折叠与均线总开关（G162，2026-11-27）：自动化不必去猜 DOM 的
       * aria-expanded —— 这里读的就是面板真正的状态（与 DOM 由同一处写入同步翻）。
       * 读写都走面板用的那两个函数，所以程序化操作与手点完全同一条路径。 */
      get indFoldState() { return { macd: indFold.macd, ema: indFold.ema, bos: indFold.bos }; },
      setIndFold: function (key, open) { return indFoldApply(key, open); },
      get emaAllVisible() { return emaAllOn; },
      setEmaAllVisible: function (v) { return emaAllApply(v); },
      /* 均线快捷开关（G171 / G171b，2026-11-29）：左上角那颗 EMA 芯片。
       * emaQuick 读出芯片**当前呈现的状态**（文案 / 亮暗 / 图上有几条），
       * 自动化据此核对「控件是否清晰标识当前状态」；动作只有 quickToggle 一个，
       * 走的与手点芯片是同一条路径，不另开一套逻辑。 */
      get emaQuick() {
        var total = emaList.length, shown = emaQuickShown();
        var box = $('emaQuick');
        return {
          text: EMA_QUICK_TEXT, shown: shown, total: total,
          on: shown > 0,
          cls: (box && box.className) ? String(box.className) : '',
          icColor: ($('emaQuickIc') && $('emaQuickIc').style) ? String($('emaQuickIc').style.background || '') : ''
        };
      },
      emaQuickToggle: function () { return emaQuickToggle(); },
      emaQuickSync: function () { return emaQuickSync(); },
      /* MACD 副图（G155 加入 / G172 精简 / G209 加回慢线 / G213 删 / G221 恢复）：
       * 只读句柄 + 重读存档 + 单键改色 + 整包改写。col 是三色的一份拷贝（改它不影响内部状态）；
       * setMacdColor 与面板色槽走的是同一条 macdPatch 通道，落盘 / 重绘 / 回填一次不少。 */
      get macdConfig() { return macdRead(); },
      reloadMacd: function () { macdLoad(); return macdRead(); },
      setMacdColor: function (key, hex) {
        var p = {}; p[key] = hex;
        return macdPatch({ col: p });
      },
      setMacdConfig: function (patch) { return macdPatch(patch || {}); },
      macdReset: function () { return macdResetAll(); },
      /* G226：左上角 MACD 快捷芯片连同 macdQuick* 句柄已删（副图开关只留面板 #chkMacdOn）。 */
      /* BOS / CHoCH 结构突破（G224，2026-12-22）：配置读写 + 当前结构事件（自动化据此核对线与条数）。 */
      bosConfig: function () { return bosRead(); },
      setBosConfig: function (patch) { return bosPatch(patch || {}); },
      reloadBos: function () { return bosLoad(); },
      bosReset: function () { return bosResetAll(); },
      get bosEvents() { return (chart && chart._bosEvents) ? chart._bosEvents().slice() : []; },
      /* 左上角 B/C 快捷芯片（G229，2026-12-23）：读出芯片**当前呈现的状态**（文案 / 亮暗），
       * 动作走与手点芯片同一条 bosPatch({ on }) 通道（落盘 / 推图 / 面板回填一次不少）。 */
      get bcQuick() {
        var box = $('bcQuick'), tx = $('bcQuickTx');
        var on = !!(bosCfg && bosCfg.on);
        return {
          text: BC_QUICK_TEXT, on: on,
          cls: (box && box.className) ? String(box.className) : '',
          tx: tx ? String(tx.textContent || '') : ''
        };
      },
      bcQuickToggle: function () { return bcQuickToggle(); },
      bcQuickSync: function () { return bcQuickSync(); },
      get theme() { return themeRead(); },
      themeDefaults: THEME_DEFAULTS,
      resetTheme: function () {
        chart.resetColors(); setMotto(MOTTO_DEFAULT); themePersist(); requestRender();
        return themeRead();
      },
      get motto() { return mottoText; },
      setMotto: function (t) { applyTheme({ motto: t }); return mottoText; },
      reloadTheme: function () { return themeLoad(); },
      randomStart: function (opts) { return randomStart(opts); },
      /* 全屏浮层换挂（2026-10-22）：调色板自己也会在 open 时点一次，
       * 免得「全屏事件还没派发完就点色块」那种时序漏网 */
      syncFullscreenOverlays: function () { return syncOverlaysForFullscreen(); },
      isFullscreen: function () { return isFullscreen(); },
      /* G188：全屏切换本身也露出来。自动化里 CDP 合成点击触发 requestFullscreen 时好时坏
       * （同一份脚本两次跑可能一次进得去一次 not granted），拿裸 API 测又会绕过
       * toggleFullscreen 里那套「主动 afterLayoutChange」的兜底 —— 露这个入口，
       * 自动化就能走**产品完整路径**（含 .then / 定时兜底 / 换挂 / 按钮状态）。 */
      toggleFullscreen: function () { return toggleFullscreen(); },
      exitFullscreen: function () { return exitFullscreen(); },
      randomStartIndex: function () { return randomStartIndex(); },
      /* 2026-11-16：候选区间（{lo, hi}）单独露出来 —— 自动化要能确定性地核对
       * 「下限 = max(60, 第二个交易日开盘)」「右端 = n-2」，靠抽样统计只能碰运气。 */
      randomStartRange: function () { return randomStartRange(); },
      sessionOpens: function () { return sessionOpenIndices(); },
      /* 止盈线（G192，2026-12-02）：双击删一条。自动化需要能直接读档位 / 直接触发删除，
       * 而真实双击还要先算 y 坐标 —— 两个入口都摊开：界面上走 canvas 的 dblclick，
       * 这里走同一个 removeTpLine（判定逻辑只有一份，桩与真机不会跑偏）。 */
      get tpLines() {
        return {
          of: function (gid) {
            var a = (engine.tpTiers && engine.tpTiers[gid]) || [];
            return a.map(function (t) {
              return { price: t.price, qty: t.qty, def: t.def, ord: t.ord, fired: !!t.fired };
            });
          },
          remove: function (gid, idx) { return removeTpLine(gid, idx); }
        };
      },
      /* 随机起点的可用态（G192）：与按钮 disabled 同一判据，供自动化直接核对 */
      get randomStartGate() {
        return {
          reason: function () { return randomStartBlockReason(); },
          blocked: function () { return !!randomStartBlockReason(); }
        };
      },
      /* 随机起点的「标的勾选」一整套（randomPick / setRandomPick / randChoose …）已于
       * 2026-11-13 随功能移除：随机恒用顶栏当前标的，不再有候选清单可配。 */
      /* 2026-11-04 精简版：开仓条件面板 / 平仓复盘面板整体剥离，对应 API 一并移除。
       * 复盘只剩「历史 / 收藏夹卡片上就地输入框」这一处入口（rec.review）。 */
    };

    /* 删除策略公示（控制台可见）：历史记录可自由删除 —— 用户本人于 2026-09-17 显式撤销了
     * 2026-09-14 设定的禁删规则。删除会立即写入 localStorage，无云端备份、不可找回。 */
    try { console.log('[历史记录删除策略] ' + HIST_DELETE_POLICY.note); } catch (e) { }

    loadSample();                     // 直接载入「默认数据」（首次为 XAU），**不弹任何窗口**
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
  /* 基础K序号 → 所在桶的显示索引（二分）。
   * fd 与总根数走显式入参：不同周期的聚合缓存要按**同一套**二分口径定位桶，
   * 各处抄一份必然漂移，所以抽出来共用（调用方按自己那份 fd 传入）。 */
  function bucketIndexOfIn(fd, baseIdx, total) {
    var N = total || (state.rawData ? state.rawData.length : 0);
    if (!fd || !fd.length) return 0;
    var x = Math.max(0, Math.min(baseIdx | 0, Math.max(0, N - 1)));
    var lo = 0, hi = fd.length - 1, ans = 0;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (fd[mid]._e > x) { ans = mid; hi = mid - 1; }
      else lo = mid + 1;
    }
    return ans;
  }
  function bucketIndexOf(baseIdx) {
    return bucketIndexOfIn(state.fullData, baseIdx, state.rawData.length);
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
  /* 基础K索引 → 显示索引（anchorBaseIndexIn 的精确逆变换）。
   * 抽成可传参版本，调用方按自己那份 fd / mul 换算。 */
  function anchorDisplayIndexIn(fd, mul, bi) {
    if (!fd || !fd.length) return bi;
    if (!mul || mul <= 1) return bi;
    var N = state.rawData ? state.rawData.length : 0;
    if (bi < 0) return bi / mul;                            // 左侧越界外推的逆变换
    if (bi >= N) {                                          // 右侧越界外推的逆变换
      var ls = (fd[fd.length - 1]._s != null) ? fd[fd.length - 1]._s : (fd.length - 1) * mul;
      return (fd.length - 1) + (bi - ls) / mul;
    }
    var k = bucketIndexOfIn(fd, bi, N);
    var b = fd[k];
    var s = (b._s != null) ? b._s : k * mul;
    var w = (b._e != null && b._e > b._s) ? (b._e - b._s) : mul;
    return k + (bi - s) / w;                                // 恢复桶内相对偏移（低周期下精确落回原位）
  }
  function anchorDisplayIndex(bi) {
    return anchorDisplayIndexIn(state.fullData, state.periodMul, bi);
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
  /* 用基础K实时合成“未走完”周期K线（覆盖 [_s, bp) 已播放部分，bp < _e）。
   * fd / raw 走入参，调用方按自己那份聚合缓存合成。 */
  function partialBarOf(fd, raw, k, bp) {
    var base = fd[k];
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
  function buildPartialBar(k, bp) {
    return partialBarOf(state.fullData, state.rawData, k, bp);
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
    syncChartBaseLimit();
    /* G224：BOS / CHoCH 结构线也只在「已确认的 K」上推进 —— 当前周期桶没走完时，前沿那根是实时合成的
     * 未收盘 K，状态机不许拿它当突破 K（与 Pine 的 barstate.isconfirmed 同一口径；
     * 闭合序列走 state.fullData，这里只给「最远能画到哪一根」）。 */
    if (chart) chart.bosLimit = (state.capIdx >= 0 && state.capIdx === state.idx) ? state.idx - 1 : Infinity;
  }
  /* 均线的「已播放边界」（2026-11-13）：跨级别均线取值时必须按已播放的基K根数钳制，
   * 否则那根「未走完」的显示K线会取到未来目标K线的 EMA —— 等于偷看行情。
   * 「全部」范围模式本来就把未来 K 线摊开了，这里同步放开，均线才不会在后半段断掉。 */
  function syncChartBaseLimit() {
    if (!chart) return;
    /* 只有 'all'（右侧也放开）才解除均线边界；'prevAll' 右侧仍封顶在回放点，
     * 均线必须继续按已播放基K数钳制，否则前沿那根会取到未来的 EMA。 */
    chart.baseLimit = (state.dayScope === 'all') ? Infinity : state.basePos;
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
     * 都读这一份标记。没有日界跳空的连续数据会自动退回自然日（2026-11-21 起三套内置数据都带日界）。 */
    state.sessions = DataUtil.markSessions(rows);
    pending = null; drawArm = null;
    buildPeriodOptions();
    if (!rebuildDisplay()) { toast('数据不足，至少需要 2 根K线', 'err'); return; }
    state.startBase = Math.min(61, Math.max(1, rows.length - 1));   // 默认起点（保留可前进空间）
    state.basePos = state.startBase;
    applyCapAtCurrent();              // idx / startIdx 就绪（mul=1 无封顶）
    chart.setData(state.data);
    emaRefresh();                          // 换了数据：每条均线按自己的级别重算（2026-11-13）
    macdRefresh();                         // G225：MACD 按「级别」重算（跨级别序列跟着新数据换）
    bosRefresh();                          // G224：BOS / CHoCH 结构事件跟着新数据重算（闭合K线 = state.fullData）
    chart.pointUnit = 1;                   // 点数单位：全标的统一 1 点 = 1 个价格单位
    chart.limitAnchor = state.startIdx;   // 可查看下限锚定回放起点（见 syncChart 注释）
    chart.resetPriceZoom();
    chart.resize();
    resetEngineKeepFee();
    reseedSnapshots();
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
    emaRefresh();                          // 切了周期：「跟随当前周期」的那几条要按新周期重算
    macdRefresh();                         // G225：MACD 级别判定跟着新周期重（跨级别序列仍按绝对毫秒算）
    bosRefresh();                          // G224：BOS / CHoCH 也按新周期重算（它读的就是当前周期的闭合K线）
    chart.pointUnit = 1;                   // 点数单位：全标的统一 1 点 = 1 个价格单位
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
      var it = items[n];
      remapAnchor(it, 'p1', oldFull, prevMul);
      remapAnchor(it, 'p2', oldFull, prevMul);
      remapAnchor(it, 'p3', oldFull, prevMul);
      /* ★ 路径（G200）：顶点是一整组数组，p1/p2 只是首尾别名 ——
       * 中间那些拐点必须逐点换算，否则切周期后折线只有首尾跟着走、中间原地不动。 */
      if (it.pts && it.pts.length) {
        for (var q = 0; q < it.pts.length; q++) remapPoint(it.pts[q], oldFull, prevMul);
        it.p1 = it.pts[0];
        it.p2 = it.pts[it.pts.length - 1];
      }
    }
  }
  function remapAnchor(it, key, oldFull, prevMul) {
    var p = it[key];
    if (!p || p.i == null) return;
    remapPoint(p, oldFull, prevMul);
  }
  function remapPoint(p, oldFull, prevMul) {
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
  /* ---- 跨周期定位的公共内核（2026-11-02） ----
   * 在 [i0, i1] 这段「当前周期」K 线里，找出成交价对应的那一根。
   *
   * 【第二层根因】旧规则只有一句「第一根区间包含成交价的K线」，方向对小周期切大周期成立，
   * 对**大周期切小周期**是系统性偏移：市价开仓 / 手动平仓的成交价恒等于当时那根K线的
   * **收盘价**（引擎 _fill / _close 传的就是 this.price() = currentBar.c），而粗K的收盘价
   * 又恒等于**桶内最后一根细K**的收盘价 —— 真值必然是桶尾。可桶内更早的细K，其高低区间
   * 也常常覆盖同一个价格，按「第一根包含」命中就会一路偏向桶首：
   *   实测 1时→5分 偏 9 根、1日→5分 偏 99 根（价格虽仍在区间内，但路径整体左移）。
   * 新规则分两级，顺序不能反：
   *   ① 先找**收盘价与成交价相等**的最后一根 —— 对市价单这是充要条件，精确锁死真值；
   *   ② 再退回「第一根区间包含成交价」；仍没有就取最近的一根（原有兜底，行为不变）。
   * 只有「点位成交」（限价 / Stop / 止损 / 止盈 —— 成交价是一个档位价而不是收盘价）
   * 才跳过第 ① 步，直接按「第一次触及该点位」定位，见 priceIsLevel()。 */
  function sameClose(a, b) {
    if (a == null || b == null) return false;
    return Math.abs(a - b) <= Math.abs(b) * 1e-9 + 1e-8;
  }
  function priceIsLevel(reason) {
    return !!(reason && /止损|止盈|限价|Stop/.test(String(reason)));
  }
  /* 【G154 · 2026-11-25】**开仓**这一头的定位规则，不再借用平仓 reason。
   * 旧实现把 rec.reason（= 平仓原因，如「止损」）直接喂给开仓的 pickBarInRange：
   *   soft=true ⇒ 开仓走「首次触及（取第一根区间包含成交价的K）」。于是
   *   **一笔市价开仓、止损出局的交易，开仓点会被系统性拽向桶首** —— 用户报的
   *   「9:45 入场，定位到 9:43」正是这一类：偏早、只差几根，且只在跨周期看图时才显形。
   * 正确判据是**开仓方式**（记录里的 orderKind，见 archiveTrade）：
   *   · market（B/S 键市价单）：成交价 = 当时那根显示 K 的**收盘价**
   *     ⇒ 落桶尾那一根（收盘价精确匹配），与引擎的成交语义一致；
   *   · 其它（突破单 / 限价单）：成交价是一个**档位价** ⇒ 首次触及即成交。
   * 老记录没有 orderKind（G77 之前的）按市价处理：绝大多数开仓都是市价，且这样至少
   *   不会因为「止损」两个字把开仓点往前拽。 */
  function entryIsLevel(rec) {
    var k = rec && rec.orderKind ? String(rec.orderKind) : 'market';
    return k !== 'market';
  }
  function pickBarInRange(i0, i1, price, soft, fallback) {
    if (price == null || !isFinite(price)) return fallback;
    i0 = Math.max(0, i0);
    i1 = Math.min(state.data.length - 1, i1);
    if (i1 < i0) return fallback;
    var i, b;
    if (!soft) {
      for (i = i1; i >= i0; i--) {
        b = state.data[i];
        if (b && sameClose(b.c, price)) return i;          // ① 收盘价精确匹配（取最后一根）
      }
    }
    for (i = i0; i <= i1; i++) {
      b = state.data[i];
      if (b && price >= b.l && price <= b.h) return i;     // ② 第一次触及 / 第一个包含
    }
    var best = fallback, bestD = Infinity;
    for (i = i0; i <= i1; i++) {
      b = state.data[i];
      if (!b) continue;
      var d = price < b.l ? (b.l - price) : (price > b.h ? price - b.h : 0);
      if (d < bestD) { bestD = d; best = i; }              // ③ 区间外 → 最近的一根
    }
    return best;
  }
  function refineEngineIdx(idx, price, bs, be, soft) {
    if (idx == null || !isFinite(idx)) return idx;
    if (bs == null || be == null) return idx;
    var i0 = bucketIndexOf(bs);
    var i1 = bucketIndexOf(Math.max(bs, be - 1));
    if (i1 < i0) i1 = i0;
    return pickBarInRange(i0, i1, price, soft, idx);
  }
  function remapEngineIndices(oldFull, prevMul) {
    if (!oldFull || !oldFull.length || !state.fullData || !state.fullData.length) return;
    /* conv：优先用成交时记录的周期无关桶区间 [bs, be) 做精确还原；
     * 没有记录的（旧订单/权益点）退回整数 bucketIndexOf 近似（桶首），不影响渲染定位。 */
    function conv(di, price, bs, be, soft) {
      if (di == null || !isFinite(di)) return di;
      var baseIdx = (bs != null && be != null) ? bs : anchorBaseIndexIn(oldFull, prevMul, di);
      var nd = bucketIndexOf(baseIdx);
      if (price != null && bs != null && be != null) return refineEngineIdx(nd, price, bs, be, soft);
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
      engine.fills[i].idx = conv(engine.fills[i].idx, engine.fills[i].price, engine.fills[i].bs, engine.fills[i].be,
        priceIsLevel(engine.fills[i].reason));
    for (i = 0; i < engine.trades.length; i++) {
      var t = engine.trades[i];
      t.entryIdx = conv(t.entryIdx, t.entry, t.entryBs, t.entryBe);
      /* 平仓那头按 reason 分：止盈 / 止损的成交价是一个**档位价**，取「首次触及」那一根；
       * 手动平仓的成交价是当根收盘价，走收盘价精确匹配。 */
      t.exitIdx = conv(t.exitIdx, t.exit, t.exitBs, t.exitBe, priceIsLevel(t.reason));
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
    /* G189：记录已不在历史里时，分批离场的分段索引也要按同一套近似换算走一遍，
     * 否则切周期后多条连线会全部塌到旧周期的位置上（表现就是「线乱飞」）。 */
    if (replayTrade.segs && replayTrade.segs.length) {
      for (var rs = 0; rs < replayTrade.segs.length; rs++) {
        replayTrade.segs[rs].idx = convRT(replayTrade.segs[rs].idx, replayTrade.segs[rs].price);
        if (replayTrade.entryIdx != null && replayTrade.segs[rs].idx != null &&
            replayTrade.segs[rs].idx < replayTrade.entryIdx)
          replayTrade.segs[rs].idx = replayTrade.entryIdx;
      }
    }
  }

  /* 周期下拉：初始周期 + 5分 / 15分 / 1时 / 4时 / 1天 / 1周
   * （按基础周期换算，聚合后不足 30 根不显示；2026-11-15 随 1 分数据补上 5 分这一档）
   * ★ 沿革（改这张表前先读，别凭印象「顺手」增删）：
   *   · 30 分：2026-11-28 加过又当天下线（用户「不用30分钟周期了」）—— **仍是下线状态**；
   *   · 4 时（14400000）：2026-10-20 加回 → 2026-11-30 删掉 → **2026-12-02 按用户要求
   *     「把4h级别加回来」恢复**（这次用户明说了 4 时，别再加一句「用户没提」）；
   *   · 15 分（900000）：2026-11-30 删掉，**当晚按用户要求「加回十五分钟周期」恢复**。
   *   档位表里增删一行即可，其余逻辑全是通用的：DataUtil.specOf / periodText / bucketStart
   *   与 periodMulOfText（按「数值+单位」反解）都不依赖这张表，老记录里 period='15分'/'4时'
   *   照旧能换算、复盘不飘。 */
  /* 档位清单：周期下拉共用的唯一规则来源（2026-11-02 抽成可传参版本）。
   * 各处各写一遍的话，日后加档位必有一处漏改 —— 这正是「跨周期路径偏移」那类 bug 的温床。 */
  function periodOptionList() {
    var base = state.baseKInterval;
    var targets = [300000, 900000, 3600000, 14400000, 86400000, 604800000];   // 2026-12-02：4 时(14400000) 已加回；30 分(1800000) 仍下线
    var opts = [{ mul: 1, label: '初始 · ' + DataUtil.periodText(base) }];
    for (var i = 0; i < targets.length; i++) {
      var m = targets[i] / base;
      if (m <= 1 || Math.abs(m - Math.round(m)) > 1e-9) continue;   // 非整数倍或更小 → 不支持
      if (state.rawData.length / m < 30) continue;   // 聚合后至少保留 30 根
      var label = DataUtil.periodText(base * m);
      if (opts.some(function (o) { return o.label === label; })) continue;
      opts.push({ mul: Math.round(m), label: label });
    }
    return opts;
  }
  function fillPeriodSelect(sel) {
    if (!sel) return;
    var opts = periodOptionList();
    var html = '';
    for (var j = 0; j < opts.length; j++) {
      html += '<option value="' + opts[j].mul + '">' + opts[j].label + '</option>';
    }
    sel.innerHTML = html;
  }
  function buildPeriodOptions() {
    fillPeriodSelect($('selPeriod'));
    syncPeriodInputs();
  }

  function syncPeriodInputs() {
    $('selPeriod').value = String(state.periodMul);
  }

  /* 顶栏数据信息行（2026-09-20 简化）
   * ---------------------------------------------------------
   * 需求：只保留标的简称 —— **XAU**，不再写「XAU5M」这种内部 id，
   * 也不再显示「跳空日界 06:00/07:00」「自然日」这类日界信息（日界规则照旧生效，
   * 只是不在顶栏罗列：它属于实现细节，日常看盘用不到）。
   * 根数与周期没有丢：挪到悬停提示里，鼠标停在标的上即可看到。 */
  function updateDataInfo() {
    var per = DataUtil.periodText(chart.interval);
    /* 简称跟着**当前数据集**走，不跟着 symbol —— G133 起 XAU / NQ 各是一族（G198 起只剩 XAU），
     * 两者恰好相等；但这条规则要留着：将来若再挂同族的第二套数据（如某品种的 5 分历史），
     * 按 symbol 取简称会让顶栏一直显示主 id、分不清当前看的是哪一套。 */
    var curId = state.datasetId || state.symbol || '';
    var sym = dsShort(curId) || curId;
    var detail = (DS_LABELS[curId] || curId) + ' · ' + state.data.length + '根 · ' + per;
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
    /* G193：换数据集 / 换周期之后，日期框里那个值可能已经落在新范围之外（数据换短了），
     * 或者落在一个新数据集里没有交易的日子上 —— 按同一判据复核一次，失效就清空，
     * 免得旧年份一直挂在日历上。必须在 calSetRange 之后（min/max 要用新范围）。 */
    if (state.calDate && state.rawData && state.rawData.length &&
      calDayStatus(state.calDate) !== 'ok') state.calDate = null;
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
   * 2026-09-21：**加入 NQ100（纳指100）**。
   * 2026-10-20：**短暂加入过 EURUSD（欧元美元）**，2026-11-04 按用户要求彻底移除
   *   （数据文件、注册表条目、随机标的行、点数口径、历史记录一并清掉，理由：不做了）。
   * 2026-11-12（G110）：**NQ100 也下线了** —— 用户原话「只保留黄金和btc内容」。
   *   与 EURUSD 同一套流程（数据文件 / 注册表条目 / 随机标的行 / 打包条目 / 浏览器档案），
   *   id 追加进 DS_DROPPED 由 purgeDroppedDatasets() 清。
   * 2026-11-21（G133）：**品种重新洗牌为 XAU + NQ** —— 用户原话「彻底清除原有所有品种的
   *   K 线数据及相关引用……仅使用 source 文件夹中的 K 线数据，将品种更新为 XAU 和 NQ」。
   *   同一天先下的 BTC 一并清算：data/ 下只剩 xau.js / nq.js 两份 1 分产物（各约 102 万根，
   *   源目录 D:/Source/K线数据/），BTCUSDT / BTCUSDT5M / XAU5M 全部进 DS_DROPPED；
   *   DS_SYMBOL / DS_ALT / DS_SPAN 三张表清空 —— XAU 与 NQ 是**两个不同品种**，
   *   不再是同一家族的 1 分 ↔ 5 分姊妹集，各自独立存档、互不代偿。
   * 现有内置数据 = **XAU（黄金）一份**，1 分、2024-01 → 2026-11、北京时间口径；
   *   交易日按「跳空分日」划分，日界洞在每个交易日北京时间 05:58 收、07:00 开。
   * 2026-12-10（G198）：**NQ（纳指）整体下线** —— 用户原话「删除网站 NQ 相关内容」。
   *   处理方式与 EURUSD / NQ100 / ES / XAG 同一套：data/nq.js 删除、注册表条目抹掉、
   *   id 追加进 DS_DROPPED 由 purgeDroppedDatasets() 清浏览器里按标的分档的档案；
   *   同一天用户先「加入了黄金再往前两年的」数据（XAU 由 2024-2026 扩成 2022-2026），
   *   随后又要求「黄金行情改回原来的，删掉新增时间的 K 线内容」—— G199 把 2022-2023 那份源
   *   从构建脚本的 csvs 里撤掉，产物回到 2024-2026 的 1,025,396 根；多源拼接机制保留未动。
   * 2026-11-27（G165）：**短暂加入过 ES（标普500）**，2026-11-28（G168）**加入过 XAG（白银）**；
   *   2026-11-29 两者随 SMT 分屏功能整体下线 —— 用户原话「请从当前项目中彻底删除与 SMT 策略、
   *   XAG、ES 以及分屏功能相关的内容」。处理方式与 EURUSD / NQ100 同一套：
   *   数据文件（data/es.js / data/xag.js）删除、注册表条目抹掉、id 追加进 DS_DROPPED
   *   由 purgeDroppedDatasets() 清掉浏览器里按标的分的档，默认项若指向它们会自动回落 XAU。
   *
   * 「默认数据」的入口 = 顶栏左上角「标的」控件（2026-09-19 由启动弹窗改过来）：
   *   · 「标的」下拉框   → 本次会话切到哪个标的，**不改变默认**；
   *   · 「设为默认」按钮 → 把当前标的写成默认（存 localStorage 的 DS_KEY）；
   *   · 启动时**不再弹窗询问**，直接载入 DS_KEY 里的默认数据；从未设置过 → 列表第一个（XAU）。
   * ========================================================= */
  var DS_KEY = 'kline_default_dataset_v1';
  /* 顺序即下拉顺序：XAU 在前（日常主力，G198 起也是唯一一个），默认项仍是 list[0]。
   * 【G133 · 2026-11-21】XAU5M（2020-2026 那份 5 分历史）随本次清洗下线 —— 用户只要求
   *   使用 source 文件夹里的两份 1 分数据；旧 5 分产物无源可重建，已备份后删除。
   * 【2026-11-29】ES / XAG 随 SMT 分屏一起下线，列表回到两份。 */
  var DS_ORDER = ['XAU'];
  var DS_INFO = {
    XAU: { short: 'XAU', desc: '黄金 · 每个交易日北京时间 05:58 收、07:00 开（日界跳空）' }
  };
  /* 家族表留空：每个数据集按自己的 id 存档（G133 时是 XAU / NQ 两个品种，G198 起只剩 XAU）
   * （kline_replay_history_v1 / favs / 备注 / lastdate 天然分档，互不串味）。
   * 保留这两个空对象而不是删掉变量 —— loadData 那一行仍是 DS_SYMBOL[id] || id，
   * 妹妹集重试那段的 alt 判定读 DS_ALT[datasetId]，空表时自然走「不切换」分支。 */
  var DS_SYMBOL = {};
  /* 姊妹数据集：某笔记录在当前数据里找不到时，先切到姊妹那套再重试一次（见 jumpToTradeByUid）。
   * 两份标的各自完整覆盖 2024-2026，没有「这笔在另一套里」这种情形 → 留空。 */
  var DS_ALT = {};
  /* 历史数据覆盖的时间范围（毫秒，含首含尾）。只在「要不要为了看一笔记录切过去」时用，
   * 没有姊妹集就没有它。两份文件的真实首尾由测试断言比对，数据重新生成时对不上会立刻红。 */
  var DS_SPAN = {};
  /* 内置数据集的脚本文件（2026-11-21）：单份约 47~54MB / 102 万根。
   * 把两份同时塞进页面，数组 + 对象要占几百 MB（实测 302 万根对象字面量 = 1076MB 堆 / 15.7 秒），
   * 所以页面只预载默认标的这一份，其余在切过去时按需注入 <script>。
   * 标的切走时把它的原始数组置空（见 loadDatasetById），内存只留当前标的那一份。 */
  var DS_FILES = {
    XAU: 'data/xau.js'
  };
  /* 按需加载时下拉框要能先显示条目/悬停标题，所以标签在这里留一份（必须与 data/*.js 里的 label 一致，
   * G25 段有断言比对） */
  var DS_LABELS = {
    XAU: 'XAU · 黄金 1分 2024-2026'
  };
  function lazyDataOn() { return !!window.__KLINE_LAZY_DATA__; }
  /* 已注入脚本的等待队列：连点两次切同一个标的只注入一次 */
  var dsWait = [], dsLoadingId = null;
  function ensureDatasetScript(id, cb) {
    var ds = loadDatasets();
    if (ds[id] && ds[id].rows && ds[id].rows.length > 1) { if (cb) cb(true); return true; }
    var file = DS_FILES[id];
    if (!file) { if (cb) cb(false); return false; }
    if (cb) dsWait.push(cb);
    if (dsLoadingId === id) return false;
    dsLoadingId = id;
    var doc = window.document;
    var sc = doc.createElement('script');
    sc.src = file;
    sc.onload = function () {
      dsLoadingId = null;
      var q = dsWait; dsWait = [];
      for (var i = 0; i < q.length; i++) q[i](true);
    };
    sc.onerror = function () {
      dsLoadingId = null;
      toast('数据文件加载失败：' + file, 'err');
      var q = dsWait; dsWait = [];
      for (var i = 0; i < q.length; i++) q[i](false);
    };
    (doc.head || doc.body || doc.documentElement).appendChild(sc);
    return false;
  }
  function dsShort(id) { return (DS_INFO[id] && DS_INFO[id].short) || id; }
  function rememberedDataset() {
    try { return localStorage.getItem(DS_KEY); } catch (e) { return null; }
  }
  function rememberDataset(id) {
    try { localStorage.setItem(DS_KEY, id); } catch (e) { }
  }

  /* ---- 已下线标的的一次性清理（2026-11-04：EURUSD；2026-11-12：NQ100；2026-12-10：NQ）----
   * 移除一个内置标的，不只是把 data/*.js 删掉、注册表抹一行 —— 浏览器里还留着一批
   * 「按标的分档」的本地档案，键名/键值都带标的 id：
   *   · kline_replay_history_v1  { "EURUSD": [成交记录…] }
   *   · kline_replay_favs_v1     { "EURUSD": [收藏夹…] }
   *   · 各自动夹旁路 key         { "EURUSD": {off, excl} }
   *   · kline_replay_lastdate_v1 { "EURUSD": "YYYY-MM-DD" }
   *   · kline_random_pick_v1     { ids: […] }（该键已随 2026-11-13 的改动废弃，见 init）
   *   · kline_default_dataset_v1 "EURUSD"（纯字符串）
   * 不清理的后果：记录白占存储、界面又永远切不回去看它（当年 SP500/ETH 就是这么
   * 留下一堆僵尸档的）。所以这里做一次性清扫：**用户明确要求连历史记录一起清掉**。
   * 幂等：处理过的标的写进 DS_PURGE_KEY，之后再启动直接跳过（不每次遍历 localStorage）。
   * 只在启动早期调用，早于 histLoad / favLoad，所以内存镜像里也不会再出现它们。
   * 【G133 · 2026-11-21】XAU5M 也进了这张表：它当年靠 DS_SYMBOL 与 XAU 共用一份档案，
   *   所以很少留下独立键；但默认项 / 个别自动夹旁路可能存着 "XAU5M"，一并清掉更干净。
   * 【2026-11-29】ES 与 XAG 随 SMT 分屏下线，同样进表 —— 两者都曾是独立品种、各有自己的
   *   历史记录 / 收藏夹 / 备注 / 默认项，档案必须一起清，否则会留下永远切不回去的僵尸档。 */
  var DS_DROPPED = ['EURUSD', 'NQ100', 'BTCUSDT', 'BTCUSDT5M', 'XAU5M', 'ES', 'XAG', 'NQ'];
  var DS_PURGE_KEY = 'kline_ds_purge_v1';
  function purgeDroppedDatasets() {
    var done = [];
    try {
      /* 空串 split 出来是 ['']，不过滤掉会拼出「,EURUSD」这种脏标记 */
      var raw = String(localStorage.getItem(DS_PURGE_KEY) || '').split(',');
      for (var q = 0; q < raw.length; q++) if (raw[q]) done.push(raw[q]);
    } catch (e) { return 0; }
    var todo = [], i, d, t;
    for (i = 0; i < DS_DROPPED.length; i++) if (done.indexOf(DS_DROPPED[i]) < 0) todo.push(DS_DROPPED[i]);
    if (!todo.length) return 0;
    var keys = [], removed = 0;
    try { for (i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i)); } catch (e) { return 0; }
    for (var k = 0; k < keys.length; k++) {
      var key = keys[k];
      if (!key || key === DS_PURGE_KEY) continue;
      var val = null;
      try { val = localStorage.getItem(key); } catch (e) { continue; }
      if (val == null) continue;
      /* 纯字符串值：默认标的 / 主题这类单值键 */
      var isPlain = false;
      for (d = 0; d < todo.length; d++) if (val === todo[d]) isPlain = true;
      if (isPlain) {
        try { localStorage.removeItem(key); removed++; } catch (e) { }
        continue;
      }
      var head = val.charAt(0);
      if (head !== '{' && head !== '[') continue;
      var obj = null;
      try { obj = JSON.parse(val); } catch (e) { continue; }
      if (!obj || typeof obj !== 'object') continue;
      var changed = false;
      /* ① 对象键 = 标的 id；旧版键名可能带后缀（"EURUSD · 5分"），一并按前缀命中 */
      var names = Object.keys(obj);
      for (var n = 0; n < names.length; n++) {
        for (t = 0; t < todo.length; t++) {
          if (names[n] === todo[t] || names[n].indexOf(todo[t]) === 0) {
            delete obj[names[n]]; changed = true; removed++; break;
          }
        }
      }
      if (changed) { try { localStorage.setItem(key, JSON.stringify(obj)); } catch (e) { } }
    }
    try { localStorage.setItem(DS_PURGE_KEY, done.concat(todo).join(',')); } catch (e) { }
    return removed;
  }

  function loadDatasets() {
    var ds = window.__KLINE_DATASETS__ || {};
    /* 老页面 / 测试桩可能只塞了一份 window.__KLINE_DEFAULT__（示例行情）而没有按 id 注册，
     * 那就挂到黄金这个 id 上 —— 它是 DS_ORDER 里的第一个（G198 起唯一一个）。 */
    if (!ds.XAU && window.__KLINE_DEFAULT__) {
      ds.XAU = { label: 'XAU · 示例 1分', rows: window.__KLINE_DEFAULT__ };
    }
    return ds;
  }
  /* 下拉 / 选择器的条目顺序：先 XAU，其余按注册顺序追加 */
  function datasetIds() {
    var ds = loadDatasets();
    var lazy = lazyDataOn();
    var ids = DS_ORDER.filter(function (id) { return !!ds[id] || (lazy && !!DS_FILES[id]); });
    Object.keys(ds).forEach(function (id) { if (ids.indexOf(id) < 0) ids.push(id); });
    return ids;
  }
  /* 填充顶栏数据集下拉（默认选中「上次使用的」，首次为 XAU）
   * 2026-09-20 简化：条目只写简称（原来写 "BTCUSDT · 5分" 这类长标签），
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
      o.title = (ds[ids[i]] && ds[ids[i]].label) || DS_LABELS[ids[i]] || ids[i];
      sel.appendChild(o);
    }
    var want = rememberedDataset();
    sel.value = (want && ids.indexOf(want) >= 0) ? want : (ids[0] || '');
  }
  function loadDatasetById(id, opts) {
    var ds = loadDatasets();
    var d = ds[id];
    /* 按需加载：脚本还没注入（或切走时被卸掉了原始数组）→ 注入 data/*.js，加载完再走一遍本函数。
     * 返回 'loading'（既不是 true 也不是 false）：调用方按「已接手、别再做兜底」处理。 */
    if (!d || !d.rows || d.rows.length < 2) {
      if (lazyDataOn() && DS_FILES[id]) {
        toast('正在加载 ' + dsShort(id) + ' 数据…', 'ok');
        ensureDatasetScript(id, function (okLoad) {
          if (okLoad) loadDatasetById(id, opts);
          else loadSample(true);          // 文件确实没了 → 退回示例数据，别让页面空着
        });
        return 'loading';
      }
      toast('该数据集不可用', 'err');
      return false;
    }
    var srcRows = d.rows;
    /* symbol 取「家族主 id」—— G133 起各数据集自成一族（DS_SYMBOL 为空，G198 起只剩 XAU），
     * 这里恒等于 id；留着这层是给「同族第二套数据」留的口子：
     * 那种情况下历史记录 / 收藏夹 / 备注 / 日期记忆要两边共用一份。 */
    loadData(srcRows, DS_SYMBOL[id] || id);
    /* 原始 [t,o,h,l,c,v] 数组已经变成 state.rawData 里的对象，这里立刻松手：
     * 百万级根数的数组层单独就占上百 MB，和对象同时驻留纯属浪费。切回来时重新注入脚本即可
     * （浏览器走磁盘缓存，只花解析时间）。只有大表才卸 —— 测试桩那几百行没必要玩这套。 */
    if (Array.isArray(srcRows[0]) && srcRows.length >= 200000) d.rows = null;
    state.datasetId = id;   // 当前标的（只有它才能被「设为默认」）
    var sel = $('selDataset');
    if (sel) sel.value = id;
    syncDefaultBtn();
    /* loadData() 内部那次 updateDataInfo() 跑在 datasetId 赋值**之前**，
     * 顶栏简称会停在上一套数据集上（切过去却还显示上一套）。这里补一次。 */
    updateDataInfo();
    /* 开启页面 / 切换品种：载入后自动进行一次随机跳转（随机起点） */
    if (!opts || opts.random !== false) randomStart();
    /* 载入完成后的回调（切标的 / 按需加载后要继续做原来的定位）。
     * 按需加载那条路径也会再走一遍本函数，回调随之带过去，不会丢。 */
    if (opts && typeof opts.done === 'function') { try { opts.done(); } catch (e) { } }
    /* 2026-09-19：切换数据不再弹文字提示 —— 顶栏数据信息行已经写明
     * 「标的 · 周期 · 根数 · 跳空日界 …」，再弹一次属于重复打扰。 */
    return true;
  }
  /* 启动默认数据集：读 localStorage 里的「默认数据」，从未设置过用列表第一个（XAU）。
   * 全程不询问、不弹窗 —— 默认项由顶栏「标的」旁的「设为默认」按钮指定。 */
  function loadDefault() {
    var ds = loadDatasets();
    var ids = datasetIds();
    if (!ids.length) return false;
    var want = rememberedDataset();
    var id = (want && ids.indexOf(want) >= 0) ? want : ids[0];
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
   * 只有内置数据集（XAU）可以设为默认；导入的 CSV、示例数据不行。 */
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

  /* ★ G204（2026-12-19）：下拉框选完立刻把焦点还给页面 —— 需求原话
   * 「换周期后需要点击一下 K 线屏幕才能进入正常交互状态，解决这个问题」。
   * 根因：全局 keydown 的第一道闸 inField 把 select 当「正在输入」（防止在下拉框里按字母
   *   挑选项），而原生 <select> 选完不会自动还焦点 —— 焦点停在 #selPeriod 上时，
   *   B/S/C、空格、Z/X/A/P、Tab、F、Enter、Delete 全被那道闸吞掉，只能先点一下画布
   *   （焦点落回 body）才恢复。数据集下拉 / 指标面板里那几个下拉同一个毛病。
   * 口径：与 G187 数量输入弹窗关掉时 inp.blur() 一致 —— 正事干完就把控制权交回画布。
   *   inField 那道闸不撤：下拉展开 / 用 Tab 聚焦时，字母挑选项照旧不让快捷键抢走。 */
  function releasePickFocus(el) {
    if (el && el.blur) { try { el.blur(); } catch (err) { } }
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
    $('selPeriod').onchange = function (e) {
      switchPeriod(parseInt(e.target.value, 10) || 1);
      releasePickFocus(e && e.target);                 // G204：选完周期把焦点还给画布
    };
    var dsSel = $('selDataset');
    if (dsSel) dsSel.onchange = function (e) {
      if (e.target.value) loadDatasetById(e.target.value);
      releasePickFocus(e && e.target);                 // G204：换标的同理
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
    /* 框选进行中被 Tab 打断（G104）：选择框是画在画线层里的，层一藏就看不见了 ——
     * 若还让这次拖动继续，松手时会「看不见框却照样删一片」，跟隐藏态的整条原则相悖。
     * 直接把拖拽终止，松手什么都不会发生。 */
    if (drag && drag.mode === 'boxSel') { drag = null; state.snap = null; }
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
      if (drawings.selectedId == null) { toast('请先选中一条画线'); return; }
      /* 锁定的画线不给删（2026-11-01）—— 提示要说清原因，别让按钮看起来是坏的 */
      if (drawings.lockedSelected()) { toast('该画线已锁定，先右键「解除锁定」再删除'); return; }
      if (drawings.removeSelected()) { requestRender(); }
      else toast('请先选中一条画线');
    };
    $('btnClearDrawing').onclick = function () {
      if (!drawings.items.length) { toast('当前没有画线'); return; }
      /* 「清除全部」保留锁定项（2026-11-01）：锁定的意义就是防误删，
       * 全清能一起抹掉的话锁就白上了。清掉几条就报几条，另附未清的锁定数。 */
      var lockedN = drawings.items.filter(function (d) { return !!d.locked; }).length;
      var n = drawings.clearUnlocked();
      pending = null; drawArm = null; requestRender();
      if (n === 0) toast('剩下的 ' + lockedN + ' 条画线已锁定，需逐条解除锁定后才能清除');
      else toast('已清除 ' + n + ' 条画线' + (lockedN ? '（' + lockedN + ' 条已锁定，保留）' : ''));
    };
    /* EMA 的开关 / 周期 / 颜色已统一收进顶栏「指标」面板（见 bindIndicatorModal），
     * 这里不再单独处理 —— 旧版那个只存颜色的键由 emaLoad() 负责迁移。 */
    $('btnFullscreen').onclick = toggleFullscreen;
  }

  /* ---- 全屏下的浮层换挂 ----
   * ★ 原生全屏（requestFullscreen）**只渲染 fullscreen 元素及其子树**，body 下的其它
   *   兄弟节点一律不画。而本项目所有浮层 —— 8 个 .modal-overlay（含双击斐波那契弹出的
   *   #fibModal）、调色板 #palPop、轻提示 #toast、历史右键菜单 #histMenu —— 都挂在 body
   *   顶层，于是进全屏后：点色块「没反应」（其实面板 hidden=false 了，只是浏览器不渲染），
   *   双击斐波那契「无法触发」（弹窗同理），一退出全屏又双双冒出来。
   * 做法：进全屏时把它们临时 appendChild 到 #chartWrap 里，退出时按「原父节点 + 原下标」
   *   插回。浮层全是 position:fixed，搬进来不参与 .chart-wrap 的 flex 布局，定位仍以
   *   视口为基准，坐标与尺寸都不用重算。（.chart-wrap 上没有 transform / filter，
   *   不会把 fixed 变成相对祖先定位 —— 这一点别随手加，加了浮层就会跑位。）
   * ★ G147（2026-11-23 修「全屏时无法调整指标」）：换挂只解决「弹窗能不能被渲染」，
   *   不解决「点不点得到」。#indModal 早就在下面的清单里，可打开它的**唯一入口**
   *   #btnIndicator 挂在顶栏（#chartWrap 之外）—— 全屏后浏览器根本不渲染顶栏，
   *   于是面板永远打不开，看着就像「全屏后指标调不了」。
   *   修法：工具栏里加一个同功能的备用入口 #btnIndicatorFs（class="tool fs-only"，
   *   只在全屏态显示，见 css 的 :fullscreen / .fs 两条规则），绑定与顶栏那颗共用 openPop。
   *   ★ 别把「全屏入口」也塞进下面这份换挂清单 —— 它必须**常驻在 #chartWrap 里**，
   *   搬来搬去反而会在某些时序下失踪。 */
  var FS_OVERLAY_IDS = [
    'fibModal', 'indModal', 'themeModal',
    'favModal', 'favDelModal', 'favRmModal', 'histWipeModal',
    /* G188（2026-12-01）：qtyModal 是 G187 新加的第 10 个 .modal-overlay，
     * 当时漏在这份清单外 —— 全屏下右键止盈线 / Ctrl+C 面板明明 hidden=false，
     * 却被浏览器整个丢弃（不在 fullscreen 子树里），表现就是「点了没反应」。
     * ★ 以后再新增 .modal-overlay，必须同步加进这里，否则只在全屏下失灵、极难发现。 */
    'qtyModal',
    'palPop', 'histMenu', 'toast'
  ];
  /* 记录「原父节点 + 原下一个兄弟」。★ 别用下标：搬走第一个之后，后面元素的「实时
   * 下标」全都前移了一位（记下来的是搬走时的位置，不是原始位置），按升序插回会互相
   * 顶替 —— 实测顺序会错成 favRmModal / palPop 乱窜。用「原下一个兄弟」当锚点 +
   * 逆序插回，锚点一定已经归位，顺序才能逐字复原。 */
  var fsMoved = [];        // [{ el, parent, next }] —— 退出全屏时原样插回
  function nextSiblingOf(node) {
    var p = node && node.parentNode;
    if (!p || !p.children) return null;
    for (var i = 0; i < p.children.length; i++) {
      if (p.children[i] === node) return p.children[i + 1] || null;
    }
    return null;
  }
  /* 幂等：每次调用都按「当前 fullscreenElement」重算，不在全屏态就把搬走的全部插回 */
  function syncOverlaysForFullscreen() {
    var wrap = $('chartWrap');
    var root = document.fullscreenElement || document.webkitFullscreenElement || null;
    var host = (wrap && root && root === wrap) ? wrap : null;
    var i, el, rec, back, ref;
    if (host) {
      for (i = 0; i < FS_OVERLAY_IDS.length; i++) {
        el = $(FS_OVERLAY_IDS[i]);
        if (!el || !el.parentNode || el.parentNode === host) continue;
        fsMoved.push({ el: el, parent: el.parentNode, next: nextSiblingOf(el) });
        host.appendChild(el);
      }
      return;
    }
    if (!fsMoved.length) return;
    /* 逆序插回：先放回靠后的，后面的锚点（原下一个兄弟）此时一定已经在位 */
    back = fsMoved.slice().reverse();
    fsMoved = [];
    for (i = 0; i < back.length; i++) {
      rec = back[i];
      el = rec.el;
      if (!el || !rec.parent) continue;
      ref = rec.next;
      /* 锚点已被拿走 / 换了父节点 ⇒ 退化成追加（宁可位置不完美，也不能把节点弄丢） */
      if (ref && ref.parentNode !== rec.parent) ref = null;
      if (ref === el) ref = null;
      try { rec.parent.insertBefore(el, ref || null); }
      catch (e) { rec.parent.appendChild(el); }
    }
  }

  /* ---- 全屏 ---- */
  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement) ||
      $('chartWrap').classList.contains('fs');
  }
  /* G103（2026-11-06）：**改回浏览器原生全屏**，G102 的「纯 CSS 全屏」作废。
   *
   * 经过：G102 为了消掉浏览器那条「按 Esc 退出全屏」气泡，把全屏降级成 .fs（CSS 铺满窗口），
   * 结果地址栏 / 标签栏还在 —— 用户看到实际画面后明确要求「要无浏览器边框的全屏，
   * 如果必须保留 Esc 提示那就保留」。那条气泡是浏览器自己画的 UI，网页既改不了文案也藏不掉，
   * 所以只能选一头：要真全屏，就得接受气泡。结论 = 原生全屏 + 气泡留着。
   *
   * 现在的策略：
   *   · 优先 requestFullscreen（真全屏、零浏览器边框）；
   *   · **只在** API 不存在 / 同步抛错 / Promise reject（file:// 协议、iframe 权限策略等）时
   *     才降级为 CSS 全屏 .fs —— 这条降级路径必须保留，删了会在这些环境里按 F 毫无反应；
   *   · Esc：原生全屏下由浏览器先吃掉（页面收不到 keydown，第一下只退全屏）；
   *     降级成 CSS 全屏时才由主 keydown 里那条 Escape 分支接管，两种状态手感一致。
   *   · 浮层换挂 syncOverlaysForFullscreen 随之恢复生效：原生全屏时浮层必须挂进 #chartWrap，
   *     否则调色板 / 弹窗在 fullscreen 元素外，浏览器直接不渲染。 */
  function exitFullscreen() {
    var el = $('chartWrap');
    if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen();
    else if (document.webkitFullscreenElement && document.webkitExitFullscreen) document.webkitExitFullscreen();
    if (el.classList.contains('fs')) { el.classList.remove('fs'); afterLayoutChange(); }
    /* ★ G188：退出同样不能只靠 fullscreenchange —— 事件不派发时浮层会留在 #chartWrap
     * 里插不回去（视觉上看不出来，但节点位置已经脏了）。afterLayoutChange 幂等，
     * 退出路径上多跑两次没有副作用。 */
    setTimeout(afterLayoutChange, 60);
    setTimeout(afterLayoutChange, 260);
  }
  function toggleFullscreen() {
    var el = $('chartWrap');
    if (isFullscreen()) { exitFullscreen(); return; }
    var req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (req) {
      try {
        var r = req.call(el);
        /* 某些浏览器 / 文件协议下 Promise 会 reject → 降级为 CSS 全屏，别让 F 键失灵 */
        if (r && typeof r.then === 'function') {
          r.then(function () {
            /* ★★ G188（2026-12-01 修「全屏模式下无法正常使用」）：**不能只等
             * fullscreenchange**。实测（有头 Chrome + CDP 真实点击）该事件会一次都不派发，
             * 而 resize / 浮层换挂 / 按钮状态全挂在它上面 —— 结果就是进全屏后
             *   · 画布停在旧尺寸，图表挤在左上角、右边一大片空白；
             *   · 所有弹窗（含右键止盈线的数量面板）在 fullscreen 子树外，浏览器直接不渲染。
             * Promise resolve 即说明已进全屏，这里主动跑一遍布局；事件来了也只是再跑一次
             * （afterLayoutChange 幂等，重复调用逐字节等价）。 */
            afterLayoutChange();
          }).catch(function () { el.classList.add('fs'); afterLayoutChange(); });
        } else if (r && typeof r.catch === 'function') {
          /* 兼容只带 catch 的返回值（老实现 / 某些 polyfill）：G103 当初就是按这条测的，
           * 别因为换成 then 判断就把这条降级路径弄丢。 */
          r.catch(function () { el.classList.add('fs'); afterLayoutChange(); });
          setTimeout(afterLayoutChange, 60);
        } else {
          setTimeout(afterLayoutChange, 60);
        }
      } catch (e) { el.classList.add('fs'); afterLayoutChange(); }
    } else {
      el.classList.add('fs');
      afterLayoutChange();
    }
    /* 再兜两道：Promise 与事件都可能迟到（前者 resolve 后再等一帧布局才稳定）。
     * 500ms 那道是给「全屏动画还没结束就量尺寸」的浏览器留的余量。 */
    setTimeout(afterLayoutChange, 120);
    setTimeout(afterLayoutChange, 500);
  }
  function afterLayoutChange() {
    /* ★ 先换挂浮层再量尺寸：全屏时浮层必须已经在 fullscreen 元素里，
     *   否则「点色块 / 双击斐波那契」这一下的弹窗会被浏览器直接不渲染 */
    syncOverlaysForFullscreen();
    chart.resize();
    requestRender();
    updateFsButton();
  }
  function updateFsButton() {
    var on = isFullscreen();
    $('btnFullscreen').textContent = on ? '退出全屏' : '全屏';
    $('btnFullscreen').classList.toggle('active', on);
    /* G147：全屏专用入口（#btnIndicatorFs 等 .fs-only）的显示开关。
     * ★ 为什么不只靠 CSS 的 :fullscreen —— isFullscreen() 还认 webkit 前缀
     *   （webkitFullscreenElement），而 :fullscreen 在老 WebKit 上并不匹配；
     *   这里挂一个 class 由 JS 统一维护，两种全屏、各家浏览器都是同一条判据。
     *   CSS 里 :fullscreen / .fs 两条规则留着兜底（万一 JS 这步被跳过）。 */
    var w = $('chartWrap');
    if (w && w.classList) w.classList.toggle('fs-on', on);
  }

  /* ================= 回放控制 ================= */
  /* 回放控制条的绑定（2026-09-24 六次调整后只剩一件事）
   *   · 🎲 btnRandom —— 随机起点（2026-11-13 起不再有右键设置：随机恒用顶栏当前标的，
   *     一次点击 = 在**当前标的**里随机挑一个交易日，落到它开盘那根上）
   * 六次调整（用户圈画后要求）删掉的：▶ 自动播放按钮与整套播放逻辑 ——
   *   play / pause / togglePlay / setPlayVisual、10x 倍速、帧循环里的自动推进分支、
   *   固定快捷键「=」、快捷键设置里的「播放 / 暂停」项。
   * 五次调整删掉的：⏮ 回到起点、⏭ 下一根、1x / 2x / 5x / 10x 倍速档、时间信息与播放状态文本；
   * 进度滑块更早一次已整根移除。现在回放条上没有任何「播放」类控件。
   * 回放只能逐根前进：空格 = 下一根（固定快捷键，见 bindKeys；长按 = 连续快速步进），
   * 定位靠 随机起点 / 起始日期 / 点历史记录；
   * 回到起点 → __KLINE_APP__.reset()（调试 / 自动化入口；界面入口按用户要求取消）。 */
  function bindReplay() {
    var br = $('btnRandom');
    if (br) {
      /* ★ 显式包一层：直接把 randomStart 挂上去的话，点击事件对象会被当成 opts 传进去 */
      br.onclick = function () { randomStart(); };
      br.title = '在当前标的（顶栏所选）的交易时段内随机挑一个位置重新开始';
      /* G192：首帧渲染前先把可用态摆好（持仓中置灰的思路与 #btnRewind 一致） */
      syncRandomBtn(true);
    }
    var bw = $('btnRewind');
    if (bw) {
      /* 回退（G161）：点它 = 进待选态，再点一次 = 取消。
       * 置灰（有持仓 / 无可退的 K 线）时 rewindEnter 自己会拦下并说明原因 ——
       * 真实按钮 disabled 时点击事件进不来，但程序化触发不会替我们守门。 */
      bw.onclick = function () { rewindEnter(); };
      syncRewindBtn(true);                 // 首帧渲染前先把按钮态摆好（title / disabled）
    }
    bindCalendar();
  }

  /* ---------------- 起始日期控件的事件绑定（2026-09-24 四次调整） ----------------
   * 日期选择 = 浏览器原生 <input type=date>（点开就是系统日历，点顶部标题可在
   * 「年 → 月 → 日」之间逐层逐级切换）；原生弹层不可扩展、没有插槽，所以
   * 「之前 / 全部」做成**随日历一起出现**的浮条：
   *   聚焦（= 系统日历弹出）→ 浮出；选完日期 / 失焦（日历关闭）→ 收起。
   * 点浮条本身不让日期框失焦（mousedown 阻止默认行为），否则系统日历会当场关闭、
   * 按钮点不动 —— 这样它用起来就跟挂在日历弹层上一样。
   * 控件缺失时整体静默跳过（DOM 桩 / 旧页面结构兼容）。 */
  function bindCalendar() {
    var di = $('inpDate');
    var sc = $('calScope');
    /* ★「之前 / 全部」：只改「下次跳转用」的值 + 刷新按钮态，**当前图表纹丝不动** ——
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

  /* ================= 日期跳转的「显示模式」选项（2026-09-24 引入 · 2026-11-22 G134 收敛为两档） =================
   * 用户需求：在**日历弹层内部**给出两个选项 —— 「之前」/「全部」，并且：
   *   ① 只在「通过选择日期触发跳转」时生效 —— 随机起点固定走「仅显示之前」，不受它影响；
   *   ② 跳转完成后改它**不影响当前图表**，只决定下一次日期跳转；
   *   ③ （2026-09-25 定稿沿用）日期跳转的**默认档 = 「全部」** —— 不必每次跳转前手动点一下。
   * 因此拆成两个值（这是「只在日期跳转时生效」与「改它不动当前图表」的唯一实现点）：
   *   state.dayScope     —— **生效中**的显示模式（'prevAll' / 'all'）；只有 dateStart
   *                         （日期跳转）、随机起点与复位路径改写它；
   *   state.dayScopeNext —— 日历里选中的「下次跳转用」的值；点「之前 / 全部」只改它，不碰图表。
   * 两档语义（2026-11-22 起，第三档 'prev1' 已整条下线，见 state.dayScope 的注释）：
   *   'prevAll' ：★「仅显示所选日期之前的数据」。过去的所有行情都能往左一直翻到数据开头，
   *               右侧**仍然只画到回放点**（该日期之后的未来 K 线一根都不给看）；
   *   'all'     ：（★ 日期跳转的**默认档**）「显示全部数据」：前后都不限 —— 该日期**之前**的全部历史
   *               可自由向左翻阅，右侧前沿也放开到数据末尾，该日期**之后**的 K 线一并显示。
   * 两档的唯一区别就在右侧前沿：前者封顶在回放点，后者摊到数据末尾；左侧两档都不设下限。
   * 只作用于「显示范围」：回放起点、撮合与盈亏一概不受影响。
   * 状态不写 localStorage —— 「全部」能看到未来行情，刷新后**生效态**回到受限的 prevAll 更安全
   * （待用值仍是默认的 all，下次选日期依旧按「全部」落地）。 */
  function applyDayScope() {
    var all = state.dayScope === 'all';
    /* viewLimit=false → chart.limitIndex() 恒返回 0：可看下限归零。
     * 两档的左侧都不设下限（「之前」要能一路往左翻），所以这里恒为 false；
     * chart.js 里的 prevDay / rolling24h 下限机制随之休眠，不再有应用到它的档位。 */
    chart.viewLimit = false;
    /* 右侧前沿：只有 'all' 放开到数据末尾；'prevAll' 只画到回放点（隐藏未来数据）。
     * 注意不能用 chart.setData 的默认值代替 —— 交换周期 / 定位回放点后都要靠这里收回。 */
    chart.maxIndex = all ? Math.max(0, state.data.length - 1) : state.idx;
    syncChartBaseLimit();            // 均线的取值边界跟随范围模式（见 syncChartBaseLimit）
  }
  /* 日历里「之前 / 全部」两个选项的**唯一**入口：只改「下次跳转用」的值 + 刷新按钮态。
   * 绝不调用 applyDayScope —— 这正是「跳转完成后改选项不影响当前图表」的保证。 */
  function setDayScopeNext(v) {
    state.dayScopeNext = (v === 'all') ? 'all' : 'prevAll';
    syncCalUI();
  }
  /* 复位：随机起点 / 换数据集时调用。
   * dayScope → 立刻生效的受限态（prevAll）：这两条路径都不是「日期跳转」，没有理由把「能看到未来行情」的
   *            状态带过去（随机起点更是必须防止偷看未来）。注意 dayScopeNext 是**待用值**，
   *            复位它不需要动图表，所以把 dayScope 收回来是安全的。
   * dayScopeNext → 回到**默认值 'all'**（2026-09-25 定稿）：日期跳转默认就是「全部」，
   *            复位只是把用户手动改过的值清回默认，语义上不再等于「强制收回受限」。 */
  function resetDayScope() {
    state.dayScope = 'prevAll';
    state.dayScopeNext = 'all';
    /* 日期框不再无条件清空（2026-10-01）：从「上次跳转日期」记忆里取回本数据集那一天，
     * 于是重新打开页面 / 换回这个标的时，点开日历直接落在那一天。没有记忆、或该日期
     * 已被换过的数据挤出可选区间时，才回到未选状态（校验与落地都在 calDateRestore 内，
     * 末尾的 syncCalUI 顺带把两个范围选项的高亮刷回默认档）。 */
    calDateRestore();
  }

  /* ---------------- 起始日期：原生日期框（2026-09-24 三次调整） ----------------
   * 用户要求恢复「年 → 月 → 日」逐层逐级的选择方式，故整套自绘弹层撤除：
   * 控件 = 浏览器原生 <input type=date id=inpDate>，可选区间（min/max）随数据集更新，
   * 点顶部标题即可在「年 → 月 → 日」之间逐层切换；选定即 change = 一次日期跳转。
   * 右侧「之前 / 全部」两个选项只管「下一次」日期跳转的显示模式（见 setDayScopeNext）。 */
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
  /* 展示用的模式名（提示文案与按钮标题共用一份，避免两处写法不一致） */
  var SCOPE_TEXT = { prevAll: '仅显示所选日期之前的数据', all: '显示全部数据' };
  /* 同步日期框显示与「之前 / 全部」高亮（UI 唯一出口） */
  function syncCalUI() {
    var di = $('inpDate');
    if (di) {
      var v = state.calDate || '';
      if (di.value !== v) di.value = v;
      di.title = '从指定日期开始播放（点开系统日历，点顶部标题可在「年 → 月 → 日」之间逐层切换）'
        + '\n会记住上次跳转的日期：重新打开后点开日历直接定位到那一天'
        + '\n右侧「之前 / 全部」= 下一次日期跳转的显示模式（本次生效：'
        + (SCOPE_TEXT[state.dayScope] || SCOPE_TEXT.prevAll) + '）';
    }
    var p2 = $('calScopePast'), al = $('calScopeAll');
    if (p2) p2.classList.toggle('active', state.dayScopeNext !== 'all');
    if (al) al.classList.toggle('active', state.dayScopeNext === 'all');
  }
  /* ---------------- 日期有效性判定（G193，2026-12-03）----------------
   * 用户需求：「选择日期并跳转时，旧年份（如 2021、2022）的日历不应继续残留；休市日期或
   *   休市时间段，日历区域需显示为空白，不展示任何交易日内容或日期数据；确保切换年份、
   *   月份和日期后只显示当前选择范围。」
   * 「日历」= 顶部那个原生 <input type=date>，它的 value 同时是**日历弹层打开时的定位日期**。
   *   原生的 min/max 只拦「用户在图里点不可选的格子」，**不会**把一个已经写进去的越界值
   *   清掉 —— 手输 / 记忆恢复 / 数据换短之后都会留下旧年份，弹层下次照样打开在那一年。
   *   所以「清理」必须由我们自己写回：落点不是「这一天真的有 K 线」就把 value 置空。
   * 四档判定（唯一判据；dateStart / calDateRestore / updateDataInfo / 对外句柄共用）：
   *   · 'bad'    不是 YYYY-MM-DD（原生控件给不出，程序化调用可能给）
   *   · 'out'    落在数据集首尾自然日之外 —— 2021、2022 这类旧年份走这里
   *   · 'closed' 在范围内，但这一天**一根 K 线都没有**（周末 / 节假日 / 整天数据洞）
   *   · 'ok'     当天有行情
   * ★ 「当天有没有 K 线」按**本地自然日**判，不看交易日 ds：一个交易日可能跨自然日
   *   （内置 XAU 07:00 开盘、次日 05:58 收），跨过来的那半个自然日确实有 K 线，
   *   若按 ds 判会把周六凌晨误判成休市。
   * ★ 二分定位 + 只回看一根，百万根数据下 O(log n)，不做全量扫描。 */
  function dayStartOf(t) {
    var d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }
  function calDayStatus(iso) {
    var v = String(iso == null ? '' : iso);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return 'bad';
    var t0 = new Date(v + 'T00:00:00').getTime();
    if (isNaN(t0)) return 'bad';
    var raw = state.rawData || [];
    if (!raw.length) return 'out';
    /* ① 数据集首尾（本地自然日）之外 —— 用数据本身判，min/max 还没写上也照样准 */
    if (t0 < dayStartOf(raw[0].t) || t0 > dayStartOf(raw[raw.length - 1].t)) return 'out';
    /* ② 原生控件的 min/max 也要认（两者此刻应一致，不一致时以更严的为准） */
    var di = $('inpDate');
    if (di && ((di.min && v < di.min) || (di.max && v > di.max))) return 'out';
    /* ③ 当天有没有 K 线：二分找第一根 t >= 当日 00:00，看它是否仍落在当天之内 */
    var t1 = t0 + 24 * 3600 * 1000;
    var lo = 0, hi = raw.length - 1, i = raw.length;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (raw[mid].t >= t0) { i = mid; hi = mid - 1; } else lo = mid + 1;
    }
    return (i < raw.length && raw[i].t < t1) ? 'ok' : 'closed';
  }

  /* 选中某一天 = 一次「日期跳转」（唯一入口；原生控件的 change 也走同一个 dateStart）。
   * 不在这里拦范围外的日期 —— 控件本身已按 min/max 限制，这里保持与旧 date 控件同语义
   * （越界交给 dateStart 提示并回退到最后一根）。 */
  function calPick(ds) {
    if (!ds) return;
    dateStart(ds);
  }

  /* ---------------- 「上次跳转日期」记忆（2026-10-01 新增） ----------------
   * 用户需求：在日历里选过日期并跳转之后**记住这一天**，下次点开日历直接定位到那一天，
   * 不用重新翻找。原生 <input type=date> 没有「默认导航位置」这类属性 —— 弹层打开时停在
   * 哪一年哪一月，完全由控件的 value 决定，所以要「定位」就必须把 value 填回去，
   * 这也是本功能唯一的实现点（不自绘弹层、不加新控件）。
   * 持久化：localStorage `kline_replay_lastdate_v1`，值形如 { "<标的>": "YYYY-MM-DD" }，
   *   与历史记录 / 收藏夹同一口径 —— **按数据集分别存档**：不同标的的可用日期区间不同，
   *   共用一份只会互相污染（在 1 分那套上选的日期跑到 5 分那套上会直接越界）。
   *   日期是 ISO 格式，字符串比较即时间比较，故区间校验可以直接用 `<` / `>`。
   * 生效范围：只决定**日期框显示的值**（= 日历弹层打开时的定位年月）；
   *   不自动跳转回放、不动 dayScope / 起点 / 图表，也没有云端备份（清浏览器数据即丢）。
   * 越界保护：数据换成更短的一段后，旧日期可能已不在 [min,max] 内 —— 丢弃不显示。 */
  var LASTDATE_KEY = 'kline_replay_lastdate_v1';
  function lastDateMap() {
    try { return JSON.parse(localStorage.getItem(LASTDATE_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function lastDateFor(sym) {
    var v = lastDateMap()[sym];
    return (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) ? v : null;
  }
  /* 只在日期真的变了才写盘（重复选同一天 / 越界回退都不产生写入） */
  function lastDateSave(v) {
    if (!v) return;
    var m = lastDateMap();
    if (m[state.symbol] === v) return;
    m[state.symbol] = v;
    try { localStorage.setItem(LASTDATE_KEY, JSON.stringify(m)); } catch (e) { }
  }
  /* 取回本数据集记住的那一天并落到日期框上（重新打开页面 / 换数据集时调用）。
   * 只有「日期框显示的那一天」会变：回放起点、图表、范围档一概不动（所以刷新后
   * 日期框会显示上次跳转的日期，但回放仍停在默认起点，直到用户再选一次日期）。 */
  function calDateRestore() {
    var v = lastDateFor(state.symbol);
    /* G193：判据统一走 calDayStatus —— 旧实现只比 [min,max]，落在这两条线之内、但其实是
     * 休市日（周末 / 节假日）的记忆会被当成有效值塞回控件，日历打开就停在一个空白的一天。
     * 格式非法 / 越界 / 当天没行情 → 一律视为没有记忆，日期框回到未选。 */
    if (v && calDayStatus(v) !== 'ok') v = null;
    state.calDate = v || null;
    syncCalUI();
  }

  /* 随机起点只随机「顶栏当前选中的那个标的」（2026-11-13 定稿）
   * 沿革：2026-10-20 给「🎲 随机起点」加过右键设置面板，可在多个标的之间勾选参与随机的
   * 标的（多选、写 localStorage 的 kline_random_pick_v1、至少要留一项）。用户随后定稿：
   * **随机就随机顶栏当前那一个标的**，不要再单独提供品种勾选项 —— 于是面板、勾选清单、
   * 跨标的跳转与那份存档一并移除（见 bindReplay / randomStart）。
   * 好处很直接：下拉里选的是哪个标的，随机落点就在哪个标的，不会出现「点一下随机，
   * 标的被悄悄换掉」这种意外；导入的 CSV / 示例数据本来也只在自身范围内随机。 */

  /* 随机起点：清空画线并跳到随机位置重新开始（只在**顶栏当前标的内**跳，2026-11-13 定稿）。
   * 2026-10-19 需求：每次随机都从一个交易日的开盘开始，不落在盘中的随机一根上。
   * 2026-11-13 需求：删掉「勾选随机品种」那一套 —— 顶栏选哪个标的就随机哪个标的。
   * 2026-11-16 需求（★ 本条推翻 2026-10-19 那条）：**起点不再固定从开盘开始**，
   *   改为在**交易时段内完全随机**，开盘只是众多可能落点之一。口径如下，别再改回去：
   *   · 取值范围 = 候选区间 [lo, hi] 里的**每一根真实存在的 K 线**：
   *       hi = 倒数第二根（至少留 1 根可前进）；
   *       lo = min(60, hi) —— 左侧留 60 根起步的历史即可（G129 起不再抬到第二个交易日：
   *            随机起点已改为「过去全部可看」，起点落在首个交易日里也能往左翻，
   *            那个限制的原由已经不存在）。
   *     数据里没有的时段（周末、每日休市、跳空）天然抽不到 —— 那些位置本来就没有 K 线，
   *     所以「随机」= 只在**有效交易时段**内均匀抽，绝不会抽进空档。
   *   · 随机精度 = **一根基础 K 线**：内置的 XAU 是 1 分数据，落点即分钟级；
   *     导入的 CSV 若别的周期，就按它的基础周期走。不引入秒级 —— 数据没有秒级时间戳，
   *     落在「秒」上等于仍落在那一分钟里。
   *   · 分布 = 候选区间内**等概率**（每根 K 线概率相同），不再按交易日均分。按天均分会让
   *     短交易时段与长交易时段等权，落点密度被拉平（同一个 1 分钟标的下，一个 22 小时的
   *     交易日与一个 4 小时的半日会被同等看待），不符合「完全随机」。
   *   · 高周期（1时/1天…）下落点仍是「包含那根基础K 的高级K 收盘」—— 由 setStart →
   *     arriveBase 统一处理，与逐根步进到该处完全等价，不是随机起点的额外规则。
   *   · 分日信息缺失的裸数据（无 d 标记）退回 [lo, hi] 纯随机，与旧版兜底一致。 */
  /* 交易日切换处的下标集合（= 每个交易日的开盘那根）。
   * 2026-11-16 起随机落点不再从这里挑，只用来找「第二个交易日的第一根」（见 randomStartRange）；
   * 对外句柄 app.sessionOpens() 保留，测试与探针仍在用它核对分日是否成立。 */
  function sessionOpenIndices() {
    var a = state.data, out = [];
    for (var i = 1; i < a.length; i++) {
      if (!a[i] || !a[i - 1]) continue;
      if (a[i].d != null && a[i - 1].d != null && a[i].d !== a[i - 1].d) out.push(i);
    }
    return out;
  }
  /* 随机起点的候选区间 [lo, hi]（口径见 randomStart 上方注释）。数据太短返回 null */
  function randomStartRange() {
    var n = state.data.length;
    var hi = n - 2;                                  // 至少留 1 根可前进
    if (hi < 1) return null;
    var lo = Math.min(60, hi);                       // 左侧历史下限（沿用旧规则）
    /* G129（2026-11-20）：不再把下限抬到「第二个交易日的第一根」。
     * 那条限制是为了凑出「前一日可看」（prev1 只放行 d-1）；随机起点现在改为可看
     * **过去全部行情**，起点落在首个交易日里同样能往左翻，限制没有存在理由了。
     * sessionOpenIndices 保留（对外句柄 sessionOpens 仍在用）。 */
    return { lo: lo, hi: hi };
  }
  /* 「随机挑一根」= 候选区间内**均匀**抽一根 K 线（每根等概率，落在哪根都是合法交易时段） */
  function randomStartIndex() {
    var rg = randomStartRange();
    if (!rg) return 0;
    return rg.lo + Math.floor(Math.random() * (rg.hi - rg.lo + 1));
  }
  function randomStart(opts) {
    var n = state.data.length;
    /* 持仓中一律不跳（G192，2026-12-02）：这条必须排在**任何**状态改动之前 ——
     * resetReplay 会重建引擎、把持仓和浮动盈亏直接抹掉且不归档，
     * 一旦先停了定时器/清了画线再拦，就成了「拦住了但东西已经没了」。
     * 按钮那侧已经 disabled，这里守的是程序化入口（app.randomStart / 换标的后自动随机）。 */
    if (hasOpenPosition()) { toast('持仓中不能随机起点，请先平仓', 'err'); return; }
    if (n < 10) { toast('数据不足', 'err'); return; }
    var idx = randomStartIndex();
    pending = null; drawArm = null;
    drawings.clear();
    replayTrade = null;          // 开启新起点复盘时清除旧交易标记
    /* 2026-11-20（G129）用户要求：随机起点**过去所有行情都能看**，不再只给一天。
     * 落地档位 = 'prevAll'：左侧不设下限（往左一直翻到数据开头），
     * 右侧前沿仍是回放点 —— 不能借这个口子偷看未来行情。
     * ★ 刻意不碰 dayScopeNext（日历里「之前 / 全部」那个值）：它是「下次日期跳转用」
     *   的设置，随机起点不是日期跳转，无权改写它 —— 否则就等于让该选项对随机起点生效了。 */
    state.dayScope = 'prevAll';
    syncCalUI();
    setStart(idx);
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

    /* ★ 显示模式只在**这一次日期跳转**上落地：把日历里选中的「下次跳转用」值提交为生效值。
     *   其它任何入口（随机起点 / 切周期 / 换数据集 / 点那两个选项）都不会改 state.dayScope，
     *   所以跳转完成后再去改「之前 / 全部」，当前图表不会有任何变化 —— 只影响下次跳转。
     *   必须在 setStartBase 之前赋值：它内部的 resetReplay → applyDayScope 会读这个值。 */
    state.dayScope = state.dayScopeNext;
    /* ★ G193（2026-12-03）：日期框只显示「当天真有行情」的那一天。
     *   越界（旧年份）与休市日一律**清空** —— 不清的话原生控件会把旧值留着，
     *   下次点开日历仍然定位在 2021/2022 那种没有数据的年份上（本次要修的正是这个）。
     *   注意这里只是「显示」不同：下面的跳转分支照旧执行，图上该定格到哪一根还是哪一根。 */
    var daySt = calDayStatus(v);
    state.calDate = (daySt === 'ok') ? v : null;
    syncCalUI();

    var marked = raw[0].ds != null;            // 是否已按跳空分日标记
    var last = marked ? raw[raw.length - 1].ds : raw[raw.length - 1].t;
    if (ts > last) {                           // 超出数据末尾：落到最后一根
      toast('该日期之后没有数据，已跳到最后一根K线', 'err');
      setStart(Math.max(0, state.data.length - 2));
      return;
    }
    /* 早于数据起点：落到第一根（与旧行为一致），但**不再把这个日期留着**、也不写记忆 ——
     * 旧实现直接走下面的正常路径，于是 2021-03-15 既写进了 localStorage、又留在日期框上，
     * 刷新后日历永远开在那一年（真机复现 → 本次修复）。 */
    if (daySt === 'out' && dayStartOf(ts) < dayStartOf(raw[0].t)) {
      toast('所选日期早于数据起点（' + fmtDayKey(raw[0].t) + '），这一天没有数据，日历已清空', 'err');
      setStartBase(1);
      chart.clampOffset();
      requestRender();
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
    /* 记住这一天（2026-10-01）：写进本数据集的「上次跳转日期」存档，下次打开日历直接定位。
     * 放在这里而不是函数开头 —— 越界回退（上面两条 early return，如手输 2099 年 / 2021 年）
     * 不算一次有效跳转，不该覆盖记忆。
     * G193：休市日（daySt==='closed'）同样不写 —— 存进去只会让日历下次又开在一个没有交易的日子。 */
    if (daySt === 'ok') lastDateSave(v);
    setStartBase(b + 1);
    chart.clampOffset();
    requestRender();
    var t = state.data[state.idx].t;
    var dayTxt = marked ? '（交易日 ' + fmtDayKey(raw[Math.min(b, raw.length - 1)].ds) + '）' : '';
    /* 提示里如实带上本次落在哪一档（见 applyDayScope）：
     *   「之前」= 该日期之后的行情仍封顶在回放点；「全部」= 前后全部可看。 */
    var scopeTxt = state.dayScope === 'all' ? ' · 范围不限（前后全部可看）'
      : ' · 只显示该日期之前的数据（后续行情随回放前进）';
    /* 休市日：日历框已清空（见上），这里必须说清楚「跳到了哪一天」，否则用户会以为没反应 */
    var closedTxt = daySt === 'closed'
      ? '（' + v + ' 休市、没有交易数据，日历已清空，跳到最近的交易日）' : '';
    toast('已从 ' + fmtFull(t) + ' 开始' + dayTxt + scopeTxt + closedTxt, 'ok');
  }
  /* 交易日起点的日期文本（YYYY-MM-DD） */
  function fmtDayKey(t) {
    var d = new Date(t), p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /* ================= Enter：回到「当前最新一根K线」（G134，2026-11-22） =================
   * 用户需求：新增 Enter 快捷键，按下后直接快速定位并回到当前最新一根 K 线的位置。
   * 口径（与日期跳转 / 显示模式共用同一套「最新」定义，别再引入第二个）：
   *   「最新一根」= 回放已经走到的那一根，即 state.idx（图上的回放前沿）。
   *   在「仅显示所选日期之前」档下它就是右端那根；在「显示全部数据」档下右侧虽然摊开了
   *   未来 K 线，但「当前最新」仍指回放点 —— Enter 是**定位**动作，不替用户推进回放，
   *   更不把视口甩到数据末尾去（那等于替用户看完了未来，破坏回放语义）。
   * 只做三件事：把视口滚回那一根（右侧留 12% 呼吸位，与 fitRange 同一口径）、
   *   state.follow 复位成 true（之后逐根前进继续自动跟随）、重绘。
   * 绝不改：回放点 / 起点 / 周期 / 显示模式 / dayScopeNext / 画线 —— 与任何既有交互互不干扰。 */
  function gotoLatestBar() {
    if (!chart || !state.data.length) return false;
    var n = state.data.length;
    var i = clamp(Math.round(state.idx), 0, n - 1);
    if (!(i >= 0)) return false;
    state.follow = true;                       // 手动平移后按一下 Enter，跟随关系重新接上
    chart.scrollToIndex(i, 0.12);              // 内部会 clampOffset()，不会越界
    requestRender();
    return true;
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

  /* ================= 回退（G161，2026-11-26） =================
   * 用户要求：「在现有回放功能中增加"回退"选项：仅在无持仓状态下允许使用，用户选择后进入
   *   回退回放模式，鼠标光标变为竖线；用户可通过竖线在图表上选定回放节点或K线，并以该K线
   *   作为新的起点重新开始回放。」
   *
   * 状态机只有三态，全部状态收敛在 rewindOn（布尔）+ chart.rewindIdx（索引）两个量上：
   *   空闲 ──点「回退」──▶ 待选：rewindOn=true，光标变竖线，图上一根白竖线随指针吸附到最近的一根 K 线；
   *   待选 ──左键点某根──▶ 落点：以那根为新起点重新开始，退回空闲；
   *   待选 ──Esc / 右键 / 再点一次按钮──▶ 取消：数据一个字不动，退回空闲。
   *
   * 三条硬口径：
   *   ① **只在无持仓时可用**：有持仓时按钮置灰、title 写明原因，点也进不来 —— 回退要 reset
   *      引擎（持仓 / 挂单 / 本段成交全部清空），持仓在手还倒退起点等于凭空抹掉一笔还没结束
   *      的交易。与 G140（没设止损不许播）、G146（持仓不许连播）是同一条脉络上的第三道闸。
   *   ② **只能往更早处退**：可选范围 = [0, 当前回放点 − 1]。落在当前点或更右边一律拒绝 ——
   *      那是「前进」不是「回退」，而且等于把未来行情提前喂给用户。
   *   ③ **取消 = 零副作用**：进入 → 移动 → 取消这一整条路径里，回放点 / 起点 / 引擎 / 画线 /
   *      显示范围一个字都不动，只回收光标与那条竖线。
   *
   * ★ 画线**不清空**：回退是「把这一段重新走一遍」，用户在这一段上做的标注正是他要复盘的东西；
   *   randomStart 清空画线，是因为它跳到别的场次去了，两者刻意不同。
   * ★ 但半成品要清：pending / drawArm / 测量标注 / 选中态 / 右键菜单全部在进入前收掉，
   *   否则竖线会跟残留的预览线抢同一只鼠标。
   * ★ 进入时顺手把画线工具复位成 select：待画态与「挑起点」是互斥的两种手，退出后也停在这里
   *   （不去还原进入前的工具 —— 还原一个已经解除武装的工具，只会让人以为触发了上一件事）。
   * ★ **回退态不出任何文字**（2026-11-26 凭用户要求）：进入 / 落点都不弹 toast，图例里也不追
   *   加提示语，画布上的竖线只画线不写字。状态全靠「光标变竖线 + 按钮常亮 + 图上一根白线」表达
   *   ——与 G7（随机起点静默）同一口径。失败路径（持仓中 / 选了未来那根）仍留在 toast：
   *   那是"点了为什么没反应"的答复，不是引导文案。 */
  var rewindOn = false;          // 是否处于「待选起点」态
  var rewindBtnLast = '';        // 上一次写进 DOM 的按钮态签名（每帧同步、变化才碰 DOM）
  var randomBtnLast = '';        // 随机起点的同一套签名（G192：持仓中置灰）
  /* 回退模式的鼠标光标：自绘一根竖线（SVG data URI），后面跟系统竖线光标兜底。
   * 单靠 CSS 的 col-resize 只是一根细线，压在密集 K 线上不够醒目；自绘可以画成
   * 「整根竖线 + 上下小箭头」，一眼看出这一下是竖着挑一根。
   * ★ 颜色里的 # 必须写成 %23 —— data URI 里裸 # 会被当成片段标识符，整条声明作废。
   * ★ 2026-11-26：跟随画布上的回退竖线一起改成纯白（原为琥珀），两者同一套视觉语言。 */
  var REWIND_CURSOR = 'url("data:image/svg+xml;charset=utf-8,' +
    '<svg xmlns=\'http://www.w3.org/2000/svg\' width=\'16\' height=\'20\'>' +
    '<path d=\'M8 1v18\' stroke=\'%23ffffff\' stroke-width=\'1.4\'/>' +
    '<path d=\'M4 4.5L8 1l4 3.5M4 15.5L8 19l4-3.5\' stroke=\'%23ffffff\' ' +
    'stroke-width=\'1.2\' fill=\'none\'/></svg>") 8 10, col-resize';

  /* 光标切换的唯一出口：进入 = 竖线；退出 = 回到当前工具该有的光标（select → 默认箭头） */
  function rewindCursor(on) {
    if (!canvas) return;
    canvas.style.cursor = on ? REWIND_CURSOR
      : (state.tool === 'select' ? 'default' : 'crosshair');
  }
  /* 指针 x → 这一下的落点索引，只取 [0, 当前回放点 − 1]。
   * 用 chart.barAt 而不是自己算：它已经把「左侧留白区 / 超出前沿」这些边界处理过了。 */
  function rewindTargetAt(x) {
    if (!state.data.length || state.idx <= 0) return null;
    var pl = chart.plot;
    var xx = clamp(x, pl.x + 0.5, pl.x + pl.w - 0.5);
    var i = chart.barAt(xx);
    if (i < 0) return null;
    var lim = state.idx - 1;
    return i > lim ? lim : i;      // 指着前沿/未来时，竖线停在最后一根可退的 K 线上（所见即所得）
  }
  /* 进入待选态。已经在该模式里再调一次 = 取消（按钮是同一个：点它一次进、再点一次出）。 */
  function rewindEnter() {
    if (rewindOn) { rewindExit(); return false; }
    if (!state.data.length) { toast('请先载入数据', 'err'); return false; }
    if (hasOpenPosition()) { toast('持仓中不能回退，请先平仓', 'err'); return false; }
    if (state.idx <= 0) { toast('已经在数据开头，没有可回退的 K 线', 'err'); return false; }
    autoStop();                                     // G217：进入回退态先停自动播放
    holdStop();                                     // G218：空格连播也停
    pending = null; drawArm = null;                 // 半成品画线一概丢（原因见上方注释）
    closeCtxMenu();
    hoverOverlay = null; state.snap = null;
    if (drawings && drawings.removeMeasure) drawings.removeMeasure();
    drawings.selectedId = null;
    setTool('select');                              // 画线工具复位（顺带把光标打回默认，下面再改成竖线）
    rewindOn = true;
    chart.mouse = null;                             // 回退态只画竖线：两种光标不同时出现
    chart.rewindIdx = null;
    rewindCursor(true);
    syncRewindBtn(true);
    requestRender();
    /* ★ 2026-11-26 起进入不再弹 toast（凭用户要求「不显示任何提示性文案」）：
     *   光标变竖线 + 按钮常亮 + 图上跟着指针走的那根白线，已经足够说明"现在在挑一根"。
     *   这条静默口径与 G7「随机起点不再弹文字提示」一致。 */
    return true;
  }
  /* 取消：恢复光标与临时态，回放数据一动不动。返回是否真的退出过 */
  function rewindExit() {
    if (!rewindOn) return false;
    rewindOn = false;
    if (chart) chart.rewindIdx = null;
    rewindCursor(false);
    syncRewindBtn(true);
    requestRender();
    return true;
  }
  /* 落点：以这根为新起点重新开始回放。返回是否真的退成了。
   * 请求值不做"往上钳到 cur-1"的处理 —— 该拒绝就拒绝：界面上竖线本来就被
   * rewindTargetAt 钳在 [0, idx−1] 里，走到这里的值天然合法；而程序化传入一个
   * 当前点 / 未来点时必须明确失败，否则「点了一下没反应却把回放倒退了 1 根」这种
   * 静默副作用最难查。 */
  function rewindPick(idx) {
    if (!rewindOn) return false;
    if (hasOpenPosition()) { rewindExit(); toast('持仓中不能回退，请先平仓', 'err'); return false; }
    var cur = clamp(Math.round(state.idx), 0, state.data.length - 1);
    var t = Math.round(idx);
    if (!(t >= 0) || t >= cur) { toast('请选择当前回放点之前的一根 K 线'); return false; }
    rewindExit();                    // 先复位模式（光标 / 竖线 / 按钮态），再动回放
    replayTrade = null;              // 旧复盘标记指着的是"后面"那一笔，回退后必须清掉
    /* ★ 2026-11-28（G166 一并修的 bug）：落点后必须回到**受限**显示模式。
     *   用户报的现象：「选择时间跳转时选了【全部】，之后用回退挑一个更早的点，
     *   白线后边的行情仍然显示而不是隐藏等待播放」。
     *   根因：dayScope='all' 时 applyDayScope 把 chart.maxIndex 摊到数据末尾，
     *   回放点后退了、右侧前沿却还摊在两年后 —— 这一段"重新播放"就白挑了。
     *   回退的语义本来就是"从这一根重新开始播"，所以落点一律切回 prevAll，
     *   右侧前沿重新封顶在新回放点上。
     *   ★ 只动 dayScope（生效值）；dayScopeNext（下次日期跳转用什么）不碰 ——
     *     那是日历里那颗按钮的设置，回退无权替用户改。 */
    if (state.dayScope !== 'prevAll') { state.dayScope = 'prevAll'; syncCalUI(); }
    setStart(t);                     // 新起点 + resetReplay（引擎清空、快照从新起点重播）
    chart.clampOffset();
    requestRender();
    /* ★ 2026-11-26 起落点也不再弹 toast：新起点本身就是最终结果，
     *   图例的时间与「当前」标记会立刻跳过去 —— 再多一句横幅只是噪音。 */
    return true;
  }
  /* 按钮态同步（每帧一次，变了才碰 DOM）：
   *   有持仓 / 没有数据 / 已经在数据开头 ⇒ 置灰并换 title 说明原因；
   *   待选态 ⇒ 常亮（.on），让"现在正等着你点一根"一眼可见。 */
  function syncRewindBtn(force) {
    var b = $('btnRewind');
    if (!b) return;
    /* 兜底：真在模式里却被开了仓（挂单成交这类路径理论上进不来，闸要守两道） */
    if (rewindOn && hasOpenPosition()) { rewindOn = false; if (chart) chart.rewindIdx = null; rewindCursor(false); }
    var pos = hasOpenPosition();
    var okNow = !pos && state.data.length > 1 && state.idx > 0;
    var sig = (okNow ? '1' : '0') + (rewindOn ? '1' : '0');
    if (!force && sig === rewindBtnLast) return;
    rewindBtnLast = sig;
    if (b.classList) {
      b.classList.toggle('disabled', !okNow);
      b.classList.toggle('on', rewindOn);
    }
    b.disabled = !okNow;
    b.title = okNow
      ? (rewindOn ? '回退中：在图表上点一根更早的 K 线作为新的起点（Esc / 右键取消）'
        : '回退：选一根更早的 K 线作为新的起点，从那里重新开始回放')
      : (pos ? '回退：持仓中不可用（请先平仓）' : '回退：没有可回退的 K 线');
  }

  /* ============ 随机起点的可用态（G192，2026-12-02）============
   * 用户要求：「当用户有持仓时，禁用『随机起点』触发，避免误触；无持仓时保持原逻辑可用」。
   * 为什么必须有这条闸：随机起点 → setStart → resetReplay → resetEngineKeepFee
   *   **会把引擎整个重建**（持仓 / 挂单 / 浮动盈亏一起没了），而且**不会归档**那笔交易 ——
   *   持仓还在的时候误触一下，等于把正在做的单子连根拔掉、还查不到记录。
   * 闸门做法与 #btnRewind（G161）完全一致，两处不要各写一套：
   *   ① disabled + .disabled 类 + 说明性 title —— 真按钮点不动；
   *   ② randomStart() 内部再守一道 —— 程序化入口（快捷键 / 控制台 / 自动化）同样拦住。
   * 同步点挂在 frame() 的渲染节拍上：持仓出现在撮合、跳转、换数据各条路径上，
   *   与其挨个接线，不如按签名比对（没变就不碰 DOM）。 */
  function randomStartBlockReason() {
    if (hasOpenPosition()) return 'position';
    if (state.data.length < 10) return 'nodata';
    return null;
  }
  function syncRandomBtn(force) {
    var b = $('btnRandom');
    if (!b) return;
    var why = randomStartBlockReason();
    var okNow = !why;
    var sig = (okNow ? '1' : '0') + (why || '');
    if (!force && sig === randomBtnLast) return;
    randomBtnLast = sig;
    if (b.classList) b.classList.toggle('disabled', !okNow);
    b.disabled = !okNow;
    b.title = okNow
      ? '在当前标的（顶栏所选）的交易时段内随机挑一个位置重新开始'
      : (why === 'position' ? '随机起点：持仓中不可用（请先平仓）' : '随机起点：数据不足');
  }

  /* ============ 播放前的止损守卫（G140，2026-11-22）============
   * 用户要求：「开仓后，必须设置止损后才能进行播放，否则无法播放」。
   * 判定口径：**任一未平仓的持仓组**只要没有有效止损（sl 为空或 ≤ 0）就拦住推进。
   *   组级 sl 由 engine.positionGroups() 汇总 —— 同一 groupId 的成员共用一条止损
   *   （modifyPosition 是合并组口径，逐笔 positions 上的值也一致），所以查组就够。
   *   挂单不算「已开仓」，不参与判定。
   * 拦截点选在 step()：它是**唯一**的「往前推进一根」入口（播放键「=」走它）；
   *   日期跳转 / 复盘跳转 / 对外 seek 句柄都不经过这里，因此不会连坐。
   *   ★ 只拦正向（n > 0）：往回退不拦 —— 否则连回头看一眼之前的行情都不行。
   * ★ 必须给一条 toast：静默阻断最容易让人以为播放键坏了（这与 G102「间隔不足不提示」不同，
   *   那条是「按太快」，这条是「缺前置条件」，不说用户根本无从知道差什么）。 */
  function missingStopGroup() {
    var gs = engine.positionGroups();
    for (var i = 0; i < gs.length; i++) {
      if (!(gs[i].sl != null && gs[i].sl > 0)) return gs[i];
    }
    return null;
  }
  function stopGuardBlock() {
    toast('请先设置止损后再播放（拖动均价线即可设置止损）');
    return true;
  }

  /* ============ 高周期禁止播放（G197，2026-12-09）============
   * 用户要求：「当开仓在低级别周期上执行，禁止在高周期进行播放K线，但可以在高周期查看K线」。
   * 为什么要这道闸：大周期一根 K = 小周期的几十根，持仓是在小周期上盯的，
   *   一按空格就把整段行情一口气走完，等于既偷看又没法逐根复盘。
   *
   * 实现口径：
   *   · 持仓上带 **开仓那一刻的周期毫秒**（pos.periodMs）：引擎 _fill 从 engine.periodMs 抄下，
   *     app 在 syncChart() 里把这个「当前周期」持续同步给引擎（切周期不走 syncChart 也会
   *     在 switchPeriod 之后经 syncChart 落一次）。positions 整块进快照 ⇒ 回退后自动跟着回滚。
   *   · 判据：当前周期 > 任一笔未平仓持仓的开仓周期 ⇒ 不许往前推。
   *     **只拦正向**：切周期看、平移缩放、往回退、日期 / 复盘跳转全都不拦（用户要的「可以查看」）。
   *   · 老持仓没有 periodMs（G197 之前的快照 / 从存档读回来的老记录）⇒ 不拦，向后兼容。
   *   · 与 G140 是两道独立的闸：G140 看「有没有止损」，本闸看「周期对不对得上」。
   *     ★ 顺序上先判本闸 —— 切到高周期时，「周期不对」比「缺止损」更是当务之急。 */
  /* ★ G203（2026-12-19）：用户要求「允许高周期播放」⇒ G197 那道「高周期禁播」撤下。
   * 机制原样留着（false ↔ true 即撤/恢复 G197）：持仓照旧记开仓周期 periodMs，
   * higherPeriodPos() 照旧算得出「当前周期比开仓周期粗」，只是 step() 不再拿它拦人。 */
  var HIGHER_PERIOD_GATE = false;
  function curPeriodMs() {
    var b = state.baseKInterval, m = state.periodMul;
    if (!(b > 0) || !(m > 0)) return 0;
    return Math.round(b * m);
  }
  /* 返回第一笔「开仓周期比当前周期更细」的未平仓持仓（null = 放行） */
  function higherPeriodPos() {
    var cur = curPeriodMs();
    if (!(cur > 0)) return null;
    var ps = (engine && engine.positions) || [];
    for (var i = 0; i < ps.length; i++) {
      var p = ps[i];
      if (!p || !(p.qty > 1e-9)) continue;
      if (!(p.periodMs > 0)) continue;
      if (p.periodMs < cur) return p;
    }
    return null;
  }
  function higherPeriodBlock(p) {
    toast('开仓周期是 ' + DataUtil.periodText(p.periodMs) +
      '，当前周期 ' + DataUtil.periodText(curPeriodMs()) +
      ' 不能播放（K 线查看与切周期不受限）', 'err');
    return true;
  }

  /* ============ 有没有未平仓持仓（沿用 G146 的判定口径）============
   * 沿革：G146 曾用它做「持仓不连播」闸 → G203 撤闸 → **G215 把长按连播整套删除**。
   * 现在这里只剩一个共用判据：addonBlockReason（有持仓禁止加仓，G194）与
   * stopGuard.hasPosition（自动化对账）都用它 —— 只看有没有未平仓持仓，与 sl / tp 无关。 */
  function hasOpenPosition() {
    return engine.positionGroups().length > 0;
  }

  /* 加仓阻断判据（G194，2026-12-05）：只回答「现在能不能开新仓」。
   * 与 randomStartBlockReason() 分开 —— 那个还管「数据不足 / 没有起点」，
   * 两件事别混成一份判据（改一个就顺手改了另一个是这个项目踩过的坑）。
   * 返回 'nodata' / 'position' / null，文案由 placeOrder 决定。 */
  function addonBlockReason() {
    if (!state.data.length) return 'nodata';
    if (hasOpenPosition()) return 'position';
    return null;
  }

  /* 2026-09-24 六次调整（用户要求）：togglePlay / play / pause / setPlayVisual 四个函数
     连同 ▶ 按钮、10x 倍速一起删除；G217（2026-12-22）又以「=」开关 + autoTick 加回持续自动播放。
     step() 仍是唯一的「往前推进一根」入口：空格单步 / 空格长按连播 / 「=」自动播放节拍 / seek 都走它。 */
  function step(n) {
    if (n > 0) {
      /* ★ G203（2026-12-19）：用户要求「允许高周期播放」⇒ G197「高周期禁播」撤下。
       * HIGHER_PERIOD_GATE = false 时这一段整段跳过：持仓开在哪个周期、当前切到多高的周期，
       * 都照常往前推进（改回 true 即恢复 G197 口径）。 */
      if (HIGHER_PERIOD_GATE) {
        var hp = higherPeriodPos();
        if (hp) return higherPeriodBlock(hp);
      }
      if (missingStopGroup()) return stopGuardBlock();   // 持仓没设止损：不推进（G140）
      state.follow = true;   // 手动向前推进时自动跟随最新K线
      /* ★ G189（2026-12-01）切到大周期后「下一步先补完当前K线」：
       * 切周期时 basePos 原样保留，落点常常在某个大周期桶的**中间**
       * （例：5 分播到 10:37 切 1 时 → 当前那根 10:00 的 1 时 K 只走了 38/60）。
       * 此时 seek(idx+1) 会走 forwardSeek → 先 completePartial() 补完当前桶，
       * 再顺带前进一步 —— 用户按一次空格，看到的是「当前K线瞬间完成 + 又跳出一根」。
       * 按需求：这一步只把当前 K 线播完、停在这一根上，再按一次才进下一根。
       * 判据用 capIdx（当前桶是否被截断），与 applyCapAtCurrent / seek(idx) 同一口径。 */
      if (state.capIdx >= 0 && state.capIdx === state.idx) {
        seek(state.idx);   // target === idx → 内部走 completePartial()，只补完不前进
        return;
      }
    }
    seek(state.idx + n);
  }

  /* ============ 播放键（G217 定稿 + G218 长按连播 + G220 长按门槛，2026-12-22）============
   * 用户要求：「单击播放下一根仍然由空格控制，=控制持续自动播放开关」→
   *   「长按空格可以连续播放，但空格松开就要停下」→
   *   「长按空格不是立马开始自动播放，按下大概0.5s后再开始响应」。
   * 沿革：G101 空格分「单击一步 / 长按连播」→ G215 删掉长按、把「=」当单步键 →
   *   G217：空格 = 单步、`=` = 持续自动播放开关 → G218：空格按住也走连播，松开即停 →
   *   **G220**：加长按门槛 HOLD_DELAY_MS = 500ms（按住满 0.5 秒才开始连播）。
   * 口径：
   *   · 空格 keydown：立即推一根，同时进入「按住观察」态（holdOn）；此时**还不连播**；
   *   · 按住累计满 HOLD_DELAY_MS（500ms）才起播：门槛那一帧立刻再推一根，此后每 AUTO_STEP_MS（100ms）一根；
   *   · 不满 500ms 就松开的，只有按下那一下的一根（单击语义）；按住中途松开立即 holdStop()；
   *   · 空格 keyup（或窗口失焦）：holdStop() 立刻停 —— 不等当前节拍走完、也不等门槛；
   *   · 被 G140 拦下 / 推到最后一根 / reset / 进入回退 / 开启「=」自动播放：holdStop()。
   *   · e.repeat 吞掉（连播节拍由 holdTick 自己按 rAF 时间戳累加，不依赖系统按键重复）。
   * 「=」自动播放开关不变：autoOn / autoTick；按空格会先停自动播放再单步（手动接管）。
   * 闸门不变：step() 里的 G140（持仓未设止损不许推）仍是唯一拦截；
   *   回退待选态由 keydown 里那句「rewindOn 只认 Esc」挡在门外。 */
  var STEP_KEY = ' ';
  var AUTO_KEY = '=';
  var AUTO_STEP_MS = 100;            // G219：自动播放 / 空格长按连播节拍回到最初版 100ms 一根（≈10 根/秒）
  var HOLD_DELAY_MS = 500;           // G220：长按门槛 —— 按住满 0.5 秒后才开始连播
  var autoOn = false, autoAcc = 0, autoLast = 0;
  var holdOn = false, holdAcc = 0, holdLast = 0, holdWait = 0;   // G218/G220：空格长按态（holdWait = 按下后已按住的毫秒）

  function autoStop() { autoOn = false; autoAcc = 0; autoLast = 0; }
  function holdStop() { holdOn = false; holdAcc = 0; holdLast = 0; holdWait = 0; }
  /* G218：空格按下 —— 先推一根，能继续推就进入连播态（松开即停） */
  function holdStart() {
    var len = state.data.length;
    if (!len) { step(1); holdStop(); return; }
    var before = state.idx;
    var partial = (state.capIdx >= 0 && state.capIdx === state.idx);  // 桶没走完：这一步只是补完
    step(1);
    if (state.idx >= len - 1) { holdStop(); return; }                 // 已到最后一根
    if (!partial && state.idx === before) { holdStop(); return; }     // 被守卫拦下（G140 等）
    holdOn = true; holdAcc = 0; holdLast = 0; holdWait = 0;           // G220：先只观察、不满门槛不连播
  }
  function autoToggle() {
    if (autoOn) { autoStop(); toast('已暂停自动播放'); return false; }
    if (!state.data.length) return false;
    if (state.idx >= state.data.length - 1) { toast('已到最后一根K线，无法自动播放', 'err'); return false; }
    holdStop();                      // G218：两种播放互斥（开了「=」就连播停掉）
    autoOn = true; autoAcc = 0; autoLast = 0;
    toast('已开启自动播放（每 ' + AUTO_STEP_MS + 'ms 一根，再按 = 或按空格单步即停）');
    return true;
  }
  /* 帧节拍：只在 autoOn 时推进；单帧跨度钳在 3 个间隔内（切后台回来不猛跳） */
  function autoTick(now) {
    if (!autoOn) return;
    var t = (typeof now === 'number' && isFinite(now)) ? now : Date.now();
    if (!autoLast) { autoLast = t; return; }
    var dt = t - autoLast; autoLast = t;
    if (!(dt > 0)) return;
    if (dt > AUTO_STEP_MS * 3) dt = AUTO_STEP_MS;
    autoAcc += dt;
    var guard = 0;
    while (autoOn && autoAcc >= AUTO_STEP_MS && guard++ < 10) {
      autoAcc -= AUTO_STEP_MS;
      var before = state.idx;
      step(1);
      if (state.idx === before || state.idx >= state.data.length - 1) { autoStop(); break; }
    }
  }
  /* G218/G220：空格长按连播节拍 —— 只在 holdOn 时推进（与 autoTick 同一套时间戳累加口径）。
   * G220（2026-12-22）：加长按门槛 —— 按住不满 HOLD_DELAY_MS（500ms）不连播；
   * 满 500ms 的那一帧立刻推一根（开始响应），此后每 AUTO_STEP_MS（100ms）推一根。 */
  function holdTick(now) {
    if (!holdOn) return;
    var t = (typeof now === 'number' && isFinite(now)) ? now : Date.now();
    if (!holdLast) { holdLast = t; return; }
    var dt = t - holdLast; holdLast = t;
    if (!(dt > 0)) return;
    if (dt > AUTO_STEP_MS * 3) dt = AUTO_STEP_MS;
    if (holdWait < HOLD_DELAY_MS) {
      holdWait += dt;
      if (holdWait < HOLD_DELAY_MS) return;      // 还没按满 0.5 秒：不连播（按住观察）
      holdAcc = AUTO_STEP_MS;                    // 刚满门槛：立刻起播（门槛那一帧推一根）
    } else {
      holdAcc += dt;
    }
    var guard = 0;
    while (holdOn && holdAcc >= AUTO_STEP_MS && guard++ < 10) {
      holdAcc -= AUTO_STEP_MS;
      var before = state.idx;
      step(1);
      if (state.idx === before || state.idx >= state.data.length - 1) { holdStop(); break; }
    }
  }

  function resetReplay() {
    autoStop();                      // G217：换起点 / 换数据 / 换周期 / 复位一律停自动播放
    holdStop();                      // G218：空格连播同样停
    /* 回退待选态（G161）：任何"换起点 / 换数据 / 换周期"的复位都意味着原先那根竖线指的
     * 已经不是同一根 K 线了，模式必须先退干净。resetReplay 是这些路径的唯一汇合点
     * （随机起点 / 起始日期 / 点历史记录 / 导入数据 / 切周期 / app.reset 都要过它），
     * 所以守在这里一处就够。 */
    if (rewindOn) rewindExit();
    /* 兼容直接改写 state.startIdx（测试/调试入口）：若与起点镜像不一致，视为指定新起点 */
    if (state.startIdx !== displayIndexFor(state.startBase)) {
      state.startBase = clamp(arriveBase(state.startIdx), 1, state.rawData.length);
    }
    state.basePos = state.startBase;                  // 回到回放起点（周期无关的基础K时钟）
    applyCapAtCurrent();                              // idx / startIdx 镜像 + 前沿封顶（起点可落在未走完桶）
    resetEngineKeepFee();
    reseedSnapshots();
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
    /* ★ G197（2026-12-09）：把「当前周期毫秒」持续同步给引擎 —— 引擎在成交那一刻
     * 把它抄进 pos.periodMs（记下「这笔仓开在哪个周期」）。G203（2026-12-19）起
     * 「高周期禁播」那道闸撤了，字段照旧同步（老快照兼容，闸改回 true 即刻可用）。 */
    if (engine) engine.periodMs = curPeriodMs();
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

  /* 回放可视范围限制（2026-09-18 起；口径 =「回放起点 + 前一个交易日」），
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
    /* 路径预览（G200，2026-12-13）：顶点 = 已落下的全部顶点 + 光标位置（橡皮筋的收尾一段）。
     * 只要凑够两点就先画出来 —— 于是「点第一个点、移动鼠标」那一刻就能看见正在拉的那一段，
     * 与成图后的外观逐像素一致（同一个 _path 渲染）。 */
    if (pending.type === 'path') {
      var pvPts = pending.pts.slice();
      if (pending.cur) pvPts.push(pending.cur);
      it.pts = pvPts;
      it.p1 = pvPts[0];
      it.p2 = pvPts.length > 1 ? pvPts[pvPts.length - 1] : undefined;
      return it;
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
    // Shift 锁定水平：线段/趋势线的后续点价格对齐首个点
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
    /* 路径（G200，2026-12-13）：顶点数不封顶，只有右键才收尾（见 contextmenu 分支）。
     * 落地时把顶点整组抄进 d.pts，并让 p1/p2 指向首尾两个**同一对象** ——
     * 老代码（命中手柄 / 框选 / 周期换算）只认 p1/p2，这样它们看到的就是折线的首尾。 */
    if (pending.type === 'path') {
      if (pending.pts.length < 2) return;      // 0/1 个点没有可落地的线段
      var pPts = pending.pts.slice();
      drawings.add({
        type: 'path', pts: pPts,
        p1: pPts[0], p2: pPts[pPts.length - 1]
      });
      pending = null;
      setTool('select');
      requestRender();
      return;
    }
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

  /* 放弃当前这次画线，回到普通光标（G152，2026-11-24）
   * 右键（画线待画状态）与 Esc（有半成品时）共用这一套：
   *   · 清 pending / drawArm —— 半成品不落地；state.tool 复位后 setTool 也会再清一次；
   *   · setTool('select') 负责按钮高亮、光标形状、重绘；
   *   · **不碰 drawings.items、不碰 selectedId** —— 已经画好的线一条都不动。
   * 提示语与 Esc 原话一致（「已取消画线」），两条退出口径统一。 */
  function cancelDrawTool() {
    pending = null;
    drawArm = null;
    setTool('select');
    closeCtxMenu();
    requestRender();
    toast('已取消画线');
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

  /* ================= 蘑菇箭头的横轴吸附（G120，2026-11-15） =================
   * 箭头是「指着某一根 K 线」的单点图标，横轴（时间轴）落在哪根 K 线上就是它
   * 全部的语义。所以它的索引**必须是整数**：
   *   · 首次落点 —— drawPointAt 里的 Math.round（一直如此）；
   *   · 二次交互 —— 拖锚点手柄 / 拖箭身同样取整（本函数），
   *     目标位置永远吸附到最近一根 K 线的**中央竖轴**，不会停在两根 K 线之间的空隙。
   * 两个方向的口径是分开的：横轴「必须对齐」（硬吸附，整根跳格），
   * 纵轴仍是原来的 7px 弱磁吸（OHLC，超过阈值就自由），互不干涉。
   * 夹到 [0, maxIndex]：吸附的前提是「那根 K 线真的存在」，
   * 拖到数据两端之外的留白区时停在最边上那根，而不是吸出一个不存在的索引。 */
  function arrowSnapIndex(x) {
    var i = Math.round(chart.idxAt(x));
    var hi = chart.maxIndex < 0 ? 0 : chart.maxIndex;
    return clamp(i, 0, hi);
  }

  /* ================= 图表内文字输入（替代 prompt，全屏下不退出） ================= */
  /* 定位按 #canvasHost 算；锚点带周期无关的 bi，切周期后不漂。
   * （2026-11-29：G169 为分屏右图加的 side / 时刻 t 两个参数已随分屏功能删除。） */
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

  /* ================= 框选删除的选择框（G104） =================
   * boxRect()：当前拖动中的选择框（屏幕坐标，已归一为 x0 ≤ x1 / y0 ≤ y1）。
   *   拖动中与松手判定**共用这一个函数** —— 画出来的框与真正参与判定的框永远同一个。
   * drawBoxSel()：把框画到画布上。挂在 drawingsRender 里（画线层之后、十字光标之前），
   *   于是框压在 K 线与所有画线之上，不会被任何图形盖住 —— 这是「拖动时可见」的保证。
   *   框本身也钳在主图区域内（起点/终点在 onDown/onMove 里已 clamp），并再套一层
   *   plot 裁剪：即便将来有人放开 clamp，框也不会溢到右侧价格轴或副图上。 */
  function boxRect() {
    if (!drag || drag.mode !== 'boxSel') return null;
    return {
      x0: Math.min(drag.x0, drag.x1), y0: Math.min(drag.y0, drag.y1),
      x1: Math.max(drag.x0, drag.x1), y1: Math.max(drag.y0, drag.y1)
    };
  }
  function drawBoxSel(ctx, c) {
    var r = boxRect();
    if (!r) return;
    var pl = c.plot;
    var w = r.x1 - r.x0, h = r.y1 - r.y0;
    ctx.save();
    ctx.beginPath();
    ctx.rect(pl.x, pl.y, pl.w, pl.h);
    ctx.clip();
    ctx.fillStyle = 'rgba(255,90,90,.12)';
    ctx.fillRect(r.x0, r.y0, w, h);
    ctx.strokeStyle = '#ff5a5a';
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 4]);
    /* +0.5 让 1px 虚线压在设备像素中心（与 _knob / 测量框同一手法），否则虚线发虚 */
    ctx.strokeRect(Math.round(r.x0) + 0.5, Math.round(r.y0) + 0.5, Math.round(w), Math.round(h));
    ctx.setLineDash([]);
    ctx.restore();
  }

  /* ================= 触摸拖动（G182，2026-11-30） =================
   * 需求原话：「请处理鼠标与触摸拖动」。
   * 背景：整条画线交互链（onDown / onMove / onUp）原本只绑了 mouse 事件 ——
   *   触屏上点一下还能靠浏览器合成的 mousedown / mouseup 蒙过去，但**拖动过程中
   *   不会有 mousemove**（手指一移动就被浏览器当成滚动），于是「拖手柄」在手机上
   *   要么纹丝不动、要么把整个页面滚走。这里把触摸翻译成同一套 onDown / onMove / onUp，
   *   **不复制任何业务逻辑** —— 命中判定、边界钳制、增量模型全走原路，
   *   以后改拖拽只改一处，鼠标和触摸同时生效。
   *
   * 三条口径：
   *   ① **只有真的开始了一次拖拽才接管手势**（onDown 跑完 drag 非空才 preventDefault）。
   *      没命中任何东西的手指滑动照旧留给浏览器 —— 不能让「在图上划一下」变成
   *      「页面从此再也滚不动」。
   *   ② 只认单指：多指（捏合）不接管，交给浏览器，免得和系统手势打架。
   *   ③ touchend / touchcancel 一律收尾，哪怕中途冒出第二根手指 —— 否则拖拽态会
   *      卡在 drag 上，之后随便一晃就继续拖（现实里最常见的一类「幽灵拖拽」）。
   * 已知边界：只做「单指模拟鼠标」，不做双指缩放 / 惯性滑动 —— 本项目其余交互
   *   （滚轮缩放、双击复位纵轴）本来就是桌面口径，移动端这边只要拖得动即可。 */
  function bindTouchGestures() {
    if (!canvas || !canvas.addEventListener) return;
    var touchId = null;
    var active = false;
    function synth(t) {
      return {
        clientX: t.clientX, clientY: t.clientY,
        button: 0, shiftKey: false, target: canvas,
        preventDefault: function () { }, stopPropagation: function () { }
      };
    }
    function findTouch(list, id) {
      if (!list) return null;
      for (var i = 0; i < list.length; i++) if (list[i].identifier === id) return list[i];
      return null;
    }
    function endTouch(t) {
      if (!active) return;
      active = false; touchId = null;
      onUp(synth(t || { clientX: 0, clientY: 0 }));
    }
    canvas.addEventListener('touchstart', function (e) {
      if (e.touches && e.touches.length > 1) { endTouch(e.changedTouches[0]); return; }
      var t = (e.changedTouches && e.changedTouches[0]) || (e.touches && e.touches[0]);
      if (!t) return;
      onDown(synth(t));
      if (drag) {                        // 真的进入了某个拖拽 / 画线态才接管手势
        active = true; touchId = t.identifier;
        if (e.preventDefault) e.preventDefault();
      }
    }, { passive: false });
    canvas.addEventListener('touchmove', function (e) {
      if (!active) return;
      var t = findTouch(e.touches, touchId) || (e.changedTouches && e.changedTouches[0]);
      if (!t) return;
      if (e.preventDefault) e.preventDefault();
      onMove(synth(t));
    }, { passive: false });
    canvas.addEventListener('touchend', function (e) {
      if (!active) return;
      var t = findTouch(e.changedTouches, touchId) || (e.changedTouches && e.changedTouches[0]);
      if (e.preventDefault) e.preventDefault();
      endTouch(t);
    }, { passive: false });
    canvas.addEventListener('touchcancel', function () {
      endTouch(null);
    }, { passive: false });
  }

  function bindChart() {
    canvas.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    bindTouchGestures();
    canvas.addEventListener('mouseleave', function () {
      cancelDrawArm();                       // 按下后移出图表：取消本次画线操作
      chart.mouse = null; hoverOverlay = null; state.snap = null;
      /* 回退竖线跟着指针走，指针离场就没有"指着的那一根"了 —— 一并撤掉，
       * 免得鼠标移到侧栏/顶栏后图表上还留着一根不知指向何处的线（模式本身不退）。 */
      if (rewindOn) chart.rewindIdx = null;
      requestRender(); updateLegend();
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
      /* 回退待选态（G161）：双击不打开文字编辑 / 斐波那契比例面板 ——
       * 挑起点时双击多半只是手抖，弹出编辑器会把竖线抢掉。 */
      if (rewindOn) return;
      var p = mousePos(e);
      // 双击价格轴：纵轴复位（缩放与平移一起清零，并恢复「固定」= 区间交回自动计算）
      if (chart.hitAxisY(p.x)) {
        chart.resetPriceZoom();
        updateLegend();
        requestRender();
        toast('纵轴已复位（恢复自动区间）');
        return;
      }
      /* 双击止盈线 = 只删这一条（G192，2026-12-02）。
       * 位置必须排在画线 hitTest **之前**：止盈线是持仓浮层，压在 K 线与画线之上
       * （与右键菜单同一优先级）—— 双击它的人要的是「删这条线」，
       * 不该被下面那条画线的编辑器接走。 */
      var ovH = overlayHitTest(p.x, p.y);
      if (ovH && ovH.kind === 'position' && ovH.part === 'tp') { removeTpLineAt(ovH); return; }
      var hit = drawings.hitTest(chart, p.x, p.y, 'L');
      if (!hit) return;
      var it = drawings.getById(hit.id);
      if (!it) return;
      /* 锁定的画线不响应双击（2026-11-01）：文字框不再进编辑器、斐波那契不再弹比例面板 */
      if (it.locked) { toast('该画线已锁定，先右键「解除锁定」'); return; }
      if (it.type === 'text') {
        openTextEditor(chart.x(it.p1.i), chart.y(it.p1.p), it.p1.i, it.p1.p, it.text || '', it);
      } else if (it.type === 'fib' || it.type === 'fibext') {
        openFibModal(it);
      }
    });
    canvas.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      /* 回退待选态（G161）：右键 = 放弃这次回退，回到普通光标（与 Esc 同一条出口）。
       * 位置必须在「画线待画 → 取消画线」和「弹下单菜单」之前：抢在弹出
       * 「限价 xx / 突破 xx」之前收掉，想取消的人才不会顺手点成挂单。 */
      if (rewindOn) { rewindExit(); return; }
      /* 画线「待画」状态下，右键 = 放弃当前画线、回到普通光标（G152，2026-11-24）
       * 需求（用户原话）：「当用户选择某种画线工具并进入待画状态后，点击右键应取消当前画线
       *   待画状态并恢复到普通光标/选择状态，而不是执行设置挂单逻辑。」
       * 判据只看 state.tool：既含「刚点工具、还没落第一个点」，也含「落了一个点、没画完」。
       * ★ 拦截点必须在 openCtxMenu 之前：否则会先弹出「限价 xx / 突破 xx」，
       *   想放弃画线的人很容易顺手点成挂单。
       * ★ select 状态下这段完全不进 —— 空白处右键照旧弹挂单菜单、命中画线照旧弹锁定菜单，
       *   已有画线一条都不动（cancelDrawTool 只清 pending / drawArm，不碰 drawings.items）。 */
      if (state.tool !== 'select') {
        /* ★ 路径是唯一例外（G200，2026-12-13）：右键 = **结束最后一笔**，不是取消。
         *   用户原话：「提供路径工具，允许我绘制折线路径，以右键结束最后一波」。
         *   折线的顶点数本来就不封顶（DRAW_NEED.path = 999），没有一个「点数到齐」的
         *   自动成图时机，右键就是它唯一的收尾手势 —— 这里必须先判它、再走 cancelDrawTool，
         *   否则右键会把已经点好的整条路径一起丢掉。
         *   不足 2 个点时没有可落地的线段，仍按取消处理（与其它工具完全一致）。 */
        if (state.tool === 'path' && pending && pending.pts.length >= 2) { finishPending(); return; }
        cancelDrawTool(); return;
      }
      var p = mousePos(e);
      /* MACD 副图区（G155 / G221）：右键不弹任何菜单。那里的一条横线换算不出主图价格 ——
       * 若照旧弹「限价 xx / 突破 xx」，用户会拿着一个越界价下单；画线也不该落在副图里。 */
      if (typeof chart.inMacdPane === 'function' && chart.inMacdPane(p.x, p.y)) {
        closeCtxMenu();
        return;
      }
      // 命中挂单线 → 菜单仅「撤销此挂单」；命中空白图表 → 菜单仅「限价/突破」下单（均不显示价格）
      var hit = overlayHitTest(p.x, p.y);
      /* 命中止盈线（G187，2026-12-01）→ 直接弹「平仓数量」面板，改的是**这一条**线的减仓量。
       * 排在挂单 / 画线之前：止盈线是持仓上的浮层，右键它的人的预期就是「改它」，
       * 不该再套一层「限价做多」的菜单。 */
      if (hit && hit.kind === 'position' && hit.part === 'tp') {
        closeCtxMenu();
        openTpQtyModal(hit.gid, hit.tier == null ? 0 : hit.tier);
        return;
      }
      var orderId = (hit && hit.kind === 'order') ? hit.id : null;
      /* 命中画线 → 菜单变成「锁定 / 解除锁定」一项（2026-11-01）。
       * 挂单线仍排在最前：它只有 6px 的命中带，被画线抢走的话「撤销此挂单」就没法用了。 */
      var dh = (orderId == null) ? drawings.hitTest(chart, p.x, p.y, 'L') : null;
      openCtxMenu(p.x, p.y, chart.priceAt(p.y), orderId, dh ? dh.id : null);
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

  /* ================= 右键菜单（空白=两项下单 / 挂单线=仅撤销 / 画线=锁定或解锁，均不显示价格） ================= */
  function openCtxMenu(x, y, price, orderId, drawId) {
    var menu = $('ctxMenu');
    var a = $('cmA'), b = $('cmB'), c = $('cmC'), lk = $('cmLock');
    ctxPrice = price;
    var dHit = (drawId == null) ? null : drawings.getById(drawId);
    if (dHit) {
      /* 右键画线（2026-11-01）：先把这条选中 —— 「交互状态下右键才出锁定项」，
       * 顺手选中可省掉「必须先左键点一下」的步骤；菜单只留锁定一项。 */
      drawings.selectedId = dHit.id;
      requestRender();
      if (a) a.hidden = true;
      if (b) b.hidden = true;
      if (c) { c.hidden = true; c.dataset.a = ''; }
      if (lk) {
        lk.hidden = false;
        lk.textContent = dHit.locked ? '解除锁定' : '锁定';
        lk.title = dHit.locked ? '解除后恢复拖动 / 缩放 / 双击编辑' : '锁定后不可拖动、不可删除，右键可解除';
        lk.dataset.a = (dHit.locked ? 'unlock-' : 'lock-') + dHit.id;
        lk.className = 'cm-item' + (dHit.locked ? ' lock-on' : '');
      }
      placeCtxMenu(menu, x, y);
      return;
    }
    if (!state.data.length || price == null || !isFinite(price)) return;
    if (lk) { lk.hidden = true; lk.dataset.a = ''; }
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
    placeCtxMenu(menu, x, y);
  }
  /* 菜单定位（贴光标右下，越界回夹到容器内）—— 三个分支共用，避免各抄一遍 */
  function placeCtxMenu(menu, x, y) {
    menu.hidden = false;
    var mw = menu.offsetWidth || 180, mh = menu.offsetHeight || 60;
    var hw = host.clientWidth || 800, hh = host.clientHeight || 500;
    menu.style.left = Math.max(0, Math.min(x + 2, hw - mw - 4)) + 'px';
    menu.style.top = Math.max(0, Math.min(y + 2, hh - mh - 4)) + 'px';
  }
  function closeCtxMenu() {
    var m = $('ctxMenu'); if (m) m.hidden = true;
    var c = $('cmC'); if (c) c.hidden = true;   // 复位撤销入口，避免残留显示
    var lk = $('cmLock'); if (lk) { lk.hidden = true; lk.dataset.a = ''; }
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
    var parts = String(a).split('-');
    /* 锁定 / 解除锁定画线（2026-11-01）：lock-<id> / unlock-<id>。
     * 加锁后保持选中 —— 用户能立刻看到「手柄消失、换成虚线框 + 小锁」这套视觉区别；
     * 解锁后同样保持选中，手柄马上回来，一眼就能确认「又能拖了」。 */
    if (parts[0] === 'lock' || parts[0] === 'unlock') {
      var did = Number(parts.slice(1).join('-'));
      var dit = drawings.getById(did);
      if (!dit) return;
      dit.locked = (parts[0] === 'lock');
      drawings.selectedId = dit.id;
      requestRender();
      toast(dit.locked ? '已锁定：不可拖动、不可删除，右键可解除'
                       : '已解除锁定：可以正常拖动与编辑');
      return;
    }
    // 撤销单笔挂单：cancel-<id>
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

  /* 单型判定（右键带价位时）：买入价高于现价 = 向上突破（stop）、低于现价 = 回踩限价
   * （limit）；卖出反之。这是 G130 起的老口径，删面板时一字未改。 */
  function orderTypeFor(side, price) {
    var cur = engine.price();
    if (cur == null || !(price > 0)) return 'stop';
    if (side === 'buy') return price > cur ? 'stop' : 'limit';
    return price < cur ? 'stop' : 'limit';
  }

  /* 唯一的真正下单口（右键与 B/S 共用）。
   * 预检顺序＝先判「能不能下单」，再派生单型 —— 别让用户按了键才被告知已被拦。 */
  function placeOrder(side, price) {
    /* ★ 加仓禁令（G194）：有持仓时先拦，文案与引擎闸一字不差 */
    var ab = addonBlockReason();
    if (ab === 'nodata') { toast('暂无行情数据', 'err'); return false; }
    if (ab === 'position') { toast('已有持仓，禁止加仓（请先平仓）', 'err'); return false; }
    var hasPrice = price != null && price > 0;
    if (hasPrice && !engine.canPlaceOrder()) {
      toast('同时只允许挂一张委托单，请先撤销或等它成交', 'err'); return false;
    }
    if (!hasPrice && !engine.canOpenHere()) {
      toast('本根K线已交易过，每根K线只允许执行一次交易', 'err'); return false;
    }
    var p = hasPrice ? price : null;
    var type = p == null ? 'market' : orderTypeFor(side, p);
    var spec = { type: type, side: side, qty: 1,
      orderKind: type === 'market' ? 'market' : 'breakout' };
    if (type !== 'market') spec.price = p;
    var r = engine.submit(spec);
    if (!r.ok) { toast(r.msg, 'err'); return false; }
    afterMutation();
    var buy = side === 'buy';
    if (type === 'market') {
      toast('市价' + (buy ? '买入' : '卖出') + ' 1手 #' + r.id + ' @' + fmt(engine.price()), 'ok');
    } else {
      toast((type === 'limit' ? '限价' : 'Stop') + (buy ? '买入' : '卖出') +
        '挂单 #' + r.id + ' @' + fmt(p), 'ok');
    }
    return true;
  }

  function submitCtxOrder(type, side) {
    /* ★ G194：开仓条件面板删除后，右键下单**直接提交**（不再经过任何弹窗）。
     * 价位沿用右键点中的那一档 —— 单型由 placeOrder 按「价位 vs 现价」派生，
     * 与删面板前 gateConfirm 里的口径一模一样。`type` 参数保留只为不动调用方。 */
    if (ctxPrice == null || !state.data.length) return;
    placeOrder(side, ctxPrice);
  }

  function onDown(e) {
    if (e.button !== 0) return;
    /* 每次按下先撤掉拉伸柄高亮：万一上一次松手走的是非常规路径，这里兜底（G182） */
    drawings.pnlEdgeActive = false;
    // 文字编辑器打开时，先提交/关闭，避免重复触发
    if ($('drawTextInput') && $('drawTextInput').classList.contains('on')) { commitText(); return; }
    shiftHeld = e.shiftKey;
    var p = mousePos(e);
    lastMouse = { x: p.x, y: p.y };

    /* 回退待选态（G161）：这一下左键就是「选定这根」，其余一切操作都不参与 ——
     * 不选画线、不拖挂单线、不平移、不缩放纵轴。放在最前面是必须的：
     * 竖线压在哪根 K 线上往往正好也压着某条均线/画线，若让下面的命中分支先跑，
     * 用户在"挑起点"时会把画线拖走。 */
    if (rewindOn) {
      var rwI = rewindTargetAt(p.x);
      if (rwI == null) { toast('这里没有可选的 K 线'); return; }
      rewindPick(rwI);
      return;
    }

    // 右侧价格轴：上下拖动缩放纵轴
    if (chart.hitAxisY(p.x)) { drag = { mode: 'axisY', lastY: p.y }; return; }

    /* MACD 副图区（G155 / G221）：只接受「拖拽平移屏幕」这一种操作。
     * 副图的纵轴是 MACD 读数，和主图价格不是同一个坐标系 —— 在这里落笔、选中画线、
     * 拖挂单线、框选全都该无效，否则会拿一个越界的 y 去反算价格（算出几千点的胡话）。
     * 位置在框选判定**之前**：CAPS 拉着框划过副图也不该把主图的画线删掉。 */
    if (typeof chart.inMacdPane === 'function' && chart.inMacdPane(p.x, p.y)) {
      drawings.selectedId = null;
      state.snap = null;
      drag = { mode: 'pan', lastX: p.x, lastY: p.y };
      state.follow = false;
      requestRender();
      return;
    }

    /* ---------- 框选删除（G104）：CapsLock 按住 + 左键拖动 ----------
     * 位置必须在「绘画线 / 选中画线 / 平移屏幕」三条分支**之前** —— 这是显式修饰键动作，
     * 按下 CAPS 就等于声明「这一下我在框选」，于是：
     *   · 画线工具激活时不会落笔（两段式的起点被跳过）；
     *   · 按在一条画线上不会拖动它、也不改选中态；
     *   · 在空白处按下也不平移屏幕。
     * 两个「不抢」的例外都在上面已经返回：右侧价格轴（纵轴缩放）、
     * 文字编辑器打开（先提交文字，避免重复触发）。
     * 另外**画线层被 Tab 隐藏时不进框选**：「看不见的线条既看不见也点不中」这条老规矩优先，
     * 盲删比盲拖危险得多 —— 隐藏态下 CAPS + 拖动退回原来的平移。
     * 两段式画到一半的 pending 在这里丢弃（与按 Tab 隐藏时的处理同一口径）：
     * 框选优先，半成品留着只会让「框」和「预览线」抢同一只鼠标。 */
    if (capsHeld && !drawings.hidden) {
      var plB = chart.plot;
      pending = null;
      drawArm = null;
      state.snap = null;
      var bx0 = clamp(p.x, plB.x, plB.x + plB.w);
      var by0 = clamp(p.y, plB.y, plB.y + plB.h);
      drag = { mode: 'boxSel', x0: bx0, y0: by0, x1: bx0, y1: by0 };
      requestRender();
      return;
    }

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
    var hit = drawings.hitTest(chart, p.x, p.y, 'L');
    if (hit) {
      if (drawings.getById(hit.id).type !== 'measure' && drawings.removeMeasure()) requestRender();
      drawings.selectedId = hit.id;
      var it = drawings.getById(hit.id);
      /* 锁定的画线（2026-11-01）：左键照样能选中（解锁要靠「选中 → 右键菜单」这条路），
       * 但**不建立画线拖拽**。这一下反倒要落到「平移屏幕」上 —— 用户要求「点到锁定画线
       * 时仍能正常拖动屏幕」：锁只禁编辑，不该把整个视图也钉住；命中锁定项在这一刻
       * 与命中空白是同一件事（唯一的差别是 selectedId 留给了它，供右键解锁）。
       * 注意 pan 分支不 save 选中态，也不动 follow 以外的任何状态。 */
      if (it.locked) {
        state.snap = null;
        drag = { mode: 'pan', lastX: p.x, lastY: p.y };
        state.follow = false;
        requestRender();
        return;
      }
      /* 矩形（无边框）专属拖动模式（两套并存）：
       *   handle -1~-4 = 四角缩放（自由改变横纵尺寸，对角固定）
       *   handle -5    = 左右拉伸（仅横向伸缩，上下宽度恒定）
       *   其余边缘     = 整体拖动 */
      var rmode = null;
      if (it.type === 'rect') {
        rmode = (hit.handle <= -1 && hit.handle >= -4) ? 'rectCorner'
              : (hit.handle === -5) ? 'rectSide' : 'rectMove';
      }
      /* 文字框右下角缩放（2026-10-24）：handle = -7，只有「已选中的文字」才会报出来。
       * 与矩形同踩负值区但语义独立 —— 矩形 -1~-6 改的是锚点坐标，这里改的是
       * 该条画线的**缩放倍数**（d.scale），锚点索引一根 K 线都不动。
       * 起始几何在这里一次性量好（左上角定点 + 起始对角线）：拖动过程中图表本身
       * 不会缩放/平移，用起始量算比例才不会有漂移；且**不读 state.snap**，
       * 文字缩放是纯几何缩放，磁吸到 K 线价位只会让框抖。 */
      var tmode = (it.type === 'text' && hit.handle === drawings.TEXT_SCALE_HANDLE) ? 'textScale' : null;
      /* 盈亏工具右边界水平拉伸柄（G182，2026-11-30）：handle = -8。
       * 与 handle 1/2（拖止盈/止损端点，横纵通吃）分开：这一枚**只改水平**，
       * 价格的写入一个字节都没有 —— 用户要求「保持上下界数值不变」。 */
      var pmode = (isPnlType(it.type) && hit.handle === drawings.PNL_EDGE_HANDLE) ? 'pnlEdge' : null;
      /* 2026-09-20 晚：旧版在这里会顺手把历史遗留的小数索引取整回 K 线中心——
       * 那是「二次交互锁中心」机制的一部分。现在二次交互完全自由（小数索引合法），
       * 该规范化随之删除；历史数据里的小数索引原样保留、拖动如常。 */
      drag = {
        mode: rmode || tmode || pmode || (hit.handle >= 0 ? 'handle' : 'body'),
        id: hit.id, handle: hit.handle,
        /* 蘑菇箭头标记（G120）：拖动中横轴要硬吸附到 K 线中央，光标也跟着锁，
         * 见 arrowSnapIndex。按下时判一次类型即可，拖动过程中类型不会变。 */
        arrow: isArrowType(it.type),
        start: { x: p.x, y: p.y },
        /* ★ 路径（G200）额外带上整组顶点：整体拖动要同时平移每一个拐点，
         * 只拷 p1/p2/p3 会把中间那些顶点落在原地（拖动后折线被拉变形）。 */
        orig: JSON.parse(JSON.stringify({ p1: it.p1, p2: it.p2, p3: it.p3, pts: it.pts || null }))
      };
      if (pmode) {
        /* 拉伸柄的起始几何一次量好：
         *   edgePx —— 按下那一刻右边界的像素位置（增量模型用，见 G174 的抓取偏移）；
         *   gapI   —— 右边界与左边界的最小间隔（1 根；起始就很窄时不超过它本身，
         *             否则第一次移动就会被反向撑开、看着像「一按下边就跳」）。 */
        drag.edgePx = chart.x(it.p2.i);
        drag.gapI = Math.min(1, Math.abs(it.p2.i - it.p1.i));
        drawings.pnlEdgeActive = true;      // 视觉反馈：拖动中柄填半透明同色 + 描边加粗
      }
      if (tmode) {
        var tr0 = drawings._textRect(chart, it);
        drag.scale0 = drawings.textScale(it);              // 本次拖拽的基准倍数（不累乘）
        drag.anchor = { x: tr0.x, y: tr0.y };              // 定点：文字框左上角
        drag.diag = { x: tr0.w, y: tr0.h };                // 起始对角线（右下角 − 左上角）
      }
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
    /* 回退待选态（G161）：这一格只做一件事 —— 让竖线吸附到指针最近的那一根 K 线。
     * 下面那一整套十字光标 / 磁吸 / 命中 / 拖动分支一概不进：回退态的鼠标只有一个含义
     * （挑一根），两种光标叠在一起只会让人猜自己在干什么。 */
    if (rewindOn) {
      chart.mouse = null;
      chart.rewindIdx = inside ? rewindTargetAt(p.x) : null;
      hoverOverlay = null; drawings.hoverId = null; state.snap = null;
      updateLegend();
      requestRender();
      return;
    }
    /* 光标横向吸附：**仅在未拖动时生效** —— 十字光标 x 对齐最近K线的中央竖轴
     * （最小步进 = 一根K线宽），游标不会落在K线之间的空隙；纵向 y 始终自由。
     *
     * ⚠ 拖动期间刻意不吸附（2026-09-20 手感修复）：吸附的最小步进是一整根 K 线
     *   （实测 5 分钟周期 cw≈7.4px），拖动时光标会「每 7.4px 才跳一格、中间完全静止」，
     *   手上就是一卡一卡的顿挫。拖动是鼠标的直接延伸，必须逐像素连续跟随。
     * 2026-09-20 晚：松手也不再吸附回 K 线中心（用户要求二次交互完全自由），
     *   早先的「松手吸附 + 金色提示线」机制已整体删除；拖动中与松手后的锚点
     *   都可以落在两根K线之间。松手后 drag 清空，十字光标恢复横向吸附。
     * 2026-11-15（G120）：**唯一例外是蘑菇箭头** —— 用户要求「箭头二次交互仍然保持
     *   横轴磁吸」。箭头是单点图标，压在哪根 K 线上就是它指着哪根，横轴必须对齐，
     *   跳格带来的顿挫在这里是预期手感（它的语义就是「一格一根 K 线」）。
     *   其余图形（线段 / 测量 / 斐波 / 矩形 / 文字）仍按上面那条规矩自由拖动。 */
    var mx = p.x;
    /* 正在二次交互一枚蘑菇箭头时（拖锚点手柄 / 拖箭身），下面那段拖动分支的
     * 横轴是**硬吸附**的（arrowSnapIndex，整根 K 线跳格）。光标必须跟着落到同一根
     * K 线中心，否则「箭头踩着格子、光标浮在格子之间」，看着就像根本没吸上。 */
    var arrowDrag = !!(drag && drag.arrow && (drag.mode === 'handle' || drag.mode === 'body'));
    var snapX = arrowDrag || (!drag && state.snapCursor);
    if (inside && snapX) {
      var pl0 = chart.plot;
      if (p.x >= pl0.x && p.x <= pl0.x + pl0.w) {
        mx = chart.x(arrowDrag ? arrowSnapIndex(p.x) : Math.round(chart.idxAt(p.x)));
      }
    }
    /* MACD 副图区（G155 / G221）：这一格只做两件事 —— 平移屏幕、看读数。
     * 悬停不再去 hitTest 主图的画线 / 挂单（副图里的 y 换算不出主图价格），
     * 画线预览也走不到这里；十字光标的右轴读数由 chart._crosshair 按区域切换。 */
    var inMacdPaneNow = (typeof chart.inMacdPane === 'function') && chart.inMacdPane(p.x, p.y);
    chart.mouse = inside ? { x: mx, y: p.y } : null;
    updateLegend();

    /* ---------- 框选删除（G104）：拖动中的选择框 ----------
     * 只更新框的两个角，**别的一概不做** —— 不平移、不磁吸、不命中、不碰 pending；
     * 删除动作一律留到 mouseup（onUp 的 boxSel 分支），拖动过程零副作用，
     * 于是「拖到一半反悔」仍有退路：把鼠标拖回起点附近再松开，框小于阈值即按点击处理、什么都不删。
     * 终点同样钳在主图区域内：拖到画布外时框贴着主图边缘停住，
     * 不会因为坐标跑到价格轴/副图上而让「框」和「实际判定范围」对不上。 */
    if (drag && drag.mode === 'boxSel') {
      var plBx = chart.plot;
      drag.x1 = clamp(p.x, plBx.x, plBx.x + plBx.w);
      drag.y1 = clamp(p.y, plBx.y, plBx.y + plBx.h);
      state.snap = null;
      requestRender();
      return;
    }

    // 弱磁吸：画图工具激活 或 正在拖动图形/挂单线（二次编辑）时，
    // 光标价格轻微吸附到该 K 线 开/收/低/高 价（阈值内，不强制对齐）
    state.snap = null;
    /* 二次交互 = 已经画好的图形再拖一次。**白名单必须与 onDown 里真正派生的
     * drag.mode 一一对应** —— 漏一个，那一类图形就整类失去磁吸。
     * 矩形正是这样丢的（2026-11-15 修）：rectMove / rectSide / rectCorner 三条
     * 路径都是「选中后拖」，当时只有 handle / body / overlay 在册，于是矩形的整体
     * 拖动与四角缩放全程 state.snap = null；而下面那些分支又老老实实读 state.snap，
     * 读到的永远是 null，表现就是「矩形怎么拖都不吸」。
     * pan / axisY / boxSel / textScale 不在此列：前三个不编辑图形；文字缩放是纯几何
     * 缩放，吸到 K 线价位只会让框抖（onDown 里已写明它不读 snap）。 */
    var editDrag = drag && (drag.mode === 'handle' || drag.mode === 'body' || drag.mode === 'overlay' ||
      drag.mode === 'rectMove' || drag.mode === 'rectSide' || drag.mode === 'rectCorner');
    if (inside && (state.tool !== 'select' || editDrag)) {
      var sn0 = snapPriceAt(p.x, p.y);
      if (sn0) {
        state.snap = sn0;
        chart.mouse = { x: mx, y: sn0.y };   // 十字光标也轻微吸附，提供视觉反馈
      }
    }

    // 画线预览：跟随鼠标（MACD 副图里不给预览 —— 那里的 y 换算不出有效价格）
    if (pending && !inMacdPaneNow) {
      var curP = chart.priceAt(p.y);
      if (state.snap) curP = state.snap.p;
      if (shiftHeld && pending.pts.length >= 1 && isHorizType(pending.type)) curP = pending.pts[0].p;
      pending.cur = { i: Math.round(chart.idxAt(p.x)), p: curP };   // 预览同样对齐K线中央竖轴
      requestRender();
      return;
    }

    if (!drag) {
      if (inMacdPaneNow) {
        /* 副图里既不悬停画线、也不给移动光标 —— 它不承接任何主图编辑 */
        hoverOverlay = null;
        drawings.hoverId = null;
        canvas.style.cursor = 'default';
        requestRender();
        return;
      }
      if (inside && state.tool === 'select') {
        // 价格轴 / 挂单持仓线 / 画线 的光标反馈
        var onAxis = chart.hitAxisY(p.x);
        var oh = onAxis ? null : overlayHitTest(p.x, p.y);
        hoverOverlay = oh;
        var hh = oh ? null : drawings.hitTest(chart, p.x, p.y, 'L');
        drawings.hoverId = hh ? hh.id : null;
        /* ⚠ 光标语义必须按「命中的是什么图形」分开（2026-10-24 修）：
         * hitTest 里 body（整体）命中的编码同样是 -1，与矩形左上角 -1 撞车 ——
         * 旧版直接拿 -1 当「矩形左上角」判，于是**任何**画线的本体悬停都显示
         * nwse-resize（线段、文字、盈亏工具上到处是斜向箭头），反倒把真正能拖的
         * 缩放手柄淹没了。现在矩形专属的三种箭头先查出图形类型再判，其余一律 move。 */
        var hType = hh ? (drawings.getById(hh.id) || {}).type : null;
        var isRectHit = hType === 'rect';
        var isPnlHit = hType === 'longpnl' || hType === 'shortpnl';
        /* 锁定的画线不给「可拖」光标（2026-11-01）：形状类光标一律退回默认箭头，
         * 鼠标扫过时一眼就知道这条动不了（但点得中 —— 能选中才有办法解锁）。 */
        var hLocked = !!(hh && drawings.isLocked(hh.id));
        if (onAxis) canvas.style.cursor = 'ns-resize';
        else if (hLocked) canvas.style.cursor = 'default';
        else if (hh && isRectHit && hh.handle === -5) canvas.style.cursor = 'ew-resize';   // 矩形左右拉伸区
        /* 盈亏工具右边界拉伸柄（G182）：左右双向光标 —— 与矩形左右拉伸同一套语义 */
        else if (hh && isPnlHit && hh.handle === drawings.PNL_EDGE_HANDLE) canvas.style.cursor = 'ew-resize';
        /* 矩形四角缩放：左上/右下 = 斜向光标，右上/左下 = 另一斜向（与左右拉伸区分） */
        else if (hh && isRectHit && (hh.handle === -1 || hh.handle === -3)) canvas.style.cursor = 'nwse-resize';
        else if (hh && isRectHit && (hh.handle === -2 || hh.handle === -4)) canvas.style.cursor = 'nesw-resize';
        /* 文字框右下角缩放柄：与矩形右下角同一个斜向光标（一眼知道「这是拖大小的」） */
        else if (hh && hh.handle === drawings.TEXT_SCALE_HANDLE) canvas.style.cursor = 'nwse-resize';
        /* 其余命中（含已选中矩形的整块拖动区 -6、所有图形的本体）统一为 move */
        else canvas.style.cursor = (oh || hh) ? (oh ? 'ns-resize' : 'move') : 'default';
        /* 框选模式（G104）：CAPS 按住时左键一律是框选，光标统一成十字 ——
         * 否则悬停到某条画线上还会给 move / 缩放箭头，让人以为这一下是拖它。 */
        if (capsHeld) canvas.style.cursor = 'crosshair';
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
        /* 路径（G200）：handle 的语义是**顶点在 d.pts 里的小标**（不再只有 0/1/2），
         * 拖哪个拐点就只改哪个点，其余顶点一根像素都不动。 */
        var pt = (dh.type === 'path' && dh.pts && drag.handle >= 0)
          ? dh.pts[drag.handle]
          : (drag.handle === 0 ? dh.p1 : (drag.handle === 1 ? dh.p2 : dh.p3));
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
             * 现在连松手吸附也一并撤销，锚点落在哪就是哪，只受 7px 弱磁吸影响。
             * 2026-11-15（G120）：**蘑菇箭头除外** —— 它的横轴是硬吸附
             * （arrowSnapIndex，落到最近一根 K 线的中央竖轴），理由见该函数。 */
            pt.i = isArrowType(dh.type) ? arrowSnapIndex(p.x) : chart.idxAt(p.x);
            syncAnchorBi(pt);                      // 索引变更后同步规范坐标（周期无关）
            /* Shift 水平约束：线段/趋势线拖端点时，把「被拖端」的价格对齐「静止端」，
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
    } else if (drag.mode === 'pnlEdge') {
      /* 盈亏工具：右边界**水平拉伸**（G182，2026-11-30）
       * ------------------------------------------------------------------
       * 用户原话：「请在盈亏比工具当前指定的位置新增一个可左右拖拽的拉伸控件……
       *   仅沿水平方向拉伸或调整区域位置，保持上下界数值不变，不影响纵向刻度、
       *   已有数据和相关计算逻辑。」
       *
       * 只做一件事：把右边界索引改写为「起点像素 + 指针水平位移」反算出的索引。
       *   · **p 一个都不写** —— 止盈价 / 止损价（上下界数值）恒定，于是
       *     盈亏比 pnlRatio、右轴刻度、离场判定 pnlExit 的价位判断全都不受影响；
       *   · 纵向位移**完全忽略** —— 拖歪了也不会改变矩形的上下宽度；
       *   · 增量模型（同 G174 的矩形左右拉伸）：按下时记下边界的像素位置，之后
       *     edgePx = 起点 + 指针位移。两者差的就是抓取偏移 —— 用户点在方头内侧几像素处，
       *     旧式「把边界拽到光标上」会瞬移那几像素，增量模型则严格跟着手走。
       *   · 边界：右侧最多到数据最后一根（再往右没有 K 线可算离场），
       *     左侧至少留 gapI 根（与左边界重合时矩形退化、也算不出盈亏）；
       *     在索引空间直接钳，不在像素里换算回来，免得带出 1e-15 级浮点尾巴。 */
      var dpe = drawings.getById(drag.id);
      if (dpe && dpe.p1 && dpe.p2) {
        var edgePxE = drag.edgePx + (p.x - drag.start.x);
        var loE = dpe.p1.i + drag.gapI;
        var hiE = Math.max(loE, state.data.length - 1);
        var tiE = chart.idxAt(edgePxE);
        if (!(tiE > loE)) tiE = loE;
        if (tiE > hiE) tiE = hiE;
        dpe.p2.i = tiE;
        if (dpe.p3) dpe.p3.i = tiE;
        var biE = anchorBaseIndex(tiE);          // 周期无关坐标同步（切周期后复盘位置仍成立）
        dpe.p2.bi = biE;
        if (dpe.p3) dpe.p3.bi = biE;
      }
    } else if (drag.mode === 'textScale') {
      /* 文字框缩放：围绕**左上角定点**的等比缩放（拖右下角，左上角不动）。
       *   ① 把光标位移投影到起始对角线方向 → t（新对角线 ÷ 原对角线）；
       *   ② 倍数 = 按下时的倍数 × t —— 每次拖拽都从 drag.scale0 重算，绝不累乘，
       *      所以来回拖多少次都不会漂；t 为负（拖过定点另一侧）时被钳到下限，不镜像；
       *   ③ 左上角必须钉住：文字框以锚点「左侧垂直中线」定位，倍数写完框会以中线
       *      为中心上下同时长，故按新高度反算锚点价格，把左上角摁回原处。
       * 用「投影到对角线」而不是「只看水平 / 只看垂直」：斜着甩、只往一个方向拖，
       * 都能得到连续单调的缩放，不会因为某一轴位移为 0 就把倍数算成 0。 */
      var dts = drawings.getById(drag.id);
      if (dts && dts.type === 'text') {
        var vx = drag.diag.x, vy = drag.diag.y;
        var dl2 = vx * vx + vy * vy;
        if (dl2 > 0) {
          var ux = p.x - drag.anchor.x, uy = p.y - drag.anchor.y;
          var tt = (ux * vx + uy * vy) / dl2;
          drawings.setTextScale(dts, drag.scale0 * tt);              // 内部钳进 [MIN, MAX]
          var nr0 = drawings._textRect(chart, dts);                  // 换倍数后的新高度
          dts.p1.p = chart.priceAt(drag.anchor.y + nr0.h / 2);       // 左上角钉回原处
        }
      }
    } else if (drag.mode === 'body') {
      var db = drawings.getById(drag.id);
      if (db) {
        if (isPnlType(db.type)) {
          /* 盈亏工具：开仓/左边界固定，禁止整体平移（只能调整右边界） */
        } else if (isArrowType(db.type)) {
          /* 箭头是单点标记（图形整体以 p1 为中心）：拖动箭身时直接把箭头中心绑定到光标上，
           * 忽略抓取点偏移，箭头中心与十字光标逐帧重合、零滞后不错位。
           * 横轴（G120，2026-11-15 用户要求）：**硬吸附到最近一根 K 线的中央竖轴**
           *   —— 箭头指着哪根 K 线就是它全部语义，落在两根 K 线之间等于指着空气；
           *   与首次落点（drawPointAt 的 Math.round）同一口径，见 arrowSnapIndex。
           * 纵轴：取光标所在价位（7px 内弱磁吸 OHLC，超出自由）。 */
          db.p1.i = arrowSnapIndex(p.x);
          db.p1.p = state.snap ? state.snap.p : chart.priceAt(p.y);
          syncAnchorBi(db.p1);                 // 索引变更后同步规范坐标（周期无关）
        } else if (db.type === 'path' && db.pts && drag.orig.pts) {
          /* 路径整体平移（G200，2026-12-13）：**每一个顶点同一位移**，
           * 段数、拐角、长度比例原样保持。顶点逐个写、逐个同步规范坐标 bi，
           * 于是「拖完整条路径再切周期」也不会散架（换算与线段同一套）。 */
          var qdi = chart.idxAt(p.x) - chart.idxAt(drag.start.x);
          var qdp = chart.priceAt(state.snap ? state.snap.y : p.y) - chart.priceAt(drag.start.y);
          for (var qk = 0; qk < db.pts.length; qk++) {
            var qo = drag.orig.pts[qk];
            if (!qo) continue;
            db.pts[qk].i = qo.i + qdi;
            db.pts[qk].p = qo.p + qdp;
            syncAnchorBi(db.pts[qk]);
          }
          db.p1 = db.pts[0];
          db.p2 = db.pts[db.pts.length - 1];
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
         * 否则边界互相越过会导致「抓的那条边」跳变。
         * ★ 2026-11-30（G174）修复：判据必须是**几何左右**，不能是「离 p1 近不近」——
         *   p1 只是第一个落下的锚点。从右下往左上画出来的矩形，p1 就是**右边**那条边；
         *   旧版这时抓右边会被判成「抓左边」，随后又照着「抓左就写 p1」去赋值，
         *   于是把 p1（真正的右边缘）按最小宽度钳到左边界再加一根的位置
         *   ⇒ 一按下右边缘就整条跳到左边缘、矩形塌成一条竖线（用户报的错位）。
         *   现在同时记下「被抓那条竖边落在哪个锚点上」（grabIsP1），赋值只写它。 */
        if (drag.grabLeft == null) {
          var xL0 = chart.x(o1.i), xR0 = chart.x(o2.i);
          var p1IsLeft = xL0 <= xR0;
          /* ★ G202（2026-12-16）：零宽矩形（画成一条竖线，两锚点索引相同）——
           *   左右边重合，按下位置分不出抓的是哪条边；旧版恒判「左边界」，
           *   向右拖永远撞上「最小宽度 = 起始宽度 = 0」那道钳制 ⇒ 原地不动
           *   （用户报的「画成竖线后无法水平拉开」）。
           *   零宽时改由**拖动方向**定侧：向右拖＝拉右边界、向左拖＝拉左边界，对边不动。 */
          var zeroW0 = Math.abs(o2.i - o1.i) < 1e-9;
          if (zeroW0) {
            drag.grabLeft = (p.x < drag.start.x);
          } else {
            drag.grabLeft = Math.abs(drag.start.x - Math.min(xL0, xR0)) <=
                            Math.abs(drag.start.x - Math.max(xL0, xR0));
          }
          drag.grabIsP1 = (drag.grabLeft === p1IsLeft);       // 被抓竖边的锚点归属
          /* 最小间距：1 根 K 线；但**绝不比矩形的起始宽度更宽** ——
           * 窄矩形（起始宽度已不足 1 根）若还按 1 根钳，第一次 mousemove 就会被
           * 反向撑开到 1 根、看着像「边缘凭空跳了一下」。
           * ★ G202：但**零宽**时必须是 1 —— 用 0 当间距会让钳制下限 = 对边自己，
           *   两个方向里总有一个被锁死（零宽矩形的原宽就是 0，谈不上「撑开」）。 */
          var spanI0 = Math.abs(o2.i - o1.i);
          drag.gapI = spanI0 < 1e-9 ? 1 : Math.min(1, spanI0);
        }
        if (drag.mode === 'rectMove') {
          var mdi = chart.idxAt(p.x) - chart.idxAt(drag.start.x);
          var mdp = chart.priceAt(state.snap ? state.snap.y : p.y) - chart.priceAt(drag.start.y);
          rb.p1.i = o1.i + mdi; rb.p2.i = o2.i + mdi;
          rb.p1.p = o1.p + mdp; rb.p2.p = o2.p + mdp;
          syncAnchorBi(rb.p1); syncAnchorBi(rb.p2);
        } else if (drag.mode === 'rectSide') {
          /* 左右拉伸：只更新被抓边界的索引，两端价格恒定（o1.p / o2.p 原样保留）。
           * ★ G174：**增量模型**，不是「把边缘拽到光标上」—— 按下时记下被抓边的像素位置，
           *   之后 edgePx = 起点 + 指针位移。两者差的就是**抓取偏移**：边线有 8px 宽的
           *   拉伸带，用户点到边线内侧 3px 处，旧版第一次 mousemove 会让边线瞬移 3px 到
           *   光标上；增量模型下边线严格跟着手的位移走，一像素都不跳。 */
          var startEdgePx = chart.x(drag.grabIsP1 ? o1.i : o2.i);
          var fixI5 = drag.grabIsP1 ? o2.i : o1.i;                 // 对边（固定侧）索引
          var fixPx5 = chart.x(fixI5);                             // 对边（固定侧）像素
          var edgePx = startEdgePx + (p.x - drag.start.x);
          /* 尺寸下限 + 定向钳制：被抓边与对边至少相距 drag.gapI 根 K 线，且只停在对边
           * 的己侧——拖过对边时停在对边内侧，不翻转、不缩成竖线。
           * ★ 触到下限时**在索引空间直接取 fixI ± gapI**（不在像素里再换回来）：
           *   下限是一个精确的索引值（1 根整），换算一圈会带出 1e-15 级的浮点尾巴，
           *   断言「正好 1 根」的用例会红。 */
          var tx;
          if (drag.grabLeft ? edgePx > fixPx5 - drag.gapI * chart.cw
                            : edgePx < fixPx5 + drag.gapI * chart.cw) {
            tx = drag.grabLeft ? fixI5 - drag.gapI : fixI5 + drag.gapI;
          } else {
            tx = chart.idxAt(edgePx);      // x() 与 idxAt() 互为逆运算：不产生漂移
          }
          /* 固定侧原样写回（索引 + 价格），被抓侧只换索引 ——
           * 写哪个锚点由 grabIsP1 决定，与「p1 是不是左边」彻底解耦。 */
          if (drag.grabIsP1) {
            rb.p1.i = tx; rb.p1.p = o1.p; syncAnchorBi(rb.p1);
            rb.p2.i = o2.i; rb.p2.p = o2.p;
          } else {
            rb.p2.i = tx; rb.p2.p = o2.p; syncAnchorBi(rb.p2);
            rb.p1.i = o1.i; rb.p1.p = o1.p;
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
            /* ★ G202：零宽矩形（竖线）左右边重合，角点手柄的左右侧同样按拖动方向定 ——
             *   向右拖＝右边界展开、向左拖＝左边界展开，否则拖右角往右也会被钳回左边。 */
            if (Math.abs(o2.i - o1.i) < 1e-9) isLeft = (p.x < drag.start.x);
            drag.idxIsP1 = isLeft ? leftIsP1 : !leftIsP1;   // 索引跟随光标的锚点
            drag.prcIsP1 = isTop ? topIsP1 : !topIsP1;      // 价格跟随光标的锚点
            drag.idxLeft = isLeft;                          // 被拖边在对角的哪一侧（钳制定向用）
            drag.prcTop = isTop;
          }
          var fixI = drag.idxIsP1 ? o2.i : o1.i;            // 对角锚点：索引固定
          var fixP = drag.prcIsP1 ? o2.p : o1.p;            // 对角锚点：价格固定
          /* 尺寸下限 + 定向钳制：宽度 ≥ drag.gapI 根 K 线（默认 1 根，窄矩形不撑开）、
           * 高度 ≥ 4px，且被拖边只停在对角的**己侧**——光标即使甩到对角另一边也不会
           * 翻转矩形、更不会缩成线/点。
           * ⚠ 方向必须来自被抓角的方位（drag.idxLeft / drag.prcTop），不能看光标
           * 在对角哪一侧——否则甩过对角的瞬间钳制方向反转，矩形会翻转。 */
          var cix = chart.idxAt(p.x);
          if (drag.idxLeft ? cix > fixI - drag.gapI : cix < fixI + drag.gapI) {
            cix = drag.idxLeft ? fixI - drag.gapI : fixI + drag.gapI;
          }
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
      // 磁吸：拖动挂单 / 止盈止损 / 均价线时同样吸附到最近 OHLC
      // 持仓三条线按**合并组**操作（2026-10-04）：改 SL / TP 作用于组内全部订单
      var price = state.snap ? state.snap.p : chart.priceAt(p.y);
      if (price > 0) {
        if (drag.hit.kind === 'order') engine.modifyOrder(drag.hit.id, { price: price });
        else if (drag.hit.part === 'sl') engine.modifyPosition(drag.hit.id, { sl: price });
        /* G187：拖的是**第几条**止盈线就改第几条 —— 不能走 modifyPosition，
         * 那条路写的是第一档，拖第 2/3 条时会把第一条挪走（图上看着没动、实际改错档）。 */
        else if (drag.hit.part === 'tp') engine.setTierPrice(drag.hit.gid, drag.hit.tier == null ? 0 : drag.hit.tier, price);
        else if (drag.hit.part === 'entry') {
          // 拖均价线：不立即生效，先记录预览价；超过阈值才算有意拖动
          if (Math.abs(p.y - drag.startY) > 4) drag.moved = true;
          drag.price = price;
        }
      }
    }
    requestRender();
  }

  function onUp(e) {
    /* 拉伸柄的高亮在任何 return 之前就要撤掉 —— 下面好几条分支会提前返回，
     * 放在末尾会留下「松手了柄还亮着」的残影（G182）。 */
    drawings.pnlEdgeActive = false;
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

    /* ---------- 框选删除（G104）：删除只在这一处、只发生一次 ----------
     * 顺序说明（每一句都有用）：
     *   ① 先取框、先把 drag 清空 —— 本帧就要把选择框擦掉，不能等到函数末尾；
     *   ② 框的宽高**都**小于 BOX_MIN → 视为「点了一下」，直接返回（不删、不报）；
     *   ③ drawings.boxDelete 只做几何判定，锁定项单独计数、不进 ids；
     *   ④ removeIds 负责真删 + 清掉指向已删项的 selectedId；
     *   ⑤ 提示语区分三种结果：删了 N 条 / 只碰到锁定项 / 框里干干净净。
     * 这里**不做任何"框选后自动改工具或选中态"的动作** —— 与「清空」按钮同一手感：
     * 删完留在原来那个工具上，用户继续下一步。 */
    if (drag.mode === 'boxSel') {
      var rBox = boxRect();
      drag = null;
      state.snap = null;
      requestRender();
      if (!rBox) return;
      /* 兜底：拖动途中按 Tab 把画线层藏了（正常情况下 toggleDrawingsVisible 已经把拖拽终止，
       * 走不到这里）—— 隐藏态一律不删，绝不盲删。 */
      if (drawings.hidden) return;
      if ((rBox.x1 - rBox.x0) < BOX_MIN && (rBox.y1 - rBox.y0) < BOX_MIN) return;   // 只点了一下
      var resBox = drawings.boxDelete(chart, rBox, 'L');
      var nBox = drawings.removeIds(resBox.ids);
      requestRender();
      if (nBox) {
        toast('已删除 ' + nBox + ' 条画线' + (resBox.locked ? '（' + resBox.locked + ' 条已锁定，保留）' : ''), 'ok');
      } else if (resBox.locked) {
        toast(resBox.locked + ' 条画线已锁定，需先右键「解除锁定」再删除');
      } else {
        toast('框选范围内没有画线');
      }
      return;
    }
    if (drag.mode === 'overlay') {
      // 松手：若拖的是均价线，按拖动方向决定设置止盈还是止损（**整组生效**，2026-10-04）
      if (drag.hit.kind === 'position' && drag.hit.part === 'entry' && drag.moved && drag.price > 0) {
        var gs = engine.positionGroups();
        var pos = null;
        for (var pi = 0; pi < gs.length; pi++) { if (gs[pi].id === drag.hit.gid) { pos = gs[pi]; break; } }
        if (pos) {
          var isTP = (pos.side === 'buy') === (drag.price > pos.avgEntry);
          if (isTP) {
            /* G187（2026-12-01）：止盈改成「N 条止盈线」——
             * 该组**已经建过**止盈线、且按现有各档数量扣下来**还剩底仓**，这次拖动就是新建下一条
             * （第 2、3、4 条）；否则视为修改第一条的价格。
             * ★ 「建过几条」认 engine.tpTierSeq（只增不复用），不看当前还挂着几条：
             *   第一条触发后会被移除，只看数组会把它当成「还没建过」，
             *   第二条默认口径就从「全部剩余」退回「1 手」了（真机测出来的坑）。 */
            var seqTier = (engine.tpTierSeq && engine.tpTierSeq[pos.id]) || 0;
            var left = tpRemainAfterTiers(pos);
            var hasTier = !!(pos.tps && pos.tps.length);
            if (seqTier > 0 && left > 1e-9 && (hasTier ? pos.tps.length : 0) < 4) {
              var ar = engine.addTpTier(pos.id, drag.price);
              if (!ar.ok) { toast(ar.msg, 'err'); }
              else {
                toast('已添加止盈线 ' + (ar.idx + 1) + ' · ' + ptsTxt(drag.price, pos.avgEntry) +
                  '（右键该线可设平仓数量）', 'ok');
              }
            } else {
              if (seqTier > 0 && left <= 1e-9) {
                toast('底仓已全部安排给现有止盈线，再拖＝改第一条的价格', 'err');
              }
              engine.modifyPosition(pos.members[0].id, { tp: drag.price });
              toast('已设置止盈 ' + ptsTxt(drag.price, pos.avgEntry) +
                (pos.members.length > 1 ? '（合并 ' + pos.members.length + ' 笔）' : ''), 'ok');
            }
          } else {
            /* 提示语同样只报点数（与图上标签一个口径，2026-10-19）；
             * 2026-11-22 起不再带「点」字，纯数字 */
            engine.modifyPosition(pos.members[0].id, { sl: drag.price });
            toast('已设置止损 ' + ptsTxt(drag.price, pos.avgEntry) +
              (pos.members.length > 1 ? '（合并 ' + pos.members.length + ' 笔）' : ''), 'ok');
          }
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

  /* ---- 多档止盈的派生计算（G187，2026-12-01）----
   * 引擎只存「档位 + 数量」，这两件事在 UI 侧现算：
   *   ① tierQtyOf：某一档实际会平多少 —— **规则必须与 js/trading.js 的 _tierQty 逐字一致**，
   *      否则「还能不能拖出下一条」的判断会和真实触发对不上（一个说还有底仓、一个已经平完）。
   *   ② tpRemainAfterTiers：按现有各档数量模拟扣减，还剩多少底仓。
   *      剩余 > 0 才允许从入场线再拖一条出来。 */
  function tierQtyOf(t, remain) {
    var q = (t && t.qty != null && t.qty > 0) ? t.qty : ((t && t.def === 'rest') ? remain : 1);
    if (q > remain) q = remain;
    return Math.round(q * 1e6) / 1e6;
  }
  function tpRemainAfterTiers(g) {
    var remain = g.qty, list = (g && g.tps) || [];
    for (var i = 0; i < list.length; i++) {
      var q = tierQtyOf(list[i], remain);
      remain = Math.round((remain - q) * 1e6) / 1e6;
      if (remain <= 1e-9) return 0;
    }
    return remain;
  }
  /* 手数文本：去掉浮点尾巴与多余 0（1.00 → "1"、0.30 → "0.3"） */
  function qtyTxt(q) {
    if (q == null || !isFinite(q)) return '0';
    var v = Math.round(q * 100) / 100;
    var s = String(v);
    return s.indexOf('.') < 0 ? s : s.replace(/0+$/, '').replace(/\.$/, '');
  }

  /* ---- 双击止盈线：只删被点中的那一条（G192，2026-12-02）----
   * 用户需求：「拖拽设置止盈线后，双击某条止盈线时仅取消并移除该条止盈线，不影响其他止盈线」。
   * 口径：
   *   · 只认止盈线（part='tp'）。入场线 / 止损线 / 挂单线的双击行为一概不变 ——
   *     入场线双击仍落到画线层（文字编辑 / 斐波那契面板），止损本来就没有双击动作；
   *   · 删的是**被点中的那一条**：定位用命中带回的 tier 序号，与右键设数量同源。
   *     ★ 绝不能走 modifyPosition({ tp: 0 }) —— 那条路写的是「第一档」，
   *       双击第 3 条会把第 1 条清掉（G187 已经踩过一次同款坑）；
   *   · 组内其余档位一条不动：价位 / 手数 / 已触发标记全保留，仍按由近及远依次触发；
   *   · 删光最后一条 ⇒ 这一组不再有止盈线（引擎把 members[].tp 镜像成 null），
   *     **不等于平仓**：持仓、止损、权益都不动，只是不再自动止盈；
   *   · 越界 / 档位已不存在（例如数量面板开着时那条线刚好被触发掉）→ 不动作，只提示。
   * ★ 没有二次确认：双击是刻意动作，且删掉后可重新从入场线拖一条出来。
   * ★ 与「双击价格轴复位」「回退待选态下双击不弹编辑器」都不冲突（那两条各自先 return）。 */

  /* 删一组里的第 idx 条。返回是否真的删掉了（false = 线已不在，调用方不必再重绘） */
  function removeTpLine(gid, tierIdx) {
    var list = (engine.tpTiers && engine.tpTiers[gid]) || null;
    if (!list || !list.length) { toast('该止盈线已不存在', 'err'); return false; }
    var idx = (tierIdx == null) ? 0 : tierIdx;
    if (!(idx >= 0) || idx >= list.length || !(list[idx] && list[idx].price > 0)) {
      toast('该止盈线已不存在', 'err'); return false;
    }
    var price = list[idx].price;
    if (!engine.removeTier(gid, idx)) { toast('该止盈线已不存在', 'err'); return false; }
    /* 命中的那条已经没了：悬停高亮 / 吸附标记 / 右键菜单三样都要跟着收掉，
     * 否则鼠标还停在原处时会看到「一条不存在的线」被高亮。 */
    hoverOverlay = null; state.snap = null;
    closeCtxMenu();
    updateLegend();
    requestRender();
    var left = (engine.tpTiers[gid] || []).length;
    toast('已移除止盈线 ' + trimNum(price) +
      (left ? '（还剩 ' + left + ' 条）' : '（这组已无止盈线）'), 'ok');
    return true;
  }
  /* 命中结构 → 删这一条（双击入口专用） */
  function removeTpLineAt(hit) {
    if (!hit || hit.kind !== 'position' || hit.part !== 'tp') return false;
    return removeTpLine(hit.gid, hit.tier == null ? 0 : hit.tier);
  }

  /* ---- 挂单 / 持仓线命中 ----
   * 持仓部分按**合并组**判定（2026-10-04）：同方向多笔持仓只画一条均价线，
   * 命中也只认组级的均价 / 止损 / 各条止盈线，返回 gid 供整组操作。
   * ★ G187（2026-12-01）：止盈从一条变成 N 条 —— 命中最先撞上的那一条，
   *   并带回 tier（档位序号），右键设置平仓数量时要靠它定位。 */
  function overlayHitTest(x, y) {
    if (!engine || !state.data.length) return null;
    var pl = chart.plot;
    if (x < pl.x || x > pl.x + pl.w) return null;
    var tol = 5, i;
    var pend = engine.pendingOrders();
    for (i = 0; i < pend.length; i++) {
      if (Math.abs(chart.y(pend[i].price) - y) <= tol) return { kind: 'order', id: pend[i].id, part: 'price' };
    }
    var gs = engine.positionGroups();
    for (i = 0; i < gs.length; i++) {
      var g = gs[i];
      if (g.avgEntry > 0 && Math.abs(chart.y(g.avgEntry) - y) <= tol) {
        return { kind: 'position', gid: g.id, id: g.members[0].id, part: 'entry' };
      }
      if (g.sl > 0 && Math.abs(chart.y(g.sl) - y) <= tol) {
        return { kind: 'position', gid: g.id, id: g.members[0].id, part: 'sl' };
      }
      if (g.tps && g.tps.length) {
        for (var ti = 0; ti < g.tps.length; ti++) {
          if (!(g.tps[ti].price > 0)) continue;
          if (Math.abs(chart.y(g.tps[ti].price) - y) <= tol) {
            return { kind: 'position', gid: g.id, id: g.members[0].id, part: 'tp', tier: ti };
          }
        }
      } else if (g.tp > 0 && Math.abs(chart.y(g.tp) - y) <= tol) {
        return { kind: 'position', gid: g.id, id: g.members[0].id, part: 'tp', tier: 0 };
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
    /* 裁剪到价格区（G155 / G221）：MACD 副图打开后 plot 里多出一块副图，
     * 挂单 / 持仓线是按价格算 y 的，越出主图范围的部分不该画到副图上。
     * 没有副图时 pp 就是 pl 本身，行为与从前逐像素一致。 */
    ctx.rect(pp.x, pp.y, pp.w, pp.h);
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

    // 持仓 —— **按合并组绘制**（2026-10-04）：
    // 同方向的多笔持仓只画一条**手数加权均价线** + 一条 SL + 一条 TP，
    // 不再逐笔各画一套；组内每笔的成交位置仍用小箭头标在均价线下方，
    // 便于回看「这一组是几笔加仓凑出来的」。
    var cur = engine.price();
    engine.positionGroups().forEach(function (g) {
      var hot = drag && drag.mode === 'overlay' && drag.hit.kind === 'position' && drag.hit.gid === g.id;
      /* 浮动盈亏同样按点数显示（2026-11-22）：与历史列表 / 收藏夹共用 ptsOfTrade()，
       * 基准恒为组合并后的均价 —— 与下面止损 / 止盈标注的「N 点」同一个尺子。 */
      var flTxt = ptsSignedTxt(ptsOfTrade(g.avgEntry, cur, g.side));
      var nTxt = g.members.length > 1 ? '合并' + g.members.length + '笔 ' : '';
      var base = (g.side === 'buy' ? '多 ' : '空 ') + nTxt + trimNum(g.qty) + ' @' + fmt(g.avgEntry) + '均价';
      // 悬停均价线时提示可拖动设置止盈止损
      var hov = hoverOverlay && hoverOverlay.kind === 'position' && hoverOverlay.gid === g.id && hoverOverlay.part === 'entry';
      line(g.avgEntry, '#4c8dff', false, base + (flTxt ? '  ' + flTxt : '') + (hov ? '  ↕拖动设止盈/止损' : ''), hot && drag.hit.part === 'entry');
      /* 止损 / 止盈只标「离均价多少点」，不标价格（2026-10-19 需求）。
       * 拖动这两条线时 engine 会即时改写组级 sl / tp，所以点数逐帧跟着变。
       * 2026-11-22（用户：「不要加上点，就写变动的数字…左侧栏也只写数字」）：
       * 左侧栏的标签**只剩裸数字** —— 「止损 / 止盈」四个字与「点」一并去掉，
       * 止损认红色虚线、止盈认紫色虚线，靠颜色区分，标签本身不再带任何文字。 */
      if (g.sl > 0) line(g.sl, '#fa541c', true, ptsTxt(g.sl, g.avgEntry), hot && drag.hit.part === 'sl');
      /* 止盈线（G187，2026-12-01）：一条或多条。
       * 标签口径：只有一条且没设过数量 → 仍是裸点数（2026-11-22 的约定一个字不动）；
       * 多条、或这一档设过数量 → 点数额外带上「×N」，否则用户看不出这条线会平多少。 */
      var tpList = (g.tps && g.tps.length) ? g.tps : (g.tp > 0 ? [{ price: g.tp, qty: null, def: 'one' }] : null);
      if (tpList) {
        var remainSim = g.qty;
        for (var ti = 0; ti < tpList.length; ti++) {
          var tt = tpList[ti];
          if (!(tt.price > 0)) continue;
          var qSim = tierQtyOf(tt, remainSim);
          remainSim = Math.round((remainSim - qSim) * 1e6) / 1e6;
          var lab = ptsTxt(tt.price, g.avgEntry);
          if (tpList.length > 1 || tt.qty != null) lab += ' ×' + qtyTxt(qSim);
          line(tt.price, '#a855f7', true, lab,
            hot && drag.hit.part === 'tp' && ((drag.hit.tier == null ? 0 : drag.hit.tier) === ti));
        }
      }

      // 拖均价线的实时预览：按拖到均价线的哪一侧，显示将设置的止盈/止损（同样只给裸数字）
      if (hot && drag.hit.part === 'entry' && drag.moved && drag.price > 0) {
        var isTP = (g.side === 'buy') === (drag.price > g.avgEntry);
        line(drag.price, isTP ? '#a855f7' : '#fa541c', true,
          ptsTxt(drag.price, g.avgEntry), true);
      }

      // 组内每笔的成交标记（小三角，叠在均价线上）
      for (var mi = 0; mi < g.members.length; mi++) {
        var mp = g.members[mi];
        var mx = c.x(mp.entryIdx), my = c.y(mp.entry);
        if (mx < pl.x - 10 || mx > pl.x + pl.w + 10) continue;
        ctx.fillStyle = g.side === 'buy' ? 'rgba(76,141,255,.55)' : 'rgba(168,85,247,.55)';
        ctx.beginPath();
        if (g.side === 'buy') { ctx.moveTo(mx, my + 3); ctx.lineTo(mx - 3.2, my + 9); ctx.lineTo(mx + 3.2, my + 9); }
        else { ctx.moveTo(mx, my - 3); ctx.lineTo(mx - 3.2, my - 9); ctx.lineTo(mx + 3.2, my - 9); }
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

  /* ---- 止损 / 止盈的「点数」（2026-10-19 需求）----
   * 口径：**1 点 = 1 个价格单位**（用户确认），所以点数就等于与开仓均价的价差本身：
   * 均价 7195.24、止损 6695.24 → 「止损 500点」。
   * 图上不再标止损 / 止盈的**价格** —— 价格右侧刻度本来就有，重复标一遍既占地方，
   * 又要在拖动时逐帧重算；真正有用的是「这一档离均价多少点」。
   * 基准恒为**合并组均价**：组级 SL/TP 只有一条，点数自然按均价算，组内各笔一致。
   * 精度跟价格走（d()），再经 trimNum 去掉末尾多余的 0 —— 500.00 显示成「500」。 */
  /* 点数口径（2026-11-04 收口）：**所有标的统一 1 点 = 1 个价格单位**，
   * 即点数就等于与基准价的价差本身，精度跟价格走（d()）。
   * 沿革：2026-10-20 曾为欧元美元（EURUSD）单独开过 pip 档（1 点 = 0.0001）；
   * 2026-11-04 该标的按用户要求彻底移除，pip 分支与单位表一并删掉 ——
   * 今后若再接外汇标的、需要 pip 显示，在这里重新引入单位表即可。 */
  function ptVal(price, base) {
    if (price == null || !(base > 0)) return null;
    var v = Math.abs(price - base);
    if (!isFinite(v)) return null;
    var k = Math.pow(10, d());
    return Math.round(v * k) / k;
  }
  function ptsTxt(price, base) {
    var v = ptVal(price, base);
    return v == null ? '--' : trimNum(v);
  }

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
      var rCol = replayTrade.pnl >= 0 ? MK.win : MK.loss;   // 连线/光晕：盈亏色
      var rLong = replayTrade.side === 'buy';
      var eCol = rLong ? MK.buy : MK.sell;                  // 进场箭头：开多=红▲、开空=绿▼
      var xCol = rLong ? MK.sell : MK.buy;                  // 平仓箭头：平多=绿▼、平空=红▲（固定方向色，不随盈亏变）
      /* 【G154 · 2026-11-25】只在**真正落在绘图区内**时才画这两个箭头。
       * 原来是 ±60px 的宽容区：入场点滑出左边缘一点点也算「可见」，而下面 arrowX 又会把
       * x 钳进 pl.x+7 —— 于是箭头被贴到绘图区最左边，**它所在的那根 K 线根本不是入场那一根**。
       * 用户点历史记录时看到的「入场点定位到别的分钟」，有不少就是这条假箭头。
       * 长跨度（一屏放不下）时入场点在视野外，此时宁可不画，也不画一个骗人的位置。 */
      var rv1 = rx1 >= pl.x && rx1 <= pl.x + pl.w;
      /* ★ G189（2026-12-01）分批离场：一次交易可能分 N 段出场（分批止盈），
       * 回看时从**同一个入场点**连出 N 条虚线，表达「这笔是怎么一段段减完的」。
       * 结算记录仍只有一条（见 _settlePosition），连线只是解读它的辅助。
       * 最后一段沿用原来的平仓箭头；中间各段用小圆点收尾 —— 不用箭头是怕
       * 短短几根 K 里挤进四五个三角，反而看不清哪条是哪条。 */
      var pts = [];
      if (replayTrade.segs && replayTrade.segs.length > 1) {
        for (var pi2 = 0; pi2 < replayTrade.segs.length; pi2++) {
          var sg2 = replayTrade.segs[pi2];
          pts.push({ x: c.x(sg2.idx), y: c.y(sg2.price), last: pi2 === replayTrade.segs.length - 1 });
        }
      } else {
        pts.push({ x: c.x(replayTrade.exitIdx), y: c.y(replayTrade.exit), last: true });
      }
      var anySegVis = false;
      for (var pj = 0; pj < pts.length; pj++) {
        if (pts[pj].x >= pl.x && pts[pj].x <= pl.x + pl.w) anySegVis = true;
      }
      if (rv1 || anySegVis) {
        ctx.save();
        for (var pk = 0; pk < pts.length; pk++) {
          var pt2 = pts[pk];
          var sdX = pt2.x - rx1, sdY = pt2.y - ry1, sLen = Math.sqrt(sdX * sdX + sdY * sdY);
          /* ① 底层柔光光晕：加粗的半透明描边，把整段路径衬出来（过短时省略避免糊成一团） */
          if (sLen > 10) {
            ctx.globalAlpha = 0.18;
            ctx.strokeStyle = rCol;
            ctx.lineWidth = 9;
            ctx.lineCap = 'round';
            ctx.setLineDash([]);
            ctx.beginPath();
            ctx.moveTo(rx1, ry1); ctx.lineTo(pt2.x, pt2.y);
            ctx.stroke();
          }
          /* ② 上层亮虚线：主体连线，高对比清晰可辨（线上不再添加任何箭头） */
          ctx.globalAlpha = 1;
          ctx.strokeStyle = rCol;
          ctx.lineWidth = 2.1;
          ctx.setLineDash([7, 5]);
          ctx.beginPath();
          ctx.moveTo(rx1, ry1); ctx.lineTo(pt2.x, pt2.y);
          ctx.stroke();
        }
        /* ③ 中间各段的收尾小圆点（只有分批离场才有；单段交易走不到这个分支） */
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        for (var pm = 0; pm < pts.length - 1; pm++) {
          if (pts[pm].x < pl.x || pts[pm].x > pl.x + pl.w) continue;
          ctx.fillStyle = rCol;
          ctx.beginPath();
          ctx.arc(pts[pm].x, pts[pm].y, 3.2, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
      /* ④ 进场箭头（无文字角标）：买入=红上箭头▲置于开仓K线下影线下方、卖出=绿下箭头▼置于上影线上方（整根K线之外） */
      if (rv1) {
        var b1 = state.data[replayTrade.entryIdx];
        var ax1 = arrowX(rx1, pl);
        var ay1 = b1 ? pathArrowY(b1, rLong, c, pl) : ry1 + (rLong ? 9 : -9);
        markerArrow(ctx, ax1, ay1, rLong ? 1 : -1, eCol);
      }
      /* ⑤ 平仓箭头（无文字角标）：落在**最后一段**离场那根 K 线上。
       * 卖出平仓=绿▼置于上影线上方、买入平仓=红▲置于下影线下方（整根K线之外） */
      var lastPt = pts[pts.length - 1];
      if (lastPt.x >= pl.x && lastPt.x <= pl.x + pl.w) {
        var lastIdx2 = (replayTrade.segs && replayTrade.segs.length)
          ? replayTrade.segs[replayTrade.segs.length - 1].idx : replayTrade.exitIdx;
        var b2 = state.data[lastIdx2];
        var ax2 = arrowX(lastPt.x, pl);
        var ay2 = b2 ? pathArrowY(b2, !rLong, c, pl) : lastPt.y + (rLong ? -9 : 9);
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

  /* ---- 顶部行情信息（时间 + 该 K 线的最高 / 最低价）----
   * 2026-09-23：鼠标每动一次 onMove 都会走到这里，旧实现无条件写 innerHTML
   * （每帧一次 HTML 解析 + 子节点重建 + 样式重算），十字光标跟手发飘。先比文本再写。 */
  var lastLegendHtml = null;
  /* ---- 十字光标左上角标签：K 线最高 / 最低价（2026-11-19 起；G223 恒开）----
   * 原先时间后面挂的是根数「(#286116)」（1 基），用户要求换成**这根 K 线的最高/最低价**，
   * 根数不再显示。G223（2026-12-22）：用户「均线交叉和十字光标保持常开，不需要作为可选项出现」
   * ⇒ 面板开关、kline_cursor_hl_v1 存档、切换函数整套撤掉，高低点**恒显示**（旧档不清理、不读）。 */
  /* 图表左上角的时间标签。2026-09-24 五次调整起，它同时接管原顶栏时间信息的职责：
   * 「周期未走完」「纵轴×N」「纵轴自由」三类状态提示统一并到这里（那一处文本随
   * 回放条收敛被删，见 updateBarInfo 的注释；提示本身一项没丢）。
   * 回放推进时每帧都会被调用，因此保留「文本真的变了才写 DOM」的守卫 ——
   * 无条件写 innerHTML 会触发样式重算 + 布局 + 合成，十字光标会跟手发飘（2026-09-23）。 */
  function updateLegend() {
    /* 回退待选态（G161）：竖线指着哪一根就报哪一根 —— 这正是用户在挑的那个"节点"，
     * 报出来才能在不点击的前提下确认「我要退到的是这一根」。 */
    var idx = rewindOn && chart.rewindIdx != null ? chart.rewindIdx
      : (chart.mouse ? chart.barAt(chart.mouse.x) : -1);
    if (idx < 0) idx = state.idx;
    var b = state.data[idx];
    /* ★ 2026-11-29（G171）：图例里现在有两块 —— #legendText（本函数每帧重写的文本）与
     *   它右边那颗均线快捷开关。以前写的是 $('legend').innerHTML，会把芯片一起冲掉；
     *   改成只写文本容器（旧结构 / 精简桩没有这个容器时退回 legend 本身）。 */
    var lgBox = $('legendText') || $('legend');
    if (!b) { if (lastLegendHtml !== '') { lgBox.innerHTML = ''; lastLegendHtml = ''; } return; }
    /* 纵轴状态：缩放倍数 / 是否已解除「固定」（解除后可上下拖动平移价格区间，
     * 且竖向比例尺冻结、不再随左右平移变化，2026-09-21） */
    var zoom = chart.priceZoom > 1.001 ? ' · 纵轴×' + chart.priceZoom.toFixed(1) : '';
    var yfree = chart.priceFixed ? '' : ' · 纵轴自由';
    var unclosed = state.capIdx >= 0 && state.capIdx === state.idx;   // 周期尚未走完
    /* 「当前」标记：原来这里挂的是根数「(#286116)」，2026-11-19 凭用户要求改成
     * **只在正在播的那一根上**留个标记 —— 根数本身不再显示（挑到其它根就不出声）。 */
    var cur = (idx === state.idx) ? ' <b style="color:#4c8dff">(当前)</b>' : '';
    /* 这根 K 线的最高 / 最低价（G223 起恒显示，面板已无开关）。 */
    var dg = chart.priceDigits;
    var hl = '<span class="lg-hl">高 <b>' + b.h.toFixed(dg) + '</b> 低 <b>' + b.l.toFixed(dg) + '</b></span>';
    var html =
      '<span>' + fmtFull(b.t) + cur + '</span>' + hl
      + (unclosed ? ' · 周期未走完' : '') + zoom + yfree;
    /* ★ 2026-11-26 凭用户要求：回退态**不再往图例里追加任何提示文案**（原「回退中：点这根
     *   作为新起点」已删）。图例只做它本来的事 —— 报出竖线指着的那一根的时间与高低。 */
    if (html !== lastLegendHtml) { lgBox.innerHTML = html; lastLegendHtml = html; }
  }

  /* ================= 历史成交记录（持久化） ================= */
  var HIST_KEY = 'kline_replay_history_v1';
  /* 1 分数据的时区换算量（2026-11-15）：源文件是经纪商服务器时间 GMT+2，北京时间要 +6 小时。
   * 构建侧同一个数在 tools/build_builtin_data.js 的 --shift-hours（默认 6），两处必须一致。 */
  var TZ_SHIFT_MS = 6 * 3600000;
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
      /* 键名迁移：数据集 label 变化会让历史记录的存储键漂移（如 "XAU · 5分" → "XAU"），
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
      /* 备注机制下线（2026-10-27 G82）：存量记录的 note 统一并进第 3 段「复盘」。
       * 用户的旧备注不会丢 —— 并进 review 之后仍可在复盘框里任意修改 / 删掉。
       * 迁完把 note 清空（字段保留以免旧版本回读时报 undefined），之后不再读写它。 */
      var noteMerged = 0;
      for (var nmi = 0; nmi < arr.length; nmi++) {
        var nmr = arr[nmi];
        if (!nmr || typeof nmr.note !== 'string') continue;
        var oldNote = nmr.note.trim();
        if (!oldNote) continue;
        var curRv = nmr.review == null ? '' : String(nmr.review).trim();
        nmr.review = curRv ? (curRv + '\n' + oldNote) : oldNote;
        nmr.note = '';
        noteMerged++;
      }
      hist.list = arr;
      /* 时区对账（2026-11-15 引入 → 2026-11-16 改成「以锚点自证」）
       * ---------------------------------------------------------------
       * 背景：1 分数据从「经纪商服务器时间（GMT+2）」整体 +6 小时改成北京时间，改造之前
       *   在这份数据上做的记录，成交时间戳还停在旧口径 —— 不跟着挪就会整体偏 6 小时
       *   （进场 / 平仓落到 6 小时前的那几根K线上）。只有 1 分数据上的记录涉及这件事 ——
       *   G198 起唯一的 XAU 是 1 分、+6h 换算后的北京时间口径。
       *
       * ★ 2026-11-16 的回归（G122）：原来的判据是「baseMs === 60000 且没有 tz 就 +6h」——
       *   而改造**之后**归档的新记录同样是 baseMs === 60000、同样没有 tz（archiveTrade 当时
       *   没写这个字段），于是它们在下次 histLoad 被当成旧记录又挪了 6 小时。
       *   症状正是用户报的「历史记录定位出错」：时间偏 6 小时 → anchorValid 的时间自证失败
       *   → 退回按时间戳定位 → 整笔交易被画到 6 小时之后（1 分数据上偏 360 根）。
       *
       * 现在的判据不再靠「有没有 tz」猜，而是**拿锚点当唯一真值**：
       *   锚点 entryBs 指向的那根基础K，它的时间就是这个记录时间的真值 ——
       *     delta = entryTime − rawData[entryBs].t
       *     |delta| 极小（≤10 分钟）→ 记录本来就是对的，只补 tz 标记；
       *     delta ≈ +6h          → 记录时间比锚点晚 6 小时（**被误挪过的新记录**）→ 减回去；
       *     delta ≈ −6h          → 记录时间比锚点早 6 小时（**改造前的旧记录**）→ 加上去。
       *   两个方向都能自愈，重复加载也幂等（改完 delta 就是 0，不再命中任何一条）。
       * 锚点用不了的记录（entryBs 为空 / 越界 / baseMs 对不上）退回「归档时间」判据：
       *   改造日（2026-11-15）之后归档的本来就是北京时间，只补标记；之前的才挪一次。
       * 判据窗口取 10 分钟：足够吸收「显示桶起点 vs 基础K起点」的细微差，
       *   又远小于 6 小时，三个分支不会互相串味。 */
      var TZ_MOVE = TZ_SHIFT_MS;              // 6 小时
      var TZ_TOL = 10 * 60000;                // 判据容差：10 分钟
      var TZ_CUTOVER = 1763136000000;         // 2026-11-15 00:00（+08:00）数据改成北京时间那天
      var tzMoved = 0;
      var tzRaw = state.rawData || [];
      for (var tzi = 0; tzi < arr.length; tzi++) {
        var tzr = arr[tzi];
        if (!tzr || typeof tzr !== 'object') continue;
        if (tzr.baseMs !== 60000) continue;   // 非 1 分数据的记录不涉及时区改造
        var tzBs = tzr.entryBs;
        var tzBar = (tzBs != null && tzBs >= 0 && tzBs < tzRaw.length) ? tzRaw[tzBs] : null;
        var tzDelta = null;
        if (tzBar && tzr.entryTime != null && isFinite(tzr.entryTime) && isFinite(tzBar.t)) {
          tzDelta = tzr.entryTime - tzBar.t;
        }
        if (tzDelta != null) {
          if (Math.abs(tzDelta - TZ_MOVE) <= TZ_TOL) {          // 被误挪过 → 减回去
            tzr.entryTime -= TZ_MOVE;
            if (tzr.exitTime != null) tzr.exitTime -= TZ_MOVE;
            tzr.tz = 6; tzMoved++;
          } else if (Math.abs(tzDelta + TZ_MOVE) <= TZ_TOL) {   // 改造前的旧记录 → 加上去
            tzr.entryTime += TZ_MOVE;
            if (tzr.exitTime != null) tzr.exitTime += TZ_MOVE;
            tzr.tz = 6; tzMoved++;
          } else if (!tzr.tz) {
            tzr.tz = 6; tzMoved++;                              // 本来就对，只补标记
          }
          continue;
        }
        /* 锚点不可用：按归档时间兜底（改造之后归档的一定已经是北京时间） */
        if (tzr.tz) continue;
        if (tzr.savedAt && tzr.savedAt >= TZ_CUTOVER) { tzr.tz = 6; tzMoved++; continue; }
        if (tzr.entryTime != null) tzr.entryTime += TZ_MOVE;
        if (tzr.exitTime != null) tzr.exitTime += TZ_MOVE;
        tzr.tz = 6; tzMoved++;
      }
      if (slimmed || noteMerged || tzMoved) migrated = true;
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
   * → 当时的合并根数。认不出来返回 0（老记录没有 period 字段），调用方按「同周期」处理。
   *
   * 【2026-11-02 修复 · 「大周期记录切小周期，开平仓路径错位」的第一层根因】
   * 旧实现是一张**硬编码白名单** [5分, 1时, 1日, 1周]。2026-10-20 顶栏周期下拉按要求
   * 加回了「15分」「4时」两档，这张表却没跟着改 —— 这两档的记录在这里反解成 0，
   * 调用方（refineIndexByPrice）把 0 当成「记录的周期不比当前细」，
   * 于是**整段跳过桶内二次定位**，开平仓被死死钉在粗桶首那根细K上：
   *   实测「4时做的单 → 切 5 分」开仓 / 平仓各偏 47 根（近 4 小时），
   *   成交价完全落在落点那根K线的高低区间之外 —— 就是用户截图里「虚线端点悬空」。
   * 改法：按 periodText 自己输出的格式（数值 + 单位）通用反解成毫秒再换算根数，
   * 以后下拉再加档位也自动覆盖，不会再有「加了周期忘了改表」。 */
  var PT_MS = { '秒': 1000, '分': 60000, '时': 3600000, '日': 86400000, '周': 604800000 };
  function periodMulOfText(txt) {
    if (!txt || !state.baseKInterval) return 0;
    var m = /^(\d+(?:\.\d+)?)(秒|分|时|日|周)$/.exec(String(txt).trim());
    if (!m) return 0;
    var ms = parseFloat(m[1]) * PT_MS[m[2]];
    if (!isFinite(ms) || ms <= 0) return 0;
    var mul = Math.round(ms / state.baseKInterval);
    if (mul < 1) return 0;
    if (Math.abs(mul * state.baseKInterval - ms) > 1) return 0;   // 非整数倍 → 不是本数据集的下拉档位
    return mul;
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
  function refineIndexByPrice(idx, price, t0, recMul, soft) {
    var curMul = state.periodMul, base = state.baseKInterval;
    if (!recMul || !curMul || !base || price == null || recMul <= curMul) return idx;
    var recEnd = (t0 == null) ? null : t0 + base * recMul;              // 记录那一桶的时间终点
    var maxI = Math.min(state.data.length - 1, idx + Math.ceil(recMul / curMul));
    var i0 = Math.max(0, idx), i1 = i0;
    for (var i = i0; i <= maxI; i++) {
      var b = state.data[i];
      if (!b) break;
      if (recEnd != null && b.t >= recEnd) break;                       // 已越过记录那一桶 → 停
      i1 = i;
    }
    /* 桶内定位规则与引擎侧完全一致（见 pickBarInRange）：先收盘价精确匹配再退回包含/最近。 */
    return pickBarInRange(i0, i1, price, soft, idx);
  }

  /* 【G116 · 2026-11-15】锚点坐标系校验 —— 「换过数据源之后，历史记录点不开 / 跳到别处」的根因
   * ---------------------------------------------------------
   * 记录里的 entryBs / entryBe 是**基础K数组的下标**，只在「生成它的那份数据集」里才有意义。
   * 2026-11-15 内置数据从 5 分钟换成 1 分钟（68.9 万根 → 103.9 万根，起点也从 2020-01 挪到
   * 2024-11），换源之后旧记录的下标全部指向另一根毫不相干的K线，且**下标本身仍然合法**
   * （新数组更长，越界检查照样通过），于是 baseRangeIndex 照单全收：
   *     实测（旧 5 分 → 新 1 分，同一个 bs 在新数组里的时间）
   *       2023-03-01 那笔  bs=332310  → 2025-07-06   偏 +858 天
   *       2024-06-15 那笔  bs=468254  → 2025-10-10   偏 +482 天
   *       2025-01-10 那笔  bs=528410  → 2025-11-21   偏 +315 天
   *       2025-06-15 那笔  bs=573374  → 2025-12-23   偏 +191 天
   * 更糟的是「锚点路径返回了非 null」，replayMarkerFor 里那条「按时间戳 + 成交价推断」的
   * 兜底**永远不会被走到** —— 表现就是点历史记录没反应 / 跳到几个月后的位置、路径全乱。
   *
   * 判据两条，先便宜的先判：
   *   ① 记录自带 baseMs（2026-11-15 起归档）且与当前基础周期不等 → 下标根本不在同一套网格上；
   *   ② 用时间自证：bs 那一根基础K的起点时间必须落在「记录时间 ± 一根记录周期K」以内。
   *      老记录没有 baseMs，②就是唯一判据，且它对任何一次换源都成立（不依赖新增字段）。 */
  function anchorValid(rec, bs, t0, recMul) {
    if (bs == null) return false;
    var raw = state.rawData;
    if (!raw || !raw.length || !(bs >= 0) || bs >= raw.length) return false;
    var base = state.baseKInterval || 0;
    if (rec && rec.baseMs != null && base && rec.baseMs !== base) return false;   // ①
    var t = raw[bs] && raw[bs].t;
    if (t == null || !isFinite(t)) return false;
    if (t0 == null || !isFinite(t0)) return true;   // 记录没时间戳 → 无从校验，维持旧行为
    var tol = base || 60000;                        // ②
    if (recMul > 0 && base) tol = Math.max(tol, base * recMul);
    return Math.abs(t - t0) <= tol + 1;
  }

  /* 记录时间是否落在当前数据集的时间范围内。
   * G117：不在范围内的时候，`barIndexAtOrBefore` 会把落点**钳到首根 / 尾根**——
   * 2025 年的记录画在 2020 那份数据的最后一根上，看着像定位成功了，其实是假位置。 */
  function recordInRange(rec) {
    var raw = state.rawData;
    if (!rec || !raw || !raw.length) return false;
    var base = state.baseKInterval || 60000;
    var t0 = raw[0].t, t1 = raw[raw.length - 1].t + base;
    if (rec.entryTime == null) return true;   // 没时间戳 → 无从判断，维持旧行为
    return rec.entryTime >= t0 && rec.entryTime < t1;
  }

  /* 记录落在当前数据集时间范围之外时的说明文案（空串 = 在范围内，没别的线索）。
   * 换源是**不可逆的减法**：新数据只有近 24 个月，2024-11-15 之前做的单在新数据里
   * 根本不存在 —— 这种情况必须如实告诉用户「找不回来是因为数据里没有」，
   * 而不是让他以为功能坏了。 */
  function tradeRangeMiss(rec) {
    var raw = state.rawData;
    if (!rec || !raw || !raw.length) return '';
    var base = state.baseKInterval || 60000;
    var t0 = raw[0].t;
    var t1 = raw[raw.length - 1].t + base;
    var te = rec.entryTime, tx = rec.exitTime;
    var tMin = (te == null) ? tx : (tx == null ? te : Math.min(te, tx));
    var tMax = (te == null) ? tx : (tx == null ? te : Math.max(te, tx));
    if (tMin != null && tMin < t0) {
      return '这笔交易在 ' + fmtD(new Date(tMin)) + '，早于当前数据范围（'
        + fmtD(new Date(t0)) + ' 起），数据已换源，无法回看';
    }
    if (tMax != null && tMax > t1) {
      return '这笔交易在 ' + fmtD(new Date(tMax)) + '，晚于当前数据范围（截至 '
        + fmtD(new Date(t1)) + '）';
    }
    return '';
  }

  /* 把一条历史交易记录转换为「主图复盘标记」（定位到当前数据集的进场/平仓K线） */
  /* 周期无关锚点（记录的 entryBs/entryBe/exitBs/exitBe）→ 当前周期的显示索引。
   * 这是 2026-11-02 起的主路径：区间本身与周期无关，换到任何周期都能精确换算，
   * 不需要再用「粗K时间戳 + 成交价」去猜桶内是哪一根。
   * 返回 null 表示这条记录没有可用的锚点（老记录 / 换过数据集导致基础K索引越界）。 */
  function baseRangeIndex(bs, be, price, soft) {
    if (bs == null || be == null || !(be > bs)) return null;
    var n = state.rawData ? state.rawData.length : 0;
    if (!(bs >= 0) || bs >= n) return null;
    if (!state.data.length || !state.fullData || !state.fullData.length) return null;
    var i0 = Math.max(0, Math.min(bucketIndexOf(bs), state.data.length - 1));
    return refineEngineIdx(i0, price, bs, be, soft);
  }

  function replayMarkerFor(rec) {
    if (!rec) return null;
    var soft = priceIsLevel(rec.reason);
    /* G154：开仓与出场各用各的判据 —— 开仓看 orderKind（市价 / 档位价），
     * 出场才是看 reason（止损止盈 = 档位价、手动平仓 = 当根收盘）。 */
    var softEntry = entryIsLevel(rec);
    var recMul = periodMulOfText(rec.period);
    /* ① 优先：记录里带了周期无关锚点（2026-11-02 起归档的记录）—— 精确、无歧义。
     *    G116：但锚点必须先通过坐标系校验（anchorValid）—— 换过数据源之后，
     *    旧下标虽然仍在数组范围内，指的却是另一段行情，用它比不用更糟。 */
    var eIdx = anchorValid(rec, rec.entryBs, rec.entryTime, recMul)
      ? baseRangeIndex(rec.entryBs, rec.entryBe, rec.entry, softEntry) : null;
    var xIdx = anchorValid(rec, rec.exitBs, rec.exitTime, recMul)
      ? baseRangeIndex(rec.exitBs, rec.exitBe, rec.exit, soft) : null;
    if (eIdx == null || xIdx == null) {
      /* ② 兜底：老记录（无 bs/be）或锚点坐标已失效的记录，按「时间戳定位 + 成交价桶内二次定位」推断。
       *    时间戳精度只有记录当时那一根周期K，这一步天然是推断而不是还原；
       *    但 pickBarInRange 的收盘价优先规则已经能把它拉回桶尾的真值位置。
       *    ★ 1 分数据上这条兜底比原来更准：记录当时的 5 分桶起点 = 桶内第一根 1 分K 的时间，
       *      再靠成交价在桶内二次定位，落到分钟级。 */
      /* ★ 换过数据源（G116/G117）：记录时间不在当前数据集范围内时，`barIndexAtOrBefore`
       *   会把落点钳到首根 / 尾根 —— 那是假位置，直接判 null 更诚实。 */
      if (!recordInRange(rec)) return null;
      var e0 = barIndexAtOrBefore(rec.entryTime);
      var x0 = barIndexAtOrBefore(rec.exitTime);
      if (e0 < 0 && x0 < 0) return null;                 // 两头都在数据范围外 → 交给 tradeRangeMiss 解释
      if (e0 < 0) e0 = Math.max(0, x0);
      if (x0 < 0) x0 = Math.min(state.data.length - 1, e0);
      if (eIdx == null) eIdx = refineIndexByPrice(e0, rec.entry, rec.entryTime, recMul, softEntry);
      if (xIdx == null) xIdx = refineIndexByPrice(x0, rec.exit, rec.exitTime, recMul, soft);
    }
    if (eIdx < 0 || xIdx < 0) return null;
    if (xIdx < eIdx) xIdx = eIdx;
    /* ★ G189：分批离场的每一段都要能在主图上落点（回看画多条连线）。
     * 换算口径与主出场完全一致 —— 先走周期无关锚点（bs/be 是基础K区间，
     * 换任何显示周期都精确），锚点失效再退回「时间戳 + 成交价」二次定位；
     * 两头都算不出来就重叠到主出场位置：宁可多条线重合，也不漏画或画到别处去。 */
    var segs = [], segSrc = rec.exitSegs;
    if (segSrc && segSrc.length > 1) {
      for (var si = 0; si < segSrc.length; si++) {
        var sg = segSrc[si];
        var sSoft = priceIsLevel(sg.reason);
        var st = sg.time != null ? sg.time : rec.exitTime;
        var sIdx = anchorValid(rec, sg.bs, st, recMul)
          ? baseRangeIndex(sg.bs, sg.be, sg.price, sSoft) : null;
        if (sIdx == null) {
          var s0 = barIndexAtOrBefore(st);
          if (s0 >= 0) sIdx = refineIndexByPrice(s0, sg.price, st, recMul, sSoft);
        }
        if (sIdx == null || !(sIdx >= 0)) sIdx = xIdx;
        if (sIdx < eIdx) sIdx = eIdx;
        segs.push({ idx: sIdx, price: sg.price, qty: sg.qty, reason: sg.reason, tpTier: sg.tpTier });
      }
    }
    return { entryIdx: eIdx, exitIdx: xIdx, entry: rec.entry, exit: rec.exit,
      side: rec.side, pnl: rec.pnl, segs: segs };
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

  /* G189：离场段白名单洗一遍再入档 —— 只留画线与复盘要用的几项。
   * 别把整段 gross / closeFee / openFee 塞进记录：它要跟着 histPersist 一起进
   * localStorage，字段越多每次平仓的序列化越慢（G92 那次 seg 快照的教训）。 */
  function archiveExitSegs(a) {
    var out = [];
    if (!a || typeof a.length !== 'number') return out;
    for (var i = 0; i < a.length; i++) {
      var s = a[i];
      if (!s || typeof s.price !== 'number' || !isFinite(s.price)) continue;
      out.push({
        price: s.price,
        qty: typeof s.qty === 'number' ? s.qty : null,
        reason: typeof s.reason === 'string' ? s.reason : '',
        tpTier: s.tpTier == null ? null : s.tpTier,
        time: s.time == null ? null : s.time,
        bs: s.bs == null ? null : s.bs,
        be: s.be == null ? null : s.be,
        fee: s.fee == null ? null : s.fee
      });
    }
    return out;
  }

  function archiveTrade(t) {
    return {
      uid: state.symbol + '#' + t.id + '#' + t.exitTime + '#' + t.entry,
      symbol: state.symbol,
      side: t.side, qty: t.qty,
      entry: t.entry, exit: t.exit,
      entryTime: t.entryTime, exitTime: t.exitTime,
      /* 周期无关锚点（2026-11-02 跨周期路径修复）：开 / 平仓那根桶在**基础K**坐标里的
       * 区间 [bs, be)，引擎在 _fill / _close 时就记下了（与当时的显示周期无关）。
       * 存进记录之后，切到任何周期都能精确换算回显示索引 —— 不再依赖「粗K时间戳 +
       * 成交价反推」这种信息不足的推断。旧记录没有这两对字段，走 replayMarkerFor 的兜底。 */
      entryBs: t.entryBs != null ? t.entryBs : null,
      entryBe: t.entryBe != null ? t.entryBe : null,
      exitBs: t.exitBs != null ? t.exitBs : null,
      exitBe: t.exitBe != null ? t.exitBe : null,
      /* G116：归档当时的基础周期（毫秒）。上面两对锚点是**基础K数组下标**，
       * 只在这套网格里有效；换过数据源（5 分 → 1 分之类）就整批作废。
       * 有它就能一眼判定，不必靠时间去猜。老记录没有这个字段，走时间自证。 */
      baseMs: state.baseKInterval || null,
      /* G122（2026-11-16）：归档时就把「时区已换算」标记写进去。
       * 现在 1 分数据本身就是北京时间口径，记录的时间戳天然是换算后的值 —— 不写这个字段，
       * histLoad 的时区对账会把它当成「改造前的旧记录」再挪 6 小时（上一版正是这么回归的）。
       * 老记录没有这个字段，由 histLoad 拿锚点自证后补上。 */
      tz: 6,
      pnl: t.pnl, fee: t.fee || 0, reason: t.reason,
      /* 盈亏比（G148）：亏损 → -1R、持平 → 0R 由归档直接给定（用户要求亏损不手填）；
       * 盈利 → null，等平仓面板填了才写入（见 rvWriteExit；面板那道闸必填）。 */
      rMultiple: (typeof t.pnl === 'number' && isFinite(t.pnl))
        ? (t.pnl < 0 ? -1 : (t.pnl > 0 ? null : 0)) : null,
      bars: t.bars,
      /* 2026-11-04 精简版：开仓条件面板整体剥离，新归档不再写交易类型 / 进场理由 /
       * 止盈止损设置 / 信号K 这些字段；老记录里的值读不出来就不再展示（备注区只剩复盘框）。 */
      orderKind: typeof t.orderKind === 'string' ? t.orderKind : '',
      /* 止损 / 止盈（G77 复盘面板自动显示用）：平仓瞬间的档位，null = 当时没设 */
      sl: t.sl != null ? t.sl : null,
      tp: t.tp != null ? t.tp : null,
      /* 复盘：默认未填；用户在卡片上写完并保存才写入 review。
       * 精简版已无离场方式面板，这三项只留给存量记录，新归档一律空串。
       */
      review: '', reviewedAt: 0,
      /* 合并组三字段（2026-10-04）：组被一次性平掉时组内每笔各归档一条，
       * 靠这三个字段标明「这几条同属一组」——**仅作关联留档，不参与展示**：
       * 合并结算在列表里不做任何特殊标注，卡片与普通交易完全一致（2026-10-04 定稿）。
       * 逐笔的 entry / exit / qty / pnl / fee 全部保留 —— 历史记录仍按每一笔分别展示。 */
      groupId: t.groupId, groupIdx: t.groupIdx, groupQty: t.groupQty,
      /* 平仓批次（2026-10-30）：同一次平仓动作出来的几条记录共用同一个号。
       * 「离场方式」是动作级事实 —— 一次平 3 笔就是同一个离场动作，
       * 复盘面板保存时按这个号把整批一起写回（见 rvWriteExit）。0 = 老数据，不参与整批写回。 */
      closeBatch: t.closeBatch || 0,
      /* ★ G189（2026-12-01）延迟结算：分批止盈期间**不落记录**，全部平完才写这一条。
       * 多次离场的过程存在 exitSegs（价格 / 数量 / 时间 / 基础K锚点），
       * 历史回看据此从入场点连出多条线，但结算记录永远只有一条。
       * segCount = 1 的普通交易与老结构完全同构（没有这个字段的记录一律视为 1 段）。 */
      exitSegs: archiveExitSegs(t.exitSegs),
      segCount: (t.exitSegs && t.exitSegs.length) ? t.exitSegs.length : 1,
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
    var added = false, lastRec = null;
    for (var i = histCursor; i < tr.length; i++) {
      var t = tr[i];
      var uid = tradeUid(t);
      if (hist.seen[uid]) continue;
      hist.seen[uid] = 1;
      var recNew = archiveTrade(t);
      hist.list.push(recNew);
      lastRec = recNew;
      added = true;
    }
    histCursor = tr.length;
    if (added) {
      histPersist();
      historyDirty = true;
      /* 新平仓一归档就跑一遍自动收录（2026-10-20「亏损」/ 2026-10-30「提前离场」）。
       * 只在真的新增了记录时执行，不进 seek 的热路径；没有符合的记录 / 已收录 / 已关闭时直接空转。
       * 注意：这一轮只做「亏损」夹（pnl < 0），
       * 判据与复盘内容无关，随时可重算。 */
      autoSyncAll();
    }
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
    protectFavNote: true,        // 一键删除自动跳过并保留：已加星标的 / 已完成复盘的记录
    note: '历史成交记录可删除（单条 / 一键批量）。细则：单笔删除直接执行、无二次确认；' +
          '一键批量删除必须先弹确认框、确认后才执行，且自动跳过并保留所有已加星标或已完成复盘的记录' +
          '（备注机制已于 2026-10-27 下线，保护口径改为「写完复盘」）。' +
          '删除会立即写入浏览器本地存储，无云端备份；删除后可在本次会话内点「撤销」恢复。'
  });

  /* 最近一次删除的回收站（内存态，仅保留一批，供「撤销」使用；刷新页面后失效）
   * items: [{ i: 原索引, rec: 记录, anchor: 删除前紧邻其前的「未删记录」uid（null = 原本在列表最前） }]
   * anchor 让「撤销」在列表已被部分保留（星标 / 备注）时仍能把记录插回原位。 */
  var histTrash = null;
  var histWipeUid = null;   // 确认弹窗打开时所属的标的，确认瞬间比对，防止确认期间被切走

  /* 一键删除的保护判定：已归入收藏夹（即卡片带星标）或**已完成复盘**的记录一律跳过、保留。
   * ⚠ 这里用 isFavMember() 派生判定，不读 rec.fav —— rec.fav 只是星标的持久化镜像，
   *   「是否受保护」必须一收藏夹为准，避免镜像万一滞后时把已归类的记录删掉。
   * 备注机制下线后（G82），保护口径由「写过备注」改为「写完复盘」——
   * 仍然守住原意：用户亲手写过东西的记录不会被一键清空。单笔删除不受此约束。 */
  function histProtected(rec) {
    if (!rec) return false;
    if (isFavMember(rec.uid)) return true;
    return hasReview(rec);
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
    if (rvBoxUid && uids[rvBoxUid]) closeRvBox();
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
    var wasRv = hasReview(rec);
    histTrash = { items: [{ i: i, rec: rec, anchor: anchor, folders: purgeFavUids([rec.uid]) }], at: Date.now() };
    hist.list.splice(i, 1);       // uid 仍留在 hist.seen：引擎里同一笔不会被重新归档
    histPersist();
    afterHistRemove([rec]);
    afterHistMutate();
    toast('已删除 1 条记录' + ((wasFav || wasRv) ? '（含收藏夹归类 / 复盘）' : '') + ' · 可点「撤销」恢复', 'ok');
    return true;
  }

  /* 一键批量删除的「已确认」执行体：删除【当前标的】里所有未加星标、未写备注的记录
   * （其他数据集各自的记录不受影响；受保护的记录自动跳过、原样保留）。
   * 界面入口是 openHistWipeConfirm()——必须先经确认弹窗，本函数只负责执行。 */
  function deleteAllHist() {
    var n = hist.list.length;
    if (!n) { toast('当前标的暂无历史记录', 'err'); return 0; }
    var items = histDeletableItems();
    if (!items.length) { toast('没有可删除的记录：全部已归入收藏夹或已完成复盘', 'err'); return 0; }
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
    toast('已删除 ' + items.length + ' 条记录' + (kept ? '，保留 ' + kept + ' 条（收藏夹 / 已复盘）' : '') +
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
    var favN = 0, rvN = 0;
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (!r) continue;
      if (isFavMember(r.uid)) favN++;
      if (hasReview(r)) rvN++;
    }
    var scope = $('wipeScope');
    if (scope) {
      scope.innerHTML = '将删除当前标的 <b>' + esc(state.symbol || '') + '</b> 的历史记录。' +
        '已归入收藏夹（带星标）或已完成复盘的记录会<b>自动跳过、原样保留</b>。';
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
      kn.textContent = keep + ' 条' + (keep ? '（收藏夹 ' + favN + '、已复盘 ' + rvN + '）' : '');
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
        (keepN ? '；已加星标 / 已写复盘的 ' + keepN + ' 条会自动保留' : '') +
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
   *   镜像的意义是让持久化数据里也能看出归类状态，并兼容历史版本读取该字段的代码。
   *
   * 【2026-10-20 补充】星标口径收窄为「用户**手动**收藏过」：
   *   系统自动收录的「亏损」夹成员带 auto 标记（见 favLossSync），它们**不点亮星标**；
   *   用户一旦在右键勾选面板里手动点过（toggleFavMember 把 auto 标记去掉），才亮星。
   *   因此 isFavMember() 的语义是「存在某个夹子**以手动方式**包含它」，而不是「存在于任一夹子」。 */
  function isFavMember(uid) {
    if (!uid) return false;
    for (var i = 0; i < fav.folders.length; i++) {
      var f = fav.folders[i];
      if (f.uids.indexOf(uid) < 0) continue;
      if (isAutoUid(f, uid)) continue;      // 系统自动收录的 → 不算「我收藏过」
      return true;
    }
    return false;
  }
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

  /* ================= 历史记录右键菜单（归类到收藏夹 / 删除） ================= */
  var ctxHistUid = null;   // 右键菜单当前指向的历史记录 uid
  /* 菜单来源（2026-09-22）：'hist' = 历史页签右键，'fav' = 收藏夹成员右键 ——
   * 收藏夹里右键同一套菜单（归类方式与历史完全一致）。2026-10-30 起菜单只剩
   * 归类 / 删除两项，不再有需要区分左右侧的复盘项，故 fromFav 仅保留在函数签名里
   * 供调用方（含测试）沿用，菜单内部不再使用。 */
  function openHistMenu(x, y, uid, fromFav) {
    void fromFav;   // 保留参数位：菜单已无左右侧差异（复盘项下线后不再需要）
    ctxHistUid = uid;
    var m = $('histMenu');
    if (!m) return;
    var rec = null;
    for (var i = 0; i < hist.list.length; i++) {
      var r0 = hist.list[i];
      if (r0 && r0.uid === uid) { rec = r0; break; }
    }
    /* 菜单内容固定两项（2026-10-30 用户定）：「归类到收藏夹」+「删除该记录」。
     * 复盘入口**不进右键菜单** —— 唯一入口是卡片（收藏夹成员行）上的「✎」。
     * rec 仅用于给删除项写提示，不再改写任何其它文案。 */
    /* 删除入口（2026-09-17 起开放）：菜单项可见可点 —— 由 deleteHist(uid) 执行。
     * 已归入收藏夹（带星标）/ 已完成复盘都不构成保护条件，仅把提示写清楚。
     * 「是否带星标」用 isFavMember 派生判定，与卡片渲染同源。 */
    var dl = $('hmDel');
    if (dl) {
      dl.hidden = false;
      if (dl.style) dl.style.display = '';
      dl.title = (rec && (isFavMember(rec.uid) || hasReview(rec)))
        ? '删除该记录（该记录已归入收藏夹 / 已复盘，删除后可用「撤销」恢复）'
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

  /* 复盘入口（2026-10-27 G82）：卡片「✎」展开的内联区，不弹独立窗口。
   * 内容是「1~6 段只读锁定块 + 第 7 段复盘框」，**只有复盘框可写**（rec.review）。
   * 再次点击同一画笔 = 手动收起；点开任意一条记录时默认自动展开并保持展开。
   * 回车 = 换行（textarea 默认行为，不拦截也不提交），无需点保存（输入停顿自动落账）；
   * Esc / 收起 = 先保存再收；清空复盘保存 = 恢复「未复盘」状态；内容未变则不重复落账。 */
  var rvBoxUid = null;      // 当前展开复盘框的记录 uid（null = 全部收起）
  var rvBoxDraft = '';      // 复盘框当前草稿（textarea input 事件实时同步）
  var rvBoxTimer = null;    // 自动保存防抖定时器
  function openRvBox(uid) {
    if (rvBoxUid === uid) return;   // 已展开：保持展开状态（不自动收起，符合「保持展开」规则）
    if (rvBoxUid) flushRvSave(true);   // 切换到其他记录前，自动保存上一笔的草稿（静默）
    /* 与收藏夹侧的复盘框互斥：同一份复盘不能同时有两份草稿在改，
     * 否则先收起的那一边会把旧草稿写回去、覆盖掉新内容。 */
    if (favRvUid) flushFavRvClose();
    var rec = null;
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (r && r.uid === uid) { rec = r; break; }
    }
    if (!rec) return;
    rvBoxUid = uid;
    rvBoxDraft = rec.review || '';
    renderHistory();
    focusRvBox();
  }
  function closeRvBox() {
    if (rvBoxTimer) { clearTimeout(rvBoxTimer); rvBoxTimer = null; }
    rvBoxUid = null;
    rvBoxDraft = '';
  }
  /* 自动保存：把当前草稿落账到 rec.review（不关闭、不重渲染，避免打断输入）。
   * 返回是否实际保存。silent=true 时不弹提示（打字过程中的防抖自动保存）。 */
  function flushRvSave(silent) {
    if (rvBoxTimer) { clearTimeout(rvBoxTimer); rvBoxTimer = null; }
    var uid = rvBoxUid;
    if (!uid) return false;
    var rec = null;
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (r && r.uid === uid) { rec = r; break; }
    }
    if (!rec) return false;
    var txt = String(rvBoxDraft || '').trim();
    if (txt === String(rec.review || '').trim()) return false;   // 未变化：不落账、不提示
    rec.review = txt;
    if (txt) rec.reviewedAt = Date.now();
    histPersist(); historyDirty = true;
    /* 只更新该卡片的画笔高亮，不整表重渲染（保持输入焦点）。
     * 高亮 = 已复盘（review 非空）；editing 激活态单独保留。 */
    var box = $('histList');
    if (box && box.querySelector) {
      var btn = box.querySelector('[data-rv-open="' + uid + '"]');
      if (btn) {
        var isEditing = (rvBoxUid === uid);
        var has = hasReview(rec);
        btn.className = 'hist-rv-btn' + (has ? ' on' : '') + (isEditing ? ' editing' : '');
        btn.title = isEditing ? '复盘展开中 · 点击收起' : (has ? '查看 / 修改复盘' : '填写复盘');
      }
    }
    if (!silent) toast(txt ? '复盘已保存' : '复盘已清空', 'ok');
    /* 复盘同步到收藏夹：成员条目会展示该笔复盘摘要，
     * 一变就重渲染收藏夹面板，保证两处永远显示同一份内容（收藏夹只存 uid，不复制内容）。 */
    favDirty = true;
    renderFavList();
    /* 反向保险：万一收藏夹侧正开着同一笔的复盘框（正常流程下已被互斥挡住），
     * 把它的草稿一并更新，避免它收起时用旧内容覆盖刚保存的复盘。 */
    if (favRvUid === uid) favRvDraft = txt;
    /* 平仓面板（2026-11-02 G93）已不再收集复盘 —— 它只问离场方式，
     * 复盘只有卡片 ✎ / 收藏夹 ✎ 两处入口，所以这里不再需要「反向同步面板输入框」。
     * 注意：改动这里**不碰 rec.review**，两件事彻底分家。 */
    return true;
  }
  /* 自动保存并收起编辑器：点击其他记录 / 空白区域 / Esc 时触发，防止内容丢失 */
  function flushRvClose() {
    var changed = flushRvSave(false);
    if (rvBoxUid || changed) { closeRvBox(); renderHistory(); }
  }
  function focusRvBox() {
    var box = $('histList');
    if (box && box.querySelector) {
      var ta = box.querySelector('[data-rv-inline]');
      if (ta && ta.focus) {
        /* preventScroll：聚焦不得引发列表滚动。真实浏览器中 focus() 会把编辑器滚入可视区，
         * 列表内容整体上移后编辑器恰好滑到画笔原位置——用户再次点击画笔时实际点在
         * 编辑器上而被守卫吞掉，表现为「备注栏无法收起」。 */
        try { ta.focus({ preventScroll: true }); }
        catch (e) { ta.focus(); }
      }
    }
  }
  function saveRvBox() { flushRvSave(false); }   // 显式落账（编辑器保持打开），供调试/兼容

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
   *           避免出现「编辑器被藏起来但 rvBoxUid 还挂着」的假编辑态。 */
  var histDayCollapsed = {};   // histDayKey -> true（仅收起态才登记）

  /* 同一天内的「训练场次」切分阈值（2026-10-30 需求）。
   * ---------------------------------------------------------
   * 一天里常常是上午练一轮、下午一轮、晚上再来一轮，历史列表按天分组后
   * 十几笔平铺在一起，看不出「哪几笔属于同一场」。相邻两笔的**训练时刻**
   * （savedAt，真实时钟）相隔超过这个值，就在两者之间插一条分隔线。
   * 取 90 分钟的理由：
   *   · 午饭 / 晚饭离开通常都在 1.5 小时以上 —— 用户举的「上午 / 下午 / 晚上」
   *     三种间隔（≥2 小时）都能切开；
   *   · 又不会把「连续做单时中途歇一会儿再看盘」误切 —— 真停了一个半小时，
   *     多半就是换了一场，而不是同一场里在思考。
   * 判据用**时间差**而不是「几点钟」：14:00 才开练的人一样能被正确切段，
   * 不受「上午 / 下午 / 晚上」这种人为时段定义的约束。 */
  var HIST_SESSION_GAP_MS = 90 * 60 * 1000;

  /* 历史记录的组内排序（2026-10-04 需求）：按**训练发生时刻**由新到旧。
   * ---------------------------------------------------------
   * 主键 = savedAt：这笔交易被记进历史的时刻（真实时钟 Date.now()），
   * 也就是「我这次训练提交它的时刻」——最近做的排最上，越往下越早。
   * 不用 entryTime（当时那根K线的时间戳）当主键：那是**行情时间**，不是训练时间。
   * 两者的先后在「跳转日期接着练」时正好相反 ——
   *   10:00 在 2023-08-10 做一笔（K线时间晚）、10:05 跳回 2023-05-01 再做一笔（K线时间早），
   * 按 K 线时间排会把后做的那笔压到下面，与「训练由新到旧」相反。
   * 第二键 = entryTime：一次合并平仓拆出的多笔 savedAt **同毫秒**（同一次 Date.now()），
   * 此时按开仓时间倒序 —— **同组内后开仓的排在上面**（后加的仓离平仓最近）。
   * 末键 = uid 倒序，只为让任何数据下顺序都确定可复现（不随引擎状态漂移）。 */
  function histOrderCmp(a, b) {
    var d = (b.savedAt || 0) - (a.savedAt || 0);
    if (d) return d;
    d = (b.entryTime || 0) - (a.entryTime || 0);
    if (d) return d;
    return a.uid < b.uid ? 1 : (a.uid > b.uid ? -1 : 0);
  }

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
      var arr = gg.items.slice().sort(histOrderCmp);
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
        /* 精简：只显示开单方向、盈亏点数与收藏星标（隐藏价格、时间、备注等冗余信息）
         * 复盘不直接展示在卡片上：点卡片上的「✎」即展开该笔的复盘入口（1~6 段只读 + 第 7 段
         * 复盘框）；**已完成复盘的画笔点亮**，没写复盘的保持灰色（2026-10-27 用户定）。 */
        /* 盈亏**只显示点数**（2026-11-22 需求，取代原「百分比」口径）：一栏「+8.2点」，
         * 与收藏夹成员行 / 移出确认框 / 复盘标题共用 pnlPtsTxt()，几处口径完全一致。
         * 旧记录缺开 / 平仓价时留空占位，保持「画笔 / 星标」两列水平对齐。 */
        var hpts = pnlPtsTxt(r2);
        /* 盈亏比（G148）：紧跟盈亏点数，格式 1R / 2.5R / -1R。
         * · 已有值 → 带盈亏色的倍数文本（亏损 -1R 是归档自动给的，老记录按 pnl 派生）；
         * · 盈利但还没填 → 「待填」小字（公开版没有补填入口，恒不可点）——
         *   一批评仓时面板只弹最后一条，其余几条的 R 就靠这里补。
         * · 缺开平仓价 → 留空占位（附 none 类，CSS 据此收掉分隔竖线），保持后面的画笔 / 星标两列仍水平对齐。 */
        var hrMul = rMulOf(r2);
        var hrTxt = rMulTxt(r2);
        var hrNeed = rMulNeed(r2) && hrMul == null;
        /* 画笔按钮 = 「复盘」入口（2026-10-27 G82：备注机制取消，这个位子改承载第 7 段复盘）：
         * · on      = **已完成复盘**（rec.review 非空）——只填了 1~6 段、还没写复盘的**不点亮**；
         * · editing = 该笔的复盘框正展开（激活态，强提示），与「已复盘」相互独立。 */
        var nbEditing = (rvBoxUid === r2.uid);
        var nbHas = hasReview(r2);
        var nbCls = 'hist-rv-btn' + (nbHas ? ' on' : '') + (nbEditing ? ' editing' : '');
        var nbTitle = nbEditing ? '复盘展开中 · 点击收起'
          : (nbHas ? '查看 / 修改复盘' : '填写复盘');
        var nbGlyph = nbEditing ? '&#9999;' : '&#9998;';   // 激活态切换为更醒目的铅笔图标
        /* 合并结算不做任何标注（2026-10-04 定稿）：被一次性平掉的那几笔各自仍按普通交易渲染 ——
         * 一样的「方向 + 盈亏点数 + 画笔 + 星标」四件套，没有角标、没有分组框、没有特殊图标。
         * 记录里的 groupId / groupIdx / groupQty 只为关联留档，不参与展示。 */
        /* 平仓复盘（G77）：不再在卡片上放入口 —— 历史记录样式保持原样。
         * 复盘面板只在平仓归档那一刻自动弹出，「稍后」即本次不记录。 */
        html += '<div class="card hist-card' + (starred ? ' fav' : '') + '" data-uid="' + esc(r2.uid) + '">' +
          '<span class="tag ' + (r2.side === 'buy' ? 'buy' : 'sell') + '">' + (r2.side === 'buy' ? '多' : '空') + '</span>' +
          '<span class="mono ' + pnlCls(r2.pnl) + ' hist-pnl">' + hpts + '</span>' +
          (hrNeed
            ? '<span class="hist-r need" title="盈亏比未填写">待填</span>'
            : '<span class="hist-r' + (hrTxt === '' ? ' none' : '') + (hrMul == null ? '' : ' ' + pnlCls(hrMul)) + '">' + hrTxt + '</span>') +
          '<button class="' + nbCls + '" data-rv-open="' + esc(r2.uid) + '" title="' + nbTitle + '">' + nbGlyph + '</button>' +
          (starred ? '<span class="hist-star" title="已归入收藏夹">&#9733;</span>' : '') +
          '</div>';
        /* 复盘入口展开区：卡片正下方（右侧栏内，不弹独立窗口），可边看图边写复盘。
         * 结构 = 复盘框（唯一可编辑处，见 rvBoxHtml）。
         * 自动保存：输入停顿后自动落账；切换记录 / 再次点画笔 / Esc 收起时也会先保存，
         * 因此没有「保存」按钮。点击图表或列表空白处不会收起（保持展开）。 */
        if (rvBoxUid === r2.uid) {
          html += '<div class="rv-box" data-rv-box="' + esc(r2.uid) + '">' +
            rvBoxHtml(r2, 'hist') +
            '</div>';
        }
        /* 同一天内的训练场次分隔（2026-10-30 需求）：组内是**由新到旧**排的，
         * 所以「这一笔」与「下一条 arr[k+1]」的间隔就是相邻两场之间的空档。
         *   · 间隔 > 阈值才插，恰好等于阈值不插（边界稳定，同数据不会时有时无）；
         *   · 用 Math.abs —— 「相邻两笔相隔多久」这个语义与排序方向无关，
         *     将来若组内改成正序，这里也不会跟着错；
         *   · 旧记录没有 savedAt（=0）时差值为 0，不会误切；
         *   · 只插一条虚线，不加标题不加笔数：这是「一天的连续记录里的轻分隔」，
         *     不能盖过按天分组的主结构（用户明确要求不影响整体性）；
         *   · 放在 rv-box **之后**：展开的复盘属于上面那一笔，分隔线才是分界。 */
        if (k + 1 < arr.length) {
          var gapMs = Math.abs((r2.savedAt || 0) - (arr[k + 1].savedAt || 0));
          if (gapMs > HIST_SESSION_GAP_MS) {
            html += '<div class="hist-sess" role="separator" aria-label="不同训练场次"></div>';
          }
        }
      }
      html += '</div>';
    }
    box.innerHTML = html;
    fitHistDayHeads(box);   // 分组头「日期 + N 笔 · 胜率」必须单行且不溢出侧栏
    fitRvBox();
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
      if (rvBoxUid && histDayKeyOfUid(rvBoxUid) === key) flushRvClose();
      histDayCollapsed[key] = true;           // 收起
    }
    historyDirty = true;
    renderHistory();
    return !!histDayCollapsed[key];
  }

  /* 备注输入框自动高度：按内容撑开，保证文字全部展示（不出现内部滚动条） */
  function fitRvBox() {
    var ta = $('rvInline');
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.max(ta.scrollHeight, 0) + 'px';
  }

  function bindHist() {
    $('histList').addEventListener('click', function (e) {
      /* 复盘入口内部点击（textarea 聚焦/定位光标等）：直接放行输入，
       * 不触发收起、不触发「定位交易」。注意 .rv-box 是卡片的兄弟节点
       * 而非其内部子节点——若不排除，点击输入框会被误判为「点击空白处」而收起。 */
      if (e.target.closest && e.target.closest('[data-rv-box]')) {
        e.stopPropagation();
        return;
      }
      /* 小画笔 = 复盘入口：只负责展开 / 收起复盘框，绝不触发视图定位（与点击卡片严格区分）。
       * 再次点击同一画笔 = 手动收起（显式手动折叠）；
       * 点击其他记录的画笔 = 切换（旧的先自动保存、新的展开），不跳转图表。 */
      var nb = e.target.closest('[data-rv-open]');
      if (nb) {
        e.stopPropagation();
        var penUid = nb.dataset.rvOpen;
        if (rvBoxUid === penUid) { flushRvClose(); return; }   // 手动收起（当前已展开）
        openRvBox(penUid);   // 仅展开/收起备注，不触发任何定位操作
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
      if (rvBoxUid === uid) { jumpToTradeByUid(uid); return; }   // 同一条记录：保持展开
      jumpToTradeByUid(uid);
      openRvBox(uid);
    });
    /* 备注输入实时同步草稿并自动撑高；输入停顿 ~0.8s 后自动保存（无需点保存按钮） */
    $('histList').addEventListener('input', function (e) {
      var ta = e.target && e.target.closest && e.target.closest('[data-rv-inline]');
      if (!ta) return;
      rvBoxDraft = ta.value || '';
      fitRvBox();
      if (rvBoxTimer) clearTimeout(rvBoxTimer);
      rvBoxTimer = setTimeout(function () { rvBoxTimer = null; flushRvSave(true); }, 800);
    });
    /* 编辑区内 Esc = 自动保存并收起（不再丢弃内容），不冒泡给全局快捷键 */
    $('histList').addEventListener('keydown', function (e) {
      var ta = e.target && e.target.closest && e.target.closest('[data-rv-inline]');
      if (!ta) return;
      var kk = (e.key || '').toLowerCase();
      if (kk === 'escape' || kk === 'esc') {
        if (e.preventDefault) e.preventDefault();
        if (e.stopPropagation) e.stopPropagation();
        flushRvClose();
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
        /* 菜单只剩两项（2026-10-30）：归类在分支 ② 就地展开，这里只剩「删除该记录」。
         * 复盘入口已从菜单下线 —— 走卡片 / 成员行上的「✎」，不在这里处理。 */
        if (b.dataset.act === 'del' && uid) deleteHist(uid);   // 删除该记录（2026-09-17 起开放）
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
   *   { "XAU": [ { id, name, at, uids: [...] } ], "导入的 CSV": [ ... ] }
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
   *
   * 「亏损」自动收藏夹（2026-10-20 需求：系统检测到亏损单自动收录，但不点亮星标）
   * ---------------------------------------------------------
   *   · 判定：记录 pnl < 0 即为亏损单（pnl 已扣手续费；= 0 不算亏损，缺失 / 非数一律不判）；
   *   · 触发：histSync 归档新平仓之后、favLoad 载入标的之后 —— 两处都走 favLossSync()；
   *   · 去重：同一 uid 在同一夹内只出现一次；已在夹内不动（不改来源标记）；
   *           用户手动移出过的 uid 进「排除名单」，系统不再自动收录（否则删了又回来）；
   *   · 星标：**星标 = 用户手动收藏过**。自动收录的成员带 auto 标记（f.auto[uid] = 1），
   *           isFavMember() 对它们返回 false ⇒ 不点亮星星、也不受「一键删除」保护；
   *           在右键勾选面板里点一下这类成员 = 转为手动收藏（去掉 auto 标记 → 点亮星标）；
   *   · 关闭：用户删除「亏损」夹 = 停止自动收录（off = true，不再重建）；
   *           日后手动新建一个名为「亏损」的夹子即可恢复接管。
   * ========================================================= */
  var FAV_KEY = 'kline_replay_favs_v1';
  var FAV_NAME_MAX = 20;
  /* ---- 系统自动收藏夹的定义表（2026-10-20「亏损」→ 2026-11-23 收敛为六类） ----
   * 所有夹子走的是**同一套内核**（autoSync），差异全部收在这张表里：
   *   · name ：夹子标题（也是「恢复接管」时认的那个名字）；
   *   · key  ：旁路状态的存档键，各夹各存各的，互不影响；
   *   · prune：判据**会变**的夹子置 true —— 判据事后能改的，才需要「撤得掉」；
   *           交易类型是开仓时定下的事实，一律 false（只增不减）。
   * ★ 2026-11-25（G159）用户定：**自动收藏夹一共四个** ——
   *   亏损 / 流动性清扫 / 阻力形态叠加 / 均线策略。
   *   后三个与开仓面板第一行的三个按钮**一一对应**（G159 把「流动性清扫」的四个子项
   *   整条下线，面板只剩三个直选档），再加「亏损」这个按盈亏判定的夹子。
   *   精简版只保留「亏损」，其判据是 pnl < 0，与面板无关。
   *   同时**整条删掉**这些定义（存量夹子随之降级为普通手动夹：名字与成员原样保留、
   *   只是不再自动收人，也不会被系统重建 —— 不删用户的夹子数据）：
   *     · eqhl / gapfail / pullsweep / limitsweep —— G159 下线的四个清扫子项；
   *     · early「提前离场」（G143 下线）、ma / strong / mtr / flag（G130 下线）。
   *   口径与 G108 删 refail 时一致：**只删定义，不动老浏览器里的存量夹子**。
   */
  /* 自动收藏夹（2026-11-04 精简版）：只保留「亏损」一个。
   * 原「流动性清扫 / 阻力形态叠加 / 均线策略」三个夹子的判据来自开仓面板的交易类型，
   * 面板整体剥离后判据不再产生，定义随之下线；老浏览器里的存量夹子降级为普通手动夹
   * （名字与成员原样保留，只是不再自动收人）。 */
  var AUTO_DEFS = {
    loss: { sys: 'loss', name: '亏损', key: 'kline_replay_favloss_v1', prune: false }
  };
  /* 顺序 = 收藏夹的初始排列顺序：先「亏损」，再按开仓面板第一行的顺序
   * （流动性清扫 → 阻力形态叠加 → 均线策略）。存量夹子在本数组里查不到的就不再生效，见 favLoad。 */
  var AUTO_ORDER = ['loss'];
  /* 类型改名的老夹子**原地改名**（只认旧名白名单，用户自己改过名的一律不动）。
   * 判据是「name 恰好等于旧名」—— 不靠 id，误伤面最小；改完落盘一次。
   * 值统一写成**旧名数组**：同一个夹子历史上可能叫过好几个名字（缺口清扫这条线上
   * 就有「回补缺口失败」→「二次回补失败」两次），一次改名要把每个旧名都认下来。 */
  var AUTO_LEGACY_NAME = {
    /* G159：四个清扫子项夹子整条下线（只剩 sweep / resstack / mastrat 三个），
     * 眼下没有需要原地改名的自动夹 —— gapfail 那条随定义一起删掉（它已经永远不可能命中）。
     * 变量本身留着：日后新增/改名的档按同样格式补一行即可，autoRenameLegacy 的流程不用动。 */
  };
  function autoRenameLegacy() {
    var changed = false;
    for (var i = 0; i < fav.folders.length; i++) {
      var f = fav.folders[i];
      if (!f || !f.sys) continue;
      var def = AUTO_DEFS[f.sys], olds = AUTO_LEGACY_NAME[f.sys] || [];
      if (!def || !olds.length) continue;
      if (olds.indexOf(f.name) >= 0 && f.name !== def.name) { f.name = def.name; changed = true; }
    }
    if (changed) { favPersist(); favDirty = true; }
  }
  var autoSt = {};
  for (var autoI = 0; autoI < AUTO_ORDER.length; autoI++) autoSt[AUTO_ORDER[autoI]] = { off: false, excl: {} };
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
   * 同一时刻全应用只允许一个备注编辑器处于打开状态（见 openRvBox / openFavRvBox
   *   的互斥处理）：两边各存一份草稿，若同时开着，先收起的那一边会把旧草稿写回去。 */
  var favRvUid = null;        // 当前在收藏夹里编辑备注的记录 uid（null = 未编辑）
  var favRvDraft = '';        // 收藏夹侧编辑器的草稿
  var favRvTimer = null;      // 自动保存防抖定时器
  var favModalMode = 'new';     // 'new' | 'rename'
  var favModalId = null;        // 重命名目标收藏夹 id
  var favModalUid = null;       // 「新建后顺手归类」的目标记录 uid
  var favDelId = null;          // 待删除的收藏夹 id（确认弹窗中）

  /* ---- 收藏夹手动排序（2026-10-18 需求：允许对收藏夹进行手动排序） ----
   * 交互：**按住标题行上下拖动**，松手即落位并落盘。侧栏可用宽仅 199px，加一个抓手图标
   *   会挤掉名称，所以不新增按钮 —— 整条标题行就是拖拽把手（光标见 .fav-title 的 cursor:grab，
   *   悬停提示里写明「按住上下拖动可调整顺序」）。
   * 分隔：位移 < FAV_DRAG_GAP 一律当点击（照旧展开 / 收起，不会手一抖就换位）；≥ 它才算拖动。
   * 落点：按**其他卡片**的中线数格子 —— 被拖的那一张绝不参与计算，否则它一移动就自我反馈、
   *   位置在两格之间来回跳。数出来的槽位 = 「摘掉自己之后」的插入下标 = 最终显示下标。
   * 存储：**不新增字段、不做迁移** —— 顺序就是 fav.folders 的数组顺序，favPersist() 本来就按
   *   数组顺序写盘，所以排序天然持久化；老档案里是创建顺序，读出来照旧。
   * 边界：只改「谁排在谁前面」，**不碰任何归类关系**（谁归在哪个夹子里、笔记、历史记录一律不动）。 */
  var FAV_DRAG_GAP = 4;         // 判定「算拖动」的最小纵向位移（px）
  var favDrag = null;           // { id, from, y0, moved, slot } —— null = 当前没有拖拽
  var favSuppressClick = false; // 刚刚拖动过 → 吞掉随之而来的那次 click（否则松手会顺手展开卡片）

  /* 收集「除 exceptId 之外」各卡片的位置（按显示顺序）。返回 [{top,bottom}, …] */
  function favCardRects(exceptId) {
    var out = [];
    var box = $('favList');
    if (!box || !box.querySelectorAll) return out;
    var cards = box.querySelectorAll('.fav-card');
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      if (exceptId && c.dataset && c.dataset.fid === exceptId) continue;
      var r = c.getBoundingClientRect ? c.getBoundingClientRect() : null;
      if (!r) continue;
      out.push({ top: r.top, bottom: r.bottom });
    }
    return out;
  }
  /* 指针纵向位置 → 落点槽位（0 … rects.length）：数「中线在指针上方」的卡片有几张。
   * 纯算术，不读 DOM —— 便于单独验证，也便于在桩里塞合成矩形。 */
  function favDropSlot(y, rects) {
    var slot = 0;
    for (var i = 0; i < rects.length; i++) {
      if (y > (rects[i].top + rects[i].bottom) / 2) slot++;
    }
    return slot;
  }
  /* 把第 from 个收藏夹挪到「最终显示下标 = to」的位置。返回是否真的动了。
   * 语义：先摘出、再按 to 插入 ⇒ 不论往上还是往下，落位后的下标都恰好是 to。 */
  function favMoveFolder(from, to) {
    var n = fav.folders.length;
    from = Math.round(Number(from));
    to = Math.round(Number(to));
    if (!isFinite(from) || !isFinite(to) || n < 2) return false;
    from = clamp(from, 0, n - 1);
    to = clamp(to, 0, n - 1);
    if (from === to) return false;
    var f = fav.folders.splice(from, 1)[0];
    fav.folders.splice(to, 0, f);
    favPersist();
    favDirty = true;
    renderFavList();
    return true;
  }
  /* 拖拽过程中的视觉反馈：被拖的那张半透明，落点位置画一条插入线。
   * 只在两张卡片之间切换时重绘，cost 可忽略（一次拖到底也不过几十次）。 */
  function paintFavDrop(draggedId, slot) {
    var box = $('favList');
    if (!box || !box.querySelectorAll) return;
    var cards = box.querySelectorAll('.fav-card');
    var others = [];
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      var isSelf = !!(draggedId && c.dataset && c.dataset.fid === draggedId);
      if (c.classList) {
        c.classList.remove('drop-before');
        c.classList.remove('drop-after');
        if (isSelf) c.classList.add('dragging'); else c.classList.remove('dragging');
      }
      if (!isSelf) others.push(c);
    }
    if (slot == null || !others.length) return;
    var t = others[clamp(slot, 0, others.length - 1)];
    if (!t || !t.classList) return;
    t.classList.add(slot >= others.length ? 'drop-after' : 'drop-before');
  }
  /* 收尾：apply=false 用于 Esc 取消（视觉复位但不落位） */
  function favDragEnd(apply) {
    var d = favDrag;
    favDrag = null;
    if (!d) return false;
    paintFavDrop(null, null);          // 清掉 dragging / drop-* 视觉
    if (!d.moved) return false;        // 位移没到阈值 = 点击 → 交给原来的展开 / 收起
    /* 拖动过（哪怕中途按 Esc 取消）就必须吞掉紧随其后的 click ——
     * 松手位置常常落在另一张卡片上，不吞会顺手把那张展开 / 收起。 */
    favSuppressClick = true;
    if (!apply) return false;
    return favMoveFolder(d.from, d.slot);
  }

  function favLoad() {
    fav.folders = [];
    try {
      var all = JSON.parse(localStorage.getItem(FAV_KEY) || '{}') || {};
      var arr = Array.isArray(all[state.symbol]) ? all[state.symbol] : [];
      for (var i = 0; i < arr.length; i++) {
        var f = arr[i];
        if (!f || !f.id) continue;
        var uids = Array.isArray(f.uids) ? f.uids.slice() : [];
        var rec = {
          id: String(f.id),
          name: String(f.name || '未命名'),
          at: f.at || 0,
          uids: uids
        };
        /* 系统自动收藏夹标记（2026-10-20，2026-10-30 扩到 'early'）：只认定义表里的 sys，
         * 其他值一律忽略（脏数据 / 旧版本残留不会造出一个假的自动夹） */
        if (f.sys && AUTO_DEFS[f.sys]) rec.sys = f.sys;
        /* 自动收录来源标记：只保留仍在 uids 里的键，脏数据自动净化 */
        if (f.auto && typeof f.auto === 'object') {
          var au = {}, has = false;
          for (var k in f.auto) {
            if (!Object.prototype.hasOwnProperty.call(f.auto, k)) continue;
            if (f.auto[k] && uids.indexOf(k) >= 0) { au[k] = 1; has = true; }
          }
          if (has) rec.auto = au;
        }
        fav.folders.push(rec);
      }
    } catch (e) { }
    favOpen = {};
    favDirty = true;
    /* 载入标的后把两个自动夹都补扫一遍（历史记录此时已由 histLoad 读好 ——
     * init 里 histLoad 在 favLoad 之前）。存量亏损单 / 存量提前离场单都在这一步收进来。 */
    autoLoadAll();
    autoRenameLegacy();   // G106：先给改了名的自动夹换上当前文案，再补扫收录
    autoSyncAll();
    renderFavList();
  }

  function favPersist() {
    try {
      var all = {};
      try { all = JSON.parse(localStorage.getItem(FAV_KEY) || '{}') || {}; } catch (e) { }
      var out = [];
      for (var i = 0; i < fav.folders.length; i++) {
        var f = fav.folders[i];
        var o = { id: f.id, name: f.name, at: f.at, uids: f.uids };
        if (f.sys) o.sys = f.sys;
        if (f.auto) {
          var au = {}, has = false;
          for (var k in f.auto) {
            if (!Object.prototype.hasOwnProperty.call(f.auto, k)) continue;
            if (f.auto[k] && f.uids.indexOf(k) >= 0) { au[k] = 1; has = true; }
          }
          if (has) o.auto = au;      // 全空就不写这个字段，老档案格式保持干净
        }
        out.push(o);
      }
      all[state.symbol] = out;
      localStorage.setItem(FAV_KEY, JSON.stringify(all));
    } catch (e) { }
  }

  /* ---- 系统自动收藏夹：两个夹子（亏损 / 提前离场）共用这一套内核 ----
   * 生命周期完全一致：判定 → 去重 → 收录（带 auto 标记、不点亮星标）→ 手动移出进排除名单
   *   → 删夹子即停止收录 → 手动重建同名夹子即恢复接管。
   * 差异只有 AUTO_DEFS 里那三项（名字 / 存档键 / 是否可撤），见上面对定义表的注释。 */
  function autoStateOf(sys) {
    if (!autoSt[sys]) autoSt[sys] = { off: false, excl: {} };
    return autoSt[sys];
  }
  /* 旁路状态读写：两个夹子各用一个存档键，互不污染。 */
  function autoLoadAll() {
    for (var i = 0; i < AUTO_ORDER.length; i++) {
      var sys = AUTO_ORDER[i], def = AUTO_DEFS[sys];
      var st = autoSt[sys] = { off: false, excl: {} };
      try {
        var all = JSON.parse(localStorage.getItem(def.key) || '{}') || {};
        var s = all[state.symbol];
        if (s && typeof s === 'object') {
          st.off = !!s.off;
          if (s.excl && typeof s.excl === 'object') {
            for (var k in s.excl) {
              if (Object.prototype.hasOwnProperty.call(s.excl, k) && s.excl[k]) st.excl[k] = 1;
            }
          }
        }
      } catch (e) { }
    }
  }
  function autoPersist(sys) {
    var def = AUTO_DEFS[sys];
    if (!def) return;
    var st = autoStateOf(sys);
    try {
      var all = {};
      try { all = JSON.parse(localStorage.getItem(def.key) || '{}') || {}; } catch (e) { }
      all[state.symbol] = { off: !!st.off, excl: st.excl };
      localStorage.setItem(def.key, JSON.stringify(all));
    } catch (e) { }
  }
  /* 开关：true = 暂停自动收录（不改动已有的夹子，只是不再往里加）。
   * 与「用户亲手删掉这个自动夹」同一个状态位 —— 所以删夹子后再打开它也不会重建夹子，
   * 需要再建一个同名夹子才会接管（见 createFav 的 resume）。 */
  function autoSetOff(sys, v) {
    var st = autoStateOf(sys);
    st.off = !!v;
    autoPersist(sys);
    if (!st.off) { autoSync(sys); renderFavList(); }
    return !!st.off;
  }

  /* 亏损单判定：pnl 是**已扣手续费**的净盈亏（见 trading.js `var pnl = gross - fee`）。
   * · pnl < 0        → 亏损单（进「亏损」夹）；
   * · pnl === 0      → 不亏不赚，**不算亏损**；
   * · 缺失 / NaN / 非数 → 无法判定，一律不算（老记录不会因为缺字段被塞进来）。 */
  function isLossRecord(rec) {
    return !!(rec && typeof rec.pnl === 'number' && isFinite(rec.pnl) && rec.pnl < 0);
  }
  /* 判据表：「亏损」按盈亏判定（pnl < 0），与面板无关。
   * 精简版只有这一个自动夹，其余交易类型判据随面板一起下线。 */
  var AUTO_TEST = { loss: isLossRecord };

  /* 该笔是否以「系统自动收录」的身份挂在这个夹子里（决定星标亮不亮） */
  function isAutoUid(f, uid) {
    return !!(f && f.auto && uid && f.auto[uid]);
  }
  function autoFolderOf(sys) {
    for (var i = 0; i < fav.folders.length; i++) {
      if (fav.folders[i].sys === sys) return fav.folders[i];
    }
    return null;
  }
  /* 当前标的里所有符合判据的 uid（按历史列表顺序，去重） */
  function autoRecordUids(sys) {
    var test = AUTO_TEST[sys];
    var out = [], seen = {};
    if (!test) return out;
    for (var i = 0; i < hist.list.length; i++) {
      var r = hist.list[i];
      if (!r || !r.uid || seen[r.uid]) continue;
      if (!test(r)) continue;
      seen[r.uid] = 1;
      out.push(r.uid);
    }
    return out;
  }
  /* 建自动夹：**静默**建（不走 createFav 的 toast —— 这是后台动作，不该弹提示）。
   * 若已经存在一个**同名的、非系统的**手动夹子（用户早就自己建了一个同名夹），
   * 直接接管它 —— 收藏夹本身不允许重名，系统再建一个就和它撞名，界面上两个
   * 「提前离场」没法区分。接管后标题行悬停提示里会多一句「系统自动收录 X 单」，
   * 已有成员一个不动。 */
  function autoEnsure(sys) {
    var f = autoFolderOf(sys);
    if (f) return f;
    var def = AUTO_DEFS[sys];
    for (var i = 0; i < fav.folders.length; i++) {
      var o = fav.folders[i];
      if (!o.sys && o.name === def.name) { o.sys = sys; o.auto = o.auto || {}; return o; }
    }
    f = { id: favNewId(), name: def.name, at: Date.now(), uids: [], sys: sys, auto: {} };
    fav.folders.push(f);
    return f;
  }
  /* 自动收录主逻辑。返回本次新增的条数（0 = 什么都没变）。
   * 三条去重规则：
   *   ① 同一 uid 在夹内只出现一次 —— 已在 uids 里就跳过；
   *   ② 用户手动移出过的（st.excl）不再收录；
   *   ③ 已在夹内但来源为「手动」的记录保持手动（绝不把它降级成自动）。 */
  function autoSync(sys) {
    var def = AUTO_DEFS[sys];
    if (!def) return 0;
    var st = autoStateOf(sys);
    if (st.off) return 0;
    var uids = autoRecordUids(sys);
    var f = autoFolderOf(sys);
    var pruned = false;
    /* 先撤「已经不符合判据」的自动成员（只有 prune 的夹子会走到这里）。
     * 撤的边界很窄：**必须是 auto 标记的** —— 用户手动收进来的那几条属于他自己的判断，
     * 哪怕判据不再成立也留着（比如复盘改口把「提前离场」写成「按计划」，但他还想留着看）。
     * 撤下来**不进排除名单**：那是「判据变了」，不是「我不要这笔」，将来改回 early 会重新收进来。 */
    if (def.prune && f) {
      var keep = {};
      for (var m = 0; m < uids.length; m++) keep[uids[m]] = 1;
      for (var q = f.uids.length - 1; q >= 0; q--) {
        var qu = f.uids[q];
        if (keep[qu] || !isAutoUid(f, qu)) continue;
        f.uids.splice(q, 1);
        if (f.auto) delete f.auto[qu];
        pruned = true;
      }
      if (pruned) { favPersist(); favDirty = true; renderFavList(); syncHistStarFields(); }
    }
    if (!uids.length) return 0;                 // 没有符合的记录就不建空夹子
    var fresh = 0, created = false;
    for (var i = 0; i < uids.length; i++) {
      var uid = uids[i];
      if (f && f.uids.indexOf(uid) >= 0) continue;
      if (st.excl[uid]) continue;
      if (!f) { f = autoEnsure(sys); created = true; }
      f.uids.push(uid);
      f.auto = f.auto || {};
      f.auto[uid] = 1;                          // 自动收录 ⇒ 不点亮星标
      fresh++;
    }
    if (!fresh && !created) return 0;
    favPersist();
    favDirty = true;
    renderFavList();
    /* 星标虽然没变（自动收录不亮星），但「是否受一键删除保护」的镜像要跟着重算一遍，
     * 而且列表里的卡片状态不能有中间态 —— 统一走全量重算。 */
    if (fresh) syncHistStarFields();
    return fresh;
  }
  /* 「亏损」夹留一个直呼其名的入口（外部与测试都用它） */
  function favLossSync() { return autoSync('loss'); }
  /* 交易类型大类夹的通用入口（G92）：传值 = 'sweep' | 'resstack' | 'mastrat'
   * （G159 现值域；公开精简版已无交易类型值域表）。
   * 传 'loss' 这类非类型夹一律返回 0 —— 拦住「拿这个口子去动亏损夹」的误用。
   * ★ 认的是「这条定义是不是交易类型夹」而不是「有没有 sub 单值」：G159 的 sweep
   *   用 subs 数组（同时认四个老子项），按老写法 `if (!def.sub)` 会被误判成非类型夹。 */
  function isTradeTypeDef(def) {
    return !!(def && (def.sub || (def.subs && def.subs.length)));
  }
  function favSubSync(sub) {
    if (!isTradeTypeDef(AUTO_DEFS[sub])) return 0;
    return autoSync(sub);
  }
  function favSubFolder(sub) {
    return isTradeTypeDef(AUTO_DEFS[sub]) ? autoFolderOf(sub) : null;
  }
  function setFavSubOff(sub, v) {
    if (!isTradeTypeDef(AUTO_DEFS[sub])) return false;
    return autoSetOff(sub, v);
  }
  function autoSyncAll() {
    var n = 0;
    for (var i = 0; i < AUTO_ORDER.length; i++) n += autoSync(AUTO_ORDER[i]);
    return n;
  }
  function lossFolder() { return autoFolderOf('loss'); }
  function setFavLossOff(v) { return autoSetOff('loss', v); }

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
    /* 恢复接管（2026-10-20，2026-10-30 扩到两个自动夹）：用户删过某个自动夹之后，
     * 手动新建一个**同名**夹子 = 重新开启那个夹子的自动收录。按名字认，不认标题以外的任何东西。 */
    var resume = null;
    for (var ri = 0; ri < AUTO_ORDER.length; ri++) {
      var rsys = AUTO_ORDER[ri];
      if (autoStateOf(rsys).off && n === AUTO_DEFS[rsys].name && !autoFolderOf(rsys)) { resume = rsys; break; }
    }
    if (resume) { f.sys = resume; f.auto = {}; }
    fav.folders.push(f);
    if (uid && f.uids.indexOf(uid) < 0) f.uids.push(uid);
    if (resume) { autoStateOf(resume).off = false; autoPersist(resume); autoSync(resume); }
    favPersist();
    favDirty = true;
    renderFavList();
    if (uid) syncHistStarFields();   // 建夹时顺手归类的那笔 → 立刻带星标
    toast('已新建收藏夹「' + n + '」' + (resume ?
      ('，已恢复自动收录' + (resume === 'loss' ? '亏损单' : '「' + AUTO_DEFS[resume].name + '」这类交易')) :
      (uid ? '，并把这笔归入其中' : '')), 'ok');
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
    if (t) t.innerHTML = '将删除收藏夹 <b>' + esc(f.name) + '</b>（当前包含 <b>' + n + '</b> 笔成交）。' +
      /* 系统夹要额外说清后果：删了就不再自动收录（2026-10-20） */
      (AUTO_DEFS[f.sys] ? '<br>该夹由系统<b>自动收录' + AUTO_DEFS[f.sys].name + '单</b>，删除后<b>不再自动收录</b>' +
        '（历史记录原样保留；日后手动新建一个名为「' + AUTO_DEFS[f.sys].name + '」的收藏夹可恢复接管）。' : '');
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
    var wasSys = (f.sys && AUTO_DEFS[f.sys]) ? f.sys : null;
    fav.folders.splice(i, 1);
    delete favOpen[id];
    /* 删掉某个自动夹 = 关闭它的自动收录（不再重建；排除名单一并清空，恢复接管时重新开始）。
     * 只关这一个夹子，另一个自动夹完全不受影响。 */
    if (wasSys) {
      var ds = autoStateOf(wasSys);
      ds.off = true; ds.excl = {};
      autoPersist(wasSys);
    }
    favPersist();
    favDirty = true;
    renderFavList();
    /* 这一夹里的记录不再属于任何收藏夹 → 星标要跟着消失 */
    syncHistStarFields();
    toast('已删除收藏夹「' + f.name + '」' + (n ? '（' + n + ' 笔归类已取消，历史记录仍在）' : '') +
      (wasSys ? (' · 已停止自动收录' + AUTO_DEFS[wasSys].name + '单') : ''), 'ok');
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
    /* 盈亏只显示点数（2026-11-22 需求）：确认框里也不再出现金额 / 百分比，与列表口径一致 */
    var pnlTxt = rec ? pnlPtsTxt(rec) : '';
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
    removeFavMember(fid, uid);          // 真正移出（内部会同步星标并重渲染）
    return true;
  }

  /* ---- 归类 / 取消归类 ----
   * 落盘 + 重渲染 + 星标重算的唯一收尾（2026-10-20 抽出，供下面三个入口共用） */
  function favCommit(msg) {
    favPersist();
    favDirty = true;
    renderFavList();
    syncHistStarFields();     // 归类关系变了 → 立刻重算星标
    if (msg) toast(msg, 'ok');
  }
  /* f.auto 里还有几条自动收录（用来判断这个字段是否已空、能不能整个删掉） */
  function favAutoCount(f) {
    var n = 0;
    if (f && f.auto) {
      for (var k in f.auto) {
        if (Object.prototype.hasOwnProperty.call(f.auto, k) && f.auto[k]) n++;
      }
    }
    return n;
  }
  /* 右键「归类到收藏夹」勾选面板的入口。三种情形：
   *   ① 不在夹内                → 手动归入（来源＝手动 ⇒ 点亮星标）；
   *   ② 在夹内、来源＝手动       → 手动移出（星标熄灭；「亏损」夹还要记进排除名单）；
   *   ③ 在夹内、来源＝自动       → **升级为手动收藏**（只去掉 auto 标记，不移出）。
   * ③ 是「仅当我手动收录时才点亮星星」的唯一入口 —— 若按 ①② 的 toggle 逻辑处理，
   * 点一下会直接把这笔移出，用户就永远没办法把这笔从「系统替我收的」变成「我收的」。 */
  function toggleFavMember(fid, uid) {
    var f = favFind(fid);
    if (!f || !uid) return false;
    var i = f.uids.indexOf(uid);
    if (i >= 0 && isAutoUid(f, uid)) {
      if (f.auto) delete f.auto[uid];   // 防御：老档案 / 反证场景下 auto 字段可能整条不在
      if (!favAutoCount(f)) delete f.auto;
      favCommit('已手动收藏这笔（点亮星标）');
      return true;
    }
    var added = i < 0;
    if (added) f.uids.push(uid);
    else {
      f.uids.splice(i, 1);
      if (f.auto) delete f.auto[uid];
      /* 手动移出的自动收录单 → 排除名单：否则下一轮自动收录又把它塞回来 */
      if (f.sys && AUTO_DEFS[f.sys]) { autoStateOf(f.sys).excl[uid] = 1; autoPersist(f.sys); }
    }
    favCommit(added ? ('已归入「' + f.name + '」') : ('已从「' + f.name + '」移出'));
    return added;
  }
  /* 真正移出（成员行 ✕ / 移出确认框的唯一出口）。与 toggleFavMember 的区别：
   * 对「系统自动收录」的成员也照样移出，并记进排除名单 —— 语义是「我不要这笔在这里」，
   * 而勾选面板里的点击语义是「切换我的收藏状态」。 */
  function removeFavMember(fid, uid) {
    var f = favFind(fid);
    if (!f || !uid) return false;
    var i = f.uids.indexOf(uid);
    if (i < 0) return false;
    f.uids.splice(i, 1);
    if (f.auto) delete f.auto[uid];
    if (f.sys && AUTO_DEFS[f.sys]) { autoStateOf(f.sys).excl[uid] = 1; autoPersist(f.sys); }
    favCommit('已从「' + f.name + '」移出');
    return true;
  }

  /* ---- 与「删除历史记录」的联动 ---- */
  /* 把 uid 从所有收藏夹摘掉，返回 { uid: [原所属收藏夹 id] } 供撤销还原。
   * 「该夹原本是以自动收录方式包含这笔」记在返回数组的 `.auto` 属性上（map[u].auto = [fid]）——
   * 撤销删除时靠它把 auto 标记一并还原，否则用户撤销后这笔会莫名变成「手动收藏」而点亮星标。 */
  function purgeFavUids(uids) {
    var map = {};
    var changed = false, exclChanged = false;
    for (var u = 0; u < uids.length; u++) {
      var uid = uids[u];
      if (!uid) continue;
      for (var i = 0; i < fav.folders.length; i++) {
        var f = fav.folders[i];
        var k = f.uids.indexOf(uid);
        if (k < 0) continue;
        var wasAuto = isAutoUid(f, uid);
        f.uids.splice(k, 1);
        if (f.auto) delete f.auto[uid];
        if (!map[uid]) map[uid] = [];
        map[uid].push(f.id);
        if (wasAuto) {
          if (!map[uid].auto) map[uid].auto = [];
          map[uid].auto.push(f.id);
        }
        changed = true;
      }
      /* 记录都没了，两个夹子排除名单里的残留跟着清掉（留着只是垃圾数据） */
      for (var ax = 0; ax < AUTO_ORDER.length; ax++) {
        var xst = autoStateOf(AUTO_ORDER[ax]);
        if (xst.excl[uid]) { delete xst.excl[uid]; exclChanged = true; }
      }
    }
    if (exclChanged) { for (var ap = 0; ap < AUTO_ORDER.length; ap++) autoPersist(AUTO_ORDER[ap]); }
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
      var autoIds = ids.auto || [];        // 原本是自动收录的那几个夹子
      for (var i = 0; i < ids.length; i++) {
        var f = favFind(ids[i]);
        if (!f) continue;
        if (f.uids.indexOf(uid) < 0) {
          f.uids.push(uid);
          if (autoIds.indexOf(ids[i]) >= 0) { f.auto = f.auto || {}; f.auto[uid] = 1; }
          changed = true;
        }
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
  /* 就地更新成员的「✎」状态（不整表重渲染 —— 正在输入的 textarea 会被重建而丢焦点）。
   * 高亮口径（2026-10-27 G82）：**只看有没有复盘** —— 写完复盘才点亮，
   * 只填了 1~6 段、还没写复盘的保持不亮（与历史卡片同一口径）。 */
  function syncFavRvBtn(uid, txt, editing) {
    var box = $('favList');
    if (!box || !box.querySelector) return;
    var btn = box.querySelector('[data-fav-rv-open="' + uid + '"]');
    if (!btn) return;
    var has = !!String(txt == null ? '' : txt).trim();
    btn.className = 'fav-rv-btn' + (has ? ' on' : '') + (editing ? ' editing' : '');
    btn.title = editing ? '复盘展开中 · 点击收起' : (has ? '查看 / 修改复盘' : '填写复盘');
  }
  /* 展开收藏夹里的复盘入口。与历史侧互斥：打开前先把历史侧的落账收起，
   * 避免两份草稿同时存在（后收起的那一份会用旧内容覆盖新内容）。 */
  function openFavRvBox(uid) {
    if (favRvUid === uid) return true;      // 已展开：保持展开
    if (favRvUid) {
      flushFavRvSave(true);                     // 切换记录前先落账上一份草稿
    }
    if (rvBoxUid) flushRvClose();     // 历史侧编辑器让位（先自动保存再收起）
    var rec = findHistRec(uid);
    if (!rec) return false;
    favRvUid = uid;
    favRvDraft = rec.review || '';
    favDirty = true;
    renderFavList();
    focusFavRvBox();
    return true;
  }
  /* 收起编辑器 —— 备注回到**默认的收起 1 行**（2026-09-22 起没有只读展开态，
   * 收起即回到 1 行，天然不残留任何展开状态）。 */
  function closeFavRvBox() {
    if (favRvTimer) { clearTimeout(favRvTimer); favRvTimer = null; }
    favRvUid = null;
    favRvDraft = '';
  }
  /* 自动保存草稿到历史记录本体。silent=true 用于打字过程中的防抖保存（不弹提示）。 */
  function flushFavRvSave(silent) {
    if (favRvTimer) { clearTimeout(favRvTimer); favRvTimer = null; }
    var uid = favRvUid;
    if (!uid) return false;
    var rec = findHistRec(uid);
    if (!rec) return false;
    var txt = String(favRvDraft || '').trim();
    if (txt === String(rec.review || '').trim()) return false;   // 未变化：不落账、不提示
    rec.review = txt;
    if (txt) rec.reviewedAt = Date.now();
    histPersist();
    historyDirty = true;      // 历史列表下次渲染即取到新复盘（此刻它多半是隐藏的）
    /* 不重渲染收藏夹：textarea 正在输入，重建会丢焦点。只就地刷新「✎」的高亮态。 */
    syncFavRvBtn(uid, txt, favRvUid === uid);
    /* 反向同步：若「历史」页签里正开着同一笔的编辑器，把它的草稿与文本域一起改掉，
     * 否则它之后收起时会把旧草稿写回去、覆盖掉这里刚保存的内容。 */
    if (rvBoxUid === uid) {
      rvBoxDraft = txt;
      var hta = $('rvInline');
      if (hta) hta.value = txt;
    }
    if (!silent) toast(txt ? '复盘已保存' : '复盘已清空', 'ok');
    return true;
  }
  /* 自动保存并收起：点同一支画笔 / Esc / 收起所在收藏夹 / 切页签时触发 */
  function flushFavRvClose() {
    var changed = flushFavRvSave(false);
    if (favRvUid || changed) { closeFavRvBox(); favDirty = true; renderFavList(); }
  }
  function focusFavRvBox() {
    var ta = $('favRvInput');
    if (ta && ta.focus) {
      try { ta.focus({ preventScroll: true }); }
      catch (e) { ta.focus(); }
    }
  }
  /* 收藏夹侧编辑器的自动高度（与历史侧 fitRvBox 同款：按内容撑开，不出现内部滚动条） */
  function fitFavRvBox() {
    var ta = $('favRvInput');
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
    if (favRvUid && !favUidVisible(favRvUid)) { flushFavRvSave(true); closeFavRvBox(); }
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
      /* 标题行 tooltip：系统自动夹（2026-11-02 改版）把「系统自动收录 X 单 · 自动收录不点亮星标」
       * 这句说明并进来 —— 原本它是标题行里的一块「自动」徽章（G92 前只有两个夹子时够放），
       * 但八个交易类型子项夹上线后，徽章会挤掉标题：「阻力形态叠加」六个字被截成「阻力形态…」。
       * 徽章整块删除、名称独占整行，语义改由悬停承载 —— 与「侧栏 199px 不塞装饰」的既定原则一致。 */
      var favTip = f.name + ' · 点击展开 / 收起成员 · 按住上下拖动可调整顺序';
      if (AUTO_DEFS[f.sys]) {
        favTip += ' · 系统自动收录' + AUTO_DEFS[f.sys].name + '单（自动收录不点亮星标）';
      }
      html += '<div class="card fav-card' + (open ? ' open' : '') + '" data-fid="' + esc(f.id) + '">' +
        '<div class="fav-title" data-fav-toggle="' + esc(f.id) + '" title="' + esc(favTip) + '">' +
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
          /* 摘要（2026-10-27 同步）：自动整理的开仓 / 复盘内容 + 用户追加备注，
           * 与「历史」页签里展开看到的是同一份事实 —— 收藏夹不再只显示自己写的那几个字。 */
          var nSum = rvSummary(r);
          var nRv = hasReview(r);                   // 已复盘：成员行 ✎ 才点亮
          var nEdit = (favRvUid === r.uid);         // 该笔正在收藏夹里展开复盘入口
          /* 备注行 + 编辑器（2026-09-22 交互改版）：
           *  · 备注只有两种打开方式 —— ① 点击成员（含点击收起态的备注文字，同属成员点击）
           *    = 定位该笔 + 直接展开备注编辑器；② 单独点成员行的「✎」= 就地编辑。
           *  · 备注行恒为 1 行收起显示（悬停看全文），不再有只读展开 / 收起开关（caret 已删）；
           *  · 收起态的备注行也挂 data-fav-jump —— 点它的文字部分 = 点击该成员；
           *  · 编辑中不显示只读的备注行 —— 编辑器就在原位，避免「旧文本 + 编辑器」两份内容并存。
           * 备注本体只存一份（在历史记录上），这里只是它的一个视图，两处天然一致。 */
          html += '<div class="fav-member" data-uid="' + esc(r.uid) + '">' +
            '<div class="fav-member-row" data-fav-jump="' + esc(r.uid) + '" title="点击定位到该笔交易的平仓位置，并打开该笔复盘区">' +
              '<span class="tag ' + (r.side === 'buy' ? 'buy' : 'sell') + '">' + (r.side === 'buy' ? '多' : '空') + '</span>' +
              /* 盈亏只显示点数（2026-11-22 需求）：与历史卡片共用 pnlPtsTxt()，两处列表完全一致 */
              '<span class="fav-pnl ' + pnlCls(r.pnl) + '">' + pnlPtsTxt(r) + '</span>' +
              '<button class="fav-rv-btn' + (nRv ? ' on' : '') + (nEdit ? ' editing' : '') +
                '" data-fav-rv-open="' + esc(r.uid) + '" title="' +
                (nEdit ? '复盘展开中 · 点击收起' : (nRv ? '查看 / 修改复盘' : '填写复盘')) + '">' +
                (nEdit ? '&#9999;' : '&#9998;') + '</button>' +
              '<button class="fav-rm" data-fav-rm="' + esc(r.uid) + '" data-fav-rmf="' + esc(f.id) + '" title="移出该收藏夹（不删除历史记录）">&#10005;</button>' +
            '</div>' +
            /* 备注默认只显示 1 行（收起态）+ 悬停看全文，绝不横向溢出 199px 的侧栏；
             * 点击备注文字 = 点击该成员（定位 + 打开备注编辑器），故同挂 data-fav-jump */
            (nSum && !nEdit ? '<div class="fav-member-rv" data-fav-jump="' + esc(r.uid) +
              '" title="' + esc(nSum) + '（点击定位该笔并展开复盘）">' +
              '<span class="fav-rv-txt">' + esc(nSum) + '</span>' +
              '</div>' : '') +
            (nEdit ? '<div class="rv-box fav-rv-box" data-fav-rv-box="' + esc(r.uid) + '">' +
              rvBoxHtml(r, 'fav') +
              '</div>' : '') +
            '</div>';
        }
        html += '</div>';
      }
      html += '</div>';
    }
    box.innerHTML = html;
    fitFavRvBox();      // 收藏夹里正开着的备注编辑器按内容自适应高度
  }

  function bindFavPanel() {
    var box = $('favList');
    if (box) {
      /* 收藏夹手动排序（2026-10-18）：按下标题行即进入「待定」状态，位移够 4px 才算拖动。
       *  · ✎ / ✕ 是按钮，按下它们不进入拖拽（照旧弹弹窗 / 确认框）；
       *  · 这里**不 preventDefault** —— 位移不够时那次 click 还要照常展开 / 收起卡片；
       *  · 只有一个收藏夹时直接不进入（没什么可排的）。 */
      box.addEventListener('mousedown', function (e) {
        favSuppressClick = false;      // 每次按下都重置「吞掉 click」标志
        var tg = e.target && e.target.closest ? e.target.closest('[data-fav-toggle]') : null;
        if (!tg) return;
        if (e.button != null && e.button !== 0) return;                 // 只认左键
        if (e.target.closest('[data-fav-ren]') || e.target.closest('[data-fav-del]')) return;
        var id = tg.dataset.favToggle;
        var from = favIndexOf(id);
        if (from < 0 || fav.folders.length < 2) return;
        favDrag = { id: id, from: from, y0: e.clientY || 0, moved: false, slot: from };
      });
      /* 移动 / 松手挂在 document 上：拖动时指针早就离开标题行、甚至离开侧栏了 */
      document.addEventListener('mousemove', function (e) {
        if (!favDrag) return;
        var y = e.clientY || 0;
        if (!favDrag.moved) {
          if (Math.abs(y - favDrag.y0) < FAV_DRAG_GAP) return;
          favDrag.moved = true;
        }
        favDrag.slot = favDropSlot(y, favCardRects(favDrag.id));
        paintFavDrop(favDrag.id, favDrag.slot);
      });
      document.addEventListener('mouseup', function () { favDragEnd(true); });
      document.addEventListener('keydown', function (e) {
        var kk = (e.key || '').toLowerCase();
        if (favDrag && (kk === 'escape' || kk === 'esc')) favDragEnd(false);   // 拖到一半按 Esc = 放弃
      });
      box.addEventListener('click', function (e) {
        /* 刚拖动过：吞掉这次 click。松手位置往往落在**另一张**卡片上，
         * 不吞就会顺手把那张展开 / 收起（拖动成了副作用）。 */
        if (favSuppressClick) { favSuppressClick = false; return; }
        /* 复盘入口内部（textarea 聚焦 / 定位光标）：放行输入，不触发展开、不触发定位。
         * 与历史侧同理：.fav-rv-box 是成员条目的子节点，不排除的话点输入框
         * 会被 [data-fav-jump] 命中而跳到图表去。 */
        if (e.target.closest && e.target.closest('[data-fav-rv-box]')) {
          e.stopPropagation();
          return;
        }
        /* 成员行「✎」= 就该笔展开复盘入口（与历史里的画笔是同一份数据、双向同步）：
         * 1~6 段只读锁定 + 第 7 段复盘框。再次点击同一支画笔 = 自动保存并收起。 */
        var ne = e.target.closest('[data-fav-rv-open]');
        if (ne) {
          e.stopPropagation();
          var nu = ne.dataset.favRvOpen;
          if (favRvUid === nu) flushFavRvClose(); else openFavRvBox(nu);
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
        var ta = e.target && e.target.closest && e.target.closest('[data-fav-rv-inline]');
        if (!ta) return;
        favRvDraft = ta.value || '';
        fitFavRvBox();
        if (favRvTimer) clearTimeout(favRvTimer);
        favRvTimer = setTimeout(function () { favRvTimer = null; flushFavRvSave(true); }, 800);
      });
      /* Esc = 自动保存并收起（不丢弃内容），不冒泡给全局快捷键；回车仍是换行 */
      box.addEventListener('keydown', function (e) {
        var ta = e.target && e.target.closest && e.target.closest('[data-fav-rv-inline]');
        if (!ta) return;
        var kk = (e.key || '').toLowerCase();
        if (kk === 'escape' || kk === 'esc') {
          if (e.preventDefault) e.preventDefault();
          if (e.stopPropagation) e.stopPropagation();
          flushFavRvClose();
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
        /* 「系统自动收录、但用户没手动收藏过」→ 半勾态（● 而不是 ✓），点击 = 转为手动收藏
         * （点亮星标），**不是**移出 —— 见 toggleFavMember 的情形 ③。 */
        var auto = on && isAutoUid(f, uid);
        var tip = auto ? '系统自动收录（未点亮星标）· 点击转为手动收藏'
          : (on ? '点击移出「' + f.name + '」' : '点击归入「' + f.name + '」');
        html += '<button class="cm-fav' + (on ? ' on' : '') + (auto ? ' auto' : '') +
          '" data-fav-pick="' + esc(f.id) + '" title="' + esc(tip) + '">' +
          '<span class="cm-chk">' + (on ? (auto ? '&#9679;' : '&#10003;') : '') + '</span>' +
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
    if (!uid || favRvUid === uid) return;
    if (!findHistRec(uid)) return;
    openFavRvBox(uid);
  }

  /* ---- 点击历史记录 → 直接在当前图表定位该笔交易 ----
   * 不弹详情、不进额外界面：把回放位置跳到平仓K线，并在主图上以
   * 「进场箭头 + 平仓箭头 + 高亮虚线」标注整段交易路径。 */
  function jumpToTradeByUid(uid, noSwitch) {
    var rec = null;
    for (var i = 0; i < hist.list.length; i++) if (hist.list[i] && hist.list[i].uid === uid) { rec = hist.list[i]; break; }
    if (!rec) return;
    var marker = replayMarkerFor(rec);
    /* G116：定位失败要分得清「数据里没有」和「真的坏了」—— 换源之后旧记录可能整段
     * 落在当前数据集范围之外（现有数据只有 2024-01 起），如实说明比一句「找不到」有用。
     * G117：这一笔在当前数据集里找不到、但同族还有另一套数据时自动切过去再定位一次
     *   （只尝试一次 noSwitch，两套都不覆盖时不会来回弹跳）。G133 起 DS_ALT 为空
     *   —— G198 起 DS_ALT 里只剩一个标的，不存在「这笔在另一个品种的数据里」。 */
    if (!marker) {
      var why = tradeRangeMiss(rec);
      var alt = noSwitch ? null : DS_ALT[state.datasetId];
      var span = alt ? DS_SPAN[alt] : null;
      var covered = !span || rec.entryTime == null ||
        (rec.entryTime >= span[0] && rec.entryTime <= span[1]);
      if (why && alt && DS_FILES[alt] && covered) {
        toast('这笔在「' + dsShort(alt) + '」数据里，正在切换…', 'ok');
        loadDatasetById(alt, {
          random: false,
          done: function () { jumpToTradeByUid(uid, true); }
        });
        return;
      }
      toast(why || '当前数据中找不到该时间', 'err');
      return;
    }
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
    /* 跨度大、一屏放不下时 revealTrade 优先保证平仓点可见，入场点会被推到视野之外 ——
     * 此时如实说明，别让用户对着「看不见的箭头」猜（G154）。 */
    var ep154 = chart.x(eI), pl154 = chart.plot;
    var eSeen154 = ep154 >= pl154.x && ep154 <= pl154.x + pl154.w;
    toast(eSeen154 ? '已定位平仓处，路径已高亮'
      : '已定位平仓处；入场点在左侧视野外，缩小时间轴可同屏查看', 'ok');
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
        if (rvBoxUid) flushRvClose();
        renderFavList();                 // 切到收藏夹页签时重渲染（笔数 / 胜率 / 备注取最新）
      }
      if (b.dataset.tab === 'hist') {
        if (favRvUid) flushFavRvClose();
        renderHistory();                 // 历史侧同样取最新（收藏夹里刚改过的备注要立刻体现）
      }
    });

  }

  function afterMutation() {
    saveSnapshot(state.idx);
    markStructure();
    requestRender();
  }


  /* 弹窗拖动 / 复位（bindModalDrag / resetModalOffset）随「开仓条件 / 平仓复盘」两个
   * 面板一起移除 —— 2026-11-04 精简版里已没有可拖动的交易浮层。 */


  /* ================= 复盘框（2026-11-04 精简版） =================
   * 面板剥离后，复盘只剩「历史 / 收藏夹卡片上就地展开的输入框」这一个入口：
   *   展开 = 点卡片上的「✎」，写的是记录里的 rec.review（与精简前完全一致，
   *   落盘键、字段名、自动保存节奏都不动）。
   *   原「1~6 段只读锁定块」（交易类型 / 进场理由 / 止盈止损设置 / 离场方式）
   *   随面板一并下线，这里只保留第 7 段那一个 textarea。 */
  function rvEditHtml(rec, side) {
    if (!rec) return '';
    var fav = side === 'fav';
    var id = fav ? 'favRvInput' : 'rvInline';
    var attr = fav ? 'data-fav-rv-inline' : 'data-rv-inline';
    var draft = fav ? favRvDraft : rvBoxDraft;
    return '<div class="rv-edit" data-rv-edit="' + esc(rec.uid) + '">' +
      '<div class="rv-edit-hd"><b>复盘</b></div>' +
      '<textarea id="' + id + '" ' + attr + '="' + esc(rec.uid) + '" rows="3">' +
      esc(draft || '') + '</textarea>' +
      '</div>';
  }
  /* 备注位整块 = 复盘框（恒有） */
  function rvBoxHtml(rec, side) { return rvEditHtml(rec, side); }
  /* 「已复盘」判定 —— 卡片 ✎ 点亮的唯一条件：写了复盘才亮。 */
  function hasReview(rec) {
    return !!rec && rec.review != null && String(rec.review).trim() !== '';
  }
  /* 一行摘要（收藏夹成员行用）：精简版只剩复盘一段。 */
  function rvSummary(rec) {
    if (!rec) return '';
    var rv = String(rec.review || '').trim();
    return rv ? '复盘 ' + rv : '';
  }


  /* 快捷开单：市价买入/卖出，数量固定 1 手（B 键买入、S 键卖出）。
   * G194 起与右键下单走同一个 placeOrder：加仓禁令与「每根 K 线只允许开仓一次」
   * 都收在那里，这一层不再自己判。 */
  function quickOrder(side) {
    placeOrder(side, null);
  }
  /* 快捷全部平仓（C 键）—— 合并组口径（2026-10-04）：一次平掉所有组，
     返回值是**被平掉的持仓笔数**（组内成员总数），不是组数。 */
  function quickCloseAll() {
    if (!engine.positions.length) { toast('当前没有持仓', 'err'); return; }
    var n = engine.closeAll();
    afterMutation();
    toast('已市价平仓 ' + n + ' 笔持仓', 'ok');
  }

  /* ================= 数量输入弹窗（G187，2026-12-01） =================
   * 一套 DOM、两种用途：
   *   'tp'    右键止盈线 → 设置**这一条**线的平仓数量（留空 = 走默认规则）
   *   'close' Ctrl+C     → 按数量手动平仓（必填，且不得超过可平数量）
   * ★ 校验一律在「确定」时做，失败**不关窗** —— 留在原地把数字改对。
   *   绝不能把非法输入静默当成全平（用户原话：「校验输入数量为正且不超过可平仓数量，
   *   避免误触全平」）。 */
  var qtyModalMode = '';
  var qtyModalGid = null;
  var qtyModalTier = 0;

  function qtyModalGroup() {
    var gs = engine.positionGroups();
    for (var i = 0; i < gs.length; i++) if (gs[i].id === qtyModalGid) return gs[i];
    return null;
  }
  function qtyErr(msg) {
    var e = $('qtyModalErr');
    if (e) { e.textContent = msg; e.hidden = false; }
    toast(msg, 'err');
    var inp = $('inpQtyVal');
    if (inp && inp.focus) inp.focus();
  }

  /* 右键某一条止盈线 → 改它的平仓数量 */
  function openTpQtyModal(gid, tier) {
    var g = null, gs = engine.positionGroups();
    for (var i = 0; i < gs.length; i++) if (gs[i].id === gid) { g = gs[i]; break; }
    if (!g || !g.tps || !g.tps[tier]) { toast('该止盈线已不存在', 'err'); return; }
    qtyModalMode = 'tp'; qtyModalGid = gid; qtyModalTier = tier;
    var t = g.tps[tier];
    var defQ = tierQtyOf({ qty: null, def: t.def }, g.qty);
    var ti = $('qtyModalTitle');
    if (ti) ti.textContent = '止盈线 ' + (tier + 1) + ' · 平仓数量';
    var inf = $('qtyModalInfo');
    if (inf) {
      inf.textContent = '该线在 ' + ptsTxt(t.price, g.avgEntry) + ' · 当前持仓 ' + qtyTxt(g.qty) +
        ' 手 · 留空 = 默认 ' + qtyTxt(defQ) + ' 手';
    }
    var inp = $('inpQtyVal');
    if (inp) {
      inp.value = t.qty != null ? qtyTxt(t.qty) : '';
      inp.max = String(g.qty);
    }
    var err = $('qtyModalErr');
    if (err) err.hidden = true;
    var m = $('qtyModal');
    if (m) m.hidden = false;
    if (inp && inp.focus) inp.focus();
  }

  /* Ctrl+C → 按数量手动平仓 */
  function openCloseQty() {
    if (!engine.positions.length) { toast('当前没有持仓', 'err'); return; }
    var gs = engine.positionGroups();
    if (!gs.length) { toast('当前没有持仓', 'err'); return; }
    /* 多空同时持仓时按**第一组**平（多组同时存在时 Ctrl+C 只作用于一组，
     * 免得一次操作把两个方向一起砍掉）；面板文案把平的是哪一组写清楚。 */
    var g = gs[0], remain = 0;
    for (var i = 0; i < gs.length; i++) remain += gs[i].qty;
    qtyModalMode = 'close'; qtyModalGid = g.id; qtyModalTier = 0;
    var ti = $('qtyModalTitle');
    if (ti) ti.textContent = '平仓数量';
    var inf = $('qtyModalInfo');
    if (inf) {
      inf.textContent = (g.side === 'buy' ? '多 ' : '空 ') + qtyTxt(g.qty) + ' 手 @' + fmt(g.avgEntry) +
        ' · 可平 ' + qtyTxt(g.qty) + ' 手 · 只按 C 是全部平仓';
    }
    var inp = $('inpQtyVal');
    if (inp) {
      inp.value = qtyTxt(g.qty);
      inp.max = String(g.qty);
    }
    var err = $('qtyModalErr');
    if (err) err.hidden = true;
    var m = $('qtyModal');
    if (m) m.hidden = false;
    if (inp && inp.focus) inp.focus();
    if (inp && inp.select) inp.select();
  }

  function qtyModalClose() {
    var m = $('qtyModal');
    if (m) m.hidden = true;
    /* ★ 焦点必须还回画布：弹窗只是 hidden，activeElement 还停在 #inpQtyVal 上，
     *   全局 keydown 的 inField 闸门会把它当「正在输入」而吃掉所有快捷键 ——
     *   表现为面板关掉后按 C / 空格 / B 全部没反应（真机测出来的坑）。 */
    var inp = $('inpQtyVal');
    if (inp && document.activeElement === inp && inp.blur) inp.blur();
    qtyModalMode = ''; qtyModalGid = null;
  }

  function qtyModalOk() {
    var inp = $('inpQtyVal');
    var raw = inp ? String(inp.value == null ? '' : inp.value).trim() : '';
    if (qtyModalMode === 'tp') {
      var g = qtyModalGroup();
      if (!g) { qtyErr('该持仓已不存在'); return; }
      var r = engine.setTierQty(qtyModalGid, qtyModalTier, raw === '' ? null : raw);
      if (!r.ok) { qtyErr(r.msg); return; }
      qtyModalClose();
      afterMutation();
      toast('止盈线 ' + (qtyModalTier + 1) + '：' +
        (r.qty == null ? '已恢复默认（' + qtyTxt(tierQtyOf({ qty: null, def: g.tps[qtyModalTier].def }, g.qty)) + ' 手）'
                       : '平仓 ' + qtyTxt(r.qty) + ' 手'), 'ok');
      return;
    }
    if (qtyModalMode === 'close') {
      /* ★ 这里要的是**持仓 id**（closePositionQty 走 _position 查找），
       *   qtyModalGid 存的是**组 id** —— 两者是两套自增序号，拿组号去找持仓会
       *   「找不到持仓」，表现为输入框怎么填都报「当前没有持仓」（真机测出来的坑）。 */
      var gc = qtyModalGroup();
      if (!gc || !gc.members.length) { qtyErr('当前没有持仓'); return; }
      var rr = engine.closePositionQty(gc.members[0].id, raw);
      if (!rr.ok) { qtyErr(rr.msg); return; }
      qtyModalClose();
      afterMutation();
      toast('已平仓 ' + qtyTxt(rr.qty) + ' 手' +
        (rr.full ? '（已清空该组持仓）' : '，剩余 ' + qtyTxt(rr.remain) + ' 手'), 'ok');
      return;
    }
    qtyModalClose();
  }

  function bindQtyModal() {
    var m = $('qtyModal');
    if (!m) return;
    var x = $('btnQtyClose'); if (x) x.addEventListener('click', qtyModalClose);
    var c = $('btnQtyCancel'); if (c) c.addEventListener('click', qtyModalClose);
    var o = $('btnQtyOk'); if (o) o.addEventListener('click', qtyModalOk);
    var inp = $('inpQtyVal');
    if (inp) {
      /* 输入即消红框；回车 = 确定、Esc = 取消。
       * ★ stopPropagation 必须有：否则在框里敲 C / 空格 / Ctrl+C 会漏到全局快捷键，
       *   一按 C 就把持仓全平了 —— 这正是本次要防的「误触全平」。 */
      inp.addEventListener('input', function () { var e = $('qtyModalErr'); if (e) e.hidden = true; });
      inp.addEventListener('keydown', function (e) {
        var k = e.key || '';
        if (k === 'Enter') { e.preventDefault(); e.stopPropagation(); qtyModalOk(); return; }
        if (k === 'Escape' || k === 'Esc') { e.preventDefault(); e.stopPropagation(); qtyModalClose(); return; }
        e.stopPropagation();
      });
    }
    m.addEventListener('mousedown', function (e) { if (e.target === this) qtyModalClose(); });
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

  /* 【2026-10-10 移除】自定义快捷键功能整体删除（工具栏「快捷键」按钮 + 设置弹窗）。
   * 随之删除的：KEY_STORE / KEY_ACTIONS / FIXED_KEYS / keymap / keyDraft / keyCapturing、
   * keysLoad / keysPersist / keyName / renderKeyRows、bindKeyModal / closeKeyModal /
   * handleKeyCapture / runAction，以及主 keydown 里的 keymap 匹配循环。
   * 仍然保留的固定快捷键（不依赖任何配置，始终生效）：
   *   B/S/C 交易、Z/X/A 画线工具（线段 / 回撤 / 矩形）、空格 下一根、Tab 画线层显隐、
   *   Delete/Backspace 与单独 Ctrl 删除选中画线、Esc 取消。
   * ★ G196（2026-12-09）：Alt 不再绑「拓展」工具，已从上面这份清单里移除；
   *   拓展工具本身保留，只能从工具栏点选。
   * 注：用户此前自定义过的 'kline_replay_keys_v1' 不再读取，留在 localStorage 里不影响运行。 */
  /* G196（2026-12-09）：Alt 不再是「拓展（斐波那契拓展）」的快捷键 ——
   * 原来的 altSolo（按住中标记）与 altPrevTool（失焦回滚用的前一个工具）随之删除。
   * 没有「按 Alt 自动切工具」这回事，也就不存在「残留拓展态要回滚」。 */

  /* 归一化按键：单字符统一小写，其余保留原样（方向键 / Escape 等） */
  function normKey(e) {
    return e.key.length === 1 ? e.key.toLowerCase() : e.key;
  }

  /* ================= 斐波那契比例设置弹窗 ================= */
  var FIB_PRESETS = {
    fib: [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1],
    fibext: [0.618, 1, 1.618, 2, 2.618],
    abcd: [1]
  };
  function openFibModal(it) {
    syncOverlaysForFullscreen();   // 全屏下弹窗得先挂进 #chartWrap 才渲染得出来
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

  /* 【2026-10-10 移除】bindKeyModal() / closeKeyModal() —— 「快捷键」设置弹窗已整体删除。 */

  /* ================= MACD 副图（2026-11-25 G155 加入；G172 精简；G209 加回慢线；G221 恢复；G225 加级别）=================
   * 需求原话（G221，2026-12-22）：「把macd指标加回来」—— 按 G209 的最后一版原样恢复：
   *   「把macd的慢线快线都加回来，改为可选显示与隐藏」⇒ 副图 = 零轴 + 快线（MACD 线）+ 慢线（信号线），
   *   两条线各有显示开关（lineOn / sigOn），可以只留其中一条，也可以两条都关（只剩零轴）。
   * 参数口径照搬 TradingView 官方 Pine v6（"Moving average convergence divergence"）：
   *   快线 12 / 慢线 26 / 信号 9；振荡 MA 与信号 MA 各自可选 EMA / SMA（默认都是 EMA）；
   *   macd = maFast − maSlow；signal = MA(macd, sig, sigType)。
   * ★ 不画柱状图、不算 hist（G172 删掉后不再恢复）：chart 侧零 fillRect。
   * 分工与均线一致：**参数 / 读档 / 落盘 / 面板**都在这里，**计算与绘制**在 chart.js
   *   （chart._macdSeq 算快线 + 慢线、chart._macdPaneDraw 画副图）。chart 只认一个 macd 对象：
   *     { on, fast, slow, sig, sigType, osc, ms, lineOn, sigOn, col: { line, sig, zero }, level }
   * ★ G225（2026-12-22）：按用户「允许设置MACD周期，可以在一分钟图表上看五分钟的MACD」
   *   新增「级别」字段 ms（与均线同一套语义：0 = 跟随当前周期；正数 = 固定按该级别（绝对毫秒）的 K 线算）。
   *   跨级别时由 app 侧把 rawData 聚合到目标级别、算好快线 / 慢线（macdLvSeqFor），
   *   连同 starts / ends 交给 chart；chart 仍按「已播放的基K边界」采样到每根显示K，
   *   回放前沿不偷看未来。级别 = 当前周期时走 chart 原算路（逐字不变）。
   * ★ 存档键 kline_macd_v1：只认白名单字段、坏值一律回落默认 —— 老档里残留的四个柱色键
   *   读进来会被 macdColNorm 的白名单直接丢掉，不报错、不影响这三色。
   * ★ 默认**关**：加的是能力不是占地。关着时 pricePane 与从前逐像素一致；
   *   打开才出现副图（主图让出约 24% 的高度），再关掉就原样收回。 */
  var MACD_KEY = 'kline_macd_v1';
  var MACD_DEFAULTS = {
    on: false, fast: 12, slow: 26, sig: 9, sigType: 'ema', osc: 'ema',
    ms: 0,                            // G225：级别（0 = 跟随当前周期；正数 = 固定按该级别算，如 300000 = 5 分）
    lineOn: true, sigOn: true
  };
  var MACD_INT_MIN = 1;
  var MACD_FAST_MAX = 400, MACD_SLOW_MAX = 400, MACD_SIG_MAX = 400;
  /* ---- 三色（G157 七个 → G172 两色 → G209 加回慢线三槽 → G221 恢复）----
   * line 快线 / sig 慢线（信号线）/ zero 零轴。line 与 sig 的空串是**合法值**
   * （＝自动：按底色亮度取，见 chart.macdLineColor / macdSigColor），zero 空串＝跟随轴线色；
   * 所以三槽都不参加「坏值回落」那条路。老档里的 up / upW / dn / dnW 四个柱色被白名单丢掉。 */
  var MACD_COL_DEFAULTS = { line: '', sig: '', zero: '' };
  var MACD_COL_KEYS = ['line', 'sig', 'zero'];
  /* key → 面板上那个 <input type="color"> 的 id（回填与绑定共用这一张表，
   * 加一个色槽只改这里 + index.html 一行） */
  var MACD_COL_INPUTS = { line: 'colMacdLine', sig: 'colMacdSig', zero: 'colMacdZero' };
  /* 空串＝自动的三个色槽（值显示「此刻真正画出来的色」，见 syncMacdUI） */
  var MACD_COL_AUTO = { line: 1, sig: 1, zero: 1 };
  function macdColNorm(c) {
    var out = {}, src = (c && typeof c === 'object') ? c : {};
    for (var i = 0; i < MACD_COL_KEYS.length; i++) {
      var k = MACD_COL_KEYS[i], def = MACD_COL_DEFAULTS[k];
      var v = src[k];
      if (MACD_COL_AUTO[k]) { out[k] = (typeof v === 'string') ? (normHex(v, '') || '') : def; }
      else { out[k] = normHex(v, def); }
    }
    return out;
  }
  var macdConf = {
    on: MACD_DEFAULTS.on, fast: MACD_DEFAULTS.fast, slow: MACD_DEFAULTS.slow,
    sig: MACD_DEFAULTS.sig, sigType: MACD_DEFAULTS.sigType, osc: MACD_DEFAULTS.osc,
    ms: MACD_DEFAULTS.ms,
    lineOn: MACD_DEFAULTS.lineOn, sigOn: MACD_DEFAULTS.sigOn,
    /* 初值直接写字面量：此刻 HEX6（normHex 依赖的 var）还没赋值，走归一化会炸 ——
     * 默认值本来全是合法值，不必过一遍校验。 */
    col: { line: '', sig: '', zero: '' }
  };
  /* 周期整数夹取：非法值（NaN / 空串 / 字符串）一律回落 def */
  function macdInt(v, def, max) {
    var n = Math.round(Number(v));
    if (!isFinite(n)) return def;
    return clampNum(n, MACD_INT_MIN, max);
  }
  function macdMA(v, def) { return (v === 'sma') ? 'sma' : (v === 'ema' ? 'ema' : def); }
  /* 级别归一（G225）：0 / 负数 / 非法值一律当「跟随当前周期」 */
  function macdMsOf(v) {
    var n = Math.round(Number(v));
    return (isFinite(n) && n > 0) ? n : 0;
  }
  /* 级别下拉填充（G225）：选项与均线的「级别」共用 emaLevelOpts()（当前周期 + 各周期档位）；
   * 存档里不在当前档位表的值补一个 option，避免控件与内存分叉（与 fillEmaLevel 同一做法）。 */
  function fillMacdLevel(sel, ms) {
    if (!sel) return;
    var opts = emaLevelOpts(), html = '', has = false;
    for (var i = 0; i < opts.length; i++) {
      if (opts[i].ms === ms) has = true;
      html += '<option value="' + opts[i].ms + '">' + opts[i].label + '</option>';
    }
    sel.innerHTML = html;
    if (!has && ms > 0) {
      var extra = window.document.createElement('option');
      extra.value = String(ms);
      extra.textContent = DataUtil.periodText(ms);
      sel.appendChild(extra);
    }
    sel.value = String(ms || 0);
  }
  /* ---- 跨级别（G225）：MACD 按「级别」所选周期的 K 线计算，再交给图表采样到当前显示K ----
   * 与均线同一套口径：目标级别 = ms（0 = 跟随当前周期）；目标K = aggNatural(rawData, specOf(m, base))；
   * 在目标K的收盘价上按当前参数算快线 / 慢线（MA 递推直接复用 chart._maOn，与当前级别同口径）。
   * starts / ends 一并交给 chart：回放前沿那个没走完的目标桶由 chart 按 baseLimit 退回上一桶，
   * 不偷看未来。级别 == 当前周期（m === state.periodMul）时返回 null，走 chart 原算路。 */
  var macdLvBarsCache = null;      // { raw, mul, bars }
  var macdLvSeqCache = null;       // { raw, mul, key, seq }
  function macdLvSeqFor() {
    if (!macdConf.ms) return null;
    var base = state.baseKInterval || 0;
    if (!base) return null;
    var m = Math.max(1, Math.round(macdConf.ms / base));
    if (m === state.periodMul) return null;
    var raw = state.rawData;
    if (!raw || raw.length < 2) return null;
    if (!chart || typeof chart._maOn !== 'function') return null;
    var key = macdConf.fast + '|' + macdConf.slow + '|' + macdConf.sig + '|' +
      macdConf.osc + '|' + macdConf.sigType;
    if (macdLvSeqCache && macdLvSeqCache.raw === raw && macdLvSeqCache.mul === m && macdLvSeqCache.key === key)
      return macdLvSeqCache.seq;
    var bars;
    if (macdLvBarsCache && macdLvBarsCache.raw === raw && macdLvBarsCache.mul === m) bars = macdLvBarsCache.bars;
    else {
      bars = DataUtil.aggNatural(raw, DataUtil.specOf(m, base));
      macdLvBarsCache = { raw: raw, mul: m, bars: bars };
    }
    var n = bars ? bars.length : 0, i, seq = null;
    if (n >= 2) {
      var closes = new Array(n), starts = new Array(n), ends = new Array(n);
      for (i = 0; i < n; i++) {
        closes[i] = bars[i].c;
        starts[i] = (bars[i]._s != null) ? bars[i]._s : i;
        ends[i] = ((bars[i]._e != null) ? bars[i]._e : i + 1) - 1;
      }
      var mf = chart._maOn(closes, macdConf.fast, macdConf.osc);
      var ms = chart._maOn(closes, macdConf.slow, macdConf.osc);
      var macd = new Array(n);
      for (i = 0; i < n; i++) macd[i] = (mf[i] == null || ms[i] == null) ? null : mf[i] - ms[i];
      var signal = chart._maOn(macd, macdConf.sig, macdConf.sigType);
      seq = { mul: m, macd: macd, signal: signal, starts: starts, ends: ends };
    }
    macdLvSeqCache = { raw: raw, mul: m, key: key, seq: seq };
    return seq;
  }
  /* 换数据 / 切周期后重推（「级别 = 当前周期」这一档走不走跨级别路取决于当前周期的倍数） */
  function macdRefresh() { macdApply(); syncMacdUI(); }
  /* 把配置推给图表（切数据 / 切周期后会经 macdRefresh 再推一次；跨级别序列 status 也在里面） */
  function macdApply() {
    if (!chart || !chart.setMACD) return macdConf;
    chart.setMACD({
      on: macdConf.on, fast: macdConf.fast, slow: macdConf.slow,
      sig: macdConf.sig, sigType: macdConf.sigType, osc: macdConf.osc,
      ms: macdConf.ms,             // G225：级别（0 = 跟随当前周期）
      level: macdLvSeqFor(),       // G225：跨级别序列（级别 = 当前周期时为 null，chart 走原算路）
      lineOn: macdConf.lineOn, sigOn: macdConf.sigOn,
      col: macdConf.col            // 每次传副本语义：chart 侧自己拷进 macd.col，不共享引用
    });
    requestRender();
    return macdConf;
  }
  function macdPersist() {
    try {
      localStorage.setItem(MACD_KEY, JSON.stringify({
        on: macdConf.on, fast: macdConf.fast, slow: macdConf.slow,
        sig: macdConf.sig, sigType: macdConf.sigType, osc: macdConf.osc,
        ms: macdConf.ms,
        lineOn: macdConf.lineOn, sigOn: macdConf.sigOn,
        col: macdConf.col
      }));
    } catch (e) { }
  }
  /* 读档：只认白名单字段；on / lineOn / sigOn 必须是 boolean（老档里可能是 1 / 'true'，一律当默认） */
  function macdLoad() {
    var raw = null;
    try { raw = localStorage.getItem(MACD_KEY); } catch (e) { }
    var o = null;
    try { o = raw ? JSON.parse(raw) : null; } catch (e) { o = null; }
    if (!o || typeof o !== 'object') o = {};
    macdConf = {
      on: (typeof o.on === 'boolean') ? o.on : MACD_DEFAULTS.on,
      fast: macdInt(o.fast, MACD_DEFAULTS.fast, MACD_FAST_MAX),
      slow: macdInt(o.slow, MACD_DEFAULTS.slow, MACD_SLOW_MAX),
      /* 慢线（信号线，G209）：老档没有这三个字段 ⇒ 一律按默认（9 / ema / 显示） */
      sig: macdInt(o.sig, MACD_DEFAULTS.sig, MACD_SIG_MAX),
      sigType: macdMA(o.sigType, MACD_DEFAULTS.sigType),
      osc: macdMA(o.osc, MACD_DEFAULTS.osc),
      /* G225：级别（老档没有 ms ⇒ 0 = 跟随当前周期，行为与加级别之前一致） */
      ms: macdMsOf(o.ms),
      lineOn: (typeof o.lineOn === 'boolean') ? o.lineOn : MACD_DEFAULTS.lineOn,
      sigOn: (typeof o.sigOn === 'boolean') ? o.sigOn : MACD_DEFAULTS.sigOn,
      /* 老存档没有 col 字段 ⇒ 三色都走「自动」；有的话逐键归一化，
       * 里面残留的 up / upW / dn / dnW 四个柱色由 macdColNorm 的白名单直接丢掉 */
      col: macdColNorm(o.col)
    };
    macdApply();
    return macdConf;
  }
  /* 改一项：即时生效 + 立刻落盘 + 控件回填（面板开着时控件一起对齐） */
  function macdPatch(patch) {
    if (!patch) return macdConf;
    if (patch.on != null) macdConf.on = !!patch.on;
    if (patch.fast != null) macdConf.fast = macdInt(patch.fast, macdConf.fast, MACD_FAST_MAX);
    if (patch.slow != null) macdConf.slow = macdInt(patch.slow, macdConf.slow, MACD_SLOW_MAX);
    if (patch.sig != null) macdConf.sig = macdInt(patch.sig, macdConf.sig, MACD_SIG_MAX);
    if (patch.sigType != null) macdConf.sigType = macdMA(patch.sigType, macdConf.sigType);
    if (patch.osc != null) macdConf.osc = macdMA(patch.osc, macdConf.osc);
    if (patch.ms != null) macdConf.ms = macdMsOf(patch.ms);
    if (patch.lineOn != null) macdConf.lineOn = !!patch.lineOn;
    if (patch.sigOn != null) macdConf.sigOn = !!patch.sigOn;
    if (patch.col && typeof patch.col === 'object') {
      /* 只合并**传进来的那几个键**，其余保持原样（改一个色不能把另两个重置） */
      var merged = {};
      for (var ci = 0; ci < MACD_COL_KEYS.length; ci++) {
        var ck = MACD_COL_KEYS[ci];
        merged[ck] = (patch.col[ck] !== undefined) ? patch.col[ck] : macdConf.col[ck];
      }
      macdConf.col = macdColNorm(merged);
    }
    macdApply();
    macdPersist();
    syncMacdUI();
    return macdConf;
  }
  /* 只读快照（对外句柄 / 自动化用；col 是拷贝，改它不影响内部状态） */
  function macdRead() {
    return {
      on: macdConf.on, fast: macdConf.fast, slow: macdConf.slow,
      sig: macdConf.sig, sigType: macdConf.sigType, osc: macdConf.osc,
      ms: macdConf.ms,
      lineOn: macdConf.lineOn, sigOn: macdConf.sigOn,
      col: macdColNorm(macdConf.col)
    };
  }
  /* 把内存里的值写回控件（打开面板 / 改完回填 / 恢复默认） */
  function syncMacdUI() {
    if ($('chkMacdOn')) $('chkMacdOn').checked = !!macdConf.on;
    if ($('inpMacdFast')) $('inpMacdFast').value = String(macdConf.fast);
    if ($('inpMacdSlow')) $('inpMacdSlow').value = String(macdConf.slow);
    if ($('inpMacdSig')) $('inpMacdSig').value = String(macdConf.sig);
    if ($('selMacdOsc')) $('selMacdOsc').value = macdConf.osc;
    if ($('selMacdSigType')) $('selMacdSigType').value = macdConf.sigType;
    fillMacdLevel($('selMacdMul'), macdConf.ms);   // G225：级别下拉（选项跟着当前数据集的周期档位）
    if ($('chkMacdLine')) $('chkMacdLine').checked = !!macdConf.lineOn;
    if ($('chkMacdSig')) $('chkMacdSig').checked = !!macdConf.sigOn;
    /* 三个色槽：值一律来自 macdConf.col；是「自动」时，色槽显示**此刻真正画出来的那个色**
     * （line / sig 随底色深浅切换，zero 跟随当前中性色的轴线色），免得色槽是空的让人以为没上色。 */
    for (var ci = 0; ci < MACD_COL_KEYS.length; ci++) {
      var ck = MACD_COL_KEYS[ci], el = $(MACD_COL_INPUTS[ck]);
      if (!el) continue;
      if (ck === 'line') el.value = (chart && chart.macdLineColor) ? chart.macdLineColor()
        : (macdConf.col.line || '#42a5f5');
      else if (ck === 'sig') el.value = (chart && chart.macdSigColor) ? chart.macdSigColor()
        : (macdConf.col.sig || '#ff6d00');
      else if (ck === 'zero') el.value = (chart && chart.macdZeroColor) ? chart.macdZeroColor()
        : (macdConf.col.zero || '#2a2e39');
      else el.value = macdConf.col[ck];
    }
    return macdConf;
  }
  function macdResetAll() {
    macdConf = {
      on: MACD_DEFAULTS.on, fast: MACD_DEFAULTS.fast, slow: MACD_DEFAULTS.slow,
      sig: MACD_DEFAULTS.sig, sigType: MACD_DEFAULTS.sigType, osc: MACD_DEFAULTS.osc,
      ms: MACD_DEFAULTS.ms,
      lineOn: MACD_DEFAULTS.lineOn, sigOn: MACD_DEFAULTS.sigOn,
      col: macdColNorm(MACD_COL_DEFAULTS)
    };
    macdApply();
    macdPersist();
    syncMacdUI();
    return macdConf;
  }

  /* ================= 指标面板（EMA 均线 + MACD 副图，2026-11-27 定稿；G221 恢复 MACD）=================
   * 入口只有一个：顶栏右上角的「指标」按钮 → 居中弹窗 #indModal。
   * 构成（G224 起三组）：MACD 副图 + EMA 均线 + BOS / CHoCH 结构突破（RSI 仍未恢复；市场结构已随 G222 移除；
   *   均线交叉亮点与十字光标高低点已随 G223 改为恒开，不再占面板条目）。
   * ★ G213（2026-12-21）：MACD 副图整体删除（G155 加入 → G172 精简 → G209 加回慢线 → G213 删）；
   * ★ G221（2026-12-22）：按用户「把macd指标加回来」恢复 —— 副图计算 / 绘制 / 高度分配（chart.js）、
   *   面板 MACD 组、存档键 'kline_macd_v1' 一起回来；参数与 G209 同口径。G226 删掉左上角 MACD 芯片，开关只在面板。
   * 均线（EMA）每一项都**即时生效**并立刻写进 'kline_ema_v1'，下次打开自动恢复；
   *   读取时只认白名单字段、非法值一律回落到默认，坏档不会把图表弄坏。
   *   每行颜色用原生取色控件（点开是方格调色板），值写进 it.color 一个字段。 */

  var EMA_KEY = 'kline_ema_v1';
  var EMA_MAX = 8;                       // 均线条数上限（再多主图就成蜘蛛网了）
  var EMA_LEN_MIN = 2, EMA_LEN_MAX = 200;
  /* 线宽（2026-11-22 G138 定稿）：**均线一律 1px 细线，不设任何调整入口**。
   * G135 曾做过「每条均线可选粗细」（模型字段 w + 面板五档下拉），同日按用户要求撤掉：
   * 模型里不再有 w，渲染端的 ctx.lineWidth 由 chart._emaOne 固定为 1 ——
   * 所以老存档里残留的 w（比如调到 4）读回来也不会再生效，刷新即回细线。 */
  /* ★ 2026-11-30（G178）：show 由 true 改成 false —— **均线出厂默认不显示**。
   *   模型里第 1 条仍然是「EMA20、跟随当前级别、金色」这一份配置，只是 on 默认关着；
   *   要看得自己打开（面板 #chkEmaAll 或左上角 EMA 芯片），打开后照旧写进 kline_ema_v1。
   *   参数一个字没动：周期 20、级别跟随、颜色 #ffd700 都还是原值，打开就是一键复位。 */
  var EMA_DEFAULTS = { show: false, len: 20, ms: 0, color: '#ffd700' };
  /* 存档版本（G178 / G180，2026-11-30）：
   * v2 = 均线出厂默认由「显示」改成「隐藏」；
   * v3 = 第二轮修正（用户「刷新后还是显示」）—— 老档一律关掉；
   * v4 = 第三轮修正（用户「进入网页还是自动打开」）—— **总闸也落盘**。
   * ★★ v4 之前的老问题：只把每条 `on` 落了盘，**总闸 `emaAllOn` 从来没落盘**。
   *   于是「点芯片 / 面板总闸把它关掉」只改了内存，档里各条 `on` 仍是 true，
   *   下次进页面 `emaAllOn = some(on)` ⇒ 又变成 true ⇒ 均线自己回来了。
   *   现在 `kline_ema_v1` 里多存一个 `all` 字段（总闸状态），开关一拨就落盘。
   * ★ 老档（没有 v，或 v < 4）读到就做一次性迁移（emaMigrate）：
   *   **每条的 on 关掉、总闸 all 也关掉**，周期 / 级别 / 颜色 / 条数原样保留，然后写 v。
   * 写过 v 之后再也不会干预：自己拨开就一直是开着的（关着也一直是关着的）。 */
  var EMA_VER = 4;
  /* 新加一条时的配色轮换：第 1 条沿用原来的金，往后依次蓝 / 橙 / 紫 / 青 …，
   * 保证任意两条颜色都拉得开（用户仍可逐条改色）。 */
  var EMA_COLORS = ['#ffd700', '#42a5f5', '#ff9800', '#ab47bc', '#26c6da', '#ec407a', '#8bc34a', '#b0bec5'];
  var EMA_COLOR_LEGACY_KEY = 'kline_ema_color_v1';   // 旧版只存了一个裸颜色，读回时迁移
  var HEX6 = /^#[0-9a-fA-F]{6}$/;
  /* 颜色规范化：<input type=color> 只认小写 #rrggbb，所以 #abc → #aabbcc、大写转小写；
   * 无法识别的值返回 def（调色板不会因为一个坏存档变成黑色）。 */
  function normHex(v, def) {
    v = String(v == null ? '' : v).trim();
    if (/^#[0-9a-fA-F]{3}$/.test(v)) v = '#' + v[1] + v[1] + v[2] + v[2] + v[3] + v[3];
    return HEX6.test(v) ? v.toLowerCase() : def;
  }

  /* ================= EMA 均线：多条 + 每条独立级别（2026-11-13 需求）=================
   * 要求原话：支持配置多条均线，每条可独立设置周期和所属级别，例如在一分钟K线图上查看
   *   五分钟级别的 EMA20；不同级别的均线都要正确计算与显示，配置的生效互不干扰。
   *
   * 模型（一条 = 面板上的一行，第 1 行是 index.html 里的静态控件）：
   *   { on, len, ms, color }
   *     on    该条是否显示（关掉只是不画，参数照旧留着）
   *     len   周期（2~200）
   *     ms    级别 = **绝对毫秒**，0 = 跟随图表当前周期
   *     color 颜色
   *   为什么存毫秒而不是「基础K倍数」：换数据集时基础周期会变（内置两份都是 1 分，
   *   导入的 CSV 可能是任意周期），存倍数会让「15 分级别的均线」在换数据后悄悄漂成别的级别。
   *
   * 计算（每条均线只看自己的级别，所以互不干扰）：
   *   ① 把基础K聚合到目标级别（DataUtil.specOf → aggNatural，目标级别等于当前周期时
   *     直接复用 state.fullData，等于基础周期时就是 rawData 本身）；
   *   ② 在该级别的**收盘价序列**上按标准 EMA 递推（前 p−1 根 null，首值用 p 根简单平均做种子，
   *     与 chart._emaArr / TradingView 的 ta.ema 同一口径）；
   *   ③ 落成 { starts, vals, ends }：starts/ends[k] = 第 k 根目标K覆盖的首/末根基K索引，
   *      vals[k] = 它的 EMA。目标K还没走完时（采样点不是它的最后一根基K），chart 会按
   *      EMA 的递推定义用**已播放**的收盘价补一步 —— 否则就等于拿未来收盘价算均线。
   *      交给 chart，渲染时按「本根显示K线的最后一根基K落在哪个目标桶」二分取值 ——
   *      于是 1 分钟图上画的 5 分钟级别 EMA 是阶梯状的（一根 5 分钟K覆盖 5 根 1 分钟K），
   *      这正是 TradingView 用 request.security 取高级别均线时的观感。
   *   缓存两层：aggNatural 结果按级别缓存（多条同级别共享），EMA 序列按「级别 + 周期」缓存。
   *   换数据 / 切周期时整层清空（emaCacheReset），避免拿旧周期的聚合结果。
   *
   * 存档：'kline_ema_v1' = { list: [...] }（外加 show / len / color 三个旧字段供旧版读回，
   *   值取第一条）。旧版单条档 {show,len,color} 读回时自动迁移成「一条、当前级别」。
   * ========================================================================= */
  var emaList = [];            // 模型（真值源）
  var emaRows = [];            // 面板行引用：第 0 行是静态控件，其余动态创建
  var emaCacheBars = {};       // 级别 → 聚合后的目标级别K线
  var emaCacheSeq = {};        // '级别:周期' → { starts, vals }
  var emaCacheRaw = null;      // 上面两层缓存绑定的原始数据（换了就整层作废）

  /* ---------------- 临时隐藏全部指标（2026-11-19 需求）----------------
   * 面板顶部那个「隐藏指标 / 显示指标」按钮：一刀切把图表上的指标全部盖住，
   * 再点一下全部回来。
   *
   * ★ 它只是**渲染层的一道门帘**（chart.hideIndicators），一概不碰各条均线的 on ——
   *   「藏起来」和「关掉」是两件事。用户把 EMA1 勾着、EMA2 取消，隐藏再显示之后
   *   必须还是「1 开 2 关」，否则这个按钮就成了误伤配置的陷阱。
   * ★ 不落盘：需求说的是「暂时隐藏」，刷新页面即恢复显示；也没有新增任何存档键。
   *   顶栏的「指标」按钮在隐藏态下会同时变灰，免得用户以为指标被删掉了。 */
  var indHidden = false;

  /* 切换并立刻重绘（chart 侧只认 chart.hideIndicators 一个布尔） */
  function indHideApply(v) {
    indHidden = !!v;
    if (chart) chart.hideIndicators = indHidden;
    syncIndHideUI();
    requestRender();
    return indHidden;
  }
  /* 界面同步：面板顶部按钮的文案 / 高亮 + 顶栏「指标」按钮的变灰 */
  function syncIndHideUI() {
    var b = $('btnIndHide');
    if (b) {
      b.textContent = indHidden ? '显示指标' : '隐藏指标';
      b.title = indHidden
        ? '把图表上的指标全部显示回来（各条的开关状态原样保留）'
        : '暂时把图表上的所有指标藏起来，再点一下即可显示回来';
      if (b.classList) {
        if (indHidden) b.classList.add('on'); else b.classList.remove('on');
      }
    }
    /* 顶栏那颗 + 全屏备用那颗是同一个功能的两个入口，隐藏态要一起变灰（G147） */
    var ids = ['btnIndicator', 'btnIndicatorFs'], k, t;
    for (k = 0; k < ids.length; k++) {
      t = $(ids[k]);
      if (!t || !t.classList) continue;
      if (indHidden) t.classList.add('is-hidden-ind'); else t.classList.remove('is-hidden-ind');
    }
    return indHidden;
  }

  /* ---------------- 分组折叠 + 均线总开关（2026-11-27，G162）----------------
   * 面板改版的三件事，都只影响「面板怎么摆」，不碰任何指标的计算与存档：
   *  ① **折叠**：MACD / EMA / BOS 三组组头各有一颗 V 形箭头，点它收起 / 展开参数区
   *     （G224 起第三组是 BOS / CHoCH，原 MSS 结构转变组已整体撤掉）。
   *     ★ 默认**全部收起** —— 打开面板先看到「MACD / EMA 均线 / BOS / CHoCH [开关]」几行，
   *     而不是二十多个控件。收起只是**收纳**：值全在内存与存档里，收起时照样生效。
   *  ② **开关**：组头右侧那颗拨动开关控制本组指标在图上显不显示。
   *     「收起」是收纳、「开关」是门帘，两者互不干扰 —— 收着也能拨。
   *  ③ **均线总开关**（#chkEmaAll）：拨掉＝各条一起藏起来，但**每条自己的勾选状态被记住**；
   *     拨回来只恢复当时开着的那几条 —— 不是「全开」。
   * ★ 折叠状态只存内存（不落盘、不新增存档键）：刷新页面回到「全部收起」这个默认态，
   *   既符合「默认收起」，也不会因为上次展开过就在下次顶着一屏控件。 */
  var indFold = { macd: false, ema: false, bos: false };   // false = 收起（默认态；G221 恢复 MACD 组）
  /* ★ 2026-11-30（G178 第二轮）：初值由 true 改成 false —— 出厂就是「一条均线都没显示」，
   *   面板组头那颗总闸、左上角 EMA 芯片、图上的线三处状态一致，不再出现
   *   「开关亮着但图上什么都没有」这种看着像没生效的样子。
   *   语义没变：它仍然只管显隐、不改各条自己的 on（G162）。为免变成死键，
   *   用户自己勾开任意一条 / 新加一条 / 点芯片时会把总闸一并打开（见 emaPatch / emaAdd）。 */
  var emaAllOn = false;                         // 均线总开关：只管显隐，不改各条的 on
  /* 一组折叠的 DOM 句柄表（key → [按钮 id, 正文 id]） */
  var IND_FOLD_IDS = {
    macd: ['btnFoldMacd', 'bodyMacd'],
    ema: ['btnFoldEma', 'bodyEma'],
    bos: ['btnFoldBos', 'bodyBos']
  };
  function indFoldApply(key, open) {
    var ids = IND_FOLD_IDS[key];
    if (!ids) return false;
    indFold[key] = !!open;
    var b = $(ids[0]), box = $(ids[1]);
    if (b) {
      /* 样式认 .on（桩里也能验），aria-expanded 留给读屏 —— 两者同步翻，不各记一份状态 */
      if (b.classList) b.classList.toggle('on', !!open);
      if (b.setAttribute) b.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    if (box) box.hidden = !open;
    return indFold[key];
  }
  function indFoldToggle(key) { return indFoldApply(key, !indFold[key]); }
  /* 打开面板时把各组摆回各自记住的折叠态（本会话第一次 = 全收起） */
  function syncIndFoldUI() {
    indFoldApply('macd', indFold.macd);
    indFoldApply('ema', indFold.ema);
    indFoldApply('bos', indFold.bos);
  }
  /* 均线总开关：只改「推给图表时那条线 on 不 on」，模型里的 on 一个不动 */
  function emaAllApply(v) {
    emaAllOn = !!v;
    emaPushToChart();
    /* ★ G180：总闸状态也落盘 —— 少了这一句，「关掉」只活到本次会话结束，
     *   刷新后 emaAllOn 又按 some(on) 算回 true，均线自己就回来了（用户报的就是这个）。 */
    emaPersist();
    requestRender();
    syncEmaAllUI();
    return emaAllOn;
  }
  function syncEmaAllUI() {
    var c = $('chkEmaAll');
    if (c) c.checked = emaAllOn;
    /* G171：左上角那颗 EMA 芯片与面板里这颗是同一个状态，一起回填 */
    emaQuickSync();
  }

  /* ---------------- 图表左上角均线快捷开关（2026-11-29，G171 / G171b）----------------
   * 图例（左上角时间 / 高低那一行）**行首**挂一颗 EMA 芯片，**只做一件事：全部显示 / 全部隐藏**。
   *   · 点它 = 一键开关。口径与面板里那颗 #chkEmaAll 完全一致（直接走 emaAllApply），
   *     所以「各条自己的 on 被记住、拨回来恢复的是当时开着的那几条」这条 G162 语义原样保留
   *     —— 这里不是第二套逻辑，只是第二个入口。
   *   · ★ G171b（2026-11-29，用户当天定口）：「只控制 ema 显示即可，具体几根我在指标里调整，
   *     这里快捷只控制显示和隐藏」⇒ **撤掉 ▾ 与逐条列表**、撤掉「EMA 2/3」这种计数文案，
   *     芯片恒为「EMA」。要改哪几条、各条周期 / 颜色 / 级别，一律回指标面板 —— 别再往这颗芯片上
   *     加动作，它就是一颗开关。
   * ★ 不新增模型字段、不新增存档键：状态仍然只有 emaAllOn 与 emaList[i].on 两份。
   * ★ 只管「均线显不显示」：K 线、MACD、画线、十字光标、回放一律没碰
   *   （emaPushToChart 里只改推给图表的 on，别的字段一个不动）。
   * ★ 图例本身是 pointer-events:none（要让鼠标穿透到画布），芯片靠 CSS 单独开 auto。 */
  function emaQuickShown() {
    if (!emaAllOn) return 0;
    var n = 0;
    for (var i = 0; i < emaList.length; i++) if (emaList[i].on) n++;
    return n;
  }
  /* 芯片文案恒为「EMA」：G171b 起不报条数 —— 条数归指标面板管，这颗只表达开 / 关 */
  var EMA_QUICK_TEXT = 'EMA';
  function emaQuickSync() {
    var shown = emaQuickShown(), on = shown > 0;
    var col = normHex((emaList[0] || EMA_DEFAULTS).color, EMA_DEFAULTS.color);
    var txt = EMA_QUICK_TEXT;
    /* 左右两张图各一颗：同一状态、同一文案，点哪颗都是同一个开关 */
    var pair = [
      { box: 'emaQuick', tx: 'emaQuickTx', ic: 'emaQuickIc' },
      { box: 'emaQuick2', tx: 'emaQuick2Tx', ic: 'emaQuick2Ic' }
    ];
    for (var k = 0; k < pair.length; k++) {
      var b = $(pair[k].box);
      if (b && b.classList) { b.classList.toggle('on', on); b.classList.toggle('off', !on); }
      var t = $(pair[k].tx);
      if (t && t.textContent !== txt) t.textContent = txt;
      /* 图标取第一条均线的实际颜色（开着时），关掉时清掉内联色退回暗灰 */
      var ic = $(pair[k].ic);
      if (ic && ic.style) ic.style.background = on ? col : '';
    }
    return shown;
  }
  /* 一键：有任一条在图上 → 全藏；一条都没有 → 恢复（各条全被单独关掉时，这一下把它们都打开，
   * 保证「点了就一定有线条出来」，不会出现点了没反应的死键） */
  function emaQuickToggle() {
    if (emaAllOn && emaQuickShown() > 0) { emaAllApply(false); return false; }
    var any = false, i;
    for (i = 0; i < emaList.length; i++) if (emaList[i].on) any = true;
    if (!any) {
      for (i = 0; i < emaList.length; i++) emaList[i].on = true;
      syncEmaUI();
      emaPersist();
    }
    emaAllApply(true);
    return true;
  }
  var emaQuickBound = false;
  function bindEmaQuick() {
    emaQuickSync();                                  // 首屏先把芯片与模型对齐
    if (emaQuickBound) return emaQuickShown();
    emaQuickBound = true;
    /* 只有一颗键、一个动作：开 / 关。（G171b 撤掉了 ▾ 与逐条列表 ——
     * 具体哪几条、各条的周期 / 颜色 / 级别，回指标面板调，这里不掺和） */
    var main = $('btnEmaQuick');
    if (main) main.onclick = function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      emaQuickToggle();
    };
    /* 右图那颗 = 同一个开关（左右均线本来就同参数同色，G167） */
    var m2 = $('btnEmaQuick2');
    if (m2) m2.onclick = function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      emaQuickToggle();
    };
    return emaQuickShown();
  }

  /* ---------------- 图表左上角 MACD 快捷开关已删（G212 加 / G213 删 / G221 恢复 / G226 删）--------
   * 2026-12-22 G226：按用户「删除MACD的快捷开关」⇒ 芯片 #macdQuick 四件套、MACD_QUICK_TEXT、
   *   macdQuickSync / macdQuickToggle / bindMacdQuick 与对外句柄 macdQuick* 整套撤掉；
   *   MACD 副图开关只留在指标面板 MACD 组 #chkMacdOn（仍走 macdPatch，同一个 kline_macd_v1）。 */

  /* ---------------- 均线交叉点亮点（2026-11-21 需求；G223 起恒开）----------------
   * 任意两条「正在显示」的均线相交处画一颗小亮点，一眼能看出交叉发生在哪。
   * ★ 纯装饰层：均线怎么算、K 线怎么画一行没动 —— 检测与绘制全在 chart 的 _emaCrossPts / _emaCrossMark 里。
   * ★ G223（2026-12-22）：用户「均线交叉和十字光标保持常开，不需要作为可选项出现」
   *   ⇒ 面板开关、kline_ema_cross_v1 存档、切换函数整套撤掉，亮点**恒开**
   *   （emaPushToChart 里恒写 chart.showEmaCross = true；「隐藏指标」门帘照旧连带盖住）。 */
  /* ================= BOS / CHoCH 结构突破（2026-12-22 G224） =================
   * 用户原话：「删掉MSS结构转变指标，将这个指标添加到我的网站」+ Pine v6 源码「BOS & CHoCH」。
   * 计算与绘制全在 chart.js（_bosBuild / _bosEvents / _bosDraw），这里只管「配置 + 面板 + 存档」。
   * 判定口径与 Pine 逐条对应（详见 chart.js 里的长注释）；Pine 的 alert() / alertcondition()
   * 没有搬 —— 本站没有提醒系统。
   * 存档键 'kline_bos_v1'；出厂默认 on:false（与 EMA 同口径，不自动往主图上铺线，面板拨开即用）。 */
  var BOS_KEY = 'kline_bos_v1';
  var BOS_DEFAULTS = {
    on: false,                        // 组头总开关
    piv: 5,                           // 摆动点左右长度（1~50，Pine 的 length）
    lbl: true,                        // 显示 BOS / CHoCH 文字标签（Pine 的 showLabels）
    colBull: '#f77c80', colBear: '#42bda8',
    w: 1                              // 线宽（1~10；Pine 固定 width = 1）
  };
  var bosCfg = null;                  // 当前生效配置（bosLoad 之前为 null ⇒ bosRead 回落默认）
  function bosIntOf(v, a, b, d) { return isFinite(v) ? clampNum(Math.round(Number(v)), a, b) : d; }
  function bosNorm(o) {
    o = (o && typeof o === 'object') ? o : {};
    return {
      on: (typeof o.on === 'boolean') ? o.on : BOS_DEFAULTS.on,
      piv: bosIntOf(o.piv, 1, 50, BOS_DEFAULTS.piv),
      lbl: (typeof o.lbl === 'boolean') ? o.lbl : BOS_DEFAULTS.lbl,
      colBull: normHex(o.colBull, BOS_DEFAULTS.colBull),
      colBear: normHex(o.colBear, BOS_DEFAULTS.colBear),
      w: bosIntOf(o.w, 1, 10, BOS_DEFAULTS.w)
    };
  }
  function bosRead() {
    if (!bosCfg) bosCfg = bosNorm(null);
    var o = {}, k;
    for (k in bosCfg) o[k] = bosCfg[k];
    return o;
  }
  function bosPersist() {
    try { localStorage.setItem(BOS_KEY, JSON.stringify(bosRead())); } catch (e) { }
  }
  /* 推给图表：配置 + 数据源（当前周期的闭合 K 线 state.fullData）+ 已确认边界 */
  function bosPushToChart() {
    if (!chart || !chart.setBOS) return;
    chart.setBOS(bosRead());
    chart.bosBars = (state && state.fullData && state.fullData.length) ? state.fullData : chart.data;
    chart.bosLimit = (state && state.capIdx >= 0 && state.capIdx === state.idx) ? state.idx - 1 : Infinity;
  }
  function bosLoad() {
    var raw = null;
    try { raw = localStorage.getItem(BOS_KEY); } catch (e) { }
    var o = null;
    try { o = raw ? JSON.parse(raw) : null; } catch (e) { o = null; }
    bosCfg = bosNorm(o);                // 没档 / 坏档 → 出厂默认（on:false）
    bosPushToChart();
    syncBosUI();
    return bosRead();
  }
  function bosPatch(patch) {
    if (!patch || typeof patch !== 'object') return bosRead();
    var c = bosRead(), k;
    for (k in patch) { if (Object.prototype.hasOwnProperty.call(BOS_DEFAULTS, k)) c[k] = patch[k]; }
    bosCfg = bosNorm(c);
    bosPushToChart();
    bosPersist();
    syncBosUI();
    requestRender();
    return bosRead();
  }
  function bosResetAll() {
    bosCfg = bosNorm(null);
    bosPushToChart();
    bosPersist();
    syncBosUI();
    requestRender();
    return bosRead();
  }
  /* 控件回填（打开面板 / 改完 / 恢复默认 / 读档后都走这里）；返回总开关是否打开 */
  function syncBosUI() {
    if (!bosCfg) { bcQuickSync(); return 0; }
    if ($('chkBosOn')) $('chkBosOn').checked = !!bosCfg.on;
    if ($('chkBosLbl')) $('chkBosLbl').checked = !!bosCfg.lbl;
    if ($('inpBosPiv')) $('inpBosPiv').value = String(bosCfg.piv);
    if ($('inpBosW')) $('inpBosW').value = String(bosCfg.w);
    if ($('colBosBull')) $('colBosBull').value = bosCfg.colBull;
    if ($('colBosBear')) $('colBosBear').value = bosCfg.colBear;
    bcQuickSync();                        // G229：左上角 B/C 芯片亮暗跟着总开关走
    return bosCfg.on ? 1 : 0;
  }

  /* ---------------- 图表左上角 BOS / CHoCH 快捷开关（G229，2026-12-23）----------------
   * 用户原话：「在左上角为bos/choch提供快捷开关，名称为B/C」。
   * 图例行首 EMA 芯片旁挂第二颗芯片 #bcQuick（外壳 lg-ema lg-bc），文案恒为「B/C」，
   * 只有一个动作：把 BOS / CHoCH 总开关（bosCfg.on）翻一下 —— 直接走 bosPatch({ on })，
   * 与面板 BOS 组 #chkBosOn 是同一条通道（推图 / 落盘 kline_bos_v1 / 面板回填一次不少）。
   * 参数（摆动长度 / 线宽 / 两色 / 标签）仍回指标面板调，这颗芯片不掺和；关闭后点它恢复的是
   * 当时那套参数（存档原样保留）。 */
  var BC_QUICK_TEXT = 'B/C';
  function bcQuickSync() {
    var on = !!(bosCfg && bosCfg.on);
    var box = $('bcQuick'), tx = $('bcQuickTx');
    if (box && box.classList) { box.classList.toggle('on', on); box.classList.toggle('off', !on); }
    if (tx && tx.textContent !== BC_QUICK_TEXT) tx.textContent = BC_QUICK_TEXT;
    return on;
  }
  function bcQuickToggle() {
    return !!bosPatch({ on: !(bosCfg && bosCfg.on) }).on;
  }
  var bcQuickBound = false;
  function bindBcQuick() {
    bcQuickSync();                                  // 首屏先把芯片与模型对齐
    if (bcQuickBound) return !!(bosCfg && bosCfg.on);
    bcQuickBound = true;
    var main = $('btnBcQuick');
    if (main) main.onclick = function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      bcQuickToggle();
    };
    return !!(bosCfg && bosCfg.on);
  }
  /* 换数据 / 切周期后：把新的闭合 K 线交给图表（chart.setData 之后调用） */
  function bosRefresh() { bosPushToChart(); }

  /* 数值夹取（通用工具，原来的副图分隔条段里也用到它，副图下线后仍被均线周期等调用） */
  function clampNum(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function emaClampLen(v) { return clampNum(Math.round(v), EMA_LEN_MIN, EMA_LEN_MAX); }
  function emaClone(it) {
    return { on: !!it.on, len: emaClampLen(it.len), ms: (it.ms > 0 ? Math.round(it.ms) : 0), color: it.color };
  }

  /* 级别下拉的选项：0 = 当前周期，其后是周期下拉里那些档位（按当前数据集的基础周期换算）。
   * 标签去掉「初始 · 」前缀 —— 作为均线级别时「5分」比「初始 · 5分」清楚。 */
  function emaLevelOpts() {
    var opts = [{ ms: 0, label: '当前周期' }];
    var list = periodOptionList();
    var base = state.baseKInterval || 0;
    for (var i = 0; i < list.length; i++) {
      var ms = list[i].mul * base;
      if (!(ms > 0)) continue;
      /* 基础级别这一档也要留着：在 15 分图上画「5 分级别 EMA20」正是这次需求的场景之一。
       * 它和「当前周期」并不重复 —— 前者锁定级别、切周期不跟着变，后者跟着图表周期走。 */
      opts.push({ ms: ms, label: String(list[i].label).replace(/^初始 · /, '') });
    }
    return opts;
  }
  /* 一条均线对应的**基础K倍数**：0（当前周期）→ 当前周期倍数；否则按毫秒换算 */
  function emaMulOf(it) {
    if (!it || !it.ms) return Math.max(1, state.periodMul || 1);
    var base = state.baseKInterval || 0;
    if (!base) return 1;
    return Math.max(1, Math.round(it.ms / base));
  }
  /* 目标级别的 K 线序列 */
  function emaTargetBars(m) {
    if (m === state.periodMul && state.fullData && state.fullData.length) return state.fullData;
    if (m <= 1) return state.rawData;
    var key = 'm' + m;
    if (emaCacheBars[key]) return emaCacheBars[key];
    var bars = DataUtil.aggNatural(state.rawData, DataUtil.specOf(m, state.baseKInterval));
    emaCacheBars[key] = bars;
    return bars;
  }
  /* 任意K线序列收盘价上的标准 EMA（与 chart._emaArr 逐位同口径） */
  function emaCloses(bars, p) {
    var n = bars.length, out = new Array(n), mult = 2 / (p + 1), sum = 0;
    for (var i = 0; i < n; i++) {
      var c = bars[i].c;
      if (i < p - 1) { out[i] = null; sum += c; }
      else if (i === p - 1) { sum += c; out[i] = sum / p; }
      else out[i] = (c - out[i - 1]) * mult + out[i - 1];
    }
    return out;
  }
  function emaCacheReset() {
    emaCacheBars = {}; emaCacheSeq = {}; emaCacheRaw = state.rawData;
  }
  function emaCacheEnsure() {
    if (emaCacheRaw !== state.rawData) emaCacheReset();
  }
  /* 某条均线的 { starts, vals }（带缓存） */
  function emaSeqFor(it) {
    emaCacheEnsure();
    var m = emaMulOf(it), len = emaClampLen(it.len);
    var key = m + ':' + len;
    if (emaCacheSeq[key]) return emaCacheSeq[key];
    var bars = emaTargetBars(m);
    var vals = emaCloses(bars, len);
    var starts = new Array(bars.length), ends = new Array(bars.length);
    for (var i = 0; i < bars.length; i++) {
      starts[i] = (bars[i]._s != null) ? bars[i]._s : i;
      ends[i] = ((bars[i]._e != null) ? bars[i]._e : i + 1) - 1;
    }
    /* ends[i] = 第 i 根目标K覆盖的**最后一根基K**索引。chart 拿它跟 baseLimit 比，
     * 判断这根目标K有没有收完：没干透就退回上一桶（阶梯口径，见 chart._emaValAt）。 */
    var out = { starts: starts, vals: vals, ends: ends };
    emaCacheSeq[key] = out;
    return out;
  }
  /* 把模型算成 chart 要的形态（改配置 / 换数据 / 切周期后都要走一次） */
  function emaPushToChart() {
    if (!chart || !chart.setEMAs) return;
    emaCacheEnsure();
    var items = [];
    for (var i = 0; i < emaList.length; i++) {
      var it = emaList[i];
      var seq = emaSeqFor(it);
      items.push({
        /* G162：总开关拨掉时**一律推 on:false**，但 it.on 原样留在模型里 ——
         * 拨回来立刻恢复「当时开着的那几条」，不是全开。 */
        on: emaAllOn && !!it.on,
        len: emaClampLen(it.len),
        mul: emaMulOf(it),
        color: normHex(it.color, EMA_COLORS[i % EMA_COLORS.length]),
        vals: seq.vals,
        starts: seq.starts,
        ends: seq.ends            // 目标K覆盖的最后一根基K：chart 用它判断这一桶收完没有
      });
    }
    chart.setEMAs(items);
    /* 每次把配置推给图表都顺手补一次门帘状态：万一 chart 实例被重建，
     * 「隐藏指标」不会因为丢了个字段就自己弹回来。 */
    chart.hideIndicators = indHidden;
    /* 交叉点亮点（G223 起恒开）：chart 实例重建后也不会丢这个字段 */
    chart.showEmaCross = true;
  }
  function emaRead() {
    var e0 = emaList[0] || EMA_DEFAULTS;
    return {
      v: EMA_VER,
      /* G180：总闸状态（true = 显示中）。老档没有这个字段时按「有没有开着的条」推断。 */
      all: !!emaAllOn,
      /* 三个旧字段（第一条）—— 旧版读回与自动化仍在读它们 */
      show: !!e0.on, len: emaClampLen(e0.len), color: normHex(e0.color, EMA_DEFAULTS.color),
      list: emaList.map(function (x, i) {
        return {
          on: !!x.on, len: emaClampLen(x.len), ms: (x.ms > 0 ? Math.round(x.ms) : 0),
          color: normHex(x.color, EMA_COLORS[i % EMA_COLORS.length])
        };
      })
    };
  }
  function emaPersist() {
    try { localStorage.setItem(EMA_KEY, JSON.stringify(emaRead())); } catch (e) { }
  }
  /* 存档归一：只认白名单字段，坏值回落默认；旧版单条档自动迁移成一条 */
  function emaNormList(o) {
    var out = [];
    var src = (o && Object.prototype.toString.call(o.list) === '[object Array]') ? o.list : null;
    if (src && src.length) {
      for (var i = 0; i < src.length && out.length < EMA_MAX; i++) {
        var it = src[i] || {};
        out.push({
          /* 缺 on 字段的老档：回落到出厂默认（G178 起是 false），不再硬写 true */
          on: (typeof it.on === 'boolean') ? it.on : EMA_DEFAULTS.show,
          len: isFinite(it.len) ? emaClampLen(it.len) : EMA_DEFAULTS.len,
          ms: (isFinite(it.ms) && it.ms > 0) ? Math.round(it.ms) : 0,
          color: normHex(it.color, EMA_COLORS[out.length % EMA_COLORS.length])
        });
      }
    }
    if (!out.length) {
      var legacy = (o && typeof o === 'object') ? o : {};
      out.push({
        on: (typeof legacy.show === 'boolean') ? legacy.show : EMA_DEFAULTS.show,
        len: isFinite(legacy.len) ? emaClampLen(legacy.len) : EMA_DEFAULTS.len,
        ms: 0,
        color: normHex(legacy.color, EMA_DEFAULTS.color)
      });
    }
    return out;
  }
  /* 老档一次性迁移（G178）：**老版本档一律先关一次**，参数一条不动。
   * ★ 2026-11-30 第二轮修正：v2 那版写的是「只关从没调过参数的出厂态，改过参数的保留 on」，
   *   用户刷新后照样看到均线（他的档正好改过颜色）⇒ v3 起不看参数了：
   *   只要是老档，进页面就是关的；要看自己拨开，拨开之后（v:3）永不再干预。 */
  function emaMigrate(o) {
    if (!o || typeof o !== 'object' || Number(o.v) === EMA_VER) return o;   // 宽容 v 被写成字符串的情况
    var arr = (Object.prototype.toString.call(o.list) === '[object Array]') ? o.list : null;
    if (arr) {
      for (var i = 0; i < arr.length; i++) {
        if (arr[i] && typeof arr[i] === 'object') arr[i].on = false;
      }
    } else {
      o.show = false;              // v1 更早的单条档 {show,len,color}
    }
    o.all = false;                 // G180：总闸也一起关（老档从来没存过它）
    o.v = EMA_VER;
    return o;
  }
  function emaLoad() {
    var raw = null;
    try { raw = localStorage.getItem(EMA_KEY); } catch (e) { }
    var o = null;
    try { o = raw ? JSON.parse(raw) : null; } catch (e) { o = null; }
    if (!o || typeof o !== 'object') {
      /* 2026-10-10 之前 EMA 只有颜色可配，存在一个独立的键里、值是裸颜色字符串 */
      var legacyColor = null;
      try { legacyColor = localStorage.getItem(EMA_COLOR_LEGACY_KEY); } catch (e) { }
      /* 无档时直接带上 v：它本来就是新口径，不需要“迁移”，也不该因此白写一份档案 */
      o = { v: EMA_VER, show: EMA_DEFAULTS.show, len: EMA_DEFAULTS.len, color: normHex(legacyColor, EMA_DEFAULTS.color) };
    }
    var migrated = (Number(o.v) !== EMA_VER);
    o = emaMigrate(o);
    emaList = emaNormList(o);
    /* ★ 总闸状态（G180）：优先读档里那个 `all`；老档没有这个字段就按「有没有开着的条」
     *   推断（= G178 第二轮的口径）。两个条件都要满足才显示 —— 总闸关着、或者一条都没勾，
     *   图上就是空的。这样「关掉之后刷新」不会自己打开，而「打开之后刷新」也还是开着的。
     * ★ 顺序很重要：**先算出 emaAllOn 再落盘**，否则迁移回写时会用上一轮的旧总闸值，
     *   档里那个 `all` 就跟着错（第一次跑就是栽在这里）。 */
    var storedAll = (typeof o.all === 'boolean') ? o.all : true;
    emaAllOn = storedAll && emaList.some(function (x) { return !!x.on; });
    if (migrated) emaPersist();    // 只有真的迁移了才回写（写下版本号与 current 总闸，之后永不再干预）
    emaPushToChart();
    syncEmaAllUI();
  }

  /* ---------------- 面板行：读 / 写 / 增删 ---------------- */
  /* 级别下拉填选项（保留存档里那些不在当前档位表里的值，别让控件与内存分叉） */
  function fillEmaLevel(sel, ms) {
    if (!sel) return;
    var opts = emaLevelOpts();
    var html = '';
    var has = false;
    for (var i = 0; i < opts.length; i++) {
      if (opts[i].ms === ms) has = true;
      html += '<option value="' + opts[i].ms + '">' + opts[i].label + '</option>';
    }
    sel.innerHTML = html;
    if (!has && ms > 0) {
      var extra = window.document.createElement('option');
      extra.value = String(ms);
      extra.textContent = DataUtil.periodText(ms);
      sel.appendChild(extra);
    }
    sel.value = String(ms || 0);
  }
  /* 动态行（第 2 条起）。真实页面与 DOM 桩都能跑：所有控件都靠闭包引用操作，
   * 不依赖 $('id') —— 桩里的动态节点不会注册进 registry。 */
  function buildEmaRow(idx) {
    var doc = window.document;
    var root = doc.createElement('div');
    root.className = 'ema-row';
    var lab = doc.createElement('label');
    lab.className = 'chk ind-on ema-on';
    var chk = doc.createElement('input');
    chk.type = 'checkbox';
    var txt = doc.createElement('span');
    txt.className = 'ema-on-txt';
    lab.appendChild(chk); lab.appendChild(txt);
    root.appendChild(lab);

    var grid = doc.createElement('div');
    /* ★ 与 index.html 里第 1 行同构：ind-grid + ind-ema（周期 / 级别 / 颜色 三格一行）。
     * 2026-11-27（G162）之前这里只写 'ind-grid'，于是第 2 条起比第 1 行矮一半、控件各占
     * 一行 —— 同一个面板里两种排法，看着像两套不同的东西。 */
    grid.className = 'ind-grid ind-ema';
    var lbLen = doc.createElement('label'); lbLen.textContent = '周期';
    var inpLen = doc.createElement('input');
    inpLen.type = 'number'; inpLen.className = 'ind-num';
    inpLen.min = String(EMA_LEN_MIN); inpLen.max = String(EMA_LEN_MAX); inpLen.step = '1';
    var lbMul = doc.createElement('label'); lbMul.textContent = '级别';
    var selMul = doc.createElement('select'); selMul.className = 'ind-num ema-lv';
    var lbCol = doc.createElement('label'); lbCol.textContent = '颜色';
    var col = doc.createElement('input'); col.type = 'color'; col.className = 'ind-col';
    grid.appendChild(lbLen); grid.appendChild(inpLen);
    grid.appendChild(lbMul); grid.appendChild(selMul);
    grid.appendChild(lbCol); grid.appendChild(col);
    root.appendChild(grid);

    /* 动态行的取色控件接上方格调色板（palette.init 只扫一次，后加的行要自己挂） */
    if (window.Palette && typeof window.Palette.attach === 'function') window.Palette.attach(col);

    var del = doc.createElement('button');
    del.type = 'button'; del.className = 'ema-del'; del.title = '删除这条均线'; del.textContent = '×';
    root.appendChild(del);

    chk.addEventListener('change', function () { emaPatch(idx, { on: !!chk.checked }); });
    inpLen.addEventListener('input', function () {
      var n = parseFloat(inpLen.value);
      if (!isFinite(n)) return;
      emaPatch(idx, { len: n });
    });
    inpLen.addEventListener('change', function () { syncEmaUI(); });
    selMul.addEventListener('change', function () {
      emaPatch(idx, { ms: parseFloat(selMul.value) || 0 });
      releasePickFocus(selMul);                        // G204：选完级别还焦点（否则空格/B/S 全哑）
    });
    col.addEventListener('input', function () {
      var v = normHex(col.value, null);
      if (!v) return;
      emaPatch(idx, { color: v });
    });
    del.addEventListener('click', function () { emaRemove(idx); });
    return { root: root, chk: chk, lbl: txt, len: inpLen, mul: selMul, col: col, del: del };
  }
  /* 重建全部行（增删后调用；第一条永远是 index.html 里的静态控件） */
  function rebuildEmaRows() {
    emaRows = [{
      root: $('emaRowFirst'), chk: $('chkEmaOn'), lbl: null, len: $('inpEmaLen'),
      mul: $('selEmaMul'), col: $('colEma'), del: null
    }];
    var box = $('emaList');
    if (!box || !box.appendChild) return;      // 旧页面 / 精简桩：只保留第一条
    box.innerHTML = '';
    for (var i = 1; i < emaList.length; i++) {
      var row = buildEmaRow(i);
      box.appendChild(row.root);
      emaRows.push(row);
    }
  }
  /* 把模型写回控件（打开面板 / 改完回填 / 恢复默认时调） */
  function syncEmaRows() {
    for (var i = 0; i < emaRows.length && i < emaList.length; i++) {
      var r = emaRows[i], it = emaList[i];
      if (!r || !it) continue;
      if (r.chk) r.chk.checked = !!it.on;
      if (r.lbl) r.lbl.textContent = 'EMA ' + (i + 1);
      if (r.len) r.len.value = String(it.len);
      if (r.mul) fillEmaLevel(r.mul, it.ms || 0);
      if (r.col) r.col.value = normHex(it.color, EMA_COLORS[i % EMA_COLORS.length]);
    }
  }
  function syncEmaUI() {
    /* G171：左上角那颗芯片与面板是同一份状态 —— 增删改一条也要让它跟着变，
     * 而且它不依赖指标面板存不存在，所以放在 indModal 早退之前。 */
    emaQuickSync();
    if (!$('indModal')) return;
    /* 行数与模型条数不一致就重建（读档后 / 增删后 / 换数据集档位变了都走这里） */
    if (emaRows.length !== emaList.length) rebuildEmaRows();
    syncEmaRows();
    syncEmaAllUI();                       // 组头那颗总开关与 emaAllOn 对齐
  }
  /* 改某一条（on / len / ms / color）：即时生效 + 立刻落盘 */
  function emaPatch(idx, patch) {
    var it = emaList[idx];
    if (!it || !patch) return;
    if (patch.on != null) {
      it.on = !!patch.on;
      /* 自己勾开某一条 ⇒ 总闸跟着打开（否则勾了也看不见线，等于死键） */
      if (it.on && !emaAllOn) { emaAllOn = true; syncEmaAllUI(); }
    }
    if (patch.len != null && isFinite(patch.len)) it.len = emaClampLen(patch.len);
    if (patch.ms != null) it.ms = (isFinite(patch.ms) && patch.ms > 0) ? Math.round(patch.ms) : 0;
    if (typeof patch.color === 'string' && patch.color) it.color = normHex(patch.color, it.color);
    emaPushToChart();
    emaPersist();
    /* 界面同步：取色控件跟着模型走（改色来源可能是方格调色板，框里得跟着变） */
    var row = emaRows[idx];
    if (row && row.col) row.col.value = normHex(it.color, row.col.value);
    emaQuickSync();                       // G171：左上角那颗芯片的文案 / 亮暗跟着变
    requestRender();
  }
  function emaAdd() {
    if (emaList.length >= EMA_MAX) { toast('最多 ' + EMA_MAX + ' 条均线', 'err'); return false; }
    if (!emaAllOn) { emaAllOn = true; syncEmaAllUI(); }   // 新加一条就是要看，总闸一并打开
    emaList.push({
      on: true,
      len: 50,                                   // 新加的多半是长周期，默认给 50 省一次输入
      ms: 0,
      color: EMA_COLORS[emaList.length % EMA_COLORS.length]
    });
    rebuildEmaRows();
    syncEmaUI();
    emaPushToChart();
    emaPersist();
    requestRender();
    return true;
  }
  function emaRemove(idx) {
    /* 第一条不可删：它是面板上的静态控件，也是「至少有一条均线」这条口径的落点 */
    if (idx <= 0 || idx >= emaList.length) return false;
    emaList.splice(idx, 1);
    rebuildEmaRows();
    syncEmaUI();
    emaPushToChart();
    emaPersist();
    requestRender();
    return true;
  }
  function emaResetAll() {
    emaAllOn = EMA_DEFAULTS.show;      // 恢复默认 = 回到出厂（不显示），总闸跟着回位
    emaList = [{
      on: EMA_DEFAULTS.show, len: EMA_DEFAULTS.len, ms: EMA_DEFAULTS.ms, color: EMA_DEFAULTS.color
    }];
    rebuildEmaRows();
    syncEmaUI();
    emaPushToChart();
    emaPersist();
    requestRender();
    return emaList.length;
  }
  /* 换数据 / 切周期后重算（chart.setData 之后调用） */
  function emaRefresh() {
    emaCacheReset();
    if (!emaList.length) return;
    emaPushToChart();
  }
  function bindIndicatorModal() {
    macdLoad();                                 // G221：恢复 MACD 副图的配置（无存档则关着、12/26/9、两条线都显示）
    emaLoad();                                  // 恢复已保存的均线配置（无存档则用内置默认）
    bindEmaQuick();                             // G171：左上角那颗均线快捷开关接上（含首屏回填）
    bosLoad();                                  // G224：BOS / CHoCH 的配置（无档 = 出厂默认：关闭）
    bindBcQuick();                              // G229：左上角 B/C 快捷开关接上（含首屏回填）
    var pop = $('indModal');
    var openPop = function () {
      syncMacdUI();                             // G221：MACD 开关 / 三个周期 / 两个 MA 类型 / 两颗显示开关 / 三个色槽
      syncEmaUI();
      syncBosUI();                              // G224：BOS / CHoCH 控件与内存里的配置对齐
      syncIndHideUI();                          // 「隐藏 / 显示指标」按钮的文案与高亮
      syncIndFoldUI();                          // 各组的折叠态（三组都默认收起）
      if (pop) pop.hidden = false;
    };
    var closePop = function () { if (pop) pop.hidden = true; };

    if ($('btnIndicator')) $('btnIndicator').onclick = openPop;
    /* G147：全屏后顶栏不渲染，靠工具栏那颗 #btnIndicatorFs 打开同一个面板 */
    if ($('btnIndicatorFs')) $('btnIndicatorFs').onclick = openPop;
    if ($('btnIndClose')) $('btnIndClose').onclick = closePop;
    if ($('btnIndOk')) $('btnIndOk').onclick = closePop;
    /* 点遮罩空白处也关（和收藏夹那几个弹窗同一套手感） */
    if (pop) pop.addEventListener('mousedown', function (e) { if (e.target === pop) closePop(); });

    /* ---- 折叠箭头（G162 / G213 / G214 / G221）：只翻 aria-expanded / .on 与正文的 hidden，
     * 参数值与指标本身一概不动。默认收起，见 indFold 的初值。
     * 三颗：MACD 副图（G155 起，G221 恢复）、EMA 均线（G162 起）、BOS / CHoCH（G224 加）—— 三组都有可折参数。 ---- */
    if ($('btnFoldMacd')) { $('btnFoldMacd').onclick = function () { indFoldToggle('macd'); }; }
    if ($('btnFoldEma')) { $('btnFoldEma').onclick = function () { indFoldToggle('ema'); }; }
    if ($('btnFoldBos')) { $('btnFoldBos').onclick = function () { indFoldToggle('bos'); }; }


    /* ---- MACD 副图（G221 恢复；口径同 G209；G225 加级别）：开关 + 快线 / 慢线 / 信号三个周期 +
     *      振荡 MA / 信号 MA / 级别 三个下拉 + 两颗线显示开关 + 三个色槽 ----
     * 和均线同一套手感：输入过程中就生效（所见即所得），空框 / 半成品数字先不写，
     * 失焦时用钳制值回填 —— 所以输入框里永远不会留下 0 / NaN / 超界的值。 */
    if ($('chkMacdOn')) {
      $('chkMacdOn').addEventListener('change', function () { macdPatch({ on: !!this.checked }); });
    }
    var macdNums = [
      ['inpMacdFast', 'fast'],
      ['inpMacdSlow', 'slow'],
      ['inpMacdSig', 'sig']
    ];
    for (var mi = 0; mi < macdNums.length; mi++) {
      (function (id, key) {
        var el = $(id);
        if (!el) return;
        el.addEventListener('input', function () {
          var n = parseFloat(this.value);
          if (!isFinite(n)) return;                 // 空框 / 半成品：先不动模型
          var p = {}; p[key] = n;
          macdPatch(p);
        });
        el.addEventListener('change', function () { syncMacdUI(); });   // 失焦回填钳制后的值
      })(macdNums[mi][0], macdNums[mi][1]);
    }
    if ($('selMacdOsc')) {
      $('selMacdOsc').addEventListener('change', function () {
        macdPatch({ osc: this.value });
        releasePickFocus(this);                        // G204
      });
    }
    if ($('selMacdSigType')) {
      $('selMacdSigType').addEventListener('change', function () {
        macdPatch({ sigType: this.value });
        releasePickFocus(this);                        // G204
      });
    }
    /* G225：MACD 级别下拉（0 = 当前周期；选 5 分即在一分钟图上算 5 分钟级别的 MACD） */
    if ($('selMacdMul')) {
      $('selMacdMul').addEventListener('change', function () {
        macdPatch({ ms: parseFloat(this.value) || 0 });
        releasePickFocus(this);                        // G204
      });
    }
    if ($('chkMacdLine')) {
      $('chkMacdLine').addEventListener('change', function () { macdPatch({ lineOn: !!this.checked }); });
    }
    if ($('chkMacdSig')) {
      $('chkMacdSig').addEventListener('change', function () { macdPatch({ sigOn: !!this.checked }); });
    }
    /* 三个色槽（G157 / G209 / G221）：拖动取色器时 input 连续触发 —— 每一下都即时重绘，与均线色槽同一手感。
     * 用 addEventListener（不是 onX），因为要读 this.value。 */
    for (var mc2 = 0; mc2 < MACD_COL_KEYS.length; mc2++) {
      (function (key, id) {
        var el = $(id);
        if (!el) return;
        el.addEventListener('input', function () {
          var v = normHex(this.value, null);
          if (!v) return;                          // 取色器偶尔给出空值：先不动模型
          var p = {}; p[key] = v;
          macdPatch({ col: p });
        });
      })(MACD_COL_KEYS[mc2], MACD_COL_INPUTS[MACD_COL_KEYS[mc2]]);
    }

    /* ---- EMA 控件（2026-11-13：第 1 行静态三件套 + 级别下拉，第 2 条起动态行） ----
     * 第 1 行的控件就是 index.html 里那几个固定 id；动态行的事件在 buildEmaRow 里绑定。 */
    if ($('chkEmaOn')) {
      $('chkEmaOn').addEventListener('change', function () { emaPatch(0, { on: !!this.checked }); });
    }
    if ($('inpEmaLen')) {
      /* 输入过程中就生效（所见即所得）；空框 / 半成品数字先不写，等失焦再用钳制值回填 */
      $('inpEmaLen').addEventListener('input', function () {
        var n = parseFloat(this.value);
        if (!isFinite(n)) return;
        emaPatch(0, { len: n });
      });
      $('inpEmaLen').addEventListener('change', function () { syncEmaUI(); });
    }
    if ($('selEmaMul')) {
      $('selEmaMul').addEventListener('change', function () {
        emaPatch(0, { ms: parseFloat(this.value) || 0 });
        releasePickFocus(this);                        // G204
      });
    }
    if ($('colEma')) {
      $('colEma').addEventListener('input', function () {
        var v = normHex(this.value, null);
        if (!v) return;
        emaPatch(0, { color: v });
      });
    }
    if ($('btnEmaAdd')) {
      $('btnEmaAdd').onclick = function () { emaAdd(); };
    }
    /* ---- BOS / CHoCH 结构突破控件（G224）：每一项即时生效 + 立刻写进 kline_bos_v1 ---- */
    if ($('chkBosOn')) $('chkBosOn').addEventListener('change', function () { bosPatch({ on: !!this.checked }); });
    if ($('chkBosLbl')) $('chkBosLbl').addEventListener('change', function () { bosPatch({ lbl: !!this.checked }); });
    /* 数字框与 EMA 周期同一套口径：输入过程中就生效（所见即所得），
     * 空框 / 半成品数字先不写，等失焦（change）再用钳制值回填。 */
    var bindBosNum = function (id, key) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('input', function () {
        var n = parseFloat(this.value);
        if (!isFinite(n)) return;
        var p = {}; p[key] = n;
        bosPatch(p);
      });
      el.addEventListener('change', function () { syncBosUI(); });
    };
    bindBosNum('inpBosPiv', 'piv');
    bindBosNum('inpBosW', 'w');
    if ($('colBosBull')) {
      $('colBosBull').addEventListener('input', function () {
        var v = normHex(this.value, null);
        if (v) bosPatch({ colBull: v });
      });
    }
    if ($('colBosBear')) {
      $('colBosBear').addEventListener('input', function () {
        var v = normHex(this.value, null);
        if (v) bosPatch({ colBear: v });
      });
    }
    /* 均线总开关（G162）：拨掉＝各条一起藏起来，拨回＝只恢复当时开着的那几条。
     * ★ G180：老档迁移后各条全是关的，这时候把总闸拨开本该「一条都不出来」——
     *   跟芯片 emaQuickToggle 一样做一次死键保护：一条都没勾就把它们都勾上。 */
    if ($('chkEmaAll')) {
      $('chkEmaAll').addEventListener('change', function () {
        var v = !!this.checked;
        if (v && !emaList.some(function (x) { return !!x.on; })) {
          for (var i = 0; i < emaList.length; i++) emaList[i].on = true;
          syncEmaUI();
          emaPersist();
        }
        emaAllApply(v);
      });
    }
    /* 顶部「隐藏指标 / 显示指标」（2026-11-19）：一键盖住 / 放回全部指标。
     * 只翻 chart.hideIndicators 这个门帘，各条均线的勾选状态原样留着。 */
    if ($('btnIndHide')) {
      $('btnIndHide').onclick = function () {
        indHideApply(!indHidden);
        toast(indHidden ? '图表上的指标已隐藏' : '指标已显示');
      };
    }

    if ($('btnIndReset')) {
      $('btnIndReset').onclick = function () {
        emaResetAll();                // 均线回到「一条、默认周期、当前级别、默认色」，总闸回关
        emaAllApply(EMA_DEFAULTS.show);   // G180：出厂默认是「不显示」，恢复默认就该是关的
        macdResetAll();               // G221：MACD 回到「关着、12 / 26 / 9、两条 MA 都 EMA、两线都显示、三色自动」
        bosResetAll();                // G224：BOS / CHoCH 回到出厂（关闭 + 默认参数 / 颜色），随后把图推回关闭态
        indHideApply(false);          // 「恢复默认」= 全部露出来，不能还原成一片空白
        syncEmaUI();
        toast('指标已恢复默认');
      };
    }
  }

  /* ================= 外观面板（2026-10-19）=================
   * 顶栏「外观」按钮 → 居中弹窗 #themeModal。可调：
   *   · 图表背景；
   *   · K 线实体（涨 / 跌）、K 线边框（涨 / 跌）、影线（涨 / 跌）—— 三组各管一段，
   *     实体色只管实心填充、边框色只管描边、影线色只管上下那根针；
   *   · 座右铭文案（回放条最左端那句）。
   * 与「指标」面板同一套口径：每一步都**即时生效**并立刻写进 'kline_theme_v1'，
   * 下次打开自动恢复；读回时只认白名单字段，坏值一律回落默认。
   * 网格 / 刻度 / 十字光标这些中性色不在面板里 —— chart 按底色亮度自动挑深字或浅字。 */
  var THEME_KEY = 'kline_theme_v1';
  var THEME_DEFAULTS = {
    bg: '#131722',
    up: '#e34d59', down: '#2ebd85',
    borderUp: '#e34d59', borderDown: '#2ebd85',
    wickUp: '#e34d59', wickDown: '#2ebd85'
  };
  /* 面板控件 → chart.colors 字段（顺序即界面上的顺序） */
  var THEME_SLOTS = [
    ['colBg', 'bg'],
    ['colCandleUp', 'up'], ['colCandleDn', 'down'],
    ['colBorderUp', 'borderUp'], ['colBorderDn', 'borderDown'],
    ['colWickUp', 'wickUp'], ['colWickDn', 'wickDown']
  ];
  var MOTTO_DEFAULT = '尽管那只鸟还不能展翅翱翔，但总有一天它会迎风高飞';
  var MOTTO_MAX = 24;
  var mottoText = MOTTO_DEFAULT;      // 当前生效的座右铭（空 → 默认那句）

  function themeRead() {
    var o = { motto: mottoText };
    for (var i = 0; i < THEME_SLOTS.length; i++) {
      o[THEME_SLOTS[i][1]] = chart.colors[THEME_SLOTS[i][1]];
    }
    return o;
  }
  function themePersist() {
    try { localStorage.setItem(THEME_KEY, JSON.stringify(themeRead())); } catch (e) { }
  }
  /* 座右铭：换行 / 制表符一律压成空格，超长截断，空值回到默认那句。
   * 返回写入后的最终文本（调用方据此回填输入框）。 */
  function setMotto(txt) {
    var t = String(txt == null ? '' : txt).replace(/[\r\n\t]+/g, ' ').trim();
    if (t.length > MOTTO_MAX) t = t.slice(0, MOTTO_MAX);
    mottoText = t || MOTTO_DEFAULT;
    var el = $('motto');
    if (el) { el.textContent = mottoText; el.title = mottoText; }
    return mottoText;
  }
  function themeLoad() {
    var raw = null;
    try { raw = localStorage.getItem(THEME_KEY); } catch (e) { }
    var o = null;
    try { o = raw ? JSON.parse(raw) : null; } catch (e) { o = null; }
    if (!o || typeof o !== 'object') { setMotto(MOTTO_DEFAULT); return; }
    var cols = {};
    for (var i = 0; i < THEME_SLOTS.length; i++) {
      var k = THEME_SLOTS[i][1];
      var v = normHex(o[k], THEME_DEFAULTS[k]);
      if (v) cols[k] = v;
    }
    chart.setColors(cols);
    setMotto(typeof o.motto === 'string' ? o.motto : MOTTO_DEFAULT);
  }
  /* 局部更新：颜色交给 chart.setColors（它自己会忽略非法值），座右铭走 setMotto */
  function applyTheme(patch) {
    if (!patch || typeof patch !== 'object') return;
    var cols = {}, hasCol = false, i, s;
    for (i = 0; i < THEME_SLOTS.length; i++) {
      s = THEME_SLOTS[i][1];
      if (patch[s] == null) continue;
      var v = normHex(patch[s], null);
      if (!v) continue;
      cols[s] = v; hasCol = true;
    }
    if (hasCol) chart.setColors(cols);
    if (patch.motto != null) setMotto(patch.motto);
    themePersist();
    requestRender();
  }
  /* 把当前生效值写回面板控件（打开面板 / 恢复默认时调用） */
  function syncThemeUI() {
    if (!$('themeModal')) return;
    for (var i = 0; i < THEME_SLOTS.length; i++) {
      var id = THEME_SLOTS[i][0], k = THEME_SLOTS[i][1];
      if ($(id)) $(id).value = normHex(chart.colors[k], THEME_DEFAULTS[k]);
    }
    if ($('inpMotto')) $('inpMotto').value = mottoText;
  }

  /* 开 / 关外观面板（提到模块级：ESC 与侧键屏蔽都要能直接调） */
  function openThemeModal() {
    syncThemeUI();
    var p = $('themeModal');
    if (p) p.hidden = false;
  }
  function closeThemeModal() {
    var p = $('themeModal');
    if (p) p.hidden = true;
  }
  function bindThemeModal() {
    themeLoad();                                   // 先恢复已保存的配色与座右铭
    var pop = $('themeModal');
    var openPop = openThemeModal;
    var closePop = closeThemeModal;

    if ($('btnAppearance')) $('btnAppearance').onclick = openPop;
    if ($('btnThemeClose')) $('btnThemeClose').onclick = closePop;
    if ($('btnThemeOk')) $('btnThemeOk').onclick = closePop;
    if (pop) pop.addEventListener('mousedown', function (e) { if (e.target === pop) closePop(); });

    for (var i = 0; i < THEME_SLOTS.length; i++) {
      (function (id, key) {
        var el = $(id);
        if (!el) return;
        el.addEventListener('input', function () {
          var v = normHex(this.value, null);
          if (!v) return;
          var o = {}; o[key] = v;
          applyTheme(o);
        });
      })(THEME_SLOTS[i][0], THEME_SLOTS[i][1]);
    }

    if ($('inpMotto')) {
      /* 边打边生效：回放条上立刻能看见效果；空串 = 恢复默认那句 */
      $('inpMotto').addEventListener('input', function () {
        applyTheme({ motto: this.value });
      });
      $('inpMotto').addEventListener('change', function () { syncThemeUI(); });
    }

    if ($('btnThemeReset')) {
      $('btnThemeReset').onclick = function () {
        chart.resetColors();
        setMotto(MOTTO_DEFAULT);
        themePersist();
        syncThemeUI();
        requestRender();
        toast('外观已恢复默认');
      };
    }
  }

  /* ================= 鼠标侧键（侧前键 = 选中画线工具「测量」） =================
   * 2026-10-10 第二次调整：「测量」工具**没有**顶部工具栏按钮（那个位置腾给了别的
   * 控件，工具栏要保证单行不换行），它唯一的入口就是这只鼠标侧前键。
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
  var SIDE_BLOCK_MODALS = ['indModal', 'palPop', 'themeModal', 'histWipeModal', 'favModal', 'favDelModal', 'favRmModal', 'fibModal'];
  /* 调色板由 js/palette.js 提供；这里只做一层薄封装，缺了模块就安静降级（不影响其它功能） */
  function paletteOn() { return !!(window.Palette && window.Palette.isOpen && window.Palette.isOpen()); }
  function paletteClose() { if (window.Palette && window.Palette.close) return window.Palette.close(); return false; }
  function bindPalette() {
    if (!window.Palette || !window.Palette.init) return false;
    return window.Palette.init();
  }
  function bindMouseSideButton() {
    function block(e) { e.preventDefault(); e.stopPropagation(); }
    document.addEventListener('mousedown', function (e) {
      if (e.button !== SIDE_KEY_BTN) return;
      block(e);
      /* 回退待选态（G161）：侧键 = 切测量工具，而挑起点期间不能换手 —— 直接不吃这一下
       * （连 preventDefault 都已经做了，浏览器不会因为它去翻页）。 */
      if (rewindOn) return;
      /* 开仓条件 / 平仓复盘这两个面板是**非模态浮层**（遮罩 pointer-events:none），
       * 面板开着鼠标本来就能缩放、平移、画线；键盘快捷键在它们开着时也已放行
       * （见 bindKeys 里的 gateOn / rvOn 分支，2026-10-28）。侧键必须同口径 ——
       * 否则「填「② 进场理由」时想量一下距离」这件事照样做不成。 */
      var sideSkip = {};   // 2026-11-04 精简版：两个面板已剥离，无需跳过
      for (var i = 0; i < SIDE_BLOCK_MODALS.length; i++) {
        var id = SIDE_BLOCK_MODALS[i];
        if (sideSkip[id]) continue;
        var m = $(id);
        if (m && !m.hidden) return;
      }
      setTool('measure');
    }, true);
    document.addEventListener('mouseup', function (e) { if (e.button === SIDE_KEY_BTN) block(e); }, true);
    document.addEventListener('auxclick', function (e) { if (e.button === SIDE_KEY_BTN) block(e); }, true);
  }

  /* ================= 键盘 ================= */
  function bindKeys() {
    /* ★ G196（2026-12-09）：Alt 已**不再是**「拓展」工具的快捷键（用户：「解除 alt 作为斐波那契拓展的
     * 快捷键绑定」）。但这段「吞掉菜单栏」的监听**必须留着** —— 它防的不是快捷键冲突，而是浏览器行为：
     * 「单独按 Alt」会把焦点交给菜单栏，此后应用再也收不到空格 / B / S 等按键，
     * 用户随手按一下 Alt 就会觉得「键盘全废了」。与 Alt 是否绑工具无关，纯防坑。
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
      /* 全屏下 Esc = 先退出全屏（G102 加，G103 改回原生全屏后仍然留着）。
       * 原生全屏时浏览器会先吃掉这一下 keydown，页面根本收不到，这条等于空转；
       * 但 toggleFullscreen 的 **CSS 降级路径**（file:// / iframe 权限策略下 requestFullscreen
       * 失败）拿不到浏览器接管，必须由这里补上，所以不能因为「反正浏览器会吃」就删掉。
       * 位置放所有弹窗分支之前：第一下只退全屏、第二下才做「关弹窗 / 取消画线」等页面动作。 */
      if (e.key === 'Escape' && isFullscreen()) { e.preventDefault(); exitFullscreen(); return; }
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
      /* 焦点是不是停在可输入控件里 —— 面板分支与下面那道通用闸共用同一份判据 */
      var fTag = (e.target && e.target.tagName ? e.target.tagName : '').toLowerCase();
      var inField = (fTag === 'input' || fTag === 'textarea' || fTag === 'select') ||
        !!(e.target && e.target.isContentEditable);
      // 输入框 / 下拉框内不响应快捷键，避免与输入冲突
      if (inField) return;

      var k = normKey(e);

      /* 回退待选态（G161）：键盘只认 Esc（取消），其余快捷键一律不响应 ——
       * 空格会一边推进回放、一边还浮着一根「选起点」的竖线；B/S/C 更会在挑到一半时
       * 把开仓面板弹出来把状态搅乱；Delete 则会顺手删掉一条画线。挑起点是模态动作，
       * 期间除了退出什么都不该发生。 */
      if (rewindOn && k !== 'Escape') return;

      // 固定功能：Delete 删画线，Esc 取消/关闭
      if (k === 'Delete' || k === 'Backspace') {
        /* 锁定的画线不可删（2026-11-01）—— 顺带把「为什么没反应」讲清楚，
         * 否则用户会以为按键失灵 */
        if (drawings.lockedSelected()) { toast('该画线已锁定，先右键「解除锁定」再删除'); return; }
        if (drawings.removeSelected()) { requestRender(); }
        return;
      }
      if (k === 'Escape') {
        /* 回退待选态（G161）：Esc = 取消这次回退，光标与竖线一起回收，数据一个字不动。
         * 排在调色板之前 —— 它是最近一次动作，用户的期待是"先撤掉我刚开的那个"。 */
        if (rewindOn) { rewindExit(); return; }
        /* 调色板是浮在最上面的那一层，Esc 先收它（2026-10-21） */
        if (paletteOn()) { paletteClose(); return; }
        /* 数量输入弹窗开着时先关它（G187）—— 与外观 / 收藏夹那几个弹窗同一手感 */
        if ($('qtyModal') && !$('qtyModal').hidden) { qtyModalClose(); return; }
        /* 外观面板开着时先关它（与收藏夹那几个弹窗同一手感），别连带把画线工具也复位了 */
        if ($('themeModal') && !$('themeModal').hidden) { closeThemeModal(); return; }
        closeCtxMenu();
        /* 画线半成品在身 → 与右键同一条出口（G152）：只放弃这一次，不动已画好的内容 */
        if (pending) { cancelDrawTool(); }
        else { setTool('select'); drawings.selectedId = null; }
        requestRender();
        return;
      }
      /* ★ G196（2026-12-09）：**Alt 不再是「拓展」工具的快捷键**。这里原来有一段
       *   `k === 'Alt' && 干净的 Alt → setTool('fibext')`，随 altSolo / altPrevTool 与失焦回滚
       *   一并删除。「拓展（斐波那契拓展 AB=CD）」工具本身**保留**，仍从工具栏点选，A/B/C 三点成图。
       * ★ 别顺手把上面那个 swallowAltMenu 也删了 —— 它防的是「按一下 Alt 浏览器菜单栏抢走焦点、
       *   之后空格 / B / S 全部失效」，与快捷键无关。于是 Alt 现在是个「按下什么也不发生
       *   （也不会激活菜单栏）」的修饰键。 */
      /* Ctrl+C = 按数量平仓（G187，2026-12-01）：弹出数量输入面板，校验后**部分**平仓。
       * 位置必须在那句「含 Ctrl / Meta / Alt 的组合键一律 return」**之前**，否则永远走不到。
       * 单按 C 仍是全部平仓（见下面的 'c' 分支），两条互不影响。
       * ★ 焦点在输入框时上面那道 inField 闸门已经 return 了 —— 输入框里 Ctrl+C 照旧是复制。 */
      if ((e.ctrlKey || e.metaKey) && !e.altKey && k === 'c') {
        e.preventDefault();
        openCloseQty();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      /* 固定快捷键（不依赖任何配置，始终生效）：
       * B 买入 1 手 / S 卖出 1 手 / C 全部平仓 / 空格 下一根（只前进，无上一根）
       * Z 选中画线工具「线段」 / X 选中画线工具「回撤（斐波那契回撤）」
       * A 选中画线工具「矩形」（2026-10-31 新增，再按 Esc 可回 select）。
       * A 不与任何既有单键冲突（Ctrl+A 全选被上面那句「含 Ctrl / Meta / Alt 一律 return」
       * 挡住；画线工具里没有以 a 开头的键），且 A 不在「面板打开时屏蔽」的 B/S/C 之列 ——
       * 填单时按 A 切矩形与没开面板时一致。 */
      if (k === 'b') { e.preventDefault(); quickOrder('buy'); return; }
      if (k === 's') { e.preventDefault(); quickOrder('sell'); return; }
      if (k === 'c') { e.preventDefault(); quickCloseAll(); return; }
      if (k === 'z') { e.preventDefault(); setTool('segment'); return; }
      if (k === 'x') { e.preventDefault(); setTool('fib'); return; }
      if (k === 'a') { e.preventDefault(); setTool('rect'); return; }
      /* P = 路径（折线）工具（G200，2026-12-13）。单键 p 此前没有被占用
       *（Ctrl+P 打印被上面那句「含 Ctrl / Meta / Alt 一律 return」挡住）。 */
      if (k === 'p') { e.preventDefault(); setTool('path'); return; }
      /* 空格 = 单步 + 长按连播（G218，2026-12-22）：按下立即推一根并进入连播态，
       * 按住期间每 AUTO_STEP_MS 再推一根；keyup（另注册的松开监听）立即停。
       * 按下时浏览器发的自动重复（e.repeat）一律吞掉 —— 连播节拍由 holdTick 自己算。
       * 若「=」自动播放正开着，按空格先把它停掉（手动接管）。 */
      if (k === STEP_KEY) {
        e.preventDefault();
        if (e.repeat) return;
        if (autoOn) autoStop();
        holdStart();
        return;
      }
      /* 「=」= 持续自动播放开关（G217）：按一下开、再按停；Shift+= 打出的 '+' 同效
       * （NumPad 的 = 也是 '='）。e.repeat 吞掉 —— 按住不会反复开关。
       * 推进节拍在 frame() 的 autoTick()。 */
      if (k === AUTO_KEY || k === '+') {
        e.preventDefault();
        if (e.repeat) return;
        autoToggle();
        return;
      }
      /* Tab = 隐藏 / 显示全部已绘制线条（2026-09-30 新增）。
       * 放在「含 Ctrl / Meta / Alt 的组合键一律 return」之后：Ctrl+Tab 切浏览器标签页照旧；
       * preventDefault 必须调 —— 否则焦点会被 Tab 键移到下一个可聚焦元素上，
       * 后续空格 / B / S 全部失效。 */
      if (k === 'Tab') { e.preventDefault(); toggleDrawingsVisible(); return; }
      /* F = 图表全屏 / 退出全屏（2026-10-10 恢复为**固定快捷键**）。
       * 这条原本来自可自定义的 keymap，随「自定义快捷键」功能整体删除而消失；
       * 用户反馈按 F 不再全屏，故在这里以固定键的形式加回来：与工具栏「全屏」
       * 按钮调用同一个 toggleFullscreen()，行为完全一致、不再可改绑。
       * 位置与其它单字符固定键并列 —— 前面的「含 Ctrl / Meta / Alt 的组合键一律
       * return」已经兜住 Ctrl+F 浏览器查找，不会互相抢。 */
      if (k === 'f') { e.preventDefault(); toggleFullscreen(); return; }
      /* Enter = 回到「当前最新一根K线」（G134，2026-11-22）：视口滚回回放前沿、顺带接上跟随。
       * ★ 闸门：焦点停在按钮 / 链接上时不接管 —— 那时 Enter 的语义是「激活该控件」，
       *   抢过来会让「设为默认」「全屏」这类按钮按不动（输入框由上面那道 inField 闸门挡住）。
       * 位置与其它单键并列，前面「含 Ctrl / Meta / Alt 的组合键一律 return」已兜住
       * Shift+Enter / Ctrl+Enter 之类的组合。 */
      if (k === 'Enter') {
        if (fTag === 'button' || fTag === 'a') return;
        e.preventDefault();
        gotoLatestBar();
        return;
      }
    });

    /* ---------- CAPS = 「框选删除」的按住修饰键（G104，2026-11-06） ----------
     * 只跟「按住 / 松开」两件事，**不切任何工具** —— G54 那条「CAPS 不切工具」的结论不变。
     * 单独注册一对监听、不并进上面那个大 keydown，是因为那里有一串闸门
     * （焦点在输入框 / 各种弹窗打开就 return）。CAPS 的按住状态必须在闸门之外照样成立：
     * 否则焦点在输入框里按一下 CAPS、再点回图表，keyup 被闸门吃掉，capsHeld 就卡在 true，
     * 之后每次拖屏幕都变成框选删除 —— 破坏性操作最怕这种卡住的状态。
     * 平台差异：Windows 上 CAPS 的 keydown / keyup 成对派发（按下给 keydown、抬起给 keyup）；
     * 个别平台不发 keyup，因此 window blur 时一并复位（切走窗口本就收不到 keyup）。 */
    document.addEventListener('keydown', function (e) {
      if (e && e.key === 'CapsLock') capsHeld = true;
    });
    document.addEventListener('keyup', function (e) {
      if (e && e.key === 'CapsLock') capsHeld = false;
    });
    /* ★ G218（2026-12-22）：空格松开即停 —— 单独注册、不并进主 keydown 那串闸门，
     * 道理同 CapsLock：按下时焦点可能在输入框 / 弹窗里，keyup 不能被闸门吞掉，
     * 否则 holdOn 卡在 true 就会「松开还在播」。 */
    document.addEventListener('keyup', function (e) {
      var ky = e && e.key;
      if (ky === ' ' || ky === 'Spacebar') holdStop();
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
      var wmC = $('histWipeModal');
      if (wmC && !wmC.hidden) return;                          // 一键删除确认弹窗打开中
      var tag = ((e.target && e.target.tagName) || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (pending) return;                                     // 两段式画线进行中
      if (drawings.selectedId == null) return;                 // 未选中任何画线
      if (drawings.lockedSelected()) { toast('该画线已锁定，先右键「解除锁定」再删除'); return; }
      if (drawings.removeSelected()) { requestRender(); }      // 同 Delete：删除选中项
    });

    /* ★ G196（2026-12-09）：原来这里还有「松开 Alt 复位 altSolo」与「按着 Alt 失焦回滚工具」两段收尾，
     * 随 Alt → 拓展 的绑定一起删除 —— 不再有 Alt 切换，也就没有残留的「拓展」态要回滚。
     * ★ G215（2026-12-21）：播放键改「=」后没有长按态，blur 收尾只剩 CapsLock 一项。 */
    window.addEventListener('blur', function () {
      capsHeld = false;                // CAPS 靠 keyup 复位：失焦收不到 keyup，不复活位会一直停在「按着」
      autoStop();                      // G217：失焦停自动播放（切走窗口不该悄悄继续播）
      holdStop();                      // G218：失焦同样停掉空格长按连播
    });

    /* Shift 水平约束的「实时重放」：
     * 拖动线段/趋势线的端点时，若鼠标静止不动，按下或松开 Shift 不会产生 mousemove，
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
      if (e.key === 'Shift') { replayShiftDrag(true); }    // 按住 Shift：立即施加水平约束
    });
    document.addEventListener('keyup', function (e) {
      if (e.key === 'Shift') { replayShiftDrag(false); }  // 松开 Shift：立即解除，恢复自由跟随
    });
  }

  /* ================= 主循环 ================= */
  function frame(now) {
    /* G217（2026-12-22）：「=」开的持续自动播放回到帧循环 —— autoTick(now) 按 rAF
       时间戳每 AUTO_STEP_MS 推一根；G218：空格长按连播走 holdTick(now)（松开即停）。
       两者都没开时立即返回（零开销）。
       其余仍是渲染节拍：把标脏的面板与画布渲染出来。 */
    autoTick(now);
    holdTick(now);
    if (uiDirty) { renderPanels(); uiDirty = false; }
    if (needsRender) { chart.render(); needsRender = false; }
    /* 回退按钮的可用态（G161）：持仓 / 数据 / 回放位置三样都会变，而它们的变化点分散在
     * 撮合、跳转、换数据各条路径上 —— 与其挨个接线，不如挂在每帧的渲染节拍上，
     * 内部按签名比对，没变就不碰 DOM。 */
    syncRewindBtn();
    syncRandomBtn();                   // 随机起点的可用态（G192：持仓中置灰），同一套签名比对
    requestAnimationFrame(frame);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
