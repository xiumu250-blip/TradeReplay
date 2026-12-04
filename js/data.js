/* =========================================================
 * data.js —— CSV 解析 / 示例数据生成 / 模板下载
 * ========================================================= */
(function (global) {
  'use strict';

  /* ---------- 工具 ---------- */
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function fmtDateTime(t) {
    var d = new Date(t);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  /* 解析时间：支持 epoch(秒/毫秒)、2024-01-02 09:30:00、2024/01/02、ISO 等 */
  function parseTime(s) {
    if (s == null) return NaN;
    var str = String(s).trim();
    if (str === '') return NaN;
    if (/^\d+$/.test(str)) {
      var n = Number(str);
      // 10 位视为秒，13 位视为毫秒
      return str.length <= 10 ? n * 1000 : n;
    }
    str = str.replace('T', ' ').replace(/\//g, '-').replace(/\./g, '-');
    var m = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ ](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (m) {
      return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime();
    }
    var d = Date.parse(str);
    return isNaN(d) ? NaN : d;
  }

  function toNum(s) {
    if (s == null) return NaN;
    var v = parseFloat(String(s).replace(/[,\s%"']/g, ''));
    return isNaN(v) ? NaN : v;
  }

  /* 猜测分隔符 */
  function guessDelim(line) {
    var cands = [',', '\t', ';', '|'];
    var best = ',', bestN = 0;
    for (var i = 0; i < cands.length; i++) {
      var n = line.split(cands[i]).length;
      if (n > bestN) { bestN = n; best = cands[i]; }
    }
    return best;
  }

  var ALIAS = {
    time: ['time', 'date', 'datetime', 'timestamp', 'ts', '日期', '时间', 'date_time', 'open_time'],
    open: ['open', 'o', '开盘', '开盘价', 'open_price'],
    high: ['high', 'h', '最高', '最高价', 'high_price'],
    low: ['low', 'l', '最低', '最低价', 'low_price'],
    close: ['close', 'c', 'close_price', '收盘', '收盘价', 'price', 'last'],
    volume: ['volume', 'v', 'vol', 'qty', 'quantity', '成交量', 'volume_from', 'size']
  };

  function matchCol(header, keys) {
    for (var i = 0; i < header.length; i++) {
      var h = header[i];
      for (var k = 0; k < keys.length; k++) {
        if (h === keys[k]) return i;
      }
    }
    // 退化为包含匹配
    for (var i2 = 0; i2 < header.length; i2++) {
      for (var k2 = 0; k2 < keys.length; k2++) {
        if (header[i2].indexOf(keys[k2]) >= 0) return i2;
      }
    }
    return -1;
  }

  /**
   * 解析 CSV 文本
   * @returns {Array<{t,o,h,l,c,v}>}
   */
  function parseCSV(text) {
    if (!text) return [];
    var lines = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    // 去掉空行与注释行
    lines = lines.filter(function (l) { return l.trim() !== '' && l.trim().charAt(0) !== '#'; });
    if (lines.length < 2) return [];

    var delim = guessDelim(lines[0]);
    var firstCells = lines[0].split(delim).map(function (s) {
      return s.trim().toLowerCase().replace(/^["']|["']$/g, '');
    });

    // 判断是否有表头：第一列无法解析为时间/数字，则认为是表头
    var hasHeader = isNaN(parseTime(firstCells[0])) || !/^\d/.test(firstCells[0]);

    // 默认列序：时间,开,高,低,收,量（无表头时使用）
    var map = { t: 0, o: 1, h: 2, l: 3, c: 4, v: 5 };
    var start = 0;
    if (hasHeader) {
      map.t = matchCol(firstCells, ALIAS.time);
      map.o = matchCol(firstCells, ALIAS.open);
      map.h = matchCol(firstCells, ALIAS.high);
      map.l = matchCol(firstCells, ALIAS.low);
      map.c = matchCol(firstCells, ALIAS.close);
      map.v = matchCol(firstCells, ALIAS.volume);
      start = 1;
      if (map.t < 0 || map.c < 0) {
        // 表头识别失败，退回默认列序且第一行当数据
        map = { t: 0, o: 1, h: 2, l: 3, c: 4, v: 5 };
        start = 0;
      }
    }

    var out = [];
    for (var i = start; i < lines.length; i++) {
      var cells = lines[i].split(delim);
      if (cells.length < 5) continue;
      var t = parseTime(cells[map.t]);
      var o = toNum(cells[map.o]);
      var h = toNum(cells[map.h]);
      var l = toNum(cells[map.l]);
      var c = toNum(cells[map.c]);
      var v = map.v >= 0 ? toNum(cells[map.v]) : 0;
      if (isNaN(t) || isNaN(o) || isNaN(h) || isNaN(l) || isNaN(c)) continue;
      if (isNaN(v)) v = 0;
      // 修正异常高低价
      var hi = Math.max(o, c, h, l);
      var lo = Math.min(o, c, h, l);
      out.push({ t: t, o: o, h: hi, l: lo, c: c, v: Math.max(0, v), i: out.length });
    }

    // 按时间升序
    out.sort(function (a, b) { return a.t - b.t; });
    for (var j = 0; j < out.length; j++) out[j].i = j;
    return out;
  }

  /* ---------- 伪随机 ---------- */
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function gauss(r) {
    var u = 0, v = 0;
    while (u === 0) u = r();
    while (v === 0) v = r();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  /**
   * 生成示例行情（1 小时 K 线，含趋势/回调/震荡/突破等结构）
   */
  function generateSample(n, seed) {
    n = n || 720;
    var r = mulberry32(seed || 20260830);
    var regimes = [
      { drift: 0.7, vol: 2.4, len: 70 },
      { drift: -0.5, vol: 3.2, len: 50 },
      { drift: 0.05, vol: 1.7, len: 80 },   // 震荡
      { drift: 1.5, vol: 3.0, len: 90 },    // 主升
      { drift: -1.4, vol: 4.4, len: 65 },   // 急跌
      { drift: 0.25, vol: 2.1, len: 95 },   // 区间
      { drift: 1.0, vol: 2.8, len: 75 },
      { drift: -0.9, vol: 3.8, len: 60 },
      { drift: 0.45, vol: 2.2, len: 70 },
      { drift: -0.3, vol: 3.0, len: 65 }
    ];
    var price = 3200;
    var start = new Date(2025, 2, 3, 0, 0, 0).getTime();
    var step = 60 * 60 * 1000;
    var rows = [];
    var ri = 0, rc = 0;

    for (var i = 0; i < n; i++) {
      if (rc >= regimes[ri].len) { ri = (ri + 1) % regimes.length; rc = 0; }
      var rg = regimes[ri]; rc++;

      var drift = rg.drift;
      var vol = rg.vol;
      // 均值回复，避免走出离谱价格
      var pull = (3200 - price) * 0.0015;
      var chg = drift + pull + gauss(r) * vol;
      var open = price;
      var close = open + chg;
      var wickA = Math.abs(gauss(r)) * vol * 0.8;
      var wickB = Math.abs(gauss(r)) * vol * 0.8;
      var high = Math.max(open, close) + wickA;
      var low = Math.min(open, close) - wickB;
      if (low < 1) low = 1;
      var body = Math.abs(close - open);
      var volume = Math.round((600 + Math.abs(gauss(r)) * 260 + body * 70) * (1 + (vol / 10)));
      rows.push({
        t: start + i * step,
        o: round2(open), h: round2(high), l: round2(low), c: round2(close), v: volume, i: i
      });
      price = close;
    }
    return rows;
  }

  function round2(x) { return Math.round(x * 100) / 100; }

  /**
   * 周期聚合：把基础K线按 mul 根合并为 1 根
   *  开 = 首根开盘，高 = 区间最高，低 = 区间最低，收 = 末根收盘，量 = 区间求和
   * @param {Array} rows 基础周期K线（时间升序）
   * @param {number} mul  合并根数（>=1）
   */
  function aggregate(rows, mul) {
    mul = Math.max(1, Math.round(mul || 1));
    if (!rows || !rows.length) return [];
    if (mul === 1) {
      return rows.map(function (b, i) {
        return { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, i: i };
      });
    }
    var out = [];
    for (var i = 0; i < rows.length; i += mul) {
      var end = Math.min(rows.length, i + mul);
      var h = -Infinity, l = Infinity, v = 0;
      for (var j = i; j < end; j++) {
        if (rows[j].h > h) h = rows[j].h;
        if (rows[j].l < l) l = rows[j].l;
        v += rows[j].v || 0;
      }
      out.push({
        t: rows[i].t,          // 用区间首根时间作为该K线时间
        o: rows[i].o,
        h: h, l: l,
        c: rows[end - 1].c,
        v: v,
        i: out.length
      });
    }
    return out;
  }

  /* =========================================================
   * 跳空分日（交易日 / session day）—— 2026-09-19 需求
   * ---------------------------------------------------------
   * 日期划分**不再以 00:00 为每日边界**，而是以「跳空（gap）发生的时间点」为边界：
   *   一个交易日 = 从「上一次会话中断（收盘跳空）后的开盘那一刻」起，
   *   到下一次跳空之前为止；该交易日的边界时间戳 = 当天第一根 K 线的时间。
   *
   * 为什么必须从数据里算，而不是写死某个钟点：
   *   · XAU：日界跳空，收在 05:58、开在 07:00（北京时间）
   *   · 导入的 CSV：若本身是 7×24 连续数据、**根本没有日跳空** → 自动退回自然日（本地 00:00）
   * 各标的时刻不同、还会随夏令时漂移，所以这里直接**从数据中找出那个「每天出现一次」的
   * 中断时刻**：真正的日界每天最多出现一次，而数据缺口可能复用同一时刻、但覆盖的日数很少。
   *
   * ⚠ 夏令时会把这个时刻**整体搬移 1 小时**，且只持续很短的一段窗口（XAU 实测：常年收在
   *   01:00 / 01:05，但每年 3 月与 10 月末各有 1~2 周前移到 00:00 / 00:05）。
   *   若只做「精确命中时刻」的匹配，这些天就会被并进相邻交易日 —— 表现为「明明有跳空却不
   *   划分」「连续好多天都没有分割线」。因此边界判定改为**带容差的时刻匹配 + 体量匹配**。
   * ========================================================= */
  var SESSION = {
    gapMul: 3,              // 候选跳空：相邻两根间隔 ≥ 基础周期 × 3（5 分钟数据 = 15 分钟）
    /* ★ 候选跳空的**绝对下限**（2026-11-15 加）：1 分钟数据上 gapMul 只有 3 分钟 ——
     * 行情里的数据洞（源文件里每小时偶尔缺几分钟）会被当成「每日跳空」，进而把日界、
     * 1 时 / 4 时桶的网格原点一起挪到 00:05 这种非整点位置（1 分数据上实测检出过
     * 00:05 / 00:45 / 00:52 三个伪日界、1 时桶整体错位 5 分钟）。
     * 真正的停盘间隔都是几十分钟以上（XAU 每日休市 62~64 分钟），30 分钟这个下限
     * 既能滤掉数据洞，又不会碰到任何真实日界。 */
    minGapMs: 1800000,
    minDays: 3,             // 同一时刻至少要覆盖 3 个不同自然日，才认定为「每日跳空」
    coverRatio: 0.25,       // 或达到最高覆盖日数的 25%（容纳夏令时造成的双时间点，如 06:00 / 07:00）
    dayCoverRatio: 0.4,     // 入选槽位覆盖的自然日并集 / 数据跨度天数 —— 低于此视为「伪日界」，退回自然日
    driftTolMs: 5400000,    // 日界时刻容差 90 分钟：吸收夏令时造成的整体搬移（1 小时）+ 少量抖动
    breakRatio: 0.5,        // 时刻匹配时，跳空至少要达到典型日界跳空的 50%（过滤边界附近的小数据洞）
    bigGapMul: 4,           // 「大跳空」= 典型日界跳空的 4 倍以上
    bigGapMs: 10800000      // 且至少 3 小时 —— 周末 / 假期 / 长休市，无论开在哪一刻都算日界
  };

  /* 本地自然日 / 时刻 / 当日零点 / 所在周周一零点 */
  function ymd(t) { var d = new Date(t); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function hm(t) { var d = new Date(t); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
  function midnight(t) { var d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }
  function mondayMidnight(t) {
    var d = new Date(t); d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));      // 周一 = 0 … 周日 = 6
    return d.getTime();
  }
  /* 当日内的时间槽序号（按基础周期取整）：用于把「跳空后那一刻」聚类 */
  function daySlot(t, baseMs) { return Math.floor((t - midnight(t)) / baseMs); }

  /**
   * 扫描「每日跳空」发生的时刻（数据驱动，见上方说明）
   * @returns {{mode,baseMs,gapMs,times,slots,breaks,count}}
   *   mode  ：'gap' 已找到日界跳空 / 'calendar' 未找到（退回自然日）
   *   times ：跳空后那一刻的本地时刻集合，如 ['06:00','07:00']
   *   breaks：每个交易日第一根 K 线的索引（升序）
   */
  function detectSessions(rows, opts) {
    opts = opts || {};
    var o = {
      gapMul: opts.gapMul || SESSION.gapMul,
      minGapMs: opts.minGapMs == null ? SESSION.minGapMs : opts.minGapMs,
      minDays: opts.minDays == null ? SESSION.minDays : opts.minDays,
      coverRatio: opts.coverRatio == null ? SESSION.coverRatio : opts.coverRatio,
      dayCoverRatio: opts.dayCoverRatio == null ? SESSION.dayCoverRatio : opts.dayCoverRatio
    };
    var res = { mode: 'calendar', baseMs: 0, gapMs: 0, times: [], timesAll: [], slots: [], breaks: [], count: 0 };
    var n = rows ? rows.length : 0;
    if (n < 3) return res;

    /* 1) 基础周期 = 相邻间隔的中位数（对少量缺口免疫） */
    var gs = [];
    for (var i = 1; i < n; i++) { var g = rows[i].t - rows[i - 1].t; if (g > 0) gs.push(g); }
    if (!gs.length) return res;
    gs.sort(function (a, b) { return a - b; });
    var baseMs = gs[Math.floor(gs.length / 2)];
    res.baseMs = baseMs;

    /* 2) 候选跳空：间隔 ≥ 基础周期 × gapMul，但不低于 minGapMs（滤掉分钟级数据洞） */
    var thr = Math.max(baseMs * o.gapMul, o.minGapMs || 0);
    var cand = [];
    for (var j = 1; j < n; j++) if (rows[j].t - rows[j - 1].t >= thr) cand.push(j);
    if (!cand.length) return res;

    /* 3) 按「跳空后那一刻所处的当日时间槽」聚类，统计各自覆盖了多少个**不同的自然日** */
    var byKey = {}, order = [];
    for (var c = 0; c < cand.length; c++) {
      var idx = cand[c];
      var slot = daySlot(rows[idx].t, baseMs);
      if (!byKey[slot]) { byKey[slot] = { days: {}, sizes: [], sample: rows[idx].t }; order.push(slot); }
      byKey[slot].days[ymd(rows[idx].t)] = 1;
      byKey[slot].sizes.push(rows[idx].t - rows[idx - 1].t);
    }
    var best = 0;
    for (var k = 0; k < order.length; k++) {
      var cov = Object.keys(byKey[order[k]].days).length;
      if (cov > best) best = cov;
    }
    /* 入选门槛：至少覆盖 minDays 个自然日、或达到最高覆盖的 coverRatio；
     * 样本很短时（只够几次跳空）按候选数的一半放宽，避免「上传几天 CSV 就认不出日界」。 */
    var need = Math.max(2, Math.min(o.minDays, Math.ceil(cand.length * 0.5)), best * o.coverRatio);
    var gapSizes = [], slotMs = [];
    var dayUnion = {};
    for (var m = 0; m < order.length; m++) {
      var e = byKey[order[m]];
      if (Object.keys(e.days).length < need) continue;
      res.slots.push(order[m]);
      slotMs.push(order[m] * baseMs);       // 该主时刻「自当日 0 点起的毫秒数」
      for (var dk in e.days) if (e.days[dk]) dayUnion[dk] = 1;
      for (var s = 0; s < e.sizes.length; s++) gapSizes.push(e.sizes[s]);
    }
    if (!res.slots.length) return res;
    /* 3b) 伪日界拦截（2026-09-20 新增）：**真日界必须「几乎每个交易日都出现」**。
     * 上面那句 `best * coverRatio` 是**相对最高覆盖槽**算的，遇到「整日缺口型」数据会失效：
     *   设数据跨 2422 天，中途约 400 天整日缺数据，缺口都从 00:00 起算 —— 301 个自然日
     *   「碰巧」落在同一时刻，于是 `best` 本身就是这个偶然槽，门槛跟着被拉到它身上，一路入选。
     *   后果：整段数据只划出 303 个「交易日」（正确应约 2000+ 个），日线聚合、日期分割线
     *   全部变成「两段缺口之间的一大块」，体验上等于没有分日。
     * 判据 = 入选槽位覆盖的**自然日并集** ÷ 数据跨度天数：
     *   · XAU 01:00 + 01:05 合并 ≈ 65%（交易日 / 总天数，周末无数据）；
     *   · 同一标的遇到夏令时，日界会拆成两个钟点（如 01:00 / 00:00）各覆盖一半，
     *     **必须先并集再比**，否则单槽可能只有 30% 出头而被误杀；
     *   · 上面那种 301 天 ≈ 12% → 明确判为「零散的数据缺口」，退回自然日。
     * 阈值取 0.4：容得下数据首尾不完整、偶发缺跳空日、中途长停牌。 */
    /* 跨度天数按**自然日边界**相减（不是首末时间戳相减）：数据从 06:00 开始、
     * 23:55 结束的话，后者会把首尾各多算半天 → round 后多出 1 天，
     * 在阈值临界处造成抖动。 */
    var spanDays = Math.max(1,
      Math.round((midnight(rows[n - 1].t) - midnight(rows[0].t)) / 86400000) + 1);
    /* 覆盖率一并回传：调阈值 / 排查「某套数据为什么退回自然日」时不用再重算一遍 */
    res.dayCover = Object.keys(dayUnion).length / spanDays;
    if (res.dayCover < o.dayCoverRatio) {
      res.slots = [];
      return res;
    }

    /* 4) 交易日边界 = 所有「日界型」跳空，两条判据**取并集**：
     *    (a) 时刻匹配（带容差）+ 体量下限：跳空后那一刻落在某个主时刻 ±driftTolMs 内，
     *        **并且** 跳空本身 ≥ 典型日界跳空的一半。
     *        主时刻是「每天出现一次」的那个钟点，但夏令时会让它整体搬移 1 小时 ——
     *        XAU 常年收在 01:00 / 01:05，而每年 3 月与 10 月末的窗口里会前移到 00:00 / 00:05；
     *        带容差才能把这些天也划开；
     *        带体量下限则避免把「边界时刻附近的小数据洞」也误当成日界（否则会切出几十分钟
     *        的畸形交易日）。
     *    (b) 体量匹配：跳空本身 ≥ max(bigGapMs, 典型日界跳空 × bigGapMul) ——
     *        周末 / 假期 / 长休市不管开在哪一刻，都必定是新交易日的边界。
     * 旧实现只做「精确命中时刻」(a 的无容差版)，漂移出去的那些天全部落选 → 被并进相邻
     * 交易日，正好就是「有跳空却不划分」「连续多天都没有分割线」的根因。 */
    gapSizes.sort(function (a, b) { return a - b; });
    var refGap = gapSizes.length ? gapSizes[Math.floor(gapSizes.length / 2)] : 0;
    var bigMs = Math.max(SESSION.bigGapMs, refGap * SESSION.bigGapMul);
    var minBreakMs = refGap * SESSION.breakRatio;
    var usedTimes = {};
    for (var q = 0; q < cand.length; q++) {
      var qi = cand[q], dt = rows[qi].t - rows[qi - 1].t;
      var hit = dt >= bigMs;
      if (!hit && dt >= minBreakMs) {
        var tod = rows[qi].t - midnight(rows[qi].t);
        for (var w = 0; w < slotMs.length; w++) {
          if (Math.abs(tod - slotMs[w]) <= SESSION.driftTolMs) { hit = true; break; }
        }
      }
      if (!hit) continue;
      res.breaks.push(qi);
      var tk = hm(rows[qi].t);
      usedTimes[tk] = (usedTimes[tk] || 0) + 1;
    }
    if (!res.breaks.length) return res;
    res.gapMs = refGap;
    res.mode = 'gap';
    /* res.times = 实际用作日界的那些钟点（含夏令时漂移出来的时刻）。
     * 先取「出现次数最多的 4 个」（避免个别零星时刻把 01:05 这种主力时刻挤掉），
     * 再按时间先后排列 —— 这个数组会显示在顶栏「跳空日界 …」里。 */
    res.times = Object.keys(usedTimes)
      .sort(function (a, b) { return usedTimes[b] - usedTimes[a] || (a < b ? -1 : 1); })
      .slice(0, 4)
      .sort();
    res.timesAll = Object.keys(usedTimes).sort();   // 全部实际日界时刻（含零星漂移）
    return res;
  }

  /**
   * 给每根基础 K 线打交易日标记（就地写入，返回扫描结果）
   *   row.d  = 交易日序号（0 起，连续）
   *   row.ds = 该交易日的**起点时间戳**（= 跳空发生的时刻；自然日模式下为当日 00:00）
   */
  function markSessions(rows, opts) {
    var info = detectSessions(rows, opts);
    var n = rows ? rows.length : 0;
    if (!n) return info;
    var i, d = 0, ds = 0, cur = null;
    if (info.mode === 'gap') {
      var brk = {};
      for (i = 0; i < info.breaks.length; i++) brk[info.breaks[i]] = 1;
      ds = rows[0].t;
      for (i = 0; i < n; i++) {
        if (i > 0 && brk[i]) { d++; ds = rows[i].t; }   // 跳空处 = 新交易日的边界
        rows[i].d = d; rows[i].ds = ds;
      }
    } else {
      /* 无日界跳空的数据（如 7×24 连续交易的品种、部分导入的 CSV）：退回自然日，边界为本地 00:00 */
      for (i = 0; i < n; i++) {
        var day = ymd(rows[i].t);
        if (day !== cur) { cur = day; if (i > 0) d++; ds = midnight(rows[i].t); }
        rows[i].d = d; rows[i].ds = ds;
      }
    }
    info.count = d + 1;
    /* 各交易日的起点时间戳（下标 = 交易日序号）：供多日周期按交易日成组 */
    var starts = new Array(info.count);
    for (i = 0; i < n; i++) if (starts[rows[i].d] == null) starts[rows[i].d] = rows[i].ds;
    info.dayStarts = starts;
    /* 扫描结果挂在数组上，供 aggNatural 取用（判断某周期是否会跨越日界） */
    try { rows.__sess = info; } catch (e) { }
    return info;
  }

  /* =========================================================
   * 自然周期对齐 + 实时合成
   *  - specOf(mul, baseMs)：周期倍数 → 聚合规格（'base' / 'H' / 'D' / 'W' / 固定毫秒网格）
   *  - bucketStart(t, spec)：某根基础K线所属周期桶的自然起点
   *      H：本地整点（00分）；D：本地 0 点；W：本地周一 0 点；数值：以本地 0 点/整点对齐的固定网格
   *  - aggNatural(rows, spec)：全量自然聚合缓存；每根带 _s/_e（覆盖基础K线索引区间，_e 开区间）
   *     与 _bk（桶规格）。末桶若数据未达自然边界，也仅含已有基础K线（回放末端天然为"未走完"形态）。
   * ========================================================= */
  function specOf(mul, baseMs) {
    mul = Math.max(1, Math.round(mul || 1));
    if (mul === 1) return 'base';
    var t = Math.round((baseMs || 0) * mul);
    if (t === 3600000) return 'H';          // 1 时 → 自然整点
    if (t === 86400000) return 'D';         // 1 日 → 本地 0 点
    if (t === 604800000) return 'W';        // 1 周 → 本地周一 0 点
    if (t > 0) return t;                    // 其它整倍时长 → 固定网格（如 5 分 / 15 分）
    return 'base';
  }

  /**
   * 某根 K 线所属周期桶的自然起点
   *   spec：'base' / 'H' / 'D' / 'W' / 固定毫秒网格
   *   bar ：基础 K 线（可带交易日标记 d / ds，由 markSessions 写入）
   *   sess：会话扫描结果（含典型跳空时长 gapMs 与各交易日起点 dayStarts）
   *
   * 跳空分日规则（2026-09-19）：
   *   · 'D' 日线桶 = **一个交易日** → 取该交易日起点 ds（= 跳空发生的时刻），不再取本地 00:00；
   *   · 'W' 周线桶 = 交易日起点所在自然周的周一（按会话分组，同一交易日不会被周界劈开）；
   *   · 日内网格（整点 / 固定时长）：仅当**桶宽 > 一次日内跳空**（桶会横跨日界、把两个交易日
   *     的 K 线合进同一根）时，才把网格原点移到会话起点；否则保持原有自然网格（整点 / 0 点对齐）。
   */
  function bucketStart(t, spec, bar, sess) {
    if (spec === 'base' || spec == null) return t;
    var ds = (bar && bar.ds != null) ? bar.ds : null;
    var gapMs = (sess && sess.gapMs) ? sess.gapMs : 0;
    var d, dow, dur, hours, mins;
    if (spec === 'H') {
      if (ds != null && gapMs > 0 && 3600000 > gapMs) return ds + Math.floor((t - ds) / 3600000) * 3600000;
      d = new Date(t); d.setMinutes(0, 0, 0); return d.getTime();
    }
    if (spec === 'D') { return ds != null ? ds : midnight(t); }
    if (spec === 'W') { return mondayMidnight(ds != null ? ds : t); }
    dur = +spec;
    if (!(dur > 0)) return t;
    if (dur >= 86400000) {                  // ≥1日 且非日/周：按交易日成组（无会话信息时退回本地自然日网格）
      var days = Math.round(dur / 86400000);
      if (ds != null && bar.d != null && sess && sess.dayStarts) {
        var blk = Math.floor(bar.d / days) * days;
        var st = sess.dayStarts[Math.min(blk, sess.dayStarts.length - 1)];
        if (st != null) return st;
      }
      d = new Date(t); d.setHours(0, 0, 0, 0);
      var y0 = new Date(d.getFullYear(), 0, 1);
      var k = Math.floor((d.getTime() - y0.getTime()) / 86400000 / days);
      return y0.getTime() + k * days * 86400000;
    }
    if (ds != null && gapMs > 0 && dur > gapMs) {
      /* 桶宽 > 一次日内跳空 → 会横跨日界，改以会话起点为网格原点（保证不跨交易日） */
      return ds + Math.floor((t - ds) / dur) * dur;
    }
    if (dur >= 3600000) {                   // ≥1时：按整点网格取整（如 2时 → 0/2/4 点）
      hours = Math.round(dur / 3600000);
      d = new Date(t);
      d.setHours(Math.floor(d.getHours() / hours) * hours, 0, 0, 0);
      return d.getTime();
    }
    mins = Math.round(dur / 60000);         // 分钟网格：从本地 0 点对齐（如 5 分 → :00/:05/…）
    d = new Date(t);
    var dm = d.getHours() * 60 + d.getMinutes();
    d.setHours(0, 0, 0, 0);
    return d.getTime() + Math.floor(dm / mins) * mins * 60000;
  }

  /**
   * 自然周期聚合缓存（时间升序基础K线 → 自然边界周期K线）
   * 每根结果都会带上 `d` / `ds`（交易日序号 / 交易日起点），取自该桶的第一根基础 K 线 ——
   * 因此图表层的「日期分割线」「可查看范围下限」在任何周期下都按交易日工作。
   * @returns {Array<{t,o,h,l,c,v,i,_s,_e,_bk,_full,d,ds}>}
   */
  function aggNatural(rows, spec) {
    rows = rows || [];
    if (!rows.length) return [];
    spec = spec || 'base';
    var sess = rows.__sess || null;          // markSessions 挂上的会话扫描结果
    if (spec === 'base') {
      /* 零拷贝（2026-11-15）：基础周期的「聚合K」本来就等于基础K本身，老写法每根都新建一个对象。
       * 1 分数据集有 103.9 万根，光这一层就多占 175MB，而且每次切回 1 分都重建一遍。
       * 直接把下标/区间标记写在原对象上、原数组返回即可 —— 幂等，重复调用不会堆出第二份。
       * 逐根比对后再写，避免每次切周期都对着 100 万个对象做无谓赋值。 */
      for (var j = 0; j < rows.length; j++) {
        var b0 = rows[j];
        if (b0._s !== j || b0._e !== j + 1 || b0._bk !== 'base' || b0._full !== true || b0.i !== j) {
          b0._s = j; b0._e = j + 1; b0._bk = 'base'; b0._full = true; b0.i = j;
        }
      }
      return rows;
    }
    var out = [], cur = null, curS = null;
    for (var i = 0; i < rows.length; i++) {
      var b = rows[i];
      var s = bucketStart(b.t, spec, b, sess);
      if (!cur || s !== curS) {
        if (cur) { cur._e = i; cur.i = out.length; out.push(cur); }
        cur = { t: s, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0, _s: i, _e: i + 1, _bk: String(spec), _full: true,
          d: b.d, ds: b.ds };
        curS = s;
      } else {
        if (b.h > cur.h) cur.h = b.h;
        if (b.l < cur.l) cur.l = b.l;
        cur.c = b.c;
        cur.v += b.v || 0;
        cur._e = i + 1;
      }
    }
    if (cur) { cur._e = rows.length; cur.i = out.length; out.push(cur); }
    return out;
  }

  /* 毫秒 → 人类可读周期文本 */
  function periodText(ms) {
    if (!ms || !(ms > 0)) return '--';
    if (ms < 60000) return Math.round(ms / 1000) + '秒';
    if (ms < 3600000) {
      var m = ms / 60000;
      return (Math.round(m * 10) / 10) + '分';
    }
    if (ms < 86400000) {
      var h = ms / 3600000;
      return (Math.round(h * 10) / 10) + '时';
    }
    var d = ms / 86400000;
    if (d < 7) return (Math.round(d * 10) / 10) + '日';
    return (Math.round(d / 7 * 10) / 10) + '周';
  }

  function toCSV(rows) {
    var out = ['time,open,high,low,close,volume'];
    for (var i = 0; i < rows.length; i++) {
      var b = rows[i];
      out.push([fmtDateTime(b.t), b.o, b.h, b.l, b.c, b.v].join(','));
    }
    return out.join('\n');
  }

  function download(filename, content) {
    var blob = new Blob(['\ufeff' + content], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url); }, 200);
  }

  global.DataUtil = {
    parseCSV: parseCSV,
    generateSample: generateSample,
    aggregate: aggregate,
    aggNatural: aggNatural,
    specOf: specOf,
    bucketStart: bucketStart,
    periodText: periodText,
    toCSV: toCSV,
    download: download,
    fmtDateTime: fmtDateTime,
    parseTime: parseTime,
    /* 跳空分日（2026-09-19）：识别「每日跳空」时刻并给基础 K 线打交易日标记 */
    detectSessions: detectSessions,
    markSessions: markSessions,
    sessionOpts: SESSION
  };
})(window);
