#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把多个 json / json.gz 的分钟 K 线合并成一份 CSV（给 TradeReplay「导入 CSV」吃）

用法:
    python tools/merge_json_gz_to_csv.py 输出.csv 2020.json.gz 2021.json.gz ...
    python tools/merge_json_gz_to_csv.py 输出.csv D:/btc/*.json.gz          # 通配符自己展开
    python tools/merge_json_gz_to_csv.py 输出.csv D:/btc/*.json.gz --scan   # 只体检不写文件
    python tools/merge_json_gz_to_csv.py 输出.csv ... --time local          # 时间写成 YYYY-MM-DD HH:MM:SS

设计原则（宁可慢，不许丢）:
    · 逐条流式解码（不把整份 JSON 一次性建成对象列表，7 年数据也不会撑爆内存）
    · 每个文件先落盘成定长二进制临时文件，乱序的文件单独排序后再归并
    · 归并按时间升序，**时间戳完全相同**的两条只留第一条并计数；不合并、不对齐、不插空
    · 一条都解析不出来的行会被计数报出来，不会静默丢弃
    · 最后做完整性核算：期望分钟数 vs 实际条数、缺口段（含起止时间与长度）、OHLC 合法性
"""
import argparse
import heapq
import json
import os
import shutil
import struct
import sys
import tempfile
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import json_gz_to_csv as conv  # noqa: E402  复用字段别名 / 时间戳归一化

REC = struct.Struct('>qddddd')          # t(ms) + o h l c v
REC_SIZE = REC.size


def log(msg):
    sys.stdout.write(msg + '\n')
    sys.stdout.flush()


def iter_objects(text):
    """流式解码 JSON 数组里的每个对象"""
    dec = json.JSONDecoder()
    n = len(text)
    i = text.find('[')
    if i < 0:                            # 不是数组：整份当一个对象（或 JSONL）
        stripped = text.strip()
        try:
            yield json.loads(stripped)
        except json.JSONDecodeError:
            for line in stripped.splitlines():
                line = line.strip().rstrip(',')
                if line:
                    yield json.loads(line)
        return
    i += 1
    while i < n:
        c = text[i]
        if c in ' \t\r\n,':
            i += 1
            continue
        if c == ']':
            break
        obj, i = dec.raw_decode(text, i)
        yield obj


def ingest(path, tmpdir):
    """一个文件 → 定长二进制临时文件；返回统计"""
    text = conv.read_text(path)
    st = {'path': path, 'rows': 0, 'bad': 0, 'dup': 0, 'unsorted': 0,
          'tmin': None, 'tmax': None, 'fixed_hl': 0, 'raw': 0}
    tmp = os.path.join(tmpdir, os.path.basename(path) + '.bin')
    last = None
    seen = set()
    with open(tmp, 'wb') as out:
        for obj in iter_objects(text):
            st['raw'] += 1
            if not isinstance(obj, dict):
                st['bad'] += 1
                continue
            t = conv.to_ms(conv.pick(obj, conv.TIME_KEYS))
            o = conv.to_num(conv.pick(obj, conv.OPEN_KEYS))
            h = conv.to_num(conv.pick(obj, conv.HIGH_KEYS))
            l = conv.to_num(conv.pick(obj, conv.LOW_KEYS))
            c = conv.to_num(conv.pick(obj, conv.CLOSE_KEYS))
            v = conv.to_num(conv.pick(obj, conv.VOL_KEYS))
            if t is None or o is None or c is None:
                st['bad'] += 1
                continue
            h = o if h is None else h
            l = o if l is None else l
            if h < max(o, c) or l > min(o, c):
                st['fixed_hl'] += 1
            hi, lo = max(o, c, h, l), min(o, c, h, l)
            vv = 0.0 if v is None else max(0.0, v)
            key = int(t)
            if key in seen:
                st['dup'] += 1
                continue
            seen.add(key)
            if last is not None and key < last:
                st['unsorted'] += 1
            last = key
            out.write(REC.pack(key, o, hi, lo, c, vv))
            st['rows'] += 1
            st['tmin'] = key if st['tmin'] is None else min(st['tmin'], key)
            st['tmax'] = key if st['tmax'] is None else max(st['tmax'], key)
    del seen, text

    if st['unsorted']:
        # 乱序：读回来整体排序后重写，保证后续归并正确
        with open(tmp, 'rb') as f:
            blobs = [f.read(REC_SIZE) for _ in range(0, os.path.getsize(tmp) // REC_SIZE)]
        blobs.sort()
        with open(tmp, 'wb') as f:
            f.write(b''.join(blobs))
        del blobs
    st['tmp'] = tmp
    return st


def iter_bin(path, chunk=1 << 16):
    with open(path, 'rb') as f:
        while True:
            buf = f.read(REC_SIZE * chunk)
            if not buf:
                return
            for i in range(0, len(buf), REC_SIZE):
                yield buf[i:i + REC_SIZE]


def fmt_ms(ms):
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).strftime('%Y-%m-%d %H:%M:%S')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('output')
    ap.add_argument('inputs', nargs='+')
    ap.add_argument('--time', choices=('epoch', 'local', 'utc'), default='epoch',
                    help='time 列写法：epoch=13 位毫秒（默认，网站按真实时刻解析）、local=本地时间文本、utc=UTC 文本')
    ap.add_argument('--scan', action='store_true', help='只体检，不写 CSV')
    ap.add_argument('--minute', type=int, default=60, help='期望的基础周期（秒），用于缺口核算，默认 60')
    a = ap.parse_args()

    tmpdir = tempfile.mkdtemp(prefix='merge_kline_')
    try:
        stats = []
        for p in a.inputs:
            log('读取 %s ...' % os.path.basename(p))
            stats.append(ingest(p, tmpdir))

        log('')
        log('===== 逐文件体检 =====')
        total_in = 0
        for s in stats:
            total_in += s['rows']
            span = '%s → %s (UTC)' % (fmt_ms(s['tmin']), fmt_ms(s['tmax'])) if s['rows'] else '-'
            log('%-22s 原始 %8d 条 | 有效 %8d | 无法解析 %d | 文件内重复 %d | 乱序 %d | 修正高低价 %d'
                % (os.path.basename(s['path']), s['raw'], s['rows'], s['bad'], s['dup'],
                   s['unsorted'], s['fixed_hl']))
            log('%-22s %s' % ('', span))

        # 归并
        streams = [iter_bin(s['tmp']) for s in stats]
        merged = heapq.merge(*streams)
        out = None
        if not a.scan:
            out = open(a.output, 'w', encoding='utf-8', newline='\n')
            out.write('time,open,high,low,close,volume\n')

        n = 0
        cross_dup = 0
        last = None
        gaps = []
        prev = None
        step_ms = a.minute * 1000
        day_count = {}
        buf = []
        for blob in merged:
            t, o, h, l, c, v = REC.unpack(blob)
            t = int(t)
            if last is not None and t == last:
                cross_dup += 1
                continue
            if prev is not None and t - prev != step_ms:
                gaps.append((prev, t, (t - prev) // 1000))
            prev = t
            last = t
            n += 1
            d = fmt_day(t)
            day_count[d] = day_count.get(d, 0) + 1
            if out is not None:
                if a.time == 'epoch':
                    ts = str(t)
                elif a.time == 'utc':
                    ts = fmt_ms(t)
                else:
                    ts = datetime.fromtimestamp(t / 1000.0).strftime('%Y-%m-%d %H:%M:%S')
                buf.append('%s,%s,%s,%s,%s,%s\n' % (ts, conv.num(o), conv.num(h),
                                                    conv.num(l), conv.num(c), conv.num(v)))
                if len(buf) >= 20000:
                    out.write(''.join(buf))
                    buf = []
        if out is not None:
            out.write(''.join(buf))
            out.close()

        log('')
        log('===== 合并结果 =====')
        log('输出 %s' % a.output if not a.scan else '（--scan：未写文件）')
        log('K 线 %d 根 | %s → %s (UTC)' % (n, fmt_ms(last_first(stats)), fmt_ms(last)))
        log('各文件合计 %d 根，跨文件同一时间戳重复丢弃 %d 根' % (total_in, cross_dup))
        if not a.scan and os.path.exists(a.output):
            log('文件大小 %.1f MB' % (os.path.getsize(a.output) / 1048576.0))

        # 完整性核算
        span_ms = last - last_first(stats)
        expect = span_ms // step_ms + 1
        missing = expect - n
        log('')
        log('===== 完整性核算（基础周期 %d 秒）=====' % a.minute)
        log('区间内应有 %d 根，实有 %d 根，缺 %d 根（%.4f%%）'
            % (expect, n, missing, (missing * 100.0 / expect) if expect else 0))
        report_gaps(gaps, a.minute)
        report_days(day_count)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def last_first(stats):
    return min(s['tmin'] for s in stats if s['rows'])


def fmt_day(ms):
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).strftime('%Y-%m-%d')


def weekday_cn(ms):
    return '一二三四五六日'[datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).weekday()]


def report_gaps(gaps, minute):
    """把缺口按性质分类：周末休市 / 日度休市 / 单根缺失 / 其余算异常"""
    if not gaps:
        log('无缺口，逐分钟连续')
        return
    bucket = {'周末休市': [], '日度休市': [], '单根缺失': [], '短线断点': [], '异常': []}
    for prev, t, d in gaps:
        wd = datetime.fromtimestamp(prev / 1000.0, tz=timezone.utc).weekday()
        if wd == 4 and d >= 40 * 3600:
            bucket['周末休市'].append((prev, t, d))
        elif 3300 <= d <= 3660:
            bucket['日度休市'].append((prev, t, d))
        elif d == 2 * minute:
            bucket['单根缺失'].append((prev, t, d))
        elif d <= 3660:
            bucket['短线断点'].append((prev, t, d))
        else:
            bucket['异常'].append((prev, t, d))
    log('缺口段共 %d 处' % len(gaps))
    for k in ('周末休市', '日度休市', '单根缺失', '短线断点', '异常'):
        v = bucket[k]
        if not v:
            continue
        lost = sum(x[2] // minute - 1 for x in v)
        log('  %-6s %6d 处，共少 %8d 根' % (k, len(v), lost))
    bad = sorted(bucket['异常'] + bucket['单根缺失'] + bucket['短线断点'],
                 key=lambda g: g[2], reverse=True)
    if bad:
        log('非休市类断点最长的 15 段（这些才是真的要看的）：')
        for g in bad[:15]:
            log('    %s(周%s) → %s  跨 %d 秒（少 %d 根）'
                % (fmt_ms(g[0]), weekday_cn(g[0]), fmt_ms(g[1]), g[2], g[2] // minute - 1))


def report_days(day_count):
    """按「星期几」取中位数，挑出明显偏少的交易日"""
    by_wd = {}
    for d, c in day_count.items():
        wd = datetime.strptime(d, '%Y-%m-%d').weekday()
        by_wd.setdefault(wd, []).append((d, c))
    log('')
    log('每个自然日的 K 线数（UTC，按星期几取中位数）：')
    for wd in sorted(by_wd):
        arr = sorted(by_wd[wd], key=lambda x: x[1])
        med = arr[len(arr) // 2][1]
        log('  周%s  %3d 天，中位 %5d 根/天，最少 %5d 根/天' % ('一二三四五六日'[wd], len(arr), med, arr[0][1]))
    abnormal = []
    for wd, arr in by_wd.items():
        med = sorted(x[1] for x in arr)[len(arr) // 2]
        for d, c in arr:
            if c < med * 0.6:
                abnormal.append((d, c, med))
    log('明显偏少的交易日：%d 天%s' % (len(abnormal), '' if abnormal else '（无）'))
    for d, c, med in sorted(abnormal)[:20]:
        log('  %s  只有 %d 根（中位 %d）' % (d, c, med))
    if len(abnormal) > 20:
        log('  …… 另有 %d 天' % (len(abnormal) - 20))


if __name__ == '__main__':
    main()
