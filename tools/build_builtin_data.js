#!/usr/bin/env node
/*
 * 把 D:\工具\K线数据 下的原始 CSV 转换为程序内置数据集 data/*.js
 * 用法: node tools/build_builtin_data.js
 *
 * 各 CSV 格式:
 *  - BTCUSDT_2020-2026.csv : 逗号分隔, "YYYY-MM-DD HH:MM:SS"
 *  - XAU_2020-2026.csv     : 分号分隔(带BOM), "YYYY.MM.DD HH:MM" (MT4/MT5格式)
 *  - ES500_2019-2024.csv   : 逗号分隔, "M/D/YYYY HH:MM"
 *
 * 时间按墙上时钟(本地时区)解析——图表显示的时间与源文件一致。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC_DIR = 'D:/工具/K线数据';

const RE_BTC = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/;
const RE_MT  = /^(\d{4})\.(\d{2})\.(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;
const RE_US  = /^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/;

/* 各日期格式统一返回 [y,mo,d,h,mi,s] */
function toParts(re, m) {
  if (re === RE_US) return [ +m[3], +m[1], +m[2], +m[4], +m[5], +(m[6] || 0) ];
  return [ +m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0) ];
}

const JOBS = [
  {
    csv: path.join(SRC_DIR, 'BTCUSDT_2020-2026.csv'),
    out: path.join(ROOT, 'data', 'btcusdt.js'),
    id: 'BTCUSDT', label: 'BTCUSDT · 5分 2020-2026',
    delim: ',', re: RE_BTC,
  },
  {
    csv: path.join(SRC_DIR, 'XAU_2020-2026.csv'),
    out: path.join(ROOT, 'data', 'xau.js'),
    id: 'XAU', label: 'XAU 黄金 · 5分 2020-2026',
    delim: ';', re: RE_MT, bom: true,
  },
  {
    csv: path.join(SRC_DIR, 'ES500_2019-2024.csv'),
    out: path.join(ROOT, 'data', 'es500.js'),
    id: 'ES500', label: 'ES500 标普 · 5分 2019-2024',
    delim: ',', re: RE_US,
  },
];

for (const job of JOBS) {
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
    if (cols.length < 6) { skipped++; continue; }
    const m = String(cols[0]).trim().match(job.re);
    if (!m) { skipped++; continue; }
    const p = toParts(job.re, m);
    const ts = new Date(p[0], p[1] - 1, p[2], p[3], p[4], p[5]).getTime();
    const o = +cols[1], h = +cols[2], l = +cols[3], c = +cols[4], v = +cols[5];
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
