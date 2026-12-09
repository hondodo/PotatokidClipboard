# ESP 设备「卡死自愈 + 死亡现场留证」改造方案 v1.0

- 日期：2026-12-09
- 对象：`esp_devices/firmware/potatokid_esp`（S3 主机 / C6 从机）、`pscreen_server`（admin.js / admin UI）
- 触发故障：棠德 ESP32-S3（`esp32s3-3030f96cd03c`，oled-7.70）在 12-09 00:01:54 待机状态下失去全部心跳与日志，无重启记录，后台无法归因；同家 C6 早 36 分钟失联。

---

## 0. 这次故障暴露的三个结构性缺口

| # | 缺口 | 后果（本次实例） |
|---|---|---|
| 1 | **没有任何"应用级看门狗"**：`loop`/`netTask` 卡住后不会自愈，也不会重启 | 设备整机停摆 11 小时，只能靠人肉发现，现场断电才恢复 |
| 2 | **死亡现场不留痕**：事件日志 ring 在 PSRAM/RAM，进程一停就随掉电消失；`diag.rst` 只在下次注册才上报 | 后台只知道"最后一条心跳在 00:01:54"，不知道死在哪个函数、跑了多久 |
| 3 | **没有在线异常告警**，发布也没有灰度 | 掉线 11 小时无人知晓；一晚 11 个版本全量推给真机做回归 |

> 说明：现有 `otaWatchTask`（oled-7.66）只覆盖"OTA 下载停滞"，`esp_task_wdt` 全项目未启用；`RTC_DATA_ATTR` 已用于唤醒诊断（`rtcResetReason`/`pirWakeCount`），可以直接扩展，不必新引入机制。

---

## 1. 方案总览

三条腿，缺一不可：

```
        ┌───────────────────────────────────────────────┐
        │ A. 现场留证 BootScene（RTC_NOINIT + NVS 兜底)  │  ← 死前在干什么
        └───────────────▲───────────────────────────────┘
                        │ 写入
        ┌───────────────┴───────────────────────────────┐
        │ B. Guard 软看门狗（发现卡死 → 落现场 → 自愈重启）│  ← 让 A 有东西可留
        └───────────────▲───────────────────────────────┘
                        │ 心跳上报 prev
        ┌───────────────┴───────────────────────────────┐
        │ C. 服务端：存储 / 展示 / 掉线告警 / 灰度发布    │  ← 让问题被看见
        └───────────────────────────────────────────────┘
```

落地分两批，**A+B 必须同批发**（卡死时 RTC 内存不重启就读不到，自愈是留证的前提）：

- **批 1（固件 oled-7.75）**：BootScene + Guard + 开机事件上报（`espEvent("[boot] prev=...")`，走既有 `esp_log`，**零服务端改动**即可在后台日志面板查到）。
- **批 2（服务端 + 后台）**：`prev` 字段落库、设备行展示、掉线告警扫描、发布灰度。

---

## 2. A. 死亡现场：BootScene

### 2.1 数据结构（RTC 慢内存，软复位 / panic / 看门狗复位都保留，断电丢失）

```c
// 放在 potatokid_esp.ino 现有 RTC_DATA_ATTR 区块（约 987-1003 行）附近
#define BOOT_SCENE_MAGIC  0x50544B32u   // 'PTK2'
typedef struct {
  uint32_t magic;        // 校验，防脏数据
  uint32_t seq;          // 每次启动 +1，用来判断"是否同一次上电周期"
  uint32_t uptimeMs;     // 已运行时长（每秒刷新）
  uint32_t phaseAt;      // 进入当前 phase 的时刻
  uint32_t hbOkAt;       // 最后一次心跳成功时刻
  uint32_t hbFail;       // 心跳连续失败次数
  uint32_t hangCount;    // 本上电周期内被 Guard 强制重启的次数
  uint32_t heapMin;      // 历史最低空闲堆（心跳时更新）
  uint8_t  phase;        // 见 2.2，死在哪一步
  uint8_t  rstPrev;      // 上一次复位原因（esp_reset_reason）
  uint8_t  torn;         // 1 = 本次是从 NVS 恢复的（上一轮是断电，不是复位）
  uint8_t  fwLen;
  char     fw[12];       // 死前运行的版本，如 "oled-7.70"
} BootScene;
RTC_NOINIT_ATTR BootScene gScene;
```

要点：
- 用 `RTC_NOINIT_ATTR`（不是 `RTC_DATA_ATTR`）：后者会被 C 运行时初始化，脏数据/断电后不可靠；前者靠 `magic` 自检。
- `seq` 同时用来给 NVS checkpoint 分槽（`seq % 3`），实现 3 槽环形，避免单扇区反复擦写。
- 每秒只写 `uptimeMs`+`phase`，RTC 慢内存是普通 SRAM 写，纳秒级、无磨损，**可以放心高频**。

### 2.2 phase 枚举与埋点位置（共 16 个点，改动都是 1 行宏）

```c
enum : uint8_t {
  P_BOOT, P_WIFI, P_OTA_CHECK, P_OTA_DL,
  P_HB_SEND, P_HB_PARSE, P_SPEECH_POLL, P_CONFIG_APPLY,
  P_AMP_DL, P_AMP_PLAY, P_KWS_OPEN, P_KWS_CAP, P_KWS_UPLOAD,
  P_PRESS, P_DRAW, P_IDLE, P_HANG
};
#define SCENE(p) do { gScene.phase = (p); gScene.phaseAt = millis(); } while (0)
```

| phase | 埋点位置（文件内既有函数） | 目的 |
|---|---|---|
| `P_BOOT`/`P_WIFI` | `setup()` 末尾、`connectSTA()` | 判断"通电但连不上网" |
| `P_OTA_CHECK`/`P_OTA_DL` | `runOta()` 前后、`handleServerVars()` 里 fw 判定分支 | 区分"OTA 卡死"和"运行卡死" |
| `P_HB_SEND`/`P_HB_PARSE` | `postJson()` 入口 / `handleServerVars()` 入口 | **本次故障最可疑的一段（7.70 新增 kwsTips/kwsCt 解析）** |
| `P_SPEECH_POLL` | `pollSpeechPlayback()` 入口 | 5 秒轮询卡住 |
| `P_AMP_DL`/`P_AMP_PLAY` | `serviceAmpRequests()` / `ampI2sTask` 写 I2S 前 | 播放卡住（7.73 修的就是这块） |
| `P_KWS_OPEN`/`P_KWS_CAP`/`P_KWS_UPLOAD` | `kwsStartCapture()` / `kwsStepCapture()` / 上传 | 采集卡死（7.71/7.72 修的） |
| `P_PRESS` | `pressSlot()`→HTTP 前后 | 按键后无响应 |
| `P_DRAW` | `drawScreen()` 入口 | I2C 刷屏挂住（屏幕定格但心跳正常时用） |
| `P_IDLE` | `loop()` 每轮末尾 | 基线：说明死在"无事可做" |

### 2.3 断电兜底：NVS checkpoint

RTC 内存掉电即失，所以再加一层低频快照：

- NVS 命名空间 `boot`，3 个槽（`s0/s1/s2`），写入 `{seq, uptimeMs, phase, fw, hbOkAt}`（约 20 字节）。
- **写入时机**：每 15 分钟一次，且仅在 `phase` 变化或 `uptimeMs` 比上次 > 10 分钟时写，避免无谓擦写。按 15 分钟算，一年约 3.5 万次，NVS 磨损均衡下对 NOR 寿命无压力。
- **开机读取**：若 `magic` 不成立（说明上一轮是断电且 RTC 已被清），读最新 NVS 槽 → `gScene.torn = 1`，`prev` 标记为 `powerloss`，能给出"断电前跑到了哪一步、跑到第几分钟"。

> 这一层同时解决了"分不清是卡死还是断电"的问题——本次故障正是卡在这里。

---

## 3. B. Guard：应用级软看门狗

### 3.1 为什么不直接用 `esp_task_wdt`

`esp_task_wdt` 会把长阻塞误判成看门狗超时：OTA 下载、mp3 流播放、I2S `readBytes` 阻塞读、局域网配置页上传都可能几秒不返回。本项目已经吃过"误杀"的亏（7.66 之前 OTA 假死、7.69 之前播放被判假连接）。所以沿用 `otaWatchTask` 的思路，**自己数拍子**，并且带豁免窗口。

### 3.2 四个计数器 + 判据

```c
static volatile uint32_t beatLoop = 0;   // loop() 每轮 ++
static volatile uint32_t beatNet  = 0;   // netTask 每轮 ++（无论心跳成败）
```

Guard 任务（`xTaskCreate(guardTask, "guard", 3072, ..., 0, ...)`，最低优先级，2 秒一拍）：

```c
void guardTask(void *) {
  uint32_t l = 0, n = 0, stillSince = 0;
  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(GUARD_TICK_MS));         // 2000ms
    bool loopAlive = (beatLoop != l); l = beatLoop;
    bool netAlive  = (beatNet  != n); n = beatNet;

    // 豁免：长任务 / 深睡 / 配网热点 / 局域网配置页长连接
    if (otaInProgress || ampBusy() || recBusy || portal || configLongOp) {
      stillSince = 0; continue;
    }
    if (!loopAlive && !netAlive) {                    // 两个任务同时不动 = 真卡死
      if (!stillSince) { stillSince = millis(); SCENE(P_HANG); }
      else if (millis() - stillSince > HANG_REBOOT_MS) {   // 30s
        gScene.hangCount++;
        gScene.uptimeMs = millis();
        persistSceneNvs(true);                        // 落盘再重启
        oledShow("Hang", "auto restart", "");
        espEvent("[guard] hang reboot phase=%u up=%lus heap=%u",
                 (unsigned)gScene.phase, (unsigned long)(millis()/1000), ESP.getFreeHeap());
        delay(200);
        ESP.restart();
      }
    } else stillSince = 0;
  }
}
```

**关键设计点**
1. **"两个都不动"才动手**：单个任务卡住很可能是长阻塞（刷屏、I2C、大文件），双判据把误杀率压到接近 0。要不要升级为"任一任务 > 90s 不动也重启"，等观测一周再说。
2. **只重启，不 disconnect 网络**：WiFi 掉线时 `beatNet` 仍在涨（netTask 在跑重连），所以网络问题**不会**触发自愈重启——那类问题重启无益，交给 7.67 已有的重连逻辑。
3. **安全模式**：若 10 分钟内 `hangCount` 达到 3，进入 `safeMode`——只保心跳与屏幕，不自动 OTA、不自动播放，并在屏幕显示 `Safe mode`，避免"崩→重启→再崩"把设备锁死。
4. **C6 深睡兼容**：`enterDeepSleep()` 前置 `guardArmed = false`；唤醒后 `millis()` 从 0 开始，`beat` 从 0 起，第一拍必然算"活"，不会误判。深睡期间 Guard 任务根本不存在，无需处理。

### 3.3 阈值表（可远程调，先按此默认）

| 参数 | 默认 | 说明 |
|---|---|---|
| `GUARD_TICK_MS` | 2000 | 检查周期 |
| `HANG_REBOOT_MS` | 30000 | 双任务都停 30s 才重启；OTA/播放/采集期间豁免 |
| `SAFE_MODE_WINDOW` | 10 min | 窗口内 3 次自愈 → 安全模式 |
| NVS checkpoint | 15 min / 变化触发 | 断电兜底 |

---

## 4. C. 上报 / 服务端 / 后台

### 4.1 心跳报文新增 `prev`（一次性，不增加请求数）

在 `postJson()` 的 body 构造（约 1880-1960 行）里追加：

```json
"prev":{"phase":"P_HB_PARSE","up":312,"hbOk":16,"hang":1,"heapMin":18344,
        "rst":3,"fw":"oled-7.70","torn":0,"seq":41}
```

- `up` = 死前运行秒数（本次故障会是 ~300 秒，一眼看出"升级后 5 分钟挂的"）。
- 同时开机立刻写一条事件日志（零服务端改动即可查）：
  `espEvent("[boot] prev=%s up=%us hang=%u rst=%u torn=%u heap=%u", ...)`
- 只在**启动后前 3 次心跳**带 `prev`，之后置 0，避免 30 分钟写一次 machines.json 的噪声。

### 4.2 服务端落库（`admin.js` `upsertMachine`，约 4160-4215 行的字段白名单区）

```js
// 设备上次死亡现场：固件 Guard/BootScene 上报，仅作归因，不参与在线判定。
if (body.prev && typeof body.prev === 'object') {
  const p = body.prev;
  machine.prevDeath = {
    phase: String(p.phase || '').slice(0, 24),
    up: Math.max(0, Math.round(Number(p.up) || 0)),
    hang: Math.max(0, Math.round(Number(p.hang) || 0)),
    heapMin: Math.max(0, Math.round(Number(p.heapMin) || 0)),
    rst: Math.round(Number(p.rst) || 0),
    fw: String(p.fw || '').slice(0, 16),
    kind: p.torn ? 'powerloss' : (Number(p.rst) === 4 ? 'panic' : 'reset'),
    at: now,               // 服务端收到时刻 = 开机时刻
  };
}
```

`normalizeMachine` 同步加白名单字段（约 1643 行 `playDiag` 旁边），保证 `machines.json` 读回不丢。

### 4.3 后台展示（`web/admin_js/11-esp.js`）

1. 设备行第三行灰字：`上次 7.70 停在 P_HB_PARSE（运行 5 分 12 秒，自愈 1 次）`，`kind=powerloss` 显示成 `上次断电（运行 6 小时 12 分）`。
2. 设备详情页加"健康"卡片：最近 7 天自愈次数 / 最低堆 / 断电次数，直接读 `prevDeath` + `esp_log` 里 `[guard]` 与 `[boot] prev=` 行。
3. 超过"1 小时 3 次自愈"标红，作为固件回归的信号。

### 4.4 掉线告警扫描（新增，`admin.js` 启动区）

```
每 60s 扫 machines：
  主机（sleepSec=0）：now - lastSeen > 3min 且 未在本次掉线中告警过 → 告警
  从机（sleepSec>0）：now - lastSeen > sleepSec + 10min → 告警
  恢复：lastSeen 刷新且之前有未恢复告警 → 记一条"已恢复（中断 42 分钟）"
落盘 datas/alerts/YYYY-MM-DD.jsonl；admin 顶部红条 + 设备行角标；
可选：转发企业微信/邮件（复用现有 forward 通道，默认关）。
```
本次故障若已有此功能，00:05 就会报"棠德 ESP32-S3 心跳中断"，不必等 11 小时。

### 4.5 发布灰度（治"一晚 11 版全量推真机"）

- `meta.json` 增加 `channel: "stable" | "beta"` 与 `deviceIds: []`（空 = 全部）。
- 设备侧：`autoUpdate=true` **只装 `stable`**；`beta` 仅在"后台对这台设备点了远程更新"时生效（复用现有 `fwPush` 机制，不新增协议）。
- admin 发布表单加一个"灰度设备"多选（默认空 = 不定向，需要显式勾选"推给全部 stable 设备"）。
- 效果：昨晚那种 20:00-23:53 连发 11 版，只有你手动指定的那台设备会跟着升级，不会把家里两块屏全拖下水。

---

## 5. 改动清单

| 文件 | 改动 | 规模 |
|---|---|---|
| `potatokid_esp.ino` | BootScene 结构 + `SCENE()` 埋点 16 处 + `guardTask` + NVS checkpoint + 心跳 `prev` 字段 + 安全模式 + `enterDeepSleep` 前置 disarm | ~180 行 |
| `potatokid_esp.ino` | `APP_VER` → `oled-7.75` | 1 行 |
| `admin.js` | `prev` 落库 + `normalizeMachine` 白名单 + 告警扫描器 | ~80 行 |
| `web/admin_js/11-esp.js` | 设备行"上次死亡"摘要 + 详情健康卡 + 告警红条 | ~60 行 |
| `web/admin.css` | 告警条 / 红标样式 | ~20 行 |
| `docs/` | 本文档 | — |

**不动**：在线判定口径（仍以 `lastSeen` 为准）、`esp_log` 上报链路、`otaWatchTask`、C6 深睡策略。

---

## 6. 验收用例

| # | 用例 | 注入方式 | 期望 |
|---|---|---|---|
| 1 | 应用卡死自愈 | 编译开关 `HANG_TEST`：按键 8 长按 → `while(1)` | 30s 内重启；后台 `prevDeath.phase=P_HANG`、`hang+1`；事件日志有 `[guard] hang reboot` |
| 2 | panic 留证 | `HANG_TEST` 第二档：`abort()` | 重启后 `kind=panic`、`rst=4`、`phase` 停在注入点 |
| 3 | 断电识别 | 拔电 5 分钟后上电 | `kind=powerloss`、`up` ≈ 拔电前已运行时长（误差 ≤15 分钟） |
| 4 | 不误杀 | 播放长留言 / OTA / 采集 / 局域网配置页上传，各跑 1 轮 | 全程零自愈重启 |
| 5 | 深睡不误判 | C6 连跑 20 个深睡-唤醒周期 | 零自愈重启，`prev` 只在下次冷启动时更新一次 |
| 6 | 告警闭环 | 人为断网/断电 5 分钟 | 3 分钟内出告警，恢复后出"已恢复（中断 X 分钟）" |
| 7 | 灰度 | 发 beta 版，未勾选设备 | 未勾选设备**不**升级；勾选设备正常升级 |

回归：`esp_sys_test.js` / `scenes_conditions_test.js` / admin 无头浏览器用例全绿；S3 与 C6 各一台真机。

---

## 7. 风险与回滚

| 风险 | 应对 |
|---|---|
| Guard 误杀（长阻塞被当成卡死） | 双任务判据 + 4 个豁免窗口；阈值先宽（30s），观测一周再收紧 |
| 安全模式锁死设备 | 安全模式只降级不禁止：心跳/按键/远程更新仍可用，屏幕显示 `Safe mode` 提示 |
| RTC 内存脏数据 | `magic` + `seq` 双向校验，不成立就当首次上电 |
| NVS 擦写磨损 | 15 分钟 + 变化才写，3 槽环形；一年约 3.5 万次，远低于 NOR 寿命 |
| 心跳报文变大 | `prev` 只在启动后 3 次心跳携带，约 +90 字节，可忽略 |
| 回滚 | 固件回退 `oled-7.74`（服务端保留上一版 meta）；服务端改动全部在 `admin.js` 尾部与 UI 层，可用现有 `.bak` 机制回滚 |

---

## 8. 建议节奏

1. **今天**：批 1 固件（BootScene + Guard + 开机事件上报）→ 先只装你自己桌上那台 S3（走 beta/指定设备），观察 24 小时。
2. **观察期间**：把棠德那台断电重启回来（会自动升到 7.74），确认不再"跑几分钟就停"。
3. **明天**：批 2 服务端（落库/展示/告警/灰度）上线；告警是这次最该先有的能力。
4. **一周后**：拿 `prevDeath` 与 `[guard]` 日志复盘，再决定是否收紧 `HANG_REBOOT_MS`，以及是否给 7.70 那条心跳解析路径（`kwsTips`/`kwsCt`）单独加防护。

---

## 9. v1.1 修订（2026-12-09 12:00）：一次做完 + 安全模式可退出

### 9.1 不分批，一次上线

原方案分「批 1 固件 / 批 2 服务端」两批。改成**一次全做**（固件 + 服务端 + 后台 + 告警 + 灰度），
理由：只上固件的话，「卡死自愈」之后仍然没人知道设备掉过线；只上告警的话，设备还是不会自愈。
两者拆开等于各修一半。

### 9.2 安全模式的三层设计（回答「进了安全模式是不是就永远不能 OTA」）

**不是。安全模式只是「不再自动做危险动作」，不是「功能禁用」。**

| 模式 | 进入条件 | 行为 | 退出方式 |
|---|---|---|---|
| `MODE_NORMAL` | 默认 | 全功能；自动 OTA（只装 stable）；服务端推送的语音自动播放 | — |
| `MODE_SAFE` | 连续自愈 3 次 | 心跳 / 屏幕 / 按键录音 / 手动播放照常；**停**自动 OTA、**停**自动播放（`pollSpeechPlayback` 直接返回）；屏幕显示 `Safe mode` | ①稳定运行 30 分钟 → 自动退出（若退出后又崩，下次时长翻倍 30m→1h→2h→4h→6h 封顶）②后台点「清除安全模式」，心跳下发 `safeOff=1` 立即退出 ③断电重启 |
| `MODE_RESCUE` | 累计自愈 8 次 | 只保心跳 + 屏幕，**不再自动重启**（避免无限重启损耗），屏幕显示崩溃次数 | 同上，且只能靠人工推稳定版 |

**关键点**：
- **安全模式下 OTA 只是「不自动」，不是「不能」**。后台的「远程更新」（`fwPushForced`）始终有效，
  设备崩进安全模式后依然可以从后台推一版好的救回来——这是救火通道，不能封。
- 自动退出的**退避**：`SAFE_BASE_MS << escapeN`，封顶 6 小时。反复崩的设备不会每 30 分钟重试一轮。
- **健康衰减**：连续无崩溃运行累计满 30 分钟，`hangTotal` 与 `escapeN` 一起清零。
  这样「偶发崩一次」不会攒成安全模式，只有密集崩溃才会。
- C6 深睡设备用 `runTotalMs` 累计（深睡唤醒是多段运行），否则永远攒不够 30 分钟。

### 9.3 「自动播放」到底指什么

固件里的 `pollSpeechPlayback()`：每 5 秒问一次 `/api/device/esp/speech`，
有服务端下发的待播语音（家长手机发的留言、远程说话、列表连播）就**自动下载并出声**，不需要人按键。
安全模式只停这条「推来就响」的路径；用户按键播放（语音列表 / 新留言）不受影响。

### 9.4 Guard 实现的两个硬约束（踩过坑，写死）

1. **不新建常驻任务**：原计划 `xTaskCreate(guardTask, 3072)`，改成由已有的 `otaWatchTask`
   每 2 秒调一次 `guardTick()`。原因见 `docs/esp-regression-traps.md` 2.1：
   内部 SRAM 只剩几 KB，多 3KB 栈就会重现 `mic-begin 257 NO_MEM`（无法录音/采集）。
2. **`SceneSnap` 结构体必须定义在文件最前部**：Arduino 把所有函数原型插到第一个函数定义之前，
   结构体定义晚了 → `'sceneNvsRead' cannot be used as a function`。这一坑 12-02 踩过，12-09 又踩一次。

### 9.5 实施记录

| 项 | 状态 |
|---|---|
| 固件 `oled-7.75`（BootScene + Guard + 三态 + prev + runMode/hangCount 上报 + 固件查询带 deviceId） | 已完成，S3 `70%` flash / `48%` RAM；C6 `75%` / `38%`，静态 RAM 与 7.74 完全一致（159916B） |
| 服务端 `admin.js`：`prevDeath` / `normalizePrevDeath` / `runMode` / `hangCount` 落库 | 已部署 |
| 服务端：`POST /api/admin/machines/:id/safe_off` + 心跳 `safeOff`（10 分钟 + sleepSec 时间窗） | 已部署 |
| 服务端：掉线告警扫描（主机 3 分钟、从机 sleepSec+10 分钟，落盘 `datas/alerts/`） | 已部署，实测捕获棠德 C6 掉线 758 分钟 |
| 服务端：发布灰度 `channel` / `deviceIds` + `/firmware/latest` 按 deviceId 过滤 + 远程更新自动点名 | 已部署 |
| 后台：设备行「上次死亡现场」+ 安全/救援模式角标 + 「清除安全模式」按钮 + 顶部掉线红条 | 已部署 |
| 后台：固件发布表单加「通道 + 定向设备」 | 已部署 |
| 固件 7.75 发布（OTA） | **未发布，等指令**（当前棠德 S3 仍卡在 7.70，需先恢复） |

### 9.6 公告性质的事实（12-09 12:04 复查）

- 棠德 S3 **11:56:13 曾短暂上线，11:56:46 查过一次版本，之后再次全停**（8 分钟无心跳）——
  即 7.70 的「运行 3-5 分钟必挂」是**可复现的**，不是偶发。
- 它没升到 7.74 的原因也清楚了：`queueOtaIfNeeded` 由 netTask 排队、`runOta` 由主循环执行，
  主循环在查完版本后 3 秒内就卡死，**下载一次都没发起**（访问日志无 `firmware/download`）。
- 对照：金科 S3（`esp32s3-f85b1b9b9178`）已在 7.74 上稳定运行 4 小时（08:01 上电 → 12:04 仍正常）。
  → **7.74 已修复该问题；棠德那台只是因为活不过 5 分钟，永远走不到 OTA 那一步。**
