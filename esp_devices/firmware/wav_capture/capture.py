#!/usr/bin/env python3
"""
capture.py — 配合 wav_capture.ino 批量采集粤语训练样本。

用法（Windows）：
  python capture.py COM3 out --label c1 --speaker s01 --dist 1m --env quiet --count 60

文件名格式：c1_s01_1m_quiet_01.wav ... _60.wav
字段与 Edge Impulse 上传时的自动分类标签一一对应（label 即类别）。

依赖：pip install pyserial
"""
import argparse
import sys
import time
from pathlib import Path

import serial

LABELS = {
    "wake": "唤醒词（土豆同学）",
    "c1": "录留言",
    "c2": "播留言",
    "c3": "开灯",
    "c4": "关灯",
    "c5": "播音乐",
    "c6": "停住",
    "noise": "环境噪声",
    "unknown": "其它粤语词",
}


def read_line(ser, timeout=30):
    """读一行文本，超时抛错。二进制数据段不会走这里。"""
    ser.timeout = timeout
    line = ser.readline()
    if not line:
        raise RuntimeError("串口读超时，检查设备是否在运行采集固件")
    return line.decode("ascii", errors="replace").strip()


def capture_one(ser, label, path):
    ser.reset_input_buffer()
    ser.write(f"REC {label}\n".encode("ascii"))
    header = read_line(ser)
    if header.startswith("ERR"):
        raise RuntimeError(f"设备返回错误：{header}")

    parts = header.split()
    if len(parts) != 3 or parts[0] != "DATA":
        raise RuntimeError(f"协议错乱，期望 DATA n label，实际：{header}")
    n = int(parts[1])

    pcm = bytearray()
    ser.timeout = 30
    while len(pcm) < n * 2:
        chunk = ser.read(n * 2 - len(pcm))
        if not chunk:
            raise RuntimeError(f"PCM 读取不完整：{len(pcm)}/{n * 2}")
        pcm.extend(chunk)

    end = read_line(ser)
    if end != "END":
        raise RuntimeError(f"结束标记错误：{end}")

    import wave
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(bytes(pcm))


def main():
    ap = argparse.ArgumentParser(description="粤语 KWS 训练样本采集工具")
    ap.add_argument("port", help="串口号，如 COM3 或 /dev/ttyUSB0")
    ap.add_argument("out", help="输出目录")
    ap.add_argument("--baud", type=int, default=921600)
    ap.add_argument("--label", required=True, choices=LABELS.keys(),
                    help="类别标签")
    ap.add_argument("--speaker", required=True, help="说话人编号，如 s01")
    ap.add_argument("--dist", required=True, choices=["0.5m", "1m", "2m", "3m"],
                    help="采集距离")
    ap.add_argument("--env", required=True,
                    choices=["quiet", "tv", "ac", "kitchen"], help="环境")
    ap.add_argument("--count", type=int, default=60, help="本批采集条数")
    ap.add_argument("--first", type=int, default=1, help="起始序号（续采用）")
    args = ap.parse_args()

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    print(f"类别：{args.label} = {LABELS[args.label]}")
    print(f"目标：{args.count} 条，序号 {args.first} ~ {args.first + args.count - 1}")
    print(f"输出：{out.resolve()}")
    print("设备就绪后按回车开始（每条录 1 秒），Ctrl+C 中断：")
    input()

    with serial.Serial(args.port, args.baud, timeout=30) as ser:
        time.sleep(2)
        ser.reset_input_buffer()
        ready = read_line(ser, timeout=10)
        if ready != "CAPTURE_READY":
            raise RuntimeError(f"设备未就绪：{ready}")

        for i in range(args.first, args.first + args.count):
            name = f"{args.label}_{args.speaker}_{args.dist}_{args.env}_{i:02d}.wav"
            path = out / name
            if path.exists():
                print(f"[{i}] 跳过已存在 {name}")
                continue
            capture_one(ser, args.label, path)
            print(f"[{i}] {name} ✓")

    print("完成。把整个目录上传到 Edge Impulse，文件名前缀会自动分类。")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n已中断")
        sys.exit(1)
    except Exception as e:
        print(f"错误：{e}", file=sys.stderr)
        sys.exit(1)
