#!/usr/bin/env bash
# ESP32-S3 主机固件编译（16MB Flash，自定义 4MB 双 OTA 槽 + model 分区）
# 用法：在编译机（100.83.142.107）仓库根目录或任意位置执行
#   bash esp_devices/tools/build_s3_fw.sh
# 说明：
#   - 自动把 partitions_s3.csv 复制成 sketch 目录 partitions.csv，编完（含失败）立即删除；
#   - FQBN 用 PartitionScheme=custom（否则大小检查仍按内置 no_fs 的 2031616 卡住）；
#   - 分区表契约见 docs/esp32s3-host-partitions.md：不得删 model 分区（VADNet 模型）。
#   - C6 从机不走本脚本：C6 用内置 no_fs，且 sketch 目录不能有 partitions.csv。
set -euo pipefail

export PATH="$HOME/.local/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../.." && pwd)"
SKETCH="$REPO/esp_devices/firmware/potatokid_esp"
SRC_PARTS="$SKETCH/partitions_s3.csv"
DST_PARTS="$SKETCH/partitions.csv"
VER="$(grep -o 'APP_VER *= *"oled-[^"]*"' "$SKETCH/potatokid_esp.ino" | head -1 | sed 's/.*"\(.*\)"/\1/')"
if [ -z "$VER" ]; then
  echo "FAIL: 无法从 potatokid_esp.ino 读取 APP_VER" >&2
  exit 1
fi
BUILD_DIR="$HOME/build-s3-custom"
OUT_DIR="$HOME/firmware-artifacts/$VER"
CORE="$HOME/.arduino15/packages/esp32/hardware/esp32/3.3.12"
GENPART="$CORE/tools/gen_esp32part.py"
SRMODELS="$HOME/.arduino15/packages/esp32/tools/esp32s3-libs/3.3.12/esp_sr/srmodels.bin"
FQBN="esp32:esp32:esp32s3:FlashSize=16M,PSRAM=opi,CDCOnBoot=default,UploadSpeed=921600,PartitionScheme=custom"

if [ ! -f "$SKETCH/secrets.h" ]; then
  echo "FAIL: 缺少 $SKETCH/secrets.h（真实配置不入库，只能在编译机仓库存放）" >&2
  exit 1
fi
if [ -f "$DST_PARTS" ]; then
  echo "FAIL: $DST_PARTS 已存在（上次编译残留？），请先确认后删除" >&2
  exit 1
fi

# 兜底：无论编译成功/失败/中断都删掉临时 partitions.csv，避免误被 C6 编译套用
cleanup() { rm -f "$DST_PARTS"; }
trap cleanup EXIT

cp "$SRC_PARTS" "$DST_PARTS"
mkdir -p "$OUT_DIR"
echo "[build] APP_VER=$VER FQBN=$FQBN"
echo "[build] build-path=$BUILD_DIR output-dir=$OUT_DIR"
arduino-cli compile \
  --fqbn "$FQBN" \
  --build-path "$BUILD_DIR" \
  --output-dir "$OUT_DIR" \
  --libraries "$REPO/esp_devices/lib" \
  "$SKETCH"

BIN="$OUT_DIR/potatokid_esp.ino.bin"
PARTBIN="$OUT_DIR/potatokid_esp.ino.partitions.bin"
echo "[check] 分区表回读："
python3 "$GENPART" --quiet "$PARTBIN" /tmp/s3_part_check.csv
cat /tmp/s3_part_check.csv
grep -q '^model,data,spiffs,0x810000,3968K' /tmp/s3_part_check.csv || { echo "FAIL: 分区表缺少 model 分区（0x810000/0x3E0000）" >&2; exit 1; }
grep -q '^app0,app,ota_0,0x10000,4M' /tmp/s3_part_check.csv || { echo "FAIL: app0 不是 4MB 槽" >&2; exit 1; }
grep -q '^app1,app,ota_1,0x410000,4M' /tmp/s3_part_check.csv || { echo "FAIL: app1 不是 4MB 槽" >&2; exit 1; }
grep -a -q "$VER" "$BIN" || { echo "FAIL: bin 内找不到版本串 $VER" >&2; exit 1; }
SIZE=$(stat -c %s "$BIN")
if [ "$SIZE" -gt $((0x400000)) ]; then
  echo "FAIL: bin $SIZE 字节超过 app 槽 4MB" >&2
  exit 1
fi
echo "[check] bin=$SIZE 字节（app 槽 4MB，剩余 $((0x400000 - SIZE)) 字节）"
sha256sum "$BIN" "$PARTBIN"
if [ -f "$SRMODELS" ]; then
  cp -n "$SRMODELS" "$OUT_DIR/srmodels.bin" || true
  echo "[check] 模型：$OUT_DIR/srmodels.bin (sha256 $(sha256sum "$SRMODELS" | cut -d' ' -f1))"
  echo "[check] 未超过 0x3E0000：$(stat -c %s "$SRMODELS") 字节"
else
  echo "WARN: 未找到 $SRMODELS，线刷前需自备 srmodels.bin" >&2
fi
echo "[done] 产物在 $OUT_DIR；线刷命令见 docs/esp32s3-host-partitions.md（禁止 merged.bin）"
