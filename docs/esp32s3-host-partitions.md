# ESP32-S3 主机分区表（16MB Flash）与 model 分区契约

> 适用对象：**ESP32-S3 主机**（`esp32s3`，16MB Flash，两台线上主机 `esp32s3-3030f96cd03c`、`esp32s3-f85b1b9b9178`）。
> **不适用** ESP32-C6（4MB Flash、从机、内置 `no_fs`），C6 绝不能套用本表，见文末。
> 源文件：`esp_devices/firmware/potatokid_esp/partitions_s3.csv`（本文内容与它一致，改表必须同步改本文）。

## 铁律（先读）

1. **不得自行删除/缩小/挪动 `model` 分区**。`model` 分区（0x810000 / 0x3E0000）存放 esp-sr 的 VADNet 模型（`srmodels.bin`）。
   2026-12-27 为了挤 4MB 双 app 槽把 `model` 删掉，设备上 VADNet 静默失效、退回本地 RMS VAD，提问静音判断变得不可靠——这是**不可接受**的事故。
2. 任何分区表调整（包括新增/删除/改大小）必须满足：
   - 用户明确表示要调整分区；不能因为"空间紧"就自行删分区导致功能失效；
   - 同一次改动更新 `partitions_s3.csv`、本文、`rules.md`、`esp_devices/README.md`；
   - 重新线刷分区表（`0x8000`）并重新烧 `srmodels.bin` 到 `model` 分区（`0x810000`）。
3. 线刷**禁止用 `merged.bin` 整片写**（16MB 整片写会把 `model` 分区擦成 0xFF，VADNet 立刻失效）。
   线刷必须按偏移分写：bootloader / partitions / boot_app0 / app / srmodels.bin。
4. 固件侧**只有 VADNet 一条静音判定路径**，本地 RMS 阈值 VAD 已彻底删除（oled-9.69）。模型不可用时设备会显式报错，绝不静默降级。
5. `nvs` 位置（0x9000 / 0x5000）保持不变，换表/线刷不丢 WiFi、设备配置与校准数据。

## 分区表内容（总计 16MB = `0x1000000`）

| 名称 | Type | SubType | Offset | Size | 用途 |
| --- | --- | --- | --- | --- | --- |
| `nvs` | data | nvs | `0x9000` | `0x5000` | WiFi、设备配置、校准、设置页口令等 |
| `otadata` | data | ota | `0xE000` | `0x2000` | OTA 启动槽选择（app0 / app1） |
| `app0` | app | ota_0 | `0x10000` | `0x400000`（4MB） | 主固件槽；9.68 繁体字库后 bin ≈ 1.96MB，余量约 2MB |
| `app1` | app | ota_1 | `0x410000` | `0x400000`（4MB） | OTA 备用槽 |
| `model` | data | spiffs | `0x810000` | `0x3E0000`（3.875MB） | **esp-sr VADNet 模型**（`srmodels.bin`，3340296B，含 `vadnet1_medium`），**不可删** |
| `coredump` | data | coredump | `0xBF0000` | `0x10000`（64KB） | 崩溃现场 |
| `storage` | data | spiffs | `0xC00000` | `0x400000`（4MB） | 预留（当前固件未挂载文件系统） |

原始 CSV（与 `partitions_s3.csv` 一致）：

```csv
nvs,      data, nvs,     0x9000,   0x5000,
otadata,  data, ota,     0xe000,   0x2000,
app0,     app,  ota_0,   0x10000,  0x400000,
app1,     app,  ota_1,   0x410000, 0x400000,
model,    data, spiffs,  0x810000, 0x3E0000,
coredump, data, coredump,0xBF0000, 0x10000,
storage,  data, spiffs,  0xC00000, 0x400000,
```

与旧表（12-27 误删 model 的 4MB 双槽表）的差异只有三行：新增 `model 0x810000/0x3E0000`，`coredump` 由 0x810000 挪到 0xBF0000，`storage` 由 0x850000/0x7B0000 改为 0xC00000/0x400000。

## 编译（S3 主机）

arduino-esp32 3.3.12 的分区解析优先级（`platform.txt` prebuild hook）：内置 `tools/partitions/{build.partitions}.csv` → variant → **sketch 目录 `partitions.csv`（最高）**。
所以编译前必须把 `partitions_s3.csv` 复制成 sketch 目录里的 `partitions.csv`，FQBN 用 `PartitionScheme=custom`：

```bash
export PATH="$HOME/.local/bin:$PATH"
cd ~/codes/PotatokidClipboard
cp esp_devices/firmware/potatokid_esp/partitions_s3.csv esp_devices/firmware/potatokid_esp/partitions.csv
arduino-cli compile \
  --fqbn "esp32:esp32:esp32s3:FlashSize=16M,PSRAM=opi,CDCOnBoot=default,UploadSpeed=921600,PartitionScheme=custom" \
  --build-path "$HOME/build-9.69-custom" \
  --output-dir "$HOME/firmware-artifacts/oled-9.69" \
  esp_devices/firmware/potatokid_esp
rm -f esp_devices/firmware/potatokid_esp/partitions.csv   # 编完立刻删，避免被 C6 编译误用
```

要点：

- **`PartitionScheme=custom`**：此时 `build.partitions` 为空、`upload.maximum_size=16777216`（不再按内置 `no_fs` 的 2031616 卡大小）；分区全由 sketch 的 `partitions.csv` 决定。
- 推荐直接跑 `esp_devices/tools/build_s3_fw.sh <APP_VER>`（内部完成复制、编译、校验、删除临时 `partitions.csv`）。
- 换了分区方案属于编译选项变化，**用新的独立 `--build-path`**（别复用 `~/build-9.11` 的 `no_fs` 缓存）。
- `partitions.csv` 绝不能被 commit；编 C6 前必须确认 sketch 目录没有残留的 `partitions.csv`（C6 有自己内置 `no_fs`，套用 16MB 表会直接起不来）。
- 验证编译缓存里的分区：`python3 ~/.arduino15/packages/esp32/hardware/esp32/3.3.12/tools/gen_esp32part.py <build-path>/potatokid_esp.ino.partitions.bin` 应能看到 `model 0x810000 0x3e0000`。

## 线刷（分区表 + 模型 + 固件，USB 串口）

编译机无串口，通常在 Windows 或接了设备的那台机器上用 esptool（`python3 ~/.local/bin/esptool.py` 或 `esptool` v5+）。

```bash
# 附件来源：
#   bootloader / partitions / app：编译机 ~/firmware-artifacts/oled-<VER>/potatokid_esp.ino.{bootloader,partitions,}.bin
#   boot_app0.bin：~/.arduino15/packages/esp32/hardware/esp32/3.3.12/tools/partitions/boot_app0.bin
#   srmodels.bin：~/.arduino15/packages/esp32/tools/esp32s3-libs/3.3.12/esp_sr/srmodels.bin（3340296B，sha256 c7ea0195...）
esptool --chip esp32s3 --port <串口> --baud 921600 write_flash \
  --flash-mode dio --flash-freq 80m --flash-size 16MB \
  0x0       potatokid_esp.ino.bootloader.bin \
  0x8000    potatokid_esp.ino.partitions.bin \
  0xe000    boot_app0.bin \
  0x10000   potatokid_esp.ino.bin \
  0x810000  srmodels.bin
```

只补模型（分区表已是新表）时：`esptool --chip esp32s3 --port <串口> write_flash 0x810000 srmodels.bin`。
替换算法：`--flash-mode dio --flash-freq 80m --flash-size 16MB` 与 `flash_args` 一致（`dio/80m/16MB`）。

线刷后校验：

- 串口/事件日志出现 `[vad] sr model=vadnet1_medium ok`（开机自检，oled-9.69 起）；
- 提问时每秒出现 `[vad] sr dbg ... frames=... infer=...`，说完后 `[vad] sr stop ...` 自动提交；
- 设备心跳带 `vad:{"ok":1,"m":"vadnet1_medium"}`，后台设备状态卡片显示 `VAD vadnet1_medium`；
- 若分区/模型缺失：日志 `[vad] sr FAIL err=no-model (model partition missing?)`，心跳 `vad:{"ok":0,"e":"no-model"}`，后台卡片红标「VADNet 不可用（no-model）」，按键提问屏幕提示「VADNet 不可用 / 模型分区缺失」并中止采集。

## 发布顺序

两台 S3 主机都开了自动更新（`auto=1`）。**先线刷（分区表 + srmodels.bin + 新 app）再发布 OTA**；反过来也可以，但发布后必须立刻线刷，否则设备会报 VADNet 不可用（这是预期行为：宁可报错也不静默降级）。

## C6（从机）为什么不能套用

| 项目 | S3 主机 | C6 从机 |
| --- | --- | --- |
| Flash | 16MB | 4MB |
| 分区方案 | sketch `partitions.csv`（本表）+ `PartitionScheme=custom` | 内置 `no_fs`：`esp32:esp32:esp32c6:FlashSize=4M,PartitionScheme=no_fs`，app0/app1 各 `0x1F0000` |
| esp-sr / VADNet | 有（`model` 分区 + `srmodels.bin`） | **库里没有 esp-sr**，无麦克风，不参与录音/提问 |
| 固件 `HAVE_ESP_SR` | 1 | 0（所有 VADNet 代码走 `#else` 空实现） |
| 心跳 `vad` 字段 | `{"ok":1,"m":"vadnet1_medium"}` 或 `{"ok":0,"e":"..."}` | `{"ok":0,"e":"n/a"}`，后台不报警 |
| 服务端 app 槽上限 `FW_APP_SLOT` | `0x400000` | `0x1F0000` |

C6 编译时 sketch 目录不能有 `partitions.csv`（否则会覆盖内置分区方案），否则 4MB 设备直接起不来。

## 服务端与后台配套

- `pscreen_server/server/admin.js`：`FW_APP_SLOT = { esp32s3: 0x400000, esp32c6: 0x1F0000 }`（上传固件时按 app 槽上限拒绝超限 bin）；心跳解析 `vad` 字段进 `normalizeMachine` 白名单（`normalizeVad`，`MACHINES_VOLATILE_KEYS` 含 `vad`）。
- `pscreen_server/web/admin_js/02-machines.js`：`vadNote(machine)` 渲染 VADNet 状态（`ok=0` 且 `e != 'n/a'` 红标「VADNet 不可用（e）」）。
- 守卫测试：`pscreen_server/test/vadnet_partition_firmware_test.js`。
