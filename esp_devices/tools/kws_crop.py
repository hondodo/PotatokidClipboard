#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""批量裁剪 KWS 采集样本：把非语音的头尾切掉，每条统一成模型窗口长度（默认 1.0s）。

采集端（ESP）按下即开始录音，因此每条文件开头都有一段按键"咔"声，词的位置
每次都不一样（有时偏前、有时偏后）。本脚本分两步定位：

  1. 先在整条音频上滑一个 TARGET 长的窗，取能量总和最大的那一窗（词必然在其中，
     单帧噪声尖峰只占 1/100 权重，抢不走窗口）；
  2. 在窗内做 VAD（分位数估噪声底/语音峰，阈值 = noise + 0.35*(peak-noise)），
     以窗内最强帧为锚点向两侧扩张，静音超过 BRIDGE_GAP 即停；
  3. 用语音段中点重新居中切出 TARGET 长的片段（贴边则整体平移）；
  4. 两端加 5ms 淡入淡出，避免切点爆音。

输出报告会给出 coverage（本文件的语音能量有多少落进裁剪窗），<0.9 的需要人工看一眼。

用法：
    python kws_crop.py --src <数据集目录> --dry-run
    python kws_crop.py --src <数据集目录> --out <输出目录>
"""
from __future__ import print_function

import argparse
import array
import math
import os
import sys
import wave

CLICK_SKIP = 0.12      # 开头这段时间不参与"最强帧"锚定（按键瞬态）
HOP = 0.01             # 包络帧长
BRIDGE_GAP = 0.12      # 段内允许的最长静音（跨过闭口/塞音）
FADE = 0.005           # 两端淡入淡出
SPEECH_RATIO = 0.35    # 阈值 = noise + RATIO*(p95-noise)


def read_wav(path):
    w = wave.open(path, 'rb')
    ch, sw, sr, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
    raw = w.readframes(n)
    w.close()
    if sw != 2:
        raise ValueError('只支持 16bit wav: %s' % path)
    data = array.array('h')
    data.frombytes(raw)
    if ch > 1:                       # 混成单声道
        mono = array.array('h', [0]) * (len(data) // ch)
        for i in range(len(mono)):
            acc = 0
            for c in range(ch):
                acc += data[i * ch + c]
            mono[i] = acc // ch
        data = mono
    return data, sr


def envelope(data, sr, hop=HOP):
    h = max(1, int(sr * hop))
    out = []
    for i in range(0, max(0, len(data) - h + 1), h):
        seg = data[i:i + h]
        s = 0
        for v in seg:
            s += v * v
        out.append(math.sqrt(s / h))
    return out, h


def pct(sorted_vals, q):
    if not sorted_vals:
        return 0.0
    i = min(len(sorted_vals) - 1, max(0, int(round(q * (len(sorted_vals) - 1)))))
    return sorted_vals[i]


def best_window(env, hop, target):
    """返回能量总和最大的 TARGET 窗起点帧号。"""
    w = max(1, int(round(target / hop)))
    if len(env) <= w:
        return 0
    acc = sum(v * v for v in env[:w])
    best, best_i = acc, 0
    for i in range(1, len(env) - w + 1):
        acc += env[i + w - 1] ** 2 - env[i - 1] ** 2
        if acc > best:
            best, best_i = acc, i
    return best_i


def detect(env, hop, target):
    """返回 (onset_frame, offset_frame, thr, coverage)；frame 单位 = hop。"""
    w = max(1, int(round(target / hop)))
    start = best_window(env, hop, target)
    win = env[start:start + w]
    vals_all = sorted(env)
    noise = pct(vals_all, 0.20)
    peak = pct(sorted(win), 0.95)
    if peak < 200:                       # 整条都很安静，视为无有效语音
        return None
    thr = noise + SPEECH_RATIO * (peak - noise)

    skip = int(CLICK_SKIP / hop)
    lo = start + skip if start <= skip else start
    hi = min(len(env), start + w)
    anchor = max(range(lo, hi), key=lambda i: env[i]) if hi > lo else start

    gap = max(1, int(BRIDGE_GAP / hop))
    i, quiet = anchor, 0
    while i >= skip:
        if env[i] < thr:
            quiet += 1
            if quiet > gap:
                break
        else:
            quiet = 0
        i -= 1
    onset = i + quiet + 1

    i, quiet = anchor, 0
    while i < len(env):
        if env[i] < thr:
            quiet += 1
            if quiet > gap:
                break
        else:
            quiet = 0
        i += 1
    offset = i - quiet

    # coverage：全文件语音能量里有多少落进裁剪窗（开头按键瞬态不算，否则永远偏低）
    skip = max(skip, 1)
    total = sum(v * v for v in env[skip:] if v >= thr) or 1.0
    inside = sum(v * v for v in env[start:start + w] if v >= thr)
    return max(skip, onset), offset, thr, inside / total


def crop(data, sr, onset_f, offset_f, hop, target):
    n = int(round(target * sr))
    center = int((onset_f + offset_f) / 2.0 * hop * sr)
    s = center - n // 2
    s = max(0, min(s, max(0, len(data) - n)))
    out = data[s:s + n]
    if len(out) < n:                  # 源文件不足 1s，前补零
        out = array.array('h', [0]) * (n - len(out)) + out
    f = max(1, int(FADE * sr))
    for i in range(f):
        g = i / float(f)
        out[i] = int(out[i] * g)
        out[n - 1 - i] = int(out[n - 1 - i] * g)
    return out, s / float(sr)


def write_wav(path, samples, sr):
    w = wave.open(path, 'wb')
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(sr)
    w.writeframes(samples.tobytes())
    w.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True)
    ap.add_argument('--out', default='')
    ap.add_argument('--classes', default='wake,c1,c2')
    ap.add_argument('--target', type=float, default=1.0)
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()

    out_root = args.out or os.path.join(args.src, '_cropped')
    report, warn = [], []
    for cls in args.classes.split(','):
        cls = cls.strip()
        d = os.path.join(args.src, cls)
        if not os.path.isdir(d):
            print('跳过（无此目录）: %s' % cls)
            continue
        files = sorted(f for f in os.listdir(d) if f.lower().endswith('.wav'))
        if not args.dry_run:
            os.makedirs(os.path.join(out_root, cls), exist_ok=True)
        for fn in files:
            fp = os.path.join(d, fn)
            data, sr = read_wav(fp)
            env, _ = envelope(data, sr)
            seg = detect(env, HOP, args.target)
            total = len(data) / float(sr)
            if seg is None:
                warn.append((cls, fn, 'nospeech'))
                report.append(dict(cls=cls, fn=fn, total=total, on=0, off=0,
                                   dur=0, cov=0, at=0, tag='nospeech'))
                continue
            on_f, off_f, _thr, cov = seg
            c_on, c_off = on_f * HOP, off_f * HOP
            tag = 'ok'
            if cov < 0.90 or (c_off - c_on) > args.target:
                tag = 'check'
                warn.append((cls, fn, 'cov %.2f dur %.2f' % (cov, c_off - c_on)))
            if args.dry_run:
                at = max(0.0, min((c_on + c_off) / 2.0 - args.target / 2.0,
                                  max(0.0, total - args.target)))
            else:
                cs, at = crop(data, sr, on_f, off_f, HOP, args.target)
                write_wav(os.path.join(out_root, cls, fn), cs, sr)
            report.append(dict(cls=cls, fn=fn, total=total, on=c_on, off=c_off,
                               dur=c_off - c_on, cov=cov, at=at, tag=tag))

    print('%-5s %-32s %5s %5s %5s %5s %5s %5s %s' % (
        'class', 'file', 'len', 'on', 'off', 'dur', 'cov', 'cut@', 'tag'))
    for r in report:
        print('%-5s %-32s %5.2f %5.2f %5.2f %5.2f %5.2f %5.2f %s' % (
            r['cls'], r['fn'][-24:], r['total'], r['on'], r['off'],
            r['dur'], r['cov'], r['at'], r['tag']))

    print('\n汇总：')
    by = {}
    for r in report:
        by.setdefault(r['cls'], []).append(r['dur'])
    for cls in sorted(by):
        ds = sorted(by[cls])
        print('  %-5s n=%d  dur min/med/max = %.2f/%.2f/%.2f' % (
            cls, len(ds), ds[0], ds[len(ds) // 2], ds[-1]))
    if warn:
        print('\n需要人工确认 %d 条：' % len(warn))
        for w in warn[:20]:
            print('  %s/%s  %s' % w)
        if len(warn) > 20:
            print('  …… 其余 %d 条见 report.csv' % (len(warn) - 20))
    if not args.dry_run:
        csv_path = os.path.join(out_root, 'report.csv')
        with open(csv_path, 'w') as f:
            f.write('class,file,src_len,onset,offset,speech_dur,coverage,cut_start,tag\n')
            for r in report:
                f.write('%s,%s,%.3f,%.3f,%.3f,%.3f,%.3f,%.3f,%s\n' % (
                    r['cls'], r['fn'], r['total'], r['on'], r['off'],
                    r['dur'], r['cov'], r['at'], r['tag']))
        print('\n输出目录: %s' % out_root)
        print('报告: %s' % csv_path)


if __name__ == '__main__':
    sys.exit(main())
