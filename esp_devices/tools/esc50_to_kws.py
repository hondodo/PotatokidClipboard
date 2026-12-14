#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把 ESC-50 环境音数据集转成 KWS 的 noise/unknown 负样本（纯标准库，无需 numpy/ffmpeg）。

规则（与 3 类 KWS 架构 wake/noise/unknown 对齐）：
  - Human, non-speech sounds 十类（人声但非命令）-> unknown
  - 其余 40 类（环境/机械/自然/动物声）        -> noise
  - 每条 5s/44.1k 录音：线性插值重采样到 16k mono，取能量最高的 1 秒窗
  - 每类固定抽 N 条（默认 8），固定随机种子可复现
  - 一条录音只贡献 1 个 1 秒样本（避免同质段 train/test 泄漏）

用法（本地 Python 即可）：
  python esc50_to_kws.py --src <ESC-50-master目录> --out <输出目录>            # dry-run
  python esc50_to_kws.py --src ... --out ... --per-class 8 --seed 20261214 --apply
"""
import os, sys, csv, random, wave, array, math, argparse, json

HUMAN_NON_SPEECH = {
    'crying baby', 'sneezing', 'clapping', 'breathing', 'coughing',
    'footsteps', 'laughing', 'brushing teeth', 'snoring', 'drinking sipping',
}
TARGET_SR = 16000
WIN_SEC = 1.0


def read_wav(path):
    w = wave.open(path, 'rb')
    sr = w.getframerate()
    ch, sw = w.getnchannels(), w.getsampwidth()
    n = w.getnframes()
    raw = w.readframes(n)
    w.close()
    d = array.array('h')
    d.frombytes(raw)
    if sys.byteorder != 'little':
        d.byteswap()
    # 多声道取平均
    if ch > 1:
        m = len(d) // ch
        mono = array.array('h', [int(sum(d[k*ch:(k+1)*ch]) / ch) for k in range(m)])
        d = mono
    return d, sr


def resample(data, src_sr, dst_sr):
    if src_sr == dst_sr:
        return array.array('h', data)
    ratio = src_sr / float(dst_sr)
    m = len(data)
    out = array.array('h')
    for j in range(int(m / ratio)):
        x = j * ratio
        i = int(x)
        if i + 1 >= m:
            out.append(data[i] if i < m else 0)
        else:
            frac = x - i
            out.append(int(data[i] * (1 - frac) + data[i+1] * frac))
    return out


def norm_cat(cat):
    return cat.strip().lower().replace('-', ' ').replace('_', ' ')


def best_window(data, sr, win_sec=WIN_SEC, step_ms=10):
    """取能量最高的 1 秒窗，返回 (切片, 起点秒)。"""
    win = int(sr * win_sec)
    if len(data) < win:
        buf = array.array('h', data)
        buf.extend([0] * (win - len(data)))
        return buf, 0.0
    step = max(1, int(sr * step_ms / 1000.0))
    stride = 20  # 每20点取1个加速能量估算
    best_i, best_e = 0, -1.0
    for i in range(0, len(data) - win + 1, step):
        seg = data[i:i+win:stride]
        e = sum(v*v for v in seg) / len(seg) if seg else 0
        if e > best_e:
            best_e, best_i = e, i
    return array.array('h', data[best_i:best_i+win]), best_i / float(sr)


def write_wav(path, data, sr):
    w = wave.open(path, 'wb')
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
    w.writeframes(data.tobytes())
    w.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--per-class', type=int, default=8)
    ap.add_argument('--seed', type=int, default=20261214)
    ap.add_argument('--apply', action='store_true')
    args = ap.parse_args()

    meta = os.path.join(args.src, 'meta', 'esc50.csv')
    audio_dir = os.path.join(args.src, 'audio')
    if not os.path.isfile(meta):
        print('找不到', meta, file=sys.stderr); sys.exit(1)
    if not os.path.isdir(audio_dir):
        print('找不到', audio_dir, file=sys.stderr); sys.exit(1)

    by_cat = {}
    with open(meta, newline='', encoding='utf-8') as f:
        for r in csv.DictReader(f):
            by_cat.setdefault(norm_cat(r['category']), []).append(r['filename'])

    rnd = random.Random(args.seed)
    plan, stat = [], {'noise': 0, 'unknown': 0}
    unk_cats, noise_cats = [], []
    for cat in sorted(by_cat):
        files = sorted(by_cat[cat])
        if len(files) > args.per_class:
            files = rnd.sample(files, args.per_class)
        cls = 'unknown' if cat in HUMAN_NON_SPEECH else 'noise'
        stat[cls] += len(files)
        (unk_cats if cls == 'unknown' else noise_cats).append(cat)
        for fn in files:
            parts = os.path.splitext(fn)[0].split('-')
            clip_id = parts[1] if len(parts) > 1 else os.path.splitext(fn)[0]
            safe_cat = cat.replace(' ', '_')
            out_name = '%s.esc50-%s-%s.wav' % (cls, safe_cat, clip_id)
            plan.append((fn, cat, cls, out_name))

    print('类别: 共%d (noise %d类 / unknown %d类: %s)' % (
        len(by_cat), len(noise_cats), len(unk_cats), ','.join(unk_cats)))
    print('拟产出: noise %d + unknown %d = %d 条 (每类%d, seed=%d)' % (
        stat['noise'], stat['unknown'], len(plan), args.per_class, args.seed))
    if not args.apply:
        print('[dry-run] 未写文件。\n样例:')
        for x in plan[:5]: print('  ', x[3])
        return

    os.makedirs(args.out, exist_ok=True)
    report = []
    t0 = __import__('time').time()
    for idx, (fn, cat, cls, out_name) in enumerate(plan, 1):
        src = os.path.join(audio_dir, fn)
        try:
            d, sr = read_wav(src)
            r16 = resample(d, sr, TARGET_SR)
            win, at = best_window(r16, TARGET_SR)
            write_wav(os.path.join(args.out, out_name), win, TARGET_SR)
            report.append({'file': out_name, 'class': cls, 'category': cat,
                           'source': fn, 'window_start_sec': round(at, 2)})
        except Exception as e:
            print('  失败', fn, repr(e), file=sys.stderr)
        if idx % 100 == 0:
            print('  处理 %d/%d (%.1fs)' % (idx, len(plan), __import__('time').time()-t0), flush=True)

    with open(os.path.join(args.out, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump({'source': 'ESC-50', 'per_class': args.per_class, 'seed': args.seed,
                   'target_sr': TARGET_SR, 'classes': stat, 'items': report},
                  f, ensure_ascii=False, indent=1)
    with open(os.path.join(args.out, 'report.csv'), 'w', newline='', encoding='utf-8-sig') as f:
        w = csv.DictWriter(f, fieldnames=['file', 'class', 'category', 'source', 'window_start_sec'])
        w.writeheader(); w.writerows(report)
    print('完成：%d 条写入 %s，耗时 %.1fs' % (len(report), args.out, __import__('time').time()-t0))


if __name__ == '__main__':
    main()
