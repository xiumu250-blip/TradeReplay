#!/usr/bin/env node
/*
 * 把 D:\工具\K线数据 下的原始 CSV 转换为程序内置数据集 data/*.js
 * 用法: node tools/build_builtin_data.js            全部重建
 *       node tools/build_builtin_data.js SP500      只重建指定 id（避免重写未变动的大文件）
 *
 * 各 CSV 格式:
 *  - BTCUSDT_2020-2026.csv : 逗号分隔, "YYYY-MM-DD HH:MM:SS"
 *  - XAU_2020-2026.csv     : 分号分隔(带BOM), "YYYY.MM.DD HH:MM" (MT4/MT5格式)
 *  - SP500_2020_2026.csv   : 逗号分隔(带BOM), 表头含 ts 列
 *        ts(=UTC epoch 秒), datetime_utc, datetime_utc_plus_8, o,h,l,c, ao,ah,al,ac, v, source_year
 *        只取 ts + o/h/l/c/v 六列（ao/ah/al/ac 是另一路同标的序列，本项目不使用）。
 *        时间保留 **真实 UTC 时间戳**，因此浏览器（+8）呈现的就是 CSV 里的
 *        datetime_utc_plus_8 列 —— 北京时间的墙上时钟。
 *
 * 时间按墙上时钟(本地时区)解析——图表显示的时间与源文件一致。
 * （SP500 例外：保留真实 UTC 时间戳，见上。）
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC_DIR = 'D:/工具/K线数据';

const RE_BTC = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/;
const RE_MT  = /^(\d{4})\.(\d{2})\.(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;

/* 各日期格式统一返回 [y,mo,d,h,mi,s] */
function toParts(re, m) {
  return [ +m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0) ];
}

const JOBS = [
  {
    csv: path.join(SRC_DIR, 'BTCUSDT_2020-2026.csv'),
    out: path.join(ROOT, 'data', 'btcusdt.js'),
    id: 'BTCUSDT', label: 'BTC · 比特币 5分 2020-2026',
    delim: ',', re: RE_BTC,
  },
  {
    csv: path.join(SRC_DIR, 'XAU_2020-2026.csv'),
    out: path.join(ROOT, 'data', 'xau.js'),
    id: 'XAU', label: 'XAU · 黄金 5分 2020-2026',
    delim: ';', re: RE_MT, bom: true,
  },
  {
    /* SP500：按列下标取值（表头里 ao/ah/al/ac 是另一路序列，跳过） */
    csv: path.join(SRC_DIR, 'SP500_2020_2026.csv'),
    out: path.join(ROOT, 'data', 'sp500.js'),
    id: 'SP500', label: 'SP500 · 标普500 5分 2020-2026',
    delim: ',', bom: true, epoch: true,
    cols: { t: 0, o: 3, h: 4, l: 5, c: 6, v: 10 },
  },
];

const ONLY = process.argv[2] ? String(process.argv[2]).toUpperCase() : null;
const RUN = ONLY ? JOBS.filter(function (j) { return j.id === ONLY; }) : JOBS;
if (ONLY && !RUN.length) {
  console.error('未找到数据集 id：' + ONLY + '（可选：' + JOBS.map(function (j) { return j.id; }).join(' / ') + '）');
  process.exit(1);
}

for (const job of RUN) {
  const t0 = Date.now();
  const raw = fs.readFileSync(job.csv, 'utf-8');
  const lines = raw.split('\n');
  const rows = [];
  let skipped = 0, lastTs = -Infinity, dup = 0;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (job.bom && i === 0) line = line.replace(/^\uFEFF/, '');
    if (!line || i === 0) continue;          // 空行 / 表头
    const cols = line.split(job.delim);

    let ts, o, h, l, c, v;
    if (job.epoch) {                          // 按下标取值，时间列是 epoch（秒/毫秒自适应）
      const k = job.cols;
      if (cols.length <= k.v) { skipped++; continue; }
      ts = Number(String(cols[k.t]).trim());
      if (!isFinite(ts)) { skipped++; continue; }
      ts = String(cols[k.t]).trim().length <= 10 ? ts * 1000 : ts;
      o = +cols[k.o]; h = +cols[k.h]; l = +cols[k.l]; c = +cols[k.c]; v = +cols[k.v];
    } else {                                  // 首列是日期字符串
      if (cols.length < 6) { skipped++; continue; }
      const m = String(cols[0]).trim().match(job.re);
      if (!m) { skipped++; continue; }
      const p = toParts(job.re, m);
      ts = new Date(p[0], p[1] - 1, p[2], p[3], p[4], p[5]).getTime();
      o = +cols[1]; h = +cols[2]; l = +cols[3]; c = +cols[4]; v = +cols[5];
    }

    if (!isFinite(ts) || !isFinite(o) || !isFinite(h) || !isFinite(l) || !isFinite(c) || !isFinite(v)) { skipped++; continue; }
    if (ts <= lastTs) { dup++; continue; }   // 时间必须单调递增
    lastTs = ts;
    rows.push([ts, o, h, l, c, v]);
  }
  const body = rows.map(function (r) {
    return '[' + r.join(',') + '],';
  }).join('\n');
  const js = '(function(){\n' +
    '  window.__KLINE_DATASETS__ = window.__KLINE_DATASETS__ || {};\n' +
    '  window.__KLINE_DATASETS__["' + job.id + '"] = { label: "' + job.label + '", rows: [\n' +
    body + '\n]};\n})();\n';
  fs.writeFileSync(job.out, js, 'utf-8');
  const mb = (fs.statSync(job.out).size / 1048576).toFixed(1);
  console.log(job.id + ': ' + rows.length + ' 根 (' + skipped + ' 跳过, ' + dup + ' 重复/乱序) → ' +
    job.out + ' (' + mb + ' MB, ' + (Date.now() - t0) + 'ms)');
}
console.log('完成。');
