#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""独立复核合并后的 CSV：不复用合并脚本的任何代码，逐行重算"""
import io
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone

path = sys.argv[1] if len(sys.argv) > 1 else 'BTC_1m_2020-2026.csv'
step_s = int(sys.argv[2]) if len(sys.argv) > 2 else 60      # 基础周期（秒）：分钟线 60、五分钟线 300
step_ms = step_s * 1000

def utc(ms):
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc)

rows = 0
dup = 0
bad_order = 0
bad_ohlc = 0
bad_num = 0
prev = None
gaps = Counter()
gap_examples = defaultdict(list)
day_count = Counter()
year_count = Counter()
year_days = Counter()
first = last = None

with io.open(path, 'r', encoding='utf-8') as f:
    header = f.readline().strip()
    assert header == 'time,open,high,low,close,volume', header
    for line in f:
        rows += 1
        p = line.rstrip('\n').split(',')
        if len(p) != 6:
            bad_num += 1
            continue
        t = int(p[0])
        o, h, l, c, v = (float(x) for x in p[1:])
        if not (h >= max(o, c) and l <= min(o, c)):
            bad_ohlc += 1
        if prev is not None:
            if t == prev:
                dup += 1
            elif t < prev:
                bad_order += 1
            elif t - prev != step_ms:
                d = (t - prev) // step_ms
                gaps[d] += 1
                if len(gap_examples[d]) < 3:
                    gap_examples[d].append((prev, t))
        prev = t
        if first is None:
            first = t
        last = t
        day_count[utc(t).strftime('%Y-%m-%d')] += 1
        y = utc(t).year
        year_count[y] += 1

print('文件 %s' % path)
print('数据行 %d | 时间 %s → %s (UTC)' % (rows, utc(first), utc(last)))
print('重复时间戳 %d | 逆序 %d | OHLC 非法 %d | 列数异常 %d' % (dup, bad_order, bad_ohlc, bad_num))
print('')
print('按年：')
for y in sorted(year_count):
    print('  %d  %8d 根   %d 个交易日' % (y, year_count[y], len([d for d in day_count if d.startswith(str(y))])))
print('')
print('缺口（按缺失分钟数分组，前 15 组）：')
for d, n in gaps.most_common(15):
    ex = gap_examples[d][0]
    wd = '一二三四五六日'[utc(ex[0]).weekday()]
    print('  少 %5d 根  %6d 处   例：%s(周%s) → %s' % (d - 1, n, utc(ex[0]), wd, utc(ex[1])))
total_missing = sum((d - 1) * n for d, n in gaps.items())
print('  合计缺 %d 根' % total_missing)
print('')
print('每星期几的交易日数与每日根数：')
byw = defaultdict(list)
for d, n in day_count.items():
    wd = datetime.strptime(d, '%Y-%m-%d').weekday()
    byw[wd].append(n)
for wd in range(7):
    if wd not in byw:
        print('  周%s  0 天' % '一二三四五六日'[wd])
        continue
    a = sorted(byw[wd])
    print('  周%s  %3d 天  中位 %4d  最少 %4d  最多 %4d' % ('一二三四五六日'[wd], len(a), a[len(a) // 2], a[0], a[-1]))
