#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""一次性交叉复核：不经合并脚本，直接把 .gz 源解包成字典，与合并后的 CSV 逐值比对。

用法: python tools/_xcheck_sources.py 输出.csv 源1.json.gz 源2.json.gz ...
"""
import gzip
import io
import json
import sys
from datetime import datetime, timezone


def utc(ms):
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).strftime('%Y-%m-%d %H:%M:%S')


def main():
    csv_path = sys.argv[1]
    srcs = sys.argv[2:]

    # 1) 源：完全独立地解包，只认 ts/o/h/l/c/v 六个键
    src = {}
    per_file = []
    for p in srcs:
        n = 0
        with gzip.open(p, 'rb') as f:
            blob = f.read()
        arr = json.loads(blob.decode('utf-8'))
        del blob
        for r in arr:
            ts = int(r['ts'])
            key = ts * 1000 if ts < 1e11 else ts          # 秒 → 毫秒
            if key in src:
                print('!! 源文件之间出现同一时间戳 %s' % key)
            src[key] = (float(r['o']), float(r['h']), float(r['l']), float(r['c']), float(r['v']))
            n += 1
        per_file.append((p.split('/')[-1].split('\\')[-1], n))
        del arr

    # 2) CSV：逐行读，与源逐字段比对
    seen = set()
    bad_val = []
    not_in_src = []
    rows = 0
    align = 0
    with io.open(csv_path, 'r', encoding='utf-8') as f:
        assert f.readline().strip() == 'time,open,high,low,close,volume'
        for line in f:
            p = line.rstrip('\n').split(',')
            rows += 1
            t = int(p[0])
            o, h, l, c, v = (float(x) for x in p[1:])
            if t % 300000 != 0:
                align += 1
            seen.add(t)
            real = src.get(t)
            if real is None:
                not_in_src.append(t)
                continue
            if (o, h, l, c) != real[:4] or abs(v - real[4]) > 1e-9:
                if len(bad_val) < 10:
                    bad_val.append((t, (o, h, l, c, v), real))

    missing = [t for t in src if t not in seen]

    print('=' * 62)
    print('源文件逐份条数：')
    for name, n in per_file:
        print('  %-16s %8d' % (name, n))
    print('  源合计          %8d' % len(src))
    print('')
    print('CSV 数据行        %8d' % rows)
    print('两边条数相等      %s' % ('是' if rows == len(src) else '否  ← 不一致！'))
    print('CSV 有、源里没有  %d %s' % (len(not_in_src),
                                   '' if not not_in_src else '← ' + utc(not_in_src[0])))
    print('源里有、CSV 没有  %d %s' % (len(missing),
                                   '' if not missing else '← ' + utc(missing[0])))
    print('OHLCV 值不一致    %d' % len(bad_val))
    for b in bad_val:
        print('    %s  CSV=%s  源=%s' % (utc(b[0]), b[1], b[2]))
    print('时间戳非 5 分钟整点 %d' % align)
    if len(src):
        ks = sorted(src)
        print('源时间范围        %s → %s (UTC)' % (utc(ks[0]), utc(ks[-1])))
    print('=' * 62)
    ok = (rows == len(src) and not not_in_src and not missing and not bad_val and not align)
    print('结论：%s' % ('逐值完全一致，无丢失、无篡改、无错位' if ok else '存在问题，见上'))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
