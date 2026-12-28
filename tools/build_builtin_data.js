#!/usr/bin/env node
/*
 * 把 D 盘的原始 CSV 转换成程序内置数据集 data/*.js
 *
 * 用法: node tools/build_builtin_data.js                全部重建（默认源文件全量）
 *       node tools/build_builtin_data.js XAU            只重建指定 id
 *       node tools/build_builtin_data.js --months=0     全量（默认；源本身只有 2024-2026）
 *       node tools/build_builtin_data.js --months=12    只留最近 12 个月
 *       node tools/build_builtin_data.js --from=2025-01-01  只留该北京时间日期及之后
 *       node tools/build_builtin_data.js --shift-hours=0  不做时区换算（保持源文件墙上时钟）
 *
 * 源文件（MT5 导出，Tab 分隔，首行是 <DATE> <TIME> ... 表头）：
 *   D:/Source/K线数据/XAU_M1_2024_2026.csv                     黄金 1 分 2024-01-02 → 2026-11-20
 *   ★ 2026-12-10（G199）：只读这一份 —— 当天早些时候曾并入 2022-2023 那份源（拼成 1,731,706 根），
 *     用户随后要求「改回原来的、删掉新增时间的 K 线内容」，于是把它撤出 csvs。
 *     `XAUUSD_M1_202201030102_202312292356.csv` 仍在源目录（没删），要扩回去塞进 csvs 即可。
 *   D:/Source/K线数据/NQ_M1_2024_2026.csv 仍在（源未删），但 NQ 已于 2026-12-10 整体下线，
 *     JOBS 里不再有条目；要加回来照 XAU 的格式补一条即可。
 *   （2026-11-21 G133：品种重新洗牌为 **XAU + NQ**；旧的 BTC / EURUSD / NQ100 / XAU5M
 *     全部下线，源目录也从 D:/ 挪到 D:/Source/K线数据/）
 *   （2026-12-10 G198：**NQ 下线**，只剩 XAU）
 *   列: <DATE> <TIME> <OPEN> <HIGH> <LOW> <CLOSE> <TICKVOL> <VOL> <SPREAD>
 *   日期写成 2024.01.02，时间写成 01:00:00；成交量取 TICKVOL（VOL 列全为 0）。
 *
 * ★ 时区（2026-11-15，用户要求「所有 K 线时间延后 6 小时，我要看北京时间」）：
 *   MT5 导出的时间戳是**经纪商服务器时间**（本机这些源是 GMT+2），比北京时间早 6 小时。
 *   所以解析完再整体 **+6 小时**（--shift-hours 可调，默认 6），产物里的毫秒戳就是真实北京时间。
 *   佐证（2026-11-21 对 XAU / NQ 两份新源重新核对）：
 *     XAU 换算后每个交易日 05:58 收 → 07:00 开（62 分钟休市），周五 05:56 → 周一 07:00；
 *     NQ  换算后每个交易日 05:59 收 → 07:00 开（61 分钟休市），周五 05:59 → 周一 07:00。
 *   两份窗口完全对齐，与 2020-2026 那版 5 分数据（北京时间口径，已下线）的 05:55 / 07:00 重合；
 *   不换算的话是 23:56 / 01:00，明显偏 6 小时。★两份源必须是同一经纪商口径，
 *   换源时先跑 `node tools/gapscan.js` 复核休市窗口再决定 --shift-hours。
 *
 * ★ 为什么不再做「近 N 个月」裁剪（2026-11-21 G133）：
 *   新源本身就是 2024-01 → 2026-11 的两年窗口（各约 102 万根），默认 MONTHS=0 表示不裁剪。
 *   若沿用旧的 24 个月窗口会把 2024-01 → 2024-11 整段砍掉（末根 2026-11-21 往前推 24 个月），
 *   与「仅使用 source 文件夹中的数据」相悖。体积：单份约 53MB / 102 万根，
 *   页面靠 __KLINE_LAZY_DATA__ 只常驻当前标的那一份（实测 102 万根 ≈ 380MB 堆，能跑）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const rl = require('readline');
const { once } = require('events');

const ROOT = path.join(__dirname, '..');
const SRC_DIR = 'D:/Source/K线数据';

const MONTHS = (function () {
  const hit = process.argv.find(function (a) { return a.indexOf('--months=') === 0; });
  if (!hit) return 0;                    // 0 = 不裁剪，源有多少就入多少
  const n = parseInt(hit.split('=')[1], 10);
  return isFinite(n) && n >= 0 ? n : 0;
})();

/* 源文件是经纪商服务器时间（GMT+2），北京时间 = 源时间 + 6 小时。
 * 做成参数是为了留证据：换源 / 换经纪商时改一个数就能复现，不用去猜产物是哪种口径。 */
const SHIFT_MS = (function () {
  const hit = process.argv.find(function (a) { return a.indexOf('--shift-hours=') === 0; });
  if (!hit) return 6 * 3600000;
  const n = parseFloat(hit.split('=')[1]);
  return isFinite(n) ? Math.round(n * 3600000) : 6 * 3600000;
})();

/* 起始日期（北京时间 YYYY-MM-DD，含当天）：job.from 指定，命令行 --from= 可覆盖。
 * 2026-12-28 用户要求「删掉2024年部分的行情」⇒ XAU 固定 2025-01-01 起，
 * 免得日后重建时又把 2024 年的 355,306 根带回来。 */
const FROM_OVERRIDE = (function () {
  const hit = process.argv.find(function (a) { return a.indexOf('--from=') === 0; });
  return hit ? hit.split('=')[1] : null;
})();
function parseFromDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return -Infinity;
  return Date.UTC(+m[1], +m[2] - 1, +m[3]) - 8 * 3600000;   // 北京时间 00:00
}

/* 每个 job 用 `csvs` 数组按**时间正序**列出源文件 —— 多份会被拼成一条单调递增的序列
 * （跨文件也强制 ts 递增，交叠处的重复根直接丢）。单份就写一个元素，别退回老的单数 csv 字段。
 *
 * 2026-12-10（G198）：用户「K 线数据里我加入了黄金再往前两年的，把数据整合到一起」——
 *   XAU 变成 **2022-01 ～ 2026-11 四年一份**，由「2022-2023」「2024-2026」两份源拼成：
 *     · XAUUSD_M1_202201030102_202312292356.csv   2022-01-03 → 2023-12-29（706,310 行）
 *     · XAU_M1_2024_2026.csv                      2024-01-02 → 2026-11-20（1,025,396 行）
 *   两份的墙上时钟形态一致（每个自然日 01:00~01:02 开、23:56~23:58 收，**全年不随夏令时漂移**），
 *   所以同一个 --shift-hours=6 对两段都成立；衔接处 2023-12-29 → 2024-01-02 正好是跨年休市，
 *   无交叠、无倒序。换源时的验证方法见文件头「两份源必须是同一经纪商口径」那段。
 *
 * 2026-12-10（G198）：**NQ（纳指）整体下线** —— 用户「删除网站 NQ 相关内容」。
 *   任务条目删除，产物 data/nq.js 已删除，源 CSV 仍在 D:/Source/K线数据/ 下（未删）。
 * 2026-11-29：ES（标普500）与 XAG（白银）两条随 SMT 分屏功能一并下线 —— 同上，源未删。
 *   将来要再加回来，照下面 XAU 的格式补一个条目即可：
 *   { csvs: [path.join(SRC_DIR, '<源文件>.csv'), ...], out: path.join(ROOT,'data','<id 小写>.js'),
 *     id: '<ID>', name: '<ID> · <中文名>', dp: <报价小数位，缺省 2> }
 *   dp 字段的用途见下面 toRow / formatRow：报价粒度比 2 位更细的品种必须显式给 dp，
 *   否则 toFixed(2) 会把最小变动单位抹平、K 线实体变形。 */
const JOBS = [
  {
    /* ★ 2026-12-20（G206）：用户「我下载了黄金更新的数据，你对数据进行拼接，然后保存到我的练习网站里」——
     *   第二份源 XAUUSD_M1_202611020102_202612182356.csv（2026.11.02 01:02 → 2026.12.18 23:56，47,901 行）
     *   按时间正序接在后面。它与第一份在 2026.11.02～2026.11.20 有 20,649 行重叠（其中 7,430 行 OHLC 略有差异，
     *   像是另一张快照），build() 的 `ts <= prev → dup` 规则**保留第一份的原值**、只追加 2026.11.23 01:02 之后的
     *   27,252 根（跨周末 11-20 23:56 → 11-23 01:02 正好是休市，无倒序）。时间口径同源（01:02 开 / 23:58 收），
     *   同一个 --shift-hours=6 对两段都成立。拼接后 1,025,396 + 27,252 = **1,052,648 根**。
     */
    /* 2026-12-10（G199）：用户「黄金行情改回原来的，删掉新增时间的 K 线内容」——
     *   2022-2023 那份源从 csvs 里撤掉，产物回到 2024-2026 的 1,025,396 根。
     *   ★ csvs / 共享 prev 的多源拼接机制**保留**（build() 里一行没动）：
     *     将来再要往前扩，把源按时间正序塞回来即可，别重写这套逻辑。
     *     XAUUSD_M1_202201030102_202312292356.csv 仍在 D:/Source/K线数据/ 下（没有删）。 */
    csvs: [
      path.join(SRC_DIR, 'XAU_M1_2024_2026.csv'),
      path.join(SRC_DIR, 'XAUUSD_M1_202611020102_202612182356.csv'),
    ],
    out: path.join(ROOT, 'data', 'xau.js'),
    id: 'XAU',
    name: 'XAU · 黄金',
    from: '2025-01-01',   // 2026-12-28 用户要求删掉 2024 年部分的行情
  },
];

const ONLY = (function () {
  const a = process.argv[2];
  if (!a || a.indexOf('--') === 0) return null;
  return String(a).toUpperCase();
})();
const RUN = ONLY ? JOBS.filter(function (j) { return j.id === ONLY; }) : JOBS;
if (ONLY && !RUN.length) {
  console.error('未找到数据集 id：' + ONLY + '（可选：' + JOBS.map(function (j) { return j.id; }).join(' / ') + '）');
  process.exit(1);
}

/* 2021.01.04 + 00:05:00 → 北京时间的毫秒戳
 * 源列当成「墙上时钟」解析（本地时区），再整体加 SHIFT_MS 换算成北京时间。 */
function parseTs(dateCol, timeCol) {
  const d = String(dateCol).trim().split('.');
  const t = String(timeCol).trim().split(':');
  if (d.length < 3 || t.length < 2) return NaN;
  const ms = new Date(+d[0], +d[1] - 1, +d[2], +t[0], +t[1], +(t[2] || 0)).getTime();
  return isFinite(ms) ? ms + SHIFT_MS : NaN;
}

/* 价格统一去掉多余的 0（65000.10 → 65000.1，省字节）
 * dp = 报价小数位，默认 2；报价粒度更细的品种在 JOBS 条目里显式给 dp（如 dp: 3） */
function price(v, dp) {
  return String(+(+v).toFixed(dp == null ? 2 : dp));
}

/* 读最后一行（用来算「最近 N 个月」的起点，避免整文件读两遍） */
function readLastLine(file) {
  const size = fs.statSync(file).size;
  const chunk = Math.min(size, 512 * 1024);
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(chunk);
  fs.readSync(fd, buf, 0, chunk, size - chunk);
  fs.closeSync(fd);
  const lines = buf.toString('utf8').split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].charAt(0) === '<') continue;          // 表头（只在文件极小时才会撞上）
    const c = lines[i].split('\t');
    if (c.length < 7) continue;
    const ts = parseTs(c[0], c[1]);
    if (isFinite(ts)) return ts;
  }
  return NaN;
}

function labelOf(name, firstTs, lastTs) {
  const y0 = new Date(firstTs).getFullYear();
  const y1 = new Date(lastTs).getFullYear();
  return name + ' 1分 ' + y0 + '-' + y1;
}

async function build(job) {
  const t0 = Date.now();
  /* 多源：按 csvs 的顺序依序读，拼成一条单调递增的序列（G198）。
   * 顺序敏感 —— 先读的大文件时间在前，后读的必须整体更靠后，否则跨文件会被当成「重复/乱序」全丢。 */
  const csvList = job.csvs && job.csvs.length ? job.csvs : [job.csv];
  for (const f of csvList) {
    if (!fs.existsSync(f)) throw new Error('源文件不存在：' + f);
  }
  const lastTs = readLastLine(csvList[csvList.length - 1]);
  if (!isFinite(lastTs)) throw new Error('读不到最后一根时间：' + csvList[csvList.length - 1]);

  let cutTs = parseFromDate(FROM_OVERRIDE || job.from);
  if (MONTHS > 0) {
    const d = new Date(lastTs);
    d.setMonth(d.getMonth() - MONTHS);
    cutTs = Math.max(cutTs, d.getTime());
  }

  const out = fs.createWriteStream(job.out, { encoding: 'utf8' });
  let n = 0, skipped = 0, dup = 0, cut = 0, bad = 0, firstTs = 0, prev = -Infinity, buf = [];

  const flush = async function (force) {
    if (!force && buf.length < 4096) return;
    if (!buf.length) return;
    if (!out.write(buf.join(''))) await once(out, 'drain');
    buf = [];
  };

  /* 表头先拿到 label 需要的第一根时间，所以先在内存里攒前几行 */
  let headDone = false;
  let preamble = '';

  /* 逐份源文件读入，共用同一个 prev —— 跨文件的重复/倒序根同样按 dup 丢掉（G198） */
  for (let fi = 0; fi < csvList.length; fi++) {
    const r = rl.createInterface({ input: fs.createReadStream(csvList[fi]), crlfDelay: Infinity });
    for await (const line of r) {
      if (!line) { skipped++; continue; }
      if (line.charCodeAt(0) === 0x3C) continue;         // '<' 表头
      const c = line.split('\t');
      if (c.length < 7) { bad++; continue; }
      const ts = parseTs(c[0], c[1]);
      const o = +c[2], h = +c[3], l = +c[4], cl = +c[5], v = +c[6];
      if (!isFinite(ts) || !isFinite(o) || !isFinite(h) || !isFinite(l) || !isFinite(cl) || !isFinite(v)) { bad++; continue; }
      if (ts <= prev) { dup++; continue; }
      if (ts < cutTs) { cut++; prev = ts; continue; }    // 窗口外的老数据：只更新 prev 保证单调判断
      if (!headDone) {
        firstTs = ts;
        preamble = '(function(){\n' +
          '  window.__KLINE_DATASETS__ = window.__KLINE_DATASETS__ || {};\n' +
          '  window.__KLINE_DATASETS__["' + job.id + '"] = { label: "' + labelOf(job.name, firstTs, lastTs) + '", rows: [\n';
        out.write(preamble);
        headDone = true;
      }
      prev = ts;
      /* 基本健全性：高不低于开收、低不高于开收（异常只计数，不丢数据） */
      if (h < Math.max(o, cl) - 1e-9 || l > Math.min(o, cl) + 1e-9) bad++;
      buf.push('[' + ts + ',' + price(o, job.dp) + ',' + price(h, job.dp) + ',' + price(l, job.dp) + ',' + price(cl, job.dp) + ',' + Math.round(v) + '],\n');
      n++;
      if (buf.length >= 4096) await flush();
    }
  }
  await flush(true);
  out.write(']};\n})();\n');
  await new Promise(function (res) { out.end(res); });

  const mb = (fs.statSync(job.out).size / 1048576).toFixed(1);
  console.log(job.id + ': ' + n + ' 根 (' + (cut ? '窗口外跳过 ' + cut + ', ' : '') +
    '坏行 ' + bad + ', 重复/乱序 ' + dup + ') → ' + path.basename(job.out) +
    ' (' + mb + ' MB, ' + (Date.now() - t0) + 'ms)');
  console.log('     ' + new Date(firstTs).toLocaleString() + ' → ' + new Date(lastTs).toLocaleString() +
    ' · ' + labelOf(job.name, firstTs, lastTs));
}

(async function () {
  for (const job of RUN) {
    const list = job.csvs && job.csvs.length ? job.csvs : [job.csv];
    for (const f of list) {
      if (!fs.existsSync(f)) { console.error('源文件不存在：' + f); process.exit(1); }
    }
    await build(job);
  }
  console.log('完成。');
})().catch(function (e) { console.error(e); process.exit(1); });
