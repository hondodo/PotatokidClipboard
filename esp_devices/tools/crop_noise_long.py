#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把 noise/ 子目录的原始长音频（2~4s）裁成 1 秒片段，按人工+STT 鉴别结果分流：
  - 9 条残留人声：不处理（其 1 秒版已在 unknown，保留）
  - 5 条按键声/瞬态：取含冲击峰值的 1 秒窗（峰值落窗口中间偏前）
  - 42 条微弱背景：取中间 1 秒窗
裁出的 47 条以 noise.esp32s3-<时间戳>.wav 命名写入数据集顶层，
并删除 unknown 顶层对应的 unknown.esp32s3-<时间戳>.wav，避免同一段既 unknown 又 noise。

纯标准库，带 --dry-run。不覆盖已有 noise 文件。

用法：
  python crop_noise_long.py --dst <数据集顶层> [--apply]
"""
import os
import re
import sys
import wave
import array
import argparse

TARGET_SEC = 1.0
HOP_MS = 10
FADE_MS = 5

# 人工试听 + SenseVoice 确认的 9 条残留微弱人声（保留在 unknown，不做 noise）
REAL_VOICE_TS = {
    "1796832777774", "1796832784569", "1796832791759", "1796832804121",
    "1796832812570", "1796832825431", "1796832838422", "1796832845109",
    "1796832854401",
}
# crest 峰值因数 >=10 的 5 条按键声/瞬态（取含峰值的窗口）
IMPULSE_TS = {
    "1796832486146", "1796832554313", "1796832716043",
    "1796832733027", "1796832738459",
}

TS_RE = re.compile(r"_(1\d{12})")


def read_wav(path):
    w = wave.open(path, "rb")
    ch, sw, sr, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
    d = array.array("h")
    d.frombytes(w.readframes(n))
    w.close()
    return d, sr, ch, sw


def write_wav(path, data, sr):
    w = wave.open(path, "wb")
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(sr)
    w.writeframes(data.tobytes())
    w.close()


def fade(data, sr):
    fn = int(sr * FADE_MS / 1000)
    if fn <= 0 or len(data) < 2 * fn:
        return data
    for i in range(fn):
        g = i / float(fn)
        data[i] = int(data[i] * g)
        data[len(data) - 1 - i] = int(data[len(data) - 1 - i] * g)
    return data


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dst", required=True, help="数据集顶层目录")
    ap.add_argument("--apply", action="store_true", help="真正写入")
    args = ap.parse_args()

    src_dir = os.path.join(args.dst, "noise")
    files = sorted(f for f in os.listdir(src_dir) if f.endswith(".wav"))
    plan = []
    stat = dict(total=0, real_voice_skip=0, impulse=0, background=0,
                unknown_remove=0, conflict=0)

    for fn in files:
        path = os.path.join(src_dir, fn)
        m = TS_RE.search(fn)
        if not m:
            print("跳过(无时间戳):", fn)
            continue
        ts = m.group(1)
        stat["total"] += 1
        if ts in REAL_VOICE_TS:
            stat["real_voice_skip"] += 1
            continue

        data, sr, ch, sw = read_wav(path)
        if ch != 1 or sw != 2:
            print("跳过(格式异常):", fn, ch, sw)
            continue
        win = int(sr * TARGET_SEC)
        padded = False
        if len(data) < win:
            # 不足 1 秒：尾部补静音到 1 秒（保留样本，不浪费）
            data = array.array("h", data)
            data.extend(array.array("h", [0] * (win - len(data))))
            padded = True

        if ts in IMPULSE_TS:
            # 找冲击峰值，窗口起点让峰值落在 0.4s 处（中间偏前）
            lo = max(0, min(len(data) - win, 0))
            seg_abs = [abs(v) for v in data]
            peak = seg_abs.index(max(seg_abs))
            start = peak - int(win * 0.4)
            start = max(0, min(len(data) - win, start))
            kind = "impulse_padded" if padded else "impulse"
            stat["impulse"] += 1
        else:
            start = (len(data) - win) // 2
            kind = "background_padded" if padded else "background"
            stat["background"] += 1

        seg = array.array("h", data[start:start + win])
        seg = fade(seg, sr)
        dst_name = "noise.esp32s3-f85b1b9b9178_%s.wav" % ts
        unk_name = "unknown.esp32s3-f85b1b9b9178_%s.wav" % ts
        if os.path.exists(os.path.join(args.dst, dst_name)):
            stat["conflict"] += 1
        plan.append((seg, sr, ts, kind, dst_name, unk_name, start))

    print("=== 计划 ===")
    for k, v in stat.items():
        print("  %-18s %d" % (k, v))
    print("  待写入 noise      : %d" % len(plan))
    print("\n=== 前 8 条预览 ===")
    for seg, sr, ts, kind, dn, un, st in plan[:8]:
        print("  %s %s 起点%.2fs -> %s | 删除 %s" % (ts, kind, st / float(sr), dn, un))

    if not args.apply:
        print("\n[DRY-RUN] 未写入。加 --apply 执行。")
        return

    report = []
    for seg, sr, ts, kind, dn, un, st in plan:
        write_wav(os.path.join(args.dst, dn), seg, sr)
        removed = False
        up = os.path.join(args.dst, un)
        if os.path.exists(up):
            os.remove(up)
            removed = True
            stat["unknown_remove"] += 1
        report.append(dict(ts=ts, kind=kind, start_sec=round(st / float(sr), 2),
                           noise_file=dn, unknown_removed=removed))
    import json
    with open(os.path.join(args.dst, "noise_long_crop_report.json"), "w", encoding="utf-8") as f:
        json.dump(dict(stat=stat, items=report), f, ensure_ascii=False, indent=2)
    print("\n[APPLY] 写入 %d 条 noise，从 unknown 移除 %d 条，清单 noise_long_crop_report.json" %
          (len(plan), stat["unknown_remove"]))


if __name__ == "__main__":
    main()
