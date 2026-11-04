/* =========================================================
 * trading.js —— 模拟交易引擎
 *  · 市价单 / 限价(Limit)单 / Stop 单
 *  · 每笔订单可带止盈止损（成交后转移到持仓）
 *  · 改单、撤单、平仓、浮动盈亏、成交记录、交易统计
 *  · 同一标的的多笔订单按「合并组」聚合（2026-10-04）
 *  · 每根K线只允许开仓成交一次 + 同时只允许存在一张挂单（2026-10-04）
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

  function TradingEngine(opts) {
    opts = opts || {};
    this.onChange = opts.onChange || function () { };
    this.reset();
  }

  TradingEngine.prototype = {

    reset: function () {
      this.orders = [];      // 已成交的也保留在列表里（status=filled/canceled 显示为历史）
      this.positions = [];
      this.fills = [];
      this.trades = [];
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
      /* 平仓批次（2026-10-30）：一次「平仓动作」内的所有成交共用同一个批次号，
       * 用于把「一起平掉的那几笔」关联起来备查。 */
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

    /* 派生出的合并组视图：[{id, side, qty, avgEntry, sl, tp, members, firstEntryIdx}]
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

    /* ---------- 下单 ---------- */
    submit: function (spec) {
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

      var o = {
        id: this.seq++,
        type: wantType,                     // market | limit | stop
        side: spec.side,                    // buy | sell
        qty: qty,
        price: spec.price != null && spec.price !== '' ? parseFloat(spec.price) : null,
        sl: spec.sl != null && spec.sl !== '' ? parseFloat(spec.sl) : null,
        tp: spec.tp != null && spec.tp !== '' ? parseFloat(spec.tp) : null,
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
     * 传 id 时定位到该持仓所属的合并组，把 sl/tp 写回组内每一个成员，
     * 于是「均价线上只有一条 SL、一条 TP」，且组内所有成员的档位完全一致。 */
    modifyPosition: function (id, patch) {
      var p = this._position(id);
      if (!p) return false;
      var list = this._membersOf(p.groupId);
      if (!list.length) list = [p];
      for (var i = 0; i < list.length; i++) {
        var q = list[i];
        if (patch.sl !== undefined) q.sl = patch.sl === '' || patch.sl == null ? null : parseFloat(patch.sl);
        if (patch.tp !== undefined) q.tp = patch.tp === '' || patch.tp == null ? null : parseFloat(patch.tp);
      }
      this.onChange('structure');
      return true;
    },
    /* 平掉一笔 → **实际平掉它所在的整个合并组**（2026-10-04）。
     * 返回被平掉的持仓笔数（组内成员数），调用方据此提示。 */
    closePosition: function (id) {
      var p = this._position(id);
      if (!p || this.price() == null) return 0;
      /* 一次平仓动作 = 一个批次（2026-10-30）：平掉的那一组（可能含多笔）共用同一个号 */
      this.__closeBatch = ++this.closeBatchSeq;
      var n = this._closeGroup(p.groupId, this.price(), this.currentIndex, '手动平仓');
      this.onChange('structure');
      return n;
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
      }
      if (n) this.onChange('structure');
      return n;
    },

    /* ---------- 每根新K线：撮合 + 止盈止损 ---------- */
    onNewBar: function (bar, idx) {
      this.currentBar = bar;
      this.currentIndex = idx;
      var changed = false;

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
      var gs = this.positionGroups();
      for (var g = 0; g < gs.length; g++) {
        var grp = gs[g];
        if (grp.firstEntryIdx === idx) continue;
        var ex = this._matchExit(grp, bar);
        /* 止盈 / 止损触发的平仓也是「一次动作」：每组单独一个批次号，
         * 同一根K线里被不同档位打掉的两组不会互相串（批次号各不相同）。 */
        if (ex) { this.__closeBatch = ++this.closeBatchSeq; this._closeGroup(grp.id, ex.price, idx, ex.reason); changed = true; }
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
     * 方向取组方向，档位取组级 sl / tp（最后设置的那次生效、覆盖全组）。
     * 判定规则与合并前逐笔口径完全一致：跳空按开盘价、否则按触发价，
     * 同根同时触及 SL 与 TP 时保守判为止损。 */
    _matchExit: function (grp, bar) {
      var bo = bar.o, bh = bar.h, bl = bar.l;
      var dir = grp.side === 'buy' ? 1 : -1;
      var sl = null, tp = null;
      if (grp.sl != null && grp.sl > 0) {
        if (dir > 0) { if (bo <= grp.sl) sl = bo; else if (bl <= grp.sl) sl = grp.sl; }
        else { if (bo >= grp.sl) sl = bo; else if (bh >= grp.sl) sl = grp.sl; }
      }
      if (grp.tp != null && grp.tp > 0) {
        if (dir > 0) { if (bo >= grp.tp) tp = bo; else if (bh >= grp.tp) tp = grp.tp; }
        else { if (bo <= grp.tp) tp = bo; else if (bl <= grp.tp) tp = grp.tp; }
      }
      if (sl != null) return { price: sl, reason: '止损' };   // 同根同时触及，保守判为止损
      if (tp != null) return { price: tp, reason: '止盈' };
      return null;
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
        sl: o.sl, tp: o.tp,
        fee: fee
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

    _close: function (pos, price, idx, reason) {
      var dir = pos.side === 'buy' ? 1 : -1;
      var gross = (price - pos.entry) * pos.qty * dir * this.multiplier;
      var fee = this.feeOf(pos.qty);
      var pnl = gross - fee;
      this.realized += pnl;
      // 平仓桶基础K区间（周期无关）；开仓桶区间沿用持仓里记录的那一份。
      var bk = this.currentBar;
      var bs = (bk && bk._s != null) ? bk._s : null;
      var be = (bk && bk._e != null) ? bk._e : null;
      this.trades.push({
        id: this.seq++, positionId: pos.id,
        /* 合并组三字段（2026-10-04）：一次平掉全组时，组内每笔各写一条记录，
         * 靠这三个字段标明「同属一组」以及本笔是组内第几笔 / 全组共几笔。
         * · gOrd 在 _fill 时按并入顺序确定（一笔只平一次，不会重复计数）
         * · groupQty 由 _closeGroup 平仓瞬间算出 = 该组当时的成员数
         * 历史列表仍按每一笔原始订单分别展示，只是多一个「合并 N 笔」的角标。 */
        groupId: pos.groupId,
        groupIdx: pos.gOrd,
        groupQty: pos.__gQty,
        side: pos.side, qty: pos.qty,
        entry: pos.entry, exit: price,
        entryIdx: pos.entryIdx, exitIdx: idx,
        entryBs: pos.entryBs, entryBe: pos.entryBe,   // 开仓桶基础K区间
        exitBs: bs, exitBe: be,                        // 平仓桶基础K区间
        entryTime: pos.entryTime, exitTime: this.currentBar ? this.currentBar.t : null,
        gross: gross, fee: pos.fee + fee, pnl: pnl, reason: reason,
        bars: idx - pos.entryIdx,
        /* 止损 / 止盈：平仓瞬间这笔所在的组级档位，null = 当时没设。
         * reason 说明是被哪一档打掉的（止盈 / 止损 / 手动）。 */
        sl: pos.sl != null ? pos.sl : null, tp: pos.tp != null ? pos.tp : null,
        /* 平仓批次（2026-10-30）：同一次平仓动作产生的所有成交共用一个号（0 = 老数据）。 */
        closeBatch: this.__closeBatch || 0
      });
      this.fills.push({
        id: this.seq++, orderId: pos.orderId, positionId: pos.id,
        idx: idx, time: this.currentBar ? this.currentBar.t : null,
        side: pos.side === 'buy' ? 'sell' : 'buy', qty: pos.qty,
        price: price, type: 'close', action: 'close', fee: fee, reason: reason,
        bs: bs, be: be
      });
      var k = this.positions.indexOf(pos);
      if (k >= 0) this.positions.splice(k, 1);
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
        openBarIdx: this.openBarIdx        // 每根K线一次交易（2026-10-04）：回滚后当根额度同样要还原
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
      // 当前K线由调用方重新 setBar，避免沿用旧价计算浮动盈亏
      this.currentBar = null;
    }
  };

  global.TradingEngine = TradingEngine;
})(window);
