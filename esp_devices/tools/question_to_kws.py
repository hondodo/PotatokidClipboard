#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把智能语音对话的提问源音频，转成 Edge Impulse KWS 训练样本。

背景：远程无法用设备现场采集 wake/c1-c6/noise/unknown。提问源音频
（question/*.wav，16kHz/16bit/mono）是同一批麦克风录的真实人声，可以复用。

两条产出路径（与 kws_crop.py 的方向相反：这里是从长句里切出多个 1 秒段）：

  unknown  提问长句 -> VAD 找语音段 -> 滑 1 秒窗口 -> 语音占比达标的段。
           命中有目标命令词的整条提问直接剔除，避免和 wake/c1-c6 撞类。
  noise    仅从【原始未 trim】WAV 的首尾静音 / 词间停顿里取 1 秒纯静音段。
           绝不用人声词做 noise——那会教模型「人声=噪声」，直接毁掉 wake/c1-c6。

约定：
  - history.json 的 id 即 WAV 文件名（不含 .wav），question 字段是转写文本；
  - 只处理原始 WAV（非 *-trim.wav），trim 版已被裁掉首尾静音，不能提 noise；
  - 输出文件名带 unknown_ / noise_ 前缀， EI 上传时按前缀自动分类。

用法：
  python question_to_kws.py --src <原始wav目录> --history history.json --out <输出目录> --dry-run
  python question_to_kws.py --src <原始wav目录> --history history.json --out <输出目录>
"""
from __future__ import print_function

import argparse
import array
import csv
import json
import math
import os
import sys
import wave

HOP = 0.01            # 包络帧长 10ms
TARGET = 1.0          # EI 窗口长度（秒），与采集清单一致
FADE = 0.005          # 两端淡入淡出，避免切点爆音
SPEECH_RATIO = 0.35   # VAD 阈值 = noise + RATIO*(peak-noise)
MIN_SPEECH = 0.30     # unknown 窗口内语音帧占比下限
NOISE_PEAK_MAX = 2500 # noise 窗口内允许的最大 RMS（16bit），超过视为有人声
BRIDGE_GAP = 0.12     # 语音段内允许的最长静音
STEP = 0.50           # 滑窗步长：50% 重叠，保证不漏掉靠边的词

# 目标命令词：提问文本命中其中任意一个，整条不产 unknown。
# 宁可多剔除——喂进「同一个声音既是 c3 又是 unknown」的矛盾样本比少几条数据糟得多。
COMMAND_WORDS = [
    '土豆同学', '土豆',            # wake
    '录留言', '播留言', '播放留言', '留言', '录音',   # c1 / c2
    '开灯', '关灯', '灯',          # c3 / c4
    '播音乐', '播放音乐', '放音乐', '音乐',           # c5
    '停住', '停下', '停止',        # c6
]


def read_wav(path):
    w = wave.open(path, 'rb')
    ch, sw, sr, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
    raw = w.readframes(n)
    w.close()
    if sw != 2:
        raise ValueError('只支持 16bit wav: %s' % path)
    data = array.array('h')
    data.frombytes(raw)
    if ch > 1:
        mono = array.array('h', [0]) * (len(data) // ch)
        for i in range(len(mono)):
            mono[i] = sum(data[i * ch + c] for c in range(ch)) // ch
        data = mono
    return data, sr


def envelope(data, sr):
    h = max(1, int(sr * HOP))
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


def vad_threshold(env):
    s = sorted(env)
    noise = pct(s, 0.20)
    peak = pct(s, 0.95)
    return noise, max(noise + SPEECH_RATIO * (peak - noise), 600.0)


def hit_command(text):
    for w in COMMAND_WORDS:
        if w in text:
            return w
    return ''


def windows(n_frames, win, step):
    """生成 (start, end) 帧窗口，末尾不足 win 的丢弃。"""
    if n_frames < win:
        return []
    out = []
    s = 0
    while s + win <= n_frames:
        out.append((s, s + win))
        s += step
    return out


def crop_write(data, sr, s_frame, hop, target, fade, path):
    n = int(round(target * sr))
    start = int(s_frame * hop * sr)
    start = max(0, min(start, max(0, len(data) - n)))
    out = data[start:start + n]
    if len(out) < n:
        out = array.array('h', [0]) * (n - len(out)) + out
    f = max(1, int(fade * sr))
    for i in range(f):
        g = i / float(f)
        out[i] = int(out[i] * g)
        out[n - 1 - i] = int(out[n - 1 - i] * g)
    w = wave.open(path, 'wb')
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(sr)
    w.writeframes(out.tobytes())
    w.close()
    return start / float(sr)


def main(argv=None):
    ap = argparse.ArgumentParser(description='提问源音频 -> EI KWS unknown/noise 样本')
    ap.add_argument('--src', required=True, help='原始提问 WAV 目录（非 trim）')
    ap.add_argument('--history', required=True, help='history.json（提供提问文本）')
    ap.add_argument('--out', required=True, help='输出目录')
    ap.add_argument('--target', type=float, default=TARGET)
    ap.add_argument('--max-unknown', type=int, default=2, help='每条音频最多产多少 unknown 段，0=不限（默认2，控类别平衡）')
    ap.add_argument('--max-noise', type=int, default=2, help='每条音频最多产多少 noise 段，0=不限')
    ap.add_argument('--flat', action='store_true',
                    help='平铺输出到 --out 顶层，文件名用「unknown.」「noise.」前缀，'
                         '与已有的 wake./c1./c2. 样本合并成同一 EI 数据集')
    ap.add_argument('--dry-run', action='store_true', help='只统计不写文件')
    args = ap.parse_args(argv)

    hist = json.load(open(args.history, encoding='utf-8'))
    text_by_id = {}
    for rec in hist:
        rid = str(rec.get('id') or '')
        if rid:
            text_by_id[rid] = str(rec.get('question') or '')

    win = max(1, int(round(args.target / HOP)))
    step = max(1, int(round(STEP / HOP)))
    out_u = os.path.join(args.out, 'unknown')
    out_n = os.path.join(args.out, 'noise')
    if not args.dry_run:
        if args.flat:
            os.makedirs(args.out, exist_ok=True)
        else:
            os.makedirs(out_u, exist_ok=True)
            os.makedirs(out_n, exist_ok=True)

    report, excluded = [], []
    stat = dict(src_total=0, cmd_excluded=0, no_text=0, unknown=0, noise=0, empty=0)
    # flat 模式：与已有 wake./c1./c2. 样本同层，用点号前缀；否则分目录 + 下划线前缀。
    u_dir = args.out if args.flat else out_u
    n_dir = args.out if args.flat else out_n
    u_sep = '.' if args.flat else '_'
    n_sep = '.' if args.flat else '_'

    files = sorted(f for f in os.listdir(args.src) if f.lower().endswith('.wav')
                   and not f.endswith('-trim.wav'))
    for fn in files:
        stat['src_total'] += 1
        rid = fn[:-4]
        text = text_by_id.get(rid, '')
        if not text:
            # 没有转写就无法确认是否含命令词，保守剔除，绝不盲目标 unknown。
            stat['no_text'] += 1
            excluded.append((fn, text, 'NO_TEXT'))
            continue
        hit = hit_command(text)
        if hit:
            stat['cmd_excluded'] += 1
            excluded.append((fn, text, hit))
            continue

        data, sr = read_wav(os.path.join(args.src, fn))
        env, _ = envelope(data, sr)
        if len(env) < win:
            stat['empty'] += 1
            continue
        noise_floor, thr = vad_threshold(env)

        # ---- unknown：按语音占比排序，取最优且互不重叠的 N 段 ----
        # 滑窗 50% 重叠，若全收会让同一句话的相邻段同时落进 EI 的 train/test，
        # 造成验证虚高。这里先按质量排序，再贪心挑不重叠的窗口。
        cands = []
        for (a, b) in windows(len(env), win, step):
            seg = env[a:b]
            speech = sum(1 for v in seg if v >= thr)
            ratio = speech / float(win)
            if ratio >= MIN_SPEECH:
                cands.append((ratio, a, max(seg)))
        cands.sort(reverse=True)
        picked = []
        for ratio, a, pk in cands:
            if len(picked) >= (args.max_unknown or len(cands)):
                break
            if any(abs(a - p) < win for p in picked):   # 与已选窗口重叠
                continue
            picked.append(a)
            at = a * HOP
            if not args.dry_run:
                dst = os.path.join(u_dir, 'unknown%s%s%s%02d.wav' % (
                    u_sep, rid, u_sep, len(picked)))
                at = crop_write(data, sr, a, HOP, args.target, FADE, dst)
            else:
                dst = ''
            report.append(('unknown', dst, fn, text, at, args.target, ratio, pk, 'top-pick'))
            stat['unknown'] += 1

        # ---- noise：整窗 RMS 都低于阈值的静音窗口，取最安静且不重叠的 N 段 ----
        n_cands = []
        for (a, b) in windows(len(env), win, step):
            seg = env[a:b]
            pk = max(seg)
            if pk < thr and pk < NOISE_PEAK_MAX:
                n_cands.append((-pk, a, pk))   # 峰值越小越安静，排前面
        n_cands.sort()
        npicked = []
        for negpk, a, pk in n_cands:
            if len(npicked) >= (args.max_noise or len(n_cands)):
                break
            if any(abs(a - p) < win for p in npicked):
                continue
            npicked.append(a)
            at = a * HOP
            if not args.dry_run:
                dst = os.path.join(n_dir, 'noise%s%s%s%02d.wav' % (
                    n_sep, rid, n_sep, len(npicked)))
                at = crop_write(data, sr, a, HOP, args.target, FADE, dst)
            else:
                dst = ''
            report.append(('noise', dst, fn, text, at, args.target, 0.0, pk, 'silence'))
            stat['noise'] += 1

    if not args.dry_run:
        with open(os.path.join(args.out, 'report.csv'), 'w', newline='', encoding='utf-8-sig') as f:
            wr = csv.writer(f)
            wr.writerow(['class', 'file', 'source_wav', 'question', 'cut_start',
                         'dur', 'speech_ratio', 'peak_rms', 'tag'])
            wr.writerows(report)
        with open(os.path.join(args.out, 'excluded.csv'), 'w', newline='', encoding='utf-8-sig') as f:
            wr = csv.writer(f)
            wr.writerow(['source_wav', 'question', 'hit_command'])
            wr.writerows(excluded)
        manifest = dict(
            params=dict(target=args.target, hop=HOP, step=STEP, min_speech=MIN_SPEECH,
                        noise_peak_max=NOISE_PEAK_MAX, command_words=COMMAND_WORDS,
                        max_unknown=args.max_unknown, max_noise=args.max_noise),
            stat=stat,
        )
        with open(os.path.join(args.out, 'manifest.json'), 'w', encoding='utf-8') as f:
            json.dump(manifest, f, ensure_ascii=False, indent=2)

    print('源文件 %d | 命令词剔除 %d | 无文本 %d | 太短 %d' % (
        stat['src_total'], stat['cmd_excluded'], stat['no_text'], stat['empty']))
    print('unknown %d 段 | noise %d 段' % (stat['unknown'], stat['noise']))
    if excluded:
        print('\n命令词命中样例（前 10 条）：')
        for row in excluded[:10]:
            print('  [%s] %s' % (row[2], row[1][:40]))
    if not args.dry_run:
        print('\n输出目录: %s' % args.out)
    return 0


if __name__ == '__main__':
    sys.exit(main())
