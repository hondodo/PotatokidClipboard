#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把线上旧 KWS 样本合并进 5 类数据集：
  - noise.*.wav  →  实测全是电视人声（SenseVoice 100% 识别出文字），改标为 unknown
  - unknown.*.wav →  剔除命中命令词/设备词的矛盾样本，其余原样并入

依赖 stt_scan.json（由本地 SenseVoice 批量识别生成，逐条 text/lang）。
纯标准库，不写覆盖：目标已存在同名文件会加 -tv 后缀隔离，绝不覆盖用户已有样本。

用法：
  python merge_old_kws.py --src <_src_old目录> --dst <数据集顶层> --stt <stt_scan.json> [--apply]
  不带 --apply 为 dry-run，只打印计划。
"""
import os
import re
import sys
import json
import shutil
import argparse

CMD_WORDS = [
    "土豆同学", "土豆", "开灯", "关灯", "开关灯", "打开", "关闭",
    "音乐", "留言", "停住", "风扇", "空调", "电视机", "电视",
    "窗帘", "热水器", "播放", "模式",
]
TAG_RE = re.compile(r"<\|[^|]*\|>")


def clean(text):
    return TAG_RE.sub("", text or "").strip()


def hit_words(text):
    return [w for w in CMD_WORDS if w in text]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="线上样本平铺目录(_src_old)")
    ap.add_argument("--dst", required=True, help="5类数据集顶层目录")
    ap.add_argument("--stt", required=True, help="stt_scan.json")
    ap.add_argument("--apply", action="store_true", help="真正执行写入")
    args = ap.parse_args()

    rows = json.load(open(args.stt, encoding="utf-8"))
    stt = {}
    for r in rows:
        stt[r["file"]] = clean(r.get("text", ""))

    src_noise = sorted(f for f in os.listdir(args.src)
                       if f.startswith("noise.") and f.endswith(".wav"))
    src_unknown = sorted(f for f in os.listdir(args.src)
                         if f.startswith("unknown.") and f.endswith(".wav"))

    plan = []       # (src_path, dst_name, reason)
    excluded = []   # (file, text, hits, reason)
    stat = dict(noise_to_unknown=0, unknown_kept=0,
                noise_cmd_excluded=0, unknown_cmd_excluded=0, renamed=0)

    # --- 100 条 noise（电视人声）改标 unknown ---
    for fn in src_noise:
        text = stt.get(fn, "")
        hits = hit_words(text)
        if hits:
            excluded.append((fn, text, hits, "noise含命令词"))
            stat["noise_cmd_excluded"] += 1
            continue
        dst_name = "unknown." + fn[len("noise."):]
        plan.append((os.path.join(args.src, fn), dst_name, "电视人声→unknown"))
        stat["noise_to_unknown"] += 1

    # --- unknown 100 条剔除命中设备词的 ---
    for fn in src_unknown:
        text = stt.get(fn, "")
        hits = hit_words(text)
        if hits:
            excluded.append((fn, text, hits, "unknown含设备词"))
            stat["unknown_cmd_excluded"] += 1
            continue
        plan.append((os.path.join(args.src, fn), fn, "unknown保留"))
        stat["unknown_kept"] += 1

    # --- 冲突检测：目标已存在同名则不覆盖，加 -tv 后缀隔离 ---
    seen = set()
    final_plan = []
    for src, name, reason in plan:
        base = name[:-4]
        cand = name
        if cand in seen or os.path.exists(os.path.join(args.dst, cand)):
            cand = base + "-tv.wav"
            stat["renamed"] += 1
            n = 2
            while cand in seen or os.path.exists(os.path.join(args.dst, cand)):
                cand = base + "-tv%d.wav" % n
                n += 1
        seen.add(cand)
        final_plan.append((src, cand, reason))

    print("=== 计划 ===")
    print("noise 改标 unknown : %d" % stat["noise_to_unknown"])
    print("unknown 保留       : %d" % stat["unknown_kept"])
    print("noise 含命令词剔除 : %d" % stat["noise_cmd_excluded"])
    print("unknown 设备词剔除 : %d" % stat["unknown_cmd_excluded"])
    print("命名冲突改 -tv     : %d" % stat["renamed"])
    print("计划写入总数       : %d" % len(final_plan))
    print("\n=== 剔除清单 ===")
    for fn, text, hits, why in excluded:
        print("  %s | %s | %s | %s" % (fn, text, ",".join(hits), why))

    if not args.apply:
        print("\n[DRY-RUN] 未写入。加 --apply 执行。")
        return

    os.makedirs(args.dst, exist_ok=True)
    for src, name, reason in final_plan:
        shutil.copyfile(src, os.path.join(args.dst, name))

    # 落盘清单
    with open(os.path.join(args.dst, "merge_old_report.json"), "w", encoding="utf-8") as f:
        json.dump(dict(stat=stat,
                       added=[dict(src=os.path.basename(s), dst=d, reason=r)
                              for s, d, r in final_plan],
                       excluded=[dict(file=fn, text=t, hits=h, reason=w)
                                 for fn, t, h, w in excluded]),
                  f, ensure_ascii=False, indent=2)
    print("\n[APPLY] 已写入 %d 条，清单 merge_old_report.json" % len(final_plan))


if __name__ == "__main__":
    main()
