#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
从 HuggingFace 的 esc50 parquet（ashraq/esc50）提取音频，转成 KWS 的 noise/unknown 负样本。

依赖：pyarrow（pip install --user pyarrow）。音频以 bytes 内嵌在 parquet 的 audio 字段里。

规则（与 3 类 KWS 架构 wake/noise/unknown 对齐）：
  - Human, non-speech sounds 十类（人声但非命令）-> unknown
  - 其余 40 类（环境/机械/自然/动物声）        -> noise
  - 每条 5s/44.1k：线性插值重采样到 16k mono，取能量最高的 1 秒窗
  - 每类固定抽 N 条（默认 8），固定种子可复现；一条录音只贡献 1 个 1 秒样本

用法：
  python esc50_parquet_to_kws.py --parquet p0.parquet p1.parquet --out <输出目录>          # dry-run
  python esc50_parquet_to_kws.py --parquet p0.parquet p1.parquet --out <输出目录> --apply
"""
import os, sys, csv, random, wave, array, argparse, json

HUMAN_NON_SPEECH = {
    'crying baby', 'sneezing', 'clapping', 'breathing', 'coughing',
    'footsteps', 'laughing', 'brushing teeth', 'snoring', 'drinking sipping',
}
TARGET_SR = 16000


def norm_cat(cat):
    return str(cat).strip().lower().replace('-', ' ').replace('_', ' ')


def read_wav_bytes(raw):
    w = wave.open(__import__('io').BytesIO(raw), 'rb')
    sr = w.getframerate(); ch = w.getnchannels(); sw = w.getsampwidth()
    d = array.array('h'); d.frombytes(w.readframes(w.getnframes())); w.close()
    if sys.byteorder != 'little':
        d.byteswap()
    if ch > 1:
        m = len(d)//ch
        d = array.array('h', [int(sum(d[k*ch:(k+1)*ch])/ch) for k in range(m)])
    return d, sr


def resample(data, src_sr, dst_sr=TARGET_SR):
    if src_sr == dst_sr:
        return array.array('h', data)
    ratio = src_sr/float(dst_sr); m = len(data); out = array.array('h')
    for j in range(int(m/ratio)):
        x = j*ratio; i = int(x)
        if i+1 >= m:
            out.append(data[i] if i < m else 0)
        else:
            f = x-i
            out.append(int(data[i]*(1-f)+data[i+1]*f))
    return out


def best_window(data, sr, win_sec=1.0, step_ms=10):
    win = int(sr*win_sec)
    if len(data) < win:
        b = array.array('h', data); b.extend([0]*(win-len(data)))
        return b, 0.0
    step = max(1, int(sr*step_ms/1000.0)); stride = 20
    bi, be = 0, -1.0
    for i in range(0, len(data)-win+1, step):
        seg = data[i:i+win:stride]
        e = sum(v*v for v in seg)/len(seg) if seg else 0
        if e > be: be, bi = e, i
    return array.array('h', data[bi:bi+win]), bi/float(sr)


def write_wav(path, data, sr=TARGET_SR):
    w = wave.open(path, 'wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
    w.writeframes(data.tobytes()); w.close()


def find_columns(table):
    """自适应找音频 bytes 列、类别列、文件名列。"""
    import pyarrow as pa
    names = table.column_names
    audio_col = None
    for n in names:
        if n == 'audio':
            audio_col = n; break
    if audio_col is None:
        for n in names:
            if 'audio' in n or 'sound' in n:
                audio_col = n; break
    label_col = None
    for cand in ('category', 'label', 'class', 'target'):
        if cand in names: label_col = cand; break
    # audio struct 里的 bytes 字段
    bytes_key = None
    if audio_col:
        t = table[audio_col].combine_chunks()
        if pa.types.is_struct(t.type):
            for f in t.type:
                if f.name in ('bytes', 'data', 'array'):
                    bytes_key = f.name; break
    return audio_col, bytes_key, label_col


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--parquet', nargs='+', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--per-class', type=int, default=8)
    ap.add_argument('--seed', type=int, default=20261214)
    ap.add_argument('--apply', action='store_true')
    args = ap.parse_args()

    import pyarrow.parquet as pq
    tables = []
    for p in args.parquet:
        print('读取', p)
        tables.append(pq.read_table(p))
    import pyarrow as pa
    table = pa.concat_tables(tables)
    print('总行数', table.num_rows)

    audio_col, bytes_key, label_col = find_columns(table)
    print('列: audio=%s bytes_key=%s label=%s' % (audio_col, bytes_key, label_col))
    if not audio_col or not label_col:
        print('无法定位音频/标签列；列名=', table.column_names, file=sys.stderr); sys.exit(1)

    labels = table[label_col].to_pylist()
    # 组装记录 (norm_cat, raw_bytes, orig_label, row_index)
    recs = []
    audio_vals = table[audio_col].to_pylist()
    for i, (av, lab) in enumerate(zip(audio_vals, labels)):
        cat = norm_cat(lab)
        raw = av.get(bytes_key) if isinstance(av, dict) else None
        if raw is None and isinstance(av, dict):
            raw = av.get('bytes')
        recs.append((cat, raw, str(lab), i))

    by_cat = {}
    for cat, raw, lab, i in recs:
        by_cat.setdefault(cat, []).append((raw, lab, i))

    rnd = random.Random(args.seed)
    plan, stat = [], {'noise': 0, 'unknown': 0}
    unk_cats, noise_cats = [], []
    for cat in sorted(by_cat):
        items = sorted(by_cat[cat], key=lambda x: x[2])
        if len(items) > args.per_class:
            items = rnd.sample(items, args.per_class)
        cls = 'unknown' if cat in HUMAN_NON_SPEECH else 'noise'
        stat[cls] += len(items)
        (unk_cats if cls == 'unknown' else noise_cats).append(cat)
        for raw, lab, i in items:
            out_name = '%s.esc50-%s-%04d.wav' % (cls, cat.replace(' ', '_'), i)
            plan.append((raw, cat, cls, out_name))

    print('类别: 共%d (noise %d / unknown %d: %s)' % (
        len(by_cat), len(noise_cats), len(unk_cats), ','.join(unk_cats)))
    print('拟产出: noise %d + unknown %d = %d 条 (每类%d, seed=%d)' % (
        stat['noise'], stat['unknown'], len(plan), args.per_class, args.seed))
    if not args.apply:
        print('[dry-run] 未写文件。样例:')
        for x in plan[:5]: print('  ', x[3])
        return

    os.makedirs(args.out, exist_ok=True)
    report = []
    t0 = __import__('time').time()
    for idx, (raw, cat, cls, out_name) in enumerate(plan, 1):
        if raw is None:
            print('  跳过(无音频)', out_name, file=sys.stderr); continue
        try:
            d, sr = read_wav_bytes(raw)
            r16 = resample(d, sr)
            win, at = best_window(r16, TARGET_SR)
            write_wav(os.path.join(args.out, out_name), win)
            report.append({'file': out_name, 'class': cls, 'category': cat,
                           'window_start_sec': round(at, 2)})
        except Exception as e:
            print('  失败', out_name, repr(e), file=sys.stderr)
        if idx % 100 == 0:
            print('  处理 %d/%d (%.1fs)' % (idx, len(plan), __import__('time').time()-t0), flush=True)

    with open(os.path.join(args.out, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump({'source': 'ESC-50 (ashraq/esc50 parquet)', 'per_class': args.per_class,
                   'seed': args.seed, 'target_sr': TARGET_SR, 'classes': stat, 'items': report},
                  f, ensure_ascii=False, indent=1)
    with open(os.path.join(args.out, 'report.csv'), 'w', newline='', encoding='utf-8-sig') as f:
        w = csv.DictWriter(f, fieldnames=['file', 'class', 'category', 'window_start_sec'])
        w.writeheader(); w.writerows(report)
    print('完成：%d 条写入 %s，耗时 %.1fs' % (len(report), args.out, __import__('time').time()-t0))


if __name__ == '__main__':
    main()
