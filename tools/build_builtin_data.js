#!/usr/bin/env node
/*
 * 把 D 盘的原始 CSV 转换成程序内置数据集 data/*.js
 *
 * 用法: node tools/build_builtin_data.js                全部重建（默认源文件全量）
 *       node tools/build_builtin_data.js XAU            只重建指定 id
 *       node tools/build_builtin_data.js --months=0     全量（默认；源本身只有 2024-2026）
 *       node tools/build_builtin_data.js --months=12    只留最近 12 个月
 *       node tools/build_builtin_data.js --shift-hours=0  不做时区换算（保持源文件墙上时钟）
 *
 * 源文件（MT5 导出，Tab 分隔，首行是 <DATE> <TIME> ... 表头）：
 *   D:/Source/K线数据/XAU_M1_2024_2026.csv   黄金 1 分 2024-01-02 → 2026-11-20
 *   D:/Source/K线数据/NQ_M1_2024_2026.csv    纳指 1 分 2024-01-02 → 2026-11-20
 *   （2026-11-21 G133：品种重新洗牌为 **XAU + NQ**；旧的 BTC / EURUSD / NQ100 / XAU5M
 *     全部下线，源目录也从 D:/ 挪到 D:/Source/K线数据/）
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

const JOBS = [
  {
    csv: path.join(SRC_DIR, 'XAU_M1_2024_2026.csv'),
    out: path.join(ROOT, 'data', 'xau.js'),
    id: 'XAU',
    name: 'XAU · 黄金',
  },
  {
    csv: path.join(SRC_DIR, 'NQ_M1_2024_2026.csv'),
    out: path.join(ROOT, 'data', 'nq.js'),
    id: 'NQ',
    name: 'NQ · 纳指',
  },
  /* 2026-11-29：ES（标普500）与 XAG（白银）两条随 SMT 分屏功能一并下线 ——
   *   任务条目删除，产物 data/es.js / data/xag.js 也已删除。
   *   源 CSV 仍在 D:/Source/K线数据/ 下（未删），将来要再加回来，把条目照下面格式补上即可：
   *   { csv: path.join(SRC_DIR, '<源文件>.csv'), out: path.join(ROOT,'data','<id 小写>.js'),
   *     id: '<ID>', name: '<ID> · <中文名>', dp: <报价小数位，缺省 2> }
   *   dp 字段的用途见下面 toRow / formatRow：报价粒度比 2 位更细的品种必须显式给 dp，
   *   否则 toFixed(2) 会把最小变动单位抹平、K 线实体变形。 */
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
  const lastTs = readLastLine(job.csv);
  if (!isFinite(lastTs)) throw new Error('读不到最后一根时间：' + job.csv);

  let cutTs = -Infinity;
  if (MONTHS > 0) {
    const d = new Date(lastTs);
    d.setMonth(d.getMonth() - MONTHS);
    cutTs = d.getTime();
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

  const r = rl.createInterface({ input: fs.createReadStream(job.csv), crlfDelay: Infinity });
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
    if (!fs.existsSync(job.csv)) { console.error('源文件不存在：' + job.csv); process.exit(1); }
    await build(job);
  }
  console.log('完成。');
})().catch(function (e) { console.error(e); process.exit(1); });
