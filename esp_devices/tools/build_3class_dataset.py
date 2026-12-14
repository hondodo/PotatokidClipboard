#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""从 5 类 EI 数据集构建 3 类（wake/noise/unknown）数据集。

背景：接入 deepseek + STT + TTS 后，EI 只做唤醒检测，命令识别交给 STT+LLM。
因此 c1/c2（开灯/关灯）不再是独立类别，改标为 unknown（非唤醒人声）。

输入：
  base      5 类数据集目录（含 wake.*.wav / c1.*.wav / c2.*.wav /
             unknown.*.wav / noise.*.wav，以及 _src_raw/ 和 excluded.csv）
输出：
  out       3 类数据集目录，只有 wake/noise/unknown 三类 WAV

映射：
  wake   -> 原样复制（沿用已清理的 79 条）
  noise  -> 原样复制（95 条）
  unknown -> 原 unknown（438）+ c1 改标（100）+ c2 改标（100）
             + excluded.csv 里 22 条提问重新切 1 秒段（3 类下命令词合法）
             其中 2 条 30s 纯静音（STT 为 '.'）不切，避免静音混进 unknown

用法：
  python build_3class_dataset.py --base <5类目录> --out <3类输出目录> [--dry-run]
"""
from __future__ import print_function

import argparse
import csv
import os
import shutil
import sys
import wave

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import question_to_kws as qk

# STT 复核确认为纯静音/超长、不适合切进 unknown 的源文件
SKIP_SILENCE = {'mxjoju5h-1666617698.wav', 'mxjyn90d-1.wav'}


def crop_unknown_from_raw(src_path, dst_path, max_seg, tag):
    """从单条长音频切最多 max_seg 段 1 秒 unknown，返回写入数量。"""
    data, sr = qk.read_wav(src_path)
    if sr != 16000:
        raise ValueError('sr != 16000: %s' % src_path)
    env, _ = qk.envelope(data, sr)
    noise_floor, thr = qk.vad_threshold(env)
    win = max(1, int(round(qk.TARGET / qk.HOP)))
    step = max(1, int(round(qk.STEP / qk.HOP)))

    # 按语音占比排序，取最优的互不重叠窗口（复用原脚本的取样思路）
    cands = []
    for (a, b) in qk.windows(len(env), win, step):
        seg = env[a:b]
        if len(seg) < win:
            continue
        ratio = sum(1 for v in seg if v >= thr) / float(win)
        if ratio >= qk.MIN_SPEECH:
            cands.append((ratio, a, max(seg)))
    cands.sort(reverse=True)

    picked = []
    for ratio, a, peak in cands:
        if len(picked) >= max_seg:
            break
        if any(abs(a - pa) < win for pa, _, _ in picked):
            continue
        picked.append((a, ratio, peak))

    for i, (a, ratio, peak) in enumerate(picked, 1):
        at = qk.crop_write(data, sr, a, qk.HOP, qk.TARGET, qk.FADE,
                           '%s_%02d.wav' % (dst_path, i))
    return len(picked)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', required=True, help='5 类数据集目录')
    ap.add_argument('--out', required=True, help='3 类输出目录')
    ap.add_argument('--max-seg', type=int, default=2, help='每条恢复提问最多切几段')
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args(argv)

    base, out = args.base, args.out
    if not args.dry_run:
        os.makedirs(out, exist_ok=True)
    classes = {'wake': [], 'noise': [], 'unknown': []}

    # 1) 原样复制 wake / noise / unknown（注意源 wake 已是清理后的上传目录）
    #    优先用"用于上传到EI的目录"作为源，它含已清理的 79 条 wake
    upload = os.path.join(base, '用于上传到EI的目录')
    wsrc = upload if os.path.isdir(upload) else base
    print('样本源:', wsrc)
    for cls in ('wake', 'noise', 'unknown'):
        files = sorted(f for f in os.listdir(wsrc)
                       if f.startswith(cls + '.') and f.endswith('.wav'))
        classes[cls] = files
        print('  %-8s %d 条' % (cls, len(files)))

    # 2) c1 / c2 改标为 unknown
    relabeled = []
    for cls in ('c1', 'c2'):
        files = sorted(f for f in os.listdir(wsrc)
                       if f.startswith(cls + '.') and f.endswith('.wav'))
        for f in files:
            # c1.esp32s3-xxx.wav -> unknown.esp32s3-xxx-c1.wav（保留来源标记，避免撞名）
            stem = f[len(cls) + 1:-4]
            relabeled.append((os.path.join(wsrc, f), 'unknown.%s-%s.wav' % (stem, cls)))
        print('  %-8s %d 条 -> unknown（改标）' % (cls, len(files)))

    # 3) excluded.csv 的 22 条提问重新切段（3 类下命令词合法）
    excluded = os.path.join(base, 'excluded.csv')
    src_raw = os.path.join(base, '_src_raw')
    recovered = []
    if os.path.exists(excluded) and os.path.isdir(src_raw):
        rows = list(csv.DictReader(open(excluded, encoding='utf-8-sig')))
        for r in rows:
            fn = r['source_wav']
            if fn in SKIP_SILENCE:
                print('  跳过纯静音:', fn)
                continue
            p = os.path.join(src_raw, fn)
            if not os.path.exists(p):
                print('  源文件缺失:', fn)
                continue
            stem = os.path.splitext(fn)[0]
            dst_base = os.path.join(out, 'unknown.' + stem)
            if args.dry_run:
                # dry-run 只读时长估算
                w = wave.open(p); dur = w.getnframes() / w.getframerate(); w.close()
                n = min(args.max_seg, max(1, int(dur // 1.0)))
                recovered.append((fn, n))
            else:
                n = crop_unknown_from_raw(p, dst_base, args.max_seg, stem)
                if n == 0:
                    # 无达标语音段：跳过，不产出空文件
                    print('  无语音段:', fn)
            if n:
                print('  恢复提问:', fn, '-> %d 段' % n)

    total = (len(classes['wake']) + len(classes['noise']) +
             len(classes['unknown']) + len(relabeled) +
             sum(n for _, n in recovered))
    print('\n合计 %d 条（wake %d / noise %d / unknown %d）' % (
        total, len(classes['wake']), len(classes['noise']),
        len(classes['unknown']) + len(relabeled) + sum(n for _, n in recovered)))

    if args.dry_run:
        print('dry-run，不写文件')
        return

    if os.path.abspath(out) == os.path.abspath(wsrc):
        print('错误：输出目录不能等于源目录', file=sys.stderr)
        sys.exit(1)

    for cls in ('wake', 'noise', 'unknown'):
        for f in classes[cls]:
            shutil.copy2(os.path.join(wsrc, f), os.path.join(out, f))
    for src, dstname in relabeled:
        shutil.copy2(src, os.path.join(out, dstname))

    print('写入完成:', out)


if __name__ == '__main__':
    main()
