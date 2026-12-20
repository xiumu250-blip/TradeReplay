/* =========================================================
 * trading.js —— 模拟交易引擎
 *  · 市价单 / 限价(Limit)单 / Stop 单
 *  · 每笔订单可带止盈止损（成交后转移到持仓）
 *  · 改单、撤单、平仓、浮动盈亏、成交记录、交易统计
 *  · 同一标的的多笔订单按「合并组」聚合（2026-10-04）
 *  · 每根K线只允许开仓成交一次 + 同时只允许存在一张挂单（2026-10-04）
 *  · **有持仓时禁止再下单（G194，2026-12-05）** —— submit() 第一道闸，
 *    市价 / 限价 / 突破一律拒绝；未成交挂单在有持仓时由 onNewBar 作废。
 *    ★ 这条与「合并组」并不冲突：组与加仓的老代码全部留着服务老数据与回放，
 *      只是页面侧再也产生不了加仓（用户要求「在我有持仓的时候禁止加仓」）。
 * 说明：撮合以"整根K线"为单位（无 tick 数据），采用跳空优先的保守撮合：
 *   若开盘价已越过触发价，按开盘价成交；否则按触发价成交。
 *   同一根K线内同时触及止损和止盈时，保守判定为**先止损**。
 *
 * 【每根K线只允许执行一次交易 · 2026-10-04】
 *   一根K线内**最多产生一笔开仓成交**（市价单与挂单成交合并计数），
 *   因此同一根K线里不可能出现「同根开出多笔持仓」。
 *     · 计数口径 = 开仓成交；**平仓不占用额度**（止盈/止损/手动平仓照常，不受本规则影响）。
 *     · 被规则拦下的开仓不会静默丢弃，submit() 返回 ok:false + 原因文案，由界面提示。
 *     · 挂单在同一根K线里只成交最早挂出的那一张，其余继续挂着等后续K线。
 *   另外，**同一时刻只允许存在一张未成交挂单**：已有挂单时再挂会被拒绝，
 *   需先撤销或等它成交。这两条共同保证了「一根K线一次交易、一根不便多笔持仓」。
 *
 * 【合并组 · 2026-10-04】
 *   同一标的、**同一方向**的多笔成交持仓归入一个合并组（netting 口径）：
 *     · 展示：只画**一条均价线**（手数加权算术平均），不逐笔画各自的 entry 线；
 *     · 保护：组级**唯一**一组 SL/TP（最后设置的那次生效，覆盖全组）；
 *     · 触发：任一档位被 K 线触及 → **一次性平掉组内全部订单**；
 *     · 记账：仍**逐笔**落 trades/fills（每笔独立 entry/exit/pnl/fee），
 *       并带 groupId / groupIdx / groupQty 三个字段标明同属一组，
 *       历史列表因此照旧「按每一笔原始订单分别记录和展示」。
 *   组的划分：方向 + 「上一组被平空之后重新开仓」= 新组。
 *   即同方向的连续加仓一直并入同一组，直到该组被整体平掉为止。
 * ========================================================= */
(function (global) {
  'use strict';

  /* 手数的显示文本（G187）：去掉浮点尾巴与多余的 0，1.00 → "1"、0.30 → "0.3"。
   * ★ 只在文本上用，模型里一律留数值 —— 别在计算路径上调它。 */
  function trimQty(q) {
    if (q == null || !isFinite(q)) return '0';
    var v = Math.round(q * 100) / 100;
    var s = String(v);
    return s.indexOf('.') < 0 ? s : s.replace(/0+$/, '').replace(/\.$/, '');
  }

  /* ---- 开仓条件面板整段下线（G176 移除选项组 → G194，2026-12-05 面板全删）----
   * 下单不再需要填写任何开仓理由，也没有「开仓条件」弹窗：
   *   · 订单 / 持仓 / 成交 / 归档记录不再产生信号K / 进场理由 / 阻力位 / 价格位置
   *     这些面板字段（老记录里已有的原值照旧读得出来，只是新单不再产出）；
   *   · 加仓禁令见文件顶部：submit() 第一道闸 + onNewBar 作废未成交挂单。 */

  function TradingEngine(opts) {
    opts = opts || {};
    this.onChange = opts.onChange || function () { };
    /* ★ 加仓禁令（G194，2026-12-05）：用户要求「在我有持仓的时候禁止加仓」——
     * **默认开启**：有未平仓持仓时任何市价 / 限价 / 突破单一律拒绝（见 submit）。
     * app.js 的 placeOrder 里还有同源的 UI 闸（hasOpenPosition），两道走同一个判据。
     * blockAddon: false 只留给测试构造老场景用，页面永远不开。 */
    this.blockAddon = opts.blockAddon !== false;
    this.reset();
    /* ★ G197（2026-12-09）：当前图表周期毫秒，由 app 的 syncChart() 每次同步。
     * 用途 —— 成交那一刻把它抄进持仓的 periodMs，回答「这笔仓是在哪个周期上开的」。
     * ★ G203（2026-12-19）起「高周期禁播」那道闸撤了（app.js HIGHER_PERIOD_GATE = false），
     *   这个字段照旧记着（老快照兼容 + 闸若改回 true 即刻可用），不再拦播放。
     * ★ 刻意不放进 reset()：它是**外部上下文**而不是引擎状态，重置引擎不等于换了周期；
     *   它也不进 snapshot / restore —— 快照里那段 positions 自己带着开仓周期。 */
    this.periodMs = null;
  }

  TradingEngine.prototype = {

    reset: function () {
      this.orders = [];      // 已成交的也保留在列表里（status=filled/canceled 显示为历史）
      this.positions = [];
      this.fills = [];
      this.trades = [];
      /* 多档止盈（G187，2026-12-01）：组级「N 条止盈线」，每条一个平仓数量。
       * { [groupId]: [{ price:Number, qty:Number|null, fired:Boolean }] }
       * ★ 组本身是 positionGroups() 派生出来的、不入库，所以档位状态只能挂在这里，
       *   并且**必须进 snapshot / restore**（回退后已触发的档要能回到未触发）。
       * qty = null 表示「用户没设置」→ 触发时按默认规则算（首档 1 手、其余全部剩余）。 */
      this.tpTiers = {};
      /* 该组件过几条止盈线（G187）：只增不复用，用来冻结「默认口径」——
       * 第 1 条默认 1 手，第 2 条起默认全部剩余。
       * ★ 不能拿「当前数组长度」判：触发过的档会被移除，数组清空后第 2 条
       *   会重新被当成第 1 条、默认值从「全部剩余」退化成「1 手」（静默改变用户设置过的行为）。 */
      this.tpTierSeq = {};
      this.seq = 1;
      this.realized = 0;
      this.equity = [];      // [{idx, v}] 已实现权益
      this.feePerLot = 0;
      this.multiplier = 1;
      this.currentBar = null;
      this.currentIndex = -1;
      this.peak = 0;
      this.maxDD = 0;
      /* 合并组自增序号（2026-10-04）：groupSeq 只增不复用，
       * 这样历史记录里的 groupId 在整个回放会话内唯一、不会因「两组编号相同」而串组。 */
      this.groupSeq = 0;
      /* 最近一次**开仓成交**所在的K线下标（2026-10-04）：本根K线是否还有开仓额度。
       * 只记开仓，平仓不写入 —— 平仓不占用「每根K线一次交易」的额度。 */
      this.openBarIdx = null;
      /* 平仓批次（2026-10-30）：一次「平仓动作」内的所有成交共用同一个批次号。
       * 平仓复盘里的「离场方式」是**动作级**事实（一次平几笔 = 同一个离场动作），
       * 历史侧靠这个号把整批记录一起写回，避免只写到最后一笔。 */
      this.closeBatchSeq = 0;
      this.__closeBatch = 0;
    },

    /* ---------- 基础 ---------- */
    setBar: function (bar, idx) {
      this.currentBar = bar;
      this.currentIndex = idx;
    },
    price: function () { return this.currentBar ? this.currentBar.c : null; },

    feeOf: function (qty) { return (this.feePerLot || 0) * qty * this.multiplier; },

    /* ---------- 每根K线只允许开仓一次（2026-10-04） ----------
     * 本根K线是否还有开仓额度：只在**开仓成交**时写入 openBarIdx，
     * 平仓（止盈/止损/手动）不写入，因此平仓之后本根若还没开过仓仍可开。
     * 换到下一根K线后 openBarIdx ≠ currentIndex，额度自动恢复。 */
    canOpenHere: function () { return this.openBarIdx !== this.currentIndex; },

    /* 同一时刻只允许存在一张未成交挂单（2026-10-04） */
    canPlaceOrder: function () { return this.pendingOrders().length === 0; },

    /* ---------- 合并组（2026-10-04） ----------
     * 组 = 同方向的一组持仓。取 positionGroups() 派生而非另存一份状态：
     * positions 才是唯一真相，快照/回滚（snapshot / restore）自动跟着走。 */
    _groupIdOf: function (side) {
      for (var i = this.positions.length - 1; i >= 0; i--) {
        if (this.positions[i].side === side) return this.positions[i].groupId;
      }
      return null;
    },

    /* 均价线 = Σ(成交价 × 手数) / Σ手数（手数加权算术平均，不是简单算术平均）。
     * 返回 null 表示该方向当前没有持仓。 */
    avgEntryOf: function (side) {
      var sum = 0, q = 0;
      for (var i = 0; i < this.positions.length; i++) {
        var p = this.positions[i];
        if (p.side !== side) continue;
        sum += p.entry * p.qty; q += p.qty;
      }
      return q > 0 ? sum / q : null;
    },

    /* ---------- 多档止盈（G187，2026-12-01） ----------
     * 需求原话：「拖动止盈线设置止盈；右键止盈线可设置该档平仓数量（0.3 / 0.5 / 1）；
     *   该档数量小于当前持仓时剩余底仓保留，并允许再次从入场线拖动创建第二条止盈线；
     *   第二条未设置数量时默认平掉全部剩余底仓，以此类推第三、第四条。」
     *
     * 口径：
     *   · 组级持有 N 条止盈线，按**由近及远**排序（多单价升序 / 空单价降序）；
     *   · 每条一个 `qty`（手，可小数）。null = 未设置：
     *       档序 0 → 默认 1 手（不足则全平）
     *       档序 ≥1 → 默认平掉**当时的全部剩余**
     *   · 触发时按档序逐档部分平仓，每档只平自己的量，扣完为 0 的成员被移除；
     *   · 触发过的档置 fired=true 并从句柄移除（图上不再画这条线）；
     *   · 组的 `positions[].tp` 恒镜像**第一档**价格 —— 老代码（归档 / 复盘 / 图例）
     *     读 grp.tp 的地方不用改，拿到的就是第一档。
     * ★ 组空了（全平 / 止损 / 手动）→ 档位整组删掉。 */
    MAX_TP_TIERS: 4,

    /* 该组的档位数组（没有就 null，绝不返回空数组 —— 调用方一律判 null 走老路径） */
    _tiersOf: function (gid) {
      var a = this.tpTiers[gid];
      return a && a.length ? a : null;
    },

    /* 该组当前剩余手数（逐笔求和，去浮点尾巴） */
    _remainOf: function (gid) {
      var list = this._membersOf(gid), q = 0;
      for (var i = 0; i < list.length; i++) q += list[i].qty;
      return Math.round(q * 1e6) / 1e6;
    },

    _groupOf: function (gid) {
      var gs = this.positionGroups();
      for (var i = 0; i < gs.length; i++) if (gs[i].id === gid) return gs[i];
      return null;
    },

    /* 由近及远排序：多单价升序、空单价降序（触发顺序 = 数组顺序） */
    _sortTiers: function (gid) {
      var a = this.tpTiers[gid];
      if (!a || a.length < 2) return;
      var g = this._groupOf(gid);
      var buy = !g || g.side === 'buy';
      a.sort(function (x, y) { return buy ? x.price - y.price : y.price - x.price; });
    },

    /* 把第一档价镜像到组内每个成员的 tp 上（供 _close 归档与老代码读 grp.tp） */
    _syncTpMirror: function (gid) {
      var a = this.tpTiers[gid] || [];
      var first = a.length ? a[0].price : null;
      var list = this._membersOf(gid);
      for (var i = 0; i < list.length; i++) list[i].tp = (first != null && first > 0) ? first : null;
    },

    /* 组空了就把档位清掉（组号不会复用，留着只会越积越多） */
    _dropTiersIfFlat: function (gid) {
      if (this._membersOf(gid).length === 0) {
        delete this.tpTiers[gid];
        delete this.tpTierSeq[gid];
      }
    },

    /* 新增一条止盈线（从入场线往外拖）。
     * 返回 { ok, idx, msg }。重复价位拒绝；超过 MAX_TP_TIERS 拒绝。 */
    addTpTier: function (gid, price) {
      var p = parseFloat(price);
      if (!(p > 0)) return { ok: false, msg: '止盈价无效' };
      if (!this._membersOf(gid).length) return { ok: false, msg: '当前没有持仓' };
      var a = this.tpTiers[gid] || (this.tpTiers[gid] = []);
      if (a.length >= this.MAX_TP_TIERS) {
        return { ok: false, msg: '最多 ' + this.MAX_TP_TIERS + ' 条止盈线' };
      }
      var g = this._groupOf(gid);
      /* 同价位（离现有档位不到一个最小价差）视为同一条，避免拖出两条贴在一起的线 */
      for (var i = 0; i < a.length; i++) if (Math.abs(a[i].price - p) < 1e-9) return { ok: false, msg: '该价位已有止盈线' };
      /* 方向校验：多单的止盈必须在均价之上，空单之下（拖反了是止损，不该走到这里） */
      if (g && g.avgEntry > 0) {
        var isUp = p > g.avgEntry;
        if ((g.side === 'buy') !== isUp) return { ok: false, msg: '止盈线要在盈利一侧' };
      }
      a.push({ price: p, qty: null,
        def: ((this.tpTierSeq[gid] || 0) === 0) ? 'one' : 'rest',
        ord: (this.tpTierSeq[gid] || 0),      // 稳定档位号（见 _upsertFirstTier 注释）
        fired: false });
      this.tpTierSeq[gid] = (this.tpTierSeq[gid] || 0) + 1;
      this._sortTiers(gid);
      this._syncTpMirror(gid);
      /* 新增后重新定位这一档的序号（排序后位置会变） */
      var idx = -1;
      for (var j = 0; j < a.length; j++) if (Math.abs(a[j].price - p) < 1e-9) { idx = j; break; }
      this.onChange('structure');
      return { ok: true, idx: idx };
    },

    /* 拖动某一条止盈线改价格（G187）。★ 必须按 tier 定位，不能走 modifyPosition ——
     * 那条路写的是「第一档」，拖第 2、3 条时会把第一条挪走（用户看到的线不动、实际改错档）。 */
    setTierPrice: function (gid, idx, price) {
      var a = this.tpTiers[gid];
      if (!a || !a[idx]) return false;
      var p = parseFloat(price);
      if (!(p > 0)) return false;
      a[idx].price = p;
      a[idx].fired = false;
      this._sortTiers(gid);
      this._syncTpMirror(gid);
      this.onChange('structure');
      return true;
    },

    /* 设置某一档的平仓数量。qty = null / '' 表示「恢复未设置」（走默认规则）。 */
    setTierQty: function (gid, idx, qty) {
      var a = this.tpTiers[gid];
      if (!a || !a[idx]) return { ok: false, msg: '该止盈线已不存在' };
      var remain = this._remainOf(gid);
      var q = (qty === '' || qty == null) ? null : parseFloat(qty);
      if (q != null) {
        if (!(q > 0)) return { ok: false, msg: '平仓数量必须大于 0' };
        if (!isFinite(q)) return { ok: false, msg: '平仓数量无效' };
        q = Math.round(q * 100) / 100;                       // 最小 0.01 手
        if (q > remain + 1e-9) {
          return { ok: false, msg: '超出可平数量（当前 ' + trimQty(remain) + ' 手）' };
        }
      }
      a[idx].qty = q;
      this.onChange('structure');
      return { ok: true, qty: q };
    },

    /* 删掉某一档 */
    removeTier: function (gid, idx) {
      var a = this.tpTiers[gid];
      if (!a || !a[idx]) return false;
      a.splice(idx, 1);
      if (!a.length) delete this.tpTiers[gid];
      this._syncTpMirror(gid);
      this.onChange('structure');
      return true;
    },

    /* 某一档实际要平多少：显式 qty 优先，否则按**创建时**的默认口径。
     * ★ 默认值用冻结的 def 而不是「当前数组下标」：触发过的档会被移除、下标会前移，
     *   按下标算会让「第二条默认全平」变成「第二条默认 1 手」（用户设过的东西凭空变了）。 */
    _tierQty: function (tier, remain) {
      var q;
      if (tier.qty != null && tier.qty > 0) q = tier.qty;
      else q = (tier.def === 'rest') ? remain : 1;           // 首条默认 1 手，之后默认全部剩余
      if (q > remain) q = remain;
      return Math.round(q * 1e6) / 1e6;
    },

    /* 派生出的合并组视图：[{id, side, qty, avgEntry, sl, tp, tps, remain, members, firstEntryIdx}]
     * sl / tp 取组内「最后一个被设置过该字段的成员」的值 —— 对应「最后设置的那次生效、覆盖全组」。
     * 逐笔 modifyPosition 写回所有成员，因此组内本来就一致；这里再取一次是为了
     * 兼容「先建仓、后加仓、加仓那笔自带 SL/TP」这种由订单带来的覆盖。 */
    positionGroups: function () {
      var map = {}, order = [], i;
      for (i = 0; i < this.positions.length; i++) {
        var p = this.positions[i];
        var g = map[p.groupId];
        if (!g) {
          g = map[p.groupId] = {
            id: p.groupId, side: p.side, qty: 0, _sum: 0,
            sl: null, tp: null, members: [], firstEntryIdx: p.entryIdx
          };
          order.push(g);
        }
        g.qty += p.qty; g._sum += p.entry * p.qty;
        if (p.sl != null && p.sl > 0) g.sl = p.sl;
        if (p.tp != null && p.tp > 0) g.tp = p.tp;
        g.members.push(p);
        if (p.entryIdx < g.firstEntryIdx) g.firstEntryIdx = p.entryIdx;
      }
      for (i = 0; i < order.length; i++) {
        order[i].avgEntry = order[i].qty > 0 ? order[i]._sum / order[i].qty : null;
        delete order[i]._sum;
        /* 多档止盈（G187）：附带该组的止盈线数组（由近及远），没有就是 null。
         * 绘制 / 命中 / 右键都在它上面遍历；g.tp 仍等于第一档价（镜像），老代码照旧。 */
        var tl = this.tpTiers[order[i].id];
        order[i].tps = (tl && tl.length) ? tl : null;
        order[i].remain = order[i].qty;
      }
      return order;
    },

    floating: function () {
      var p = this.price();
      if (p == null) return 0;
      var f = 0;
      for (var i = 0; i < this.positions.length; i++) {
        var pos = this.positions[i];
        f += (p - pos.entry) * pos.qty * (pos.side === 'buy' ? 1 : -1) * this.multiplier;
      }
      return f;
    },
    equityNow: function () { return this.realized + this.floating(); },

    /* ---------- 下单：不做任何开仓条件校验（开仓面板 G194 起已整段删除） ---------- */

    /* ---------- 下单 ---------- */
    submit: function (spec) {
      /* ★★ G194 第一道闸：**有持仓禁止加仓**（2026-12-05，用户明确要求）。
       * 判据用 positionGroups()（与 app.js 的 hasOpenPosition() 同一个函数、同一口径），
       * 所以界面与引擎永远一致：界面显示「有持仓」时，这里一定也拒。
       * 市价 / 限价 / 突破一律拒绝 —— 没有「同向才算加仓」的例外，反向也不行：
       * 用户要的是「一次只做一笔」，平掉之后才能再开。
       * 返回结构与既有错误一致（ok:false + msg + addon:true），由调用方 toast。 */
      if (this.blockAddon && this.positionGroups().length) {
        return { ok: false, msg: '已有持仓，禁止加仓（请先平仓）', addon: true };
      }
      var qty = parseFloat(spec.qty);
      if (!(qty > 0)) return { ok: false, msg: '请填写正确的数量' };
      if (this.currentBar == null) return { ok: false, msg: '暂无行情数据' };

      /* 交易规则（2026-10-04）
       *   ① 同一时刻只允许存在一张未成交挂单 —— 已有挂单时再挂直接拒绝；
       *   ② 每根K线只允许开仓成交一次 —— 本根已经成交过开仓就拒绝下一笔。
       * 两条都返回 ok:false + 原因，由调用方 toast 出来，绝不静默吞掉。 */
      var wantType = spec.type || 'market';
      if (wantType !== 'market' && !this.canPlaceOrder()) {
        return { ok: false, msg: '同时只允许挂一张委托单，请先撤销或等它成交' };
      }
      if (wantType === 'market' && !this.canOpenHere()) {
        return { ok: false, msg: '本根K线已交易过，每根K线只允许执行一次交易' };
      }

      /* G176（2026-11-30）：交易类型整段下线 —— 子项数组、叶子值、合成文字三个字段
       * 一律不再写进订单（G97~G175 期间由 normSubs 算「合法且按值域排序」的数组）。 */
      var o = {
        id: this.seq++,
        type: spec.type || 'market',        // market | limit | stop
        side: spec.side,                    // buy | sell
        qty: qty,
        price: spec.price != null && spec.price !== '' ? parseFloat(spec.price) : null,
        sl: spec.sl != null && spec.sl !== '' ? parseFloat(spec.sl) : null,
        tp: spec.tp != null && spec.tp !== '' ? parseFloat(spec.tp) : null,
        /* 订单只记「这笔交易本身」：不再产出信号K / 进场理由 / 阻力位 / 价格位置。 */
        orderKind: spec.orderKind === 'breakout' ? 'breakout' : 'market',
        status: 'pending',
        createdIdx: this.currentIndex,
        createdTime: this.currentBar.t,
        filledIdx: null,
        filledTime: null,
        fillPrice: null
      };

      if (o.type === 'market') {
        o.fillPrice = this.price();
        this._fill(o, o.fillPrice, this.currentIndex, '市价成交');
      } else {
        if (!(o.price > 0)) return { ok: false, msg: '请填写挂单价格' };
        this.orders.push(o);
      }
      this.onChange('structure');
      return { ok: true, id: o.id };
    },

    modifyOrder: function (id, patch) {
      var o = this._order(id);
      if (!o || o.status !== 'pending') return false;
      if (patch.price != null && patch.price !== '') { var p = parseFloat(patch.price); if (p > 0) o.price = p; }
      if (patch.qty != null && patch.qty !== '') { var q = parseFloat(patch.qty); if (q > 0) o.qty = q; }
      if (patch.sl !== undefined) o.sl = patch.sl === '' || patch.sl == null ? null : parseFloat(patch.sl);
      if (patch.tp !== undefined) o.tp = patch.tp === '' || patch.tp == null ? null : parseFloat(patch.tp);
      if (patch.type) o.type = patch.type;
      this.onChange('structure');
      return true;
    },
    cancelOrder: function (id) {
      var o = this._order(id);
      if (!o || o.status !== 'pending') return false;
      o.status = 'canceled';
      this.onChange('structure');
      return true;
    },
    cancelAll: function () {
      var n = 0;
      for (var i = 0; i < this.orders.length; i++) {
        if (this.orders[i].status === 'pending') { this.orders[i].status = 'canceled'; n++; }
      }
      if (n) this.onChange('structure');
      return n;
    },

    /* 改持仓的止盈止损：**整组生效**（合并组口径，2026-10-04）。
     * 传 id 时定位到该持仓所属的合并组，把 sl 写回组内每一个成员。
     * ★ G187（2026-12-01）起 tp 不再是「一个数」而是「N 条止盈线」：
     *   · 传了 tp 且 > 0 → 改/建**第一档**（拖均价线设止盈走的就是这条路）；
     *   · 传了 tp = null / '' → 清空全组止盈线；
     *   · 不传 tp → 一根都不动。 */
    modifyPosition: function (id, patch) {
      var p = this._position(id);
      if (!p) return false;
      var list = this._membersOf(p.groupId);
      if (!list.length) list = [p];
      if (patch.sl !== undefined) {
        var sv = patch.sl === '' || patch.sl == null ? null : parseFloat(patch.sl);
        for (var i = 0; i < list.length; i++) list[i].sl = sv;
      }
      if (patch.tp !== undefined) {
        var tv = patch.tp === '' || patch.tp == null ? null : parseFloat(patch.tp);
        if (tv != null && tv > 0) this._upsertFirstTier(p.groupId, tv);
        else delete this.tpTiers[p.groupId];
        this._syncTpMirror(p.groupId);
      }
      this.onChange('structure');
      return true;
    },

    /* 改第一档（没有就建一条）。数量不传 = 保持「未设置」。
     * ★ 创建时**不能无条件把 tpTierSeq 重置为 1** —— 组里第一条已经触发并移除后，
     *   用户再建的那条是「第二条」，默认口径必须是「全部剩余」；覆盖计数会让它退回「1 手」。 */
    _upsertFirstTier: function (gid, price) {
      var a = this.tpTiers[gid];
      if (a && a.length) {
        a[0].price = price;
        a[0].fired = false;
        this._sortTiers(gid);
      } else {
        this.tpTierSeq[gid] = (this.tpTierSeq[gid] || 0) + 1;
        this.tpTiers[gid] = [{
          price: price, qty: null,
          def: (this.tpTierSeq[gid] > 1) ? 'rest' : 'one',
          /* ord = 这条线是这笔交易的**第几档**（0 起，只增不复用）。
           * 别拿数组下标当档位号：触发过的档会被移出数组，下标会从头再来，
           * 于是「第二条止盈线」的记录里会写成「第 0 档」，回看时两条线分不清谁先谁后。 */
          ord: (this.tpTierSeq[gid] || 1) - 1,
          fired: false
        }];
      }
    },
    /* 平掉一笔 → **实际平掉它所在的整个合并组**（2026-10-04）。
     * 返回被平掉的持仓笔数（组内成员数），调用方据此提示。 */
    closePosition: function (id) {
      var p = this._position(id);
      if (!p || this.price() == null) return 0;
      /* 一次平仓动作 = 一个批次（2026-10-30）：平掉的那一组（可能含多笔）共用同一个号 */
      this.__closeBatch = ++this.closeBatchSeq;
      var n = this._closeGroup(p.groupId, this.price(), this.currentIndex, '手动平仓');
      this._dropTiersIfFlat(p.groupId);
      this.onChange('structure');
      return n;
    },

    /* 按数量手动平仓（G187，2026-12-01；Ctrl+C 面板用）。
     * qty <= 0 / 非数字 / 超过可平数量一律拒绝，**绝不静默当成全平** ——
     * 用户明确要求「校验输入数量为正且不超过可平仓数量，避免误触全平」。
     * 返回 { ok, msg, qty, full }。 */
    closePositionQty: function (id, qty) {
      var p = this._position(id);
      if (!p) return { ok: false, msg: '当前没有持仓' };
      if (this.price() == null) return { ok: false, msg: '暂无行情数据' };
      var remain = this._remainOf(p.groupId);
      var raw = (qty === '' || qty == null) ? NaN : parseFloat(qty);
      if (!isFinite(raw)) return { ok: false, msg: '请输入平仓数量' };
      var q = Math.round(raw * 100) / 100;
      if (!(q > 0)) return { ok: false, msg: '平仓数量必须大于 0' };
      if (q > remain + 1e-9) {
        return { ok: false, msg: '超出可平数量（最多 ' + trimQty(remain) + ' 手）' };
      }
      var price = this.price(), idx = this.currentIndex;
      this.__closeBatch = ++this.closeBatchSeq;
      var full = (q >= remain - 1e-9);
      if (full) {
        this._closeGroup(p.groupId, price, idx, '手动平仓');
      } else {
        this._closePart(p.groupId, q, price, idx, '手动平仓', null);
      }
      this._dropTiersIfFlat(p.groupId);
      this.onChange('structure');
      return { ok: true, qty: full ? remain : q, full: full, remain: full ? 0 : Math.round((remain - q) * 1e6) / 1e6 };
    },

    closeAll: function () {
      if (this.price() == null) return 0;
      var n = 0, seen = {};
      var gs = this.positionGroups();
      /* 「一键全平」是一次动作 → 所有组共用同一个批次号 */
      if (gs.length) this.__closeBatch = ++this.closeBatchSeq;
      for (var i = 0; i < gs.length; i++) {
        if (seen[gs[i].id]) continue;
        seen[gs[i].id] = 1;
        n += this._closeGroup(gs[i].id, this.price(), this.currentIndex, '手动平仓');
        this._dropTiersIfFlat(gs[i].id);
      }
      if (n) this.onChange('structure');
      return n;
    },

    /* ---------- 每根新K线：撮合 + 止盈止损 ---------- */
    onNewBar: function (bar, idx) {
      this.currentBar = bar;
      this.currentIndex = idx;
      var changed = false;

      /* ★ G194 加仓禁令的另一半（2026-12-05）：有持仓时把还没成交的挂单**作废**，
       * 不让它在后面某根 K 线悄悄成交变成加仓。
       * 为什么会有这种并存：submit() 只拦「下单这一刻已有持仓」，而「先挂限价单、
       * 再市价开一笔」是合法序列 —— 市价那刻没有持仓，过了闸；挂单还在队列里等着。
       * 剩下这一路必须在这里兜住，否则用户会莫名其妙多出一笔加仓。
       * 标记 blockedAddon 只作留档（列表里仍能看到「已撤销」），不参与任何判定。 */
      if (this.blockAddon && this.positionGroups().length) {
        for (var c = 0; c < this.orders.length; c++) {
          if (this.orders[c].status === 'pending') {
            this.orders[c].status = 'canceled';
            this.orders[c].blockedAddon = true;
            changed = true;
          }
        }
      }

      // 1) 挂单撮合 —— 每根K线只允许一笔开仓成交：本根已成交过就整段跳过，
      //    剩下满足条件的挂单**继续挂着**等后续K线，不会失效也不会被丢掉。
      for (var i = 0; i < this.orders.length && this.canOpenHere(); i++) {
        var o = this.orders[i];
        if (o.status !== 'pending') continue;
        var fp = this._matchPending(o, bar);
        if (fp != null) { this._fill(o, fp, idx, o.type === 'limit' ? '限价成交' : 'Stop成交'); changed = true; }
      }

      // 2) 持仓止盈止损 —— **按合并组判定**（2026-10-04）：
      //    同方向的一组持仓共享一组 SL/TP（均价线上的那两条），任一档位被触及
      //    就一次性平掉组内全部订单。当根K线才开的仓不参与，避免同根即进即出。
      //    ★ G187（2026-12-01）：止盈改成「N 条止盈线、逐条部分平仓」——
      //    一根 K 线跨越几档就平几档（由近及远），止损仍是一次性全平且**优先判定**。
      var gs = this.positionGroups();
      for (var g = 0; g < gs.length; g++) {
        var grp = gs[g];
        if (grp.firstEntryIdx === idx) continue;
        var ex = this._matchExit(grp, bar);
        /* 止盈 / 止损触发的平仓也是「一次动作」：每组单独一个批次号，
         * 同一根K线里被不同档位打掉的两组不会互相串（批次号各不相同）。 */
        if (ex) {
          this.__closeBatch = ++this.closeBatchSeq;
          if (ex.reason === '止盈' && ex.tp && ex.tp.length) this._fireTpTiers(grp, ex.tp, idx);
          else this._closeGroup(grp.id, ex.price, idx, ex.reason);
          this._dropTiersIfFlat(grp.id);
          changed = true;
        }
      }
      if (changed) this.onChange('structure');
      return changed;
    },

    _matchPending: function (o, bar) {
      var bo = bar.o, bh = bar.h, bl = bar.l;
      if (o.side === 'buy') {
        if (o.type === 'limit') {
          if (bo <= o.price) return bo;          // 跳空低开，按开盘价成交
          if (bl <= o.price) return o.price;
        } else {
          if (bo >= o.price) return bo;          // 跳空高开
          if (bh >= o.price) return o.price;
        }
      } else {
        if (o.type === 'limit') {
          if (bo >= o.price) return bo;
          if (bh >= o.price) return o.price;
        } else {
          if (bo <= o.price) return bo;
          if (bl <= o.price) return o.price;
        }
      }
      return null;
    },

    /* 止盈止损判定（入参是**合并组**而不是单笔持仓，2026-10-04）：
     * 方向取组方向，止损取组级 sl（最后设置的那次生效、覆盖全组）。
     * 判定规则与合并前逐笔口径完全一致：跳空按开盘价、否则按触发价，
     * 同根同时触及 SL 与 TP 时保守判为止损。
     * ★ G187（2026-12-01）：止盈改成 N 条线 —— 返回的 tp 是**命中档位列表**
     *   [{tier, price}]（按档序 = 由近及远）。没有档位时走老路径（单档 tp、整组全平），
     *   tp 返回 null，调用方据此选 _closeGroup。 */
    _matchExit: function (grp, bar) {
      var bo = bar.o, bh = bar.h, bl = bar.l;
      var dir = grp.side === 'buy' ? 1 : -1;
      var sl = null;
      if (grp.sl != null && grp.sl > 0) {
        if (dir > 0) { if (bo <= grp.sl) sl = bo; else if (bl <= grp.sl) sl = grp.sl; }
        else { if (bo >= grp.sl) sl = bo; else if (bh >= grp.sl) sl = grp.sl; }
      }
      if (sl != null) return { price: sl, reason: '止损', tp: null };   // 同根同时触及，保守判为止损

      /* 多档止盈：一根 K 线里 [low, high] 跨越了几条线就触发几条。
       * 只判「最高/最低是否够得着」，不看收盘 —— 否则一根长上影穿过两条线时
       * 只会认最后一条，中间那条永远不触发。 */
      var tiers = this._tiersOf(grp.id);
      if (tiers) {
        var hits = [], i, t, px;
        for (i = 0; i < tiers.length; i++) {
          t = tiers[i];
          if (t.fired || !(t.price > 0)) continue;
          px = null;
          if (dir > 0) { if (bo >= t.price) px = bo; else if (bh >= t.price) px = t.price; }
          else { if (bo <= t.price) px = bo; else if (bl <= t.price) px = t.price; }
          if (px != null) hits.push({ tier: i, price: px });
        }
        if (hits.length) return { price: hits[0].price, reason: '止盈', tp: hits };
        return null;
      }

      /* 老路径（没有档位）：组级单档 tp，整组全平，行为与 G187 之前完全一致 */
      var tp = null;
      if (grp.tp != null && grp.tp > 0) {
        if (dir > 0) { if (bo >= grp.tp) tp = bo; else if (bh >= grp.tp) tp = grp.tp; }
        else { if (bo <= grp.tp) tp = bo; else if (bl <= grp.tp) tp = grp.tp; }
      }
      if (tp != null) return { price: tp, reason: '止盈', tp: null };
      return null;
    },

    /* 逐档部分平仓（G187）。hits 来自 _matchExit，已按档序由近及远。
     * 每档只平自己的量；平完把该档从柄上移除（图上那条线随之消失）。
     * 返回实际平掉的档数。 */
    _fireTpTiers: function (grp, hits, idx) {
      var tiers = this._tiersOf(grp.id);
      if (!tiers) return 0;
      var remain = this._remainOf(grp.id);
      var n = 0;
      for (var i = 0; i < hits.length; i++) {
        var h = hits[i], t = tiers[h.tier];
        if (!t || t.fired) continue;
        var q = this._tierQty(t, remain);
        if (!(q > 1e-9)) { t.fired = true; continue; }        // 已无量可平：标掉防重复
        /* 记 tpTier 用档自身的 ord（稳定序号），不用 h.tier（当根数组下标）——
         * 第一条触发后被移出数组，第二条的 h.tier 会重新变回 0。 */
        this._closePart(grp.id, q, h.price, idx, '止盈', t.ord == null ? h.tier : t.ord);
        remain = Math.round((remain - q) * 1e6) / 1e6;
        t.fired = true;
        n++;
        if (!(remain > 1e-9)) break;
      }
      /* 触发过的档移出柄；没触发的留着继续等（含本根没够着的那几条） */
      var rest = [];
      for (var j = 0; j < tiers.length; j++) if (!tiers[j].fired) rest.push(tiers[j]);
      if (rest.length) this.tpTiers[grp.id] = rest;
      else delete this.tpTiers[grp.id];
      this._syncTpMirror(grp.id);
      return n;
    },

    /* 部分平仓（G187）：按组内**先开先平**扣量，扣到 0 的成员整笔移除。
     * FIFO 而不是「按比例摊到每笔」—— 历史记录是按每一笔原始订单分别展示的，
     * 摊平会把原始订单边界抹掉，复盘时再也说不清「我第一笔进的是哪条」。 */
    _closePart: function (gid, qty, price, idx, reason, tier) {
      var list = this._membersOf(gid);
      var need = this._tierQtyRound(qty), n = 0, i;
      /* 先算这次要动几笔，供 groupQty 归档（与 _closeGroup 的口径一致） */
      var plan = [], tmp = need;
      for (i = 0; i < list.length && tmp > 1e-9; i++) {
        var tk = Math.min(list[i].qty, tmp);
        if (!(tk > 1e-9)) continue;
        plan.push({ p: list[i], take: tk });
        tmp = Math.round((tmp - tk) * 1e6) / 1e6;
      }
      var cnt = plan.length;
      for (i = 0; i < cnt; i++) plan[i].p.__gQty = cnt;
      for (i = 0; i < cnt; i++) {
        this._close(plan[i].p, price, idx, reason, plan[i].take, tier);
        n++;
      }
      return n;
    },

    _tierQtyRound: function (q) {
      var v = Math.round(q * 1e6) / 1e6;
      return v > 0 ? v : 0;
    },

    /* ---------- 内部：成交 / 平仓 ---------- */
    _fill: function (o, price, idx, reason) {
      /* 开仓成交记账：本根K线的开仓额度用掉了（下一根自动恢复）。
       * 只有开仓走这里，平仓走 _close —— 所以平仓不占用「每根K线一次交易」的额度。 */
      this.openBarIdx = idx;
      o.status = 'filled';
      o.fillPrice = price;
      o.filledIdx = idx;
      o.filledTime = this.currentBar ? this.currentBar.t : null;

      // 周期无关的成交桶基础K区间 [bs, be)：切周期后用它按成交价在当前周期里二次定位，
      // 避免整数往返只落回桶首那一根（见 app.js refineEngineIdx / remapEngineIndices）。
      var bk = this.currentBar;
      var bs = (bk && bk._s != null) ? bk._s : null;
      var be = (bk && bk._e != null) ? bk._e : null;

      var fee = this.feeOf(o.qty);
      /* 合并组归属（2026-10-04）：同方向已有持仓 → 并入那一组（连续加仓）；
       * 该方向当前空仓 → 新开一组。多空各自成组，互不合并。 */
      var gid = this._groupIdOf(o.side);
      if (gid == null) gid = ++this.groupSeq;
      var pos = {
        id: this.seq++,
        orderId: o.id,
        groupId: gid,                         // 所属合并组（组级 SL/TP + 一次平全组）
        gOrd: this._membersOf(gid).length + 1, // 组内序号（按并入顺序，一笔只平一次）
        side: o.side,
        qty: o.qty,
        entry: price,
        entryIdx: idx,
        entryTime: o.filledTime,
        entryBs: bs, entryBe: be,          // 开仓桶基础K区间（周期无关）
        /* G197（2026-12-09）：开仓那一刻的图表周期（毫秒），由 app 同步进来的
         * engine.periodMs 抄下。G197 曾据此「切到更高周期不许播放」，G203（2026-12-19）
         * 用户要求允许高周期播放 ⇒ 闸撤下（app.js HIGHER_PERIOD_GATE = false），
         * 字段照旧记着、老快照没有这个字段就是 null。 */
        periodMs: this.periodMs > 0 ? this.periodMs : null,
        sl: o.sl, tp: o.tp,
        /* ★ G194：持仓里也不再带 resistance / priceMove / signalK（面板产物）。
         * 老记录的这三个字段照旧读得出，只是新持仓不再产出。
         * 合并组仍按「同方向并入」的老口径算，但 G194 起有持仓就禁止下单，
         * 一个组在页面上永远只剩一笔 —— 这段逻辑留着服务老数据与回放。 */
        orderKind: o.orderKind || '',
        fee: fee,
        /* G189（2026-12-01）延迟结算：开仓原始手数 + 已发生的离场段。
         * exitSegs 随持仓走并随 snapshot/restore 一起回滚（positions 整块序列化），
         * 全部平完时由 _settlePosition 汇总成**一条** trade。 */
        entryQty: o.qty,
        exitSegs: []
      };
      this.positions.push(pos);
      /* 加仓那笔若自带 SL/TP → 视为「最后一次设置」，按组级统一口径**整体同步全组**。
       * 同步的是「合并后的组级档位」而不是「这笔填了哪几项」：
       *   组级档位 = 组内已有档位 ∪ 这笔带来的档位（带的覆盖、不带的不抹）。
       * 这样组内每一笔的 sl / tp 都与组级完全一致 —— 均价线上只有一条 SL、一条 TP，
       * 而逐笔 positions 里的值也与之一致，不会出现「组有止损、这笔自己却是空档」。 */
      if ((o.sl != null && o.sl > 0) || (o.tp != null && o.tp > 0)) {
        var gs = this.positionGroups();
        for (var gi = 0; gi < gs.length; gi++) {
          if (gs[gi].id !== gid) continue;
          var gsl = gs[gi].sl, gtp = gs[gi].tp;
          if (o.sl != null && o.sl > 0) gsl = o.sl;
          if (o.tp != null && o.tp > 0) gtp = o.tp;
          this.modifyPosition(pos.id, { sl: gsl, tp: gtp });
          break;
        }
      }
      this.fills.push({
        id: this.seq++, orderId: o.id, positionId: pos.id,
        idx: idx, time: o.filledTime, side: o.side, qty: o.qty,
        price: price, type: o.type, action: 'open', fee: fee, reason: reason,
        bs: bs, be: be                      // 开仓桶基础K区间（周期无关）
      });
      this.realized -= fee;
      this._pushEquity(idx);
    },

    /* 平仓（G187 起支持「只平一部分」）。
     * partQty 为空 / 不小于持仓 → 整笔平掉（老行为，逐字节不变）；
     * partQty 小于持仓 → 平掉这么多、剩余留在 positions 里继续持有。
     * 每一段都独立写一条 trades + 一条 fills，pnl 只按这一段算 ——
     * 历史列表照旧一笔一条，只是同一笔原始订单可能出现多条「部分平仓」记录。 */
    /* 平仓（G187 起支持「只平一部分」；G189 起改为**延迟结算**）。
     *
     * ★★ G189（2026-12-01）用户口径：「分批止盈时，每次触发只更新离场状态，不立即结算；
     *   仅当该笔交易的所有仓位全部平仓后，才统一执行结算，且历史记录中只写入一笔交易结算记录。」
     *
     * 于是分两段走：
     *   · 还有剩余（qtyAfter > 0）→ 只把这个离场段记进 pos.exitSegs、写一条 fills
     *     （成交明细不能丢：回看要按段画连线），**不写 trades、不动 realized、不推 equity**。
     *   · 扣到 0 → 把最后这一段也记上，再 _settlePosition 一次性结算：
     *     只写**一条** trade、realized 一次性加上所有段之和、equity 只推一个点。
     *
     * 为什么不能像 G187 那样每段写一条 trade：那样一笔开仓会变成 N 条「离场记录」，
     * 历史里看着像 N 次独立交易，统计的胜率分母也跟着虚增；而用户要的是
     * 「一笔交易 = 一条结算记录，多次止盈只体现在连线上」。
     *
     * partQty 为空 / 不小于持仓 → 整笔平掉（止损、手动全平都走这条，即立刻结算）。 */
    _close: function (pos, price, idx, reason, partQty, tier) {
      var dir = pos.side === 'buy' ? 1 : -1;
      var qtyBefore = pos.qty;
      var q = (partQty != null && partQty > 0 && partQty < qtyBefore) ? partQty : qtyBefore;
      q = Math.round(q * 1e6) / 1e6;
      if (!(q > 0)) return;
      var qtyAfter = Math.round((qtyBefore - q) * 1e6) / 1e6;
      var gross = (price - pos.entry) * q * dir * this.multiplier;
      var fee = this.feeOf(q);
      /* 开仓手续费按量分摊（G187）：整笔 pos.fee 会随剩余仓量递减，
       * 全平那一刻剩下的这一份就是这笔开仓费的余量，一次记进结算记录。
       * feePerLot = 0 时完全隐形，设了手续费也不会多算或漏算。 */
      var openFeeShare = qtyBefore > 0 ? pos.fee * (q / qtyBefore) : 0;
      pos.fee = Math.round((pos.fee - openFeeShare) * 1e8) / 1e8;
      // 平仓桶基础K区间（周期无关）；开仓桶区间沿用持仓里记录的那一份。
      var bk = this.currentBar;
      var bs = (bk && bk._s != null) ? bk._s : null;
      var be = (bk && bk._e != null) ? bk._e : null;

      /* --- 记下这个离场段（回看画多条连线就靠它） --- */
      if (!pos.exitSegs) pos.exitSegs = [];
      pos.exitSegs.push({
        price: price, idx: idx,
        qty: q,
        reason: reason,
        tpTier: tier == null ? null : tier,
        time: this.currentBar ? this.currentBar.t : null,
        gross: gross,
        fee: openFeeShare + fee,      // 本段分摊到的开仓费 + 本段平仓费
        closeFee: fee,
        openFee: openFeeShare,
        qtyBefore: qtyBefore,
        qtyAfter: qtyAfter,
        closeBatch: this.__closeBatch || 0,
        bs: bs, be: be
      });
      /* 成交明细照旧逐段一条 —— 它是「成交」，不是「结算」 */
      this.fills.push({
        id: this.seq++, orderId: pos.orderId, positionId: pos.id,
        idx: idx, time: this.currentBar ? this.currentBar.t : null,
        side: pos.side === 'buy' ? 'sell' : 'buy', qty: q,
        price: price, type: 'close', action: 'close', fee: fee, reason: reason,
        bs: bs, be: be
      });

      if (qtyAfter > 1e-9) {
        /* 还有底仓 → 这一拍到此为止：不结算、不推权益，持仓量照常减少 */
        pos.qty = qtyAfter;
        return;
      }
      /* 全部平完 → 统一结算（一笔交易只写一条记录） */
      pos.qty = 0;
      pos.fee = 0;
      var k = this.positions.indexOf(pos);
      if (k >= 0) this.positions.splice(k, 1);
      this._settlePosition(pos, idx);
    },

    /* 一次性结算：把这笔交易所有离场段汇总成**一条** trade。
     * - pnl = Σ各段 gross − 各段平仓费（口径不变：仍不含开仓费，它已在开仓那一拍从 realized 扣掉）
     * - exit = 各段按手数加权均价（图上那条离场线/箭头落在这里）
     * - exitIdx = 最后一段的位置；exitSegs 全量保留，回看据此画多条连线
     * 老路径（止损 / 手动全平）只有一段，结算出来的记录与 G187 之前逐字节等价。 */
    _settlePosition: function (pos, idx) {
      var segs = pos.exitSegs || [];
      if (!segs.length) return;
      var totalQty = 0, gross = 0, closeFee = 0, openFee = 0, wSum = 0;
      for (var i = 0; i < segs.length; i++) {
        totalQty += segs[i].qty;
        gross += segs[i].gross;
        closeFee += segs[i].closeFee || 0;
        openFee += segs[i].openFee || 0;
        wSum += segs[i].price * segs[i].qty;
      }
      totalQty = Math.round(totalQty * 1e6) / 1e6;
      var avgExit = totalQty > 0 ? wSum / totalQty : segs[segs.length - 1].price;
      var last = segs[segs.length - 1];
      var pnl = gross - closeFee;
      this.realized += pnl;
      this.trades.push({
        id: this.seq++, positionId: pos.id,
        /* 合并组三字段（2026-10-04）：一次平掉全组时，组内每笔各写一条记录，
         * 靠这三个字段标明「同属一组」以及本笔是组内第几笔 / 全组共几笔。 */
        groupId: pos.groupId,
        groupIdx: pos.gOrd,
        groupQty: pos.__gQty,
        side: pos.side, qty: totalQty,
        /* 分批字段（G187 → G189）：qty 恒等于这笔交易的开仓总量；
         * segCount 记录它被拆成几段离场（1 = 一次平完，与老数据同构）。 */
        partQty: totalQty, qtyBefore: pos.entryQty || totalQty, qtyAfter: 0,
        segCount: segs.length,
        tpTier: segs.length === 1 ? segs[0].tpTier : null,
        entry: pos.entry, exit: avgExit,
        entryIdx: pos.entryIdx, exitIdx: idx,
        entryBs: pos.entryBs, entryBe: pos.entryBe,   // 开仓桶基础K区间
        exitBs: last.bs, exitBe: last.be,              // 平仓桶基础K区间（取最后一段）
        entryTime: pos.entryTime, exitTime: this.currentBar ? this.currentBar.t : null,
        gross: gross, fee: openFee + closeFee, pnl: pnl,
        reason: last.reason,
        bars: idx - pos.entryIdx,
        /* ★ 多次离场全过程（G189）：历史回看按它画多条连线，表达「分批止盈」。
         * 只存必要字段，别把整段 gross/fee 都塞进来 —— 它要跟着 trades 一起进 localStorage。 */
        exitSegs: segs.map(function (s) {
          return { price: s.price, idx: s.idx, qty: s.qty, reason: s.reason,
            tpTier: s.tpTier, time: s.time, bs: s.bs, be: s.be, fee: s.fee };
        }),
        /* ★ G194：成交记录里不再有 resistance / priceMove / signalK ——
         * 开仓面板没了，这三项没有任何产出方。老记录里已有的值照旧显示。 */
        orderKind: pos.orderKind || '',
        /* 止损 / 止盈（G77 复盘面板「由系统自动判断并显示」的数据来源）。 */
        sl: pos.sl != null ? pos.sl : null, tp: pos.tp != null ? pos.tp : null,
        /* 平仓批次（2026-10-30）：同一次平仓动作产生的所有成交共用一个号。 */
        closeBatch: this.__closeBatch || 0
      });
      this._pushEquity(idx);
    },

    _pushEquity: function (idx) {
      this.equity.push({ idx: idx, v: this.realized });
      if (this.realized > this.peak) this.peak = this.realized;
      var dd = this.peak - this.realized;
      if (dd > this.maxDD) this.maxDD = dd;
    },

    _order: function (id) {
      for (var i = 0; i < this.orders.length; i++) if (this.orders[i].id === +id) return this.orders[i];
      return null;
    },
    _position: function (id) {
      for (var i = 0; i < this.positions.length; i++) if (this.positions[i].id === +id) return this.positions[i];
      return null;
    },
    /* 某个合并组的全部成员（按并入顺序 = positions 的自然顺序） */
    _membersOf: function (gid) {
      var out = [];
      for (var i = 0; i < this.positions.length; i++) {
        if (this.positions[i].groupId === gid) out.push(this.positions[i]);
      }
      return out;
    },
    /* 一次性平掉整个合并组（2026-10-04）。
     * 触发来源三处：组级止盈、组级止损、手动平仓（closePosition / closeAll）。
     * 关键：**逐笔调用 _close**，组内每一笔都独立写一条 trades + 一条 fills，
     * 各自保留自己的成交价 / 手数 / 盈亏 / 费用，只把平仓价与原因统一为组级判定结果。
     * 这样历史记录仍是「每一笔原始订单一条」，而胜率、盈亏比、最大回撤等统计口径不变。
     * 返回被平掉的笔数。 */
    _closeGroup: function (gid, price, idx, reason) {
      var list = this._membersOf(gid);
      var n = list.length;
      for (var i = 0; i < n; i++) list[i].__gQty = n;
      for (var j = 0; j < n; j++) this._close(list[j], price, idx, reason);
      return n;
    },
    pendingOrders: function () {
      return this.orders.filter(function (o) { return o.status === 'pending'; });
    },

    /* ---------- 统计 ---------- */
    stats: function () {
      var t = this.trades;
      var n = t.length;
      var wins = [], losses = [];
      var gp = 0, gl = 0, total = 0, maxWin = 0, maxLoss = 0;
      for (var i = 0; i < n; i++) {
        var p = t[i].pnl;
        total += p;
        if (p > 0) { wins.push(p); gp += p; if (p > maxWin) maxWin = p; }
        else if (p < 0) { losses.push(-p); gl += -p; if (-p > maxLoss) maxLoss = -p; }
      }
      var avgWin = wins.length ? gp / wins.length : 0;
      var avgLoss = losses.length ? gl / losses.length : 0;
      var avg = n ? total / n : 0;
      var rr = avgLoss > 0 ? avgWin / avgLoss : (gp > 0 ? Infinity : 0);
      var pf = gl > 0 ? gp / gl : (gp > 0 ? Infinity : 0);
      var winRate = n ? (wins.length / n) * 100 : 0;

      // 最大回撤（含当前浮动）
      var peak = 0, mdd = this.maxDD;
      for (var j = 0; j < this.equity.length; j++) {
        if (this.equity[j].v > peak) peak = this.equity[j].v;
        var d = peak - this.equity[j].v;
        if (d > mdd) mdd = d;
      }
      var eq = this.equityNow();
      if (peak - eq > mdd) mdd = peak - eq;

      return {
        count: n,
        wins: wins.length,
        losses: losses.length,
        winRate: winRate,
        total: total,
        avg: avg,
        avgWin: avgWin,
        avgLoss: avgLoss,
        rr: rr,
        pf: pf,
        maxWin: maxWin,
        maxLoss: maxLoss,
        maxDD: mdd,
        floating: this.floating(),
        realized: this.realized,
        equity: eq,
        openCount: this.positions.length,
        openGroups: this.positionGroups().length,   // 合并组数（2026-10-04）
        pendingCount: this.pendingOrders().length
      };
    },

    /* ---------- 快照（用于回放回溯） ---------- */
    snapshot: function () {
      return JSON.stringify({
        orders: this.orders, positions: this.positions, fills: this.fills,
        trades: this.trades, seq: this.seq, realized: this.realized,
        equity: this.equity, peak: this.peak, maxDD: this.maxDD,
        feePerLot: this.feePerLot, currentIndex: this.currentIndex,
        groupSeq: this.groupSeq,           // 合并组序号（2026-10-04）：回滚后不得重发已用组号
        closeBatchSeq: this.closeBatchSeq, // 平仓批次序号（2026-10-30）：回滚后同样不得重发
        openBarIdx: this.openBarIdx,       // 每根K线一次交易（2026-10-04）：回滚后当根额度同样要还原
        /* 多档止盈（G187）：档位与「已触发」标记一并进快照 ——
         * 漏掉这一步，回放回退后已触发的档仍然是 fired，那几条线永远不会再触发（静默少赚）。 */
        tpTiers: this.tpTiers,
        tpTierSeq: this.tpTierSeq
      });
    },
    restore: function (s) {
      var o = typeof s === 'string' ? JSON.parse(s) : s;
      this.orders = o.orders || [];
      this.positions = o.positions || [];
      this.fills = o.fills || [];
      this.trades = o.trades || [];
      this.seq = o.seq || 1;
      this.realized = o.realized || 0;
      this.equity = o.equity || [];
      this.peak = o.peak || 0;
      this.maxDD = o.maxDD || 0;
      this.feePerLot = o.feePerLot || 0;
      this.currentIndex = o.currentIndex == null ? -1 : o.currentIndex;
      this.groupSeq = o.groupSeq || 0;
      this.closeBatchSeq = o.closeBatchSeq || 0;
      this.openBarIdx = o.openBarIdx == null ? null : o.openBarIdx;
      this.tpTiers = o.tpTiers || {};
      this.tpTierSeq = o.tpTierSeq || {};
      // 当前K线由调用方重新 setBar，避免沿用旧价计算浮动盈亏
      this.currentBar = null;
    }
  };

  global.TradingEngine = TradingEngine;
})(window);
