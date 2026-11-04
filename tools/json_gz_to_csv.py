#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
json.gz  →  CSV（给 TradeReplay 的「导入 CSV」吃）

用法:
    python tools/json_gz_to_csv.py 你的数据.json.gz
    python tools/json_gz_to_csv.py 你的数据.json.gz -o btc_5m.csv
    python tools/json_gz_to_csv.py 你的数据.json.gz --utc      # 时间按 UTC 写（默认本地时区）

支持输入:
    .json.gz / .json / .jsonl / .jsonl.gz（gzip 按文件头自动识别，扩展名写错也能解）

支持结构（自动识别，不用你告诉它长什么样）:
    1) [ [t,o,h,l,c,v], ... ]                        数组套数组（含 Binance 原始 klines）
    2) [ {t/o/h/l/c/v 或 time/open/high/low/close/volume ...}, ... ]
    3) { data|result|klines|candles|bars|rows|list|items: [...] }  嵌套一层或几层
    4) { "1700000000": {o:..,c:..}, ... }            时间当 key 的对象

时间戳：秒 / 毫秒 / 微秒 / 纳秒 按位数自动判定；字符串日期（ISO / 2024-01-02 09:30:00 / 20240102 093000）也认。

输出列固定为: time,open,high,low,close,volume
    time = YYYY-MM-DD HH:MM:SS（网站按本地时区解析；加 --utc 则按 UTC 写）
    volume 缺失写 0；high/low 会自动夹住 open/close；同一时刻的重复行只留第一条。
"""
import argparse
import gzip
import io
import json
import os
import re
import sys
from datetime import datetime, timezone

TIME_KEYS = ('time', 'date', 'datetime', 'timestamp', 'ts', 'open_time', 'opentime',
             'openat', 'candle_begin_time', 'starttime', 'start_time', 'begintime',
             '日期', '时间', '时刻', 't')
OPEN_KEYS = ('open', 'o', '开盘', '开盘价', 'openprice', 'open_price')
HIGH_KEYS = ('high', 'h', '最高', '最高价', 'highprice', 'high_price')
LOW_KEYS = ('low', 'l', '最低', '最低价', 'lowprice', 'low_price')
CLOSE_KEYS = ('close', 'c', '收盘', '收盘价', 'closeprice', 'close_price', 'price', 'last')
VOL_KEYS = ('volume', 'v', 'vol', 'qty', 'quantity', 'basevolume', 'base_volume',
            'volume_from', 'size', '成交量', '成交额', 'amount')
LIST_HINT_KEYS = ('data', 'result', 'results', 'klines', 'candles', 'bars', 'rows',
                  'list', 'items', 'ohlc', 'ohlcv', 'records', 'values', 'payload')

NUM_STR = re.compile(r'^-?\d+(?:\.\d+)?$')


def read_text(path):
    with open(path, 'rb') as f:
        raw = f.read()
    if raw[:2] == b'\x1f\x8b':
        raw = gzip.decompress(raw)
    for enc in ('utf-8-sig', 'utf-8', 'gb18030'):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    raise SystemExit('无法解码文件内容（试过 utf-8 / gb18030）')


def load_records(text):
    text = text.strip()
    if not text:
        raise SystemExit('文件是空的')
    try:
        obj = json.loads(text)
    except json.JSONDecodeError:
        obj = None
    if obj is not None:
        return obj
    # JSONL：一行一条
    out = []
    for line in text.splitlines():
        line = line.strip().rstrip(',')
        if not line or line in ('[', ']'):
            continue
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            pass
    if not out:
        raise SystemExit('既不是合法 JSON，也不是 JSONL')
    return out


def is_candle_row(v):
    if isinstance(v, (list, tuple)):
        return len(v) >= 5 and all(isinstance(x, (int, float, str)) or x is None for x in v[:5])
    if isinstance(v, dict):
        return pick(v, CLOSE_KEYS) is not None
    return False


def as_list(v):
    """把 {时间: 一根} 这种对象摊平成列表；键必须像时间戳，否则不认"""
    if isinstance(v, list):
        return v
    if isinstance(v, dict):
        rows = []
        for k, item in v.items():
            ks = str(k).strip()
            if not NUM_STR.match(ks):        # 'row' / 'k' 这类普通键不是时间，别当时间用
                continue
            if isinstance(item, dict):
                d = dict(item)
                d['__time__'] = ks
                rows.append(d)
            elif isinstance(item, (list, tuple)) and len(item) >= 4:
                rows.append([ks] + list(item))
        return rows if len(rows) >= 1 and len(rows) == len([1 for k in v if NUM_STR.match(str(k).strip())]) else []
    return []


def unwrap_rows(obj):
    """[{k:[t,o,h,l,c,v]}, ...] / [{k:{o:..,c:..}}, ...] → 直接取出里面那层"""
    sample = obj[:12]
    if not sample or any(not isinstance(x, dict) or len(x) != 1 for x in sample):
        return None
    for it in sample:
        if not isinstance(list(it.values())[0], (list, dict)):
            return None
    vals = []
    for it in obj:
        if not isinstance(it, dict) or len(it) != 1:
            return None
        only = list(it.values())[0]
        if not isinstance(only, (list, dict)):
            return None
        vals.append(only)
    if all(isinstance(x, (list, tuple)) and len(x) >= 5 for x in vals):
        return vals
    if all(isinstance(x, dict) for x in vals):
        return vals
    return None


def find_candles(obj, depth=0, seen=None):
    """在任意嵌套里找第一个「像 K 线数组」的列表"""
    if seen is None:
        seen = set()
    if id(obj) in seen:
        return None
    seen.add(id(obj))

    if isinstance(obj, list):
        if obj and sum(1 for x in obj[:20] if is_candle_row(x)) >= max(1, min(20, len(obj[:20])) // 2):
            return obj
        unwrapped = unwrap_rows(obj)
        if unwrapped:
            return unwrapped
        for x in obj[:5]:
            found = find_candles(x, depth + 1, seen)
            if found:
                return found
        return None

    if isinstance(obj, dict):
        low = {str(k).lower(): v for k, v in obj.items()}
        for hint in LIST_HINT_KEYS:
            if hint in low:
                found = find_candles(low[hint], depth + 1, seen)
                if found:
                    return found
        if depth < 4:
            for v in obj.values():
                found = find_candles(v, depth + 1, seen)
                if found:
                    return found
        rows = as_list(obj)
        if rows and is_candle_row(rows[0]):
            return rows
    return None


def pick(d, keys):
    # 先按「键名原样相等」匹配（避免 t / T 这种大小写不同却被合并）
    for k in keys:
        if k in d:
            return d[k]
    low = {str(k).lower().strip(): k for k in d.keys()}
    for k in keys:
        if k in low:
            return d[low[k]]
    for k in keys:
        for lk, ok in low.items():
            if k in lk:
                return d[ok]
    return None


def to_num(x):
    if x is None or isinstance(x, bool):
        return None
    if isinstance(x, (int, float)):
        return float(x)
    s = str(x).strip().replace(',', '').replace('%', '').replace(' ', '')
    if not s or not NUM_STR.match(s):
        return None
    try:
        return float(s)
    except ValueError:
        return None


def to_ms(x):
    """任意时间表示 → 毫秒时间戳"""
    if x is None:
        return None
    if isinstance(x, bool):
        return None
    if isinstance(x, (int, float)):
        v = float(x)
    else:
        s = str(x).strip()
        if not s:
            return None
        if NUM_STR.match(s):
            v = float(s)
        else:
            return parse_dt(s)
    if v > 1e17:          # 纳秒
        return v / 1e6
    if v > 1e14:          # 微秒
        return v / 1e3
    if v > 1e11:          # 毫秒
        return v
    return v * 1000.0     # 秒


def parse_dt(s):
    t = s.replace('/', '-').replace('T', ' ').strip()
    is_utc = t.endswith('Z') or '+00:00' in t
    t = t.rstrip('Z').replace('+00:00', '')
    for fmt in ('%Y-%m-%d %H:%M:%S.%f', '%Y-%m-%d %H:%M:%S', '%Y-%m-%d %H:%M',
                '%Y-%m-%d', '%Y%m%d%H%M%S', '%Y%m%d'):
        try:
            dt = datetime.strptime(t, fmt)
        except ValueError:
            continue
        if is_utc:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp() * 1000.0
    return None


def normalize(rows):
    out, bad = [], 0
    for row in rows:
        if isinstance(row, dict):
            t = to_ms(pick(row, TIME_KEYS) if '__time__' not in row else row['__time__'])
            o = to_num(pick(row, OPEN_KEYS))
            h = to_num(pick(row, HIGH_KEYS))
            l = to_num(pick(row, LOW_KEYS))
            c = to_num(pick(row, CLOSE_KEYS))
            v = to_num(pick(row, VOL_KEYS))
        elif isinstance(row, (list, tuple)):
            if len(row) < 5:
                bad += 1
                continue
            t = to_ms(row[0])
            o, h, l, c = (to_num(x) for x in row[1:5])
            v = to_num(row[5]) if len(row) > 5 else None
        else:
            bad += 1
            continue
        if t is None or o is None or c is None:
            bad += 1
            continue
        h = o if h is None else h
        l = o if l is None else l
        hi, lo = max(o, c, h, l), min(o, c, h, l)
        out.append((t, o, hi, lo, c, 0.0 if v is None else max(0.0, v)))

    out.sort(key=lambda r: r[0])
    seen, dedup = set(), []
    for r in out:
        key = int(r[0])
        if key in seen:
            continue
        seen.add(key)
        dedup.append(r)
    return dedup, bad, len(out) - len(dedup)


def fmt_ts(ms, utc):
    dt = datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc if utc else None)
    return dt.strftime('%Y-%m-%d %H:%M:%S')


def num(x):
    if x == int(x) and abs(x) < 1e15:
        return str(int(x))
    return ('%.10f' % x).rstrip('0').rstrip('.')


def main():
    ap = argparse.ArgumentParser(description='json.gz → TradeReplay 可导入的 CSV')
    ap.add_argument('input')
    ap.add_argument('-o', '--output')
    ap.add_argument('--utc', action='store_true', help='时间按 UTC 写（默认本地时区）')
    a = ap.parse_args()

    if not os.path.isfile(a.input):
        raise SystemExit('找不到文件: ' + a.input)

    text = read_text(a.input)
    records = load_records(text)
    rows = find_candles(records)
    if not rows:
        raise SystemExit('没在这份 JSON 里找到 K 线数组。把你的文件头 200 字符发我，我补一条识别规则。')

    data, bad, dup = normalize(rows)
    if not data:
        raise SystemExit('找到数组了，但没有一行能解析出时间+开+收（共 %d 条）' % len(rows))

    out = a.output or (re.sub(r'\.(json|jsonl)(\.gz)?$', '', a.input, flags=re.I) + '.csv')
    buf = io.StringIO()
    buf.write('time,open,high,low,close,volume\n')
    for t, o, h, l, c, v in data:
        buf.write('%s,%s,%s,%s,%s,%s\n' % (fmt_ts(t, a.utc), num(o), num(h), num(l), num(c), num(v)))
    with open(out, 'w', encoding='utf-8', newline='\n') as f:
        f.write(buf.getvalue())

    span = '%s → %s' % (fmt_ts(data[0][0], a.utc), fmt_ts(data[-1][0], a.utc))
    print('已生成 %s' % out)
    print('  K 线 %d 根 | 时间 %s | 首收 %s | 末收 %s' % (len(data), span, num(data[0][4]), num(data[-1][4])))
    if bad:
        print('  跳过无法解析的行: %d' % bad)
    if dup:
        print('  同一时刻重复、只留第一条: %d' % dup)


if __name__ == '__main__':
    main()
