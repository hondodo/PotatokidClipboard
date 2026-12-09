# ESP32-S3 内存占用分析（oled-7.75 基线）

> 目的：在动手优化前，先把「运行时到底需要哪些内存、各占多少、哪些是必需的」列清楚。
> 数据来源：`potatokid_esp.ino` 当前 HEAD 的 ELF 符号表 + 编译产物 + 线上设备实测上报。
> **本文只做分析，未修改任何代码。**

---

## 0. 一句话结论

内部 SRAM 320KB 里，**静态数据吃掉 156KB（49%）、任务栈吃掉 116KB**，留给堆的只有 **19.8KB**（实测）。
而 8MB PSRAM 只用了 **1.23MB（15%）**。
所有「NO_MEM / 播放断流 / 一按就重启」的根因都是这一条：**该放 PSRAM 的东西留在了内部 SRAM，该减的栈没减。**

---

## 1. 内存池账本

| 池 | 容量 | 已用 | 余量 | 用途约束 |
|---|---|---|---|---|
| 内部 SRAM（DRAM） | 327,680 B (320KB) | 静态 159,916 B + 栈 116KB + 堆 19.8KB ≈ 296KB | **~19.8KB** | 任务栈、DMA 描述符、lwIP、中断上下文。**必须连续块**，碎片即失败 |
| PSRAM（OPI 8MB） | 8,388,608 B | ~1.23MB | **~6.7MB** | 只能放普通数据，不能放 DMA 缓冲、不能放中断上下文 |

实测证据（金科 S3，oled-7.74，`events-2026-12-09.jsonl` 08:34:02）：

```
[kws] before mic-begin  heap=19836      ← 待机时内部 SRAM 空闲堆
[kws] mic-begin try1 ok heap=12764      ← 麦克风 I2S DMA 一开，吃掉 7,072 B
```

**19.8KB → 12.7KB**。这就是为什么 7.60~7.72 反复出现「一按录音就 NO_MEM」：任何一次 8KB 级的连续块分配都会失败。

---

## 2. 静态占用 148.8KB 明细（按 ELF 符号统计）

### 2.1 应用自己的数据 —— 约 105KB

| 项 | 大小 | 位置 | 用途 | 判定 |
|---|---:|---|---|---|
| `pageCache[12]` | **24,720 B** | .bss | 12 页页面缓存，每页含 1024B 点阵 + 13 个 String | **可砍到 4 页**，实际只用到当前页+预取页 |
| `relayReq` | 8,212 B | .bss | 主机侧接收从机请求缓冲 | 与下面**角色互斥**，可合并 |
| `relayRxBuf` | 8,192 B | .bss | 从机侧接收主机响应缓冲 | 同上，合并可省 8KB |
| `ampBeep::tone[44+8000]` | 8,044 B | .bss | 提示音 PCM 中间缓冲 | 实际只用 44+3840=3,884B，**可缩一半** |
| `ampMp3ToWav::dec` | 6,668 B | .bss | minimp3 解码器**第二个实例** | 与 `mp3Dec` 重复，**可复用** |
| `mp3Dec` | 6,668 B | .bss | minimp3 主解码器 | 必需 |
| `mp3In[6144]` | 6,144 B | .bss | 跨网络块 MP3 输入暂存 | 必需，**可移 PSRAM** |
| `ampMp3ToWav::pcm` | 4,608 B | .bss | 转码输出暂存（第二份） | 与 `mp3Pcm` 重复 |
| `mp3Pcm[4608]` | 4,608 B | .bss | 解码输出 PCM | 必需 |
| `applyNetSnapshot::snap` | 3,300 B | .bss | `NetSnapshot` 的 static 副本 | 与 `netPending` 重复，**可复用** |
| `lastPersisted` | 2,728 B | .bss | 上次落盘状态快照 | 可缩 |
| `streamChunk[2048]` | 2,048 B | .bss | 流式读块 | 必需 |
| `ampDone` / `ampReq` | 3,584 B | .bss | 播放完成队列 / 请求队列 | 必需 |
| `streamWavHeader[1024]` | 1,024 B | .bss | WAV 头 | 必需（仅 44B 有效） |
| `curImageBits[1024]` | 1,024 B | .bss | 当前页点阵 | 必需 |
| 各 1,024B 临时 dump/raw/out/mono ×5 | 5,120 B | .bss | 录音 dump、KWS 采集、I2S 写出等 | 多数可缩到实际用量 |
| `rfGestures[12]` | 1,152 B | .bss | 433 手势缓存 | 必需 |
| `kwsWords[32][25]` | 800 B | .bss | 唤醒词表 | 必需（可移 PSRAM） |
| `voiceList[10]` | 720 B | .bss | 留言列表 | 必需 |
| `ampPref` | 448 B | .bss | 播放预取缓冲 | 必需 |
| 其余应用小项 | ~6KB | .bss | — | — |

### 2.2 库 / 系统 / WiFi —— 约 43KB

| 项 | 大小 | 说明 | 判定 |
|---|---:|---|---|
| `port_IntStack` | 4,192 B | FreeRTOS 中断栈 | **必需**（不能动） |
| `g_cnxMgr` | 3,880 B | WiFi 连接管理器 | 必需 |
| `s_coredump_stack` | 1,892 B | core dump 用 | 必需 |
| `s_wifi_nvs` | 1,308 B | WiFi NVS 缓存 | 必需 |
| `dns_table` | 1,184 B | lwIP DNS 表 | 必需 |
| `TxRxCxt` / `gWpaSm` / `phy_param` | 2,528 B | WiFi PHY/WPA 状态 | 必需 |
| `buf$216` / `pins` / `bus` / `g_ic` | 3,568 B | u8g2 / Wire / I2S 驱动 | 必需 |
| 其余（mbedtls、minimp3 常量、各类驱动） | ~25KB | — | 必需 |

---

## 3. 运行时动态占用

### 3.1 任务栈 —— 116KB（内部 SRAM）

| 任务 | 栈大小 | 常驻? | 干什么 | 水位实测 |
|---|---:|---|---|---|
| `loop`（Arduino 主循环） | 8,192 B | 常驻 | OLED 刷屏、按键、433、状态机 | 未测 |
| `net`（netTask） | **40,960 B** | 常驻 | HTTP 请求 + 页面解析 + String 拼接 | 未测，注释称需 minimp3 scratch 16KB |
| `stream`（ampStreamTask） | **49,152 B** | 常驻（主机） | 流式下载 + MP3 解码 | 未测 |
| `ampi2s`（ampI2sTask） | 12,288 B | 常驻（主机） | 专职喂 I2S，不解码 | 未测 |
| `otawatch` | 4,096 B | 常驻 | OTA 停滞检测 + Guard 心跳（7.75 起兼职） | 未测 |
| `main` | 4,096 B | 常驻 | setup 之后挂起 | — |
| IDLE ×2 / Tmr Svc / ipc ×2 / wifi / tcpip / event | ~10KB | 常驻 | 系统 | — |

> **关键账**：代码注释（L7141）自己算的是「net 40K + stream 48K + i2s 12K + 系统 28K = 128K < 剩余堆 168K，安全」。
> 这个 168K 是「静态之后的理论剩余」，但实测只剩 19.8KB —— **中间少了约 20KB**，来自 WiFi/lwIP 动态缓冲 + 堆碎片。说明这笔账当初就没算对。

### 3.2 DMA 缓冲 —— 约 14KB（仅内部 SRAM，不可移）

| 项 | 大小 | 依据 |
|---|---:|---|
| 麦克风 I2S RX DMA | **7,072 B** | 实测 `heap` 差值；16bit stereo，6 描述符 × 240 帧 × 4B |
| 功放 I2S TX DMA | ~7,072 B | 同参数，仅主机 |
| lwIP TCP 收发窗口 | 5,744 + 5,760 B | sdkconfig 默认，每连接一份 |

> 这三项是硬约束：**I2S DMA 必须内部 SRAM 连续块**，7.72 把 mic 从 32bit 降到 16bit 正是为了把 11.5KB 压到 5.7KB。

### 3.3 PSRAM 已用 1.23MB（占 15%）

| 项 | 大小 | 常驻 |
|---|---:|---|
| `recCapBuf`（30 秒录音缓冲） | 960,044 B | **常驻**（开机就分配，不用也占） |
| `streamRing`（流播放环形缓冲） | 262,144 B | 常驻（主机） |
| `espLogRing` + `espLogSnap` | 11,008 B | 常驻 |
| `kwsNames` / `kwsCt` / `kwsTips` | 1,312 B | 常驻 |
| 播放/转码临时缓冲 | 按需 | 临时 |

---

## 4. 峰值场景推演

| 场景 | 内部 SRAM 需求 | 余量 | 结果 |
|---|---:|---:|---|
| 待机 | 0 | 19.8KB | ✅ 正常 |
| 按键录音 | +7.1KB（mic DMA）+ TCP 发送缓冲 | ~8KB | ⚠️ 临界，7.60~7.72 就是死在这 |
| 流式播放长语音 | +7.1KB（amp DMA）+ TCP 接收窗口 | ~10KB | ⚠️ 临界，长语音播一半断 |
| 录音 + 同时心跳 | 上面两项叠加 | < 4KB | ❌ 容易 NO_MEM |
| OTA 下载 | +HTTPUpdate 缓冲 + TCP | ~10KB | ⚠️ 7.66 前 OTA 假死就在这 |
| KWS 采集屏常驻监听 | mic DMA 常开 + 采集缓冲 | ~8KB | ⚠️ 与播放互斥 |

**结论：当前所有场景都在临界线上跑，任何一次多分配 8KB 就翻车。**

---

## 5. 优化候选（按「收益 / 风险」排序，暂不动手）

### A 类：零风险，纯省内部 SRAM（建议先做，合计 +48KB）

| # | 动作 | 省 | 风险 |
|---|---|---:|---|
| A1 | `pageCache` 12 页 → 4 页（当前页 + 预取 3 页足够） | **16KB** | 无（翻页时重新拉取，已有预取逻辑） |
| A2 | `ampMp3ToWav` 复用主 `mp3Dec` / `mp3Pcm`，不建第二套 | **11.3KB** | 低（两条路径不会并发：兜底路径与流播放互斥） |
| A3 | `relayReq` / `relayRxBuf` 合并（主机从机角色互斥） | **8KB** | 低（需确认切换角色时清空） |
| A4 | `ampBeep::tone` 缩到实际用量 44+3840，或复用 `mp3Pcm` | **4KB** | 无 |
| A5 | `applyNetSnapshot::snap` 复用 `netPending` | **3.3KB** | 低（需加锁顺序检查） |
| A6 | 5 个 1KB 临时 dump/raw/out 按实际用量缩 | **~4KB** | 无 |
| A7 | `streamWavHeader[1024]` → 64B（只用 44B） | **0.96KB** | 无 |

### B 类：把常驻大块搬 PSRAM（收益大，需实测性能）

| # | 动作 | 省 | 风险 |
|---|---|---:|---|
| B1 | `mp3In` 6KB 移 PSRAM | 6KB | 低（MP3 输入顺序访问，PSRAM 够快） |
| B2 | `mp3Pcm` 4.6KB 移 PSRAM | 4.6KB | 中（I2S 写之前要读 PCM，PSRAM 延迟会拉高，需测是否有爆音） |
| B3 | `kwsWords` / `voiceList` 移 PSRAM | 1.5KB | 低 |
| B4 | `lastPersisted` 移 PSRAM | 2.7KB | 低 |

### C 类：任务栈搬 PSRAM 或缩栈（收益最大，风险最高）

> 前提已满足：`CONFIG_SPIRAM_ALLOW_STACK_EXTERNAL_MEMORY=y`（已开启）。
> 做法：`heap_caps_malloc(size, MALLOC_CAP_SPIRAM)` + `xTaskCreateStatic`。

| # | 动作 | 省 | 风险 |
|---|---|---:|---|
| C1 | `netTask` 栈 40KB → PSRAM | **40KB** | 中。netTask 是 IO 等待为主，栈访问不频繁，理论上安全；但 PSRAM 上的栈一旦被高频调用（String 拼接）会拖慢，需实测心跳耗时 |
| C2 | `ampStreamTask` 栈 48KB → PSRAM | **48KB** | 中高。解码在栈上跑 minimp3 scratch，PSRAM 访问会降速，可能影响播放流畅度。**建议先只移 netTask，stream 留观察** |
| C3 | `ampI2sTask` 栈 12KB → 保持内部 | 0 | 音频实时性要求高，**不建议移** |
| C4 | 先加栈水位上报（`uxTaskGetStackHighWaterMark`），再按实测缩栈 | 未知 | 无。**这是所有栈调整的前提**：没有水位数据就缩栈等于赌博 |

### D 类：结构性改动（收益最大，但要设计）

| # | 动作 | 收益 | 说明 |
|---|---|---|---|
| D1 | `recCapBuf` 960KB 改为「录音时才分配、录完释放」 | PSRAM 省 960KB | 当前常驻，但 PSRAM 富余，收益不大，优先级低 |
| D2 | `streamRing` 256KB → 128KB（4 秒） | PSRAM 省 128KB | 网络抖动时会更容易断流，需权衡 |
| D3 | 内部 SRAM 加「低水位告警」：`ESP.getMinFreeHeap()` 随心跳上报 | 可观测性 | **强烈建议**，否则下次还是靠猜 |

---

## 6. 必须保留、不要动的（红线）

| 项 | 原因 |
|---|---|
| `port_IntStack` 4KB | 中断栈，放 PSRAM 会直接崩 |
| mic / amp I2S DMA（各 ~7KB） | DMA 只能访问内部 SRAM，**且必须连续块** |
| `ampI2sTask` 栈 | 音频实时性，PSRAM 延迟会导致爆音/断供 |
| lwIP TCP 窗口 | 减了会直接降吞吐，长语音更容易断 |
| `mp3Dec` 主解码器 | 播放主路径必需 |

---

## 7. 建议的执行顺序（供确认）

1. **先加可观测性**：心跳上报 `getMinFreeHeap()` + 四个任务的栈水位。跑一天，拿到真实水位。
2. **做 A 类（48KB）**：零风险，一次到位，能把 19.8KB 提到 ~68KB。
3. **看数据决定 C1**：若 netTask 水位 < 20KB，说明 40KB 是浪费，直接缩栈比搬 PSRAM 更划算（缩栈无 PSRAM 性能风险）。
4. **最后才考虑 B / C2**：涉及 PSRAM 访问延迟，必须真机听感验证。

> 预估：A 类做完 + C1/C4 按实测缩栈，内部 SRAM 余量可从 **19.8KB → 80~110KB**，
> 录音/播放/OTA 的 NO_MEM 类问题可以彻底消除。

---

## 8. 实施记录（oled-7.77，已上线并实测）

### 8.1 做了什么

| 项 | 改法 | 内部 SRAM |
|---|---|---:|
| `pageCache[12]` | 改为 `PageCache *[12]` 指针数组 + `pageSlot()` 惰性分配到 PSRAM（placement new）。槽位按 `pageNo % MAX` 轮转，**顺带修掉「第 13 页翻不过去」的老 bug**（旧代码把缓存容量当页码上限） | −24.7KB |
| `relayReq.buf` / `relayRxBuf` | 按角色只分配一份（主从互斥），PSRAM | −8.0KB |
| `ampMp3ToWav::dec` + `pcm` | 第二套解码器实例移 PSRAM（兜底路径，不追求实时） | −11.3KB |
| `ampBeep::tone` | `[44+8000]` → `[44+4096]`，frames 上限同步收到 2000 | −3.9KB |
| `applyNetSnapshot::snap` | 改 PSRAM 指针 + placement new | −3.3KB |
| `mp3In` | 改 PSRAM 指针（`MP3_IN_CAP` 常量替代 `sizeof`） | −6.0KB |
| `mp3Pcm` | **保留内部 SRAM**（I2S 供数关键路径，不动） | 0 |

### 8.2 编译结果（同一份代码）

| 芯片 | 改前 | 改后 | 省 |
|---|---:|---:|---:|
| S3 | 159,916 B (48%) | **94,268 B (28%)** | **65,648 B** |
| C6 | 89,xxx B | **69,416 B (21%)** | — |

### 8.3 实测（金科 S3 `esp32s3-f85b1b9b9178`，oled-7.77，17:11）

```
内部堆 84KB（历史最低 77KB）   ← 改前 19.8KB
PSRAM  7867KB 空闲
栈余   net 33KB / stream 46KB / i2s 11KB / ota 3KB / loop 11KB
```

**内部 SRAM 余量 19.8KB → 84KB（4.2 倍）**，与静态节省的 64KB 完全吻合。

### 8.4 栈水位读出的结论（下一轮缩栈依据）

| 任务 | 栈 | 实测余量 | 推算峰值占用 | 建议 |
|---|---:|---:|---:|---|
| net | 40KB | 33KB | ~7KB | 可缩到 16KB（省 24KB）。**前提**：跑过一次 OTA 下载 + 整段兜底解码再确认 |
| stream | 48KB | 46KB | ~2KB | 样本无效（这台没播过长语音）。**必须播放一次再采**，minimp3 单帧 scratch 16KB 的说法要验证 |
| i2s | 12KB | 11KB | ~1KB | 可缩到 6KB（省 6KB），但音频实时性任务建议保守 |
| ota | 4KB | 3KB | ~1KB | 保持 |
| loop | 8KB | 11KB | — | 余量大于栈大小，说明 Arduino loop 任务栈不是 8KB（core 3.3 实际更大），无需动 |

> 下一步缩栈必须遵守：**先让设备跑一遍「OTA + 长语音播放 + 录音」三种重活，再读水位**。
> 当前数据只覆盖待机与心跳，直接缩栈会重演 7.60~7.72 的 NO_MEM 循环。

### 8.5 发布方式改为「升级租约」（不做灰度）

灰度在实际运维里不可行：家里/园里的屏没法逐台去后台点「远程更新」。改成：

- 同一芯片轨道**同时只放一台下载**，租约 5 分钟硬超时兜底；
- 设备查到别人正在升级 → `/firmware/latest` 与心跳 `latestFw` 返回空（本轮视为无更新），**下次心跳自动再问**；
- 下载请求被占时返回 `503 + Retry-After`；自己持有租约的允许重试；
- 固件发完后保留 90 秒「烧写窗口」再释放（`res.finish` 只代表数据进了内核缓冲，不代表客户端收完）；
- 设备心跳上报的版本等于发布版本 → **立即释放租约**，下一台马上能开始；
- 后台手动点「远程更新」→ 直接清该轨道租约（用户显式要求优先）。

实测：A 下载中，B 得 503、B 查版本得空、A 自己重试得 200、C6 轨道不受影响。

