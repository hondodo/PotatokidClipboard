/**
 * ESP32-S3 / ESP32-C6 + 1.3" SH1106 OLED (I2C) + WiFi 配网 + HA 按键
 * S3 接线: VCC->3V3, GND->GND, SCL->GPIO9, SDA->GPIO8
 * C6 接线: VCC->3V3, GND->GND, SCL->GPIO19, SDA->GPIO20（仅用外排针）
 * 按键: 槽位 1..8 的 GPIO 映射在设备设置页配置（存 NVS），对地短接即触发
 * 音频: S3 麦克风 INMP441 I2S 14/15/16，功放 MAX98357 I2S 17/18/47（两路独立）
 * 遥控: S3 433 接收 DATA 接 GPIO21（RTC，深睡可唤醒）；C6 暂未预留音频/433
 *
 * 逻辑:
 *  1. 读取 NVS 里保存的 WiFi / 控制端地址 / 按键槽位，首次上电用下方默认值
 *  2. 15 秒内连上 -> 屏幕显示 IP，向服务端注册并拉取当前页
 *  3. 连不上 -> 开热点 Potatokid-Screen-Setup，手机访问 http://192.168.4.1 配网
 *  4. 配网期间每 60 秒用已保存的账号重试一次，连上就关热点
 *  5. 按键按下 -> 请求服务端执行当前页对应槽位的动作（后台按页配置）
 */
#include <Wire.h>
#include <U8g2lib.h>
#include <WiFi.h>
#include <lwip/sockets.h>
#include <errno.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <HTTPClient.h>
#include <HTTPUpdate.h>
#include <WebSocketsClient.h>
#include <ESP_I2S.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <esp_sleep.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/semphr.h>
#if __has_include(<freertos/idf_additions.h>)
#include <freertos/idf_additions.h>   // xTaskCreatePinnedToCoreWithCaps：streamTask 栈放 PSRAM
#endif
#include <new>          // placement new：PSRAM 上的对象要显式构造
#include "minimp3.h"   // MP3 软解（实现在 minimp3_impl.cpp，公共领域库）
// 乐鑫官方语音前端（esp-sr，随 esp32 core 3.3.12 预编译提供，无需额外装库）
#if !defined(CONFIG_IDF_TARGET_ESP32C6)
#define HAVE_ESP_SR 1
#define HAVE_ESP_AEC 1
extern "C" {
#include "esp_vadn_iface.h"
#include "esp_vadn_models.h"
#include "model_path.h"
#include "esp_aec.h"
}
#include <esp_heap_caps.h>
#else
#define HAVE_ESP_SR 0
#define HAVE_ESP_AEC 0
#endif
#include "secrets.h"  // WiFi 默认账号 / 网页口令（本地文件，不入库）
// Edge Impulse 关键词模型（本地 Arduino 库，离线推理）。
// 注意：该头文件会 undef Arduino 的 min/max 宏，本文件后面仍在用 min()，这里补回。
#include <potatokid-cantonese-kws_inferencing.h>
#ifndef min
#define min(a, b) ((a) < (b) ? (a) : (b))
#endif
#ifndef max
#define max(a, b) ((a) > (b) ? (a) : (b))
#endif

// 芯片分流：S3 与 C6 共用同一份固件逻辑，仅引脚、设备 ID、型号和可用 GPIO 不同。
// S3 保持原接线与原 NVS 配置不变；C6 只用已焊的外排针（内部 12/13/21/22/23 不接）。
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  #define CHIP_TAG       "esp32c6"
  #define CHIP_MODEL     "ESP32-C6 1.3 OLED"
  #define CHIP_NAME      "ESP32-C6 小屏"
  static const int PIN_SDA = 20;
  static const int PIN_SCL = 19;
  static const int DEFAULT_BTN_PINS[] = {0, 1, 2};
  // 音频（INMP441 + MAX98357）与 433 接收目前只在 S3 板上预留，C6 未接
  static const int PIN_I2S_MIC_BCLK = -1;
  static const int PIN_I2S_MIC_WS   = -1;
  static const int PIN_I2S_MIC_SD   = -1;
  static const int PIN_I2S_AMP_BCLK = -1;
  static const int PIN_I2S_AMP_LRC  = -1;
  static const int PIN_I2S_AMP_DIN  = -1;
  static const int PIN_RF433_DATA   = -1;
#else
  #define CHIP_TAG       "esp32s3"
  #define CHIP_MODEL     "ESP32-S3 1.3 OLED"
  #define CHIP_NAME      "ESP32-S3 小屏"
  static const int PIN_SDA = 8;
  static const int PIN_SCL = 9;
  static const int DEFAULT_BTN_PINS[] = {4, 5, 6};
  // 音频与 433 固定预留脚（设备设置页不再允许配成按键/人体感应）：
  // INMP441 麦克风：SCK / WS / SD；MAX98357 功放：BCLK / LRC / DIN。
  // 两路独立 I2S，不共用时钟，后续可按各自采样率接业务逻辑。
  static const int PIN_I2S_MIC_BCLK = 14;
  static const int PIN_I2S_MIC_WS   = 15;
  static const int PIN_I2S_MIC_SD   = 16;
  static const int PIN_I2S_AMP_BCLK = 17;
  static const int PIN_I2S_AMP_LRC  = 18;
  static const int PIN_I2S_AMP_DIN  = 47;
  // 433 遥控接收 DATA：RTC GPIO，深睡可走 EXT1 唤醒（47/48 不能唤醒）
  static const int PIN_RF433_DATA   = 21;
#endif

// 物理按键槽位：最多 8 个，槽位号与后台页面里的「槽位」一一对应。
// GPIO 映射保存在 NVS（btns 命名空间），设备设置页可增删槽位、改引脚。
// 默认槽位 1/2/3 = S3 的 GPIO4/5/6、C6 的 GPIO0/1/2；-1 表示该槽位未启用。
static const int MAX_BTN = 8;

static const char *AP_SSID      = "Potatokid-Screen-Setup";
static const char *DEFAULT_SSID = SECRET_WIFI_SSID;
static const char *DEFAULT_PASS = SECRET_WIFI_PASS;

static const uint32_t STA_TIMEOUT_MS = 15000;  // 开机连网超时
static const uint32_t AP_RETRY_MS     = 60000;  // 热点模式下重试间隔
static const uint32_t LOST_RESET_MS   = 60000;  // 从机掉线多久转配网（主机永不自动进配网）
static const uint32_t WIFI_RETRY_MS   = 15000;  // oled-7.67：掉线后持续重连间隔（取消 60s 空窗）
static const uint8_t  HB_FAIL_OFFLINE = 3;      // oled-7.67：心跳连续失败几次算「假连接」掉线

// 局域网配置页口令（热点配网模式不校验，避免首次配置被挡住）
static const char *WEB_USER = SECRET_WEB_USER;
static const char *WEB_PASS = SECRET_WEB_PASS;

// 控制端地址：可在线修改（存 NVS），换域名不用重新烧录
static const char *DEFAULT_SERVER_BASE = "http://8.163.140.176:3000";
static const char *DEVICE_NAME         = CHIP_NAME;
// 版本号要递增，否则 OTA 检测不到更新（服务端比对 APP_VER != 发布版本）。
// oled-2.0：中文字库主屏 + 顶栏真实 IP + 分速跑马灯 + 单色适配 + 四行协议 + 翻页。
// oled-2.1：设置页新增「自动更新」开关，检测到新版本自动安装（失败冷却 30 分钟重试）。
// oled-2.2：支持服务端分页（PAGE 行），状态栏页码与翻页真正生效。
// oled-2.3：页面化配置（一页 = 一台设备）；按键槽位 1..8 的 GPIO 在本地设置页
//           配置（NVS）；支持 loop/空闲回首页；按键回执按槽位号匹配。
// oled-2.4：设置页「可控设备」直接显示每个按钮对应的板上 GPIO 编号，
//           并标明未映射的槽位，方便排查接线。
// oled-2.5：注册/心跳上报本机槽位→GPIO 映射，后台可直接看到实际引脚与未映射项。
// oled-2.6：心跳/拉配置/查 OTA 移到后台 FreeRTOS 任务，主循环不再被 HTTP 阻塞
//           （消除约每分钟一次的卡顿）；主/副状态没有值时留白，不显示 `--`。
// oled-2.7：按键动作成功后约 0.7 秒自动拉一次显示，状态即时刷新，不用等 60 秒心跳。
// oled-2.8：翻页本地化——全部页面缓存进 RAM，翻页键不再发 HTTP，按下即出内容；
//           空闲时后台预取未缓存的页，进入某页后再异步刷新最新状态。
// oled-2.9：即时刷新只发一个请求（不再顺带心跳/查版本），穿透网络下状态更新更快；
//           心跳 60 秒、OTA 检查 5 分钟各自独立计时。
// oled-3.0：人体感应熄屏——OUT 接 GPIO（本机设置页配置），有人时亮屏，
//           人离开后按后台下发的秒数熄屏；屏灭期间只保留心跳，不拉页面。
// oled-3.1：按键/感应引脚加白名单（26~37 = Flash/PSRAM），NVS 里的旧非法值
//           启动时自动忽略；修复误填 GPIO35 导致开机卡在 Booting 的问题。
// oled-3.2：人体感应状态上报——有人/无人跳变时立即发一次心跳（不等 60 秒），
//           后台显示「有人 / 无人 + 最近进入/离开时间」。
// oled-3.3：修「亮屏后正文变空白、只剩顶栏页码/IP」——NetSnapshot 标量补默认值，
//           感应上报不再顺延 60 秒心跳计时（否则定时拉页面永远不触发）。
// oled-4.0：系统状态变量支持——每页状态栏配置（BAR 行，逐页显示/隐藏 + 元素勾选、
//           隐藏时内容上移重排）、状态栏时间（TIME 行）、图片点阵（IMG 行，128×64
//           1-bit 服务端下发，不烧固件）。{sys.*} 本机变量在绘制时替换。老配置/老固件兼容。
// oled-5.0：同固件适配 ESP32-S3 与 ESP32-C6（引脚/设备 ID/可用 GPIO 按芯片分流），
//           OTA 查询与下载带 target 参数，服务端按芯片分别发布。
// oled-5.1：ESP-NOW 主从中继——从机的注册/心跳/页面/按键经所属主机转发，
//           请求与回包分片传输；OTA 仍由从机直连下载。角色可在设置页切换。
// oled-5.2：从机电池休眠——C6 从机空闲后关屏关 WiFi 深睡，按键低电平唤醒，
//           唤醒后经主机重新注册；新增电池分压检测与电压上报。
// oled-5.3：后台访问期间自动推迟休眠；C6 的 GPIO15 允许接人体感应（不可作按键）。
// oled-5.4：从机电池唤醒优化——
//           1) 唤醒来源可区分（PIR / 查看键 / 普通键 / 冷启动）；
//           2) PIR 或「查看键」唤醒只显示缓存页 5 秒，不开 WiFi，超时回睡；
//              期间按普通键则升级为完整唤醒（联网 + 加载实时页）；
//           3) 当前页持久化到 NVS，深睡清空 RAM 后唤醒仍能立刻显示；
//           4) 后台可配置「查看键」槽位：按下仅亮屏看缓存，不触发动作、不主动联网；
//           5) 自动更新默认开启（两个芯片轨道）。
// oled-5.5：从机唤醒分三档，去掉与普通键重复的「查看键」——
//           1) 联网键（后台可选槽位）：按下连 AP、开后台、推迟休眠 5 分钟，不触发动作；
//           2) 普通动作键：只开射频（不连 AP、不拿 IP），经 ESP-NOW 让主机代发，
//              动作完成约 2.5 秒后回睡，不再空等 60 秒；
//              翻页/回首页这类本地动作连射频都不开；
//           3) PIR：亮屏看缓存 5 秒，不开射频；
//           4) 定时唤醒（默认 6 小时）只开射频问主机最新版本，有新版才连 AP 下载。
//           主机信道随 NVS 持久化：从机不关联 AP 时用它锁定 ESP-NOW 信道。
// oled-5.7：未配置联网键时，按键唤醒退回「连 AP」的旧行为，避免设备被锁在后台之外。
// oled-5.8：砍掉开机固定的 0.7 秒空等（Serial 后 300ms + 开机画面 400ms）；
//           只有冷启动才画开机图，动作/定时唤醒直接干活；睡前面板一律关闭。
// oled-5.9：定时唤醒查 OTA 时完全不初始化 OLED，屏幕保持熄灭、不闪屏；
//           只有真的发现新版本并开始下载时才点亮面板显示进度。
// oled-6.0：OTA 定时查询间隔后台可配（NVS cfg.otachk，默认 6 小时）；
//           新增「远程更新」：后台 admin 页可下发标记，设备随心跳取到后强制升级
//           （即使本机把自动更新关了）。标记按时间戳去重，重启不重复触发。
// oled-6.1：定时唤醒改为「一次心跳」——上报状态（电量/唤醒原因/间隔）同时取回
//           最新版本与远程更新标记，省掉单独的版本查询往返；
//           唤醒间隔后台可选 5/10/30 分钟、1/2/3/6 小时；从机即使关了自动更新也保留
//           定时唤醒（否则永远收不到后台的远程更新）；
//           后台按「最后上报 + 唤醒间隔」显示休眠中与预计唤醒时间。
// oled-6.2：新增远程配置下发——按键引脚/角色/主机 MAC/休眠/自动更新/唤醒间隔/
//           PIR/联网键/电池分压都存在服务端，带版本号随心跳下发；
//           设备发现版本变化就拉取纯文本配置写 NVS 并重启应用。
// oled-7.0：PIR 深睡唤醒改走 EXT1（RTC IO）通道，GPIO wake 作兜底；
//           C6 上 GPIO6 等高电平唤醒脚只有 EXT1 能真正触发。
// oled-7.1：唤醒原始诊断上报（复位原因/唤醒原因/两条通道引脚掩码），
//           用于区分「根本没醒」与「醒了但识别错」。
// oled-7.2：PIR 唤醒时开射频（不连 AP）经主机中继上报一次「有人」（pir=1），
//           后台人体感应与自动化秒级触发；跨深睡去重，同一段有人只报一次。
// oled-7.3：人在场时改进检测——PIR 引脚仍为高就不再注册电平唤醒
//           （电平唤醒会立刻自唤醒，形成 5 秒一轮的重启循环），
//           改为定时轮询：只读引脚、不开射频；人走后立刻上报无人。
//           这样「关灯」不再依赖 otachk（配 1 小时也只延迟一个轮询周期）。
// oled-7.4：轮询间隔 60 秒 → 30 秒。
// oled-7.5：直连 HTTP 复用 TCP 连接（配合服务端 90 秒 keep-alive），
//           跨城市隧道下每次心跳省掉约 190ms 的三次握手。
// oled-7.6：隧道代理在 25~30 秒之间掐掉空闲连接，所以心跳从 60 秒改成 20 秒，
//           让连接始终是热的；按键/PIR 中继请求直接复用，省掉三次握手。
// oled-7.7：PIR「有人」上报失败时不再置去重标志——之前一次失败会让整段有人
//           期间的后续挥手都不再上报（表现为连挥好几次灯都不亮）。
// oled-7.8：只要服务端还认为有人，入睡后一律 30 秒轮询一次引脚（原来只在
//           入睡瞬间引脚为高时才轮询），保证离开事件不会被拖到 otachk 那么久。
// oled-7.9：电池电量可选显示——状态栏新增「电量」「电压」两项（BAR 第 7/8 段），
//           内容模板新增 {sys.batt}（86%）与 {sys.volt}（4.64V）两个本机变量。
// oled-7.10：预留音频与 433 遥控引脚——S3 麦克风 INMP441 I2S 14/15/16、
//           功放 MAX98357 I2S 17/18/47、433 接收 DATA 21；这些脚不再允许
//           配成按键/人体感应。本次只做引脚预留，尚未初始化 I2S 业务。
// oled-7.11：新增「录音」按键动作——长按录音键 >0.7 秒开始用 INMP441 采集，
//           松开（或 15 秒上限）后编码 WAV 上传后台，ESP 设备页可直接试听。
// oled-7.12：录音改 32bit 时隙（INMP441 是 24bit 器件，16bit 时隙会让它降半速
//           采样、样本成对重复而发闷），并丢弃启动瞬态 + 峰值归一化放大。
// oled-7.13：接上 MAX98357——后台把 WAV 排进队列，设备轮询取任务后下载播放。
// oled-7.14：音量后台可配（随心跳下发）；播放阶段显示在屏幕、并回报给后台。
// oled-7.15：播放任务可以直接是 yuntu 绝对地址（设备直连下载，绕开隧道限速）。
// oled-7.22：433 动作失败时屏幕直接显示服务端返回的原因（fail|…），
//           不再一律显示 sent ok。
// oled-7.23：默认控制端地址改为生产机 http://8.163.140.176:3000（旧地址保留在
//           NVS 里的设备不受影响，需要手动在设置页改或恢复默认）。
// oled-7.24：录音改造——单条最长 10/20/30 秒（后台可配）；录完先自动试听一遍，
//           再进入 10 秒倒计时自动发送；试听/倒计时期间短按录音键从头重播、
//           长按丢弃重录，新增「发送」「删除」键；新增本机录音/新留言列表
//           （上一条/下一条/播放，边界提示不循环）；收到新留言播短提示音 +
//           横幅 + 状态栏未读角标。
// oled-7.25：修复试听结束后的倒计时屏闪烁——录音会话屏固定覆盖常规页，
//           暂停 5 秒定时刷新与跑马灯，倒计时只在秒数变化时刷屏。
// oled-7.26：433 遥控键与物理键一样可绑定录音动作——服务端 /esp/rf 对录音类
//           按键回 rec|<动作>，固件在本地执行列表/切条/播放。
// oled-7.27：语音交互改造——列表打开即播最新、切条即播；取消录音 10 秒倒计时强发
//           （改为试听后按「发送」确认 / 「丢弃」重录）；播放改非阻塞分块（主循环不再冻结），
//           下载移入 netTask、列表预取下一条，统一 I2S 仲裁。
// oled-7.28：收听留言/录音拆成各自独立的 4 键（打开+上一条+下一条+重播各带列表归属），
//           不必先按「打开列表」键；旧通用 prev/next/play 保留兼容存量配置。
// oled-7.29：录音交互简化为 3 键——录音（回放+10 秒自动发送，短按重播/长按重录）、
//           立即发送录音（回放或倒计时中随时中断并发送）、丢弃当前录音（随时中断并删除）；
//           撤销 7.27 的「试听后按发送确认」等待态。
// oled-7.30：「新留言」打开即播全部未读（按旧→新依次播，其它键可中断），
//           没有未读时只播最新一条；已播标已读、未播保持未读，下次按下接着播。
//           屏显与文案统一去掉「家长/孩子」身份字样，改称「新留言」。
// oled-7.31：物理按键与 433 遥控键支持三手势（单击/双击/长按）——
//           每个键三个独立开关 + 独立动作；都不开保持旧的「按下即单击、零延迟」；
//           开双击后单击需等约 500ms 判定；长按阈值 700ms；
//           遥控按「连续帧段」识别：120ms 空闲切段，段间 <500ms 为双击，
//           同一段 >=700ms 为长按，连续 >5s 视为卡键只触发一次长按。
//           防粘连常开：电平稳定 60ms 才认，必须检测到松开才允许下一次。
//           手势随请求带给服务端（gesture=single|double|long），
//           录音键长按固定为录音，只开放单击/双击。
// oled-7.32：修复 oled-7.31 首帧应用快照时 loop 任务栈溢出导致的重启循环——
//           loop 任务栈抬到 16KB，快照缓冲移出任务栈；网络任务栈同步抬到 16KB。
// oled-7.33：修复 7.31/7.32 所有物理按键 100% 失效——按键请求 JSON 的右花括号
//           写在 page 之后，gesture 被拼到对象外，服务端 body-parser 直接 400。
// oled-7.34：OTA 失败重试加冷却——节点心跳里 queueOtaIfNeeded 原来不查
//           otaTriedVer，失败后会每 20 秒重下一遍固件（服务端版本号与包内
//           APP_VER 不一致时表现为无限重启下载），现在与自动更新路径共用冷却。
// oled-7.35：语音键长按解禁——只有「录音」本身的长按被采集占用；留言/录音
//           列表、切条、重播、发送、丢弃都允许配长按；长按动作选「录音」时
//           在本地采集，不再只发一条空请求给服务端。
// oled-7.36：修正 7.35 对「立即发送录音」的误解——它已不含录音，语义是
//           中断试听 / 10 秒等待并立即发送，因此长按完全按配置分发；
//           只有「录音」键保留长按采集。
// oled-7.37：录音打断回放——开始采集前先停掉留言/录音回放、批量连播与预取，
//           并给下载请求加纪元号，下载中被录音打断的旧结果不再补播；
//           录音会话期间功放由试听独占，避免录完试听和旧回放叠加出声。
// oled-7.38：双击判定间隔 300ms → 500ms——433 遥控连按两下往往超过 300ms，
//           之前会先触发单击；物理键与遥控统一用 500ms 窗口。
// oled-7.39：录音增益上调——峰值归一化目标 -2dBFS → -0.7dBFS，最大增益
//           8 倍 → 16 倍，手机小喇叭外放不再明显偏小。
// oled-7.58：① 新增可绑定的「重听当前未发送录音」动作 rec_replay（以前只有
//           已过期的旧录音才能用「重播当前录音」，待发送那条没法配键）；
//           ② 采集阶段 recPhase 仍是 IDLE，drawMain 会盖掉「录音中」屏导致
//           闪屏；采集屏改覆盖层且 250ms 才刷一次；
//           ③ 每轮只读 16ms 采样、屏幕重绘又拖慢主循环，I2S DMA 溢出丢样本，
//           墙钟录了几秒但实际 WAV 只有 1~2 秒且断续噪声；改为按墙钟补齐采样
//           并打印 wall/captured 总账，便于继续定位。
// oled-7.59：本机录音/新留言列表的时间固定显示 01-26 04:31——后台下发 13 位
//           毫秒时间戳，String::toInt() 是 32 位有符号，溢出夹到 INT32_MAX，
//           换算后正好是 1970-01-26 04:31；ts 改 uint64_t + strtoull 解析。
// oled-7.60：新增 ESP 事件日志后台化（41/42）——关键串口行与播放开播/结束
//           写入 PSRAM 环形缓冲，定量(>=12条)/定时(60s) POST 到后台，
//           从机休眠期间攒着、唤醒后随心跳上报，不再只依赖串口。
// oled-7.61：修「播十几秒静音」——①预取与当前条并发抢带宽：当前条下载未起量
//           前不投预取，且先等首块数据到再放行；②I2S 空等>5s 主动失败收尾，
//           不再假装播放中；③stalled 自动重试一次；④切条旧 streamTask 靠
//           streamEpoch 自检退出，杜绝旧 URL 尾巴写进新 ring。
// oled-7.62：修「7.61 retry 从未触发」——7.61 的 I2S 空等 5s 抢在 streamTask 15s
//           stalled 之前把 streamActive 清掉，retry 分支永远走不到。本版把 I2S
//           空等兜底放宽到 25s（仅覆盖建连慢的极端情况），stalled 判定收紧到 12s，
//           让「12s 断流 → retry → 重新 GET」能完整跑完；最终失败显式置 streamFail，
//           避免收尾误判成功标已读。另：事件日志加批次号，服务端幂等去重，
//           根治同一批事件因 POST 超时被重复上报 15 次刷屏。
// oled-7.75：卡死自愈与死亡现场留证。Guard 双计数软看门狗（30s 双停才重启，
//           OTA/播放/采集/配网全豁免）；BootScene 记死前 phase 与运行时长，
//           软复位保留、断电靠 NVS 三槽快照兜底；三态模式 normal/safe/rescue，
//           安全模式 30 分钟自动解除（退避翻倍，封顶 6h），后台可提前清除；
//           心跳带 prev 字段，后台能看到「上次停在哪个函数」。
// oled-7.78：补「重启归因」的两处日志缺口。①OTA 成功重启与配置变更重启都会在
//           事件环里凭空消失（环在 PSRAM，重启即 memset），现场只能靠 RTC 的
//           gScene，故在 ESP.restart() 前把 phase 标成 P_OTA_DL / P_CONFIG_APPLY，
//           下次开机 [boot] prev= 一眼可辨，不再被误读成卡死；②[boot] 补 self=
//           当前版本（fw= 是上一次运行的版本，7.76→7.77 那次就被读成「还是 7.76」）。
// oled-7.84：语音控制——后台「语音训练集」给每个识别词配置动作，随词表下发
//           （kwsact=，存 PSRAM/NVS）。系统翻页与录音/留言类动作在本地执行，
//           HA / 手动控制 / 遥控回服务端 /api/device/esp/kws 执行并留痕；
//           命中仍打一条 [kws] hit 事件日志。
// oled-7.85：智能应答——提问键点按录音（无回放，直接提交，最长 recMaxSec 秒），
//           上传 purpose=ai&sid → 后台 STT→DeepSeek→TTS 分句 → 心跳 aiReply 下发
//           「sid|seq|文字^URL~...」→ 复用 voiceList/AMP_LIST 逐句播放并显示文字，
//           另加中断/重播两动作。零新增任务/栈/大缓冲；会话号与已播序号存 NVS 防重播。
// oled-7.89：修「应答播到一半跳回主界面」。aiParseReply 旧顺序是「先 aiAbort 再判
//           seq」，而心跳每 20s 会把同一 seq 的应答重复下发（replies.json 保留到
//           下次提问），于是重复心跳一到就把正在播的句子掐断（日志：只有一条
//           [ai] reply，随后 [play] end eof=0 + [i2s] ampStopPlay）。改为先判
//           seq 再停播，重复下发一律忽略。
// oled-7.96：语音控制本机音量。应答到达后、开播前取 /ai-reply/sys，
//           在本地执行 vol_up/vol_down/mute_on/mute_off，只影响提问的这台设备，
//           于是「大声一点」的确认语本身就用上了新音量。动作走独立接口，
//           不拼进 aiReply，老固件不会把动作当成一句话播出来。
// oled-7.97：实验性「智能提问（自动检测静音提交）」——提问后本地按 40ms 窗算
//           高通后 RMS，跟自适应噪声底比：检测到说话、随后连续静音约 0.9 秒
//           就自动收尾上传，不用再按一次；8 秒没检测到说话则直接取消。
//           纯本地判断，不联网、不新增任务/缓冲；阈值写死并打 [vad] 日志便于调。
// oled-7.98：静音自动提交的等待从 900ms 调到 1200ms。用历史 40 条语音实测：句内
//           停顿 p50=280ms、p90=780ms、p95=1060ms，900ms 会切在 40% 录音里出现过的
//           句中停顿上；1200ms 覆盖 p95。另加「至少说够 300ms」才允许自动收尾，
//           咳一声/关门声不会再被当成一句话提交。
// oled-7.99：静音检测三处修正（7.97/7.98 实测：不说话时 7.97 会在 1.04 秒提交，
//           7.98 会一路录到 30 秒）——
//           1) 判定高通 40Hz → 100Hz：INMP441 上电后的近直流漂移（约 7Hz）过了
//              40Hz 一阶高通仍有 116 的 RMS，正好压在固定下限 90 上；
//           2) 开局 300ms 只学噪声底、不判开口：之前每条录音都在 105ms 被上电
//              瞬态顶过阈值，直接置成「已开口」；
//           3) 8 秒取消改看累计说话时长（< 300ms 就丢弃）：旧条件写在
//              「还没判成开口」里，一旦误判就再也退不出去，只能录满 30 秒。
//           另加每秒一行 [vad] stat 便于现场核对。
// oled-8.14：音量双向同步——本地按键/语音改的音量落盘 NVS，并把「已应用的后台
//           时间戳 + 本地是否改过」随心跳上报；后台据此要么跟随设备实际值，要么在
//           管理员另存音量时用新时间戳下发。修「调到 10，重启又被后台值顶回去」。
// oled-9.0：提醒与闹钟——speech URL 携带 rem/sm 标记，闹钟响铃态支持任意键/指定键停止。
// oled-9.1：分块续播——首块即播，后续块在播放期间串行写进同一 ring，块间零停顿。
// oled-9.2：心跳应答的 sid/seq 用 strtoul 按 uint32 解析——测试台/远端注入的 sid 可达
//           2147483648（>INT32_MAX），String::toInt() 会饱和成 2147483647，既过不了判重、
//           又对不上服务端，导致设备收而不播。纯解析替换，不碰播放/OTA/心跳路径。
// oled-9.3：修复 @stream: duration 截取偏移（p2+8 冒号 → p2+9 数字）。旧值 toInt=0
//           触发 !duration return，长回答（>5句走分块）收到后静默丢弃、不开播。
// oled-9.4：修复长按「重播」分块应答只播首块 5 句就退出（卡 5/15）。aiReplay() 一直
//           用老 @page: 伪协议、音频只塞首块 wav、chunkTotal 归零 → 无 chunk-next。
//           分块 reply 改构造 @stream: 伪协议（chunkTotal/chunkReady/totalPages/首块url），
//           走回 chunk-next 续播全篇；非分块仍用 @page: 保持兼容。零新增常驻变量/Task/缓冲。
// oled-9.5：分页字幕续页校验失败诊断。现场首播/重播都确定性卡在 start=10（/pages 连取3次
//           200 但字幕不翻页），服务端数据逐字段模拟校验全合法，却无法从现有日志判断是固件
//           哪个条件挂掉。本版在 aiSubtitleTick 校验失败时打一条 [ai-subchk]，带 sid/seq/start/
//           base/vc/total/count/dur/prev/at 真值，一次锁定根因。成功路径逻辑完全不变，仅
//           栈上局部变量 + 现有 espEvent 日志通道，零新增常驻变量/Task/缓冲。
// oled-9.6：分页字幕卡 10/28 修复（诊断日志已坐实根因）。分块续播时 @stream: 的 duration
//           在后台逐块续合期间是「已合成块累计」的中间态（实测 sid=1666617958 设备拿到
//           71570=块0+1累计），而字幕时间轴 starts 已按全篇排好、starts[10]=71570，
//           固件校验 at>=aiDurationMs 把从第10页起的时间戳整批丢弃。分块模式(aiChunkTotal>0)
//           下不再用 duration 卡时间戳上限（服务端另发上界，双保险）；非分块模式保留原校验。
// oled-9.7：@stream: duration 上限从 180000 放宽到 900000。9.6 服务端把 duration 改成
//           「最长块时长×总块数」上界（实测 30 句 6 块 = 51608×6 = 309648ms），旧固件
//           旧阈值 180000ms 直接 return 丢弃整条应答 → 设备 poll hit=1 却一直「等待」。
//           同步把 @page/@cont 的 duration 上限也放宽，长回答（>3 分钟）不再被拒收。
// oled-9.10：音乐断点续播——播放中/被打断时上报断点 posMs，服务端保留会话；应答、留言、
//           录音、闹钟结束后自动从断点续播；显式停止/新点播/切歌不恢复；音乐播放中来新留言
//           或闹钟先暂停音乐、播完再续播；语音/按键支持暂停/继续；音乐屏默认仅状态变化短暂提示，
//           后台新增「音乐播放时保持音乐屏常驻」开关（默认关）。
// oled-9.20：KWS 模型从 EI deploy 8 升级到 1.0.9（deploy 9，三分类 noise/unknown/wake），
//           参数不变，仅替换 Arduino 模型库重编，用于观察新版误唤醒情况。
// oled-9.21：KWS 模型从 EI 1.0.9（deploy 9）升级到 1.0.10（deploy 10），
//           参数不变，仅替换 Arduino 模型库重编。
// oled-9.22：HTTPS 语音面板远程提问——music/pending 搭车 wake|sid 唤醒，
//           主循环对齐 aiSid 后走 500ms 快速轮询取应答；AI 轮询已压到 500ms。
// oled-9.23：现场 8 位数字配对码——按键动作 talkcode 由服务端生成码随 press 回包下发，
//           OLED 覆盖屏显示 8 位大数字(2分钟)，配 /pair 页面输码换 30 天绑定 cookie。
// oled-9.24：配对码覆盖屏再按配对键即退出（不必等 2 分钟）；底部「打开 pair 输入」提示
//           改走现有 marqueeLine 跑马灯，长文字完整可见。
// oled-9.25：麦克风 I2S 从 16bit slot 改回 32bit stereo。INMP441 是 24bit 器件，
//           16bit slot 下右 slot（L/R=VDD）时序错乱读出杂音；改回 32bit 后两个 slot
//           才能都正确出数，为双麦 TDM（第二颗接右声道）打底。本版仍只读左声道
//           （>>16 截 16bit），不做波束成形，仅验证 32bit 下单麦/右 slot 是否清晰。
//           风险：DMA 连续块 ~5.7KB→~11.5KB，需现场看 [rec]/[kws] mic-begin 有无 NO_MEM。
// oled-9.26：看电视等持续背景声下 VAD 止血 + 双声道数据留痕（现场 9.25 验证左右 slot 都出声）。
//           1) 连续说话硬上限 15s：电视人声持续顶住 rms 时静音收尾永远不触发，一路录满 30s；
//              超过 15s 强制上传收尾(stopReason=3)，无论何种噪声都不会再录满 30s。真人一句话远小于 15s，不误伤。
//           2) [vad] stat 同时打印左右声道 RMS(rmsL/rmsR)：9.25 起右声道数据已在 I2S 缓冲里，
//              只记日志不改上传格式，为后续近场对消/波束提供真实两路数据，不再凭空定参数。
// oled-9.27：双麦 NLMS 自适应对消（仅 AI 提问采集路径）。参考麦=右声道(电视旁)、主麦=左声道(你身边)，
//           从主麦里减掉与参考相关的电视声，误差 e 写回上传 buffer 并喂给 VAD。
//           摆位现场已验证有效（识别从电视台词变成用户本人说话）。48 抽头 float（FPU），
//           默认开启，AEC_ENABLE=false 可一键回退。诊断 [vad] stat 加 aecBefore/aecAfter。
// oled-9.28：修「说完不会自动停」。9.27 现场对消生效(识别到用户本人话)，但仍录满 30s：
//           1) 开口检测不动(已验证识别成功)，底噪不动，避免破坏轻声开口。
//           2) 硬上限改用真实墙钟 wall：9.27 用 aiVadSpeechMs(只在 rms>门限才累加)，
//              残留电视声忽高忽低使其只累计到 12.76s 没到 15s，max-speech 没触发 → 撞 30s。
//           3) 静音收尾改「累计制」：原来是连续 1200ms 低于门限，电视声零星尖峰就清零重来；
//              现在累计静音时长，尖峰只扣减 1 窗不清零，零星电视声不再打断收尾。
// oled-9.29：恢复提问时长上限为 recMaxSec(30s，后台可配10/20/30)，移除 9.26 加的 15s 硬上限。
//           用户明确要求「30秒提问就录30秒」，不要被 15s 砍断。
//           说完自动停(vad-silence 累计制)、双麦对消、no-speech 全部保留不动。
// oled-9.30：修「安静环境下说完仍要 9 秒才收尾」。9.29 现场无外界声时两次识别正确，
//           但收尾都花 9s：aiVadNoise 冻结在 25(开口后不再更新)，thr 被 MIN_RMS 兜底到 90，
//           保持门限 thr*0.75=67.5 偏低——说完后残留(对消残差+电路底噪) rms 45~88 约一半窗
//           超 67.5 被判"还在说话"，累计静音 acc 反复扣减，攒够 1200ms 要 9s。
//           本版只把「保持门限」thr*0.75 抬到 thr(90)：开口门限/底噪/对消/上传格式全不动，
//           识别不受影响；说完后残留全落门限下 acc 快速累积约 2~3s 收尾。
//           说话期间高能量窗(rms 181/146)仍 > 90 判尖峰扣回 acc，不会误停。
// oled-9.31：修双麦对消「电视没消干净、人声反而变小，离远点就听不见」。
//           现场：前后麦相距约 10cm（后=电视侧、前=人声侧），但 [vad] stat 里
//           rmsR(参考) 与 bef(主) 同量级、aft/bef 只有 0.4~0.7，个别窗口 aft>bef（发散）。
//           1) AEC_MU 0.25→0.10、LEAK 0.9995→0.9998：步长过大时人声的反射残留会被
//              当成回声学进权重，等于自己把人声消掉；步长小、泄漏大后只跟慢变的电视路径。
//           2) 电视静音（参考麦平均幅度 < 30）时冻结权重：没有电视可消时继续自适应
//              只会学走人声；只在参考活跃（电视在响）时更新。
//           3) 发散保护：对消后反而比输入大 25% 连续两个窗口就清零权重重来。
//           4) VAD 电平补偿：按 bef/aft 把判定值补回（上限 2.5 倍），只影响开口/静音判定，
//              上传音频一律不动——之前对消后 rms 常掉到 40~90，阈值 90 判不到人声。
//           5) 开场 1 秒做一次两路互相关，打 [aec] dir lag=/corr=：lag>0 表示参考麦先收到
//              电视声（因果对消成立）；lag<0 说明左右接反，电视进不了因果模型，只能消人声。
// oled-9.32：修「还没说完就提交」。现场 speech=2680ms、acc=1200ms，但实际连续静音只有 480ms：
//           9.28 的累计静音量(silAcc)把句中每个 40ms 换气/断句都 +40，长句说到一半就攒满
//           1200ms。改成「连续 1.2 秒没被打断」判定：只有连续 2 窗超过 1.25 倍门限(112)才算
//           还在说话、打断计时；零星电视残留刚过门限(90~110)不打断，收尾仍能触发。
//           同时保护窗 40→120ms：开场瞬态(现场 rms=370)在第二/三窗仍会连超门限被判成已开口。
// oled-9.33：修「说到 15 秒没说完就提交」（后台设的是 30 秒）。现场 wall=15442 by=vad-silence，
//           该次语音窗大半只有 60~117，1.25 倍门限(112)几乎连不出两窗，句中被当成停顿走满
//           1.2 秒。改用峰值跟随：峰值每窗衰减 1/4 门限，最近约 200ms 有过超门限能量就继续说话，
//           真正的停顿要连续 1.2 秒没有任何超门限能量才收尾。
// oled-9.38：留言录音（recordAndUpload）改真·双声道——I2S 本来就是 32bit stereo 读两路，
//           以前只取左声道丢掉右声道；现在左右交错写 16k/stereo/16bit WAV，后台 <audio>
//           可直接试听左右两路。只改留言路径，AI 提问（kwsStepCapture）仍单声道。
//           新增心跳领取 recordmsg|秒 指令，触发一次固定时长留言录音并直传（远程测试用）。
// oled-9.51：排查 9.50「模型从不出收尾事件」与「上传 HTTP=-3」——
//           1) AFE 改为按次创建/销毁：采集开始时建（含模型列表复用），上传前释放，
//              把推理任务栈与 AFE 占的内部 RAM 还给 TLS/HTTP（上传时 heap 只有 3KB）；
//           2) 建任务返回码、每 5 秒一次 [vad] sr dbg（帧数/空帧/语音累计/静音时长）
//              都进日志，用来区分「任务没建起来」与「建起来但 fetch 不出帧」；
//           3) 不在采集期间（recBusy=0）不再判定，避免用上一轮起点误触发 no-speech。
// oled-9.52：现场日志证明 9.51 的推理任务根本没建成（`sr task FAIL ret=-1 heap=4748`）——
//           AFE 实例占掉内部 RAM 后只剩 4.7KB，4KB 栈申请失败，实际一直在跑旧 RMS
//           （所以还是 27 秒才收尾）。改为任务栈放 PSRAM（xTaskCreatePinnedToCoreWithCaps
//           + MALLOC_CAP_SPIRAM，8KB），退出改为“挂起等外部 vTaskDeleteWithCaps 收尸”；
//           PSRAM 栈也失败时退一步用内部 3KB 栈。上传前释放已验证有效（HTTP 200）。
// oled-9.53：8KB PSRAM 栈仍溢出（Stack canary watchpoint triggered (sr_vad)，Core0 重启）——
//           AFE 的 NS+VADNet 整段推理都在 fetch 调用栈里跑，栈抬到 24KB；
//           每秒的 [vad] sr dbg 追加 stackFree（高水位），后续按实测再调。
// oled-9.54：砍掉 AFE，直接调 libvadnet（esp_vadn_handle_from_name + create/detect/clean/destroy）：
//           AFE 实例吃 13KB 内部 RAM（任务栈建不起来），栈挪 PSRAM 又会写穿保护字重启；
//           单模型接口没有 AFE/NS/任务，推理就地跑在主循环里，内存与崩溃问题一起消失。
//           [vad] sr dbg 改为打印模型判决、帧数与单帧推理耗时。
// oled-9.55：摘掉第二颗麦与整套双麦 NLMS 对消（AEC_ENABLE/aecProcess/方向自检/aiVadMakeup）——
//           现场证明电视声靠 VADNet 就能过滤，AEC 只会把人声一起消掉；采集恢复只取左声道
//           单声道写上传 buffer，[vad] stat 去掉 rmsR/bef/aft/gain 四个已无意义的字段。
// oled-9.56：新增「上传增益」recGain（1.0~16.0，默认 1.0 = 原始）——srGain 只喂模型、
//           不改变后台试听的原音音量，这颗 INMP441 电平只有峰值 -25dBFS，所以单独加一档
//           只作用于智能提问上传音频的增益（限幅防削波），噪底大时后台随时调回 1.0。
//           [rec] finish 增打 up=（上传增益）与 upclip=（削波样本数）。
// oled-9.57：音量手动步进从每档 ±10 改为 ±5。物理按键、433 遥控、设备网页按钮、
//           语音 vol_up/vol_down 都走 applySysActionLocal，一处改动全部生效；
//           后台仍可用 vol_set 直接设 0~100，不受步进影响。
// oled-9.59：录音链路彻底统一——唤醒常驻监听、AI 提问、留言、远程现场录音、唤醒诊断共用
//           同一条「左声道 → 40Hz 高通 → 后台固定倍数增益」PCM；删除阻塞式双声道
//           recordAndUpload 与全部 stereo 分支（远程 recordmsg 改走同一条通道）；
//           增益从 AGC 改为固定倍数（1.0~32.0），唤醒推理不再做每窗峰值归一化，
//           AI 提问的 VAD 绝对阈值随倍数等比折算。录音文件裁剪后即为模型输入电平，
//           可直接上传 EI 重训。
// oled-9.60：删除「训练采集」——设备端不再录训练样本（词表选词、采集开始/停止/发送/丢弃
//           整套按键动作与上传通道一并移除），训练数据改为后台录音列表里「归类到 EI」。
//           保留语音词表本身（语音控制词 → 动作、EI 标签集都用它）。
// oled-9.61：电台取流失败（HTTP 非 200/206，含服务端首字节看门狗回的 503、-11 读超时）
//           按 STREAM_MAX_RETRY 再重连一次，不再一次失败就整段放弃。
// oled-9.62：电台播放字幕——服务端旁路转写后，把字幕页搭在 music/pending 第二行
//           下发（老服务端无第二行，行为不变）；设备 4 行整页显示，15 秒没有新页
//           自动退回音乐屏/主屏；停止/暂停/切台/被语音抢占立即清屏。
//           本版不做按键退出字幕等交互，留到下一版。
// oled-9.63：字幕在显示期间加入熄屏白名单——坐着不动时 PIR 容易误判无人，
//           之前会连字幕一起熄屏；现在只要还有字幕页就保持亮屏，字幕消失后恢复原规则。
// oled-9.64：屏已熄时，新字幕到达自动点亮并显示，不用等 PIR/按键唤醒。
// oled-9.65：字幕链路诊断日志（[pend] 有无字幕行 / [sub] 是否显示），便于远程定位
// oled-9.66：诊断细化——[pend] 带 paused/toast/oled 标志，[sub] branch 确认真的画到了。
// oled-9.67：修「字幕只显示一会儿就永久消失」——radioSubtitleClear() 之前会把
//           musicIsRadio 一起清掉，15 秒无新页超时后同一条电台就再也不认字幕了。
//           「服务端有字幕、设备不显示」；不改变显示逻辑。
// oled-9.68：直接显示繁体——字库 wqy12 只有 GB2312，粤语字（嘅/咗/冇/喺/嗰/啲/噉/攰…）
//           基本都在 Big5-HKSCS 里，之前靠服务端转简体，粤语区照样转错。
//           固件随附 11027 个 12×12 繁体点阵（trad_font.h，约 280KB），
//           绘制时按字回退（drawTextCN），字宽仍按 12px，跑马灯与换行逻辑不变。
//           配套：两台 S3 已改用 4MB 双 OTA 槽分区，装得下而且留有余量。
// oled-9.69：恢复 VADNet + 删除本地 RMS 回落。
//           1) partitions_s3.csv 加回 model 分区（0x810000/0x3E0000，放 srmodels.bin），
//              coredump 挪 0xBF0000、storage 挪 0xC00000/0x400000；C6 仍用内置 no_fs（4MB）不动。
//           2) 固件删除本地 RMS 阈值 VAD（aiVadFeed 回落分支与全部 RMS 常量/状态），只保留官方 VADNet；
//              模型缺失不再静默降级：开机自检 + 心跳 vad 字段 + 按键/远程触发屏幕提示「VADNet 不可用」，
//              后台设备卡片红标。
//           3) 分区契约写入 docs/esp32s3-host-partitions.md、rules.md、esp_devices/README.md：
//              不得自行删改分区（尤其 model 分区），线刷禁用 merged.bin 整片写。
// oled-9.70：电台字幕页标题行改版——原来是固定「电台字幕  LIVE」，现在显示
//           「电台名 时间 直播中」（时间取服务端 TIME 下发的 HH:MM，没有就省略），
//           标题超宽时按 12px 行高跑马灯滚动；下面 4 行正文的滚动/翻页逻辑不变。
// oled-9.71：修 9.70 的标题消失——marqueeLine 的裁剪上沿 baseline-12 在首行算出 -1，
//           无符号坐标变 255 导致整行被裁掉；现在把上沿夹到 0。
// oled-9.72：① 字幕页时间里的半角冒号在 12px 字里太窄、和数字粘在一起，改全角「：」；
//           ② 字幕闭环对齐——music/pending 带上 &bufms=（环形缓冲里已收到未播放的毫秒数），
//              服务端按设备真实播放位置调整字幕时间线，不再靠一次性提前量，卡顿/重连后能自动追平。
// oled-9.73：修 bufms 换算——环形缓冲是解码后的 PCM（streamRate×声道×2），
//           原来按 12 字节/毫秒（MP3 码率）算，缓冲被放大约 7 倍，目标积压虚高、字幕更落后。
// oled-9.74：电台字幕页标题行改由后台整行模板配置——服务端按设备模板 + 服务时区渲染后
//           经 music/pending 的 head| 行下发，固件只画收到的纯文本（保留超宽跑马灯）；
//           删除硬编码「直播中」与时间拼接，收不到 head| 时回退「电台名 时间」。
// oled-9.75：音量键不再打断任何进行中的功能。旧版按键统一先走「退出语音列表 / 清跟问窗口」，
//           按一下音量就把正在播的智能应答、留言连播掐断，跟问窗口也被取消。
//           现在音量类动作（vol_up/vol_down/mute/mute_on/mute_off/vol_set）在 onButtonPress
//           最前面独立分流：只改本机软件音量 + 屏幕短暂显示（1.2s），应答播放/留言连播/
//           提问录音/思考中/跟问窗口一律原样继续；录音屏与常规重绘在提示期间不覆盖屏幕。
// oled-9.76：修电台字幕页标题跑马灯「每分钟跳回行首」——标题模板里的时间每分钟换数字，
//           旧逻辑按整串比较，文字一变就把相位清零（并停 800ms），看着像重新开始。
//           改为按显示宽度判断：宽度不变（时间换数字）保留相位继续滚；宽度变了
//           （换电台 / 改模板 / 换状态词）才回行首。不依赖任何具体模板写法。
// oled-9.77：英文/英文符号恢复 6x10 等宽混排——wqy12 自带的西文是比例宽度，
//           l/i/: 步进只有 2px（6x10 是 6px），英文单词和冒号等符号会挤在一起。
//           现在 ASCII 交 6x10 绘制、汉字仍走 wqy12/繁体回退；cnWidth 同步按
//           ASCII 6px 计宽，折行与跑马灯量宽跟实际绘制一致。
#include "http_audio_body.h"
#include "trad_font.h"   // 繁体回退点阵（GB2312 之外的 Big5/HKSCS 汉字，由 trad_font_gen.py 生成）
static const char *APP_VER             = "oled-12.18";
static const uint32_t REPORT_MS        = 20000;
static const uint32_t CONTROL_WS_PING_MS = 20000;
static const uint32_t CONTROL_WS_RETRY_MS = 5000;  // 心跳间隔（兼作隧道保活）

// NVS 快照结构：必须定义在文件最前部（第一个函数定义之前）。Arduino 会把所有
// 函数原型插到最前面，原型里一旦用到这个类型而它还没定义，就会报
// "cannot be used as a function"（本项目 12-02 踩过一次，12-09 又踩一次）。
typedef struct {
  uint32_t magic;
  uint32_t seq;
  uint32_t up;
  uint32_t safeLeft;
  uint8_t  phase;
  uint8_t  mode;
  uint8_t  escapeN;
  char     fw[12];
} SceneSnap;

// 1.3 寸面板控制器为 SH1106（显存 132 列，可见窗口从第 2 列开始）。
// 用 SSD1306 驱动会出现左移 2px + 右侧几列乱码，故用 SH1106 构造。
U8G2_SH1106_128X64_NONAME_F_HW_I2C u8g2(U8G2_R0, U8X8_PIN_NONE);
WebServer server(80);
DNSServer dns;
Preferences prefs;

bool oledOk = false;
bool portal = false;
bool gApMode = false;
bool serverStarted = false;
bool srvOk = false;
String ssid, pass;
String serverBase;  // 控制端地址（NVS 可改）
String deviceId;

// oled-12.00：统一控制面。WS 只承载短事件，音频与大文件仍走独立数据面/HTTP。
// 所有回调只写固定邮箱，不在 WebSocket 回调里做 HTTP、NVS、I2C 或播放。
WebSocketsClient controlWs;
portMUX_TYPE controlWsMux = portMUX_INITIALIZER_UNLOCKED;
// oled-12.05：事件环形队列（4 槽×384B），避免同一轮 loop 多帧事件互相覆盖；满时丢最旧。
static const uint8_t CTRL_EV_SLOTS = 4;
static const uint16_t CTRL_EV_LEN = 384;
char controlEvBuf[CTRL_EV_SLOTS][CTRL_EV_LEN];
uint8_t controlEvHead = 0, controlEvCount = 0;
// oled-12.07：大事件（ai_reply 首帧，含首屏文本可达数 KB）走单槽 PSRAM 缓冲，不占内部 DRAM。
static const uint16_t CTRL_BIG_EV_LEN = 8192;
char *ctrlBigEvBuf = nullptr;
volatile bool ctrlBigEvReady = false;
// 控制 WS 握手令牌（心跳 wsAuth 下发，服务端 HMAC 校验）；为空时不发起连接。
String controlWsAuth;
// talk_start / call_test 的 token 由事件推送，经独立缓冲交给主循环领取（避免跨核 String 竞争）。
portMUX_TYPE ctrlWakeMux = portMUX_INITIALIZER_UNLOCKED;
char callTalkWakeToken[49] = {0};
volatile bool callTalkWakePending = false;
char callTestWakeToken[49] = {0};
volatile bool callTestWakePending = false;
// oled-12.11：语音通话（来电页 / 拨号页）。控制 WS 事件只写固定邮箱，主循环消费。
portMUX_TYPE callEvMux = portMUX_INITIALIZER_UNLOCKED;
char callEvMode[16] = {0};
char callEvToken[49] = {0};
char callEvNumber[16] = {0};
char callEvName[32] = {0};
char callEvRingUrl[256] = {0};
char callEvNotice[160] = {0};
char callEvEndToken[49] = {0};
volatile bool callEvStartPending = false;
volatile bool callEvNoticePending = false;
volatile bool callEvEndPending = false;
static const uint8_t CALL_NONE     = 0;
static const uint8_t CALL_INCOMING = 1;
static const uint8_t CALL_DIAL     = 2;
uint8_t callMode = CALL_NONE;              // 0=空闲 1=来电页 2=拨号页
String callIncomingToken, callIncomingNumber, callIncomingName, callRingUrl;
uint32_t callRingUntil = 0;
String callDialBuf, callDialStatus;
uint32_t callDialAt = 0;           // 20 秒无新操作自动退出拨号页
String callNoticeText;
uint32_t callNoticeUntil = 0;
char callRingDownloadUrl[256] = {0};
volatile bool callRingDownloadPending = false;
volatile bool callRingDownloadDone = false;
uint8_t *callRingWav = nullptr;
size_t callRingWavLen = 0;
bool callRingQueued = false;
// 特殊页快照：0=来电页 1=拨号页（普通状态下不能进入，由通话状态自动跳转）
struct CallSpecialPage {
  uint8_t bar = 15;
  uint8_t rowCount = 0;
  String rows[4];
  String time;
  String action[MAX_BTN + 1];
  String name[MAX_BTN + 1];
  bool valid = false;
  uint32_t fetchedAt = 0;
};
CallSpecialPage callSp[2];
volatile bool controlWsConnected = false;
volatile bool controlWsStarted = false;
uint32_t controlWsLastConnectAt = 0;
uint32_t controlWsNextTryAt = 0;
uint32_t controlWsRetryMs = CONTROL_WS_RETRY_MS;
uint32_t controlWsLastPingAt = 0;
uint32_t controlWsEventSeq = 0;
String controlWsLastAck;
// oled-12.07：控制 WS 独立任务驱动 + 通用请求/响应通道；设备全部控制信令只走 WS，无 HTTP 轮询/兜底。
static const uint32_t WS_CALL_TIMEOUT_MS = 8000;
static const uint16_t WS_RESP_MAX = 16000;
static TaskHandle_t wsTaskH = nullptr;
static void wsTask(void *);
static SemaphoreHandle_t wsCallMux = nullptr;
volatile bool wsReqPending = false;
volatile bool wsReqInflight = false;
uint32_t wsReqSeq = 0;
uint32_t wsReqId = 0;
String wsReqMethod, wsReqPath, wsReqBody;
char *wsRespRaw = nullptr;
volatile bool wsRespReady = false;
uint32_t wsRespId = 0;
volatile int wsRespStatus = 0;
String wsRespBody;
volatile bool wsJustConnected = false;
uint8_t wsConnectFails = 0;
bool wsConnUp = false;
// 事件 ack 由 netTask 入队、wsTask 发送（WebSocket 发送必须与 loop 同任务）。
portMUX_TYPE wsAckMux = portMUX_INITIALIZER_UNLOCKED;
static const uint8_t WS_ACK_Q = 8;
char wsAckId[WS_ACK_Q][48];
uint8_t wsAckHead = 0, wsAckTail = 0;
volatile bool musicWakeNow = false;
// oled-12.06：对讲音频独立 WebSocket（双向 ADPCM 二进制帧）；失败/中断自动回退 HTTP 双流。
WebSocketsClient talkWsClient;
volatile bool talkWsConnected = false;
volatile bool talkWsStarted = false;
volatile uint8_t talkTransport = 2;      // 0=WS 尝试中 1=WS 生效 2=HTTP 双流
uint32_t talkWsBeginAt = 0, talkWsRetryAt = 0, talkWsLastRxAt = 0;
uint8_t talkWsDownBuf[83];
uint8_t talkWsDownLen = 0;

uint32_t lastRetry = 0;
uint32_t lostSince = 0;
// oled-7.67：断网可观测性 + 假连接检测。netTask 写 hbFailStreak，主循环读。
volatile uint8_t hbFailStreak = 0;   // 心跳连续失败次数；成功即清零
uint32_t wifiRetryAt = 0;            // 上次主动 reconnect 时刻
bool     wifiLostLogged = false;     // 本次掉线是否已记过起始日志

// 屏幕临时提示（按键结果）与按钮名称缓存（来自服务端当前页按键表）
uint32_t toastUntil = 0;
// oled-9.75：音量提示专用截止时刻。音量键不打断任何功能，只把当前音量短暂盖在屏上；
// 采集屏/常规页在这段时间内不重绘，否则 250ms 就把音量盖没了。
uint32_t volToastUntil = 0;
String btnLabel[MAX_BTN + 1];   // 短标签（屏幕底部提示条用）
String btnName[MAX_BTN + 1];    // 完整名称（按键反馈 / 设置页展示）
String btnAction[MAX_BTN + 1];  // 服务端动作名：next_page/prev_page 等系统动作在固件本地执行
// 三手势（G 行）：每个槽位三个独立开关 + 对应动作。三个都不开 = 旧的按下即单击、零延迟。
bool   btnGSingle[MAX_BTN + 1];
bool   btnGDouble[MAX_BTN + 1];
bool   btnGLong[MAX_BTN + 1];
String btnGSingleAct[MAX_BTN + 1];
String btnGDoubleAct[MAX_BTN + 1];
String btnGLongAct[MAX_BTN + 1];
static const uint32_t BTN_LONG_MS      = 700;  // 按住多久算长按
static const uint32_t BTN_DOUBLE_GAP_MS = 500; // 松手后等多久判定双击（遥控连按也够用）
int btnCount = sizeof(DEFAULT_BTN_PINS) / sizeof(DEFAULT_BTN_PINS[0]);
int btnPins[MAX_BTN] = {4, 5, 6, -1, -1, -1, -1, -1};
struct BtnState {
  bool down;
  uint32_t changedAt;
  uint8_t phase;       // 0=空闲 1=第一次按下 2=第二次按下（双击候选）
  uint32_t downAt;
  uint32_t releaseAt;
  bool longFired;
};
BtnState buttons[MAX_BTN];
// 防粘连：必须见过一次「松开」才允许下一次触发；上电就按住视为疑似粘连。
bool btnArmed[MAX_BTN] = {false, false, false, false, false, false, false, false};
bool btnStatesInit = false;

// 点按录音：短按一下开始采集，再按一下停止；到上限自动停止。
// 录完先试听一遍，再进 5 秒倒计时；无操作自动发送，期间可随时按「立即发送」或「丢弃」中断。
// 长按不再被录音占用，由后台配置任意手势动作。
// 30 秒 × 16kHz × 16bit ≈ 960KB，放 PSRAM；不占用内部 RAM。
static const uint32_t REC_RATE            = 16000;
// 每次读 256 帧（32bit × 左右声道 = 8 字节/帧），转成 256 个 16bit 采样。
static const size_t   REC_READ_FRAMES     = 256;
static const uint32_t REC_SKIP_MS         = 100;   // 仅用于无法复用常驻麦克风时的启动毛刺保护
// AI 提问优先复用常驻唤醒词采样，保留最近一小段预录，避免快速开口被截掉。
// 预录直接复用现有 kwsInRing，不新增 PSRAM 大缓冲；没有常驻麦克风时仍走旧路径。
static const uint32_t REC_PREROLL_MS      = 240;
int recMaxSec = 30;           // 后台可配：10 / 20 / 30 秒
// 统一麦克风增益：后台只配置这一项，以固定倍数作用于唤醒、AI 提问和留言。
// 远场人声在 INMP441 截到 16bit 后电平很低，现场通常需要 8~32 倍。
// 固定倍数（不再是 AGC）保证录音文件与模型输入完全同源：录下来的 PCM 就是喂给
// 唤醒词模型的 PCM，裁剪后可直接送 EI 重训。
static const float AUDIO_GAIN_MIN = 1.0f;
static const float AUDIO_GAIN_MAX = 32.0f;
float    audioGain     = 6.0f;
// 兼容旧后台字段；运行时与 audioGain 同步，不再作为独立音量参数。
float    srGain        = 6.0f;
uint32_t srSilenceMs   = 1200;
static uint32_t recUpClipN = 0;   // 本轮固定增益削波计数（[rec] finish 里打印）

// 只在这里保留声明；实现必须放在所有结构体声明之后，避免 Arduino 自动原型插入过早。
static int16_t audioProcessSample(int16_t sample);
bool recBusy = false;         // 采集/试听/上传期间阻止重复触发
I2SClass i2sMic;

// 录音会话：录完先放进 PSRAM 试听一遍，试听结束进入 5 秒倒计时，无操作自动发送。
// 回放/倒计时期间按绑定了 rec_replay 的键重听、按「立即发送」「丢弃」键处理。
enum RecPhase { REC_IDLE = 0, REC_PREVIEW = 1, REC_COUNTDOWN = 2 };
static const uint32_t REC_COUNTDOWN_MS   = 5000;   // 试听后自动发送倒计时（oled-7.44：10→5 秒）
RecPhase recPhase = REC_IDLE;
uint8_t *recBuf = nullptr;    // 完整 WAV（含 44 字节头）
size_t   recLen = 0;
uint32_t recMs = 0;           // 实际录音时长
int      recSlot = 0;
bool     recRemoteSend = false;   // 远程现场录音：收尾后不试听，直接上传
size_t   recPlayPos = 0;      // 试听已写出的 PCM 字节数（不含头）
bool     recAmpOpen = false;  // 试听期间保持 I2S 打开，跨 loop 分块写入
// 远程录音测试已移除（oled-7.46）：该令牌持久化在 machines.json，设备重启后
// recTestSeen 归零会把它当成新令牌重放，导致每次重启都自动录一段。后台入口同步下线。
uint32_t recPhaseUiAt = 0;
uint32_t recCountdownEnd = 0;
uint32_t recCountdownMs = 5000;    // 试听后等待时长：留言与采集统一 5 秒（oled-7.44）
int      recCountdownShown = -1;   // 倒计时屏上次显示的秒数，秒数不变不刷屏

// ---- 语音词表（后台下发，识别词 → 动作）----
// 词表从后台配置下发（kwsv/kws/kwsname），存 NVS；id 用于识别词，name 仅用于屏幕显示。
#define KWS_WORD_MAX 32
#define KWS_WORD_ID_MAX 24
#define KWS_WORD_NAME_MAX 32        // 中文显示名的 UTF-8 字节上限
char     kwsWords[KWS_WORD_MAX][KWS_WORD_ID_MAX + 1] = {0};
// oled-7.67：中文显示名。1KB 放 PSRAM，绝不占内部 SRAM——7.60 就是
// espLogSnap 静态数组占了 5.5KB 内部 RAM，挤爆麦克风 I2S DMA 的。
static char (*kwsNames)[KWS_WORD_NAME_MAX + 1] = nullptr;
// 显示名缺失时回落到 id（老版本 NVS 没有 kn* 键）。
#define KWS_NAME(i) ((kwsNames && kwsNames[i][0]) ? kwsNames[i] : kwsWords[i])
// oled-7.84：词 → 动作。后台随词表一起下发（kwsact=），空 = 不执行，@ = 回服务端执行。
// 与 kwsNames 一样放 PSRAM：32 词 × 25 字节的静态数组会挤占麦克风 I2S DMA 所需的内部 SRAM。
#define KWS_ACT_MAX 24
static char (*kwsActs)[KWS_ACT_MAX + 1] = nullptr;
uint8_t  kwsWordCount = 0;
uint32_t kwsWordsVer = 0;
// oled-7.68：词表已解析出 id 但一个中文名都没有（服务端已下发 kwsname、本机还没同步）。
// 7.67 踩过：服务端 kwsv 截低32位与本地恰好相等，版本号守卫永远不成立。
// 在 loadCreds / 同步解析后更新此标志，同步守卫据此强制拉一次配置。
// 不放函数定义——Arduino 自动原型生成会把后续类型定义全搞乱（实测编译失败）。
bool     kwsNamesMissing = false;
// oled-7.71：I2S 通道泄漏只能靠重启清理；一次启动只自动重启一次，避免死循环。
// 非阻塞分块采集：主循环每轮 step 一次，物理键/433 的停止信号能被及时处理。
bool     recStopReq = false;      // 收到「停止采集」请求（按键/433/超时共用）
bool     recDiscardOnFinish = false; // 采集中要求丢弃：收尾时直接丢弃，不进试听
uint8_t *recCapBuf = nullptr;     // 采集中的 WAV 缓冲（44 头 + PCM）
size_t   recCapLen = 0;           // 已写入的 PCM 字节数
uint32_t recCapStartAt = 0;
uint32_t recCapUiAt = 0;       // oled-7.58：采集屏 250ms 节流，避免刷屏拖慢采样
bool     recCapMicOpen = false;
bool     recMicReused = false;  // 本次录音复用常驻唤醒词 I2S，收尾时不能 end()

// 新留言未读数：心跳下发，>0 时状态栏右上角显示角标，新留言播短提示音。
int  inboxUnread = 0;
bool inboxSeenOnce = false;
// 心跳解析在后台任务里跑，提示音/横幅必须回到主循环再执行。
volatile bool inboxNotifyPending = false;
volatile int  inboxNotifyCount = 0;

// 设备上的语音列表：mode 1 = 本机录音，mode 2 = 新留言。
// 列表只在本地缓存最多 10 条；上/下切换不循环，到边界提示。
struct VoiceItem {
  String id;     // 留言 id（本机录音为空）
  String name;   // 录音文件名
  String url;    // 播放地址（yuntu 绝对地址或服务端相对路径）
  uint64_t ts = 0;   // 后台下发毫秒时间戳（13 位），32 位会溢出夹到 INT32_MAX
  uint32_t ms = 0;
  uint32_t size = 0;
  bool read = false;
};
static const int VOICE_LIST_MAX = 10;
VoiceItem voiceList[VOICE_LIST_MAX];
int voiceListCount = 0;
int voiceListSel = 0;
int voiceListMode = 0;        // 0 关闭 / 1 本机录音 / 2 新留言（收件箱）/ 3 智能应答应答
uint32_t voiceListAt = 0;     // 打开时间，30 秒无操作自动退出

// ---- 智能应答（AI Reply）状态 ----
// 内存铁律：只加标量 + 复用 voiceList/recCapBuf，不新增任务/栈/大缓冲。
bool     recIsAi = false;     // 本次采集是 AI 提问（区别于留言录音 / KWS 采集）
uint32_t aiSid = 0;           // 当前提问会话号（递增，随上传带给服务端）
bool aiRemoteCapture = false;
// oled-8.00：远程触发改为「静音自动收尾」。true=本次远程采集由本地 VAD 判结束，
// 复用物理按键的 aiTalkToggle(true) 同一条路径；false 仅兼容旧服务端 record5。
bool aiRemoteVad = false;
uint32_t aiRemoteFixedSec = 0; // 固定时长远程 AI 提问；0=非固定时长
uint32_t aiTraceUploadAt = 0;
uint32_t aiTraceReplyAt = 0;
String aiRemoteToken;         // 主循环处理心跳快照；不新增跨任务 String
String aiRemoteSeen;          // 领取前标记；服务端领取一次即消费，重启也不重录

// ---- oled-9.79：回声消除（AEC）远程拨打测试 ----
// 铁律：不新增常驻任务、不设 recBusy/recPhase（否则 ampI2sTask 会立刻停播）；
// 全部缓冲按需从 PSRAM 分配，内存不足直接拒绝并上报，绝不重启循环；
// 未领取新指令时零开销，旧固件也完全忽略 callTest 字段。
static const uint32_t CALL_REF_CAP      = 32768;   // 2s @16k 的喇叭参考环（64KB PSRAM）
volatile bool callTestActive = false;              // 采集+播放进行中（ampI2sTask / kwsService 读）
volatile uint32_t callRefWritten = 0;              // 参考环写入单调帧数（先写数据+屏障，再自增）
int16_t * volatile callRefRing = nullptr;          // PSRAM 环形参考，仅测试期间存在
uint32_t callRefHitFrames = 0, callRefNonZeroFrames = 0;  // AEC 参考读取诊断
bool     callTestUploading = false;
String   callTestToken, callTestSeen, callTestFailReason;
char     callTestToneUrl[384] = {0};
uint32_t callTestSec = 30, callTestDelayMs = 170;
bool     callTestUseAec = true, callTestAecOk = false;
char     callTestAecMode[32] = {0};
int16_t *callMicChunk = nullptr, *callRefChunk = nullptr, *callOutChunk = nullptr;
uint32_t callTestChunk = 0, callTestBufLen = 0;
uint32_t callMicFrames = 0, callCapFrames = 0, callTargetFrames = 0;
uint8_t *callRawBuf = nullptr, *callAecBuf = nullptr;  // 各含 44 字节 WAV 头
uint32_t callRawLen = 0, callAecLen = 0;
uint32_t callTestStartMs = 0;
float    callTestHpX = 0, callTestHpY = 0;
bool     callTestHpInit = false;
#if HAVE_ESP_AEC
aec_handle_t *callAecH = nullptr;
#endif
// ---- oled-9.90：全双工对讲（复用上方 callRefRing / ampI2sTask / streamRing / netTask）----
// 不新增常驻任务；上行/下行 PCM 全部在 PSRAM 环形缓冲，内存不足直接安全拒绝并上报。
volatile bool callTalkActive = false;
String callTalkToken, callTalkSeen, callTalkFailReason;
uint32_t callTalkDelayMs = 95, callTalkStartMs = 0;
bool callTalkUseAec = true, callTalkAecOk = false;
char callTalkAecMode[32] = {0};
char callTalkId[40] = {0};
// oled-10.00：上行环改为 core1 主循环写、core0 netTask 读的跨核共享缓冲。
// 原先 64KB PSRAM 环无锁跨核读写，既因 PSRAM 双核 D-cache 不一致导致上行只发开头几块即停，
// 又因 head/tail 撕裂造成满幅爆音。改为 0.5s/16KB 内部 DRAM + 自旋锁保护 head/tail/ring。
static const uint32_t CALL_TALK_UP_CAP = 8192;    // 0.5s @16k 上行 PCM 环（16KB DRAM）
int16_t * volatile callTalkUpRing = nullptr;
portMUX_TYPE callTalkUpMux = portMUX_INITIALIZER_UNLOCKED;
volatile uint32_t callTalkUpHead = 0, callTalkUpTail = 0;  // 单调帧计数，生产者主循环/消费者 netTask
uint32_t callTalkUpFrames = 0, callTalkUpDropFrames = 0;
uint32_t callTalkDownFrames = 0, callTalkDownBytes = 0;
uint32_t callTalkSpikeBlocks = 0;   // oled-9.95：满幅高频爆音坏帧拦截计数
String musicSeenJob;
// Main-loop ownership covers queued/download-in-flight music before ampCur is set.
uint32_t aiAnswerHoldUntil = 0;
bool aiFollowMode = false, aiFollowOpening = false, aiFollowLocal = false;
uint8_t aiFollowUsed = 0, aiFollowMax = 0;
uint32_t aiFollowAt = 0, aiFollowDelay = 500;
bool aiReplyPlayFailed = false;
static void aiScheduleFollowup();
bool aiContinuous = false;
bool aiContinuousFailed = false;
uint32_t aiPageMs[10] = {0};
bool aiPaged = false;
uint32_t aiSubtitleSid = 0;
int aiPageTotal = 0, aiPageBase = 0;
String aiPagedUrl;
// Fixed mailbox shared only under this lock; network task never mutates display strings.
portMUX_TYPE aiPageMux = portMUX_INITIALIZER_UNLOCKED;
char aiPageMailbox[2048] = {0};
uint32_t aiPageEpoch = 0, aiPageRequestEpoch = 0, aiPageRequestSid = 0, aiPageRequestSeq = 0;
int aiPageRequestStart = -1;
bool aiPageMailReady = false;
static void aiSubtitleNet();
static void aiSubtitleTick(uint32_t ms);
uint32_t aiDurationMs = 0;
volatile uint32_t aiWrittenFrames = 0; // 有效 PCM，不计缓冲不足时补的零
uint32_t aiMemLogAt = 0;
static void aiMemoryLog(const char *stage);
uint32_t musicScreenUntil = 0;
bool aiUploading = false;
int aiShownPage = -1;
uint16_t aiMicLevel = 0;
char musicScreenName[128] = {0};
uint32_t musicBaseMs = 0;             // oled-9.10：续播起点（resume 的 posMs 或暂停断点；复用原 musicOwnEpoch）
// oled-9.10：音乐断点续播/抢占状态（主循环读写；netTask 只读 musicOwnsAmp 与下方 volatile 标志）。
// RAM 零增长：去掉 musicCurId/musicPauseSeenJob 两个静态缓冲，job 复用 musicSeenJob，
// 主循环内部状态压进 musicFlags 位域（原 musicOwnsAmp 单独 bool 也并进来）。
enum : uint8_t { MF_OWNS = 1, MF_PAUSED_UI = 2, MF_SILENT = 4, MF_PAUSE_DONE = 8 };
volatile uint8_t musicFlags = 0;
#define musicOwnsAmp ((musicFlags & MF_OWNS) != 0)
volatile bool speechPreemptHit = false; // netTask → 主循环：音乐播放中来语音/闹钟/留言，请先暂停音乐再播
volatile bool speechPollNow = false;     // 主循环暂停音乐后请 netTask 立刻重取 /speech 投递
volatile bool speechJobQueued = false; // 已投递 AMP_SPEECH（含排队/下载/播放），期间不允许音乐自动续播抢占
// oled-9.10：后台可配「音乐播放时保持音乐屏常驻」（默认关：状态变化短暂提示后回主屏）
bool musicKeepScreen = false;
volatile bool musicPendingHit = false;
portMUX_TYPE musicMailboxMux = portMUX_INITIALIZER_UNLOCKED;
char musicMailbox[512] = {0};
// oled-9.62：电台播放中的字幕页（服务端旁路识别，随 music pending 第二行下发）。
// 只有电台流真正在放时才占屏；15s 没有新页自动退回音乐屏/主屏，按键退出留到下一版。
bool musicIsRadio = false;
bool radioSubActive = false;
uint32_t radioSubUntil = 0;
uint32_t radioSubSeq = 0;
char radioSubText[200] = {0};
// oled-9.74：服务端按后台整行模板渲染的标题行（≤96 字节 UTF-8），固件只画不拼装。
char radioHeadLine[96] = {0};
static void radioSubtitleClear();
uint32_t aiLastSeq = 0;       // 已 handled 的应答序号（NVS 持久化，防重启重播）
uint32_t aiBatchPos = 0;      // 逐句连播位置
uint32_t aiBatchCount = 0;    // 本次应答句数（>0 表示连播进行中）
uint32_t aiTextHoldUntil = 0; // 纯文字句停留截止（无 URL 时按字数延时，0=无等待）
// oled-7.87：播放/等待应答期间暂停常驻语音识别（后台可关）。
// 唤醒词模型会把喇叭自己的声音当成命中，触发词表动作 → 打断播放/跳回主界面。
bool     kwsQuietOnPlay = true;
volatile bool kwsDiagnostic = false;
// ---- 重启现场快照（跨重启保留，定位「播放中突然重启」）----
// RTC_NOINIT 掉电即丢，软件/看门狗复位都保留；magic 用来识别"这份快照是否有效"。
#define RT_DIAG_MAGIC 0x544B4431u    // 'TKD1'
RTC_NOINIT_ATTR uint32_t rtDiagMagic;
RTC_NOINIT_ATTR uint32_t rtRebootSrc;    // ESP.restart() 调用点行号，0=不是固件主动重启
RTC_NOINIT_ATTR uint32_t rtLastHeap;     // 死前最后一次刷新的空闲堆
RTC_NOINIT_ATTR uint32_t rtLastMinHeap;  // 死前最低空闲堆
// 重启统一入口：记下调用点行号，下次开机 [boot] rebootSrc= 直接指出「谁重启的」。
// rebootSrc=0 且 rst=3 时，说明不是固件主动重启（panic/abort 类），需按崩溃查。
#define PTK_RESTART(srcLine) do { rtRebootSrc = (uint32_t)(srcLine); delay(20); ESP.restart(); } while (0)
uint32_t aiLastCount = 0;     // 当前应答句数（voiceList 前 N 项即应答内容，供重播）
uint32_t aiPendingUntil = 0;  // 「思考中」保持截止：上传成功→等应答期间占屏，0=不在等
uint32_t aiWaitSec = 0;       // 本次提问的录音时长（秒），思考屏显示用
uint32_t aiWaitStartAt = 0;   // 进入「思考中」的时刻（显示已等待秒数）
// 思考中快速轮询（netTask 拉 /api/device/esp/ai-reply/pending，1.2s 一次）：
// 心跳要 20s 才带应答，这里拿到就交给主循环解析，回应快一个量级。
String aiPollRaw;
volatile bool aiPollHit = false;
// oled-talk 远程提问唤醒：netTask 在 music/pending 里看到 wake|sid 时只置标志，
// 主循环消费后置思考态并把 aiSid 对齐到该 sid（与服务端 pending 的 sid 过滤对上）。
volatile bool talkWakeHit = false;
volatile uint32_t talkWakeSid = 0;
// 现场配对码（oled-9.23）：press 回包带 talkCode 时，屏幕临时显示 8 位数字，
// 2 分钟自动消失回前一页；主循环设置/绘制，无跨任务竞争。
String talkCodeDigits = "";
uint32_t talkCodeUntil = 0;
float talkCodeFootPhase = 0;  // oled-9.24 配对码底部提示行跑马灯相位（独占覆盖屏，不走 scrScrollRows）
uint32_t talkCodeFootAt = 0;  // 换码后行首停顿计时
void aiTick();                // 主循环：纯文字句自动推进
void drawThinking();          // 「思考中…」占屏（drawMain 也走它）
void drawTalkCode();          // oled-9.23 现场配对码覆盖屏（onButtonPress 也走它）
void drawMain();              // oled-9.24 onButtonPress 退出配对码屏时需立即重绘常规页
void drawCallSpecial(int idx); // oled-12.11 来电页 / 拨号页渲染
static void handleTalkAction(const String &act); // oled-12.11 语音通话按键动作
static void ampStopPlay();
static void recWriteWavHeader(uint8_t *p, uint32_t dataLen);
static void callTalkFinish(const char *reason);

// 留言「打开即播全部未读」：队列存列表索引，按旧→新排列（服务端倒序返回，索引递减）。
// count=0 表示没有连播在跑；用户按任何其它语音键立即中断，已播的已读、没播的保持未读。
static int inboxBatchQueue[VOICE_LIST_MAX];
static int inboxBatchCount = 0;
static int inboxBatchPos = 0;

// 功放播放（MAX98357）：后台排队 → 设备轮询 → 下载 WAV 播放。
// 主机专属：主机常供电不会在播放中深睡；从机不承载录音/播放。
// oled-7.79：5s → 8s。流式开播要先攒 64KB 预缓冲，5s 一轮在弱网下留不出时间
// （实测长语音 6.14s 一轮重下、永不起播）。8s 给预缓冲多留 60% 余量。
static const uint32_t AMP_POLL_MS   = 8000;   // 每 8 秒问一次有没有要播的语音
static const uint32_t AMP_MAX_BYTES = 1536 * 1024;
int ampVolume = 70;                // 软件音量 0~100，后台可配，随心跳下发
// oled-8.14：音量双向同步。ampVolAt 是「已应用的后台音量时间戳（秒）」，后台每次
// 手动保存音量都会换一个新时间戳，设备只在时间戳变化时才接受 vol；本地调过的值
// 落盘 NVS 并用 ampVolLocal 标记，下次心跳上报 volLocal=1 让后台跟着改成实际值。
uint32_t ampVolAt = 0xFFFFFFFF;    // 0xFFFFFFFF = 还没应用过任何后台音量
bool ampVolLocal = false;

// oled-talk 网页语音面板：multipart 上传缓冲（PSRAM，16k/mono/16bit，最长 30s ≈ 960KB）。
// WebServer 的 upload handler 在多段回调间累积；只在 /talk/audio 一次请求内使用。
static const size_t TALK_AUDIO_MAX = (size_t)REC_RATE * 2 * 30 + 44;
uint8_t *talkAudioBuf = nullptr;
size_t   talkAudioLen = 0;
bool     talkAudioOvf = false;
String   talkToken;                 // 短链下发、网页回传的配对 token（转发音乐命令时带给后端）

// oled-talk 网页语音面板。浏览器 MediaRecorder 录 webm/opus，Web Audio 解码后
// 重采样成 16k/mono/16bit WAV 上传，设备只收现成 WAV。存 flash，不占 heap。
const char TALK_HTML[] PROGMEM = R"TALKHTML(
<!doctype html><html><head><meta charset='utf-8'>
<meta name='viewport' content='width=device-width,initial-scale=1,user-scalable=no'>
<title>语音面板</title><style>
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;margin:0;padding:18px;background:#f7f8fa;color:#1a1d21;max-width:480px;margin:0 auto}
h1{font-size:18px;font-weight:600;margin:4px 0 2px}
.sub{font-size:13px;color:#6b7280;margin-bottom:16px}
.card{background:#fff;border-radius:16px;padding:18px;margin-bottom:14px;box-shadow:0 1px 3px rgba(0,0,0,.06)}
#status{font-size:15px;font-weight:500;margin-bottom:4px}
#hint{font-size:12px;color:#9ca3af;min-height:18px}
.talkbtn{width:100%;padding:26px 0;border:none;border-radius:16px;background:#2DD4BF;color:#063b34;font-size:19px;font-weight:700;touch-action:none;user-select:none}
.talkbtn.rec{background:#FF7043;color:#fff}
.row{display:flex;gap:10px;margin-top:12px}
.row button{flex:1;padding:15px 0;border:none;border-radius:12px;background:#eef1f5;color:#1a1d21;font-size:15px;font-weight:600}
.row button:active{background:#dde3ea}
.pill{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;background:#e7f9f5;color:#0b7c6b}
.pill.off{background:#f3f4f6;color:#9ca3af}
</style></head><body>
<h1>语音面板</h1>
<div class='sub' id='dev'>正在读取设备…</div>
<div class='card'>
<div id='status'>—</div><div id='hint'></div>
<button class='talkbtn' id='talk'>按住说话</button>
<div class='row'>
<button id='vdown'>音量 −</button><button id='vup'>音量 +</button>
</div><div class='row'>
<button id='playpause'>暂停 / 继续</button><button id='replay'>重听回答</button>
</div>
</div>
<script>
var TOKEN=new URLSearchParams(location.search).get('token')||'';
var rec=null,chunks=[],ctx=null,busy=false;
var $=function(id){return document.getElementById(id)};
function q(extra){return (extra?extra+'&':'')+'token='+encodeURIComponent(TOKEN)}
function toast(t,ms){$('hint').textContent=t;clearTimeout(toast._t);if(ms)toast._t=setTimeout(function(){$('hint').textContent=''},ms)}
async function refresh(){
  try{
    var r=await fetch('/talk/status'+q());var j=await r.json();
    $('dev').textContent=j.id||'设备';
    var tag=j.playing?'<span class=pill>正在播放</span>':(j.paused?'<span class=pill>已暂停</span>':'<span class=pill off>空闲</span>');
    $('status').innerHTML='音量 '+j.vol+' &nbsp; '+tag;
  }catch(e){$('status').textContent='状态读取失败'}
}
function resample(dec){
  var src=dec.getChannelData(0),ratio=dec.sampleRate/16000;
  var len=Math.floor(src.length/ratio),out=new Int16Array(len);
  for(var i=0;i<len;i++){var s=src[Math.floor(i*ratio)];s=s<-1?-1:(s>1?1:s);out[i]=s<0?s*32768:s*32767}
  return out;
}
function wav(pcm){
  var b=new ArrayBuffer(44+pcm.length*2),v=new DataView(b);
  function ws(o,s){for(var i=0;i<s.length;i++)v.setUint8(o+i,s.charCodeAt(i))}
  ws(0,'RIFF');v.setUint32(4,36+pcm.length*2,true);ws(8,'WAVEfmt ');
  v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);
  v.setUint32(24,16000,true);v.setUint32(28,32000,true);v.setUint16(32,2,true);v.setUint16(34,16,true);
  ws(36,'data');v.setUint32(40,pcm.length*2,true);
  new Int16Array(b,44).set(pcm);return b;
}
async function upload(){
  try{
    var blob=new Blob(chunks,{type:rec.mimeType||'audio/webm'});
    var dec=await ctx.decodeAudioData(await blob.arrayBuffer());
    var fd=new FormData();fd.append('audio',new Blob([wav(resample(dec))],{type:'audio/wav'}),'talk.wav');
    toast('已发送，等待回答…');
    var r=await fetch('/talk/audio'+q(),{method:'POST',body:fd});
    var j=await r.json();
    toast(j.ok?'设备已收到问题':'发送失败：'+(j.msg||'未知'),j.ok?2500:4000);
    refresh();
  }catch(e){toast('处理录音失败：'+e.message,4000)}
}
function begin(){
  if(busy)return;busy=true;$('talk').classList.add('rec');$('talk').textContent='松开上传';
  navigator.mediaDevices.getUserMedia({audio:true}).then(function(stream){
    chunks=[];rec=new MediaRecorder(stream);
    rec.ondataavailable=function(e){if(e.data.size)chunks.push(e.data)};
    rec.onstop=function(){stream.getTracks().forEach(function(t){t.stop()});upload().then(function(){busy=false})};
    rec.start();
    ctx=ctx||new (window.AudioContext||window.webkitAudioContext)();
  }).catch(function(e){busy=false;$('talk').classList.remove('rec');$('talk').textContent='按住说话';toast('无法使用麦克风：'+e.message,4000)});
}
function end(){if(rec&&rec.state!=='inactive'){rec.stop();$('talk').classList.remove('rec');$('talk').textContent='按住说话'}}
var tb=$('talk');
tb.addEventListener('pointerdown',function(e){e.preventDefault();begin()});
tb.addEventListener('pointerup',function(e){e.preventDefault();end()});
tb.addEventListener('pointercancel',function(e){e.preventDefault();end()});
async function cmd(op){
  try{var r=await fetch('/talk/command'+q('op='+op),{method:'POST'});var j=await r.json();if(!j.ok)toast(j.msg||'执行失败',3000)}catch(e){toast('执行失败',3000)}
  setTimeout(refresh,400);
}
$('vdown').onclick=function(){cmd('vol_down')};
$('vup').onclick=function(){cmd('vol_up')};
$('playpause').onclick=function(){cmd('playpause')};
$('replay').onclick=function(){cmd('replay')};
setInterval(refresh,2000);refresh();
</script></body></html>
)TALKHTML";
volatile uint8_t ampUiState = 0;   // 0 空闲 / 1 下载中 / 2 播放中（主循环负责刷屏）
volatile uint32_t ampUiSeq = 0;
I2SClass i2sAmp;

// ---- 流式播放（oled-7.44）：独立 streamTask 下载 + PSRAM 环形缓冲 + 主循环边下边播 ----
// 背景：原 ampDownload 整段下载到 PSRAM，1.5MB 上限；长音乐/渲染曲放不下。
// 流式后体积与音频总长无关，只占固定缓冲。streamTask 专职 HTTP（不阻塞 netTask 心跳），
// 主循环从环形缓冲取 PCM 写 I2S（保持 I2S 仲裁，不与录音试听叠音）。
// oled-12.16：HLS 电台源（如南方生活广播 live.xmcdn.com）每 7 秒一个分片，
// 服务端 ffmpeg 转 96kbps/44.1k 单声道后也是每 7 秒突发 ~84KB MP3，解码成 PCM 约 617KB。
// 原 256KB 缓冲在 44.1k 单声道只够 2.9 秒，必然「播几秒停几秒」+ underrun 飙高。
// 扩到 1MB（44.1k 单声道 ≈ 11.6 秒）一次吃下整片并留足抖动余量；PSRAM 空闲 ~7.8MB。
// 2^32 是 2^20 的整数倍，streamHead/Tail 单调递增回绕对 1MB 取模仍安全。
static const uint32_t STREAM_CAP = 1024 * 1024;      // 环形缓冲容量（44.1k 单声道 ≈ 11.6 秒）
static const uint32_t STREAM_PREFILL = 64 * 1024;    // 开播前预缓冲（44.1k 单声道≈0.74秒），吸收网络抖动；7.48 从 32KB 提升
static uint8_t  *streamRing = nullptr;               // PSRAM，setup 里分配，全局复用
static volatile uint32_t streamHead = 0, streamTail = 0;  // 单调递增计数，head-tail=已用字节
static portMUX_TYPE streamMux = portMUX_INITIALIZER_UNLOCKED;
static volatile bool streamEof = false;              // 下载结束
static volatile bool streamFail = false;             // 建连/解析失败
static volatile bool streamAbort = false;            // 主循环请求中止（切条/录音打断）
static volatile bool streamActive = false;           // streamTask 正在下载/待播
// oled-7.79：流式下载进展时间戳。pollSpeechPlayback 用它区分「正在正常下载」和
// 「streamActive 卡住但任务已退出」。只有真的收到字节才刷新（见 streamTask 的 n>0 分支）。
static volatile uint32_t streamProgressAt = 0;
static const uint32_t STREAM_STALE_MS = 45000;       // 45s 无新字节视为僵死，允许重新投递
static bool ampStreaming = false;                    // 当前 ampCur 的数据来自环形缓冲
// oled-7.51：独立 I2S 播放任务。7.50 实测 gap=74ms（主循环两次喂 I2S 的最大间隔）
// 远超 ESP_I2S 的 DMA 缓冲(~32ms)，主循环被 OLED I2C/按键/心跳拖住就断供→卡顿。
// 流式播放的 I2S 写入改由独立高优先级任务持续进行，硬件时钟自然形成节奏；
// 主循环只做状态机（启动/收尾），不再每轮写 I2S。
static SemaphoreHandle_t ampI2sGo = nullptr;         // ampStartStream → ampI2sTask 的启动信号
static SemaphoreHandle_t ampI2sMux = nullptr;        // 保护 i2sAmp.write 与 end() 不并发
static volatile bool ampI2sRun = false;              // 独立任务写 I2S 的开关
static volatile bool ampPlayDone = false;            // 独立任务播完置位，主循环收尾
// oled-7.61：I2S 空等超时失败标志。缓冲空且下载未结束超过 5s 时置位，
// 让主循环走失败收尾（不标已读、不续播），不再假装「播放中」静音空等。
static volatile bool ampI2sStarved = false;
static TaskHandle_t ampI2sTaskH = nullptr;           // 任务创建失败时降级回主循环写
// oled-7.76：内存水位观测。net/stream 任务句柄以前没留，栈水位无从测量；
// 心跳把 heap/minFreePsram/各任务剩余栈一起上报，后台直接看数字判断要不要缩栈。
static TaskHandle_t netTaskH = nullptr;
static TaskHandle_t streamTaskH = nullptr;
static volatile uint32_t gLoopStackFree = 0;         // loop 任务剩余栈（每 10s 采一次）
static volatile uint32_t gLoopStackAt = 0;
static uint32_t streamRate = 16000;
static uint8_t  streamCh = 1;
static char streamUrl[384] = {0};
static char streamId[40] = {0};
static uint8_t streamKind = 0;  // AmpKind：不为 0 表示待播（AMP_NONE=0，枚举在下方定义）
static uint32_t streamListSel = 0;
static uint8_t streamRemKind = 0, streamRemStop = 0;  // oled-9.0 提醒/闹钟标记随流传递
static SemaphoreHandle_t streamGo = nullptr;         // 主循环/netTask → streamTask 的启动信号
// oled-7.61：流下载代次。切条/重播/录音打断时 ampStopPlay 自增，streamTask 每轮自检：
// 若自己的快照代次已失效就立即放弃旧 URL 退出，杜绝「新请求把 streamAbort 改回 false
// 后旧任务继续用旧 URL 把尾巴写进新 ring」的竞态（第二次接着播零点几秒）。
static volatile uint32_t streamEpoch = 0;

// oled-9.1 分块续播：服务端首块即下发，后续块在播放期间按需领取。
// streamTask 下完块 N 后若还有块 N+1 且已就绪，不置 streamEof，继续把 N+1 写进
// 同一个 ring；ampI2sTask 全程不停、ring 不清、帧数连续 → 块间零停顿。
// 只有最后一块（或后续块失败/超时）才置 streamEof 收尾。
static bool     aiStreamMode = false;            // 本次应答是否走分块续播
static uint32_t aiStreamSid = 0, aiStreamSeq = 0;
static uint8_t  aiChunkIdx = 0;                  // 当前正在下的块序号（0-based）
static uint8_t  aiChunkTotal = 0;                // 总块数
static char     aiStreamId[40] = {0};            // 续块共用的播放 id（ai<seq>）
static uint8_t  aiChunkFailReason = 0;           // 0=无 1=超时 2=领取失败 3=HTTP错

// oled-7.48 播放诊断：随心跳上报，用来定位「只播一小节/很快/卡顿」真因，不猜。
// 全部为累计快照，ampStartStream 时清零；跨任务读取无需精确，够定位即可。
static volatile uint32_t diagDecodedFrames = 0;       // mp3Drain 成功解出的帧数
static volatile uint32_t diagDownloadBytes = 0;       // HTTP 实际下载的压缩字节数
static volatile uint32_t diagPcmBytes = 0;            // 实际写入环形缓冲的 PCM 字节数
static volatile uint32_t diagUnderrun = 0;            // streamRead 补静音的帧数（卡顿程度）
static volatile uint8_t  diagEofReason = 0;           // 0=未结束 1=超时 2=abort 3=内容长度到 4=流关闭
static volatile int32_t  diagI2sBegin = -99;          // i2sAmp.begin 返回值
// oled-7.50 播放节拍诊断：用来区分「真变速」与「主循环调度导致 DMA 断供」。
// pf/pms → 实际帧率(应≈44100)；gap/slow → 两次写 I2S 的间隔(>6ms 会 DMA underflow)。
static volatile uint32_t diagPlayFrames = 0;          // 本次播放累计写 I2S 的帧数
static volatile uint32_t diagPlayStartMs = 0;         // 开播时刻
static volatile uint32_t diagMaxWriteGapMs = 0;       // 相邻两次写 I2S 的最大间隔
static volatile uint32_t diagSlowWrites = 0;          // 间隔 >10ms 的写次数
static volatile uint32_t diagLastWriteMs = 0;
// oled-7.52 起播窗口探针（只读，不改播放逻辑）：
// 用户反馈每首留言开头 1~2 秒"偏快"。累计 pf/pms 会被心跳采样时刻稀释，
// 无法定位开头窗口；这里在开播前 2 秒和播完瞬间各冻结一份快照。
// wf/wms = 前 2 秒写入帧数/墙钟（应≈44100），wu = 该窗口补静音帧数；
// ef/ems = 播完时总帧数/墙钟，eu = 总补静音帧数。
static volatile uint32_t diagWinFrames = 0;
static volatile uint32_t diagWinMs = 0;
static volatile uint32_t diagWinUnderrun = 0;
static volatile bool     diagWinDone = false;
static volatile uint32_t diagEndFrames = 0;
static volatile uint32_t diagEndMs = 0;
static volatile uint32_t diagEndUnderrun = 0;

// ---- 非阻塞播放：netTask 只负责下载，主循环分块写 I2S ----
// 所有出声（列表 / 后台语音 / 提示音）走同一状态机，避免两个任务抢同一路 I2S。
// 录音试听仍由 serviceRecSession 分块写，但用 ampBusy() 与这里互斥。
enum AmpKind : uint8_t { AMP_NONE = 0, AMP_LIST = 1, AMP_SPEECH = 2, AMP_BEEP = 3 };
enum AmpReqType : uint8_t { AMPREQ_NONE = 0, AMPREQ_DOWNLOAD = 1, AMPREQ_REPORT = 2, AMPREQ_MUSIC_PAUSED = 3, AMPREQ_MUSIC_RESUMED = 4, AMPREQ_INBOX_INTERRUPT = 5, AMPREQ_SCHEDULE_ACK = 6 };
struct AmpJob {
  uint8_t  kind = AMP_NONE;        // AmpKind：下载后的播放类型
  uint8_t  type = AMPREQ_NONE;     // AmpReqType：请求类型
  uint8_t *wav = nullptr;          // PSRAM 里的完整 WAV，由播放状态机负责 free
  uint32_t len = 0;
  uint32_t listSel = 0;            // 列表项序号：切条后过期的下载直接丢弃
  bool     jobOk = false;          // 后台语音回报结果
  bool     prefetch = false;       // 预取项：不自动播，等切到该条时用
  uint32_t epoch = 0;              // 下载请求所属纪元：录音打断后旧结果作废
  char     url[384] = {0};         // 待下载路径（yuntu 绝对地址够长）
  char     id[40] = {0};           // msgId（播完标已读）/ jobId（回报 done）
  // oled-9.0 提醒/闹钟：从 speech URL 的 query 解析，随任务队列传到播放状态机。
  uint8_t  remKind = 0;            // 0=普通语音 1=闹钟 2=提醒
  uint8_t  remStop = 0;            // 0=无 1=any_key 2=assigned_key 3=auto
};

// 闹钟响铃态（主循环读写；仅在 AMP_SPEECH 且 remKind=闹钟时置位）。
// any_key：任意按键停；assigned_key：仅 alarm_stop 动作停；auto：播完自停。
static volatile bool     alarmRinging = false;
static volatile uint8_t  alarmStopMode = 0;   // 同 remStop 编码
static char              alarmJobId[40] = {0};
static const int AMP_Q = 4;
static AmpJob ampReq[AMP_Q];                 // 主循环 → netTask：下载 / 回报请求
static volatile uint8_t ampReqHead = 0, ampReqTail = 0;
// 每次强制停播（切条 / 录音打断）自增：netTask 里已在下载的旧请求靠它识别并丢弃。
static volatile uint32_t ampEpoch = 0;
static portMUX_TYPE ampReqMux = portMUX_INITIALIZER_UNLOCKED;
static AmpJob ampDone[AMP_Q];                // netTask → 主循环：下载完成
static volatile uint8_t ampDoneHead = 0, ampDoneTail = 0;
static portMUX_TYPE ampDoneMux = portMUX_INITIALIZER_UNLOCKED;
// 预取缓冲：最多一条，PSRAM 上限 1.5MB；只预取「下一条」，不按整个列表缓存。
static AmpJob ampPref;
static portMUX_TYPE ampPrefMux = portMUX_INITIALIZER_UNLOCKED;
// oled-7.61 预取节流：当前条下载还没起量（弱网/开机窗口）时挂起预取请求，
// 避免预取整段下载与当前条流式下载并发抢 aliyun 带宽导致当前条 stalled。
// pending 保存被挂起的预取请求，首块数据到达后才放行。
static AmpJob     ampPrefPending;
static bool       ampPrefPendingOn = false;
static volatile uint32_t prefetchBlockedAt = 0;   // 挂起起点，用于事件日志
// oled-7.61 断流重试：每个流任务最多自动重试 1 次（重新 GET 同一 URL）。
static const uint8_t STREAM_MAX_RETRY = 1;
// oled-7.62 断流判定：连续无数据 12s 即 retry（原 15s）。
// 时序铁律：必须先给 streamTask 足够时间跑完「stalled→retry→重新 GET」，
// I2S 空等兜底（I2S_STARVE_MS）必须 > STALL_MS + 重试建连时间，否则
// I2S 先清 streamActive，retry 分支永远走不到（7.61 的实际 bug）。
static const uint32_t STALL_MS = 12000;
static const uint32_t I2S_STARVE_MS = 25000;  // 仅兜底：建连慢/极端卡死，正常由 stalled retry 接管
// oled-7.73：预取门槛已取消。原 128KB 门槛（7.61）在 heap ~19KB 时会引发两个
// 大文件连接并发、吃光 lwIP TCP 接收窗口 → 主播放 stalled（现场日志已证）。
// 现在只在当前流下载完成(streamEof)或播放结束(ampFinishPlay)才放行预取。

// 当前播放（只由主循环读写）
static AmpJob    ampCur;
static const int16_t *ampPcm = nullptr;
static uint32_t  ampFrames = 0, ampFramePos = 0;
static uint32_t  ampRate = 16000;
static uint8_t   ampCh = 1;
static bool      ampI2sOpen = false;
// oled-7.67：begin 成功过就必须 end 一次。原来 ampI2sClose 只看 ampI2sOpen，
// 而 begin 失败/试听路径会把标志提前清掉，导致 TX DMA 一直占着内部 SRAM；
// 之后 i2sMic.begin(32bit stereo) 报 257 NO_MEM / 261 NOT_FOUND。
static bool      ampI2sNeedEnd = false;

// 只解析 WAV 头用：定义必须放在所有函数之前，arduino-cli 才会正确生成函数原型。
struct AmpWavInfo {
  const int16_t *pcm = nullptr;
  uint32_t frames = 0;
  uint32_t rate = 0;
  uint8_t channels = 0;
};

// 前向声明：ampFinishPlay 在播完一条后要接着投递下一条未读的下载请求。
static void requestVoiceItem(int idx, bool playNow);
// 流式播放：streamTask 专职下载填环形缓冲，主循环从缓冲取 PCM 写 I2S。
static uint32_t streamUsed();
static size_t streamWrite(const uint8_t *src, size_t len);
static size_t streamRead(int16_t *dst, uint32_t frames, uint8_t ch);
static bool ampStartStream(const AmpJob &j);
void ampStreamTask(void *);
static int aiFetchChunk(uint8_t idx, String &urlOut);  // oled-9.1 分块续播：领取第 idx 块 URL
void ampI2sTask(void *);   // oled-7.51：专职流式 I2S 写入的高优先级任务
// 录音入口只剩一条：所有录音（留言/提问/远程现场）都走非阻塞采集。
void recSendNow();   // 结束试听/倒计时并立即上传当前录音
// 非阻塞采集：本地点按开始/停止，主循环分片喂 I2S。
void kwsStartCapture();
static void drawRecCapture();   // oled-7.58：采集覆盖屏（闪烁/丢采样修复）
void kwsStepCapture();
void kwsFinishCapture();
// 智能应答：提问切换 / 中断 / 重播 / 上传 / 解析清单。
// autoSilence=true 时本次提问走「本地静音检测」：说完全自动提交（oled-7.97 实验）。
void aiTalkToggle(bool autoSilence = false);
void aiAbort();
void aiReplay();
void aiUploadCapture();
void aiParseReply(const String &raw);
void aiPlayNext();
// 常驻语音识别：录音/试听等要独占麦克风前，必须先关掉监听。
void kwsCloseMic();
bool kwsMicResident();   // 常驻麦克风是否可用（录音复用常驻 I2S 前先查询）
void kwsService();
// 语音类按键的本地动作（录音/留言列表/智能应答），定义在文件后部。
bool handleRecAction(const String &act);
// 识别命中后让服务端执行 HA/场景/遥控动作，返回 `ok|原因` / `fail|原因`。
static String kwsRemoteAction(const char *word, float conf);

// ---- 后台网络任务 ----
// 心跳 / 拉配置 / 查 OTA 以前都塞在 loop 里同步执行，每次 HTTP 会阻塞
// 1~3 秒（超时 5~6 秒），表现为「画面和按键每分钟停一下」。
// 现在由独立任务负责网络，loop 只绘制与轮询按键：
// - 任务把结果写进自己的 NetSnapshot，再加锁发布到 netPending；
// - loop 在 applyNetSnapshot() 里把快照搬进全局变量并重绘，String 不会跨任务撕裂。
// 注意：所有标量必须有默认值。任务里是 `NetSnapshot snap;` 局部变量，
// 默认初始化不会清零标量——而 String 成员每轮都会构造为空串。
// 少了默认值就会出现「state 沿用上一轮的真值、文本却是空串」的假快照，
// 发布出去会把屏幕正文刷成空白（只剩顶栏页码/IP）。oled-3.3 修的就是这个。
// 每页状态栏配置（BAR 行，位掩码）：
//   bit0 enabled / bit1 showPage / bit2 showTime / bit3 showWifiIcon / bit4 showRssi / bit5 showIp
// 默认 = enabled+page+time+wifiIcon（0b0001111 = 15），与服务端 normalizeEspStatusBar 默认一致。
#define SB_ENABLED   (1 << 0)
#define SB_PAGE      (1 << 1)
#define SB_TIME      (1 << 2)
#define SB_WIFI_ICON (1 << 3)
#define SB_RSSI      (1 << 4)
#define SB_IP        (1 << 5)
#define SB_BATT      (1 << 6)
#define SB_VOLT      (1 << 7)
#define SB_DEFAULT   (SB_ENABLED | SB_PAGE | SB_TIME | SB_WIFI_ICON)

struct NetSnapshot {
  bool valid = false;         // 本次拿到了有效的页面/按键/显示数据
  bool fwKnown = false;       // 本次成功查询了服务端固件版本
  bool hasDisplay = false;    // 收到 DISPLAY 行（主状态可能为空 = 正常留白）
  int pageCount = 1, pageIndex = 1, currentPage = 1;
  int requestedPage = 0;      // 本次请求的页码（用于区分「预取」与「当前页刷新」）
  bool pageLoop = true;
  int idleSeconds = 0;
  int screenOnSec = 0;        // 人离开后熄屏秒数（0 = 常亮），来自 SCREEN 行
  uint8_t statusBar = 15;     // 每页状态栏位掩码（BAR 行）；默认 15
  String time = "";           // 状态栏时间 HH:MM（TIME 行，跨页共享）
  bool hasImage = false;      // 收到 IMG 行且解码成功
  uint8_t imageBits[1024];    // 128×64 1-bit 点阵（行优先，每行 16 字节，MSB 在前）
  bool imageInvert = false;   // 反色（暂保留，服务端可下发）
  String title, main, sub, keys;
  // v4.2：服务端下发的 ROWS| 四行内容（已按显示开关合并好），老服务端不下发则留空。
  String rows[4];
  int rowCount = 0;
  String label[MAX_BTN + 1];
  String name[MAX_BTN + 1];
  String action[MAX_BTN + 1];
  // 三手势：开关 + 动作（G 行）；433 遥控当前页手势表（RG 行）。
  bool gSingle[MAX_BTN + 1] = {};
  bool gDouble[MAX_BTN + 1] = {};
  bool gLong[MAX_BTN + 1] = {};
  String gSingleAct[MAX_BTN + 1];
  String gDoubleAct[MAX_BTN + 1];
  String gLongAct[MAX_BTN + 1];
  int rfGestureCount = 0;
  struct RfGesture {
    uint32_t code = 0;
    String name;
    bool single = false, dbl = false, lng = false;
    String singleAct, doubleAct, longAct;
  } rfGesture[16];
  bool fwAvailable = false;
  String fwVersion, fwNotes;
  uint32_t fwSize = 0;
};
SemaphoreHandle_t netMux = nullptr;
// 直连 HTTP 复用同一条 TCP 连接：跨城市 + 公网隧道下单次建连约 190ms，
// 心跳 60 秒一次，正好落在服务端 90 秒 keep-alive 窗口内。
// setup 与 netTask 都可能调用 postJson，用互斥锁保证不会同时操作同一个 socket。
SemaphoreHandle_t httpMux = nullptr;
WiFiClient httpReuseClient;
NetSnapshot netPending;
volatile bool netEnabled = false;   // 注册成功后才开始周期拉取
volatile uint32_t netRefreshAt = 0; // 到点后立即拉一次（0 = 无排队；按键执行后延迟刷新）
volatile int  netPage = 1;          // 后台任务要拉的页码
volatile bool netBusy = false;      // 任务正在请求中（预取别重复排队同一页）

// ---- 屏幕四行内容（服务端按设备类型字典下发，固件只管显示）----
// 顶栏固定：页码 + 真实 IP（WiFi.localIP，拿到前留空）+ WiFi 信号格。
String scrTitle = "", scrMain = "", scrSub = "", scrKeys = "";
String scrRows[4];                      // v4.2 ROWS 行：服务端已排好序的四行内容
int  scrRowCount = 0;
bool haveDisplay = false;               // 收到过 DISPLAY 行（空主状态也要正常绘制）
int  pageCount = 1, pageIndex = 1;      // 页码来自服务端（若下发）；>=1
uint8_t curStatusBar = 15;              // 当前页状态栏位掩码（BAR 行）
bool curHasImage = false;               // 当前页是否下发图片点阵
uint8_t curImageBits[1024];             // 当前页 128×64 1-bit 点阵
bool curImageInvert = false;
String barTime = "";                    // 状态栏时间（服务端 TIME 行下发 HH:MM，设备本地走秒）
// 相位用 float：整数相位在低速档会被「每帧不足 1px」截断成 0（0.45 档 × 1.5px
// = 0.675 → 0），标题行实际上根本不滚。改成浮点累加，慢速行也能真的动。
float phaseTitle = 0, phaseMain = 0, phaseSub = 0, phaseKeys = 0;  // 各行独立相位
// 每行「相位刚归零的时刻」：换词后先在行首停一下再开始滚（见 MARQUEE_HOLD_MS）。
uint32_t rowPhaseAt[4] = { 0, 0, 0, 0 };
// oled-7.90：上次绘制时「实际超宽、正在滚动」的行（bit0..bit3）。
// 旧写法 tickMarquee 用 scr*（服务端页面缓存）判断要不要滚，可智能应答屏的正文
// 不在 scr* 里，判断结果与屏上真实内容无关 → 偶尔不滚 / 滚得不对。改成绘制时回填。
uint8_t scrScrollRows = 0;
// 上次绘制各行的「比较键」（未替换 {sys.*} 的原文）：换词才把该行相位归零，
// 否则新句子从上一句滚到的中间位置接着滚，屏上就是「一句从半中间开始」。
// 用原文而不是渲染后的文字：RSSI / 电量 / 在线状态每轮心跳都在变，
// 拿渲染结果比会让静止页每次心跳都重置回行首。
String lastRowKey[4] = { "", "", "", "" };

// 分页：每个按键槽可绑到一个动作；翻页由服务端回执 sys 动作驱动。
// 当前页号随回执变化，屏幕提示与按键映射由服务端随页下发。
int currentPage = 1;

// 页面策略（随 PAGE 行下发，按当前页生效）：
// - pageLoop=true  末页按「下一页」回到第 1 页；false 停住。
// - idleSeconds>0  无操作多久自动回首页（0 = 不返回）。
bool pageLoop = true;
int  idleSeconds = 0;
uint32_t lastActionAt = 0;

// ---- 页面缓存（本地翻页）----
// 翻页原本要「POST 按键 → 再 GET 新页」两次网络往返，等 1~3 秒。
// 页面内容只有四行文本 + 按键表，很小；把所有页缓存在 RAM 里，
// 按下翻页键直接本地绘制（零等待），再由后台拉一次最新状态做微调。
static const int PAGE_CACHE_MAX = 12;
struct PageCache {
  int  pageNo = 0;            // 本槽当前装的是第几页（槽位按 pageNo % MAX 轮转）
  bool valid;
  int pageCount;
  bool pageLoop;
  uint8_t statusBar;          // 每页状态栏位掩码
  bool hasImage;
  uint8_t imageBits[1024];    // 128×64 1-bit 点阵
  String title, main, sub, keys;
  // v4.2：服务端下发的 ROWS| 四行内容（已按显示开关合并好），老服务端不下发则留空。
  String rows[4];
  int rowCount = 0;
  String label[MAX_BTN + 1];
  String name[MAX_BTN + 1];
  String action[MAX_BTN + 1];
  bool gSingle[MAX_BTN + 1];
  bool gDouble[MAX_BTN + 1];
  bool gLong[MAX_BTN + 1];
  String gSingleAct[MAX_BTN + 1];
  String gDoubleAct[MAX_BTN + 1];
  String gLongAct[MAX_BTN + 1];
};
// oled-7.76：页面缓存由「12 页整块静态」改为「指针数组 + 按需分配到 PSRAM」。
// 原来 12 份结构体静态占 24.7KB 内部 SRAM（每页 1KB 点阵 + 62 个 String 对象头），
// 是内部 SRAM 最大单项。翻页只在切页/收快照时访问，不是高频路径，放 PSRAM
// 只多一次指针解引用，对翻页手感无影响；未缓存的页与原来「没缓存」行为一致。
// 槽位按 pageNo % PAGE_CACHE_MAX 轮转，所以页数超过 12 也能正常翻（旧代码
// 把「缓存容量」当成「页码上限」，第 13 页翻不过去，这是顺带修掉的 bug）。
static PageCache *pageCache[PAGE_CACHE_MAX] = {nullptr};

// 注意：pageSlot() 的实现放在 switchPageLocal 之前（文件后段）。
// Arduino 会把所有函数原型插到「第一个函数定义之前」，这里一旦出现函数定义，
// 插入点就会提前到 RfGestureCfg / PersistedPage 声明之前 → 编译报「does not name a type」。

// 433 遥控手势表：服务端按当前页下发 RG 行（编码 → 三手势）。
// 切页时清空，等新页的 /actions 回来再填；离线/未命中时退回旧的「一次按下=一次动作」。
static const int RF_GESTURE_MAX = 16;
struct RfGestureCfg {
  uint32_t code = 0;
  bool single = false, dbl = false, lng = false;
  String name, singleAct, doubleAct, longAct;
};
RfGestureCfg rfGestures[RF_GESTURE_MAX];
int rfGestureCount = 0;

// oled-5.4：深睡会清空 RAM，把「当前正在看的这一页」持久化到 NVS，
// PIR / 查看键唤醒时立刻显示缓存，不必等联网（也根本不开 WiFi）。
// 只存当前页，不存全部缓存页；字符串截断到 PERSIST_STR，足够屏幕显示。
#define PERSIST_MAGIC   0x504B   // 'PK'
#define PERSIST_VER     1
#define PERSIST_STR     48
struct PersistedPage {
  uint16_t magic;
  uint16_t version;
  int currentPage;
  int pageCount;
  int pageIndex;
  uint8_t statusBar;
  uint8_t hasImage;
  uint8_t imageBits[1024];
  char title[PERSIST_STR];
  char main[PERSIST_STR];
  char sub[PERSIST_STR];
  char keys[PERSIST_STR];
  char rows[4][PERSIST_STR];
  int rowCount;
  char label[MAX_BTN + 1][PERSIST_STR];
  char name[MAX_BTN + 1][PERSIST_STR];
  char action[MAX_BTN + 1][PERSIST_STR];
};
static void copyPersistStr(char *dst, const String &src) {
  int n = src.length();
  if (n > PERSIST_STR - 1) n = PERSIST_STR - 1;
  if (n > 0) memcpy(dst, src.c_str(), n);
  dst[n] = 0;
}

static RfGestureCfg *rfGestureFind(uint32_t code) {
  for (int i = 0; i < rfGestureCount; i++) {
    if (rfGestures[i].code == code) return &rfGestures[i];
  }
  return nullptr;
}

// ---- 功放队列辅助函数 ----
bool ampBusy() { return recBusy || recPhase != REC_IDLE || ampCur.kind != AMP_NONE || aiBatchCount > 0; }

// ---- oled-7.60：ESP 事件日志后台化（PSRAM 环形缓冲）----
// 关键串口行 + 播放开播/结束事件写这里，netTask 定量/定时 POST 到后台。
// 32 槽 × 168B ≈ 5.4KB，全部在 PSRAM，不占内部 RAM；满了覆盖最旧，永不无限堆积。
// 【位置铁律】必须放在 ampBusy() 之后（所有 struct 定义之后）：Arduino 自动原型
// 生成器会把所有函数原型插到「第一个函数定义」之前；这里若是第一个函数，
// AmpJob/NetSnapshot/RfGestureCfg 等类型还没定义，会连锁报 "does not name a type"。
static const int        ESP_LOG_CAP = 32;
struct EspLogItem {
  uint32_t t = 0;                 // millis() 事件时刻
  char     s[168] = {0};          // 事件文本（含 [tag] 前缀）
};
// oled-7.66：快照缓冲移到 PSRAM。原静态全局占 5.5KB 内部 SRAM，
// 挤爆 i2sMic.begin(32bit stereo) 需要的 ~11.5KB 内部 DMA 内存 → ESP_ERR_NO_MEM，
// 导致 7.60 起所有录音/采集失效（7.58 用同样的 mic 代码能录）。
static EspLogItem      *espLogSnap = nullptr;             // PSRAM，setup 里分配
static EspLogItem      *espLogRing = nullptr;             // PSRAM，setup 里分配
static volatile uint8_t espLogHead = 0, espLogTail = 0;
static portMUX_TYPE     espLogMux = portMUX_INITIALIZER_UNLOCKED;
static uint32_t         espLogLastSend = 0;               // 上次上报时刻
static const uint32_t   ESP_LOG_SEND_MS = 60000;          // 定时上报周期
static const uint8_t    ESP_LOG_SEND_N  = 12;             // 定量上报阈值
// oled-7.62 幂等：批次标识 = 启动随机 ID + 序号。POST 成功（tail 推进）才递增序号，
// 失败重发同一批时标识不变 → 服务端按标识去重，根治同一批被重复写 15 次刷屏。
static uint32_t         espLogBootId = 0;                 // setup 里 esp_random()
static uint32_t         espLogBatchNo = 0;
static char             espLogBatch[32] = "0-0";

// 写一条事件：串口照常打印（保留本地调试），同时入环形缓冲。任务上下文调用。
static void espEvent(const char *fmt, ...) {
  char buf[200];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  Serial.println(buf);
  if (!espLogRing) return;
  taskENTER_CRITICAL(&espLogMux);
  uint8_t next = (espLogHead + 1) % ESP_LOG_CAP;
  espLogRing[espLogHead].t = millis();
  strncpy(espLogRing[espLogHead].s, buf, sizeof(espLogRing[0].s) - 1);
  espLogRing[espLogHead].s[sizeof(espLogRing[0].s) - 1] = 0;
  espLogHead = next;
  if (espLogHead == espLogTail) espLogTail = (espLogTail + 1) % ESP_LOG_CAP; // 满则丢最旧
  taskEXIT_CRITICAL(&espLogMux);
}

// 待上报条数（netTask 判断定量阈值）
static uint8_t espLogPending() {
  if (!espLogRing || !espLogSnap) return 0;
  taskENTER_CRITICAL(&espLogMux);
  uint8_t n = (espLogHead - espLogTail + ESP_LOG_CAP) % ESP_LOG_CAP;
  taskEXIT_CRITICAL(&espLogMux);
  return n;
}

// 上报一次：把环形缓冲里从 tail 开始的事件打包 JSON POST。
// 由 netTask 调用。成功后推进 tail（期间新写入的保留）。
static void flushEspLog() {
  if (!espLogRing || !espLogSnap || deviceId.isEmpty() || WiFi.status() != WL_CONNECTED) return;
  taskENTER_CRITICAL(&espLogMux);
  uint8_t n = (espLogHead - espLogTail + ESP_LOG_CAP) % ESP_LOG_CAP;
  if (!n) { taskEXIT_CRITICAL(&espLogMux); return; }
  uint8_t tail = espLogTail;
  for (uint8_t i = 0; i < n; i++) {              // 拷快照：POST 期间可能有新事件写入
    espLogSnap[i].t = espLogRing[(tail + i) % ESP_LOG_CAP].t;
    strncpy(espLogSnap[i].s, espLogRing[(tail + i) % ESP_LOG_CAP].s, sizeof(espLogSnap[i].s) - 1);
    espLogSnap[i].s[sizeof(espLogSnap[i].s) - 1] = 0;
  }
  taskEXIT_CRITICAL(&espLogMux);

  // oled-7.62：本批标识（只在 tail 推进后换号，失败重发保持同一号）
  snprintf(espLogBatch, sizeof(espLogBatch), "%08x-%u",
           (unsigned)espLogBootId, (unsigned)espLogBatchNo);

  String body = "{\"deviceId\":\"" + deviceId + "\",\"batch\":\"" + espLogBatch + "\",\"events\":[";
  for (uint8_t i = 0; i < n; i++) {
    if (i) body += ',';
    body += "{\"t\":" + String((unsigned long)espLogSnap[i].t) + ",\"s\":\"";
    for (const char *p = espLogSnap[i].s; *p; p++) {   // 最小 JSON 转义
      char c = *p;
      if (c == '\\' || c == '"') { body += '\\'; body += c; }
      else if (c == '\n' || c == '\r') body += ' ';
      else if ((unsigned char)c >= 0x20) body += c;
    }
    body += "\"}";
  }
  body += "]}";

  String logResp;
  bool ok = wsCall("POST", "/api/device/esp/log", body, logResp, 8000);
  if (ok) {
    taskENTER_CRITICAL(&espLogMux);
    espLogTail = (espLogTail + n) % ESP_LOG_CAP;
    taskEXIT_CRITICAL(&espLogMux);
    espLogBatchNo++;                            // oled-7.62：仅成功才换批次号
    espLogLastSend = millis();
  }
}

static bool ampReqPush(const AmpJob &j) {
  bool ok = false;
  // 下载请求打上当前纪元戳：录音打断时 ampEpoch 自增，之前排队的旧请求
  // 和已经在下载的旧结果都会被 netTask 丢弃，不会在录完后又冒出来播。
  AmpJob job = j;
  if (job.type == AMPREQ_DOWNLOAD) job.epoch = ampEpoch;
  taskENTER_CRITICAL(&ampReqMux);
  uint8_t next = (ampReqTail + 1) % AMP_Q;
  if (next != ampReqHead) { ampReq[ampReqTail] = job; ampReqTail = next; ok = true; }
  taskEXIT_CRITICAL(&ampReqMux);
  return ok;
}

// 全链路唯一的增益级：固定倍数（后台 audioGain，1.0~32.0）。
// 唤醒环形缓冲、AI 提问、留言、唤醒诊断都调用这里，因此
// 「录下来的文件」与「喂给唤醒模型的样本」逐样本相同，没有第二套归一化。
static int16_t audioProcessSample(int16_t sample) {
  int32_t v = (int32_t)((float)sample * audioGain);
  if (v > 32767) v = 32767;
  else if (v < -32768) v = -32768;
  return (int16_t)v;
}

static bool popAmpRequest(AmpJob *out) {
  bool ok = false;
  taskENTER_CRITICAL(&ampReqMux);
  if (ampReqHead != ampReqTail) {
    *out = ampReq[ampReqHead];
    ampReqHead = (ampReqHead + 1) % AMP_Q;
    ok = true;
  }
  taskEXIT_CRITICAL(&ampReqMux);
  return ok;
}
static void ampReqClear() {
  taskENTER_CRITICAL(&ampReqMux);
  ampReqHead = ampReqTail = 0;
  taskEXIT_CRITICAL(&ampReqMux);
}
static bool ampDonePush(const AmpJob &j) {
  bool ok = false;
  taskENTER_CRITICAL(&ampDoneMux);
  uint8_t next = (ampDoneTail + 1) % AMP_Q;
  if (next != ampDoneHead) { ampDone[ampDoneTail] = j; ampDoneTail = next; ok = true; }
  taskEXIT_CRITICAL(&ampDoneMux);
  return ok;
}
static bool ampDonePop(AmpJob *out) {
  bool ok = false;
  taskENTER_CRITICAL(&ampDoneMux);
  if (ampDoneHead != ampDoneTail) {
    *out = ampDone[ampDoneHead];
    ampDoneHead = (ampDoneHead + 1) % AMP_Q;
    ok = true;
  }
  taskEXIT_CRITICAL(&ampDoneMux);
  return ok;
}
// 单色屏：实物有蓝光/白光/黄光三种。灰阶不存在，只有亮/灭两级；
// 层次靠字号 + 留白 + 反白块。这里用 U8G2 的像素翻转实现「反白」强调。
// 0=蓝 1=白 2=黄 由 NVS 保存，蓝屏/白屏/黄屏硬件本身发光色不同，固件绘制一致。
int screenColor = 0;

// ---- 人体感应熄屏 ----
// 模块 VCC 接 3V3、GND 共地、OUT 接下面这个 GPIO（NVS cfg.pir，-1 = 未接）。
// 人来时 OUT 为高电平；固件每次读到高电平都把「最后有人在」的时间刷新，
// 因此人持续在就一直亮屏，直到人走后才开始按 screenOnSec 倒计时。
int pirPin = -1;
int screenOnSec = 0;          // 服务端 SCREEN 行下发：人离开后多少秒熄屏（0 = 常亮）
volatile bool screenOff = false;
// OTA 升级期间强制常亮：升级在没人盯着时也会触发，此时屏幕已被 PIR 熄屏，
// 所有升级提示都会被 drawScreen 首行的 screenOff 拦截。升级全程置 true，
// 堵住 sleepScreen / loop 的超时熄屏，结束后复位恢复正常省电逻辑。
volatile bool otaInProgress = false;
// oled-7.66 OTA 停滞看门狗：httpUpdate 内部 writeStream 只要每 8s 有 1 字节就不超时，
// 网络断续时会永久卡在 "Updating 69%"（两台同时 OTA 抢带宽时实测）。
// 独立任务监控进度时间戳，超过 OTA_STALL_MS 无进展就 stop() socket 触发 abort 失败收尾。
static volatile uint32_t otaLastProgressAt = 0;
static WiFiClient *otaWatchClient = nullptr;
static TaskHandle_t otaWatchTaskH = nullptr;
static const uint32_t OTA_STALL_MS = 45000;
uint32_t lastPresenceAt = 0;
// 人体感应状态上报：只在 0/1 跳变时发一次心跳，后台不必等 60 秒轮询。
bool pirPresent = false;
volatile bool pirReportPending = false;

// OTA：服务端发布的版本与本地 APP_VER 不同即提示可升级
bool fwAvailable = false;
String fwVersion;
String fwNotes;
uint32_t fwSize = 0;

// 自动更新（NVS cfg.auto）：检测到新版本后自行安装，不用每次进后台点按钮。
// 默认开启：新设备 / 从未保存过该开关的设备上电即自动更新；用户可在设置页关掉。
bool autoUpdate = true;
uint32_t autoOtaAt = 0;       // 延迟执行时间点（0 = 未排队）
String otaTriedVer;           // 上次尝试的版本，失败后按 OTA_RETRY_MS 冷却重试
uint32_t otaTriedAt = 0;
static const uint32_t OTA_RETRY_MS = 30UL * 60UL * 1000UL;
// oled-7.83：「被别人占用」和「升级失败」必须分开。
// 12-09 两台机同时停在 "auto updating..." 就是这个混为一谈：服务端升级租约一次只放一台，
// 后到的请求拿到 503；旧逻辑把它记成「该版本升级失败」，进 30 分钟冷却，
// 而界面又一直显示 "auto updating..."（其实什么都没在干），看起来就是死机。
// 现在：占用 → 60 秒后自动重试，屏上给倒计时；真失败才吃 30 分钟冷却。
uint32_t otaDeferAt = 0;      // 被占用/临时失败后的重试点（0 = 无）
bool otaDeferBusy = false;    // true=别人正在升级，false=临时失败
volatile uint32_t otaBytesSeen = 0;   // 本次下载已收到的字节数（0 = 一个字节都没来）
// 最近一次上报（注册/心跳）的响应体：用于解析后台下发的远程更新标记。
String lastPostResp;

// 主从角色（NVS cfg.role / cfg.masterMac）：
// - master：常供电、保持在线，既作为普通 ESP 设备，也给下属从机做中继；
// - slave ：经所属主机访问服务端，可配合电池休眠（中继链路在后续版本接入）。
// 芯片型号决定 OTA 轨道，角色只决定通信方式，两者互不影响。
String deviceRole = "master";
String masterMac = "";        // 从机保存的所属主机 MAC（AA:BB:CC:DD:EE:FF）

// 电池休眠（仅从机、仅 C6 生效）：
// - sleepSeconds = 无操作多久进入深度睡眠，0 = 不休眠；
// - 唤醒源为已配置按键（低电平），唤醒后重新联网、经主机注册并拉取页面；
// - batPin 接电池分压点（C6 只有 GPIO0~6 是 ADC1），batDiv 为分压比。
int sleepSeconds = 0;
int batPin = -1;
int batDiv = 2;
int lastBatMv = 0;             // 最近一次电池电压（mV），状态栏与 {sys.volt} 用
uint32_t lastActivityAt = 0;
uint32_t sleepHoldUntil = 0;   // 访问后台后临时推迟休眠，避免编辑途中设备睡过去

// oled-5.5：唤醒分档
//  联网键（netSlot）：连 AP、开后台、推迟休眠 5 分钟，不执行动作；
//  普通动作键：只开射频（不连 AP），经主机中继执行动作，动作后约 2.5 秒回睡；
//  PIR：亮屏看缓存 5 秒，不开射频；
//  定时唤醒：只开射频问主机最新版本，有新版才连 AP 下载。
int netSlot = 0;               // 联网键槽位：0=不启用；1..MAX_BTN=该槽位用于进后台
#define WAKE_COLD     0        // 上电 / 复位 / 未知来源 → 连 AP 走完整流程
#define WAKE_PIR      1        // 人体感应唤醒 → 只看缓存
#define WAKE_BUTTON   2        // 按键唤醒（联网键或动作键，用 wakeSlotHit 区分）
#define WAKE_TIMER    3        // RTC 定时唤醒 → 只开射频查 OTA
uint8_t wakeReason = WAKE_COLD;
// PIR 唤醒累计次数：放在 RTC 内存里，深睡不清零。
// 用于诊断「人体感应到底有没有把芯片唤醒」——PIR 唤醒不联网，
// 只能等下一次心跳把计数带上去，后台就能看出有没有增加。
RTC_DATA_ATTR uint32_t pirWakeCount = 0;
// 深睡唤醒注册的返回值（上一次入睡时记录，重启后上报）：
// 0=OK，负值=错误码。-2 表示引脚超出可唤醒范围。
RTC_DATA_ATTR int8_t rtcSlpErrBtn = 0;
RTC_DATA_ATTR int8_t rtcSlpErrPir = 0;
// PIR 实际走哪条唤醒通道：1=EXT1（RTC IO），2=GPIO wake，3=有人在改用定时轮询。
RTC_DATA_ATTR int8_t rtcPirWakeMode = 0;
// PIR 唤醒 presence 上报去重：同一段「有人」期间只开射频上报一次（pir=1），
// 人离开（pir 变低，由定时唤醒或醒着时轮询发现）后才允许下一次上报。
// 避免人在前面晃动时每次 PIR 唤醒都开一次射频，白白耗电。
RTC_DATA_ATTR bool rtcPirReportedHigh = false;
// 唤醒原始诊断（RTC 内存，重启后上报）：复位原因 / 唤醒原因 / 两条唤醒通道的
// 原始引脚位掩码。用于判断「根本没醒」还是「醒了但掩码对不上引脚」。
RTC_DATA_ATTR int8_t  rtcResetReason = 0;
RTC_DATA_ATTR int8_t  rtcWakeCause   = 0;
RTC_DATA_ATTR uint32_t rtcGpioMask   = 0;
RTC_DATA_ATTR uint32_t rtcExt1Mask   = 0;

/* ================= oled-7.75 死亡现场留证 + 卡死自愈 =================
 * 背景（12-09 故障）：棠德 S3 在待机状态下 00:01:54 后心跳全无、且没有重启记录，
 * 后台无法判断「固件卡死」还是「断电」，只能靠人到现场看屏幕。
 *
 * 三层机制：
 *   1. BootScene：RTC_NOINIT 内存记录死前 phase / 运行时长，软复位与看门狗复位都保留；
 *      再加 NVS 三槽低频快照兜底断电（断电时 RTC 内存全丢）。
 *   2. Guard：独立任务数 loop / netTask 的拍子，两个都停 30 秒才判定卡死并重启。
 *      不用 esp_task_wdt：长阻塞（OTA / 流播放 / 采集）会被误杀，本项目吃过这个亏。
 *   3. 三态模式：normal → safe → rescue，见 MODE_* 注释。
 *
 * 死前 phase 与 prev 字段随心跳上报，后台能看到「上次停在哪个函数」。
 * ================================================================ */
#define BOOT_SCENE_MAGIC 0x50544B32u   // 'PTK2'

// 死在哪个阶段。只允许在末尾追加，已有序号会随心跳上报到后台，不能改。
enum : uint8_t {
  P_BOOT = 0, P_WIFI, P_OTA_CHECK, P_OTA_DL,
  P_HB_SEND, P_HB_PARSE, P_SPEECH_POLL, P_CONFIG_APPLY,
  P_AMP_DL, P_AMP_PLAY, P_KWS_OPEN, P_KWS_CAP, P_KWS_UPLOAD,
  P_PRESS, P_DRAW, P_IDLE, P_HANG, P_KWS_INFER, P_COUNT
};
static const char *kPhaseName[P_COUNT] = {
  "P_BOOT", "P_WIFI", "P_OTA_CHECK", "P_OTA_DL",
  "P_HB_SEND", "P_HB_PARSE", "P_SPEECH_POLL", "P_CONFIG_APPLY",
  "P_AMP_DL", "P_AMP_PLAY", "P_KWS_OPEN", "P_KWS_CAP", "P_KWS_UPLOAD",
  "P_PRESS", "P_DRAW", "P_IDLE", "P_HANG", "P_KWS_INFER"
};

// 运行模式。安全模式只是「不再主动做危险动作」，不是「功能禁用」：
// 心跳 / 屏幕 / 按键录音 / 手动播放 / 后台远程更新始终可用。
#define MODE_NORMAL 0   // 全功能，自动 OTA（只装 stable）+ 自动播放
#define MODE_SAFE   1   // 停自动 OTA、停自动播放，保留心跳与人工操作；到期自动解除
#define MODE_RESCUE 2   // 反复崩溃后只保心跳+屏幕，不再自动重启，等人工推稳定版

typedef struct {
  uint32_t magic;      // 校验；开机不成立即视为首次上电或 RTC 被清
  uint32_t seq;        // 每次启动 +1
  uint32_t uptimeMs;   // 死前已运行时长
  uint32_t phaseAt;    // 进入当前 phase 的时刻
  uint32_t hbOkAt;     // 最后一次心跳成功时刻
  uint32_t hangTotal;  // 连续自愈次数（稳定运行 30 分钟后清零）
  uint32_t heapMin;    // 心跳时记录的最低空闲堆
  uint32_t runTotalMs; // 同一上电周期内累计运行时长（C6 深睡唤醒多段累加）
  uint32_t safeLeftMs; // 本次复位前安全模式剩余时长（millis 基准重启后失效，用剩余值续算）
  uint8_t  phase;      // P_*
  uint8_t  rstPrev;    // esp_reset_reason()
  uint8_t  torn;       // 1 = 现场来自 NVS 快照（上一轮是断电，不是复位）
  uint8_t  mode;       // MODE_*
  uint8_t  escapeN;    // 安全模式第几次进入（退避指数：30min << escapeN，封顶 6h）
  uint8_t  fwLen;
  char     fw[12];
} BootScene;
RTC_NOINIT_ATTR BootScene gScene;

// Guard 拍子：两个任务各数各的，只有两个同时停住才算真卡死。
static volatile uint32_t beatLoop = 0;
static volatile uint32_t beatNet  = 0;
static volatile bool guardArmed = false;   // 深睡前解除，避免把入睡过程当卡死

uint8_t  runMode = MODE_NORMAL;
uint32_t safeModeUntil = 0;    // 0 = 不在安全模式
bool     prevValid = false;    // gScene 里有可上报的死亡现场
uint8_t  prevSendLeft = 0;     // 还要带几次 prev（只在开机后前 3 次心跳里报）
uint32_t sceneLastDecayAt = 0; // 自愈计数的健康衰减基准

// 阈值（单位 ms）。先按宽阈值上线，观测一周再收紧。
static const uint32_t GUARD_TICK_MS   = 2000;              // 检查周期
static const uint32_t HANG_REBOOT_MS  = 30000;             // 双任务同时停 30s 才重启
static const uint32_t SAFE_BASE_MS    = 30UL * 60UL * 1000UL;   // 安全模式首次 30 分钟
static const uint32_t SAFE_MAX_MS     = 6UL * 60UL * 60UL * 1000UL;  // 退避封顶 6 小时
static const uint32_t HEALTHY_DECAY_MS = 30UL * 60UL * 1000UL;  // 稳定 30 分钟清零自愈计数
static const uint32_t SCENE_NVS_MS    = 15UL * 60UL * 1000UL;   // NVS 快照间隔（断电兜底）
static const uint8_t  SAFE_AFTER_HANG = 3;   // 连续自愈 3 次进安全模式
static const uint8_t  RESCUE_AFTER_HANG = 8; // 累计 8 次进救援模式（不再自动重启）

BootScene gPrev;       // 上一次的现场快照（普通内存，用于心跳上报，别放 RTC）

// 埋点：只改两个字段，纳秒级，可在任意任务里调。数值随心跳上报。
static inline void sceneSetPhase(uint8_t p) {
  gScene.phase = p;
  gScene.phaseAt = millis();
}
#define SCENE(p) sceneSetPhase(p)

int wakeSlotHit = 0;           // 唤醒引脚对应的槽位（0 = 认不出）
bool peekMode = false;
uint32_t peekUntil = 0;
static const uint32_t PEEK_MS = 5000;      // PIR 唤醒后显示缓存的时长
// 人在场时的紧凑轮询间隔：PIR 引脚仍为高电平就说明人可能还在，
// 此时深睡只能靠定时唤醒去读引脚（电平唤醒会立刻自唤醒）。
// 30 秒一次只读引脚、不开射频，耗电远小于频繁开 WiFi。
static const uint32_t PIR_POLL_SEC = 30;
volatile int peekActionSlot = 0;            // PIR peek 期间按下动作键 → 升级执行
String peekActionGesture = "single";         // 升级执行时保留识别出的手势

uint8_t relayCh = 0;           // 主机所在 WiFi 信道（NVS 持久化）
bool radioOnly = false;        // 本次唤醒不关联 AP，仅开射频
uint32_t actionSleepAt = 0;    // 动作完成后到点回睡
static const uint32_t ACTION_SLEEP_MS = 2500;   // 动作后停留多久再睡（让人看清结果）
// 定时唤醒查 OTA 的间隔（NVS cfg.otachk，秒）。后台可配，默认 6 小时。
// 若改短（如 5 分钟），OTA 轮询会变成整机最大耗电项，设置页会给出提示。
uint32_t otaCheckSec = 6UL * 3600UL;
static const uint32_t OTA_CHECK_MIN_SEC = 300;      // 最短 5 分钟
static const uint32_t OTA_CHECK_MAX_SEC = 21600;    // 最长 6 小时
// 远程更新：后台下发的时间戳（毫秒）。比本机记录的新就强制升级一次。
// 把 "oled-6.5" 解析成可比较的数字（主*100+次）。
// 不能用字符串比较：那样会把服务端上的旧版本（如 6.3）当成「有新版」而自动降级。
static long versionNumber(const String &v) {
  int dash = v.lastIndexOf('-');
  String tail = dash >= 0 ? v.substring(dash + 1) : v;
  int dot = tail.indexOf('.');
  long major = dot > 0 ? tail.substring(0, dot).toInt() : tail.toInt();
  long minor = dot > 0 ? tail.substring(dot + 1).toInt() : 0;
  if (major < 0) major = 0;
  if (minor < 0) minor = 0;
  return major * 100 + minor;
}

static bool isNewerVersion(const String &remote, const String &local) {
  if (remote.length() == 0) return false;
  return versionNumber(remote) > versionNumber(local);
}

uint64_t fwPushSeen = 0;      // 已处理过的 fwPush 时间戳（NVS 持久化）
bool fwPushForced = false;    // 本次启动内是否收到过强制更新标记
uint32_t cfgVerApplied = 0;   // 已应用的远程配置版本（NVS cfg.cfgver）

/* ---------------- OLED ---------------- */

/**
 * 本板可用作按键 / 人体感应的 GPIO 白名单。
 *
 * ESP32-S3（16MB Flash + 8MB OPI PSRAM）上这些脚被硬件占用，配成输入会直接死机：
 * - 26~32：Flash；
 * - 33~37：OPI PSRAM（本板 PSRAM=opi，最容易误填的就是这一段）；
 * - 19/20：USB；0/3/45/46：启动脚；8/9：OLED I2C。
 * - 14~18/21/47：音频 I2S 与 433 接收预留脚（PIN_I2S_* / PIN_RF433_DATA）。
 * ESP32-C6-SuperMini 只焊接了外排针（0~18），8/9/15 为板载外设，12/13 为 USB。
 * 存进 NVS 的旧值也要过这一层，避免升级后把设备带进重启循环。
 */
static bool pinUsable(int pin) {
  if (pin < 0 || pin > 48) return false;
  // 音频与 433 是固定用途，不允许再被配置成按键或人体感应（C6 上常量为 -1，不生效）
  if (pin == PIN_I2S_MIC_BCLK || pin == PIN_I2S_MIC_WS || pin == PIN_I2S_MIC_SD ||
      pin == PIN_I2S_AMP_BCLK || pin == PIN_I2S_AMP_LRC || pin == PIN_I2S_AMP_DIN ||
      pin == PIN_RF433_DATA) {
    return false;
  }
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  // C6-SuperMini：只用已焊的外排针（0~18）。内部 21/22/23 未焊，12/13 为板载 USB，
  // 4/5/8/9/15 为启动配置脚（开机被按下会改变启动模式），均不可配为按键/感应。
  if (pin > 18) return false;
  if (pin == 4 || pin == 5 || pin == 8 || pin == 9 || pin == 12 || pin == 13 || pin == 15) return false;
  if (pin == PIN_SDA || pin == PIN_SCL) return false;
  return true;
#else
  if (pin >= 26 && pin <= 37) return false;
  if (pin == 0 || pin == 3 || pin == 19 || pin == 20 || pin == 45 || pin == 46) return false;
  if (pin == PIN_SDA || pin == PIN_SCL) return false;
  return true;
#endif
}

// 人体感应可用的引脚：按键与 I2C 之外，再避开默认按键/启动脚。
static bool pinUsableForPir(int pin) {
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  // GPIO15 是板载 LED 引脚，也参与启动配置：只允许接人体感应这类纯输入，
  // 不能配成按键；PIR 需为推挽输出，否则读数可能不稳。休眠时它不参与唤醒。
  if (pin == 15) return true;
  if (!pinUsable(pin)) return false;
  return !(pin == 0 || pin == 1 || pin == 2);
#else
  // 4~13 已接本机按键与 OLED I2C（8/9 上面已挡），人体感应脚不允许落在这段，
  // 避免和按键抢线；可用的是 14~18 / 21 / 38~42 / 47 / 48。
  return pinUsable(pin) && !(pin >= 4 && pin <= 13);
#endif
}

// 电池分压检测脚：C6 仅 GPIO0~6 属于 ADC1，且不能和按键/感应/I2C 抢线。
bool pinUsableForBat(int pin) {
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  if (pin < 0 || pin > 6) return false;
  if (pin == PIN_SDA || pin == PIN_SCL) return false;
  if (pin == pirPin) return false;
  for (int i = 0; i < btnCount; i++) if (btnPins[i] == pin) return false;
  return true;
#else
  (void)pin;
  return false;   // S3 当前不做电池休眠，不提供分压检测
#endif
}

// 西文等宽：6x10 字体一行约 21 字符。保留给系统提示（英文/数字）。
String fit(const String &s) {
  return s.length() > 21 ? s.substring(0, 21) : s;
}

// UTF-8 显示宽度（ASCII 按 6x10 的 6px，中文按 12px），用于跑马灯测宽与反白块宽度。
int utf8Width(const String &s) {
  int px = 0, i = 0;
  while (i < (int)s.length()) {
    unsigned char c = (unsigned char)s[i];
    if (c < 0x80) { px += 6; i += 1; }
    else { px += 12; i += ((c >> 4) == 0xE ? 3 : ((c >> 5) == 0x6 ? 2 : 4)); }
  }
  return px;
}

// oled-9.68：繁体字回退。wqy12 只覆盖 GB2312，繁体/粤语字（嘅 咗 冇 喺 嗰 啲 噉 攰…）
// 一个都画不出来，u8g2 还会把缺字当 0 宽吞掉，整行文字跟着左移。这里用随附的
// 12×12 点阵按字补画，字宽仍按 12px（与 utf8Width 的算法一致），换行与跑马灯不变。
static const uint8_t *tradGlyph(uint16_t cp) {
  int lo = 0, hi = TRAD_CNT - 1;
  while (lo <= hi) {
    int mid = (lo + hi) >> 1;
    uint16_t v = TRAD_CP[mid];
    if (v == cp) return &TRAD_BMP[mid * 24];
    if (v < cp) lo = mid + 1; else hi = mid - 1;
  }
  return nullptr;   // 不在回退表里：交给 wqy12 自己画
}

// 逐字绘制 UTF-8 文本：回退字用随附点阵，其余照旧交给 u8g2（wqy12 已由调用方 setFont）。
// 点阵行 11 = 基线行，所以上沿取 baseline-11。
// 注意必须用 drawXBMP（XBM：宽度按像素、每行 2 字节），drawBitmap 的 cnt 是字节数，
// 会把 12 位一行当成 96 位一行拉开，字形全散。
void drawTextCN(int x, int y, const char *s) {
  int px = x;
  u8g2.setBitmapMode(1);   // 透明：只画点亮的像素，不覆盖底下的图/反白块
  bool cnFont = true;      // 进入时调用方已 setFont(wqy12)
  while (*s) {
    uint8_t c = (uint8_t)*s;
    int n = c < 0x80 ? 1 : (c < 0xE0 ? 2 : (c < 0xF0 ? 3 : 4));
    if (n == 3) {
      uint16_t cp = (uint16_t)(((c & 0x0F) << 12) | ((s[1] & 0x3F) << 6) | (s[2] & 0x3F));
      const uint8_t *g = tradGlyph(cp);
      if (g) {
        u8g2.drawXBMP(px, y - 11, 12, 12, g);
        px += 12;
        s += 3;
        continue;
      }
    }
    // oled-9.77：ASCII 用 6x10 等宽（wqy12 西文是比例宽度，l/i/: 只有 2px 步进，会挤）。
    if (c < 0x80) {
      if (cnFont) { u8g2.setFont(u8g2_font_6x10_tf); cnFont = false; }
      char one[2] = { (char)c, 0 };
      u8g2.drawStr(px, y, one);
      px += 6;
      s += 1;
      continue;
    }
    if (!cnFont) { u8g2.setFont(u8g2_font_wqy12_t_gb2312); cnFont = true; }
    char one[5] = {0};
    for (int i = 0; i < n; i++) one[i] = s[i];
    u8g2.drawUTF8(px, y, one);
    px += u8g2.getUTF8Width(one);
    s += n;
  }
  if (!cnFont) u8g2.setFont(u8g2_font_wqy12_t_gb2312);   // 还原调用方预期的字库
  u8g2.setBitmapMode(0);
}

// 与 drawTextCN 一致的累计字宽（ASCII 按 6x10 的 6px，字库字取字库宽度，回退字按 12），用于折行判断。
static int cnWidth(const char *s) {
  int px = 0;
  while (*s) {
    uint8_t c = (uint8_t)*s;
    if (c < 0x80) { px += 6; s += 1; continue; }
    int n = c < 0xE0 ? 2 : (c < 0xF0 ? 3 : 4);
    if (n == 3) {
      uint16_t cp = (uint16_t)(((c & 0x0F) << 12) | ((s[1] & 0x3F) << 6) | (s[2] & 0x3F));
      if (tradGlyph(cp)) { px += 12; s += 3; continue; }
    }
    char one[5] = {0};
    for (int i = 0; i < n; i++) one[i] = s[i];
    px += u8g2.getUTF8Width(one);
    s += n;
  }
  return px;
}

// 跑马灯（E3/E4）：文字放得下就静止；放不下才在行带内无缝循环左滚。
// 每行独立相位 + 独立速度（标题最慢、按键提示最快），各行不同步。
// 用 u8g2 的 clip 把文字限制在本行显示带，避免滚出界压到相邻行。
// 只重绘变化的行带——不整屏 30fps，避免拖慢 I2C / 心跳 / 按键轮询。
static const float MARQUEE_SPEED[4] = { 0.45, 0.75, 1.1, 1.6 };  // 基准 15px/s 的倍率
// oled-7.93：应答正文的滚动速度。实测三档：1.6 档（24px/s ≈ 2 字/秒）明显落后
// 语音；3.2 档（48px/s ≈ 4 字/秒）字幕跑在配音前面、读着赶。取中间 2.4 档
// （36px/s ≈ 3 字/秒），40 字长句约 13 秒滚完一轮，跟读节奏基本同步。
// 这是唯一的速度旋钮：嫌快调小、嫌慢调大，改完重新编译发布即可。
static const float AI_TEXT_SPEED = 2.4f;
// 换词后在行首停多久再开始滚：给眼睛一点时间咬住第一个字。
// 否则相位从 0 起滚的瞬间开头两个字直接窜过去（用户 7.90 实测反馈）。
static const uint32_t MARQUEE_HOLD_MS = 800;
// 行速度：默认按行号分档；智能应答（voiceListMode==3）的正文行用 AI_TEXT_SPEED。
// drawScreen 与 tickMarquee 必须都走这个函数，否则「画」和「推进相位」两张皮，
// 实际速度仍由 tickMarquee 决定，改 drawScreen 等于没改。
float rowSpeed(int i) {
  if (i == 1 && voiceListMode == 3) return AI_TEXT_SPEED;
  return MARQUEE_SPEED[i < 0 ? 0 : (i > 3 ? 3 : i)];
}

void marqueeLine(const String &txt, int x, int baseline, int maxPx,
                 float phase, bool useCn) {
  // oled-9.68：上沿从 baseline-10 放到 -12，给繁体回退字（12 行高）留出头顶一行。
  // oled-9.71：首行（baseline 11，如字幕页标题）会算出 -1；setClipWindow 的坐标是
  //            无符号 8 位，-1 变 255 → 裁剪窗口失效、整行不画（标题直接消失）。夹到 0。
  int top = baseline - 12;
  if (top < 0) top = 0;
  u8g2.setClipWindow(x, top, min((int)(x + maxPx), 128), min(baseline + 3, 64));
  int w = useCn ? utf8Width(txt) : (int)txt.length() * 6;
  if (w <= maxPx) {
    if (useCn) drawTextCN(x, baseline, txt.c_str());
    else u8g2.drawStr(x, baseline, txt.c_str());
  } else {
    int gap = 18;
    int cycle = w + gap;
    int shift = (int)fmodf(phase, (float)cycle);   // 浮点相位取模，慢速行不再被截断成 0
    if (shift < 0) shift += cycle;
    if (useCn) {
      drawTextCN(x - shift, baseline, txt.c_str());
      drawTextCN(x - shift + cycle, baseline, txt.c_str());
    } else {
      u8g2.drawStr(x - shift, baseline, txt.c_str());
      u8g2.drawStr(x - shift + cycle, baseline, txt.c_str());
    }
  }
  u8g2.setMaxClipWindow();
}

// 反白强调（E4）：单色屏唯一能做的「重点」——填满亮色 + 黑字。
// abnormal=true 时，主状态行整块反白（用于异常/警告，替代红黄告警色）。
void invertBlock(int x, int y, int w, int h) {
  for (int yy = y; yy < y + h; yy++) u8g2.drawHLine(x, yy, w);
}

// 顶部状态栏（v0.5）：元素按本页 BAR 位掩码逐项绘制。
// enabled=0 时整条不画（内容区上移重排，见 drawScreen）。
// 省电/省宽：只画勾选的元素；IP 仅 WiFi 已连接显示，绝不写死示例值。
// 返回本页状态栏是否实际绘制，供 drawScreen 决定内容区起始 y。
bool drawStatusBar() {
  uint8_t sb = curStatusBar;
  if (!(sb & SB_ENABLED)) return false;
  u8g2.setFont(u8g2_font_6x10_tf);
  u8g2.setClipWindow(0, 0, 128, 12);
  int cursor = 2;
  // 页码
  if (sb & SB_PAGE) {
    char pg[12];
    snprintf(pg, sizeof(pg), "%d/%d", pageIndex, pageCount);
    u8g2.drawStr(cursor, 9, pg);
    cursor += strlen(pg) * 6 + 4;
  }
  // 时间（服务端 TIME 行下发 HH:MM；未下发时留空，不显示假时间）
  if ((sb & SB_TIME) && barTime.length()) {
    u8g2.drawStr(cursor, 9, barTime.c_str());
    cursor += barTime.length() * 6 + 4;
  }
  // 真实 station IP（未连上则为空）
  if ((sb & SB_IP) && WiFi.status() == WL_CONNECTED) {
    String ip = WiFi.localIP().toString();
    u8g2.drawStr(cursor, 9, ip.c_str());
    cursor += ip.length() * 6 + 4;
  }
  // RSSI 数值
  if ((sb & SB_RSSI) && WiFi.status() == WL_CONNECTED) {
    char rs[10];
    snprintf(rs, sizeof(rs), "%ddBm", (int)WiFi.RSSI());
    u8g2.drawStr(cursor, 9, rs);
    cursor += strlen(rs) * 6 + 4;
  }
  // 电池电量：小电池图标 + 百分比（未接检测脚时不画）
  if ((sb & SB_BATT) && batPin >= 0 && lastBatMv > 0) {
    int pct = batteryPercent();
    // 图标：10×5 外框 + 右侧正极凸点，内部按百分比填充
    u8g2.drawFrame(cursor, 4, 12, 6);
    u8g2.drawBox(cursor + 12, 6, 2, 2);
    int fill = pct * 10 / 100;
    if (fill > 0) u8g2.drawBox(cursor + 1, 5, fill, 4);
    char bs[8];
    snprintf(bs, sizeof(bs), "%d%%", pct);
    u8g2.drawStr(cursor + 16, 9, bs);
    cursor += 16 + strlen(bs) * 6 + 4;
  }
  // 电池电压：4.64V
  if ((sb & SB_VOLT) && batPin >= 0 && lastBatMv > 0) {
    char vs[10];
    snprintf(vs, sizeof(vs), "%d.%02dV", lastBatMv / 1000, (lastBatMv % 1000) / 10);
    u8g2.drawStr(cursor, 9, vs);
    cursor += strlen(vs) * 6 + 4;
  }
  // WiFi 信号格（3 条递增竖条），靠右画；有未读留言时给角标让位。
  if (sb & SB_WIFI_ICON) {
    int sx = inboxUnread > 0 ? 104 : 114;
    u8g2.drawBox(sx, 6, 2, 3);
    u8g2.drawBox(sx + 4, 4, 2, 5);
    u8g2.drawBox(sx + 8, 2, 2, 7);
  }
  // 未读语音留言角标：右上角反白小方块 + 数字（最多显示 9+）。
  if (inboxUnread > 0) {
    char ub[5];
    snprintf(ub, sizeof(ub), inboxUnread > 9 ? "9+" : "%d", inboxUnread);
    int bw = (int)strlen(ub) * 6 + 3;
    int bx = 128 - bw - 1;
    u8g2.drawBox(bx, 1, bw, 10);
    u8g2.setDrawColor(0);
    u8g2.drawStr(bx + 1, 9, ub);
    u8g2.setDrawColor(1);
  }
  u8g2.setMaxClipWindow();
  return true;
}

// 把正文里的本机 sys 变量 token 替换成实时值（服务端原样保留这些 token 下发）。
// 只在固件侧能拿到：联网状态/RSSI/人体/IP/页码。缺值替换为空串。
// 用字符串常量替换，避免临时 String::c_str() 悬垂指针。
String resolveLocalSys(String s) {
  if (s.indexOf("{sys.") < 0) return s;
  bool online = WiFi.status() == WL_CONNECTED;
  const int rssi = online ? WiFi.RSSI() : 0;
  String wifiBars = !online ? "" : (rssi > -60 ? "▇▇" : (rssi > -75 ? "▃▅" : "▁▃"));
  s.replace("{sys.online}",   online ? "已联网" : "未联网");
  s.replace("{sys.wifi}",     wifiBars.c_str());
  s.replace("{sys.rssi}",     online ? (String(rssi) + "dBm").c_str() : "");
  s.replace("{sys.present}",  pirPin >= 0 ? (pirPresent ? "有人" : "无人") : "");
  s.replace("{sys.occupied}", pirPin >= 0 ? (pirPresent ? "占用中" : "空闲") : "");
  s.replace("{sys.ip}",       online ? WiFi.localIP().toString().c_str() : "");
  s.replace("{sys.batt}",     batPin >= 0 ? (String(batteryPercent()) + "%").c_str() : "");
  s.replace("{sys.volt}",     batPin >= 0 && lastBatMv > 0
                                ? (String(lastBatMv / 1000) + "." + String((lastBatMv % 1000) / 10 < 10 ? "0" : "") + String((lastBatMv % 1000) / 10) + "V").c_str()
                                : "");
  s.replace("{sys.page}",     String(pageIndex).c_str());
  s.replace("{sys.total}",    String(pageCount).c_str());
  s.replace("{sys.pageOf}",   (String(pageIndex) + "/" + String(pageCount)).c_str());
  // oled-12.11：来电页 / 拨号页实时值（固件本地替换，服务端原样保留 token）
  s.replace("{sys.call.number}", callIncomingNumber.c_str());
  s.replace("{sys.call.name}",   callIncomingName.c_str());
  s.replace("{sys.call.input}",  (callDialBuf.length() ? callDialBuf : "_").c_str());
  s.replace("{sys.call.left}",   (callRingUntil > millis() ? String((callRingUntil - millis() + 999) / 1000) : String(0)).c_str());
  s.replace("{sys.call.status}", callDialStatus.c_str());
  return s;
}

// 绘制 128×64 1-bit 点阵（行优先，每行 16 字节，MSB 在前）。
// 图片作为整屏内容：在状态栏下方的内容区居中绘制，超出部分裁剪。
void drawImageBits(const uint8_t *bits, bool invert, int top, int contentH) {
  if (!bits) return;
  // 点阵是 128×64；内容区高度可能不足 64（有状态栏时约 52px），按比例裁掉底部。
  int rows = contentH < 64 ? contentH : 64;
  for (int y = 0; y < rows; y++) {
    for (int xb = 0; xb < 16; xb++) {
      uint8_t byte = bits[y * 16 + xb];
      if (invert) byte = ~byte;
      for (int bit = 0; bit < 8; bit++) {
        if (byte & (0x80 >> bit)) u8g2.drawPixel(xb * 8 + bit, top + y);
      }
    }
  }
}

// 主屏（v4.2）：顶栏 + 最多四行内容，四行统一 wqy12 字号、等距排列。
// - 服务端下发 ROWS| 时按「服务端合并好的行」画（隐藏标题/按键后内容自动上移）；
// - 老服务端只有 DISPLAY| 时，把 title/main/sub/keys 当四行画，兼容旧数据。
// - 异常态（按键反馈）反白第 2 行——与旧版观感一致。
// useArgs=true 时强制用传入的四行（系统提示：升级/Booting/WiFi lost），
// 不复用页面缓存 ROWS——否则正常页的 ROWS 会把 "Updating/进度%" 盖掉（v4.3 修）。
void drawScreen(const String &title, const String &main, const String &sub, const String &keys,
                bool abnormal, bool useArgs = false) {
  if (!oledOk || screenOff) return;
  u8g2.clearBuffer();
  bool hasBar = drawStatusBar();

  // 内容区：状态栏显示时从 y=12 起、每行 13px；隐藏时从 y=2 起、每行 15px。
  // 与 admin 预览 drawEspPreview 同一套坐标，所见即所得。
  int rowTop  = hasBar ? 12 : 2;
  int rowStep = hasBar ? 13 : 15;

  // 图片：作为正文背景绘制在状态栏下方（有图时正文文字仍可叠加）。
  if (curHasImage) {
    int imgTop = hasBar ? 12 : 0;
    drawImageBits(curImageBits, curImageInvert, imgTop, 64 - imgTop);
  }

  u8g2.setFont(u8g2_font_wqy12_t_gb2312);

  // 组装四行：优先 ROWS（服务端已合并 + 过滤空行），老服务端回落 DISPLAY 四段。
  String lines[4];
  String rawKeys[4]; // 「内容是否换了」的比较键：用替换 {sys.*} 之前的原文，
                     // 这样 RSSI/电量/在线状态这类每轮心跳都会变的实时值
                     // 不会把静止页面判成「换词」而把跑马灯重置回行首。
  int count = 0;
  // 异常态（toast / 升级提示）用自己的参数画，不复用页面缓存的 ROWS。
  if (!abnormal && !useArgs && scrRowCount > 0) {
    for (int i = 0; i < scrRowCount && i < 4; i++) {
      lines[i] = resolveLocalSys(scrRows[i]);
      rawKeys[i]  = scrRows[i];
      if (lines[i].length()) count = i + 1;  // 保序，空行仍占位但最后不计
    }
    //  Servers 已经过滤过空行；这里再压实一次，避免中间空行留白。
    String packed[4], keyPacked[4]; int p = 0;
    for (int i = 0; i < scrRowCount && i < 4; i++) {
      if (lines[i].length()) { packed[p] = lines[i]; keyPacked[p] = rawKeys[i]; p++; }
    }
    for (int i = 0; i < 4; i++) { lines[i] = packed[i]; rawKeys[i] = keyPacked[i]; }
    count = p;
  } else {
    String src[4] = { title, main, sub, keys };
    for (int i = 0; i < 4; i++) {
      rawKeys[i]  = src[i];
      lines[i] = resolveLocalSys(src[i]);
      if (lines[i].length()) count = i + 1;
    }
  }

  // oled-7.90：换词即从行首开始。任何一行文字变了就把该行相位归零，
  // 否则（智能应答逐句切换时最明显）新句子会从上一句已经滚到的中间位置继续滚。
  // 比较用 keys[]（原文），页面心跳重复拉同样的内容不会触发归零。
  // 7.92：归零时记下时刻，tickMarquee 据此在行首停 MARQUEE_HOLD_MS 再起滚。
  for (int i = 0; i < 4; i++) {
    if (i < count) {
      if (rawKeys[i] != lastRowKey[i]) {
        lastRowKey[i] = rawKeys[i];
        rowPhaseAt[i] = millis();
        switch (i) {
          case 0:  phaseTitle = 0; break;
          case 1:  phaseMain  = 0; break;
          case 2:  phaseSub   = 0; break;
          default: phaseKeys  = 0; break;
        }
      }
    } else if (lastRowKey[i].length()) {
      lastRowKey[i] = "";            // 该行没内容了：同步清缓存，下次出现算新词
    }
  }

  float phases[4] = { phaseTitle, phaseMain, phaseSub, phaseKeys };
  uint8_t overflow = 0;
  for (int i = 0; i < count; i++) {
    int baseline = rowTop + rowStep * (i + 1) - 2;
    // 只画在屏幕内，避免超出行带。
    if (baseline > 63) baseline = 63;
    if (utf8Width(lines[i]) > 122) overflow |= (uint8_t)(1u << i);
    if (abnormal && i == 1) {
      invertBlock(2, baseline - 11, 124, 14);
      u8g2.setDrawColor(0);
      marqueeLine(lines[i], 3, baseline, 122, phases[i], true);
      u8g2.setDrawColor(1);
    } else {
      marqueeLine(lines[i], 3, baseline, 122, phases[i], true);
    }
  }
  scrScrollRows = overflow;
  u8g2.sendBuffer();
}

// 兼容旧调用：oledShow(title,l1,l2,l3) 走同一套四行布局（无反白）。
// 系统提示（Booting / WiFi lost / Updating 等）仍用此入口，只是不显示反白块。
void oledShow(const String &title, const String &l1 = "", const String &l2 = "", const String &l3 = "") {
  // 系统提示强制用传入文案（useArgs=true），不被页面 ROWS 覆盖。
  drawScreen(title, l1, l2, l3, false, true);
}

// 按键反馈：临时占屏 2.5 秒，之后由主循环恢复常规页面。
// 控制项名称来自服务端，可能是中文，必须用 UTF-8 中文字库 + drawUTF8，
// 否则按字节渲染就是乱码。
void oledToast(const String &title, const String &name = "", const String &status = "",
               uint32_t keepMs = 2500) {
  if (!oledOk) return;
  // 按键反馈用同一套四行布局；第 2 行反白表示「这是临时反馈态」。
  // 单色屏做不到变暗，靠反白块 + 文案表达（E4）。
  drawScreen(title, name, status, "", true);
  toastUntil = millis() + keepMs;
}

void initOled() {
  Wire.begin(PIN_SDA, PIN_SCL);
  Wire.setClock(400000);
  uint8_t addr = 0;
  for (uint8_t a : {0x3C, 0x3D}) {
    Wire.beginTransmission(a);
    if (Wire.endTransmission() == 0) { addr = a; break; }
  }
  if (!addr) {
    Serial.println("OLED not found, check SDA/SCL/VCC");
    return;
  }
  u8g2.setI2CAddress(addr << 1);
  u8g2.begin();
  u8g2.setPowerSave(0);
  oledOk = true;
  Serial.printf("OLED ready at 0x%02X\n", addr);
}

/* ---------------- WiFi ---------------- */

void loadCreds() {
  // oled-7.67：显示名数组在 PSRAM 分配；失败就全程回落显示 id，不影响识别。
  if (!kwsNames) {
    kwsNames = (char (*)[KWS_WORD_NAME_MAX + 1])ps_malloc(
        (size_t)KWS_WORD_MAX * (KWS_WORD_NAME_MAX + 1));
  }
  if (!kwsActs) {
    kwsActs = (char (*)[KWS_ACT_MAX + 1])ps_malloc(
        (size_t)KWS_WORD_MAX * (KWS_ACT_MAX + 1));
  }
  prefs.begin("wifi", true);
  ssid = prefs.getString("ssid", DEFAULT_SSID);
  pass = prefs.getString("pass", DEFAULT_PASS);
  prefs.end();

  prefs.begin("cfg", true);
  serverBase = prefs.getString("base", DEFAULT_SERVER_BASE);
  screenColor = prefs.getInt("color", 0);   // E4：0=蓝 1=白 2=黄（仅记录色别，绘制三色通用）
  if (screenColor < 0 || screenColor > 2) screenColor = 0;
  recMaxSec = prefs.getInt("recsec", 30);
  if (recMaxSec != 10 && recMaxSec != 20 && recMaxSec != 30) recMaxSec = 30;
  // 音量持久化：重启先用自己的值，再按后台时间戳决定要不要接受后台值。
  ampVolume = prefs.getInt("vol", 70);
  if (ampVolume < 0 || ampVolume > 100) ampVolume = 70;
  ampVolAt = prefs.getUInt("volat", 0xFFFFFFFF);
  kwsWordsVer = prefs.getUInt("kwsv", 0);
  kwsWordCount = prefs.getUChar("kwsn", 0);
  if (kwsWordCount > KWS_WORD_MAX) kwsWordCount = 0;
  // 智能应答：恢复会话号与已播序号。sid 从上次+1 起，避免重启后与服务端旧应答撞号。
  aiSid = prefs.getUInt("aisid", 0);
  aiLastSeq = prefs.getUInt("aiseq", 0);
  controlWsLastAck = prefs.getString("wsack", "");
  for (uint8_t i = 0; i < kwsWordCount; i++) {
    String key = "kw" + String(i);
    String val = prefs.getString(key.c_str(), "");
    strncpy(kwsWords[i], val.c_str(), KWS_WORD_ID_MAX);
    kwsWords[i][KWS_WORD_ID_MAX] = '\0';
    if (kwsNames) {
      String nk = "kn" + String(i);
      String nv = prefs.getString(nk.c_str(), "");
      strncpy(kwsNames[i], nv.c_str(), KWS_WORD_NAME_MAX);
      kwsNames[i][KWS_WORD_NAME_MAX] = '\0';
    }
    if (kwsActs) {
      String ak = "ka" + String(i);
      String av = prefs.getString(ak.c_str(), "");
      strncpy(kwsActs[i], av.c_str(), KWS_ACT_MAX);
      kwsActs[i][KWS_ACT_MAX] = '\0';
    }
  }
  // oled-7.68：有词表但没有中文名 → 标记待同步，心跳守卫据此强制拉配置。
  kwsNamesMissing = false;
  if (kwsWordCount > 0) {
    kwsNamesMissing = true;
    if (kwsNames) {
      for (uint8_t i = 0; i < kwsWordCount; i++) {
        if (kwsNames[i][0]) { kwsNamesMissing = false; break; }
      }
    }
  }
  autoUpdate = prefs.getBool("auto", true);
  // oled-7.87：播放/思考期间暂停唤醒识别（默认开，后台可关）。
  kwsQuietOnPlay = prefs.getBool("kwsquiet", true);
  kwsDiagnostic = prefs.getBool("kwsdiag", false);
  // oled-9.10：音乐播放时是否常驻音乐屏（默认关：仅状态变化短暂提示）。
  musicKeepScreen = prefs.getBool("musickeep", false);
  deviceRole = prefs.getString("role", "master");
  if (deviceRole != "slave") deviceRole = "master";
  masterMac = prefs.getString("master", "");
  masterMac.trim();
  masterMac.toUpperCase();
  // 人体感应 OUT 引脚：-1 = 未接。旧的非法值（例如误填 33~37）一律忽略，
  // 否则 pinMode 会动到 PSRAM，设备开机就卡死。
  pirPin = prefs.getInt("pir", -1);
  if (!pinUsableForPir(pirPin)) {
    if (pirPin >= 0) Serial.printf("[pir] NVS 里的 GPIO%d 不可用（PSRAM/Flash/按键段），已忽略\n", pirPin);
    pirPin = -1;
  }
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  // 从机默认 60 秒休眠；主机或手动设为 0 时不休眠。
  sleepSeconds = prefs.getInt("sleep", deviceRole == "slave" ? 60 : 0);
#else
  sleepSeconds = 0;   // S3 不参与电池休眠
#endif
  if (sleepSeconds < 0 || sleepSeconds > 3600) sleepSeconds = 0;
  batPin = prefs.getInt("batpin", -1);
  if (!pinUsableForBat(batPin)) batPin = -1;
  batDiv = prefs.getInt("batdiv", 2);
  if (batDiv < 1 || batDiv > 10) batDiv = 2;
  lastBatMv = readBatteryMv();   // 开机先读一次，状态栏不必等首次心跳
  // 联网键槽位（oled-5.5）：0 = 不启用；1..8 = 按下连 AP 进后台并推迟休眠。
  netSlot = prefs.getInt("netslot", 0);
  if (netSlot < 0 || netSlot > MAX_BTN) netSlot = 0;
  // 主机所在信道：任意一次成功关联 AP 后记下来，供「只开射频」唤醒时锁定 ESP-NOW。
  relayCh = prefs.getInt("ch", 0);
  if (relayCh < 1 || relayCh > 13) relayCh = 0;
  // OTA 定时查询间隔（秒）：后台可配，越界回落到默认 6 小时。
  otaCheckSec = prefs.getUInt("otachk", 6UL * 3600UL);
  if (otaCheckSec < OTA_CHECK_MIN_SEC || otaCheckSec > OTA_CHECK_MAX_SEC) otaCheckSec = 6UL * 3600UL;
  // 远程更新：已处理过的下发时间戳，重启后不重复触发。
  fwPushSeen = prefs.getULong64("fwpush", 0);
  // 远程配置：已应用到的服务端配置版本，0 表示从未应用过。
  cfgVerApplied = prefs.getUInt("cfgver", 0);
  prefs.end();
  if (serverBase.isEmpty()) serverBase = DEFAULT_SERVER_BASE;

  // 按键槽位 → GPIO 映射（设备设置页维护）。首次上电沿用默认 4/5/6。
  prefs.begin("btns", true);
  int savedCount = prefs.getInt("n", -1);
  if (savedCount < 0) savedCount = sizeof(DEFAULT_BTN_PINS) / sizeof(DEFAULT_BTN_PINS[0]);
  if (savedCount > MAX_BTN) savedCount = MAX_BTN;
  btnCount = savedCount;
  for (int i = 0; i < MAX_BTN; i++) {
    int fallback = i < (int)(sizeof(DEFAULT_BTN_PINS) / sizeof(DEFAULT_BTN_PINS[0])) ? DEFAULT_BTN_PINS[i] : -1;
    String key = "p" + String(i + 1);
    btnPins[i] = prefs.getInt(key.c_str(), fallback);
    if (!pinUsable(btnPins[i])) btnPins[i] = -1;
  }
  prefs.end();

  // 联网键必须指向一个已启用的槽位，否则视为不启用。
  if (netSlot > 0 && (netSlot > btnCount || btnPins[netSlot - 1] < 0)) netSlot = 0;

  Serial.printf("credssid=%s pass=%s\n", ssid.c_str(), pass.isEmpty() ? "(empty)" : "***");
  Serial.printf("serverBase=%s\n", serverBase.c_str());
  Serial.printf("buttons=%d", btnCount);
  for (int i = 0; i < btnCount; i++) Serial.printf(" %d:GPIO%d", i + 1, btnPins[i]);
  Serial.printf(" netslot=%d ch=%d", netSlot, relayCh);
  Serial.println();
}

// 关联成功后把当前 AP 信道记进 NVS：从机后续不连 AP 时靠它锁定 ESP-NOW 信道。
void rememberChannel() {
  int ch = WiFi.channel();
  if (ch < 1 || ch > 13 || ch == relayCh) return;
  relayCh = (uint8_t)ch;
  prefs.begin("cfg", false);
  prefs.putInt("ch", ch);
  prefs.end();
  Serial.printf("[wifi] channel saved: %d\n", ch);
}

bool connectSTA(uint32_t timeoutMs) {
  SCENE(P_WIFI);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(ssid.c_str(), pass.c_str());
  uint32_t t0 = millis();
  uint32_t drawn = 0;
  while (millis() - t0 < timeoutMs) {
    if (WiFi.status() == WL_CONNECTED) {
      rememberChannel();
      return true;
    }
    if (millis() - drawn > 1000) {
      drawn = millis();
      oledShow("WiFi connecting", ssid, String("waited ") + (int)((millis() - t0) / 1000) + "s");
    }
    delay(50);
  }
  bool ok = WiFi.status() == WL_CONNECTED;
  if (ok) rememberChannel();
  return ok;
}

/* ---------------- ESP-NOW 主从中继 ----------------
 * 从机不直接访问服务端：注册/心跳/页面/按键都经 ESP-NOW 发给所属主机，
 * 主机代为 HTTP 转发并把回包分片送回。固件下载体积太大，仍由从机直连
 * WiFi 下载（仅 OTA 例外），避免多 MB 数据在 ESP-NOW 上分片。
 * 帧格式：11 字节头 + data[<=188]，请求与响应都按 seq 分片，按 total 收齐。
 */
#define RELAY_MAGIC       0x50
#define RELAY_REQ         1
#define RELAY_RESP        2
#define RELAY_CHUNK       188
#define RELAY_BUF         8192
#define RELAY_TIMEOUT_MS  4000

typedef struct __attribute__((packed)) {
  uint8_t magic;
  uint8_t type;      // RELAY_REQ / RELAY_RESP
  uint16_t id;       // 请求序号，响应原样带回
  uint8_t method;    // 0=GET 1=POST
  uint8_t status;    // 响应：1 = HTTP 200
  uint16_t total;    // 整个载荷字节数
  uint16_t seq;      // 本片起始偏移
  uint8_t len;
  uint8_t data[RELAY_CHUNK];
} RelayPacket;

bool relayReady = false;
bool haveMasterMac = false;
uint8_t relayMasterMac[6] = {0, 0, 0, 0, 0, 0};
uint16_t relaySeq = 0;

// 从机侧：等待中的响应
// oled-7.76：主机只用 relayReq.buf、从机只用 relayRxBuf，而 role 只在 loadCreds
// 时从 NVS 读、运行期不变 —— 两份 8KB 缓冲永远只有一份在用。改成按角色只分配
// 一份（PSRAM），省 8KB 内部 SRAM。分配失败回落内部堆。
uint8_t *relayRxBuf = nullptr;        // 从机专用
uint16_t relayRxId = 0, relayRxTotal = 0, relayRxGot = 0;
volatile bool relayRespDone = false;
volatile bool relayRespOk = false;

// 主机侧：当前从机请求（一次处理一个，足够本场景）
struct RelayReq {
  uint8_t mac[6];
  uint16_t id;
  uint8_t method;
  uint16_t total;
  uint16_t got;
  uint32_t at;
  uint8_t *buf;                       // 主机专用，按角色分配
};
RelayReq relayReq;
volatile bool relayReqComplete = false;

/** 按角色分配转发缓冲；幂等，可在 role 变化后重调。 */
static void relayBufInit() {
  uint8_t **slot = (deviceRole == "slave") ? &relayRxBuf : &relayReq.buf;
  if (*slot) return;
  uint8_t *p = (uint8_t *)ps_malloc(RELAY_BUF);
  if (!p) p = (uint8_t *)malloc(RELAY_BUF);
  *slot = p;
  if (!p) Serial.println("[relay] buf alloc failed");
}

bool parseMac(const String &text, uint8_t out[6]) {
  unsigned v[6];
  if (sscanf(text.c_str(), "%x:%x:%x:%x:%x:%x",
             &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) != 6) return false;
  for (int i = 0; i < 6; i++) {
    if (v[i] > 0xFF) return false;
    out[i] = (uint8_t)v[i];
  }
  return true;
}

// ESP-NOW 的工作信道：已关联 AP 时以 AP 信道为准，否则用 NVS 里记下的主机信道。
// 未关联时 WiFi.channel() 返回 0，直接拿来当 peer 信道会让帧发不出去。
uint8_t relayChannel() {
  int ch = WiFi.channel();
  if (ch >= 1 && ch <= 13) return (uint8_t)ch;
  return relayCh;
}

void relayAddPeer(const uint8_t *mac) {
  if (esp_now_is_peer_exist(mac)) return;
  esp_now_peer_info_t peer = {};
  memcpy(peer.peer_addr, mac, 6);
  peer.channel = relayChannel();
  peer.encrypt = false;
  esp_now_add_peer(&peer);
}

// 把载荷按片发出；total=0 也会发一个空片，让对端知道「成功但无内容」。
void relaySend(const uint8_t *mac, uint8_t type, uint16_t id, uint8_t method,
               uint8_t status, const uint8_t *data, uint16_t total) {
  uint16_t off = 0;
  do {
    RelayPacket pkt;
    memset(&pkt, 0, sizeof(pkt));
    pkt.magic = RELAY_MAGIC;
    pkt.type = type;
    pkt.id = id;
    pkt.method = method;
    pkt.status = status;
    pkt.total = total;
    pkt.seq = off;
    uint16_t n = total - off;
    if (n > RELAY_CHUNK) n = RELAY_CHUNK;
    pkt.len = (uint8_t)n;
    if (n) memcpy(pkt.data, data + off, n);
    esp_now_send(mac, (const uint8_t *)&pkt, offsetof(RelayPacket, data) + n);
    off += n;
    delay(10);   // 让对端回调来得及取走
  } while (off < total);
}

void onRelayRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  if (len < (int)offsetof(RelayPacket, data)) return;
  const uint8_t *mac = info->src_addr;
  RelayPacket pkt;
  memcpy(&pkt, data, len < (int)sizeof(pkt) ? len : (int)sizeof(pkt));
  if (pkt.magic != RELAY_MAGIC || pkt.len > RELAY_CHUNK) return;
  if (pkt.seq + pkt.len > RELAY_BUF) return;

  if (pkt.type == RELAY_REQ && deviceRole == "master") {
    if (!relayReq.buf) return;        // 缓冲没分配到，丢弃（下轮心跳会重建）
    if (pkt.seq == 0) {
      memcpy(relayReq.mac, mac, 6);
      relayReq.id = pkt.id;
      relayReq.method = pkt.method;
      relayReq.total = pkt.total;
      relayReq.got = 0;
      relayReq.at = millis();
    } else if (relayReq.id != pkt.id || memcmp(relayReq.mac, mac, 6) != 0) {
      return;   // 不是当前请求的后续片，丢弃
    }
    memcpy(relayReq.buf + pkt.seq, pkt.data, pkt.len);
    if (pkt.seq + pkt.len > relayReq.got) relayReq.got = pkt.seq + pkt.len;
    if (relayReq.total <= RELAY_BUF - 1 && relayReq.got >= relayReq.total) {
      relayReq.buf[relayReq.total] = 0;
      relayReqComplete = true;
    }
    return;
  }

  if (pkt.type == RELAY_RESP && deviceRole == "slave") {
    if (!relayRxBuf) return;
    if (pkt.id != relayRxId) return;
    if (memcmp(mac, relayMasterMac, 6) != 0) return;
    memcpy(relayRxBuf + pkt.seq, pkt.data, pkt.len);
    if (pkt.seq + pkt.len > relayRxGot) relayRxGot = pkt.seq + pkt.len;
    relayRxTotal = pkt.total;
    if (relayRxTotal <= RELAY_BUF - 1 && relayRxGot >= relayRxTotal) {
      relayRxBuf[relayRxTotal] = 0;
      relayRespOk = (pkt.status == 1);
      relayRespDone = true;
    }
  }
}

// 从机：发一个请求并等回包。成功返回 true（HTTP 200）。
bool relayRequest(uint8_t method, const String &payload, String &out, bool needBody) {
  if (!relayReady || !haveMasterMac || !relayRxBuf || payload.length() > RELAY_BUF - 1) return false;
  relayRespDone = false;
  relayRespOk = false;
  relayRxGot = 0;
  relayRxTotal = 0;
  uint16_t id = ++relaySeq;
  relayRxId = id;
  relaySend(relayMasterMac, RELAY_REQ, id, method, 0,
            (const uint8_t *)payload.c_str(), payload.length());
  uint32_t t0 = millis();
  while (!relayRespDone && millis() - t0 < RELAY_TIMEOUT_MS) delay(10);
  if (!relayRespDone) return false;
  if (needBody) out = String((const char *)relayRxBuf);
  return relayRespOk;
}

// 主机：在 netTask 里同步转发从机请求（不能在 WiFi 回调里做 HTTP）。
bool relayHttpGet(const String &path, String &out) {
  return wsCall("GET", path, String(), out, 6000);
}

bool relayHttpPost(const String &path, const String &body, String &out) {
  return wsCall("POST", path, body, out, 6000);
}

void processRelayRequests() {
  if (deviceRole != "master" || !relayReady || !relayReqComplete || !relayReq.buf) return;
  uint8_t mac[6];
  memcpy(mac, relayReq.mac, 6);
  uint16_t id = relayReq.id;
  uint8_t method = relayReq.method;
  String payload((const char *)relayReq.buf);
  relayReqComplete = false;

  int nl = payload.indexOf('\n');
  String path = nl < 0 ? payload : payload.substring(0, nl);
  String body = nl < 0 ? String() : payload.substring(nl + 1);
  String resp;
  bool ok = method == 1 ? relayHttpPost(path, body, resp) : relayHttpGet(path, resp);
  if (resp.length() > RELAY_BUF - 1) resp = resp.substring(0, RELAY_BUF - 1);
  relayAddPeer(mac);
  relaySend(mac, RELAY_RESP, id, method, ok ? 1 : 0,
            (const uint8_t *)resp.c_str(), resp.length());
  Serial.printf("[relay] %s %s -> %s %uB %lums\n", ok ? "ok" : "fail", path.c_str(),
                ok ? "200" : "ERR", (unsigned)resp.length(),
                (unsigned long)(millis() - relayReq.at));
}

void initRelay() {
  if (relayReady) return;
  if (esp_now_init() != ESP_OK) {
    Serial.println("[relay] esp_now_init failed");
    return;
  }
  esp_now_register_recv_cb(onRelayRecv);
  if (deviceRole == "slave") {
    if (!parseMac(masterMac, relayMasterMac)) {
      Serial.println("[relay] 从机未配置有效的主机 MAC，暂按直连运行");
      return;
    }
    relayAddPeer(relayMasterMac);
    haveMasterMac = true;
    Serial.printf("[relay] slave -> master %s ch=%d\n", masterMac.c_str(), relayChannel());
  } else {
    Serial.printf("[relay] master listen ch=%d mac=%s\n", relayChannel(), WiFi.macAddress().c_str());
  }
  relayReady = true;
}

/**
 * 只开射频，不关联 AP（不握手、不 DHCP、无 IP）。
 * ESP-NOW 只需要「射频启动 + 与主机同信道 + 有 peer」，不需要连路由器。
 * 信道优先用 NVS 里记下的主机信道；从未连过网时扫一次 AP 找到 SSID 对应信道。
 */
bool startRadioOnly() {
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  uint8_t ch = relayCh;
  if (ch < 1 || ch > 13) {
    int n = WiFi.scanNetworks(false, false);
    for (int i = 0; i < n; i++) {
      if (WiFi.SSID(i) == ssid) { ch = (uint8_t)WiFi.channel(i); break; }
    }
    WiFi.scanDelete();
    if (ch >= 1 && ch <= 13) {
      relayCh = ch;
      prefs.begin("cfg", false);
      prefs.putInt("ch", ch);
      prefs.end();
    }
  }
  if (ch < 1 || ch > 13) {
    Serial.println("[radio] 不知道主机信道，无法只开射频");
    return false;
  }
  esp_wifi_set_channel(ch, WIFI_SECOND_CHAN_NONE);
  Serial.printf("[radio] radio-only on ch=%d\n", ch);
  initRelay();
  radioOnly = true;
  return relayReady;
}

/* ---------------- pscreen_server 上报 ---------------- */

// oled-12.07：所有控制信令经控制 WS 请求/响应（无 HTTP 轮询/兜底）。
// 任意任务可调用；wsTask 独占 WS 的 send/loop，调用者等 resp（由 wsTask 回调写入）。
static void jsonEscapeAppend(String &out, const String &s) {
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '"' || c == '\\') { out += '\\'; out += c; }
    else if (c == '\n') out += "\\n";
    else if (c == '\r') out += "\\r";
    else if (c == '\t') out += "\\t";
    else if ((unsigned char)c >= 0x20) out += c;
  }
}

static bool wsCall(const char *method, const String &path, const String &body, String &out, uint32_t timeoutMs) {
  if (!wsCallMux || !wsTaskH) return false;
  if (deviceRole == "slave") return false;   // 从机请求经主机 ESP-NOW 中继，由主机走 WS
  if (xSemaphoreTake(wsCallMux, pdMS_TO_TICKS(timeoutMs + 1000)) != pdTRUE) return false;
  bool ok = false;
  if (controlWsConnected) {
    wsRespReady = false;
    wsReqMethod = method;
    wsReqPath = path;
    wsReqBody = body;
    wsReqId = ++wsReqSeq;
    wsReqPending = true;
    uint32_t t0 = millis();
    while (millis() - t0 < timeoutMs) {
      if (wsRespReady && wsRespId == wsReqId) {
        int st = wsRespStatus;
        if (st == 200) { out = wsRespBody; ok = true; }
        else espEvent("[ws-req] %s status=%d", path.c_str(), st);
        break;
      }
      if (!controlWsConnected) break;
      vTaskDelay(pdMS_TO_TICKS(4));
    }
    if (!ok && millis() - t0 >= timeoutMs) espEvent("[ws-req] timeout %s", path.c_str());
  }
  // 等 wsTask 结束本次请求再释放，避免下一请求与旧发送交叠
  uint32_t w0 = millis();
  while (wsReqInflight && millis() - w0 < 60) vTaskDelay(pdMS_TO_TICKS(2));
  wsReqPending = false;
  wsReqInflight = false;
  wsRespReady = false;
  xSemaphoreGive(wsCallMux);
  return ok;
}

bool postJson(const String &path, const String &body) {
  // 从机：注册/心跳经所属主机转发（主机在 netTask 里替它走 WS）。
  if (deviceRole == "slave" && relayReady) {
    String resp;
    bool ok = relayRequest(1, path + "\n" + body, resp, true);
    bool pass = ok && resp.indexOf("\"code\":0") >= 0;
    if (pass) lastPostResp = resp;   // 供远程更新标记解析
    Serial.print("[srv] ");
    Serial.print(path);
    Serial.println(pass ? " -> relay ok" : " -> relay fail");
    return pass;
  }
  String resp;
  // 无 HTTP 兜底：控制 WS 未连接直接失败，等待重连后由调用方重试。
  bool ok = wsCall("POST", path, body, resp, WS_CALL_TIMEOUT_MS) && resp.indexOf("\"code\":0") >= 0;
  if (ok) lastPostResp = resp;   // 供远程更新标记解析
  Serial.print("[srv] ");
  Serial.print(path);
  Serial.print(" -> WS ");
  Serial.println(ok ? "ok" : "fail");
  return ok;
}

bool getText(const String &path, String &out) {
  // 从机：页面/固件版本查询经主机转发，主机返回原始响应体。
  if (deviceRole == "slave" && relayReady) {
    return relayRequest(0, path, out, true);
  }
  return wsCall("GET", path, String(), out, WS_CALL_TIMEOUT_MS);
}

void buildDeviceId() {
  String mac = WiFi.macAddress();  // 30:30:F9:6C:D0:3C
  mac.replace(":", "");
  mac.toLowerCase();
  // oled-7.75：射频还没起来时 macAddress() 可能返回空串，直接拼会得到 "esp32s3-"，
  // 这个假 ID 一旦被当成有效值上报/查版本，后台灰度过滤就会认错设备。
  if (mac.length() < 12) return;
  deviceId = String(CHIP_TAG) + "-" + mac;
}

int readBatteryMv() {
  if (batPin < 0) return 0;
  // analogReadMilliVolts 已做校准，返回分压点电压；乘分压比得到电池电压。
  lastBatMv = (int)(analogReadMilliVolts(batPin) * (uint32_t)batDiv);
  return lastBatMv;
}

// 电量百分比：3×AA 空载 4.8V / 欠压 3.6V 之间线性映射；未接检测脚返回 -1。
int batteryPercent() {
  if (batPin < 0 || lastBatMv <= 0) return -1;
  int pct = (lastBatMv - 3600) * 100 / 1200;
  if (pct < 0) pct = 0;
  if (pct > 100) pct = 100;
  return pct;
}

// 433 串口累计收到的字节数（诊断用，随心跳上报）。
static volatile uint32_t rfByteCount = 0;

/** 任务剩余栈（字节，越小越紧张）。句柄为空（任务没创建）返回 0。 */
static uint32_t stkFree(TaskHandle_t h) {
  return h ? (uint32_t)uxTaskGetStackHighWaterMark(h) : 0;
}

void reportToServer(bool isRegister) {
  if (deviceId.isEmpty()) buildDeviceId();
  SCENE(P_HB_SEND);
  String body = "{\"deviceId\":\"" + deviceId + "\"";
  if (isRegister) {
    body += ",\"name\":\"" + String(DEVICE_NAME) + "\",\"platform\":\"esp32\",\"model\":\"" + String(CHIP_MODEL) + "\"";
  }
  body += ",\"appVersion\":\"" + String(APP_VER) + "\"";
  // OTA 轨道：后台据此下发对应芯片的发布版本号，避免 S3/C6 互相装错固件。
  body += ",\"target\":\"" + String(CHIP_TAG) + "\"";
  body += ",\"role\":\"" + deviceRole + "\"";
  if (deviceRole == "slave") body += ",\"masterMac\":\"" + masterMac + "\"";
  // 定时唤醒间隔：后台用它推算「预计唤醒时间」，深睡设备不再笼统显示离线。
  if (deviceRole == "slave") body += ",\"sleepSec\":" + String(otaCheckSec);
  // 只在真正关联 AP 时上报信号强度；只开射频时 RSSI 无意义。
  if (WiFi.status() == WL_CONNECTED) body += ",\"rssi\":" + String(WiFi.RSSI());
  // 人体感应状态（1=有人 / 0=无人）：未接感应时不上报，后台保持「未知」。
  if (pirPin >= 0) body += ",\"pir\":" + String(pirPresent ? 1 : 0);
  // 电池电压：未接检测脚时不上报。
  if (batPin >= 0) body += ",\"batteryMv\":" + String(readBatteryMv());
  // 上报本机槽位→GPIO 映射：后台据此显示实际引脚，并提示未映射的槽位。
  body += ",\"espButtons\":[";
  bool firstBtn = true;
  for (int i = 0; i < btnCount; i++) {
    if (btnPins[i] < 0) continue;
    if (!firstBtn) body += ",";
    body += "{\"slot\":" + String(i + 1) + ",\"pin\":" + String(btnPins[i]) + "}";
    firstBtn = false;
  }
  body += "]";
  // 远程配置：本机已应用版本 + 当前实际值，后台据此对照并编辑「期望配置」。
  body += ",\"cfgVer\":" + String(cfgVerApplied);
  // oled-7.75 当前运行模式：0=正常 1=安全 2=救援。后台据此显示并给出「清除安全模式」。
  // oled-8.01：本机当前实际软件音量（0=静音），与后台下发的配置值 vol 区分。
  // 服务端存成 espVolNow，供语音问「现在音量多少」时注入模型上下文；本地 vol_set 后下一轮心跳即刷新。
  body += ",\"volNow\":" + String(ampVolume);
  // oled-8.14：已应用的后台音量时间戳（秒）+ 本地是否改过。后台据此决定
  // 「设备为准」还是「后台为准」——volLocal=1 且时间戳一致时后台跟随设备值。
  body += ",\"volAt\":" + String(ampVolAt == 0xFFFFFFFF ? 0 : ampVolAt);
  body += ",\"volLocal\":" + String(ampVolLocal ? 1 : 0);
  body += ",\"runMode\":" + String((int)runMode);
  // 当前连续自愈次数：后台用来判断「这台设备最近是不是一直在崩」。
  body += ",\"hangCount\":" + String((unsigned long)gScene.hangTotal);
  // 唤醒诊断：本次唤醒来源 + PIR 唤醒累计次数（RTC 内存，深睡不清零）。
  static const char *wakeTag[] = {"cold", "pir", "button", "timer"};
  body += ",\"wake\":\"" + String(wakeTag[wakeReason <= 3 ? wakeReason : 0]) + "\"";
  body += ",\"pirWakes\":" + String(pirWakeCount);
  // 人体感应当前电平：用来区分「传感器没信号」和「能醒但没点亮屏幕」。
  body += ",\"pirLevel\":" + String(pirPin >= 0 ? (digitalRead(pirPin) == HIGH ? 1 : 0) : -1);
  // 上一次入睡时唤醒注册的返回值，排查 PIR 为什么唤不醒。
  body += ",\"slpErr\":{\"btn\":" + String((int)rtcSlpErrBtn) + ",\"pir\":" + String((int)rtcSlpErrPir) + "}";
  body += ",\"pirMode\":" + String((int)rtcPirWakeMode);
  // 唤醒原始诊断：复位原因 / 唤醒原因 / 两条通道的引脚掩码（十进制位掩码）。
  // 例：rst=4(deep sleep 退出) cause=7(GPIO) gpio=64(GPIO6) ext1=0
  body += ",\"diag\":{\"rst\":" + String((int)rtcResetReason) +
          ",\"cause\":" + String((int)rtcWakeCause) +
          ",\"gpio\":" + String((unsigned long)rtcGpioMask) +
          ",\"ext1\":" + String((unsigned long)rtcExt1Mask) + "}";
  // 433 串口累计字节数：用来判断接收板到底有没有往 GPIO21 吐数据。
  body += ",\"rfBytes\":" + String((unsigned long)rfByteCount);
  // 播放诊断（oled-7.48）：定位「播一小节/快/卡顿」。rate/ch 是 I2S 实际配置，
  // frames/bytes/pcmBytes/underrun 是最近一次播放累计，eofReason 是下载结束原因。
  body += ",\"playDiag\":{\"rate\":" + String((unsigned long)streamRate) +
          ",\"ch\":" + String((unsigned)streamCh) +
          ",\"frames\":" + String((unsigned long)diagDecodedFrames) +
          ",\"dl\":" + String((unsigned long)diagDownloadBytes) +
          ",\"pcm\":" + String((unsigned long)diagPcmBytes) +
          ",\"underrun\":" + String((unsigned long)diagUnderrun) +
          ",\"eof\":" + String((unsigned)diagEofReason) +
          ",\"i2s\":" + String((long)diagI2sBegin) +
          ",\"pf\":" + String((unsigned long)diagPlayFrames) +
          ",\"pms\":" + String((unsigned long)(diagPlayStartMs ? (millis() - diagPlayStartMs) : 0)) +
          ",\"gap\":" + String((unsigned long)diagMaxWriteGapMs) +
          ",\"slow\":" + String((unsigned long)diagSlowWrites) +
          // oled-7.52 起播窗口 / 播完总账（只读探针）
          ",\"wf\":" + String((unsigned long)diagWinFrames) +
          ",\"wms\":" + String((unsigned long)diagWinMs) +
          ",\"wu\":" + String((unsigned long)diagWinUnderrun) +
          ",\"ef\":" + String((unsigned long)diagEndFrames) +
          ",\"ems\":" + String((unsigned long)diagEndMs) +
          ",\"eu\":" + String((unsigned long)diagEndUnderrun) + "}";
  // oled-7.76 内存水位：内部 SRAM 待机只剩 ~19KB，所有 NO_MEM / 播放断流都源于此。
  // 心跳直接上报当前堆、历史最低堆、PSRAM 空闲和各任务剩余栈（字节，越小越紧），
  // 后台看数字就能判断该缩哪个栈、该把哪块搬 PSRAM，不用再靠猜。
  body += ",\"mem\":{\"heap\":" + String((unsigned long)ESP.getFreeHeap()) +
          ",\"min\":" + String((unsigned long)ESP.getMinFreeHeap()) +
          ",\"ps\":" + String((unsigned long)ESP.getFreePsram()) +
          ",\"stk\":{\"net\":" + String((unsigned long)stkFree(netTaskH)) +
          ",\"stream\":" + String((unsigned long)stkFree(streamTaskH)) +
          ",\"i2s\":" + String((unsigned long)stkFree(ampI2sTaskH)) +
          ",\"ota\":" + String((unsigned long)stkFree(otaWatchTaskH)) +
          ",\"loop\":" + String((unsigned long)gLoopStackFree) + "}}";
  // oled-9.69：VADNet 模型自检状态（后台设备卡片红标「VADNet 不可用」）。
  body += ",\"vad\":" + srVadJson();
  body += ",\"cfgNow\":{\"role\":\"" + deviceRole + "\",\"master\":\"" + masterMac + "\"";
  body += ",\"auto\":" + String(autoUpdate ? 1 : 0);
  body += ",\"sleep\":" + String(sleepSeconds);
  body += ",\"otachk\":" + String(otaCheckSec);
  body += ",\"recsec\":" + String(recMaxSec);
  body += ",\"musickeep\":" + String(musicKeepScreen ? 1 : 0);
  body += ",\"pir\":" + String(pirPin);
  body += ",\"net\":" + String(netSlot);
  body += ",\"batpin\":" + String(batPin);
  body += ",\"batdiv\":" + String(batDiv);
  body += ",\"pins\":[";
  for (int i = 0; i < btnCount; i++) {
    if (i) body += ",";
    body += String(btnPins[i]);
  }
  body += "]}";
  // oled-7.75：上次死亡现场（只在开机后前 3 次心跳带，之后为空串）。
  // 后台据此显示「上次 7.70 停在 P_HB_PARSE，运行 5 分 12 秒」。
  body += scenePrevJson();
  if (WiFi.status() == WL_CONNECTED) body += ",\"ip\":\"" + WiFi.localIP().toString() + "\"}";
  else body += "}";
  srvOk = postJson(isRegister ? "/api/device/register" : "/api/device/heartbeat", body);
}

/* ---------------- HA 控制 ---------------- */

// 从服务端拉取已放行的控制项（button|name|entityId|action|id），缓存按钮名称供屏幕提示用
// 按分隔符 | 取第 n 段（0 起）。文本里 | 已被服务端清洗掉，直接 split 即可。
String fieldAt(const String &line, int n) {
  int start = 0, idx = 0;
  while (idx < n) {
    int p = line.indexOf('|', start);
    if (p < 0) return "";
    start = p + 1; idx++;
  }
  int end = line.indexOf('|', start);
  return line.substring(start, end < 0 ? line.length() : end);
}

// base64 字符 → 6bit 值；非 base64 字符返回 -1。
int b64val(char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

// 把 base64 字符串解到 out[outLen]；返回写入字节数，输入非法返回 0。
// 用于 IMG 行的 128×64 1-bit 点阵（1024 字节 → base64 约 1368 字符）。
size_t base64Decode(const String &src, uint8_t *out, size_t outLen) {
  size_t o = 0;
  int buf = 0, bits = 0;
  for (int i = 0; i < src.length(); i++) {
    char c = src.charAt(i);
    if (c == '=') break;
    int v = b64val(c);
    if (v < 0) continue;              // 跳过换行/空白等
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (o >= outLen) return o;      // 超长保护
      out[o++] = (uint8_t)((buf >> bits) & 0xFF);
    }
  }
  return o;
}

/**
 * 拉取某页的显示与按键，解析进快照（不碰共享全局变量）。
 * 返回 true 表示本次 HTTP 成功；失败时快照保持 invalid，调用方不会覆盖旧内容。
 */
bool fetchActionsInto(int page, NetSnapshot &snap, const char *special = nullptr) {
  snap.hasDisplay = false;
  snap.pageCount = 1;
  snap.pageIndex = 1;
  snap.currentPage = page;
  snap.requestedPage = page;
  snap.pageLoop = true;
  snap.idleSeconds = 0;
  snap.screenOnSec = 0;
  snap.statusBar = SB_DEFAULT;
  snap.hasImage = false;
  snap.imageInvert = false;
  for (int i = 0; i < 1024; i++) snap.imageBits[i] = 0;
  for (int i = 0; i <= MAX_BTN; i++) {
    snap.label[i] = ""; snap.name[i] = ""; snap.action[i] = "";
    snap.gSingle[i] = false; snap.gDouble[i] = false; snap.gLong[i] = false;
    snap.gSingleAct[i] = ""; snap.gDoubleAct[i] = ""; snap.gLongAct[i] = "";
  }
  snap.rfGestureCount = 0;
  if (WiFi.status() != WL_CONNECTED) return false;
  if (deviceId.isEmpty()) buildDeviceId();
  String text;
  String url = "/api/device/esp/actions?format=text&deviceId=" + deviceId;
  if (special && special[0]) url += "&special=" + String(special);
  else url += "&page=" + String(page);
  if (!getText(url, text)) return false;
  int start = 0;
  bool gotDisplay = false;
  while (start < (int)text.length()) {
    int end = text.indexOf('\n', start);
    if (end < 0) end = text.length();
    String line = text.substring(start, end);
    line.trim();
    start = end + 1;
    if (!line.length()) continue;

    // 分页：PAGE|当前页|总页数|循环(0/1)|空闲秒（后两段旧服务端可能没有）
    if (line.startsWith("PAGE|")) {
      int cur = fieldAt(line, 1).toInt();
      int tot = fieldAt(line, 2).toInt();
      String loopText = fieldAt(line, 3);
      String idleText = fieldAt(line, 4);
      if (tot < 1) tot = 1;
      if (cur < 1) cur = 1;
      if (cur > tot) cur = tot;
      snap.pageCount = special && special[0] ? 1 : tot;
      snap.pageIndex = special && special[0] ? 0 : cur;
      snap.currentPage = special && special[0] ? 0 : cur;  // 服务端会按实际页数收敛，避免页被删后卡在空页
      snap.pageLoop = loopText != "0";
      if (idleText.length()) snap.idleSeconds = idleText.toInt();
      continue;
    }
    // 熄屏：SCREEN|秒 —— 设备级配置，人离开后多少秒熄屏（0 = 常亮）。
    // 老服务端不下发这一行，保持 0，行为与以前一致。
    if (line.startsWith("SCREEN|")) {
      int sec = fieldAt(line, 1).toInt();
      snap.screenOnSec = sec > 0 ? sec : 0;
      continue;
    }
    // 每页状态栏：BAR|enabled|page|time|wifiIcon|rssi|ip|batt|volt（各 0/1）→ 位掩码。
    // 老服务端不下发这一行，保持默认（页码+时间+WiFi图标），行为接近现状。
    if (line.startsWith("BAR|")) {
      uint8_t sb = 0;
      if (fieldAt(line, 1) == "1") sb |= SB_ENABLED;
      if (fieldAt(line, 2) == "1") sb |= SB_PAGE;
      if (fieldAt(line, 3) == "1") sb |= SB_TIME;
      if (fieldAt(line, 4) == "1") sb |= SB_WIFI_ICON;
      if (fieldAt(line, 5) == "1") sb |= SB_RSSI;
      if (fieldAt(line, 6) == "1") sb |= SB_IP;
      if (fieldAt(line, 7) == "1") sb |= SB_BATT;
      if (fieldAt(line, 8) == "1") sb |= SB_VOLT;
      snap.statusBar = sb;
      continue;
    }
    // 状态栏时间：TIME|HH:MM（服务端按设备时区算好）。
    if (line.startsWith("TIME|")) {
      snap.time = fieldAt(line, 1);
      continue;
    }
    // 图片点阵：IMG|pageId|base64(128×64 1-bit，1024 字节)|invert(0/1)。
    // 第 4 段缺省按 0 处理，兼容尚未下发该段的旧服务端。
    if (line.startsWith("IMG|")) {
      String b64 = fieldAt(line, 2);
      size_t n = base64Decode(b64, snap.imageBits, 1024);
      if (n >= 1024) { snap.hasImage = true; snap.imageInvert = fieldAt(line, 3) == "1"; }
      continue;
    }
    // 显示层：DISPLAY|title|main|sub|keys —— 老四段，保持兼容。
    // main/sub 允许为空（没有值就留白），固件不要补 `--`。
    if (line.startsWith("DISPLAY")) {
      snap.title = fieldAt(line, 1);
      snap.main  = fieldAt(line, 2);
      snap.sub   = fieldAt(line, 3);
      snap.keys  = fieldAt(line, 4);
      gotDisplay = true;
      continue;
    }
    // v4.2：ROWS|<row1>|<row2>|<row3>|<row4>（最多四行，服务端已按显示开关合并）。
    // 老服务端不下发这一行，snap.rowCount 保持 0，drawScreen 回落 DISPLAY 四段。
    if (line.startsWith("ROWS|")) {
      int n = 0;
      for (int i = 1; i <= 4; i++) {
        String v = fieldAt(line, i);
        if (!v.length()) break;
        snap.rows[i - 1] = v;
        n++;
      }
      snap.rowCount = n;
      gotDisplay = true;
      continue;
    }
    // 三手势（v7.31）：G|slot|单击|双击|长按|单击动作|双击动作|长按动作。
    // 三个开关都为 0 = 旧行为（按下即单击，零延迟）。
    if (line.startsWith("G|")) {
      int s = fieldAt(line, 1).toInt();
      if (s >= 1 && s <= MAX_BTN) {
        snap.gSingle[s] = fieldAt(line, 2) == "1";
        snap.gDouble[s] = fieldAt(line, 3) == "1";
        snap.gLong[s]   = fieldAt(line, 4) == "1";
        snap.gSingleAct[s] = fieldAt(line, 5);
        snap.gDoubleAct[s] = fieldAt(line, 6);
        snap.gLongAct[s]   = fieldAt(line, 7);
      }
      continue;
    }
    // 433 遥控手势（v7.31）：RG|编码|名称|单击|双击|长按|三个动作。
    // 只保留当前页绑定过的编码；切页后由新页的 /actions 重新填充。
    if (line.startsWith("RG|")) {
      if (snap.rfGestureCount < 16) {
        String codeText = fieldAt(line, 1);
        codeText.trim();
        uint32_t code = (uint32_t)strtoul(codeText.c_str(), nullptr, 16);
        if (code) {
          NetSnapshot::RfGesture &g = snap.rfGesture[snap.rfGestureCount++];
          g.code = code;
          g.name = fieldAt(line, 2);
          g.single = fieldAt(line, 3) == "1";
          g.dbl    = fieldAt(line, 4) == "1";
          g.lng    = fieldAt(line, 5) == "1";
          g.singleAct = fieldAt(line, 6);
          g.doubleAct = fieldAt(line, 7);
          g.longAct   = fieldAt(line, 8);
        }
      }
      continue;
    }
    // 当前页按键：slot|短标签|完整名称|entityId|action|id
    int slot = fieldAt(line, 0).toInt();
    if (slot >= 1 && slot <= MAX_BTN) {
      snap.label[slot] = fieldAt(line, 1);
      snap.name[slot]  = fieldAt(line, 2);
      // action 段用于识别系统动作（next_page/prev_page/home_page），
      // 固件据此本地翻页，不再走按键 HTTP 请求。
      snap.action[slot] = fieldAt(line, 4);
    }
  }
  snap.hasDisplay = gotDisplay;
  // 没收到 DISPLAY 行（老服务端 / 未分类）时给明确提示，不显示假内容。
  if (!gotDisplay) {
    snap.title = "";
    snap.main  = "未配置显示";
    snap.sub   = "请在 Admin 设备分类页设置";
    snap.keys  = "";
    snap.rowCount = 0;
  }
  Serial.printf("[esp] 已放行控制项 %u 字节，显示行 %d\n", (unsigned)text.length(), gotDisplay ? 1 : 0);
  return true;
}

// oled-7.84：识别词命中后让服务端执行 HA / 手动控制 / 遥控动作。
// 回执为纯文本 `ok|原因` / `fail|原因`；网络失败返回空串。
static String kwsRemoteAction(const char *word, float conf) {
  char confBuf[12];
  snprintf(confBuf, sizeof(confBuf), "%.3f", conf);
  String body = String("{\"deviceId\":\"") + deviceId + "\",\"word\":\"" + word
              + "\",\"conf\":" + confBuf + "}";
  if (deviceRole == "slave" && relayReady) {
    String out;
    relayRequest(1, String("/api/device/esp/kws\n") + body, out, true);
    out.trim();
    return out;
  }
  String out;
  wsCall("POST", "/api/device/esp/kws", body, out, 6000);
  out.trim();
  return out;
}

// 让服务端执行某个按钮 / 控制项对应的 HA 动作。
// 返回服务端响应体（含 sys 翻页回执），失败返回空串。
String pressAction(const String &body) {
  // 从机：按键动作经主机转发，返回值仍是服务端原始响应体。
  if (deviceRole == "slave" && relayReady) {
    String out;
    relayRequest(1, String("/api/device/esp/press\n") + body, out, true);
    return out;
  }
  String out;
  wsCall("POST", "/api/device/esp/press", body, out, 6000);
  return out;
}

/* ---------------- 固件升级（OTA） ---------------- */

// 查服务端发布版本：version|size|sha256|notes，与 APP_VER 不同即可升级。
// 只写快照；自动更新的排队放到主循环（applyNetSnapshot）里做，避免跨任务写
// autoOtaAt。返回 true 表示本次成功查到服务端（空内容也算）。
bool readFirmwareInto(NetSnapshot &snap) {
  snap.fwAvailable = false;
  snap.fwVersion = "";
  snap.fwNotes = "";
  snap.fwSize = 0;
  if (WiFi.status() != WL_CONNECTED) return false;
  // oled-7.75：带上 deviceId，服务端据此做发布灰度（beta 版只回给点名设备）。
  // 不带的话只能拿到 stable 全量版本，定向测试版会查不到。
  if (deviceId.isEmpty()) buildDeviceId();
  String text;
  if (!getText("/api/device/firmware/latest?format=text&target=" + String(CHIP_TAG)
               + "&deviceId=" + deviceId, text)) return false;
  text.trim();
  if (text.length() == 0) return true;
  int p1 = text.indexOf('|');
  if (p1 <= 0) return true;
  int p2 = text.indexOf('|', p1 + 1);
  int p3 = p2 < 0 ? -1 : text.indexOf('|', p2 + 1);
  snap.fwVersion = text.substring(0, p1);
  if (p2 > 0) snap.fwSize = text.substring(p1 + 1, p2).toInt();
  if (p3 >= 0) snap.fwNotes = text.substring(p3 + 1);
  snap.fwAvailable = isNewerVersion(snap.fwVersion, String(APP_VER));
  if (snap.fwAvailable) {
    Serial.printf("[ota] 可升级: %s -> %s (%uKB)\n", APP_VER, snap.fwVersion.c_str(), (unsigned)(snap.fwSize / 1024));
  }
  return true;
}

// oled-7.66 OTA 停滞看门狗任务（低优先级，常驻但只在升级期间动作）。
// httpUpdate::writeStream 的 8s 读超时只认「完全无字节」，服务端断续滴传会一直重置，
// 导致进度卡在 69% 永久假死。这里独立计时：45s 无进展就 stop() socket，
// 让 readBytes 返回 0 → writeStream abort → runOta 走失败分支并冷却重试。
void otaWatchTask(void *) {
  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(GUARD_TICK_MS));
    // oled-7.75：借用这个常驻任务做卡死自愈检查（每 2 秒一拍）。
    // 不另建 guard 任务是为了不占内部 SRAM——7.66/7.72 的「无法录音/采集」
    // 就是内部 SRAM 被常驻任务栈挤压到麦克风 DMA 分配失败。
    guardTick();
    if (!otaInProgress) continue;
    uint32_t last = otaLastProgressAt;
    if (last && millis() - last > OTA_STALL_MS) {
      Serial.printf("[ota] stalled %lus, forcing client.stop()\n", OTA_STALL_MS / 1000);
      if (otaWatchClient) otaWatchClient->stop();
      otaLastProgressAt = 0;   // 只触发一次，等 runOta 收尾
    }
  }
}

// oled-7.83：开下前问一句「还轮得到我吗」。
// 返回 1=有新版可下，0=服务端本轮不给我（别人占着升级租约 / 灰度未命中），-1=查询失败。
// 服务端在别人升级期间 /firmware/latest 返回 200 + 空正文，正好用「空内容」区分：
// 两台机同一轮心跳都拿到版本号、随后抢同一把锁时，这一步就能把后到的那台拦下来，
// 不必先去下 1.4MB 再吃一个 503。
int otaAskServer() {
  if (deviceId.isEmpty()) buildDeviceId();
  String text;
  if (!getText("/api/device/firmware/latest?format=text&target=" + String(CHIP_TAG)
               + "&deviceId=" + deviceId, text)) return -1;
  text.trim();
  if (text.length() == 0) return 0;
  int p1 = text.indexOf('|');
  if (p1 <= 0) return -1;
  return isNewerVersion(text.substring(0, p1), String(APP_VER)) ? 1 : 0;
}

// 被占用 / 临时失败：60 秒后自动再试，不进 30 分钟冷却。
void otaDeferRetry(bool busy, const String &why) {
  otaDeferBusy = busy;
  otaDeferAt = millis() + 60000;
  autoOtaAt = 0;
  fwAvailable = false;      // 交回心跳重新判定，别让界面停在「正在升级」
  wakeScreen();             // 熄屏时也让人看见这条，否则只是黑屏等 60 秒
  Serial.printf("[ota] defer 60s (%s) %s\n", busy ? "busy" : "retry", why.c_str());
  if (busy) oledShow("Update waiting", "other device", "retry in 60s");
  else      oledShow("Update retry", "in 60s", why.substring(0, 21));
  toastUntil = millis() + 5000;
}

// 下载并写入另一个 OTA 槽；成功自动重启，失败保留旧固件
void runOta() {
  if (!fwAvailable || otaInProgress) return;
  // oled-12.05：OTA 独占模式——通话/回声测试/录音/等待应答期间不打断现场，等 60 秒重试。
  if (callTalkActive || callTestActive || callTestUploading || recBusy || recPhase != REC_IDLE
      || aiPendingUntil) {
    otaDeferRetry(false, "audio busy");
    return;
  }
  // oled-7.83：开下前确认租约还在自己手上（见 otaAskServer 注释）。
  // 强推（后台点「远程更新」）跳过这步——那条路径服务端已经清过租约。
  if (!fwPushForced) {
    int ask = otaAskServer();
    if (ask == 0) { otaDeferRetry(true, "lease held by another device"); return; }
  }
  // 升级可能在没人盯着时自动触发（PIR 早已熄屏）。先点亮并锁住屏幕，
  // 否则下面所有 oledShow 进度提示都会被 drawScreen 的 screenOff 拦截。
  otaInProgress = true;
  SCENE(P_OTA_DL);
  wakeScreen();
  // oled-12.05：独占网络/音频——停掉音乐/语音/留言/闹钟播放，清空待播状态；
  // netTask 看到 otaInProgress 后会断开控制 WS 并暂停全部 HTTP 业务，把带宽与堆让给下载。
  if (ampBusy() || streamActive || musicOwnsAmp || alarmRinging) {
    uint8_t keepSilent = musicFlags & MF_SILENT;
    musicFlags |= MF_SILENT;
    ampStopPlay();
    musicFlags = (uint8_t)((musicFlags & ~MF_SILENT) | keepSilent);
    voiceListMode = 0; aiBatchCount = 0; aiLastCount = 0;
    espEvent("[ota] exclusive: stopped playback");
    delay(150);
  }
  Serial.printf("[ota] start download %s (exclusive heap=%u)\n", fwVersion.c_str(), (unsigned)ESP.getFreeHeap());
  oledShow("Updating", "connecting...");
  WiFiClient client;
  otaWatchClient = &client;
  otaLastProgressAt = millis();   // 7.66：启动即计时，连接阶段卡住也能兜底
  // oled-7.77：下载也带 deviceId。服务端靠它发「升级租约」——同一芯片同时只放一台
  // 下载，别人等下次心跳。不带 ID 只能用来源 IP 兜底，同一 NAT 下多台会误判成同一台。
  if (deviceId.isEmpty()) buildDeviceId();
  String url = serverBase + "/api/device/firmware/download?target=" + String(CHIP_TAG)
               + "&deviceId=" + deviceId;
  httpUpdate.rebootOnUpdate(false);
  otaBytesSeen = 0;
  httpUpdate.onProgress([](int cur, int total) {
    otaLastProgressAt = millis(); // 7.66：每次写盘都重置停滞计时
    otaBytesSeen = (uint32_t)cur;
    static uint32_t last = 0;
    if (millis() - last < 300) return;
    last = millis();
    int pct = total > 0 ? (int)((long)cur * 100 / total) : 0;
    oledShow("Updating", String(pct) + "%",
             String(cur / 1024) + " / " + String(total / 1024) + "KB");
  });
  t_httpUpdate_return ret = httpUpdate.update(client, url);
  otaWatchClient = nullptr;       // 7.66：无论成败都解绑看门狗
  otaLastProgressAt = 0;
  if (ret == HTTP_UPDATE_OK) {
    Serial.println("[ota] ok, rebooting");
    // oled-7.78：事件环在 PSRAM，重启时被 memset 清空，写 espEvent 带不到下一次开机
    // （只能留在串口）。真正能跨重启保留的只有 RTC 的 gScene，所以把死前 phase 标成
    // OTA：下次开机 [boot] prev=P_OTA_DL 就能一眼区分「升级重启」和「卡死重启」。
    // 7.76→7.77 那次重启就是因为这条缺失，在事件环里凭空消失、被误读成崩溃。
    gScene.phase = P_OTA_DL;
    gScene.phaseAt = millis();
    espEvent("[ota] ok %s -> %s, rebooting", APP_VER, fwVersion.c_str());
    oledShow("Update done", "rebooting...");
    delay(1200);
    otaInProgress = false;   // 复位（随即重启，主要为语义完整）
    PTK_RESTART(__LINE__);
  }
  String err = httpUpdate.getLastErrorString();
  Serial.printf("[ota] failed code=%d msg=%s bytes=%u\n", (int)httpUpdate.getLastError(),
                err.c_str(), (unsigned)otaBytesSeen);
  otaInProgress = false;     // 失败后恢复常规熄屏节奏
  // oled-7.83：一个字节都没写进来 = 根本没开始下（503 租约占用 / 连接被拒 / 服务端忙），
  // 不是「这个包有问题」。这种情况只等 60 秒重试，绝不进 30 分钟冷却。
  if (otaBytesSeen == 0) {
    otaDeferRetry(false, err.length() ? err : String("no data"));
    return;
  }
  otaTriedVer = fwVersion;   // 自动更新用：记录失败版本与时间，冷却后再试
  otaTriedAt = millis();
  oledShow("Update failed", String(httpUpdate.getLastError()), err.substring(0, 21));
  toastUntil = millis() + 5000;
}

/**
 * oled-7.84：解析 `kwsact=id:code|id:code`，写入 PSRAM 动作表。
 * 每次先清空——后台删掉某个词的动作后，设备不能残留旧配置继续触发。
 */
static void kwsApplyActList(const String &v) {
  if (!kwsActs) return;
  memset(kwsActs, 0, (size_t)KWS_WORD_MAX * (KWS_ACT_MAX + 1));
  int pos = 0;
  while (pos < (int)v.length()) {
    int bar = v.indexOf('|', pos);
    if (bar < 0) bar = v.length();
    String pair = v.substring(pos, bar);
    pair.trim();
    pos = bar + 1;
    int colon = pair.indexOf(':');
    if (colon <= 0) continue;
    String id = pair.substring(0, colon);
    id.trim();
    String code = pair.substring(colon + 1);
    code.trim();
    if (!id.length() || !code.length() || code.length() > KWS_ACT_MAX) continue;
    for (uint8_t i = 0; i < kwsWordCount && i < KWS_WORD_MAX; i++) {
      if (id == kwsWords[i]) {
        strncpy(kwsActs[i], code.c_str(), KWS_ACT_MAX);
        kwsActs[i][KWS_ACT_MAX] = '\0';
        break;
      }
    }
  }
}

/**
 * 解析注册/心跳响应里服务端下发的字段：
 *  - fwPush：后台「远程更新」时间戳，比本机记录新就强制升级一次（无视 autoUpdate）
 *  - latestFw：服务端当前发布版本，与本机不同就标记有新版
 * 全部来自同一次上报的响应，不再额外请求 /firmware/latest，
 * 所以从机定时唤醒只需一次往返就能同时完成「报状态 + 查版本」。
 */
void handleServerVars() {
  if (lastPostResp.length() == 0) return;
  SCENE(P_HB_PARSE);   // 心跳响应解析（含入站留言/安全模式等标记）

  int p = lastPostResp.indexOf("\"fwPush\"");
  if (p >= 0) {
    int c = lastPostResp.indexOf(':', p);
    if (c >= 0) {
      uint64_t v = strtoull(lastPostResp.c_str() + c + 1, nullptr, 10);
      if (v > 0 && v > fwPushSeen) {
        fwPushSeen = v;
        fwPushForced = true;
        prefs.begin("cfg", false);
        prefs.putULong64("fwpush", fwPushSeen);
        prefs.end();
        Serial.printf("[ota] remote push %llu\n", (unsigned long long)fwPushSeen);
      }
    }
  }

  // 语音音量（0~100）：跟心跳下发，改完最迟 60 秒生效，不需要重启。
  // oled-8.14：改成按「后台时间戳」判断，不再看值本身有没有变。
  // 旧逻辑用 lastServerVol 去重，重启后它是 -1，第一个心跳就把本地调好的音量
  // 顶回后台旧值；现在只要后台没重新保存过（volAt 未变）就保持本机音量。
  int vp = lastPostResp.indexOf("\"vol\"");
  int vtp = lastPostResp.indexOf("\"volAt\"");
  if (vp >= 0) {
    int vc = lastPostResp.indexOf(':', vp);
    if (vc >= 0) {
      static int lastServerVol = -1;
      bool hasAt = vtp > vp;
      int v = constrain(lastPostResp.substring(vc + 1, hasAt ? vtp : lastPostResp.length()).toInt(), 0, 100);
      uint32_t at = 0;
      if (hasAt) {
        int tc = lastPostResp.indexOf(':', vtp);
        if (tc >= 0) at = (uint32_t)strtoul(lastPostResp.substring(tc + 1).c_str(), nullptr, 10);
      }
      // 有后台时间戳时只认时间戳（后台每次手动保存都换新戳）；老后台没有这个字段
      // 就退回旧规则「值变了才应用」，保证升级过渡期行为不变。
      bool apply = hasAt ? (at != ampVolAt) : (v != lastServerVol);
      if (apply) {
        if (hasAt) ampVolAt = at;
        ampVolume = v;
        ampVolLocal = false;
        prefs.begin("cfg", false);
        prefs.putInt("vol", ampVolume);
        if (hasAt) prefs.putUInt("volat", ampVolAt);
        prefs.end();
        Serial.printf("[cfg] vol <- server: vol=%d at=%u\n", ampVolume, (unsigned)ampVolAt);
      }
      lastServerVol = v;
    }
  }

  // 单条录音上限（秒）：10 / 20 / 30。
  int rp = lastPostResp.indexOf("\"recSec\"");
  if (rp >= 0) {
    int rc = lastPostResp.indexOf(':', rp);
    if (rc >= 0) {
      int s = lastPostResp.substring(rc + 1).toInt();
      if (s == 10 || s == 20 || s == 30) recMaxSec = s;
    }
  }

  // 统一音频增益（免刷机调参）。新后台使用 audioGain；旧后台的 srGain/recGain
  // 仍可读取，并同步到同一个运行时增益，保证升级兼容。
  // srSilenceMs：说完后连续静音多久自动提交，500~3000ms。
  {
    bool gainSet = false;
    int ag = lastPostResp.indexOf("\"audioGain\"");
    if (ag >= 0) {
      int ac = lastPostResp.indexOf(':', ag);
      if (ac >= 0) {
        float g = lastPostResp.substring(ac + 1).toFloat();
        if (g >= AUDIO_GAIN_MIN && g <= AUDIO_GAIN_MAX) {
          audioGain = g;
          gainSet = true;
        }
      }
    }
    int gp = lastPostResp.indexOf("\"srGain\"");
    int sp = lastPostResp.indexOf("\"srSilenceMs\"");
    if (sp >= 0) {
      int sc = lastPostResp.indexOf(':', sp);
      if (sc >= 0) {
        int ms = lastPostResp.substring(sc + 1).toInt();
        if (ms >= 500 && ms <= 3000) srSilenceMs = (uint32_t)ms;
      }
    }
    // 旧字段 recGain 仅作为 audioGain 的兼容回退，不再单独控制 AI 提问。
    int ug = lastPostResp.indexOf("\"recGain\"");
    if (!gainSet && ug >= 0) {
      int uc = lastPostResp.indexOf(':', ug);
      if (uc >= 0) {
        float g = lastPostResp.substring(uc + 1).toFloat();
        if (g >= 1.0f && g <= 16.0f) audioGain = g;
      }
    }
    if (!gainSet && ug < 0 && gp >= 0) {
      int gc = lastPostResp.indexOf(':', gp);
      if (gc >= 0) {
        float g = lastPostResp.substring(gc + 1).toFloat();
        if (g >= 1.0f && g <= 16.0f) audioGain = g;
      }
    }
    srGain = audioGain;
  }

  // 语音词表版本：与本机不同就拉一次配置，只更新词表、不重启（oled-7.44）。
  {
    int wp = lastPostResp.indexOf("\"kwsVer\"");
    if (wp >= 0) {
      int wc = lastPostResp.indexOf(':', wp);
      if (wc >= 0) {
        // oled-7.64：服务端 kwsVer 是 13 位毫秒时间戳，32 位 strtoul 会溢出成
        // 0xFFFFFFFF（实测 ver=4294967295），导致版本永远判不一致、反复拉配置，
        // 且后台改词表后设备也认不出变化。改用 64 位解析后截低 32 位作为版本号。
        uint32_t wver = (uint32_t)strtoull(lastPostResp.c_str() + wc + 1, nullptr, 10);
        if (wver > 0 && (wver != kwsWordsVer || kwsNamesMissing)) {
          String wtext;
          if (getText("/api/device/esp/config?format=text&deviceId=" + deviceId, wtext)) {
            uint8_t n = 0;
            String wacts;   // kwsact 行可能先于 kws 行解析，先攒着，等词表落定再套用
            int pos = 0;
            while (pos < (int)wtext.length() && n < KWS_WORD_MAX) {
              int e = wtext.indexOf('\n', pos);
              if (e < 0) e = wtext.length();
              String line = wtext.substring(pos, e);
              pos = e + 1;
              line.trim();
              // oled-7.67：中文显示名（kwsname=），与 kws= 同批拉取、索引对齐。
              if (line.startsWith("kwsname=")) {
                if (!kwsNames) {
                  kwsNames = (char (*)[KWS_WORD_NAME_MAX + 1])ps_malloc(
                      (size_t)KWS_WORD_MAX * (KWS_WORD_NAME_MAX + 1));
                }
                if (kwsNames) {
                  String vv = line.substring(8);
                  uint8_t m = 0;
                  int vp = 0;
                  while (vp < (int)vv.length() && m < KWS_WORD_MAX) {
                    int bar = vv.indexOf('|', vp);
                    if (bar < 0) bar = vv.length();
                    String name = vv.substring(vp, bar);
                    name.trim();
                    strncpy(kwsNames[m], name.c_str(), KWS_WORD_NAME_MAX);
                    kwsNames[m][KWS_WORD_NAME_MAX] = '\0';
                    m++;
                    vp = bar + 1;
                  }
                }
                continue;
              }
              // oled-7.84：识别词动作（id:code|...），与 kws= 同批下发。
              if (line.startsWith("kwsact=")) {
                wacts = line.substring(7);
                continue;
              }
              if (!line.startsWith("kws=")) continue;
              String v = line.substring(4);
              int vp2 = 0;
              while (vp2 < (int)v.length() && n < KWS_WORD_MAX) {
                int bar = v.indexOf('|', vp2);
                if (bar < 0) bar = v.length();
                String id = v.substring(vp2, bar);
                id.trim();
                if (id.length() && id.length() <= KWS_WORD_ID_MAX) {
                  strncpy(kwsWords[n], id.c_str(), KWS_WORD_ID_MAX);
                  kwsWords[n][KWS_WORD_ID_MAX] = '\0';
                  n += 1;
                }
                vp2 = bar + 1;
              }
            }
            kwsWordCount = n;
            kwsWordsVer = wver;
            kwsApplyActList(wacts);
            // oled-7.68：同步完成，重算「缺中文名」标志（同步到了就清掉）。
            kwsNamesMissing = (kwsWordCount > 0);
            if (kwsNames) {
              for (uint8_t i = 0; i < kwsWordCount; i++) {
                if (kwsNames[i][0]) { kwsNamesMissing = false; break; }
              }
            }
            prefs.begin("cfg", false);
            prefs.putUInt("kwsv", kwsWordsVer);
            prefs.putUChar("kwsn", kwsWordCount);
            for (uint8_t i = 0; i < kwsWordCount; i++) {
              String key = "kw" + String(i);
              prefs.putString(key.c_str(), kwsWords[i]);
              if (kwsNames) {
                String nk = "kn" + String(i);
                prefs.putString(nk.c_str(), kwsNames[i]);
              }
              if (kwsActs) {
                String ak = "ka" + String(i);
                prefs.putString(ak.c_str(), kwsActs[i]);
              }
            }
            prefs.end();
            Serial.printf("[kws] words synced ver=%lu n=%d\n", (unsigned long)kwsWordsVer, kwsWordCount);
          }
        }
      }
    }
  }

  // 新留言未读数：比上次多就播短提示音 + 横幅；角标常驻状态栏右上角。
  int ip = lastPostResp.indexOf("\"inbox\"");
  if (ip >= 0) {
    int ic = lastPostResp.indexOf(':', ip);
    if (ic >= 0) {
      int n = lastPostResp.substring(ic + 1).toInt();
      if (n < 0) n = 0;
      if (inboxSeenOnce && n > inboxUnread) {
        // 主循环负责播提示音 + 横幅（这里在后台网络任务里，不能碰 I2S/OLED）。
        inboxNotifyCount = n;
        inboxNotifyPending = true;
      }
      inboxUnread = n;
      inboxSeenOnce = true;
    }
  }

  // oled-7.75：后台「清除安全模式」标记（一次性）。服务端点一下，这里立刻退出安全/救援
  // 模式并恢复自动更新，不必等退避到期，也不用跑到设备跟前断电。
  {
    static bool safeOffSeen = false;
    int sp = lastPostResp.indexOf("\"safeOff\"");
    if (sp >= 0) {
      int sc = lastPostResp.indexOf(':', sp);
      String sv = sc >= 0 ? lastPostResp.substring(sc + 1, sc + 6) : String();
      if (sv.toInt() == 1) {
        if (!safeOffSeen) {
          safeOffSeen = true;
          gScene.hangTotal = 0;
          gScene.escapeN = 0;
          sceneEnterMode(MODE_NORMAL, "remote-safeoff");
        }
      } else {
        safeOffSeen = false;
      }
    }
  }

  // 智能应答：心跳响应里 aiReply="sid|seq|text^url~..."。必须在 latestFw 的
  // 多处 return 之前解析，否则没有 OTA 版本时应答永远取不到。
  int rt = lastPostResp.indexOf("\"aiRemoteTest\"");
  if (rt >= 0) {
    int rc = lastPostResp.indexOf(':', rt);
    int rs = rc >= 0 ? lastPostResp.indexOf('"', rc + 1) : -1;
    int re = rs >= 0 ? lastPostResp.indexOf('"', rs + 1) : -1;
    if (rs >= 0 && re - rs == 49) aiRemoteToken = lastPostResp.substring(rs + 1, re);
  }
  // oled-9.79：回声消除远程拨打测试 token（同样 48 字符，一次性领取）
  int ct = lastPostResp.indexOf("\"callTest\"");
  if (ct >= 0) {
    int cc = lastPostResp.indexOf(':', ct);
    int cs = cc >= 0 ? lastPostResp.indexOf('"', cc + 1) : -1;
    int ce = cs >= 0 ? lastPostResp.indexOf('"', cs + 1) : -1;
    if (cs >= 0 && ce - cs == 49) callTestToken = lastPostResp.substring(cs + 1, ce);
  }
  // oled-9.90：全双工对讲 token（同样 48 字符，一次性领取）
  int ckt = lastPostResp.indexOf("\"callTalk\"");
  if (ckt >= 0) {
    int cc = lastPostResp.indexOf(':', ckt);
    int cs = cc >= 0 ? lastPostResp.indexOf('"', cc + 1) : -1;
    int ce = cs >= 0 ? lastPostResp.indexOf('"', cs + 1) : -1;
    // oled-12.14：来电页期间不得用心跳里的 callTalk token 自动领取，
    // 必须等按「接听」键（或控制 WS 明确推 mode=outgoing 表示对端已接听）。
    if (cs >= 0 && ce - cs == 49 && callMode != CALL_INCOMING) {
      callTalkToken = lastPostResp.substring(cs + 1, ce);
    }
  }
  // oled-12.05：控制 WebSocket 握手令牌（变量长度，HMAC 滚动签发）。
  int wat = lastPostResp.indexOf("\"wsAuth\"");
  if (wat >= 0) {
    int wc = lastPostResp.indexOf(':', wat);
    int ws = wc >= 0 ? lastPostResp.indexOf('"', wc + 1) : -1;
    int we = ws >= 0 ? lastPostResp.indexOf('"', ws + 1) : -1;
    if (ws >= 0 && we > ws && we - ws < 80) {
      String tok = lastPostResp.substring(ws + 1, we);
      if (tok != controlWsAuth) {
        controlWsAuth = tok;
        if (!controlWsConnected) { controlWsRetryMs = CONTROL_WS_RETRY_MS; controlWsNextTryAt = 0; }
      }
    }
  }
  int ar = lastPostResp.indexOf("\"aiReply\"");
  if (ar >= 0) {
    int ac = lastPostResp.indexOf(':', ar);
    int as = ac >= 0 ? lastPostResp.indexOf('"', ac + 1) : -1;
    if (as >= 0) {
      String reply;
      bool complete = false;
      for (unsigned int i = as + 1; i < lastPostResp.length(); i++) {
        char c = lastPostResp[i];
        if (c == '"') { complete = true; break; }
        if (c != '\\') { reply += c; continue; }
        if (++i >= lastPostResp.length()) break;
        c = lastPostResp[i];
        if (c == 'n') reply += '\n';
        else if (c == 'r') reply += '\r';
        else if (c == 't') reply += '\t';
        else if (c == 'b') reply += '\b';
        else if (c == 'f') reply += '\f';
        else if (c == '"' || c == '\\' || c == '/') reply += c;
        else if (c == 'u' && i + 4 < lastPostResp.length()) {
          uint16_t code = 0; bool valid = true;
          for (int k = 0; k < 4; k++) {
            char h = lastPostResp[++i];
            int v = h >= '0' && h <= '9' ? h - '0' : h >= 'a' && h <= 'f' ? h - 'a' + 10 : h >= 'A' && h <= 'F' ? h - 'A' + 10 : -1;
            if (v < 0) { valid = false; break; }
            code = (code << 4) | v;
          }
          if (!valid || (code >= 0xD800 && code <= 0xDFFF)) break;
          if (code < 0x80) reply += (char)code;
          else if (code < 0x800) { reply += (char)(0xC0 | (code >> 6)); reply += (char)(0x80 | (code & 63)); }
          else { reply += (char)(0xE0 | (code >> 12)); reply += (char)(0x80 | ((code >> 6) & 63)); reply += (char)(0x80 | (code & 63)); }
        } else break;
      }
      // 非法/不完整JSON留给纯文本轮询重取，不登记已处理序号。
      if (complete && reply.length()) aiParseReply(reply);
    }
  }

  int q = lastPostResp.indexOf("\"latestFw\"");
  if (q < 0) return;
  int c2 = lastPostResp.indexOf(':', q);
  if (c2 < 0) return;
  int s = lastPostResp.indexOf('"', c2 + 1);
  if (s < 0) return;
  int e = lastPostResp.indexOf('"', s + 1);
  if (e < 0) return;
  String ver = lastPostResp.substring(s + 1, e);
  if (ver.length() == 0) {
    // oled-7.83：服务端把 latestFw 下发成空串 = 本轮不给我（别人正占着升级租约）。
    // 旧代码在这里直接 return，于是 fwAvailable 一直粘着 true，界面永远停在
    // "Update ready / auto updating..."，实际什么都没在下载 —— 看起来就是死机。
    if (fwAvailable || autoOtaAt) {
      fwAvailable = false;
      autoOtaAt = 0;
      otaDeferBusy = true;
      otaDeferAt = millis() + 60000;
      Serial.println("[ota] server says busy, waiting 60s");
    }
    return;
  }
  if (!isNewerVersion(ver, String(APP_VER))) return;
  fwAvailable = true;
  fwVersion = ver;
  fwNotes = "";
  otaDeferAt = 0;      // 7.83：轮到了，撤掉「等待中」倒计时
  otaDeferBusy = false;
  Serial.printf("[ota] latest %s\n", ver.c_str());
}

// 有新版，且（开了自动更新 或 后台强制推送）时排队；主循环到点执行下载。
void queueOtaIfNeeded() {
  if (!fwAvailable || autoOtaAt != 0) return;
  if (!autoUpdate && !fwPushForced) return;
  // oled-7.75：安全/救援模式不再主动装新版（反复崩溃往往就是新版本带来的），
  // 但后台点了「远程更新」的 fwPushForced 一律放行——这是把设备救回来的唯一通道，
  // 所以安全模式只是「不自动升级」，不是「不能升级」。
  if (runMode != MODE_NORMAL && !fwPushForced) {
    Serial.println("[ota] hold: safe/rescue mode");
    return;
  }
  // 同一版本失败过要冷却：这里每次心跳都会调用，不查 otaTriedVer 会变成
  // 每 20 秒重下一遍固件（下载成功但包内版本没变时就是无限重启）。
  if (!fwPushForced && otaTriedVer == fwVersion
      && (millis() - otaTriedAt) <= OTA_RETRY_MS) return;
  autoOtaAt = millis() + 3000;
  Serial.println("[ota] queued");
}

/**
 * 应用服务端下发的远程配置（key=value 逐行）。
 * 设备深睡后连不上自己的设置页，这些值只能靠心跳带回来。
 * 写入 NVS 后由调用方重启，让引脚/角色等按新配置重新初始化。
 */
bool applyDeviceConfig(const String &text) {
  String role = deviceRole, master = masterMac;
  bool autoUpd = autoUpdate;
  bool quietPlay = kwsQuietOnPlay;   // oled-7.87：播放期间暂停唤醒（后台可关）
  bool diagnostic = kwsDiagnostic;
  bool keepMusicScreen = musicKeepScreen;   // oled-9.10：音乐播放时是否常驻音乐屏
  int sleepS = sleepSeconds, pir = pirPin, net = netSlot, batp = batPin, batd = batDiv;
  int recs = recMaxSec;
  int count = btnCount;
  int pins[MAX_BTN];
  for (int i = 0; i < MAX_BTN; i++) pins[i] = btnPins[i];
  uint32_t ver = 0;

  int start = 0;
  while (start < (int)text.length()) {
    int end = text.indexOf('\n', start);
    if (end < 0) end = text.length();
    String line = text.substring(start, end);
    line.trim();
    start = end + 1;
    int eq = line.indexOf('=');
    if (eq <= 0) continue;
    String k = line.substring(0, eq);
    String v = line.substring(eq + 1);
    k.trim();
    v.trim();
    if (k == "ver") {
      // 必须用 strtoul：String::toInt() 是 32 位有符号，秒级时间戳在 2038 年后才溢出，
      // 但用毫秒会立刻被夹成 LONG_MAX，导致版本永远对不上、设备反复拉取重启。
      ver = (uint32_t)strtoul(v.c_str(), nullptr, 10);
    } else if (k == "role") {
      role = (v == "slave") ? "slave" : "master";
    } else if (k == "master") {
      master = v;
      master.toUpperCase();
    } else if (k == "auto") {
      autoUpd = (v == "1");
    } else if (k == "kwsdiag") {
      diagnostic = (v == "1");
    } else if (k == "kwsquiet") {
      // oled-7.87：播放/思考期间是否暂停唤醒识别（默认开）。
      quietPlay = (v != "0");
    } else if (k == "musickeep") {
      // oled-9.10：音乐播放时是否常驻音乐屏（默认关）。
      keepMusicScreen = (v == "1");
    } else if (k == "sleep") {
      sleepS = v.toInt();
    } else if (k == "otachk") {
      uint32_t t = (uint32_t)v.toInt();
      if (t >= OTA_CHECK_MIN_SEC && t <= OTA_CHECK_MAX_SEC) otaCheckSec = t;
    } else if (k == "recsec") {
      int s = v.toInt();
      if (s == 10 || s == 20 || s == 30) recs = s;
    } else if (k == "pir") {
      int p = v.toInt();
      if (p < 0) pir = -1;
      else if (pinUsableForPir(p)) pir = p;
    } else if (k == "net") {
      net = v.toInt();
    } else if (k == "batpin") {
      int p = v.toInt();
      if (p < 0) batp = -1;
      else if (pinUsableForBat(p)) batp = p;
    } else if (k == "batdiv") {
      int d = v.toInt();
      if (d >= 1 && d <= 10) batd = d;
    } else if (k == "npins") {
      count = v.toInt();
    } else if (k == "kwsv") {
      kwsWordsVer = (uint32_t)strtoull(v.c_str(), nullptr, 10);  // oled-7.64：13 位毫秒版本号，32 位 strtoul 会溢出
    } else if (k == "kwsact") {
      // oled-7.84：识别词动作（id:code|...）。
      kwsApplyActList(v);
    } else if (k == "kwsname") {
      // oled-7.67：中文显示名，按 | 切，索引与 kws= 严格对齐。
      if (!kwsNames) {
        kwsNames = (char (*)[KWS_WORD_NAME_MAX + 1])ps_malloc(
            (size_t)KWS_WORD_MAX * (KWS_WORD_NAME_MAX + 1));
      }
      if (kwsNames) {
        uint8_t n = 0;
        int pos = 0;
        while (pos < (int)v.length() && n < KWS_WORD_MAX) {
          int bar = v.indexOf('|', pos);
          if (bar < 0) bar = v.length();
          String name = v.substring(pos, bar);
          name.trim();
          strncpy(kwsNames[n], name.c_str(), KWS_WORD_NAME_MAX);
          kwsNames[n][KWS_WORD_NAME_MAX] = '\0';
          n++;
          pos = bar + 1;
        }
      }
    } else if (k == "kws") {
      // 语音词表：id1|id2|...；显示名走 kwsname=，动作用 kwsact=。
      uint8_t n = 0;
      int pos = 0;
      while (pos < (int)v.length() && n < KWS_WORD_MAX) {
        int bar = v.indexOf('|', pos);
        if (bar < 0) bar = v.length();
        String id = v.substring(pos, bar);
        id.trim();
        if (id.length() && id.length() <= KWS_WORD_ID_MAX) {
          strncpy(kwsWords[n], id.c_str(), KWS_WORD_ID_MAX);
          kwsWords[n][KWS_WORD_ID_MAX] = '\0';
          n += 1;
        }
        pos = bar + 1;
      }
      kwsWordCount = n;
    } else if (k.length() >= 2 && k[0] == 'p' && isdigit((unsigned char)k[1])) {
      int idx = k.substring(1).toInt() - 1;
      if (idx >= 0 && idx < MAX_BTN) {
        int p = v.toInt();
        pins[idx] = pinUsable(p) ? p : -1;
      }
    }
  }
  if (ver == 0) return false;
  if (sleepS < 0 || sleepS > 3600) sleepS = 0;
  if (count < 0) count = 0;
  if (count > MAX_BTN) count = MAX_BTN;
  if (net < 0 || net > count) net = 0;

  prefs.begin("cfg", false);
  prefs.putString("role", role);
  prefs.putString("master", master);
  prefs.putBool("auto", autoUpd);
  prefs.putBool("kwsquiet", quietPlay);
  kwsQuietOnPlay = quietPlay;
  prefs.putBool("kwsdiag", diagnostic);
  kwsDiagnostic = diagnostic;
  prefs.putBool("musickeep", keepMusicScreen);
  musicKeepScreen = keepMusicScreen;
  prefs.putInt("sleep", sleepS);
  prefs.putInt("pir", pir);
  prefs.putInt("netslot", net);
  prefs.putInt("batpin", batp);
  prefs.putInt("batdiv", batd);
  prefs.putUInt("otachk", otaCheckSec);
  prefs.putInt("recsec", recs);
  prefs.putUInt("cfgver", ver);
  prefs.putUInt("kwsv", kwsWordsVer);
  prefs.putUChar("kwsn", kwsWordCount);
  for (uint8_t i = 0; i < kwsWordCount; i++) {
    String key = "kw" + String(i);
    prefs.putString(key.c_str(), kwsWords[i]);
    if (kwsNames) {
      String nk = "kn" + String(i);
      prefs.putString(nk.c_str(), kwsNames[i]);
    }
    if (kwsActs) {
      String ak = "ka" + String(i);
      prefs.putString(ak.c_str(), kwsActs[i]);
    }
  }
  prefs.end();
  prefs.begin("btns", false);
  prefs.putInt("n", count);
  for (int i = 0; i < MAX_BTN; i++) {
    String key = "p" + String(i + 1);
    prefs.putInt(key.c_str(), pins[i]);
  }
  prefs.end();
  Serial.printf("[cfg] applied ver=%lu role=%s pins=%d\n",
                (unsigned long)ver, role.c_str(), count);
  return true;
}

/**
 * 心跳/注册响应里带 cfgVer：与本机已应用版本不同就拉取远程配置并重启应用。
 * 设备深睡时后台改不了它的设置，靠的就是这条通道。
 */
void checkRemoteConfig() {
  if (lastPostResp.length() == 0) return;
  int p = lastPostResp.indexOf("\"cfgVer\"");
  if (p < 0) return;
  int c = lastPostResp.indexOf(':', p);
  if (c < 0) return;
  uint32_t ver = (uint32_t)strtoul(lastPostResp.c_str() + c + 1, nullptr, 10);
  // 0 = 未配置；超过 10 位数的值像是毫秒时间戳（旧格式），忽略以免反复重启。
  if (ver == 0 || ver > 4000000000UL || ver == cfgVerApplied) return;
  Serial.printf("[cfg] remote ver=%lu local=%lu, fetching\n",
                (unsigned long)ver, (unsigned long)cfgVerApplied);
  String text;
  if (!getText("/api/device/esp/config?format=text&deviceId=" + deviceId, text)) return;
  if (!applyDeviceConfig(text)) return;
  delay(200);
  // oled-7.78：同上，标成「配置应用重启」，避免下次开机被当成卡死现场。
  gScene.phase = P_CONFIG_APPLY;
  gScene.phaseAt = millis();
  PTK_RESTART(__LINE__);
}

// 本地调过音量：落盘 + 打标记，下次心跳让后台把配置值改成实际值（oled-8.14）。
// 不落盘的话重启会被后台旧值顶回去，这正是 8.13 之前「调完重启又变回来」的原因。
static void ampVolMarkLocal() {
  ampVolLocal = true;
  prefs.begin("cfg", false);
  prefs.putInt("vol", ampVolume);
  prefs.end();
}

// 本地执行系统动作（翻页/回首页/音量），返回 true 表示已处理。
// 物理按键和 433 遥控共用这一套规则，避免两处各写一遍。
static bool stopAlarmByKey(const String &act);   // oled-9.0：定义在本函数之后，先声明
bool applySysActionLocal(const String &act) {
  // 音量键：直接调本机软件音量，按下即生效，不用等心跳下发。
  // 静音记住静音前的值，再按一次恢复；音量键会解除静音。
  // oled-7.96：语音用 mute_on / mute_off 明确开/关静音，避免「取消静音」被当成切换。
  static int mutePrev = 0;
  // oled-8.01：语音可把音量直接设为指定百分比（vol_set:0~100）。
  // 数字解析失败/越界一律忽略，返回 false 交给上层当无效动作；0 表示静音并记住原值。
  if (act.startsWith("vol_set:")) {
    String num = act.substring(8);
    num.trim();
    if (num.length() < 1 || num.length() > 3) return false;
    for (int i = 0; i < num.length(); i++) {
      if (num.charAt(i) < '0' || num.charAt(i) > '9') return false;
    }
    int v = num.toInt();
    if (v < 0 || v > 100) return false;
    if (v == 0 && ampVolume > 0) mutePrev = ampVolume;
    ampVolume = v;
    ampVolMarkLocal();
    Serial.printf("[sys] vol_set: vol=%d\n", ampVolume);
    volToastUntil = millis() + 1200;
    oledToast("音量", String(ampVolume), ampVolume == 0 ? "静音" : "", 1200);
    return true;
  }
  if (act == "vol_up" || act == "vol_down" || act == "mute" || act == "mute_on" || act == "mute_off") {
    if (act == "mute" || act == "mute_on") {
      if (ampVolume > 0) { mutePrev = ampVolume; ampVolume = 0; }
      else if (act == "mute") { ampVolume = mutePrev > 0 ? mutePrev : 30; mutePrev = 0; }
    } else if (act == "mute_off") {
      if (ampVolume == 0) ampVolume = mutePrev > 0 ? mutePrev : 30;
      mutePrev = 0;
    } else {
      ampVolume = constrain(ampVolume + (act == "vol_up" ? 5 : -5), 0, 100);
      mutePrev = 0;
    }
    Serial.printf("[sys] %s: vol=%d\n", act.c_str(), ampVolume);
    ampVolMarkLocal();
    volToastUntil = millis() + 1200;
    oledToast("音量", String(ampVolume), (act == "mute" && ampVolume == 0) ? "静音" : "", 1200);
    return true;
  }
  // oled-9.0：停止提醒/闹钟（指定键停止模式下，按键动作绑 alarm_stop 时生效）。
  if (act == "alarm_stop") {
    if (alarmRinging) { stopAlarmByKey("alarm_stop"); return true; }
    // 没在响铃时给个提示，而不是静默失败。
    oledToast("闹钟", "当前没有响铃", "", 1500);
    return true;
  }
  if (act != "next_page" && act != "prev_page" && act != "home_page") return false;
  int target = currentPage;
  if (act == "next_page") {
    if (currentPage < pageCount) target = currentPage + 1;
    else if (pageLoop) target = 1;
  } else if (act == "prev_page") {
    if (currentPage > 1) target = currentPage - 1;
    else if (pageLoop) target = pageCount;
  } else {
    target = 1;
  }
  Serial.printf("[sys] %s: %d -> %d\n", act.c_str(), currentPage, target);
  if (target != currentPage) switchPageLocal(target);
  return true;
}

// 当前槽位是否开了任一新手势；全关 = 旧行为（按下即单击，零延迟）。
static bool btnGestureActive(int slot) {
  if (callMode) return false;   // 来电页/拨号页按下立即生效，不等待双击判定
  return btnGSingle[slot] || btnGDouble[slot] || btnGLong[slot];
}

// 取某手势对应的动作；单击没配时回落到旧的顶层动作（兼容旧配置）。
static String gestureActionOf(int slot, const char *gesture) {
  // oled-12.11：来电页/拨号页使用特殊页自己的按键表（talk_ 前缀）。
  if (callMode == CALL_INCOMING || callMode == CALL_DIAL) {
    return callSp[callMode == CALL_INCOMING ? 0 : 1].action[slot];
  }
  if (gesture && strcmp(gesture, "double") == 0) return btnGDoubleAct[slot];
  if (gesture && strcmp(gesture, "long") == 0) return btnGLongAct[slot];
  return btnGSingleAct[slot].length() ? btnGSingleAct[slot] : btnAction[slot];
}

static const char *gestureLabelOf(const char *gesture) {
  if (gesture && strcmp(gesture, "double") == 0) return " · 双击";
  if (gesture && strcmp(gesture, "long") == 0) return " · 长按";
  return "";
}

// oled-9.0：闹钟响铃时的按键停止。返回 true 表示本次按键已被消费。
// - any_key：任意按键立即停 + 回报服务端 done（否则服务端每 5s 重发同一条）
// - assigned_key：只有绑定了 alarm_stop 动作的按键才停
// - auto：不响应按键停止
static bool stopAlarmByKey(const String &act) {
  if (!alarmRinging) return false;
  bool shouldStop = false;
  if (alarmStopMode == 1) shouldStop = true;                       // any_key
  else if (alarmStopMode == 2 && act == "alarm_stop") shouldStop = true; // assigned_key
  if (!shouldStop) return false;
  char jobId[sizeof(alarmJobId)];
  strncpy(jobId, alarmJobId, sizeof(jobId) - 1);
  jobId[sizeof(jobId) - 1] = 0;
  espEvent("[alarm] stop by key act=%s stop=%u id=%s", act.c_str(), (unsigned)alarmStopMode, jobId);
  // oled-9.9：ampStopPlay 内部统一补报原 jobId 的 done，不再在此重复入队。
  ampStopPlay();
  oledToast("闹钟", "已停止", "", 2000);
  return true;
}

// oled-9.75：是否为音量类本地动作。这类动作只影响喇叭音量，
// 不应该像其它按键那样中断智能应答/留言连播/提问录音。
static bool isVolumeAction(const String &act) {
  return act == "vol_up" || act == "vol_down" || act == "mute"
      || act == "mute_on" || act == "mute_off" || act.startsWith("vol_set:");
}

// ------------------------------------------------------------ oled-12.11 语音通话
// 呼叫权限最高：接听/拨号可打断电台、音乐、AI 应答、留言播放与录音采集。

/** 抢占音频与语音状态（不结束本机会话，由调用方决定通话/铃声）。 */
static void callPreemptAudio() {
  ampStopPlay();
  // oled-12.12：清掉在途音乐/语音指令邮箱，避免来电瞬间残留的 play/resume
  // 在铃声「嘟嘟」间隙把刚才的音乐重新拉起来。
  portENTER_CRITICAL(&musicMailboxMux);
  musicMailbox[0] = 0;
  musicPendingHit = false;
  portEXIT_CRITICAL(&musicMailboxMux);
  speechPreemptHit = false;
  musicWakeNow = false;
  streamAbort = true;
  streamActive = false;
  streamEof = false;
  streamFail = false;
  aiAbort();
  aiPendingUntil = 0;
  voiceListMode = 0;
  talkCodeUntil = 0;
  toastUntil = 0;
  talkWakeHit = false;
}

/** 生成 16k/mono/16bit 提示 WAV（PSRAM）：onMs 响 / offMs 停，循环 cycles 次。 */
static uint8_t *callToneWav(int freq, uint32_t onMs, uint32_t offMs, int cycles, float amp, size_t *outLen) {
  uint32_t onFrames = (uint32_t)REC_RATE * onMs / 1000;
  uint32_t offFrames = (uint32_t)REC_RATE * offMs / 1000;
  uint32_t frames = (onFrames + offFrames) * (uint32_t)cycles;
  if (frames == 0 || frames > (uint32_t)REC_RATE * 8) return nullptr;
  size_t len = 44 + (size_t)frames * 2;
  uint8_t *wav = (uint8_t *)ps_malloc(len);
  if (!wav) return nullptr;
  recWriteWavHeader(wav, frames * 2);
  int16_t *pcm = (int16_t *)(wav + 44);
  // oled-12.13：off 段（以及尾部）必须显式清零，否则 ps_malloc 的 PSRAM 随机字节
  // 会被当成音频输出，形成「嘟嘟之间」的杂音爆音（铃声与忙音共用本函数）。
  memset(pcm, 0, frames * sizeof(int16_t));
  for (int c = 0; c < cycles; c++) {
    for (uint32_t i = 0; i < onFrames; i++) {
      float env = 1.0f;
      if (i < 80) env = (float)i / 80.0f;
      else if (i + 80 > onFrames) env = (float)(onFrames - i) / 80.0f;
      pcm[c * (onFrames + offFrames) + i] = (int16_t)(amp * env * sinf(2.0f * PI * freq * i / REC_RATE));
    }
  }
  *outLen = len;
  return wav;
}

/** 把 WAV 投递到功放整段队列（所有权移交 ampDonePush）。 */
static bool callPlayWav(uint8_t *wav, size_t len, const char *id) {
  if (!wav || len <= 44) { free(wav); return false; }
  AmpJob j;
  j.type = AMPREQ_DOWNLOAD;
  j.kind = AMP_BEEP;
  j.wav = wav;
  j.len = len;
  strncpy(j.id, id, sizeof(j.id) - 1);
  if (!ampDonePush(j)) { free(wav); return false; }
  return true;
}

/** 忙音：450Hz 0.35s 响 / 0.35s 停 ×3，同时停掉当前播放。 */
static void callBusyTone() {
  ampStopPlay();
  size_t len = 0;
  uint8_t *wav = callToneWav(450, 350, 350, 3, 12000, &len);
  callPlayWav(wav, len, "busy");
}

/** 退出特殊页并清理铃声资源。 */
static void callExit(bool stopAudio) {
  callRingQueued = false;
  portENTER_CRITICAL(&callEvMux);
  callRingDownloadPending = false;
  callRingDownloadDone = false;
  callRingDownloadUrl[0] = 0;
  portEXIT_CRITICAL(&callEvMux);
  callMode = CALL_NONE;
  callIncomingToken = "";
  callIncomingNumber = "";
  callIncomingName = "";
  callRingUrl = "";
  callRingUntil = 0;
  callDialBuf = "";
  callDialStatus = "";
  callDialAt = 0;
  callNoticeUntil = 0;
  if (stopAudio) ampStopPlay();
  // callRingWav 由 netTask 分配/释放，主循环不跨核 free，避免接听瞬间撞上下载。
}

/** 来电/拨号页的按键动作（服务端下发 talk_<action> 前缀，433 遥控也走这里）。 */
static void handleTalkAction(const String &act) {
  if (act.length() == 0) return;
  if (deviceRole == "slave") {
    oledToast("语音通话", "从机不支持", "", 3000);
    return;
  }
  if (act == "answer") {
    if (callMode == CALL_INCOMING) {
      callTalkSeen = "";
      callTalkToken = callIncomingToken;   // 主循环按现有 claim 链领取并开局
      callExit(false);
      drawMain();
    } else if (!callTalkActive) {
      oledToast("语音通话", "当前没有来电", "", 2500);
    }
    return;
  }
  if (act == "hangup") {
    if (callMode == CALL_INCOMING) {
      String tok = callIncomingToken;
      callExit(true);
      postJson("/api/device/esp/talk/end",
               "{\"deviceId\":\"" + deviceId + "\",\"token\":\"" + tok + "\",\"reason\":\"reject\"}");
      drawMain();
    } else if (callMode == CALL_DIAL) {
      callExit(true);
      drawMain();
    } else if (callTalkActive) {
      callTalkFinish("hangup");
      drawMain();
    } else {
      String resp;
      wsCall("POST", "/api/device/esp/call/hangup", "{\"deviceId\":\"" + deviceId + "\"}", resp, 5000);
      oledToast("语音通话", "已挂断", "", 2000);
    }
    return;
  }
  if (act == "dial") {
    if (callTalkActive || callMode == CALL_INCOMING) {
      callBusyTone();
      callNoticeText = "有来电但被拒绝（通话中忙）";
      callNoticeUntil = millis() + 5000;
      drawMain();
      return;
    }
    if (callMode == CALL_DIAL) { handleTalkAction("confirm"); return; }
    callPreemptAudio();
    callExit(false);
    callMode = CALL_DIAL;
    callDialBuf = "";
    callDialStatus = "输入 3 位号码";
    callDialAt = millis();
    callSp[1].fetchedAt = 0;
    drawMain();
    return;
  }
  if (act == "backspace") {
    if (callMode == CALL_DIAL) {
      if (callDialBuf.length()) callDialBuf.remove(callDialBuf.length() - 1);
      callDialAt = millis();
      callDialStatus = "输入 3 位号码";
      drawMain();
    }
    return;
  }
  if (act == "confirm") {
    if (callTalkActive) { callTalkFinish("hangup"); drawMain(); return; }
    if (callMode != CALL_DIAL) return;
    callDialAt = millis();
    if (callDialBuf.length() < 3) {
      callDialStatus = "号码需 3 位";
      drawMain();
      return;
    }
    callDialStatus = "拨号中…";
    drawMain();
    String resp;
    if (!wsCall("POST", "/api/device/esp/call/dial",
                "{\"deviceId\":\"" + deviceId + "\",\"number\":\"" + callDialBuf + "\"}", resp, 8000)) {
      resp = "fail|网络不可用";
    }
    resp.trim();
    if (resp.startsWith("ok|")) {
      int p = resp.indexOf('|', 3);
      String tok = p > 3 ? resp.substring(3, p) : resp.substring(3);
      if (tok.length() == 48) {
        callTalkSeen = "";
        callTalkToken = tok;
        callMode = CALL_NONE;
        callDialBuf = "";
        drawMain();
        return;
      }
    }
    const bool busy = resp.startsWith("busy|");
    String reason = (busy || resp.startsWith("fail|")) ? resp.substring(5) : "拨号失败";
    callMode = CALL_NONE;
    callDialBuf = "";
    if (busy) callBusyTone();
    oledToast(busy ? "呼叫忙" : "拨号失败", reason, "", 4000);
    drawMain();
    return;
  }
  if (act.length() == 1 && act[0] >= '0' && act[0] <= '9') {
    if (callMode == CALL_DIAL) {
      if (callDialBuf.length() < 3) {
        callDialBuf += act[0];
        callDialStatus = callDialBuf.length() == 3 ? "已输 3 位，按拨号" : "输入 3 位号码";
      }
      callDialAt = millis();
      drawMain();
    }
    return;
  }
}

void onButtonPress(int slot, const char *gesture = "single") {
  const String act = gestureActionOf(slot, gesture);
  // 闹钟响铃时先判停止，避免按键被当成翻页/HA 动作执行。
  if (stopAlarmByKey(act)) return;
  // oled-9.75：音量类动作走独立通道——只调本机音量 + 屏幕短暂显示，
  // 不打断任何进行中的功能：智能应答播放、留言连播、提问录音、思考中、
  // 应答后的跟问窗口全部原样继续。旧版这些键会落到下面的
  // 「退出语音列表 / 清跟问窗口」分支，一按就把正在播的回答掐断。
  if (isVolumeAction(act)) {
    espEvent("[key] btn=%d g=%s act=%s vol-only busy=%d phase=%d cap=%d", slot,
             gesture ? gesture : "single", act.c_str(),
             recBusy ? 1 : 0, (int)recPhase, recCapMicOpen ? 1 : 0);
    lastActionAt = millis();
    lastActivityAt = millis();
    lastPresenceAt = millis();
    wakeScreen();
    applySysActionLocal(act);
    return;
  }
  // oled-12.11：语音通话按键（talk_ 前缀）本地拦截执行，不落服务端 /press。
  if (act.startsWith("talk_")) {
    lastActionAt = millis();
    lastActivityAt = millis();
    lastPresenceAt = millis();
    wakeScreen();
    handleTalkAction(act.substring(5));
    return;
  }
  aiFollowAt = 0; aiFollowMax = 0;
  aiAnswerHoldUntil = 0;
  musicScreenUntil = 0;
  // oled-7.67：物理键也进事件日志，和 433 键一样能查到「按了哪个键、映射成什么」。
  espEvent("[key] btn=%d g=%s act=%s busy=%d phase=%d cap=%d", slot,
           gesture ? gesture : "single", act.c_str(),
           recBusy ? 1 : 0, (int)recPhase, recCapMicOpen ? 1 : 0);
  // 语音类按键（发送/删除/列表/上一条/下一条/播放）全部在本地处理，不发给服务端。
  // 放到最前面，避免列表页上的「上/下」被当成普通动作。
  if (handleRecAction(act)) return;
  // 其他按键一律退出语音列表覆盖，回到正常页面。
  if (voiceListMode) {
    if (voiceListMode == 3) { ampStopPlay(); aiBatchCount = 0; aiBatchPos = 0; aiTextHoldUntil = 0; }
    voiceListMode = 0;
  }

  // PIR peek 期间（还没开射频）：把槽位交给主循环，由它决定开射频执行还是进后台。
  if (peekMode) {
    peekActionSlot = slot;
    peekActionGesture = gesture ? gesture : "single";
    Serial.printf("[btn] peek -> execute (slot %d %s)\n", slot, peekActionGesture.c_str());
    return;
  }

  if (deviceId.isEmpty()) buildDeviceId();
  lastActionAt = millis();
  lastActivityAt = millis();
  lastPresenceAt = millis();
  wakeScreen();
  Serial.printf("[btn] slot %d %s (page %d)\n", slot, gesture ? gesture : "single", currentPage);

  // 系统动作（翻页/回首页）完全在本地执行：不占用网络，按下即出内容。
  // 服务端随每页下发 action 段（next_page/prev_page/home_page），这里直接读缓存切页。
  if (applySysActionLocal(act)) return;

  String shown = btnName[slot].length() ? btnName[slot] : (btnLabel[slot].length() ? btnLabel[slot] : "sending...");
  shown += gestureLabelOf(gesture);
  oledToast(String("Slot ") + slot, shown);
  // 注意右花括号必须最后补：7.31/7.32 写死在 page 后面，gesture 被拼到
  // 对象外面（`...,"page":1},"gesture":"single"`），服务端 body-parser 全部 400。
  String body = "{\"deviceId\":\"" + deviceId + "\",\"slot\":" + String(slot)
              + ",\"page\":" + String(currentPage);
  // 只有开了新手势才带 gesture；全关时不带，服务端按旧的单击动作执行。
  if (btnGestureActive(slot)) {
    body += ",\"gesture\":\"";
    body += (gesture && (strcmp(gesture, "double") == 0 || strcmp(gesture, "long") == 0)) ? gesture : "single";
    body += "\"";
  }
  body += "}";
  String resp = pressAction(body);
  bool ok = resp.indexOf("\"code\":0") >= 0;

  // oled-9.23 现场配对码：服务端在 press 回包 data.talkCode 带回 8 位数字，
  // 这里置覆盖屏（再按一次=服务端作废旧码生成新码→回包新码覆盖，天然实现「再按作废重生成」）。
  if (ok) {
    int tp = resp.indexOf("\"talkCode\":\"");
    if (tp >= 0) {
      tp += 12; // strlen("\"talkCode\":\"")
      String code8;
      for (int i = 0; i < 8 && tp + i < resp.length(); i++) {
        char c = resp.charAt(tp + i);
        if (c < '0' || c > '9') break;
        code8 += c;
      }
      if (code8.length() == 8) {
        // oled-9.24：覆盖屏显示期间再按一次配对键 = 退出，不再重置 2 分钟倒计时。
        // 服务端这次仍会作废旧码发新码，但我们丢弃新码直接退屏；想换码退出后再按一次即可。
        if (talkCodeUntil > millis()) {
          talkCodeUntil = 0;
          talkCodeDigits = "";
          toastUntil = 0;
          drawMain();
          Serial.printf("[talk-pair] toggled off by 2nd press\n");
          return;
        }
        talkCodeDigits = code8;
        talkCodeUntil = millis() + 120000UL; // 2 分钟
        talkCodeFootPhase = 0;               // 新码：底部提示从行首重新起滚
        talkCodeFootAt = millis();
        toastUntil = 0;
        drawTalkCode();
        Serial.printf("[talk-pair] code %s shown\n", code8.c_str());
        return;
      }
    }
  }

  // 兜底：老固件缓存里没有 action 段时，仍按服务端回执切页（本地执行）。
  if (resp.indexOf("next_page") >= 0 || resp.indexOf("prev_page") >= 0
      || resp.indexOf("home_page") >= 0) {
    int target = currentPage;
    if (resp.indexOf("next_page") >= 0) {
      if (currentPage < pageCount) target = currentPage + 1;
      else if (pageLoop) target = 1;
    } else if (resp.indexOf("prev_page") >= 0) {
      if (currentPage > 1) target = currentPage - 1;
      else if (pageLoop) target = pageCount;
    } else {
      target = 1;
    }
    toastUntil = 0;
    if (target != currentPage) switchPageLocal(target);
    return;
  }

  oledToast(String("Slot ") + slot, shown, ok ? "sent ok" : "failed, see serial");

  // 动作已下发：约 0.7 秒后（等 HA 状态机更新）立刻拉一次显示，
  // 不用等 60 秒心跳，按下后屏幕状态基本即时更新。
  if (ok) netRefreshAt = millis() + 700;
}

/**
 * 按手势分发。
 *
 * 手势动作按后台配置分发。rec_replay（oled-7.58）是唯一显式「重听当前未发送
 * 录音」的动作；record 在会话中只回「请先处理当前录音」，不再隐式重播。
 */
static void fireButtonGesture(int slot, const char *gesture) {
  const String act = gestureActionOf(slot, gesture);
  if (!act.length()) return;
  // oled-7.44：录音/采集动作统一走 handleRecAction 的点按 toggle 逻辑，
  // 不再有「长按才开始录音」的特殊分支。
  onButtonPress(slot, gesture);
}

// ------------------------------------------------------------ 433 遥控（串口模式）
//
// ASL430D 学习型接收板打卡「串口模式」后：D0(TX) 以 9600 8N1 输出 3 字节，
// 前 20 位是遥控器地址码、后 4 位是按键码（24bit）。D0 接 GPIO21。
// 串口模式不用对码，任何 EV1527 系遥控器都能解出来，所以能支持几十个键。
// 每收到一个编码就带当前页上报服务端，由后台按「设备级遥控键 × 当前页按键」
// 决定做什么；翻页这类系统动作由固件本地执行，不额外等网络往返。
HardwareSerial rfSerial(1);

static uint8_t rfBuf[3];
static uint8_t rfLen = 0;
static uint32_t rfLastByteAt = 0;
static uint32_t rfLastCode = 0;
static uint32_t rfLastAt = 0;
static const uint32_t RF_REPEAT_MS = 700;   // 长按时重复帧的去重窗口
// oled-12.18：串口 RX 缓冲（默认 256 = 266ms 容错）。见 rfBegin()。
static const int RF_RX_BUF = 2048;
// oled-12.18：接收诊断。设备日志环只有 32 条，播放时 [sub] 绘图每秒好几条会把它冲刷掉，
// 「按了没反应」到底是没收到字节、还是收到了但字节流被截断成残码，必须靠聚合计数说清。
static uint32_t rfDiagBytesSnap = 0; // 上次输出时的累计字节数（复用 rfByteCount 求增量）
static uint32_t rfDiagFrames = 0;   // 拼成的完整 3 字节帧
static uint32_t rfDiagBad = 0;      // 既非已学习码、相位也纠正不出来的残码帧
static uint32_t rfDiagAt = 0;       // 上次输出时刻（10 秒窗口）
static uint32_t rfDiagIdleAt = 0;   // 上次强制输出时刻（60 秒，全 0 也打一条）
static uint32_t rfLoopMax = 0;      // 本窗口内主循环最长间隔（ms）
static uint32_t rfLoopLast = 0;     // 上一轮 loop 时刻
// oled-7.82：段边界改为按实测帧间隔自适应（见 rfSegGap()）。
// 7.74 的固定 250ms「同一次按住」窗口是个死结：它同时承担「续帧合并」和
// 「长按计时续接」两件事，于是快速双击的两下被合并成一次按住 ——
// ① 第二下不足 250ms 就判不出双击，退化成单击；
// ② 长按的计时起点仍是第一下，第二下只要再按 350ms 就「满 700ms」→ 双击变长按。
// 现在：段边界只负责切段（帧间隔 ×2.5，夹 60~150ms），长按只按本段首帧计时，绝不跨段。
// oled-7.67：缓存每个 433 code 的 single 手势动作名。只用来判断
// 「采集中这一下是不是停止键」，避免把双击=切词的键误当成停止键立即放行。
#define RF_ACT_CACHE 12
static uint32_t rfActCode[RF_ACT_CACHE] = {0};
static char     rfActSingle[RF_ACT_CACHE][24] = {0};
static uint8_t  rfActCount = 0;

static void rfBegin() {
  if (PIN_RF433_DATA < 0) return;
  // oled-12.18：9600bps 下默认 256 字节 RX 缓冲只够 266ms。主循环一轮被常驻 KWS
  // 推理 / MP3 软解 / 流下载 / 绘图拖过 266ms，串口就丢字节，解出来的码变成位移残码
  // （实测 0x56DCC0=0xADB981>>1、0x056DCC=0x56DCC0>>4），表现为遥控时灵时不灵、
  // 播放音乐时几乎必失灵。放到 2048 字节 → 容错窗口 2.1 秒。
  rfSerial.setRxBufferSize(RF_RX_BUF);
  rfSerial.begin(9600, SERIAL_8N1, PIN_RF433_DATA, -1);
  Serial.printf("[rf] uart ready: GPIO%d @9600 rxbuf=%d\n", PIN_RF433_DATA, (int)RF_RX_BUF);
}

static bool postRfCode(const String &hex, String &out, const char *gesture = "") {
  if (WiFi.status() != WL_CONNECTED) return false;
  // 带上当前页：同一个遥控键在不同页面可以配置不同动作。
  String path = "/api/device/esp/rf?format=text&deviceId=" + deviceId + "&code=0x" + hex
                + "&page=" + String(currentPage);
  if (gesture && gesture[0]) path += "&gesture=" + String(gesture);
  // oled-7.82：每次按键都在 pollRf 里同步发这个请求，5s 超时会把主循环钉死，
  // 期间串口帧全积压。正常请求 <100ms，卡到 1.2s 就当网络不通。走 WS 后同样限 1.2s。
  return wsCall("POST", path, String(), out, 1200);
}

static void handleRfCode(uint32_t code, const char *gesture = "") {
  uint32_t now = millis();
  // 旧路径（没配手势）保留 700ms 去重，防止按住时重复帧连续触发；
  // 手势路径由 burst/长按状态机去重，双击的第二下必须放行。
  if (!gesture || !gesture[0]) {
    if (code == rfLastCode && now - rfLastAt < RF_REPEAT_MS) { rfLastAt = now; return; }
  }
  rfLastCode = code;
  rfLastAt = now;
  if (deviceId.isEmpty()) buildDeviceId();
  char hex[9];
  snprintf(hex, sizeof(hex), "%06lX", (unsigned long)code);
  Serial.printf("[rf] code 0x%s %s\n", hex, gesture && gesture[0] ? gesture : "press");
  // oled-7.67：按键全过程可观测。此前只有 Serial.printf，后台看不到
  // 「按了哪个键、识别成什么手势、当时录音状态是什么」，问题重复查不清。
  espEvent("[key] rf=0x%s g=%s busy=%d phase=%d cap=%d", hex,
           gesture && gesture[0] ? gesture : "press",
           recBusy ? 1 : 0, (int)recPhase, recCapMicOpen ? 1 : 0);
  // oled-9.8：433 遥控也属于「任意键」。响铃时 any_key 模式直接停止并回报 done，
  // 不再把按键当普通动作下发/执行（旧版绕过 stopAlarmByKey → 执行录音只 ampStopPlay、
  // 不发 done 回报，服务端队列任务仍在，约 25 秒后又重发同一闹钟再次响铃）。
  if (alarmRinging && alarmStopMode == 1) {
    stopAlarmByKey("rf_any_key");
    return;
  }
  lastActivityAt = millis();
  wakeScreen();
  String resp;
  if (!postRfCode(String(hex), resp, gesture)) {
    oledToast("433 遥控", String("0x") + hex, "网络不可用");
    return;
  }
  resp.trim();
  if (resp.startsWith("sys|")) {
    // oled-9.8：assigned_key 模式仅 alarm_stop 动作停止闹钟（any_key 已在上方拦截）。
    if (stopAlarmByKey(resp.substring(4))) return;
    if (!applySysActionLocal(resp.substring(4))) {
      oledToast("433 遥控", String("0x") + hex, "动作无效");
    }
    return;
  }
  // 录音类动作由设备本地执行：服务端只回动作名，播放/切条/列表都在固件里跑。
  if (resp.startsWith("rec|")) {
    String act = resp.substring(4);
    act.trim();
    // oled-9.8：433 触发的本地录音动作也先判闹钟停止，避免绕过停止逻辑把响铃清掉却不回报 done。
    if (stopAlarmByKey(act)) return;
    // oled-7.67：记住该 code 的单击动作，采集中据此判断要不要立即放行停止。
    if (gesture && gesture[0] && !strcmp(gesture, "single")) {
      bool found = false;
      for (uint8_t i = 0; i < rfActCount; i++) {
        if (rfActCode[i] == code) {
          strncpy(rfActSingle[i], act.c_str(), sizeof(rfActSingle[i]) - 1);
          rfActSingle[i][sizeof(rfActSingle[i]) - 1] = 0;
          found = true;
          break;
        }
      }
      if (!found && rfActCount < RF_ACT_CACHE) {
        rfActCode[rfActCount] = code;
        strncpy(rfActSingle[rfActCount], act.c_str(), sizeof(rfActSingle[0]) - 1);
        rfActSingle[rfActCount][sizeof(rfActSingle[0]) - 1] = 0;
        rfActCount++;
      }
    }
    // oled-7.44：433 点按也能录音/采集（toggle），不再要求长按物理键。
    if (handleRecAction(act)) return;
    oledToast("433 遥控", String("0x") + hex, "动作无效");
    return;
  }
  // oled-12.11：433 遥控也能绑语音通话动作（talk|answer / talk|0 …）。
  if (resp.startsWith("talk|")) {
    handleTalkAction(resp.substring(5));
    return;
  }
  if (resp == "none" || resp.length() == 0) {
    // 未绑定：把编码显示出来，方便后台「学习」时对照。
    oledToast("433 未绑定", String("0x") + hex, "后台添加该编码");
    return;
  }
  if (resp.startsWith("fail")) {
    // 服务端把失败原因跟在 fail| 后面（如 HA 实体域不支持该动作），
    // 直接显示在屏幕上，不用再回后台翻日志。
    String reason = resp.startsWith("fail|") ? resp.substring(5) : String("执行失败");
    if (reason.length() == 0) reason = "执行失败";
    oledToast("433 失败", String("0x") + hex, reason, 4000);
    return;
  }
  oledToast("433 遥控", String("0x") + hex, "sent ok");
  netRefreshAt = millis() + 700;
}

// 一次按下 = 一段连续帧。同一帧会重复很多次，偶发错位只污染其中几帧，
// 所以按「整段多数投票」取最可信的编码，而不是逐帧上报。
static uint32_t rfTallyCode[4];
static uint8_t rfTallyCount[4];
static uint8_t rfTallyLen = 0;
static uint32_t rfBurstAt = 0;          // 最近一帧的时间（段内/静默判据）
static bool rfStuck = false;            // 连续 >5s 视为卡键
// oled-7.82：段内统计。长按只看本段首帧到当前，绝不跨段累计。
static uint32_t rfSegGapEma  = 0;       // 帧间隔指数均值，段边界由它推出来
static uint32_t rfSegFirst   = 0;       // 本段第一帧时间（长按计时起点）
static uint32_t rfSegFrames  = 0;       // 本段帧数
static uint32_t rfSegMaxGap  = 0;       // 本段最大帧间隔（诊断用）
static uint32_t rfFrameAt    = 0;       // 上一帧完成时间
static bool     rfSegLongFired = false; // 本段长按已触发
static uint32_t rfTapCode = 0;          // 已结算、等第二下的那一击
static uint32_t rfTapAt   = 0;          // 那一击的最后一帧时间

// oled-12.17：冷启动「按好几次才灵」的两个补丁状态。
// 现象：刚上电/久不按的时候，接收板出码很稀（实测碎片帧间隔 121~183ms，而当时的
// 段边界只有 60ms），每帧都被切成独立一段、times=1，然后被「times<2 丢弃」整段扔掉；
// 热起来后一次按下能出 11~17 帧、间隔 40~50ms，才一次到位。
// ① 待定桶：1 帧段不再立即丢，先进桶；RF_PEND_MS 内还有同码碎片就累计帧数，到期结算。
// ② 相位残码：同一段里能同时收到 0xADB981 的 >>3(0x15B730) 与 <<2(0xB6E604)，
//    说明串口采样相偏把整码移位了，见 rfFixPhase()。
static const uint32_t RF_PEND_MS        = 300;   // 碎片合并窗口（碎片间隔实测 ≤183ms）
static const uint32_t RF_FRAG_GUARD_MS  = 700;   // 结算后同码碎片的静默期（同一次按住的尾巴）
static uint32_t rfPendCode   = 0;       // 待定桶里的编码（0 = 空桶）
static uint32_t rfPendFirst  = 0;       // 桶内第一帧时间（段长/长按起点）
static uint32_t rfPendAt     = 0;       // 桶内最后一帧时间（到期判据）
static uint32_t rfPendMaxGap = 0;       // 桶内最大碎片间隔（诊断）
static uint16_t rfPendFrames = 0;       // 桶内累计帧数
static uint32_t rfFiredCode  = 0;       // 上次已结算（或挂起待双击）的编码
static uint32_t rfFiredAt    = 0;       // 上次结算时间
static bool     rfFiredByFrag = false;  // 上次结算来自碎片合并（用于挡住紧随其后的健康段）
static uint32_t rfFixLogCode = 0;       // 相位纠正日志限流
static uint32_t rfFixLogAt   = 0;

// oled-7.82：段边界 = 帧间隔均值 ×2.5，夹在 60~150ms。
// 按住时帧间隔通常 25~50ms → 边界 60~125ms，人手双击的松开间隔一般 ≥60ms，
// 因此两下能分开；帧率偏慢的遥控会自动放宽边界，不会把一次按住切碎。
static uint32_t rfSegGap() {
  uint32_t v = rfSegGapEma ? (rfSegGapEma * 5) / 2 : 75;
  if (v < 60) v = 60;
  if (v > 150) v = 150;
  return v;
}

static uint32_t rfTallyBest() {
  uint8_t best = 0;
  for (uint8_t i = 1; i < rfTallyLen; i++) {
    if (rfTallyCount[i] > rfTallyCount[best]) best = i;
  }
  return rfTallyLen ? rfTallyCode[best] : 0;
}

/** 一段连续帧结束：按该编码的手势开关决定单击/等待双击/忽略。 */
static void rfSettleTap(uint32_t code, uint32_t segFirst, uint32_t segEnd,
                        uint32_t frames, uint32_t maxgap) {
  RfGestureCfg *g = rfGestureFind(code);
  if (!g || (!g->single && !g->dbl && !g->lng)) {
    // 未配置手势：沿用旧行为，一段帧 = 一次按下。
    handleRfCode(code, "");
    rfTapCode = 0;
    return;
  }
  // oled-7.67：只有单击动作确实是「停止」的键，采集中才跳过双击挂起立即放行。
  // 配了双击的键原本要把第一下挂起 500ms 等第二下，期间一帧抖动就被判成
  // 双击（=发送），停止请求永远到不了 recStopReq，只能跑到 30s 上限。
  int stopActIdx = -1;
  for (uint8_t i = 0; i < rfActCount; i++) {
    if (rfActCode[i] == code && !strcmp(rfActSingle[i], "record")) {
      stopActIdx = (int)i;
      break;
    }
  }
  if (recBusy && recCapMicOpen && g->dbl && stopActIdx >= 0) {
    char hex[9];
    snprintf(hex, sizeof(hex), "%06lX", (unsigned long)code);
    // oled-7.68：停止是纯本地动作，绝不能走 postRfCode 的 HTTP 往返。
    espEvent("[key] rf=%s gesture=single(immediate-stop) cap=%d act=%s",
             hex, 1, rfActSingle[stopActIdx]);
    handleRecAction(String(rfActSingle[stopActIdx]));
    rfTapCode = 0;
    return;
  }
  // oled-7.82：双击判据不再要求「新的一次按住」——只看上一击是否还没被消费。
  // gap 用「本段首帧 − 上一击末帧」，就是两次按下之间真正松开的时长。
  uint32_t gapToPrev = (segFirst >= rfTapAt) ? (segFirst - rfTapAt) : 0xFFFFFFFFu;
  if (g->dbl && rfTapCode == code && gapToPrev <= BTN_DOUBLE_GAP_MS) {
    rfTapCode = 0;
    espEvent("[key] rf=0x%06lX g=double gap=%ums span=%ums frames=%u",
             (unsigned long)code, (unsigned)gapToPrev,
             (unsigned)(segEnd - segFirst), (unsigned)frames);
    handleRfCode(code, "double");
    return;
  }
  // 不是双击：上一击若还没消费且已经超过双击窗口（或换了个键），先补发它的单击，
  // 不能直接覆盖 rfTapCode —— 否则「点一下 A，半秒后再点一下 A」会吞掉前面那一下。
  if (rfTapCode && (rfTapCode != code || gapToPrev > BTN_DOUBLE_GAP_MS)) {
    uint32_t prev = rfTapCode;
    rfTapCode = 0;
    RfGestureCfg *gp = rfGestureFind(prev);
    if (gp && gp->single) handleRfCode(prev, "single");
  }
  // 第一下先挂起，等 500ms 内有没有第二下；没等到再补发单击。
  rfTapCode = code;
  rfTapAt = segEnd;
  // 段长/帧数/最大间隔全部落日志：下次手感不对能直接从数值判断是段被切碎还是帧丢多了。
  espEvent("[key] rf=0x%06lX g=tap span=%ums frames=%u maxgap=%u gap=%u",
           (unsigned long)code, (unsigned)(segEnd - segFirst),
           (unsigned)frames, (unsigned)maxgap, (unsigned)rfSegGap());
}

static void rfTallyPush(uint32_t code) {
  for (uint8_t i = 0; i < rfTallyLen; i++) {
    if (rfTallyCode[i] == code) {
      if (rfTallyCount[i] < 200) rfTallyCount[i]++;
      return;
    }
  }
  if (rfTallyLen < 4) {
    rfTallyCode[rfTallyLen] = code;
    rfTallyCount[rfTallyLen] = 1;
    rfTallyLen++;
  }
}

/** oled-12.17：字节相位纠正。
 *  串口按 3 字节一组取码，一帧 24bit；上电采样相偏会让整码整体左/右移 1~3 位，
 *  解出来的码既学不到也匹配不上（1204 房间实测 0x15B730 / 0xB6E604 都是 0xADB981 的残码）。
 *  规则：本身已学过的码不动；1~3 位位移里必须唯一命中一个已学习编码才采信，有歧义就不改。 */
static uint32_t rfFixPhase(uint32_t code) {
  if (!code || rfGestureFind(code)) return code;
  uint32_t hit = 0;
  for (int i = 0; i < rfGestureCount; i++) {
    uint32_t l = rfGestures[i].code;
    if (!l) continue;
    for (uint8_t s = 1; s <= 3; s++) {
      if (code == (l >> s) || code == ((l << s) & 0xFFFFFFu)) {
        if (hit && hit != l) return code;   // 命中两个以上：无法确定，保持原样
        hit = l;
        break;
      }
    }
  }
  return hit ? hit : code;
}

/** oled-12.17：待定桶到期结算。
 *  累计 ≥2 帧 = 一次真实按下；只有 1 帧时仅放行已学习编码（冷启动第一按往往只有 1 帧）。 */
static void rfPendFlush() {
  if (!rfPendCode) return;
  uint32_t code   = rfPendCode;
  uint32_t first  = rfPendFirst;
  uint32_t end    = rfPendAt;
  uint32_t frames = rfPendFrames;
  uint32_t maxgap = rfPendMaxGap;
  rfPendCode = 0;
  rfPendFrames = 0;
  rfPendMaxGap = 0;
  uint32_t now = millis();
  // 刚结算过同码：这一帧是同一次按住继续在冒碎片，不能再来一次动作。
  if (rfFiredCode == code && now - rfFiredAt < RF_FRAG_GUARD_MS) {
    rfFiredAt = now;
    rfFiredByFrag = true;
    espEvent("[key] rf=0x%06lX g=merge frames=%u", (unsigned long)code, (unsigned)frames);
    return;
  }
  if (frames < 2 && !rfGestureFind(code)) {
    espEvent("[key] rf=0x%06lX g=drop times=%u 未学习", (unsigned long)code, (unsigned)frames);
    return;
  }
  rfFiredCode = code;
  rfFiredAt = now;
  rfFiredByFrag = true;
  rfSettleTap(code, first, end, frames, maxgap);
}

/** oled-12.17：1 帧碎片段入桶。换编码说明上一次按下已结束，先把旧桶结掉。 */
static void rfPendPush(uint32_t code, uint32_t segFirst, uint32_t segEnd,
                       uint32_t frames, uint32_t maxgap) {
  if (rfPendCode && rfPendCode != code) rfPendFlush();
  if (!rfPendCode) {
    rfPendCode   = code;
    rfPendFirst  = segFirst;
    rfPendFrames = 0;
    rfPendMaxGap = 0;
  }
  if (rfPendFrames) {
    uint32_t d = (segFirst >= rfPendAt) ? (segFirst - rfPendAt) : 0;
    if (d > rfPendMaxGap) rfPendMaxGap = d;
  }
  if (maxgap > rfPendMaxGap) rfPendMaxGap = maxgap;
  rfPendFrames = (uint16_t)(rfPendFrames + frames);
  rfPendAt = segEnd;
}

static void pollRf() {
  if (PIN_RF433_DATA < 0) return;
  // oled-12.18：主循环节拍统计。pollRf 已提到 loop 最前，这个间隔≈一轮 loop 耗时。
  uint32_t loopNow = millis();
  if (rfLoopLast) {
    uint32_t d = loopNow - rfLoopLast;
    if (d > rfLoopMax) rfLoopMax = d;
  }
  rfLoopLast = loopNow;
  // oled-12.18：聚合诊断。10 秒窗口内「收到字节 / 拼成帧 / 残码」任一非零就报一条，
  // 完全空闲则 60 秒报一条（证明链路还活着）。这样不会被 [sub] 绘图日志冲掉。
  if (loopNow - rfDiagAt >= 10000) {
    uint32_t dBytes = rfByteCount - rfDiagBytesSnap;
    bool busy = dBytes || rfDiagFrames || rfDiagBad || rfLoopMax >= 250;
    if (busy || loopNow - rfDiagIdleAt >= 60000) {
      espEvent("[rf] rxB=%u frames=%u bad=%u maxLoop=%ums",
               (unsigned)dBytes, (unsigned)rfDiagFrames, (unsigned)rfDiagBad,
               (unsigned)rfLoopMax);
      rfDiagIdleAt = loopNow;
      rfDiagBytesSnap = rfByteCount;
      rfDiagFrames = 0;
      rfDiagBad = 0;
      rfLoopMax = 0;
    }
    rfDiagAt = loopNow;
  }
  while (rfSerial.available() > 0) {
    uint8_t ch = (uint8_t)rfSerial.read();
    uint32_t now = millis();
    rfByteCount++;
    // 两个数据包之间一定有空闲，>60ms 就把缓冲清空重新对齐。
    if (rfLen > 0 && now - rfLastByteAt > 60) rfLen = 0;
    // 卡键静默 1 秒后恢复：在刷新 rfBurstAt 之前判断上一段的结束时间。
    if (rfTallyLen == 0 && rfStuck && now - rfBurstAt > 1000) rfStuck = false;
    rfLastByteAt = now;
    rfBurstAt = now;
    rfBuf[rfLen++] = ch;
    if (rfLen >= 3) {
      rfLen = 0;
      uint32_t code = ((uint32_t)rfBuf[0] << 16) | ((uint32_t)rfBuf[1] << 8) | rfBuf[2];
      if (code != 0) {
        // oled-12.17：先做相位纠正再进统计，否则同一段里各帧位移量不同，
        // 会被多数投票投成好几个编码，永远凑不够 times≥2。
        uint32_t raw = code;
        code = rfFixPhase(code);
        rfDiagFrames++;
        if (code == raw && !rfGestureFind(code)) rfDiagBad++;   // 陌生码或纠正不出来的残码
        if (code != raw) {
          if (raw != rfFixLogCode || now - rfFixLogAt > 3000) {
            rfFixLogCode = raw;
            rfFixLogAt = now;
            espEvent("[key] rf=0x%06lX 相位纠正 -> 0x%06lX",
                     (unsigned long)raw, (unsigned long)code);
          }
        }
        // oled-7.82：段内统计。段边界留到主循环末尾按实测帧间隔判定，
        // 这里只累计帧数、首帧时间和最大帧间隔（诊断 + 长按计时）。
        if (rfSegFrames == 0) {
          rfSegFirst = now;
          rfSegMaxGap = 0;
          rfSegLongFired = false;
        } else {
          uint32_t d = now - rfFrameAt;
          if (d > rfSegMaxGap) rfSegMaxGap = d;
          // 只统计按住期间的帧间隔，松手的长间隔不参与自适应。
          if (d <= 200) rfSegGapEma = rfSegGapEma ? (rfSegGapEma * 3 + d) / 4 : d;
        }
        rfFrameAt = now;
        rfSegFrames++;
        rfTallyPush(code);
      }
    }
  }

  uint32_t now = millis();
  uint32_t gapMs = rfSegGap();

  // 长按：只按「本段首帧」计时，绝不跨段累计 —— 双击的两下各算各的，
  // 第二下不会再因为第一下的时间而提前凑满 700ms。
  if (rfSegFrames > 0 && now - rfBurstAt <= gapMs) {
    if (now - rfSegFirst > 5000) rfStuck = true;
    if (!rfStuck && !rfSegLongFired) {
      uint32_t code = rfTallyBest();
      RfGestureCfg *g = rfGestureFind(code);
      if (g && g->lng && now - rfSegFirst >= BTN_LONG_MS) {
        rfSegLongFired = true;
        rfTapCode = 0;                      // 长按作废单击/双击候选
        rfFiredCode = code;
        rfFiredAt = now;
        rfFiredByFrag = false;
        espEvent("[key] rf=0x%06lX g=long span=%ums frames=%u maxgap=%u gap=%u",
                 (unsigned long)code, (unsigned)(now - rfSegFirst),
                 (unsigned)rfSegFrames, (unsigned)rfSegMaxGap, (unsigned)gapMs);
        handleRfCode(code, "long");
      }
    }
  }

  // 一段帧结束：多数投票定编码，再按手势开关决定单击/双击/丢弃。
  if (rfTallyLen > 0 && now - rfBurstAt > gapMs) {
    uint32_t code   = rfTallyBest();
    uint8_t times   = 0;
    for (uint8_t i = 0; i < rfTallyLen; i++) {
      if (rfTallyCode[i] == code) { times = rfTallyCount[i]; break; }
    }
    uint32_t segFirst = rfSegFirst;
    uint32_t segEnd   = rfBurstAt;
    uint32_t frames   = rfSegFrames;
    uint32_t maxgap   = rfSegMaxGap;
    bool longFired    = rfSegLongFired;
    rfTallyLen = 0;
    rfSegFrames = 0;
    rfSegLongFired = false;
    if (!rfStuck) {
      if (code == 0) {
        // 全 0 帧，没有任何信息。
      } else if (times >= 2) {
        // 健康段：与旧版一致。紧跟在同码碎片结算之后的健康段属于同一次按住，
        // 直接并掉（只挡「碎片→健康」这一种，健康→健康的双击判定完全不受影响）。
        if (rfPendCode == code) { rfPendCode = 0; rfPendFrames = 0; }
        if (rfFiredByFrag && rfFiredCode == code && now - rfFiredAt < RF_FRAG_GUARD_MS) {
          rfFiredAt = now;                  // 同一次按住还在继续，续期
          espEvent("[key] rf=0x%06lX g=merge frames=%u（碎片后接健康段）",
                   (unsigned long)code, (unsigned)frames);
        } else if (!longFired) {
          rfFiredCode = code;
          rfFiredAt = now;
          rfFiredByFrag = false;
          rfSettleTap(code, segFirst, segEnd, frames, maxgap);
        }
      } else {
        // oled-12.17：单帧碎片不再当场丢弃，进待定桶等合并（冷启动主要走这里）。
        rfPendPush(code, segFirst, segEnd, frames, maxgap);
      }
    }
  }

  // oled-12.17：待定桶到期（RF_PEND_MS 内没有同码新碎片），按累计帧数结算。
  if (rfPendCode && now - rfPendAt >= RF_PEND_MS) rfPendFlush();

  // 双击等待超时：没等到第二下，按单击补发（只开双击则不触发）。
  // 段还在接收时（rfTallyLen > 0）不能补发，否则会先单击又双击。
  if (rfTapCode && rfTallyLen == 0 && now - rfTapAt >= BTN_DOUBLE_GAP_MS) {
    uint32_t code = rfTapCode;
    rfTapCode = 0;
    RfGestureCfg *g = rfGestureFind(code);
    if (g && g->single) {
      rfFiredCode = code;
      rfFiredAt = now;
      rfFiredByFrag = false;
      handleRfCode(code, "single");
    }
  }
}

// ------------------------------------------------------------ 旧阻塞式录音（保留兼容，当前无调用点）
//
// 老版「按住录音、松开上传」的阻塞式实现，oled-7.44 起录音改为点按 toggle、
// 走下面的非阻塞采集；长按已开放给后台配置任意手势。保留函数仅供历史对照。

static void recWriteLe16(uint8_t *p, uint16_t v) {
  p[0] = (uint8_t)(v & 0xFF);
  p[1] = (uint8_t)((v >> 8) & 0xFF);
}

static void recWriteLe32(uint8_t *p, uint32_t v) {
  p[0] = (uint8_t)(v & 0xFF);
  p[1] = (uint8_t)((v >> 8) & 0xFF);
  p[2] = (uint8_t)((v >> 16) & 0xFF);
  p[3] = (uint8_t)((v >> 24) & 0xFF);
}

static void recWriteWavHeader(uint8_t *p, uint32_t dataLen) {
  memcpy(p, "RIFF", 4);
  recWriteLe32(p + 4, 36 + dataLen);
  memcpy(p + 8, "WAVEfmt ", 8);
  recWriteLe32(p + 16, 16);
  recWriteLe16(p + 20, 1);              // PCM
  recWriteLe16(p + 22, 1);              // 单声道
  recWriteLe32(p + 24, REC_RATE);
  recWriteLe32(p + 28, REC_RATE * 2);   // byte rate
  recWriteLe16(p + 32, 2);              // block align
  recWriteLe16(p + 34, 16);             // bits per sample
  memcpy(p + 36, "data", 4);
  recWriteLe32(p + 40, dataLen);
}


static bool recUpload(const uint8_t *data, size_t len, int slot, uint32_t ms) {
  if (WiFi.status() != WL_CONNECTED) return false;
  String url = serverBase + "/api/device/esp/audio?deviceId=" + deviceId
      + "&slot=" + String(slot) + "&ms=" + String(ms);
  WiFiClient client;
  HTTPClient http;
  http.setTimeout(20000);
  if (!http.begin(client, url)) return false;
  http.addHeader("Content-Type", "audio/wav");
  int code = http.POST((uint8_t *)data, len);
  String body = code > 0 ? http.getString() : String();
  http.end();
  espEvent("[rec] upload slot=%d bytes=%u HTTP=%d %s", slot, (unsigned)len, code,
           body.length() ? body.substring(0, 60).c_str() : "-");
  return code == 200;
}


// ------------------------------------------------------------ 非阻塞录音采集
// 留言 / 智能提问 / 远程现场录音共用同一套采样与后处理，由主循环分片驱动，
// 物理键和 433 的停止信号能及时处理（阻塞式采集里主循环卡住，遥控第二下根本收不到）。
//
// 全链路唯一的录音后处理：先去直流，再保留固定增益后的真实电平，禁止整段峰值归一化。
// 留言、AI 提问、唤醒诊断都走这里，保证录音文件与模型输入同源。
// 返回高通后的峰值，供 [rec] 总账日志判断是「说话声太小」还是「采样丢了」。
static int32_t recPostProcess(uint8_t *buf, size_t len) {
  if (len < 4) return 0;
  size_t count = len / 2;
  int16_t *pcm = (int16_t *)(buf + 44);
  const float hpA = 1.0f / (1.0f + 2.0f * PI * 40.0f / (float)REC_RATE);
  float   yPrev = 0.0f;
  int32_t xPrev = pcm[0];
  for (size_t i = 0; i < count; i++) {
    int32_t x = pcm[i];
    float y = hpA * (yPrev + (float)x - (float)xPrev);
    xPrev = x;
    yPrev = y;
    int32_t v = (int32_t)y;
    if (v > 32767) v = 32767;
    else if (v < -32768) v = -32768;
    pcm[i] = (int16_t)v;
  }
  int32_t peak = 1;
  for (size_t i = 0; i < count; i++) {
    int32_t v = pcm[i] < 0 ? -(int32_t)pcm[i] : pcm[i];
    if (v > peak) peak = v;
  }
  // 旧逻辑按整段 peak 归一化到 30000，安静房间没有语音时会把电子底噪放大几十倍。
  // 这里不再自动增益，保持真实采样电平，避免把底噪一起放大。
  return peak;
}


// ================= 常驻语音识别（Edge Impulse 离线模型） =================
// 训练侧：16kHz、1 秒窗、MFCC 13×50，三分类标签 noise/unknown/wake（oled-9.19）。
// 这里复用 INMP441 采集链路：环形缓冲保留最近 1 秒，每 500ms 推理一次。
// 结果只做屏幕提示 + 日志上报，不触发任何设备动作（后续再扩动作映射）。
static const uint32_t KWS_INFER_SAMPLES = 16000;      // 1 秒窗，与训练一致
static const uint32_t KWS_INFER_HOP     = 4000;       // 250ms 推理一次（覆盖更密，减少漏识别）
static const float    KWS_INFER_MIN_CONF = 0.65f;     // 单窗直接命中阈值
static const float    KWS_INFER_SOFT_CONF = 0.55f;    // 软阈值：连续两窗同标签也命中
static const uint32_t KWS_SOFT_GAP_MS   = 1500;       // 两窗确认的最大间隔
static const uint32_t KWS_HIT_GAP_MS    = 3000;       // 同一结果提示冷却
static int16_t *kwsInRing = nullptr;   // PSRAM：最近 1 秒
static int16_t *kwsInWin  = nullptr;   // PSRAM：推理用连续副本
static size_t   kwsInPos = 0;
static uint32_t kwsInSinceHop = 0;
static uint32_t kwsInLastHit = 0;
static bool     kwsInMicOpen = false;
static bool     kwsInWarned = false;
static char     kwsCandLab[8] = { 0 };  // 软阈值候选标签
static uint32_t kwsCandAt = 0;
// 40Hz 高通（与训练前处理一致），状态跨块连续。
static float    kwsInHpY = 0.0f;
static int32_t  kwsInHpX = 0;
static bool     kwsInHpInit = false;

// 诊断快照双槽：主循环只复制，netTask 分块发送；不占录音缓冲、不新增任务栈。
static uint8_t *kwsDiagBuffers[2] = { nullptr, nullptr };
static uint8_t kwsDiagStates[2] = { 0, 0 }; // 0 empty, 1 copying, 2 ready, 3 sending
static char kwsDiagQueries[2][256];
static uint32_t kwsDiagCapturedAt[2] = { 0, 0 };
static portMUX_TYPE kwsDiagMux = portMUX_INITIALIZER_UNLOCKED;
static uint32_t kwsDiagLastCapture = 0;
static bool kwsDiagAllocated = false;

static bool kwsDiagAudioBusy() {
  return ampBusy() || streamActive || recCapMicOpen || recAmpOpen || aiPendingUntil
      || otaInProgress || portal || peekMode;
}

static void kwsDiagCapture(const char *lab, float conf, int32_t peak, float gain) {
  if (!kwsDiagnostic) return;
  const uint32_t now = millis();
  if (kwsDiagLastCapture && now - kwsDiagLastCapture < 10000) {
    espEvent("[kws-diag] skip interval");
    return;
  }
  kwsDiagLastCapture = now;
  if (!kwsDiagAllocated) {
    kwsDiagAllocated = true;
    for (int i = 0; i < 2; i++) kwsDiagBuffers[i] = (uint8_t *)ps_malloc(32044);
  }
  int slot = -1;
  portENTER_CRITICAL(&kwsDiagMux);
  for (int i = 0; i < 2; i++) {
    if (kwsDiagBuffers[i] && kwsDiagStates[i] == 0) { slot = i; kwsDiagStates[i] = 1; break; }
  }
  portEXIT_CRITICAL(&kwsDiagMux);
  if (slot < 0) { espEvent("[kws-diag] skip queue/memory"); return; }
  recWriteWavHeader(kwsDiagBuffers[slot], 32000);
  memcpy(kwsDiagBuffers[slot] + 44, kwsInWin, 32000);
  char eventId[32];
  snprintf(eventId, sizeof(eventId), "%08x-%u", (unsigned)espLogBootId, (unsigned)now);
  const bool playing = ampBusy() || streamActive || recAmpOpen;
  snprintf(kwsDiagQueries[slot], sizeof(kwsDiagQueries[slot]),
      "&eventId=%s&label=%s&conf=%.4f&peak=%ld&gain=%.3f&playing=%d&firmware=%s",
      eventId, lab, conf, (long)peak, gain, playing ? 1 : 0, APP_VER);
  kwsDiagCapturedAt[slot] = now;
  portENTER_CRITICAL(&kwsDiagMux);
  kwsDiagStates[slot] = 2;
  portEXIT_CRITICAL(&kwsDiagMux);
  espEvent("[kws-diag] captured event=%s label=%s conf=%.2f", eventId, lab, conf);
}

// oled-9.18: 每轮最多4个1KB非阻塞分片/2ms，不改变netTask的200ms节拍。
// 先尝试进展再判空闲超时，避免同任务其他HTTP占时被误判；总时长仍有30s硬上限。
static void kwsDiagNetService() {
  static WiFiClient client;
  static int slot = -1;
  static size_t sent = 0;
  static uint32_t started = 0;
  static String header;
  static size_t headerSent = 0;
  static String statusLine;
  static uint32_t lastProgress = 0;
  auto finish = [&](const char *reason, int code = 0) {
    espEvent("[kws-diag] %s stage=%s bytes=%u/32044 hdr=%u ms=%u code=%d",
        reason, headerSent < header.length() ? "header" : sent < 32044 ? "body" : "response",
        (unsigned)sent, (unsigned)headerSent, (unsigned)(millis() - started), code);
    client.stop();
    portENTER_CRITICAL(&kwsDiagMux); kwsDiagStates[slot] = 0; portEXIT_CRITICAL(&kwsDiagMux);
    slot = -1;
    header = ""; statusLine = "";
  };
  const uint32_t now = millis();
  if (!kwsDiagnostic || kwsDiagAudioBusy() || !netEnabled || WiFi.status() != WL_CONNECTED) {
    if (slot >= 0) {
      finish("cancel audio/offline/disabled");
    }
    // 关闭开关清空待发；音频忙时保留最多60秒，之后丢弃。
    portENTER_CRITICAL(&kwsDiagMux);
    for (int i = 0; i < 2; i++) {
      if (kwsDiagStates[i] == 2 && (!kwsDiagnostic || now - kwsDiagCapturedAt[i] > 60000)) kwsDiagStates[i] = 0;
    }
    portEXIT_CRITICAL(&kwsDiagMux);
    return;
  }
  if (slot < 0) {
    portENTER_CRITICAL(&kwsDiagMux);
    for (int i = 0; i < 2; i++) {
      if (kwsDiagStates[i] != 2) continue;
      if (now - kwsDiagCapturedAt[i] > 60000) { kwsDiagStates[i] = 0; continue; }
      slot = i; kwsDiagStates[i] = 3; break;
    }
    portEXIT_CRITICAL(&kwsDiagMux);
    if (slot < 0) return;
    // 现有设备服务为 HTTP；不对未知协议降级或猜测 TLS。
    String base = serverBase;
    bool ok = base.startsWith("http://");
    base.remove(0, 7);
    int slash = base.indexOf('/');
    String prefix = slash >= 0 ? base.substring(slash) : String();
    String host = slash >= 0 ? base.substring(0, slash) : base;
    while (prefix.endsWith("/")) prefix.remove(prefix.length() - 1);
    int colon = host.indexOf(':');
    uint16_t port = colon >= 0 ? (uint16_t)host.substring(colon + 1).toInt() : 80;
    String hostname = colon >= 0 ? host.substring(0, colon) : host;
    IPAddress ip;
    // 避免诊断 DNS 阻塞网络任务；非 IP 地址不上传诊断，不影响原业务。
    ok = ok && ip.fromString(hostname) && port > 0;
    client.setTimeout(100);
    ok = ok && client.connect(ip, port, 100);
    if (!ok || kwsDiagAudioBusy() || !kwsDiagnostic) {
      client.stop();
      portENTER_CRITICAL(&kwsDiagMux); kwsDiagStates[slot] = 0; portEXIT_CRITICAL(&kwsDiagMux);
      slot = -1;
      espEvent("[kws-diag] skip connection unavailable/busy");
      return;
    }
    header = "POST " + prefix + "/api/device/kws/diagnostic?deviceId=" + deviceId
        + String(kwsDiagQueries[slot]) + " HTTP/1.1\r\nHost: " + host
        + "\r\nContent-Type: audio/wav\r\nContent-Length: 32044\r\nConnection: close\r\n\r\n";
    sent = 0; headerSent = 0; statusLine = ""; started = lastProgress = millis();
    return;
  }
  if (now - started >= 30000) { finish("total timeout"); return; }
  const uint32_t sliceStart = micros();
  for (int chunk = 0; chunk < 4 && micros() - sliceStart < 2000
       && (headerSent < header.length() || sent < 32044); chunk++) {
    if (kwsDiagAudioBusy() || !kwsDiagnostic) { finish("cancel audio/disabled"); return; }
    const uint8_t *data = headerSent < header.length() ? (const uint8_t *)header.c_str() + headerSent : kwsDiagBuffers[slot] + sent;
    size_t left = headerSent < header.length() ? header.length() - headerSent : 32044 - sent;
    size_t amount = left < 1024 ? left : 1024;
    int written = lwip_send(client.fd(), data, amount, MSG_DONTWAIT);
    if (written > 0) {
      if (headerSent < header.length()) headerSent += written; else sent += written;
      lastProgress = millis();
    } else {
      if (written < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
        finish("send error", errno); return;
      }
      break; // 不在缓冲满时自旋，也不阻塞心跳/播放请求
    }
  }
  for (int n = 0; n < 128 && client.available(); n++) {
    char c = (char)client.read();
    lastProgress = millis();
    if (c == '\n') {
      int code = 0;
      if (sscanf(statusLine.c_str(), "HTTP/1.%*d %d", &code) != 1) {
        finish("invalid response"); return;
      }
      finish(code >= 200 && code < 300 && sent == 32044 ? "upload ok" : "http error", code);
      return;
    } else if (statusLine.length() < 100) statusLine += c;
    else { finish("response too long"); return; }
  }
  if (!client.connected() && !client.available()) { finish("peer closed"); return; }
  // 在恢复调度时先给发送/读取一次机会；真正没有进展才按空闲截止释放槽位。
  if (millis() - lastProgress >= 5000) finish("idle timeout");
}

// 录音/试听/配网/OTA 期间必须让出麦克风。
static bool kwsInPaused() {
  return PIN_I2S_MIC_BCLK < 0 || PIN_I2S_MIC_SD < 0
      || deviceRole == "slave"
      || recBusy || recPhase != REC_IDLE || recCapMicOpen
      || callTestActive || callTestUploading || callTalkActive
      || otaInProgress || portal || peekMode
      // oled-7.87：播放/等待应答/试听期间暂停唤醒识别。喇叭声会被模型当成命中，
      // 触发词表动作（录音/开列表）→ ampStopPlay + voiceListMode=0，听感上就是
      // 「句子没播完就跳回主界面」。后台可由 kwsquiet=0 关掉这个屏蔽。
      || (kwsQuietOnPlay && (aiPendingUntil || voiceListMode || recAmpOpen
                             || streamActive || ampBusy()));
}

// 常驻唤醒词麦克风是否处于可用状态。所有者声明在前部，
// 不能直接引用后面才声明的 kwsInMicOpen/kwsInRing，故经此函数查询。
bool kwsMicResident() {
  return kwsInMicOpen && kwsInRing != nullptr;
}

void kwsCloseMic() {
  if (!kwsInMicOpen) return;
  kwsInMicOpen = false;
  kwsInPos = 0;
  kwsInSinceHop = 0;
  kwsInHpInit = false;
  i2sMic.end();
}

static bool kwsOpenMic() {
  i2sMic.setPins(PIN_I2S_MIC_BCLK, PIN_I2S_MIC_WS, -1, PIN_I2S_MIC_SD);
  // readBytes 的超时单位是 tick(约1ms)：给 40ms，避免麦克风异常时卡死主循环。
  i2sMic.setTimeout(40);
  static const uint16_t retryDelay[3] = { 60, 300, 900 };
  for (int attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      i2sMic.end();
      delay(retryDelay[attempt]);
      i2sMic.setPins(PIN_I2S_MIC_BCLK, PIN_I2S_MIC_WS, -1, PIN_I2S_MIC_SD);
      i2sMic.setTimeout(40);
    }
    // oled-9.25：改回 32bit stereo（16bit slot 右声道是杂音）。
    if (i2sMic.begin(I2S_MODE_STD, REC_RATE, I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_STEREO)) {
      // 丢掉 I2S 启动的满幅毛刺（与采集路径一致）。
      static uint8_t dump[REC_READ_FRAMES * 8];   // 32bit stereo：每帧 8 字节
      size_t drop = (size_t)REC_RATE * REC_SKIP_MS / 1000 * 8;
      while (drop) {
        size_t want = drop > sizeof(dump) ? sizeof(dump) : drop;
        size_t got = i2sMic.readBytes((char *)dump, want);
        if (!got) break;
        drop -= got;
      }
      kwsInHpInit = false;
      kwsInPos = 0;
      kwsInSinceHop = 0;
      kwsInMicOpen = true;
      espEvent("[kws] listen mic ok heap=%u psram=%u",
               (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getFreePsram());
      return true;
    }
  }
  espEvent("[kws] mic-begin FAIL err=%d heap=%u", i2sMic.lastError(),
           (unsigned)ESP.getFreeHeap());
  i2sMic.end();
  return false;
}

static int kwsInGetData(size_t offset, size_t length, float *out_ptr) {
  for (size_t i = 0; i < length; i++) {
    out_ptr[i] = (float)kwsInWin[offset + i] / 32768.0f;
  }
  return 0;
}

// 取最近 1 秒直接推理：与录音同一份固定增益 PCM，不再做峰值归一化，
// 保证「录音文件裁剪后」与「模型实际输入」电平完全一致（供 EI 重训对齐）。
static void kwsInRun() {
  for (uint32_t i = 0; i < KWS_INFER_SAMPLES; i++) {
    kwsInWin[i] = kwsInRing[(kwsInPos + i) % KWS_INFER_SAMPLES];
  }
  int32_t peak = 1;
  for (uint32_t i = 0; i < KWS_INFER_SAMPLES; i++) {
    int32_t v = kwsInWin[i] < 0 ? -(int32_t)kwsInWin[i] : kwsInWin[i];
    if (v > peak) peak = v;
  }

  signal_t sig;
  sig.total_length = KWS_INFER_SAMPLES;
  sig.get_data = &kwsInGetData;
  static ei_impulse_result_t result;
  memset(&result, 0, sizeof(result));
  SCENE(P_KWS_INFER);
  EI_IMPULSE_ERROR err = run_classifier(&sig, &result, false);
  if (err != EI_IMPULSE_OK) {
    espEvent("[kws] infer err=%d", (int)err);
    return;
  }
  int best = -1;
  float bestV = 0.0f;
  for (uint16_t i = 0; i < EI_CLASSIFIER_LABEL_COUNT; i++) {
    if (result.classification[i].value > bestV) {
      bestV = result.classification[i].value;
      best = (int)i;
    }
  }
  if (best < 0) return;
  const char *lab = ei_classifier_inferencing_categories[best];
  // 十秒一次的心跳行：没有命中时也能确认模型在跑、各类置信度与耗时。
  static uint32_t lastBeat = 0;
  if (millis() - lastBeat >= 10000) {
    lastBeat = millis();
    Serial.printf("[kws] best=%s %.2f", lab, bestV);
    for (uint16_t i = 0; i < EI_CLASSIFIER_LABEL_COUNT; i++) {
      Serial.printf(" %s=%.2f", ei_classifier_inferencing_categories[i],
                    result.classification[i].value);
    }
    Serial.printf(" dsp=%ums nn=%ums heap=%u\n",
                  (unsigned)result.timing.dsp, (unsigned)result.timing.classification,
                  (unsigned)ESP.getFreeHeap());
  }
  // oled-9.19：三分类模型只有 wake 是触发词；noise/unknown 为非触发类别。
  // 后台词表为准：已同步有效词表时，词表里没有的标签一律不触发（如已删除的 c1/c2）。
  bool isCmd = strcmp(lab, "wake") == 0;
  if (isCmd && kwsWordCount > 0) {
    bool inWords = false;
    for (uint8_t i = 0; i < kwsWordCount && i < KWS_WORD_MAX; i++) {
      if (strcmp(kwsWords[i], lab) == 0) { inWords = true; break; }
    }
    if (!inWords) isCmd = false;
  }
  if (!isCmd) { kwsCandLab[0] = 0; return; }
  // 三分类模型下 wake 置信度高，统一走严格阈值，不再有命令窗口放宽。
  float needConf = KWS_INFER_MIN_CONF;
  // 单窗高置信直接命中；软区间内的模糊结果需要连续两窗同标签确认。
  bool hit = bestV >= needConf;
  if (!hit && bestV >= KWS_INFER_SOFT_CONF) {
    if (strcmp(kwsCandLab, lab) == 0 && millis() - kwsCandAt <= KWS_SOFT_GAP_MS) {
      hit = true;
    } else {
      strncpy(kwsCandLab, lab, sizeof(kwsCandLab) - 1);
      kwsCandLab[sizeof(kwsCandLab) - 1] = 0;
      kwsCandAt = millis();
    }
  } else {
    kwsCandLab[0] = 0;
  }
  if (!hit) return;
  if (millis() - kwsInLastHit < KWS_HIT_GAP_MS) return;
  kwsInLastHit = millis();
  kwsDiagCapture(lab, bestV, peak, audioGain);
  lastActivityAt = millis();   // 有语音交互就重置休眠计时

  // 词表里配置的中文名（服务端下发），没有就显示 id。
  const char *shown = lab;
  const char *hitAct = "";   // 后台给该词配置的动作（空 = 不执行，@ = 服务端执行）
  int hitIdx = -1;
  for (uint8_t i = 0; i < kwsWordCount && i < KWS_WORD_MAX; i++) {
    if (strcmp(kwsWords[i], lab) == 0) {
      shown = KWS_NAME(i);
      hitAct = (kwsActs && kwsActs[i][0]) ? kwsActs[i] : "";
      hitIdx = i;
      break;
    }
  }
  char conf[12];
  snprintf(conf, sizeof(conf), "%.2f", bestV);
  Serial.printf("[kws] HIT %s(%.2f) dsp=%ums nn=%ums\n", lab, bestV,
                (unsigned)result.timing.dsp, (unsigned)result.timing.classification);
  // 上报走设备日志通道（随心跳发到服务端），不新增常驻上报。
  espEvent("[kws] hit %s conf=%.2f act=%s dsp=%ums nn=%ums", lab, bestV,
           hitAct[0] ? hitAct : "-",
           (unsigned)result.timing.dsp, (unsigned)result.timing.classification);
  wakeScreen();
  oledToast("语音识别", String(shown), String(conf), 2500);

  // oled-9.19：三分类模型去掉了命令窗口，wake 命中不再开启 4 秒命令窗口。
  // oled-7.84：按后台配置执行「词 → 动作」。
  // 系统/录音类动作在本地执行（不联网）；HA/手动控制/遥控回服务端执行并留痕。
  if (hitIdx >= 0 && kwsActs && kwsActs[hitIdx][0]) {
    const String act = String(kwsActs[hitIdx]);
    if (act == "@") {
      String resp = kwsRemoteAction(lab, bestV);
      String info;
      if (resp.startsWith("ok|")) info = resp.substring(3);
      else if (resp.startsWith("fail|")) info = "失败 " + resp.substring(5);
      else if (!resp.length()) info = "网络不可用";
      else info = resp;
      oledToast("语音控制", String(shown), info, 2500);
    } else if (applySysActionLocal(act)) {
      oledToast("语音控制", String(shown), "翻页", 2000);
    } else {
      // 录音/留言列表等动作会自己画界面，这里不再覆盖提示。
      handleRecAction(act);
    }
  }
}

// 主循环每轮调用：按块读麦克风填环形缓冲；每 500ms 推理一次。
void kwsService() {
  // oled-9.79/9.90：回声消除测试与全双工对讲独占 i2sMic，绝不能让 kwsInPaused() 把麦克风关掉。
  if (callTestActive || callTalkActive) return;
  // 录音复用常驻 I2S 时，录音状态机独占 readBytes；不要让唤醒词服务再次读/关同一端口。
  if (recCapMicOpen) return;
  if (kwsInPaused()) { kwsCloseMic(); return; }
  if (!kwsInRing) {
    kwsInRing = (int16_t *)ps_malloc(KWS_INFER_SAMPLES * 2);
    kwsInWin  = (int16_t *)ps_malloc(KWS_INFER_SAMPLES * 2);
    if (!kwsInRing || !kwsInWin) {
      if (kwsInRing) { free(kwsInRing); kwsInRing = nullptr; }
      if (kwsInWin)  { free(kwsInWin);  kwsInWin = nullptr; }
      if (!kwsInWarned) {
        kwsInWarned = true;
        espEvent("[kws] psram alloc fail free=%u", (unsigned)ESP.getFreePsram());
      }
      return;
    }
    espEvent("[kws] buffers ready psram=%u", (unsigned)ESP.getFreePsram());
  }
  if (!kwsInMicOpen) { kwsOpenMic(); return; }
  if (i2sMic.getPort() < 0) { kwsCloseMic(); return; }   // 端口被其他路径关掉

  // oled-9.25：32bit stereo，每帧 8 字节；取左声道 >>16。
  static int32_t raw[REC_READ_FRAMES * 2];
  // 每轮最多两块（32ms），保证按键/屏幕不被拖住；DMA 缓冲 ~90ms 足够覆盖推理耗时。
  for (int n = 0; n < 2; n++) {
    size_t got = i2sMic.readBytes((char *)raw, sizeof(raw));
    if (!got) break;
    got -= got % 8;
    size_t frames = got / 8;
    if (!frames) break;
    const float hpA = 1.0f / (1.0f + 2.0f * PI * 40.0f / (float)REC_RATE);
    for (size_t f = 0; f < frames; f++) {
      int32_t x = raw[f * 2] >> 16;           // 左声道 32bit slot 高 16 位
      if (!kwsInHpInit) { kwsInHpInit = true; kwsInHpX = x; kwsInHpY = 0.0f; }
      float y = hpA * (kwsInHpY + (float)x - (float)kwsInHpX);
      kwsInHpX = x;
      kwsInHpY = y;
      // 环形缓冲与正式录音共享同一增益；kwsInRun() 后续的峰值归一化
      // 只作用于模型副本，不会改变录音/上传音频。
      kwsInRing[kwsInPos] = audioProcessSample((int16_t)y);
      kwsInPos = (kwsInPos + 1) % KWS_INFER_SAMPLES;
      kwsInSinceHop++;
    }
    if (frames < REC_READ_FRAMES) break;
  }
  if (kwsInSinceHop < KWS_INFER_HOP) return;
  kwsInSinceHop -= KWS_INFER_HOP;
  // 播放时是否识别统一由后台开关决定；正式录音互斥由 kwsInPaused 保留。
  if (kwsQuietOnPlay && ampBusy()) return;
  kwsInRun();
}

// ============ 智能提问的静音检测：只用官方 esp-sr VADNet（oled-9.69） ============
// oled-9.69：彻底删除本地 RMS 阈值 VAD（aiVadFeed 回落分支、噪声底、阈值/命中窗口全部删掉）。
// 现在唯一判定来源是 VADNet（libvadnet，模型在独立 model 分区，srmodels.bin 线刷到 0x810000）。
// 模型分区缺失/加载失败时绝不静默降级：开机自检、心跳 vad 字段、按键/远程触发三处立刻报错，
// 后台设备卡片红标「VADNet 不可用」，避免像 12-27 那样悄悄退回不可靠的本地 VAD。
// 保留的常量只是 VADNet 收尾参数（最短说话、一直没说话、开场守卫）。
static const uint32_t AI_VAD_MIN_SPEECH_MS = 300; // 至少说够 300ms 才允许自动收尾
static const uint32_t AI_VAD_NO_SPEECH_MS = 8000; // 一直没检测到说话：取消本次提问
static const uint32_t AI_VAD_GUARD_MS   = 120;    // 开场守卫：隔离麦克风上电瞬态

// aiStopReason：0=手动/超时，1=静音自动提交，2=一直没说话，3=连续说话超硬上限(oled-9.26，9.29已移除不再产生)。
static uint8_t  aiStopReason = 0;
// oled-8.03：VAD 静音自动提交的时刻（ms）。按键手势有 500ms 双击等待，
// 用户「说完再按一次」想兜底提交时，VAD 可能已经抢先自动提交了；这补按会在
// 等待窗口结束后才派发到 handleRecAction，那时已经是空闲态 → 被当成新一轮提问。
// 用这个时间戳在窗口内忽略那一下补按。0=还没发生过自动提交。
static uint32_t aiAutoStopAt = 0;
// 补按保护窗口：必须大于「tap→single 派发延迟」的最大值。线上实测 126 个样本：
// p50=390ms p90=457ms p99=928ms max=1422ms（无 >=1500ms 样本），取 2000ms 覆盖
// 长尾并留余量。窗口只作用于实验模式（rec_ai_talk_silence）的本地按键；
// 正常提问（rec_ai_talk）不跑 VAD，不存在这个竞态，不受影响。
static const uint32_t AI_AUTOSTOP_GUARD_MS = 2000;
static bool     aiAutoPending = false;   // 动作码设置的「本次开启静音检测」标记
static bool     aiVadAuto = false;       // 本次采集是否处于静音检测模式
static bool     srReady = false;        // VADNet 模型实例已建好（本次采集；C6 恒 false）
static const char *srErr = "";          // VADNet 不可用原因：no-model / no-vadnet / no-handle / create / nomem

#if HAVE_ESP_SR
// ============ 官方 esp-sr VADNet（oled-9.54，替掉 AFE） ============
// 9.50~9.53 用 AFE 包着 VADNet 跑，撞上两个死结：
//   1) AFE 实例吃掉约 13KB 内部 RAM，采集时只剩 4KB，推理任务栈建不起来
//      （现场日志 sr task FAIL ret=-1）；
//   2) 栈挪到 PSRAM 后，afe_fetch_out 里的 vad cache memcpy 会写穿到 PSRAM 栈的
//      保护字上（Stack canary watchpoint triggered (sr_vad)），Core0 立刻重启。
// 现在直接用 libvadnet 的单模型接口：没有 AFE、没有 NS、没有独立任务，
// 推理就地在主循环里跑（主循环栈 16KB，模型本体在 PSRAM）。
// oled-9.69：模型分区固定为 model（0x810000 / 0x3E0000，partitions_s3.csv），
// 不进 app、不占 OTA 槽；缺分区/缺模型时直接报错，绝不回落本地 RMS VAD。
// 增益：远场电平只有几十~几百，喂模型前乘固定增益并限幅；上传音频不经过这里。
static const uint16_t AI_SR_MIN_NOISE_MS = 300;   // 模型内部去抖；真正的收尾时长用 srSilenceMs

static srmodel_list_t *srModels = nullptr;          // 模型列表只挂一次
static const esp_vadn_iface_t *srVadIf = nullptr;   // VADNet 接口
static char     *srModelName = nullptr;             // 例如 vadnet1_medium
static model_iface_data_t *srVadM = nullptr;        // 每次采集一份，上传前销毁
static int       srFeedChunk = 0;       // detect 需要的采样点数
static int16_t  *srFeedBuf = nullptr;   // PSRAM 累积缓冲
static int       srFeedN = 0;
static uint8_t   srStatus = 0;          // 0=未检测 1=可用 2=不可用（心跳/后台展示）
static volatile bool     srStopFlag = false;
static volatile bool     srSpeechNow = false;
static volatile uint32_t srSpeechMs = 0;
static volatile uint32_t srSilentAt = 0;
static volatile uint32_t srClipN = 0;   // 削波样本数（调 srGain 的依据）
static volatile uint32_t srFrameN = 0;  // 已推理帧数
static uint32_t srDbgAt = 0;
static uint32_t srInferUs = 0;          // 上一帧推理耗时

// 探测模型分区（不建实例）：成功返回 true。失败不锁死，重刷 model 分区后下一次会重试。
static bool srVadProbe() {
  if (srModels && srModelName && srVadIf) { srStatus = 1; srErr = ""; return true; }
  if (!srModels) {
    srModels = esp_srmodel_init("model");
    if (!srModels) { srStatus = 2; srErr = "no-model"; return false; }
  }
  if (!srModelName) {
    srModelName = esp_srmodel_filter(srModels, ESP_VADN_PREFIX, nullptr);
    if (!srModelName) { srStatus = 2; srErr = "no-vadnet"; return false; }
  }
  if (!srVadIf) {
    srVadIf = esp_vadn_handle_from_name(srModelName);
    if (!srVadIf) { srStatus = 2; srErr = "no-handle"; return false; }
  }
  srStatus = 1; srErr = "";
  return true;
}

// 开机自检 / 使用前检查：状态变化时打一条醒目日志（不刷屏），返回 VADNet 是否可用。
static bool srVadSelfCheck() {
  uint8_t before = srStatus;
  bool ok = srVadProbe();
  if (ok && before != 1) {
    espEvent("[vad] sr model=%s ok", srModelName ? srModelName : "?");
  } else if (!ok && before != 2) {
    espEvent("[vad] sr FAIL err=%s (model partition missing?)", srErr);
  }
  return ok;
}

// 心跳上报 VADNet 状态（后台设备卡片显示；C6 无 esp-sr 报 n/a）。
static String srVadJson() {
  if (srStatus == 1) return String("{\"ok\":1,\"m\":\"") + String(srModelName ? srModelName : "") + "\"}";
  return String("{\"ok\":0,\"e\":\"") + String(srErr && srErr[0] ? srErr : "unchecked") + "\"}";
}

// 建模型实例（每次采集调用一次）。模型列表与接口句柄只在第一次挂载。
static bool srVadInit() {
  if (srReady) return true;
  if (!srVadSelfCheck()) return false;
  uint32_t t0 = millis();
  srVadM = srVadIf->create(srModelName, VAD_MODE_0, 1, 96, AI_SR_MIN_NOISE_MS);
  if (!srVadM) { srStatus = 2; srErr = "create"; espEvent("[vad] sr FAIL create heap=%u", (unsigned)ESP.getFreeHeap()); return false; }
  srFeedChunk = srVadIf->get_samp_chunksize(srVadM);
  srFeedBuf = (int16_t *)ps_malloc(sizeof(int16_t) * (size_t)(srFeedChunk > 0 ? srFeedChunk : 1));
  if (!srFeedBuf) {
    espEvent("[vad] sr FAIL buf nomem");
    srStatus = 2; srErr = "nomem";
    srVadIf->destroy(srVadM); srVadM = nullptr;
    return false;
  }
  srFeedN = 0;
  srReady = true;
  espEvent("[vad] sr init chunk=%d rate=%d heap=%u ms=%u", srFeedChunk,
           srVadIf->get_samp_rate(srVadM), (unsigned)ESP.getFreeHeap(),
           (unsigned)(millis() - t0));
  return true;
}

// 上传前释放：模型实例与累积缓冲还给堆（上传 900KB 时内部 RAM 越宽裕越稳）。
static void srVadRelease() {
  if (!srVadM) return;
  uint32_t t0 = millis();
  if (srVadIf && srVadM) srVadIf->destroy(srVadM);
  srVadM = nullptr;
  srReady = false;
  if (srFeedBuf) { free(srFeedBuf); srFeedBuf = nullptr; }
  srFeedN = 0;
  espEvent("[vad] sr release heap=%u psram=%u ms=%u", (unsigned)ESP.getFreeHeap(),
           (unsigned)ESP.getFreePsram(), (unsigned)(millis() - t0));
}

// 每次采集开始复位（autoMode=false 的普通录音不建模型实例，省内存）
static void srVadArm(bool autoMode) {
  srStopFlag = false;
  srSpeechNow = false;
  srSpeechMs = 0;
  srSilentAt = 0;
  srClipN = 0;
  srFrameN = 0;
  srDbgAt = 0;
  srInferUs = 0;
  srFeedN = 0;
  if (!autoMode) return;
  if (!srVadInit()) return;   // 失败由 kwsStartCapture 报错中止，不再回落本地 RMS
  srVadIf->clean(srVadM);     // 清模型内部状态，避免上一轮残留
}

// 喂入一段 PCM（左声道 16bit），返回 true = 该立即收尾。
// oled-9.54：推理就地在这里跑（每 chunk 一次），不再另起任务。
static bool srVadFeed(const int16_t *pcm, size_t n) {
  if (!srReady || !srVadM) return false;
  const uint32_t frameMs = (uint32_t)(srFeedChunk * 1000 / REC_RATE);
  size_t i = 0;
  while (i < n) {
    size_t take = (size_t)(srFeedChunk - srFeedN);
    if (take > n - i) take = n - i;
    // 采集缓冲已经经过统一 audioGain；这里仅复制到模型缓冲，避免重复放大。
    // 模型需要的数值缩放只作用于 srFeedBuf，不回写录音/上传 PCM。
    for (size_t k = 0; k < take; k++) {
      srFeedBuf[srFeedN + k] = pcm[i + k];
    }
    srFeedN += (int)take;
    i += take;
    if (srFeedN < srFeedChunk) continue;
    srFeedN = 0;
    uint32_t it0 = micros();
    vad_state_t st = srVadIf->detect(srVadM, srFeedBuf);
    srInferUs = micros() - it0;
    srFrameN++;
    uint32_t now = millis();
    uint32_t wall = now - recCapStartAt;
    bool sp = (st == VAD_SPEECH);
    if (sp) {
      srSpeechNow = true;
      srSilentAt = 0;
      if (srSpeechMs < 0xFFFFFF00UL) srSpeechMs += frameMs;
    } else if (srSpeechNow) {
      srSpeechNow = false;
      srSilentAt = now ? now : 1;
    }
    // 诊断：每秒一行，看模型判决与推理耗时
    if (now - srDbgAt >= 1000) {
      srDbgAt = now;
      espEvent("[vad] sr dbg wall=%ums sp=%d speech=%ums silent=%ums frames=%u infer=%uus heap=%u",
               (unsigned)wall, srSpeechNow ? 1 : 0, (unsigned)srSpeechMs,
               srSilentAt ? (unsigned)(now - srSilentAt) : 0, (unsigned)srFrameN,
               (unsigned)srInferUs, (unsigned)ESP.getFreeHeap());
    }
    if (srStopFlag) continue;
    if (wall < AI_VAD_GUARD_MS) continue;
    // 说完：说够 AI_VAD_MIN_SPEECH_MS，且连续静音够 srSilenceMs
    if (srSpeechMs >= AI_VAD_MIN_SPEECH_MS && srSilentAt
        && now - srSilentAt >= srSilenceMs) {
      aiStopReason = 1;
      srStopFlag = true;
      espEvent("[vad] sr stop wall=%ums speech=%ums clip=%u gain=%.1f",
               (unsigned)wall, (unsigned)srSpeechMs, (unsigned)srClipN, (double)srGain);
      continue;
    }
    // 一直没说话：丢弃本次提问
    if (wall >= AI_VAD_NO_SPEECH_MS && srSpeechMs < AI_VAD_MIN_SPEECH_MS && !srSpeechNow) {
      aiStopReason = 2;
      srStopFlag = true;
      espEvent("[vad] sr no-speech wall=%ums speech=%ums clip=%u gain=%.1f",
               (unsigned)wall, (unsigned)srSpeechMs, (unsigned)srClipN, (double)srGain);
    }
  }
  return srStopFlag;
}

// 每次采集开始都复位；autoMode=true 表示本次走「VADNet 静音自动提交」。
static void aiVadArm(bool autoMode) {
  aiVadAuto = autoMode;
  aiStopReason = 0;
  srVadArm(autoMode);
}

// 喂一段刚采到的 PCM（左声道 16bit），返回 true = 该立即收尾。
// oled-9.69：只有 VADNet 一条路径；不可用时直接取消本次提问（aiStopReason=2），
// 绝不回落本地 RMS 阈值判断。
static bool aiVadFeed(const int16_t *pcm, size_t n) {
  if (!srReady) { aiStopReason = 2; return true; }
  return srVadFeed(pcm, n);
}
#else
// C6（4MB Flash、无麦克风硬件、无 esp-sr 库）：不参与录音/VADNet，仅提供空实现保持可编译。
static bool srVadSelfCheck() { return false; }
static void srVadRelease() {}
static void srVadArm(bool) {}
static void aiVadArm(bool autoMode) { aiVadAuto = autoMode; aiStopReason = 0; }
static bool aiVadFeed(const int16_t *, size_t) { aiStopReason = 2; return true; }
static String srVadJson() { return String("{\"ok\":0,\"e\":\"n/a\"}"); }
#endif

// 开始一次非阻塞采集（点按第一下）：留言 / 智能提问 / 远程现场录音共用。
void kwsStartCapture() {
  // oled-7.63：诊断「进不去采集」——记录按键到齐 + 本地状态，哪个守卫拒绝一目了然。
  espEvent("[kws] start role=%s recBusy=%d phase=%d mic=%d",
           deviceRole.c_str(), recBusy ? 1 : 0, (int)recPhase,
           (PIN_I2S_MIC_BCLK >= 0 && PIN_I2S_MIC_SD >= 0) ? 1 : 0);
  if (deviceRole == "slave") {
    espEvent("[kws] guard slave");
    oledToast("录音", "从机不支持", "请在主机上操作");
    return;
  }
  if (PIN_I2S_MIC_BCLK < 0 || PIN_I2S_MIC_SD < 0) {
    espEvent("[kws] guard no-mic");
    oledToast("录音", "本机没有麦克风", "请用 S3 板");
    return;
  }
  if (recBusy || recPhase != REC_IDLE) {
    espEvent("[kws] guard rec-busy recBusy=%d phase=%d", recBusy ? 1 : 0, (int)recPhase);
    oledToast("录音", "请先处理当前录音", "发送或丢弃后再操作");
    return;
  }
  espEvent("[kws] pass start-mic");
  // 已有常驻唤醒词麦克风时直接复用；只有常驻未打开才走旧 begin 路径。
  // 这样不新增任务/栈/DMA，也避免 begin/end 反复泄漏内部 DMA 内存。
  const bool reuseMic = kwsInMicOpen && kwsInRing;
  recMicReused = reuseMic;
  if (!reuseMic) kwsCloseMic();
  // 所有通道统一单声道：16kHz/16bit，每帧 2 字节。
  const size_t bytesPerFrame = 2U;
  size_t dataCap = (size_t)REC_RATE * bytesPerFrame * (size_t)(recMaxSec < 5 ? 5 : recMaxSec);
  recCapBuf = (uint8_t *)ps_malloc(dataCap + 44);
  if (!recCapBuf) {
    // oled-7.64：定位 pass 后闪退——PSRAM 分配失败会直接弹 toast 退回主屏。
    espEvent("[kws] fail nomem need=%u free=%u", (unsigned)(dataCap + 44), (unsigned)ESP.getFreePsram());
    recMicReused = false;
    oledToast("采集", "内存不足", "PSRAM 分配失败");
    return;
  }
  espEvent("[kws] alloc ok need=%u free=%u", (unsigned)(dataCap + 44), (unsigned)ESP.getFreePsram());
  ampStopPlay();
  cancelInboxBatch();
  voiceListMode = 0;
  recCapLen = 0;
  recStopReq = false;
  recDiscardOnFinish = false;
  // 智能提问是否走静音自动提交：动作码预先置 aiAutoPending，这里一次性消费。
  const bool wantVad = recIsAi && aiAutoPending;
  aiAutoPending = false;
  aiVadArm(wantVad);
  if (wantVad && !srReady) {
    // oled-9.69：VADNet 不可用（模型分区缺失/内存不足）绝不静默降级，直接中止并屏幕报错。
    espEvent("[vad] abort capture: vadnet unavailable err=%s", srErr && srErr[0] ? srErr : "unknown");
    free(recCapBuf); recCapBuf = nullptr; recCapLen = 0;
    recIsAi = false; aiVadAuto = false;
    oledToast("提问", "VADNet 不可用", "模型分区缺失", 3000);
    return;
  }
  recCapStartAt = millis();
  recBusy = true;
  wakeScreen();
  lastPresenceAt = millis();
  lastActivityAt = millis();
  i2sMic.setPins(PIN_I2S_MIC_BCLK, PIN_I2S_MIC_WS, -1, PIN_I2S_MIC_SD);
  // oled-7.71：反复 begin/end 后 ESP_I2S 库会泄漏内部 SRAM 的 DMA 描述符，
  // 第三次起 32bit stereo 的 ~11.5KB 连续块分配失败 -> 257 NO_MEM；库 end()
  // 在 i2s_channel_disable 报错时提前 return 不删 channel，端口 0->1 越试越脏，
  // 之后全是 261 NOT_FOUND 且永久不自愈（现场日志已证）。
  // 修复：递增退避 + 每轮彻底 end 重设端口；仍失败则软重启一次——
  // 这是唯一能清掉 IDF 层 channel 泄漏的手段，靠 begin/end 永远清不干净。
  delay(80);
  espEvent("[kws] before mic-begin ampNeedEnd=%d hbFail=%u heap=%u",
           ampI2sNeedEnd ? 1 : 0, (unsigned)hbFailStreak, (unsigned)ESP.getFreeHeap());
  bool micOk = false;
  int micErr = 0;
  int micAttempt = 0;
  static const uint16_t micRetryDelay[3] = { 80, 500, 1500 };
  if (reuseMic) {
    micOk = true;
    micAttempt = -1;
    espEvent("[kws] reuse resident mic port=%d heap=%u", (int)i2sMic.getPort(),
             (unsigned)ESP.getFreeHeap());
  } else for (int attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      i2sMic.end();              // 清掉上一轮失败残留的半初始化状态
      delay(micRetryDelay[attempt]);
      i2sMic.setPins(PIN_I2S_MIC_BCLK, PIN_I2S_MIC_WS, -1, PIN_I2S_MIC_SD);
    }
    // oled-9.25：与唤醒常驻链路一致，改回 32bit stereo（16bit slot 右声道是杂音）。
    micOk = i2sMic.begin(I2S_MODE_STD, REC_RATE, I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_STEREO);
    micErr = i2sMic.lastError();
    micAttempt = attempt;
    espEvent("[kws] mic-begin try%d %s err=%d(%s) port=%d heap=%u",
             attempt + 1, micOk ? "ok" : "FAIL", micErr,
             esp_err_to_name((esp_err_t)micErr), (int)i2sMic.getPort(),
             (unsigned)ESP.getFreeHeap());
    if (micOk) break;
  }
  if (!micOk) {
    i2sMic.end();
    free(recCapBuf);
    recCapBuf = nullptr;
    recBusy = false;
    recCapMicOpen = false;
    recMicReused = false;
    // oled-7.72：删掉自动重启兜底。现场日志证明 NO_MEM 是内部 SRAM 被常驻
    // 任务栈挤占所致，重启后 heap 依然 ~19KB，重启只会造成「一按就重启」死循环。
    espEvent("[kws] mic NO reboot err=%d heap=%u", micErr, (unsigned)ESP.getFreeHeap());
    oledToast("采集", "麦克风初始化失败", "检查 14/15/16 接线");
    return;
  }
  espEvent("[kws] mic begin ok attempt=%d", micAttempt + 1);
  recCapMicOpen = true;
  // 仅旧 begin 路径需要丢 DMA 启动毛刺；常驻路径不重启 I2S，不再人为延迟录音。
  if (!reuseMic) {
    static uint8_t dump[REC_READ_FRAMES * 8];   // 32bit stereo：每帧 8 字节
    size_t drop = (size_t)REC_RATE * REC_SKIP_MS / 1000 * 8;
    while (drop) {
      size_t want = drop > sizeof(dump) ? sizeof(dump) : drop;
      size_t got = i2sMic.readBytes((char *)dump, want);
      if (!got) { delay(1); continue; }
      drop -= got;
    }
  }
  // 常驻环形缓冲目前只作为安全预录来源；先复制最近不超过 REC_PREROLL_MS 的样本。
  // 录音容量已按 recMaxSec 分配，额外预录最多 240ms，绝不新增大块内存。
  size_t prerollFrames = 0;
  if (reuseMic && recIsAi && kwsInRing && kwsInPos) {
    prerollFrames = min((size_t)REC_RATE * REC_PREROLL_MS / 1000, (size_t)KWS_INFER_SAMPLES);
    const size_t start = (kwsInPos + KWS_INFER_SAMPLES - prerollFrames) % KWS_INFER_SAMPLES;
    int16_t *dst = (int16_t *)(recCapBuf + 44);
    for (size_t i = 0; i < prerollFrames; i++) dst[i] = kwsInRing[(start + i) % KWS_INFER_SAMPLES];
    recCapLen = prerollFrames * sizeof(int16_t);
    espEvent("[kws] resident preroll=%ums bytes=%u", (unsigned)(prerollFrames * 1000 / REC_RATE),
             (unsigned)recCapLen);
  }
  // 预录已占用这段时间轴，避免下一轮按 expected 误等 240ms、造成 DMA 溢出丢掉刚开始的话。
  recCapStartAt = millis() - (uint32_t)(prerollFrames * 1000 / REC_RATE);
  recUpClipN = 0;   // oled-9.56：本轮上传增益削波计数
  recCapUiAt = 0;
  // oled-7.64：走到这里=采集真正开始且屏幕画了「采集中」；
  // 若用户仍看到闪回主屏，说明是主循环 drawMain 覆盖了覆盖层，不是启动失败。
  espEvent("[kws] ok drawing-ui busy=%d mic=%d", recBusy ? 1 : 0, recCapMicOpen ? 1 : 0);
  drawRecCapture();
}

// 采集屏是覆盖层：采集阶段 recPhase 仍是 IDLE，drawMain 若照常绘制就会把
// 「录音中」盖掉，屏幕来回闪。由这里统一画，且只在 250ms 边界真正刷屏，
// 否则全屏 I2C 传输会拖慢主循环、让 I2S DMA 溢出丢采样。
static void drawRecCapture() {
  if (!recCapMicOpen) return;
  uint32_t elapsed = millis() - recCapStartAt;
  // oled-7.71：原实现每次调用要 new 出 4~5 个临时 String（含 256B 文案拷贝），
  // 而 drawMain 每轮主循环都会进这里——内部堆被反复分配/释放直接碎成 NO_MEM。
  // 改用静态 buffer + snprintf，彻底去掉采集屏路径的临时堆分配。
  static char mainBuf[96];
  static char subBuf[32];
  snprintf(mainBuf, sizeof(mainBuf), "最长 %ds", recMaxSec);
  if (aiRemoteCapture && aiRemoteVad) snprintf(subBuf, sizeof(subBuf), "%.1fs · 说完自动提交", elapsed / 1000.0f);
  else if (aiRemoteCapture) snprintf(subBuf, sizeof(subBuf), "%.1fs / %lus 自动提交", elapsed / 1000.0f,
                                     (unsigned long)(aiRemoteFixedSec ? aiRemoteFixedSec : 5));
  else if (recIsAi && aiVadAuto) snprintf(subBuf, sizeof(subBuf), "%.1fs · 说完自动提交", elapsed / 1000.0f);
  else if (recIsAi) snprintf(subBuf, sizeof(subBuf), "%.1fs · 再按提交", elapsed / 1000.0f);
  else         snprintf(subBuf, sizeof(subBuf), "%.1fs · 再按停止", elapsed / 1000.0f);
  if (recIsAi && !aiRemoteCapture) {
    if (!oledOk || screenOff) return;
    u8g2.clearBuffer(); drawStatusBar();
    u8g2.setFont(u8g2_font_wqy12_t_gb2312);
    u8g2.drawUTF8(3, 25, "你说，我在听");
    u8g2.drawFrame(3, 31, 122, 6);
    if (aiMicLevel) u8g2.drawBox(4, 32, aiMicLevel, 4);
    u8g2.drawUTF8(3, 49, aiVadAuto ? "说完自动提交" : "再按一次提交");
    u8g2.setFont(u8g2_font_6x10_tf);
    snprintf(subBuf, sizeof(subBuf), "%.1fs / %ds", elapsed / 1000.0f, recMaxSec);
    u8g2.drawStr(3, 62, subBuf); scrScrollRows = 0; u8g2.sendBuffer();
    return;
  }
  oledShow(aiRemoteCapture ? "远程现场录音"
             : (recIsAi ? (aiVadAuto ? "聆听中…" : "提问中…") : "录音中"),
           String(mainBuf), String(subBuf), "");
}

// 主循环每轮调用：按墙钟补齐 PCM；收到停止请求或超时则收尾。
void kwsStepCapture() {
  if (!recBusy || !recCapBuf || !recCapMicOpen) return;
  SCENE(P_KWS_CAP);   // 采集读 I2S：7.71/7.72 修的就是这块，出问题会当场停住
  // 所有录音统一保存左声道单声道：留言、AI 提问和唤醒诊断共用同一条 PCM。
  size_t dataCap = (size_t)REC_RATE * 2 * (size_t)(recMaxSec < 5 ? 5 : recMaxSec);
  // oled-7.58：旧代码每轮只读 256 帧（16ms）就返回，中间的 I2C 全屏刷新/
  // drawMain 把主循环拖到几十 ms 一轮，I2S DMA 满后新样本直接丢：墙钟录了
  // 好几秒，recCapLen 只攒到 1~2 秒，断点再被 64 倍归一化放大就是杂音。
  // 现在按墙钟应得的字节数补齐，单轮最多 8 块（32ms）以免按键失去响应。
  uint32_t elapsed = millis() - recCapStartAt;
  // oled-8.00：VAD 模式不再按 5 秒封顶，沿用 recMaxSec（30s）作硬上限，
  // 由 VADNet（aiVadFeed）判静音自动收尾；只有旧 record5 分支还锁 5 秒。
  size_t expected = (size_t)elapsed * REC_RATE * 2 / 1000;
  if (expected > dataCap) expected = dataCap;
  // oled-9.25：32bit stereo，每帧 8 字节；取左声道 >>16。
  static int32_t raw[REC_READ_FRAMES * 2];
  size_t lenBefore = recCapLen;   // oled-7.97：只看本轮新样本喂静音检测
  for (int guard = 0; guard < 8 && recCapLen < expected; guard++) {
    size_t framesWant = (dataCap - recCapLen) / 2;
    if (framesWant > REC_READ_FRAMES) framesWant = REC_READ_FRAMES;
    if (!framesWant) break;
    size_t got = i2sMic.readBytes((char *)raw, framesWant * 8);
    got -= got % 8;
    size_t frames = got / 8;
    if (!frames) break;   // 底层读错：立刻退出，别在这里空转卡住按键
    int16_t *dst = (int16_t *)(recCapBuf + 44 + recCapLen);
    uint32_t level = 0;
    // 所有消费者共享同一份左声道 PCM，并使用后台的统一增益。
    for (size_t f = 0; f < frames; f++) {
      int16_t d = (int16_t)(raw[f * 2] >> 16);       // 主麦（左）
      const int16_t out = audioProcessSample(d);
      if (out == 32767 || out == -32768) recUpClipN++;
      dst[f] = out;
      level += abs((int)d);
    }
    if (recIsAi && frames) {
      aiMicLevel = (uint16_t)min((uint32_t)120, level / frames / 20);
    }
    recCapLen += frames * 2;
  }
  // 智能提问（自动检测静音提交）：说完就收尾。检测到一直没说话时直接丢弃，
  // 避免把几十秒静音当问题提交上去。
  if (aiVadAuto && recIsAi && recCapMicOpen && recCapLen > lenBefore) {
    size_t added = recCapLen - lenBefore;
    if (aiVadFeed((const int16_t *)(recCapBuf + 44 + lenBefore), added / 2)) {
      recStopReq = true;
      if (aiStopReason == 2) recDiscardOnFinish = true;
    }
  }
  // oled-9.75：按键反馈（音量）占屏期间不重画采集屏，否则 250ms 内就把
  // 「音量 75」盖回「提问中…」，音量根本看不见。提示到期后主循环会补画。
  if (millis() - recCapUiAt >= 250 && !(volToastUntil && (int32_t)(volToastUntil - millis()) > 0)) {
    recCapUiAt = millis();
    drawRecCapture();
  }
  // 到上限自动收尾；停止请求由按键/433 设置。
  elapsed = millis() - recCapStartAt;
  if (aiRemoteCapture && !aiRemoteVad && aiRemoteFixedSec
      && elapsed >= aiRemoteFixedSec * 1000UL) recStopReq = true;
  if (aiRemoteCapture && !aiRemoteVad && !aiRemoteFixedSec && elapsed >= 5000) recStopReq = true;
  if (recCapLen >= dataCap || (!aiRemoteCapture && elapsed >= (uint32_t)recMaxSec * 1000)) recStopReq = true;
  if (recStopReq) kwsFinishCapture();
}

// 停止采集：关 I2S → 后处理 → 进试听（音频留在 recBuf，走统一的试听/倒计时/上传流程）。
void kwsFinishCapture() {
  if (!recCapMicOpen) return;
  recCapMicOpen = false;
  // 复用常驻 I2S 时只结束录音消费者，不能 end()；否则会破坏唤醒词常驻链路。
  if (recMicReused) {
    recMicReused = false;
  } else {
    i2sMic.end();
  }
  if (recIsAi) espEvent("[ai-trace] sid=%u record-end wallMs=%u audioMs=%u remote=%d",
      (unsigned)aiSid, (unsigned)(millis() - recCapStartAt),
      (unsigned)(recCapLen * 1000ULL / (REC_RATE * 2)),
      aiRemoteCapture ? (aiRemoteVad ? 2 : 1) : 0);  // 2=远程VAD自动收尾
  aiRemoteCapture = false;
  aiRemoteVad = false;
  aiRemoteFixedSec = 0;
  recStopReq = false;
  bool discard = recDiscardOnFinish;
  recDiscardOnFinish = false;
  uint32_t recordedMs = millis() - recCapStartAt;
  // oled-7.67：收尾原因（按键停止 / 30s 超时）也进日志，直接回答
  // 「按停止为什么没生效」——不再靠猜手势。
  // oled-7.97：静音检测的两种自动收尾单独标注，便于现场核对误判。
  const char *stopBy = aiStopReason == 1 ? "vad-silence"
                     : aiStopReason == 2 ? "vad-no-speech"
                     : aiStopReason == 3 ? "vad-maxspeech"
                     : (recordedMs >= (uint32_t)recMaxSec * 1000) ? "timeout" : "key";
  uint8_t stopReason = aiStopReason;
  aiStopReason = 0;
  espEvent("[rec] finish wall=%ums bytes=%u by=%s gain=%.1f clip=%u",
           (unsigned)recordedMs, (unsigned)recCapLen, stopBy,
           (double)audioGain, (unsigned)recUpClipN);
  // 智能应答：跳过试听/倒计时，直接上传（purpose=ai），屏幕进「思考中」。
  if (recIsAi) {
    bool tooShort = recCapLen < REC_RATE / 4;
    if (discard || tooShort) {
      srVadRelease();   // oled-9.69：丢弃也要把 VADNet 实例与缓冲还回去
      free(recCapBuf); recCapBuf = nullptr; recCapLen = 0;
      recBusy = false; recIsAi = false;
      oledToast("提问", tooShort ? "太短没听清" : (stopReason == 2 ? "没听到说话" : "已取消"),
                "再按提问键重来", 2500);
      drawMain();
      return;
    }
    aiUploadCapture();   // 内部完成后处理 WAV、写头、POST、释放 recCapBuf
    // oled-8.03：VAD 静音自动提交成功 → 记下时刻，用来忽略随后姗姗来迟的「再按一次提交」。
    // 必须等上传返回再记，不能在上传前记：上传是阻塞 HTTP（1~3s），若在上传前记，
    // 补按的派发延迟会被算到窗口外，修复直接失效。
    // 只认 vad-silence（stopReason==1）：vad-no-speech 是丢弃态，用户要能立刻重按；
    // 上传失败时 aiPendingUntil 为 0，也不记 —— 失败 toast 明确提示「再按提问键重来」。
    if (stopReason == 1 && aiPendingUntil) aiAutoStopAt = millis();
    return;
  }
  if (discard) {
    free(recCapBuf);
    recCapBuf = nullptr;
    recCapLen = 0;
    recBusy = false;
    oledToast("录音", "已丢弃", "可以重新录制");
    drawMain();
    return;
  }
  if (recCapLen < REC_RATE / 4) {   // < 250ms 视为误触
    espEvent("[rec] too-short bytes=%u", (unsigned)recCapLen);
    free(recCapBuf);
    recCapBuf = nullptr;
    recCapLen = 0;
    recBusy = false;
    oledToast("录音", "太短未保存", "按开始后再说");
    drawMain();
    return;
  }
  // 全链路统一后处理：40Hz 高通去直流，保留固定增益后的真实电平，不做归一化。
  int32_t peak = recPostProcess(recCapBuf, recCapLen);
  uint32_t audioMs = (uint32_t)(((uint64_t)recCapLen * 1000) / (REC_RATE * 2));
  // 总账日志：wall 远大于 audio 就是采样被主循环拖丢；peak 太小才是音量问题。
  espEvent("[rec] capture wall=%ums audio=%ums bytes=%u peak=%ld",
           (unsigned)recordedMs, (unsigned)audioMs, (unsigned)recCapLen, (long)peak);
  recWriteWavHeader(recCapBuf, (uint32_t)recCapLen);
  // 复用留言试听会话：recBuf/recLen/recMs 赋值后走同一套试听→倒计时。
  recBuf = recCapBuf;
  recLen = recCapLen + 44;
  recMs = audioMs;   // 文件实际时长，后台显示/转发与 WAV 内容一致
  recSlot = 0;
  recCapBuf = nullptr;
  recCapLen = 0;
  recCountdownMs = 5000;
  // 远程现场录音：与本地录音同一条采集/后处理，只是跳过试听与倒计时直接上传。
  if (recRemoteSend) {
    recRemoteSend = false;
    recSendNow();
    return;
  }
  startRecPreview();
}

// ------------------------------------------------------------ 智能应答（AI Reply）
//
// 交互：提问键点按切换（空闲录音 / 录音中提交）→ 直接上传 purpose=ai → 屏幕「思考中」；
//       后台 STT→DeepSeek→TTS 分句 → 心跳 aiReply 下发 → 设备逐句播 + 显示文字；
//       中断键随时取消；重播键重播上一条。
// 内存铁律：复用 recCapBuf(PSRAM) 采集、voiceList(全局) 播放、现有 amp 下载/连播机制，
//           不新增任何任务/栈/大缓冲。所有新分配都检查失败并降级。

// 提问键：空闲→开始录音；录音中→提交（停止）。
// autoSilence=true（oled-7.97 实验）：本次录音由本地静音检测自动收尾，不用再按一次；
// 录音中再按仍然立即提交，作为手动兜底。
void aiTalkToggle(bool autoSilence) {
  if (deviceRole == "slave") {
    oledToast("智能提问", "从机不支持", "请在主机上操作");
    return;
  }
  if (recBusy && recIsAi && recCapMicOpen) {
    recStopReq = true;   // 提交：kwsStepCapture 收尾走 aiUploadCapture
    return;
  }
  if (recBusy || recPhase != REC_IDLE) {
    oledToast("智能提问", "请先处理当前操作", "中断或播完再提问");
    return;
  }
  if (PIN_I2S_MIC_BCLK < 0 || PIN_I2S_MIC_SD < 0) {
    oledToast("智能提问", "本机没有麦克风", "请用 S3 板");
    return;
  }
  // oled-9.69：本次要自动静音提交时先确认 VADNet 模型可用；不可用立即屏幕+日志报错，不开始采集。
  if (autoSilence && !srVadSelfCheck()) {
    espEvent("[vad] reject talk: vadnet unavailable err=%s", srErr && srErr[0] ? srErr : "unknown");
    oledToast("提问", "VADNet 不可用", "模型分区缺失", 3000);
    return;
  }
  // 新提问：中断正在进行的应答播放，递增会话号。
  uint8_t used = aiFollowOpening ? aiFollowUsed : 0;
  aiAbort();
  aiFollowUsed = used; aiFollowMode = autoSilence; aiFollowLocal = true;
  aiAutoStopAt = 0;   // oled-8.03：已开启新一轮提问，上一轮的补按保护作废
  aiSid++;
  prefs.begin("cfg", false);
  prefs.putUInt("aisid", aiSid);
  prefs.end();
  aiRemoteCapture = false;
  aiRemoteVad = false;
  aiTraceUploadAt = 0;
  aiTraceReplyAt = 0;
  recIsAi = true;
  aiAutoPending = autoSilence;   // 由 kwsStartCapture 消费，决定本次是否开静音检测
  kwsStartCapture();   // 复用留言采集通道；kwsFinishCapture 见 recIsAi 分支
  aiAutoPending = false;    // 启动失败（守卫/分配失败）时不留残标记污染下一次提问
  // 采集屏文案改为「提问中」系（drawRecCapture 内按 recIsAi 选择，见该函数）。
}

// 中断：录音中丢弃 / 应答播放中停播 / 思考中清等待态。
void aiAbort() {
  aiFollowAt = 0; aiFollowMax = 0; aiFollowLocal = false; aiReplyPlayFailed = false;
  if (aiContinuous) aiMemoryLog("abort");
  aiContinuous = false; aiContinuousFailed = false;
  aiStreamMode = false; aiChunkIdx = 0; aiChunkTotal = 0; aiChunkFailReason = 0;
  aiPaged = false; aiPagedUrl = "";
  portENTER_CRITICAL(&aiPageMux);
  aiPageEpoch++; aiPageRequestStart = -1; aiPageMailReady = false;
  portEXIT_CRITICAL(&aiPageMux);
  aiAnswerHoldUntil = 0;
  musicScreenUntil = 0;
  aiShownPage = -1;
  bool wasPending = aiPendingUntil != 0;
  aiPendingUntil = 0;          // 思考中按中断：撤掉占屏，回主界面
  aiPollHit = false;           // 丢掉在途的快速轮询结果，别让已中断的应答又弹出来
  if (aiPollRaw.length()) aiPollRaw = "";
  if (recBusy && recIsAi && recCapMicOpen) {
    recDiscardOnFinish = true;
    recStopReq = true;
  }
  if (voiceListMode == 3) {
    ampStopPlay();          // 停当前句 + 打断在途下载（epoch++）
    cancelInboxBatch();
    aiBatchCount = 0;
    aiBatchPos = 0;
    aiTextHoldUntil = 0;
    voiceListMode = 0;
    voiceListCount = 0;
    aiLastCount = 0;
    for (int i = 0; i < VOICE_LIST_MAX; i++) voiceList[i] = VoiceItem();
  }
  recIsAi = false;
  // 思考中按下中断：没有播放态接管屏幕，这里主动回主界面。
  if (wasPending && voiceListMode != 3 && !recBusy && recPhase == REC_IDLE) {
    toastUntil = 0;
    drawMain();
  }
}

// 重播：用缓存的清单原文重建 voiceList 并从第一句播。
void aiReplay() {
  if (aiPaged && aiPagedUrl.length()) {
    if (recBusy || recPhase != REC_IDLE) { oledToast("重播应答", "请先处理当前操作"); return; }
    ampStopPlay();
    String pages;
    if (!getText("/api/device/esp/ai-reply/pages?deviceId=" + deviceId + "&sid=" + String(aiSubtitleSid)
        + "&seq=" + String(aiLastSeq) + "&start=0", pages)) {
      oledToast("重播应答", "字幕已过期或网络异常"); return;
    }
    String prefix = String(aiSubtitleSid) + "|" + String(aiLastSeq) + "|0|";
    if (!pages.startsWith(prefix) || pages.length() > 2048) return;
    // oled-9.4：分块应答（aiChunkTotal>0，首播走 @stream:）重播时必须重建 @stream: 协议，
    // 否则老 @page: 只塞首块 wav、chunkTotal 归零 → 没有 chunk-next → 播完首块 5 句就
    // finished，字幕时间轴是全篇 15 页、音频只到 5 页 → 卡 5/15（20:18 长按重播实测）。
    // chunkReady 填 aiChunkTotal 表示所有块后台早已合好，重播无需再等。
    // pages 串（start=0 首屏 5 页，时间轴已由服务端 /pages 用 streamMeta.starts 修正）
    // 对 @page: 与 @stream: 同为 "ms:text~..." 格式，可直接复用。
    // 非分块 reply（aiChunkTotal==0）仍走老 @page:，保持兼容。
    String raw;
    if (aiChunkTotal > 0) {
      raw = String(aiSubtitleSid) + "|" + String(aiLastSeq) + "|@stream:" + String(aiDurationMs)
          + "^" + String(aiChunkTotal) + "^" + String(aiChunkTotal)
          + "^" + String(aiPageTotal) + "^" + aiPagedUrl + "^" + pages.substring(prefix.length());
    } else {
      raw = String(aiSubtitleSid) + "|" + String(aiLastSeq) + "|@page:" + String(aiDurationMs)
          + "^" + aiPagedUrl + "^" + String(aiPageTotal) + "^" + pages.substring(prefix.length());
    }
    uint32_t savedSeq = aiLastSeq; aiLastSeq = 0;
    aiParseReply(raw); aiLastSeq = savedSeq;
    return;
  }
  if (voiceListMode == 3) ampStopPlay();
  // 不缓存清单原文（省内部堆）：播放结束只清 mode/count，voiceList 前 aiLastCount 项保留。
  if (aiLastCount == 0 || aiLastCount > (uint32_t)voiceListCount) {
    oledToast("重播应答", "还没有应答", "先提问一次");
    return;
  }
  if (recBusy || recPhase != REC_IDLE) {
    oledToast("重播应答", "请先处理当前操作", "中断或录完再重播");
    return;
  }
  voiceListMode = 3;
  voiceListCount = (int)aiLastCount;
  aiBatchCount = aiLastCount;
  aiBatchPos = 0;
  aiTextHoldUntil = 0;
  voiceListAt = millis();
  aiPlayNext();
}

// AI 提问「上传+置位」后半段（oled-talk 拆出，供按键采集与网页 WAV 两条路共用）。
// 入参 wav 是完整 WAV（44 头 + PCM），音频格式必须是 16k/mono/16bit（REC_RATE）。
// 调用方负责分配/释放 wav；本函数同步 HTTP 阻塞约 1~3s。
// 返回 true 表示上传成功并进入「思考中」；失败时已给 toast，调用方据返回值决定是否清缓冲。
bool aiPostWav(uint8_t *wav, uint32_t wavBytes, uint32_t audioMs) {
  if (!wav || wavBytes < 44) {
    oledToast("提问", "录音无效", "再按提问键重来");
    return false;
  }
  // 会话初始化（中断旧应答、sid 递增）由调用方负责：
  // 按键路径在 aiStartCapture 已做过；网页路径在自己入口里补同样的动作。
  // 本函数只管上传与置「思考中」，避免两条路重复递增 sid。
  if (deviceId.isEmpty()) buildDeviceId();
  String url = serverBase + "/api/device/esp/audio?deviceId=" + deviceId
             + "&purpose=ai&sid=" + String(aiSid) + "&ms=" + String(audioMs);
  aiWaitSec = audioMs / 1000;
  aiWaitStartAt = millis();
  aiUploading = true;
  drawThinking();   // 上传阶段与服务端等待阶段明确区分
  bool ok = false;
  aiTraceUploadAt = millis();
  espEvent("[ai-trace] sid=%u upload-start audioMs=%u", (unsigned)aiSid, (unsigned)audioMs);
  if (WiFi.status() == WL_CONNECTED) {
    WiFiClient client;
    HTTPClient http;
    http.setTimeout(20000);
    if (http.begin(client, url)) {
      http.addHeader("Content-Type", "audio/wav");
      int code = http.POST((uint8_t *)wav, wavBytes);
      http.end();
      ok = (code == 200);
      espEvent("[ai-trace] sid=%u upload-end bytes=%u HTTP=%d elapsedMs=%u", (unsigned)aiSid,
               (unsigned)wavBytes, code, (unsigned)(millis() - aiTraceUploadAt));
    }
  }
  aiUploading = false;
  if (!ok) {
    // 上传失败：toast 提示（服务端未生成应答，本地给即时反馈）。
    oledToast("提问", "发送失败", "检查网络后重试", 3000);
    return false;   // 不调 drawMain，让 toast 占屏
  }
  // 上传成功：保持「思考中」占屏直到应答到达（最长 75s，覆盖心跳/轮询多轮余量）。
  // drawMain 内部优先画思考屏，所以这里补一次重绘是安全的（也顺便刷新已等待秒数）。
  aiPendingUntil = millis() + 75000;
  aiWaitStartAt = millis();
  drawMain();
  return true;
}

// AI 提问上传（按键/I2S 采集路径）：写 WAV 头 → 交给 aiPostWav → 释放缓冲。
// 在主循环调用（kwsFinishCapture 内），HTTP 阻塞约 1~3s，此期间无采集/播放进行，可接受。
void aiUploadCapture() {
  if (!recCapBuf || recCapLen < 44) {
    recBusy = false; recIsAi = false;
    oledToast("提问", "录音无效", "再按提问键重来");
    return;
  }
  // oled-9.51：上传前把 AFE 实例、推理任务栈、累积缓冲全还回去。
  // 9.50 现场 upload 时 heap=3108，HTTPClient 发 900KB 直接 SEND_PAYLOAD_FAILED。
  srVadRelease();   // oled-9.69：释放 VADNet 实例与累积缓冲（上传前把内存还给堆）
  // 音量已经在采集阶段按统一 audioGain 处理；这里直接送 STT，避免二次固定放大。
  recWriteWavHeader(recCapBuf, (uint32_t)recCapLen);
  uint32_t audioMs = (uint32_t)(((uint64_t)recCapLen * 1000) / (REC_RATE * 2));
  bool ok = aiPostWav(recCapBuf, recCapLen + 44, audioMs);
  free(recCapBuf);
  recCapBuf = nullptr;
  recCapLen = 0;
  recBusy = false;
  recIsAi = false;
  (void)ok;   // toast 已在 aiPostWav 内给出
}

// 取回本机系统动作（音量/静音）并立即执行。服务端把它与应答分开下发：
// 老固件不认识这个接口，动作不会被当成一句话播出来。
// 只在应答判重之后取一次，心跳重复下发同一条应答不会重复加音量。
static void aiApplyReplySys(uint32_t sid) {
  if (deviceId.length() == 0) return;
  String body;
  aiFollowMax = 0;
  if (!getText("/api/device/esp/ai-reply/sys?deviceId=" + deviceId + "&sid=" + String(sid) + "&followup=1", body)) return;
  body.trim();
  for (int i = 0; i < 8 && body.length(); i++) {
    int comma = body.indexOf(',');
    String act = comma >= 0 ? body.substring(0, comma) : body;
    body = comma >= 0 ? body.substring(comma + 1) : String();
    act.trim();
    if (act.startsWith("followup:")) {
      int p = act.indexOf(':', 9);
      if (p > 9) {
        aiFollowMax = constrain(act.substring(9, p).toInt(), 0, 5);
        aiFollowDelay = constrain(act.substring(p + 1).toInt(), 300, 2000);
      }
    } else if (act.length() && applySysActionLocal(act)) espEvent("[ai] self-action %s", act.c_str());
  }
}

// 解析心跳下发的应答清单：sid|seq|text^url~text^url~...
// 只接受更新的 seq（防重启/乱序重播）；填入 voiceList(mode=3)，逐句连播。
static void aiMemoryLog(const char *stage) {
  espEvent("[ai-mem] sid=%u stage=%s heap=%u min=%u max=%u psram=%u frames=%u",
      (unsigned)aiSid, stage, (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getMinFreeHeap(),
      (unsigned)ESP.getMaxAllocHeap(), (unsigned)ESP.getFreePsram(), (unsigned)aiWrittenFrames);
}

void aiParseReply(const String &raw) {
  if (raw.length() == 0 || raw.length() > 6000) return;
  int p1 = raw.indexOf('|');
  if (p1 < 0) return;
  int p2 = raw.indexOf('|', p1 + 1);
  if (p2 < 0) return;
  // oled-9.2：必须用 32 位无符号解析。String::toInt() 是 32 位有符号，
  // 测试台/远端注入的 sid 可达 2147483648（>INT32_MAX）会饱和成 2147483647，
  // 既触发 seq<=aiLastSeq 误判重、又与服务端下发的 sid 对不上而收而不播。
  // 用 substring 临时串的 c_str() 直接喂 strtoul，不新增常驻缓冲区。
  uint32_t sid = (uint32_t)strtoul(raw.substring(0, p1).c_str(), nullptr, 10);
  uint32_t seq = (uint32_t)strtoul(raw.substring(p1 + 1, p2).c_str(), nullptr, 10);
  // oled-7.89：判重必须放在停播之前。心跳每 20s 会把「同一条应答」重复下发
  // （replies.json 保留到下次提问），旧顺序先 aiAbort 再判 seq，于是每次重复
  // 心跳都把正在播的句子掐断一次——现场就是「第一句/第三句播 1.5~18s 后跳回
  // 主界面」，而事件日志里只有一条 [ai] reply（被判重 return 的那次不打日志）。
  if (seq == 0 || seq <= aiLastSeq) return;   // 已处理过 / 过期：直接忽略，绝不动播放
  // 新协议先完整校验，再中止旧播放；不额外复制字幕对象。
  // oled-9.1 @stream: totalMs^chunkTotal^chunkReady^totalPages^chunk0url^ms:text~...
  //   首屏 5 页，与 @page: 相同；音频分块在 streamTask 内串行续写到同一 ring。
  bool streamMode = raw.substring(p2 + 1).startsWith("@stream:");
  bool paged = raw.substring(p2 + 1).startsWith("@page:") || streamMode;
  bool continuous = paged || raw.substring(p2 + 1).startsWith("@cont:");
  int pageStart = -1, totalPages = 0;
  int audioEnd = -1, audioStart = -1;
  uint32_t duration = 0;
  uint8_t chunkTotal = 0, chunkReady = 0;
  String firstChunkUrl;
  if (streamMode) {
    // @stream: 体的字段顺序：duration ^ chunkTotal ^ chunkReady ^ totalPages ^ url ^ pages
    // oled-9.3 修复：@stream: 共 8 字符（p2+1 .. p2+8），数字从 p2+9 起。
    // 旧代码用 p2+8 截取 duration 会带上冒号 ":93170"，toInt() 得 0 触发
    // `if (!duration) return`，导致长回答（>5句）收到后静默丢弃、不开播。
    int f1 = raw.indexOf('^', p2 + 9);
    int f2 = f1 < 0 ? -1 : raw.indexOf('^', f1 + 1);
    int f3 = f2 < 0 ? -1 : raw.indexOf('^', f2 + 1);
    int f4 = f3 < 0 ? -1 : raw.indexOf('^', f3 + 1);
    int f5 = f4 < 0 ? -1 : raw.indexOf('^', f4 + 1);
    if (f1 < 0 || f2 < 0 || f3 < 0 || f4 < 0 || f5 < 0) return;
    duration = raw.substring(p2 + 9, f1).toInt();
    chunkTotal = raw.substring(f1 + 1, f2).toInt();
    chunkReady = raw.substring(f2 + 1, f3).toInt();
    totalPages = raw.substring(f3 + 1, f4).toInt();
    firstChunkUrl = raw.substring(f4 + 1, f5);
    // oled-9.7：duration 是服务端上界（最长块×块数），可达数十万毫秒；旧上限 180000
    // 会整条丢弃应答（设备 poll hit=1 但静默不开播）。上限放到 900000 仍防异常值。
    if (!duration || duration > 900000 || chunkTotal < 1 || chunkTotal > 30
        || chunkReady < 1 || chunkReady > chunkTotal || totalPages < 1 || totalPages > 30
        || !firstChunkUrl.length() || firstChunkUrl.length() > 200) return;
    audioStart = f4; audioEnd = f5; pageStart = f5 + 1;
  } else if (continuous) {
    audioStart = raw.indexOf('^', p2 + 7);
    audioEnd = raw.indexOf('^', audioStart + 1);
    if (audioStart < 0 || audioEnd < 0 || audioEnd - audioStart > 180) return;
    duration = raw.substring(p2 + 7, audioStart).toInt();
    if (!duration || duration > 900000) return;
    pageStart = audioEnd + 1;
    if (paged) {
      int end = raw.indexOf('^', pageStart); if (end < 0) return;
      totalPages = raw.substring(pageStart, end).toInt();
      if (totalPages < 1 || totalPages > 30) return;
      pageStart = end + 1;
    }
    int at = pageStart, count = 0;
    uint32_t previous = 0;
    while (at < (int)raw.length()) {
      int end = raw.indexOf('~', at); if (end < 0) end = raw.length();
      int colon = raw.indexOf(':', at);
      if (colon <= at || colon >= end || ++count > 10) return;
      for (int k = at; k < colon; k++) if (raw[k] < '0' || raw[k] > '9') return;
      uint32_t ms = raw.substring(at, colon).toInt();
      if ((count == 1 && ms != 0) || (count > 1 && ms <= previous) || ms >= duration) return;
      previous = ms; at = end + 1;
    }
    if (!count || (paged && count != min(5, totalPages))) return;
  }
  // oled-8.13：确认是新应答后先彻底清场。
  // 后台推送留言走 AMP_SPEECH：按键打断只清本地 ampCur，未回报 done，服务端每 5s 重发
  // 同一条留言；重发的留言占用 ampCur/stream，导致新回答以 AMP_SPEECH 身份错配收尾、
  // 屏幕停在「回答正在准备…」。故回答抢占时：先记下被抢占的留言 id，无条件停播清场，
  // 再补回报 done 让服务端删除该 job、停止重发。
  // 注意回报必须在 ampStopPlay 之后入队——ampStopPlay 内部会 ampReqClear() 清掉队列。
  char preemptedSpeech[40] = {0};
  bool hadSpeech = false;
  if (ampCur.kind == AMP_SPEECH && ampCur.id[0]) {
    strncpy(preemptedSpeech, ampCur.id, sizeof(preemptedSpeech) - 1);
    hadSpeech = true;
  } else if (ampCur.kind == AMP_NONE && streamActive && streamKind == AMP_SPEECH && streamId[0]) {
    // 留言仍在下载/预缓冲尚未起播：ampCur 为空，从在途流取 id。
    strncpy(preemptedSpeech, streamId, sizeof(preemptedSpeech) - 1);
    hadSpeech = true;
  }
  // oled-9.9：ampStopPlay 会统一补报闹钟 done，这里避免对同一 id 再报一次。
  const bool alarmReportedByStop = alarmRinging;
  if (voiceListMode == 3) {
    aiAbort();
    if (alarmRinging) ampStopPlay();
  } else if (ampCur.kind != AMP_NONE || streamActive || inboxBatchCount || alarmRinging) {
    // 留言/音乐/闹钟占用播放通道（非应答）：一并停播清场，回答才能以 AMP_LIST 正确起播。
    ampStopPlay();
    cancelInboxBatch();
  }
  if (hadSpeech && !alarmReportedByStop && !String(preemptedSpeech).startsWith("iv")) {
    AmpJob r;
    r.type = AMPREQ_REPORT;
    r.jobOk = true;               // 视为已处理，让服务端删除 job、停止重发
    strncpy(r.id, preemptedSpeech, sizeof(r.id) - 1);
    ampReqPush(r);
    espEvent("[ai] preempt speech done id=%s", preemptedSpeech);
  }
  aiContinuous = continuous; aiContinuousFailed = false;
  aiDurationMs = duration; aiWrittenFrames = 0;
  aiMemoryLog("before-parse");
  String mergedUrl = streamMode ? firstChunkUrl : (continuous ? raw.substring(audioStart + 1, audioEnd) : "");
  // oled-9.1：初始化分块续播状态（切条/打断时 aiAbort 会清零，见下）。
  aiStreamMode = streamMode;
  aiStreamSid = sid; aiStreamSeq = seq;
  aiChunkIdx = 0; aiChunkTotal = streamMode ? chunkTotal : 0;
  aiChunkFailReason = 0;
  String aiId = "ai" + String(seq);
  strncpy(aiStreamId, aiId.c_str(), sizeof(aiStreamId) - 1); aiStreamId[sizeof(aiStreamId) - 1] = 0;
  aiPaged = paged; aiPageBase = 0; aiPageTotal = totalPages; aiSubtitleSid = sid;
  aiPagedUrl = paged ? mergedUrl : "";
  portENTER_CRITICAL(&aiPageMux);
  aiPageEpoch++; aiPageRequestStart = -1; aiPageMailReady = false;
  portEXIT_CRITICAL(&aiPageMux);
  String body = raw.substring(continuous ? pageStart : p2 + 1);
  // 逐句切分：~ 分句，^ 分文字与 URL。
  int n = 0;
  int pos = 0;
  while (pos < (int)body.length() && n < VOICE_LIST_MAX) {
    int tilde = body.indexOf('~', pos);
    if (tilde < 0) tilde = body.length();
    String seg = body.substring(pos, tilde);
    pos = tilde + 1;
    int caret = seg.indexOf('^');
    String text = caret >= 0 ? seg.substring(0, caret) : seg;
    String url  = caret >= 0 ? seg.substring(caret + 1) : "";
    if (continuous) {
      int colon = seg.indexOf(':');
      aiPageMs[n] = seg.substring(0, colon).toInt();
      text = seg.substring(colon + 1);
      url = n == 0 ? mergedUrl : "";
    }
    text.trim(); url.trim();
    VoiceItem &it = voiceList[n];
    it.id = "";
    it.name = text.length() ? text : "应答";   // 显示用：句子文字
    it.url = url;
    it.ts = 0; it.ms = 0; it.size = 0; it.read = false;
    n++;
  }
  if (!n) return;
  aiTraceReplyAt = millis();
  espEvent("[ai-trace] sid=%u reply-received uploadToReplyMs=%u", (unsigned)sid,
      (unsigned)(aiTraceUploadAt ? aiTraceReplyAt - aiTraceUploadAt : 0));
  aiPendingUntil = 0;          // 应答到了，撤掉「思考中」占屏
  aiLastSeq = seq;
  prefs.begin("cfg", false);
  prefs.putUInt("aiseq", aiLastSeq);
  prefs.end();
  // oled-7.96：先执行本条应答附带的本机动作（音量/静音），再开播，
  // 这样「大声一点」的确认语本身就用上了新音量。
  aiApplyReplySys(sid);
  aiAnswerHoldUntil = 0;
  aiShownPage = -1;
  if (voiceList[0].name.startsWith("@music:")) {
    voiceList[0].name.substring(7).toCharArray(musicScreenName, sizeof(musicScreenName));
    voiceListMode = 0; voiceListCount = 0; aiBatchCount = 0; aiLastCount = 0;
    musicScreenUntil = millis() + 5000;   // oled-9.10：状态提示短暂显示，不长期占屏
    toastUntil = 0;
    oledShow("我的音乐", musicScreenName, "正在准备…");
    return;
  }
  voiceListCount = n;
  voiceListMode = 3;
  aiBatchCount = n;
  aiLastCount = n;
  aiBatchPos = 0;
  voiceListSel = 0;
  voiceListAt = millis();
  aiMemLogAt = millis();
  aiMemoryLog("parsed");
  aiPlayNext();
  espEvent("[ai] reply sid=%u seq=%u sentences=%d", (unsigned)sid, (unsigned)seq, n);
}

// 播放当前句（voiceListSel）；无 URL 的句子（仅文字）按延时跳过。
void aiPlayNext() {
  if (voiceListMode != 3 || aiBatchPos >= aiBatchCount) return;
  voiceListSel = (int)aiBatchPos;
  const VoiceItem &it = voiceList[voiceListSel];
  // 有音频时保留上一页，直到播放任务实际进入起播状态；纯文字页立即显示。
  if (it.url.length() == 0) aiShownPage = voiceListSel;
  showVoiceList();
  if (it.url.length() == 0) {
    // 只有文字没有音频：按字数停留（至少 2 秒），由主循环 aiTick 推进。
    uint32_t chars = 0;
    for (unsigned int i = 0; i < it.name.length(); i++) {
      uint8_t c = (uint8_t)it.name[i];
      if ((c & 0xC0) != 0x80 && c != '\n' && c != '\r') chars++;
    }
    uint32_t hold = chars * 180;
    if (hold < 2500) hold = 2500;
    if (hold > 6000) hold = 6000;
    aiTextHoldUntil = millis() + hold;
    return;
  }
  aiTextHoldUntil = 0;
  if (aiContinuous && (!streamRing || !streamTaskH || !ampI2sTaskH)) {
    aiContinuousFailed = true; aiBatchCount = 0;
    aiAnswerHoldUntil = millis() + 5000;
    aiMemoryLog("stream-unavailable"); showVoiceList(); return;
  }
  AmpJob req;
  req.type = AMPREQ_DOWNLOAD;
  req.kind = AMP_LIST;
  req.listSel = (uint32_t)voiceListSel;
  req.prefetch = false;
  strncpy(req.url, it.url.c_str(), sizeof(req.url) - 1);
  String aiId = "ai" + String(aiLastSeq);   // 先落具名 String，避免 StringSumHelper 不能转 const char*
  strncpy(req.id, aiId.c_str(), sizeof(req.id) - 1);
  espEvent("[ai-trace] sid=%u audio-request sentence=%u replyToRequestMs=%u",
      (unsigned)aiSid, (unsigned)aiBatchPos, (unsigned)(millis() - aiTraceReplyAt));
  ampReqPush(req);
}

// 主循环 tick：纯文字句（无音频）到点自动推进；不阻塞、不分配。
static void aiScheduleFollowup() {
  if (!aiFollowLocal || aiRemoteCapture || aiReplyPlayFailed || !aiFollowMax || aiFollowUsed >= aiFollowMax) return;
  aiFollowAt = millis() + aiFollowDelay;
  aiAnswerHoldUntil = 0;
  espEvent("[ai-follow] scheduled sid=%u used=%u max=%u delay=%u vad=%d", (unsigned)aiSid,
      aiFollowUsed, aiFollowMax, (unsigned)aiFollowDelay, aiFollowMode);
}

static void aiSubtitleNet() {
  static uint32_t epoch = 0, last = 0;
  static int previousStart = -1, attempts = 0;
  uint32_t e, sid, seq; int start; bool ready;
  portENTER_CRITICAL(&aiPageMux);
  e = aiPageRequestEpoch; sid = aiPageRequestSid; seq = aiPageRequestSeq;
  start = aiPageRequestStart; ready = aiPageMailReady;
  portEXIT_CRITICAL(&aiPageMux);
  if (start < 0 || ready || !netEnabled || otaInProgress || WiFi.status() != WL_CONNECTED) return;
  if (epoch != e || previousStart != start) { epoch = e; previousStart = start; attempts = 0; last = 0; }
  if (attempts >= 3 || (last && millis() - last < 2000)) return;
  // Audio owns the bandwidth when less than ~1s of PCM is buffered.
  if (ampUiState == 2 && !streamEof && streamUsed() < 48000) return;
  last = millis(); attempts++;
  WiFiClient client; HTTPClient http;
  String url = serverBase + "/api/device/esp/ai-reply/pages?deviceId=" + deviceId
      + "&sid=" + String(sid) + "&seq=" + String(seq) + "&start=" + String(start);
  if (!http.begin(client, url)) return;
  http.setConnectTimeout(1000); http.setTimeout(1200);
  int code = http.GET(); String body;
  int length = http.getSize();
  if (code == 200 && length > 0 && length < (int)sizeof(aiPageMailbox)) body = http.getString();
  http.end();
  portENTER_CRITICAL(&aiPageMux);
  if (e == aiPageEpoch && start == aiPageRequestStart && body.length() && body.length() < sizeof(aiPageMailbox)) {
    body.toCharArray(aiPageMailbox, sizeof(aiPageMailbox)); aiPageMailReady = true;
  }
  portEXIT_CRITICAL(&aiPageMux);
  espEvent("[ai-sub] sid=%u start=%d attempt=%d http=%d bytes=%u", (unsigned)sid, start, attempts, code, (unsigned)body.length());
}

static void aiSubtitleTick(uint32_t ms) {
  if (!aiPaged) return;
  bool ready;
  portENTER_CRITICAL(&aiPageMux); ready = aiPageMailReady; portEXIT_CRITICAL(&aiPageMux);
  if (ready && voiceListCount <= 5) {
    // Keep the mailbox owned until parsing finishes; producer cannot overwrite it.
    String body(aiPageMailbox);
    int p1 = body.indexOf('|'), p2 = body.indexOf('|', p1 + 1), p3 = body.indexOf('|', p2 + 1);
    int start = p3 > 0 ? body.substring(p2 + 1, p3).toInt() : -1;
    // oled-9.2：同样按 uint32 解析 sid/seq，否则大 sid 饱和后与 aiSubtitleSid 对不上，
    // 分页字幕校验失败丢弃——与心跳主链路保持同一解析口径。
    // oled-9.5：拆开逐条件记录 why，失败时打一条 [ai-subchk] 带真值，一次 OTA 锁定
    // 「服务端数据逐字段合法却整批丢弃」的根因。成功路径写法与旧版等价；仅栈上局部变量。
    uint32_t gotSid = p1 > 0 ? (uint32_t)strtoul(body.substring(0, p1).c_str(), nullptr, 10) : 0;
    uint32_t gotSeq = p2 > p1 ? (uint32_t)strtoul(body.substring(p1 + 1, p2).c_str(), nullptr, 10) : 0;
    bool valid = p1 > 0 && p2 > p1 && p3 > p2
        && gotSid == aiSubtitleSid
        && gotSeq == aiLastSeq
        && start == aiPageBase + voiceListCount;
    const char *why = valid ? "-" : (p1 <= 0 || p2 <= p1 || p3 <= p2 ? "struct"
        : gotSid != aiSubtitleSid ? "sid"
        : gotSeq != aiLastSeq ? "seq" : "start");
    int count = 0, pos = p3 + 1; uint32_t previous = aiPageMs[voiceListCount - 1];
    uint32_t badAt = 0;
    while (valid && pos < (int)body.length()) {
      int end = body.indexOf('~', pos); if (end < 0) end = body.length();
      int colon = body.indexOf(':', pos);
      if (colon <= pos || colon >= end || ++count > 5) { valid = false; why = "struct2"; break; }
      bool digits = true;
      for (int k = pos; k < colon; k++) if (body[k] < '0' || body[k] > '9') { digits = false; break; }
      if (!digits) { valid = false; why = "nondigit"; badAt = body.substring(pos, colon).toInt(); break; }
      uint32_t at = body.substring(pos, colon).toInt();
      if (at <= previous) { valid = false; why = "atprev"; badAt = at; break; }
      // oled-9.6：分块续播(aiChunkTotal>0)时 aiDurationMs 是续合中间态、可能是时间轴末端的
      // 快照，不能拿它卡字幕时间戳上限（否则从第 N 页起全被丢弃，实测卡 10/28）。服务端
      // 已改发全篇上界，这里再放宽做双保险；非分块 reply 保留原校验。
      if (at >= aiDurationMs && aiChunkTotal == 0) { valid = false; why = "atdur"; badAt = at; break; }
      if (end - colon > 480) { valid = false; why = "len"; badAt = at; break; }
      previous = at; pos = end + 1;
    }
    if (valid && count != min(5, aiPageTotal - start)) { valid = false; why = "count"; }
    if (!valid) {
      espEvent("[ai-subchk] %s sid=%u,%u seq=%u,%u st=%d,%d base=%d vc=%d tot=%d cnt=%d,%d dur=%u prev=%u at=%u",
          why, (unsigned)gotSid, (unsigned)aiSubtitleSid, (unsigned)gotSeq, (unsigned)aiLastSeq,
          start, aiPageBase + voiceListCount, aiPageBase, voiceListCount, aiPageTotal,
          count, min(5, aiPageTotal - start), (unsigned)aiDurationMs, (unsigned)previous, (unsigned)badAt);
    }
    if (valid) {
      pos = p3 + 1;
      while (pos < (int)body.length()) {
        int end = body.indexOf('~', pos); if (end < 0) end = body.length();
        int colon = body.indexOf(':', pos); int n = voiceListCount++;
        aiPageMs[n] = body.substring(pos, colon).toInt();
        voiceList[n] = VoiceItem(); voiceList[n].name = body.substring(colon + 1, end);
        pos = end + 1;
      }
    }
    portENTER_CRITICAL(&aiPageMux); aiPageMailReady = false; aiPageRequestStart = -1; portEXIT_CRITICAL(&aiPageMux);
  }
  // Release the consumed batch only once the next batch is actually due.
  if (voiceListCount > 5 && ms >= aiPageMs[5]) {
    int count = voiceListCount - 5;
    for (int i = 0; i < count; i++) { voiceList[i] = voiceList[i + 5]; aiPageMs[i] = aiPageMs[i + 5]; }
    for (int i = count; i < 10; i++) voiceList[i] = VoiceItem();
    voiceListCount = count; aiPageBase += 5; aiShownPage = -1;
  }
  if (voiceListCount <= 5 && aiPageBase + voiceListCount < aiPageTotal
      && ms >= aiPageMs[min(2, voiceListCount - 1)]) {
    portENTER_CRITICAL(&aiPageMux);
    if (aiPageRequestStart < 0 && !aiPageMailReady) {
      aiPageRequestEpoch = aiPageEpoch; aiPageRequestSid = aiSubtitleSid;
      aiPageRequestSeq = aiLastSeq; aiPageRequestStart = aiPageBase + voiceListCount;
    }
    portEXIT_CRITICAL(&aiPageMux);
  }
}

void aiTick() {
  if (aiFollowAt && (int32_t)(millis() - aiFollowAt) >= 0) {
    aiFollowAt = 0;
    if (!recBusy && recPhase == REC_IDLE && !ampBusy() && voiceListMode == 3 && aiFollowLocal) {
      aiFollowUsed++; aiFollowOpening = true;
      aiTalkToggle(aiFollowMode);
      aiFollowOpening = false;
      espEvent("[ai-follow] opened sid=%u turn=%u recording=%d", (unsigned)aiSid, aiFollowUsed, recBusy);
    }
  }
  if (voiceListMode != 3 || aiBatchCount == 0) return;
  if (aiContinuous) {
    if (millis() - aiMemLogAt >= 5000) { aiMemLogAt = millis(); aiMemoryLog("playing"); }
    if (ampUiState == 2 && ampRate) {
      // I2S write 返回是提交完成，不是扬声器时间；扣除默认 DMA 队列的保守上界。
      // 只累计有效 PCM，网络欠载补零不推进字幕。现场日志用于核对实际偏移。
      uint32_t frames = aiWrittenFrames;
      uint32_t dmaFrames = 6 * 240;
      uint32_t ms = (uint32_t)((uint64_t)(frames > dmaFrames ? frames - dmaFrames : 0) * 1000 / ampRate);
      aiSubtitleTick(ms);
      int page = 0;
      while (page + 1 < voiceListCount && ms >= aiPageMs[page + 1]) page++;
      if (page != aiShownPage) {
        aiShownPage = page; voiceListSel = page;
        espEvent("[ai-page] sid=%u page=%d ms=%u target=%u", (unsigned)aiSid, page + 1, (unsigned)ms, (unsigned)aiPageMs[page]);
        showVoiceList();
      }
    }
    return;
  }
  if (aiTextHoldUntil == 0) return;          // 当前句是音频句，由 ampFinishPlay 推进
  if (millis() < aiTextHoldUntil) return;
  if (recBusy || recPhase != REC_IDLE) return;
  aiTextHoldUntil = 0;
  aiBatchPos++;
  if (aiBatchPos < aiBatchCount && aiBatchPos < (uint32_t)voiceListCount) {
    aiPlayNext();
  } else {
    aiBatchCount = 0;
    aiBatchPos = 0;
    aiAnswerHoldUntil = millis() + 5000;
    showVoiceList();
  }
}

// ------------------------------------------------------------ 录音试听与倒计时
//
// 录完不立刻上传：先把 WAV 留在 PSRAM，用功放试听一遍；试听结束后进入
// 5 秒倒计时，期间可按绑定了 rec_replay 的键从头重听、丢弃键放弃、发送键
// 立即发送，倒计时归零自动发送；所有手势都按后台配置分发。

void startRecPreview() {
  if (!recBuf || recLen <= 44) { recDiscard(true); return; }
  recPlayPos = 0;
  recPhase = REC_PREVIEW;
  recPhaseUiAt = millis();
  recBusy = true;
  if (!recAmpOpen) {
    if (PIN_I2S_AMP_BCLK < 0 || PIN_I2S_AMP_DIN < 0) { finishRecPreview(); return; }
    i2sAmp.setPins(PIN_I2S_AMP_BCLK, PIN_I2S_AMP_LRC, PIN_I2S_AMP_DIN);
    if (!i2sAmp.begin(I2S_MODE_STD, REC_RATE, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO)) {
      espEvent("[rec] preview amp-begin fail err=%d(%s) port=%d",
               i2sAmp.lastError(), esp_err_to_name((esp_err_t)i2sAmp.lastError()),
               (int)i2sAmp.getPort());
      i2sAmp.end();
      ampI2sNeedEnd = false;
      finishRecPreview();
      return;
    }
    recAmpOpen = true;
    ampI2sNeedEnd = true;
  }
  espEvent("[rec] preview begin bytes=%u ms=%u", (unsigned)recLen, (unsigned)recMs);
  oledShow("试听录音", "重播 · 丢弃键可放弃",
           String(recCountdownMs / 1000) + " 秒后自动上传");
}

void finishRecPreview() {
  if (recAmpOpen) { i2sAmp.end(); recAmpOpen = false; ampI2sNeedEnd = false; }
  espEvent("[rec] preview done -> countdown %ums", (unsigned)recCountdownMs);
  recPhase = REC_COUNTDOWN;
  recCountdownEnd = millis() + recCountdownMs;
  recPhaseUiAt = millis();
  recCountdownShown = -1;
  oledShow("待发送",
           String(recCountdownMs / 1000) + " 秒后自动上传", "丢弃键可放弃");
}

void recDiscard(bool quiet) {
  if (recAmpOpen) { i2sAmp.end(); recAmpOpen = false; ampI2sNeedEnd = false; }
  if (recBuf) { free(recBuf); recBuf = nullptr; }
  recLen = 0;
  recMs = 0;
  recPhase = REC_IDLE;
  recBusy = false;
  espEvent("[rec] discard quiet=%d", quiet ? 1 : 0);
  if (!quiet) oledToast("录音", "已丢弃", "可以重新录制");
  else drawMain();
}

void recReplay() {
  if (!recBuf) return;
  if (recAmpOpen) { i2sAmp.end(); recAmpOpen = false; ampI2sNeedEnd = false; }
  startRecPreview();
}

void recSendNow() {
  if (!recBuf) return;
  if (recAmpOpen) { i2sAmp.end(); recAmpOpen = false; ampI2sNeedEnd = false; }
  recPhase = REC_IDLE;
  size_t len = recLen;
  int slot = recSlot;
  uint32_t ms = recMs;
  espEvent("[rec] send bytes=%u ms=%u slot=%d", (unsigned)len, (unsigned)ms, slot);
  oledShow("上传录音", String((unsigned)((len - 44) / 1024)) + " KB", "请稍候…");
  bool ok = recUpload(recBuf, len, slot, ms);
  free(recBuf);
  recBuf = nullptr;
  recLen = 0;
  recMs = 0;
  recBusy = false;
  lastActivityAt = millis();
  espEvent("[rec] send result ok=%d", ok ? 1 : 0);
  oledToast("录音", ok ? "已上传" : "上传失败",
            ok ? "后台可试听" : "检查 WiFi / 主机地址");
  if (ok) netRefreshAt = millis() + 300;
}

// 主循环中调用：分块把试听数据推给功放，并推进倒计时。
void serviceRecSession() {
  if (recPhase == REC_PREVIEW) {
    size_t pcmLen = recLen > 44 ? recLen - 44 : 0;
    if (!recAmpOpen || recPlayPos >= pcmLen) { finishRecPreview(); return; }
    const int16_t *pcm = (const int16_t *)(recBuf + 44);
    size_t framesTotal = pcmLen / 2;
    size_t base = recPlayPos / 2;
    size_t n = framesTotal - base;
    if (n > 256) n = 256;
    static int16_t out[256 * 2];
    for (size_t k = 0; k < n; k++) {
      int32_t v = pcm[base + k] * ampVolume / 100;
      if (v > 32767) v = 32767;
      else if (v < -32768) v = -32768;
      out[k * 2] = (int16_t)v;
      out[k * 2 + 1] = (int16_t)v;
    }
    i2sAmp.write((uint8_t *)out, n * 4);
    recPlayPos += n * 2;
    if (recPlayPos >= pcmLen) finishRecPreview();
    return;
  }
  if (recPhase == REC_COUNTDOWN) {
    uint32_t now = millis();
    if ((int32_t)(now - recCountdownEnd) >= 0) { recSendNow(); return; }
    drawRecSession();   // 只在秒数变化时真正刷屏
  }
}

// ------------------------------------------------------------ 功放播放
//
// 后台把一段 PCM WAV 排进设备播放队列，设备在后台任务里每 5 秒问一次；
// 取到任务后下载到 PSRAM，用第二路 I2S（17/18/47）推给 MAX98357。
// MAX98357 没有音量脚，音量在这里按 ampVolume 做软件衰减。

// oled-9.10：音乐断点续播辅助。位置 = 续播起点 musicBaseMs + 本次已写入 I2S 的帧数换算毫秒。
static uint32_t musicPosMs() {
  if (!musicOwnsAmp) return musicBaseMs;
  uint32_t rate = streamRate ? streamRate : 44100;
  return musicBaseMs + (uint32_t)((uint64_t)diagPlayFrames * 1000ULL / rate);
}
static void musicQueuePausedReport(const char *idWithMu, uint32_t posMs) {
  if (!idWithMu || !idWithMu[0]) return;
  AmpJob r;
  r.type = AMPREQ_MUSIC_PAUSED;
  r.len = posMs;
  strncpy(r.id, idWithMu, sizeof(r.id) - 1);
  ampReqPush(r);
  espEvent("[music] paused report id=%s pos=%ums", idWithMu, (unsigned)posMs);
}

static void ampSetUi(uint8_t state) {
  ampUiState = state;
  ampUiSeq++;
}

// oled-9.0：起播一条 speech 时，若是闹钟/提醒则进入响铃态，供按键拦截用。
static void armAlarmIfNeeded(const AmpJob &j) {
  if (j.kind == AMP_SPEECH && j.remKind == 1) {
    alarmRinging = true;
    alarmStopMode = j.remStop;
    strncpy(alarmJobId, j.id, sizeof(alarmJobId) - 1);
    alarmJobId[sizeof(alarmJobId) - 1] = 0;
    espEvent("[alarm] ring on id=%s stop=%u", alarmJobId, (unsigned)alarmStopMode);
  }
}

static uint16_t ampLe16(const uint8_t *p) {
  return (uint16_t)(p[0] | (p[1] << 8));
}

static uint32_t ampLe32(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

// ---- 流式环形缓冲：streamTask 写（生产），主循环读（消费），单生产者单消费者 ----
static uint32_t streamUsed() {
  uint32_t h, t;
  taskENTER_CRITICAL(&streamMux);
  h = streamHead; t = streamTail;
  taskEXIT_CRITICAL(&streamMux);
  return h - t;   // 单调递增，回绕差值仍正确（容量远小于 2^32）
}

// 写入最多 len 字节，返回实际写入（缓冲满时部分写，调用方需重试）
static size_t streamWrite(const uint8_t *src, size_t len) {
  if (!streamRing || !len) return 0;
  size_t done = 0;
  taskENTER_CRITICAL(&streamMux);
  uint32_t used = streamHead - streamTail;
  uint32_t space = STREAM_CAP - used;
  if (space > len) space = len;
  uint32_t h = streamHead % STREAM_CAP;
  uint32_t first = STREAM_CAP - h;
  if (first > space) first = space;
  memcpy(streamRing + h, src, first);
  if (space > first) memcpy(streamRing, src + first, space - first);
  streamHead += space;
  done = space;
  taskEXIT_CRITICAL(&streamMux);
  return done;
}

// 读取 frames 帧（每帧合成单声道一个 int16，放在 dst[k]），不足补 0（静音）。
// 环形缓冲里是 WAV 原始交错 PCM；这里就地按 ch 混合，主循环拿到即单声道。
static size_t streamRead(int16_t *dst, uint32_t frames, uint8_t ch) {
  if (!streamRing || !frames) return 0;
  uint32_t wantBytes = frames * ch * 2;
  int16_t raw[512];                 // 256 帧 × 2 声道
  if (wantBytes > sizeof(raw)) return 0;
  uint32_t got = 0;
  taskENTER_CRITICAL(&streamMux);
  uint32_t used = streamHead - streamTail;
  if (used > wantBytes) used = wantBytes;
  used -= used % (ch * 2);        // 网络块可为奇数字节，残留必须留给下一帧，不能丢掉造成错位
  uint32_t t = streamTail % STREAM_CAP;
  uint32_t first = STREAM_CAP - t;
  if (first > used) first = used;
  memcpy(raw, streamRing + t, first);
  if (used > first) memcpy((uint8_t *)raw + first, streamRing, used - first);
  streamTail += used;
  got = used;
  taskEXIT_CRITICAL(&streamMux);
  uint32_t gotFrames = got / (ch * 2);
  for (uint32_t k = 0; k < frames; k++) {
    if (k < gotFrames) {
      int32_t v = raw[k * ch];
      if (ch == 2) v = (v + raw[k * 2 + 1]) / 2;
      dst[k] = (int16_t)v;
    } else {
      dst[k] = 0;                   // 缓冲空 → 静音帧，避免 I2S underflow
      diagUnderrun++;               // 计入卡顿：I2S 在等数据、这里补静音
    }
  }
  return gotFrames;
}

// 只解析 WAV 头，得到 PCM 位置/帧数；不碰 I2S，可在任意任务调用。
static bool ampParseWav(const uint8_t *wav, size_t len, AmpWavInfo *out) {
  if (len < 44 || memcmp(wav, "RIFF", 4) != 0 || memcmp(wav + 8, "WAVE", 4) != 0) return false;
  uint32_t rate = 0;
  uint16_t channels = 0, bits = 0;
  const uint8_t *pcm = nullptr;
  size_t pcmLen = 0;
  size_t pos = 12;
  while (pos + 8 <= len) {
    const uint32_t size = ampLe32(wav + pos + 4);
    if (memcmp(wav + pos, "fmt ", 4) == 0 && pos + 24 <= len) {
      channels = ampLe16(wav + pos + 10);
      rate = ampLe32(wav + pos + 12);
      bits = ampLe16(wav + pos + 22);
    } else if (memcmp(wav + pos, "data", 4) == 0) {
      pcm = wav + pos + 8;
      pcmLen = len - pos - 8;
      if (pcmLen > size) pcmLen = size;
      break;
    }
    pos += 8 + size + (size & 1);
  }
  if (!pcm || !rate || bits != 16 || (channels != 1 && channels != 2)) return false;
  if (pcmLen < (size_t)channels * 2 || rate < 8000 || rate > 48000) return false;
  out->pcm = (const int16_t *)pcm;
  out->frames = pcmLen / (2 * channels);
  out->rate = rate;
  out->channels = (uint8_t)channels;
  return true;
}

// 启动一段播放：只开 I2S + 置状态，立即返回（不写数据）。wav 归状态机所有，播完 free。
static bool ampStartPlay(AmpJob &j) {
  AmpWavInfo info;
  if (!j.wav || !ampParseWav(j.wav, j.len, &info)) return false;
  i2sAmp.setPins(PIN_I2S_AMP_BCLK, PIN_I2S_AMP_LRC, PIN_I2S_AMP_DIN);
  if (!i2sAmp.begin(I2S_MODE_STD, info.rate, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO)) {
    // oled-7.65：WAV 播放也失败——打印底层错误码，和 mic 的对比确认是否 I2S 全局问题。
    espEvent("[play] fail amp-begin wav err=%d(%s) port=%d rate=%u",
             i2sAmp.lastError(), esp_err_to_name((esp_err_t)i2sAmp.lastError()), (int)i2sAmp.getPort(),
             (unsigned)info.rate);
    // oled-7.67：begin 失败也可能已经占了 DMA，不清就留给下一次 mic 申请 NO_MEM。
    i2sAmp.end();
    ampI2sNeedEnd = false;
    return false;
  }
  ampCur = j;
  j.wav = nullptr;              // 所有权转移，避免调用方重复 free
  ampPcm = info.pcm;
  ampFrames = info.frames;
  ampFramePos = 0;
  ampRate = info.rate;
  ampCh = info.channels;
  ampI2sOpen = true;
  ampI2sNeedEnd = true;
  ampSetUi(2);                  // 屏幕：播放中
  postSpeechState(String(j.id), "playing");
  armAlarmIfNeeded(j);
  return true;
}

// 流式启动：WAV 头已由 streamTask 解析（streamRate/streamCh），PCM 从环形缓冲来。
// 复用 ampCur 承载 kind/id/listSel，收尾仍走 ampFinishPlay。
static bool ampStartStream(const AmpJob &j) {
  if (!streamRing || !streamRate || (streamCh != 1 && streamCh != 2)) return false;
  i2sAmp.setPins(PIN_I2S_AMP_BCLK, PIN_I2S_AMP_LRC, PIN_I2S_AMP_DIN);
  bool begun = i2sAmp.begin(I2S_MODE_STD, streamRate, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO);
  diagI2sBegin = begun ? 1 : 0;
  if (!begun) {
    espEvent("[play] fail amp-begin stream err=%d(%s) port=%d",
             i2sAmp.lastError(), esp_err_to_name((esp_err_t)i2sAmp.lastError()),
             (int)i2sAmp.getPort());
    i2sAmp.end();
    ampI2sNeedEnd = false;
    return false;
  }
  // 每次开播清零诊断累计（rate/ch 保留本条实际值）
  diagDecodedFrames = diagDownloadBytes = diagPcmBytes = diagUnderrun = 0;
  diagEofReason = 0;
  // oled-7.50 节拍诊断：从第一帧写入开始计时（diagPlayStartMs=0 表示尚未写第一帧）
  diagPlayFrames = 0;
  aiWrittenFrames = 0;
  diagPlayStartMs = 0;
  diagMaxWriteGapMs = 0;
  diagSlowWrites = 0;
  diagLastWriteMs = 0;
  // oled-7.52 起播窗口探针：每次开播清零
  diagWinFrames = diagWinMs = diagWinUnderrun = 0;
  diagWinDone = false;
  diagEndFrames = diagEndMs = diagEndUnderrun = 0;
  ampCur = j;
  ampCur.wav = nullptr;         // 流式不持有 wav 指针
  ampPcm = nullptr;
  ampFrames = ampFramePos = 0;
  ampRate = streamRate;
  ampCh = streamCh;
  ampI2sOpen = true;
  ampI2sNeedEnd = true;
  ampStreaming = true;
  // oled-7.51：把 I2S 写入交给独立任务；主循环只做状态机，不再每轮写 256 帧。
  ampI2sStarved = false;             // oled-7.61：开播清零空等失败标志
  if (ampI2sTaskH && ampI2sGo) {
    ampPlayDone = false;
    ampI2sRun = true;
    if (voiceListMode == 3) espEvent("[ai-trace] sid=%u i2s-start sentence=%u replyToPlayMs=%u uploadToPlayMs=%u",
        (unsigned)aiSid, (unsigned)aiBatchPos, (unsigned)(millis() - aiTraceReplyAt),
        (unsigned)(aiTraceUploadAt ? millis() - aiTraceUploadAt : 0));
    xSemaphoreGive(ampI2sGo);
    if (strcmp(j.id, "calltone") == 0) espEvent("[call] ampstart rate=%u ch=%u used=%u active=%d ring=%d",
                                 (unsigned)streamRate, (unsigned)streamCh,
                                 (unsigned)streamUsed(), (int)callTestActive, callRefRing ? 1 : 0);
  } else {
    // 任务创建失败降级：保留 ampI2sRun=false，由主循环 serviceAmpPlayback 写（兜底）
    ampPlayDone = false;
  }
  ampSetUi(2);
  postSpeechState(String(j.id), "playing");
  armAlarmIfNeeded(j);
  // oled-7.60 播放事件：开播一条，URL 截断到 120 字符够定位是哪条留言
  espEvent("[play] begin id=%s kind=%u sel=%u rate=%u ch=%u url=%.120s",
           j.id[0] ? j.id : "-", j.kind, (unsigned)j.listSel,
           (unsigned)streamRate, (unsigned)streamCh, j.url);
  return true;
}

// oled-7.51：关闭 I2S 前先停独立任务并取锁，确保 ampI2sTask 当前写入完成后再 end。
// 任务在 ampI2sRun=false 后最多再写 256 帧（几 ms），取锁会等它退出临界区。
static void ampI2sClose() {
  ampI2sRun = false;
  // oled-7.67：以「begin 成功过」为准，不再只看 ampI2sOpen。
  if (!ampI2sNeedEnd) return;
  if (ampI2sMux) xSemaphoreTake(ampI2sMux, portMAX_DELAY);
  i2sAmp.end();
  ampI2sNeedEnd = false;
  ampI2sOpen = false;
  if (ampI2sMux) xSemaphoreGive(ampI2sMux);
  // IDF 回收 TX DMA 内部 SRAM 不是同步的；留一点时间再让麦克风去申请。
  delay(50);
  espEvent("[i2s] amp end done needEnd=0");
}

// 播放完成：关 I2S、释放 WAV、按类型做收尾（已读标记 / speech done）。
static void ampFinishPlay(bool ok) {
  AmpJob j = ampCur;
  // oled-9.0：闹钟自然播完，清响铃态（auto/播完自停）。
  if (j.remKind == 1 && alarmRinging) {
    alarmRinging = false;
    alarmJobId[0] = 0;
    espEvent("[alarm] ring off (finished)");
  }
  if (String(j.id).startsWith("mu")) {
    musicFlags &= (uint8_t)~MF_OWNS;
    musicBaseMs = 0;
    musicFlags &= (uint8_t)~MF_PAUSED_UI;
  }
  if (String(j.id) == "ring") callRingQueued = false;  // oled-12.11：来电铃声循环重排队
  if (j.kind == AMP_SPEECH) speechJobQueued = false;
  // oled-7.61：当前条已结束（成功/失败），挂起的预取若还没放行就补放行，
  // 避免它永远卡在 pending（后续 releasePrefetchIfReady 不会再被调用）。
  if (ampPrefPendingOn) {
    AmpJob pr;
    taskENTER_CRITICAL(&ampPrefMux);
    pr = ampPrefPending;
    ampPrefPendingOn = false;
    ampPrefPending = AmpJob();
    taskEXIT_CRITICAL(&ampPrefMux);
    ampReqPush(pr);
    espEvent("[prefetch] released on finish id=%s", pr.id);
  }
  // oled-7.60 播放事件：结束一条，冻结本条全部诊断——这是定位「播十几秒静音」的铁证。
  // eof: 0=未结束 1=stalled超时 2=abort打断 3=content-length收齐 4=流关闭。
  // drop=环形缓冲被丢弃的残留帧数(用于判断是否还有未播完数据)。
  espEvent("[play] end id=%s ok=%d eof=%u dl=%u frames=%u pcm=%u i2s=%u ms=%u und=%u gap=%u",
           j.id[0] ? j.id : "-", ok ? 1 : 0, (unsigned)diagEofReason,
           (unsigned)diagDownloadBytes, (unsigned)diagDecodedFrames,
           (unsigned)diagPcmBytes, (unsigned)diagPlayFrames,
           (unsigned)(diagPlayStartMs ? (millis() - diagPlayStartMs) : 0),
           (unsigned)diagUnderrun, (unsigned)diagMaxWriteGapMs);
  ampI2sClose();
  ampStreaming = false;
  streamTail = streamHead;      // 丢弃缓冲里可能残留的尾帧
  ampCur = AmpJob();
  ampPcm = nullptr;
  ampFrames = ampFramePos = 0;
  ampI2sOpen = false;
  if (j.wav) { free(j.wav); j.wav = nullptr; }
  if (j.kind == AMP_LIST && ok && voiceListMode == 2 && j.id[0]
      && j.listSel < (uint32_t)voiceListCount && !voiceList[j.listSel].read) {
    markInboxRead(String(j.id));
    voiceList[j.listSel].read = true;
    if (inboxUnread > 0) inboxUnread--;
  }
  if (j.kind == AMP_SPEECH) {
    // 回报放到 netTask：主循环不做 HTTP。
    AmpJob r;
    r.type = AMPREQ_REPORT;
    r.jobOk = ok;
    strncpy(r.id, j.id, sizeof(r.id) - 1);
    ampReqPush(r);
  }
  ampSetUi(0);
  voiceListAt = millis();
  if (voiceListMode) showVoiceList();
  // 留言批量连播：本条播完自动推进下一条（队列已按旧→新排好）。
  // 用户切条/重播会经 handleRecAction 取消；录音打断则不再续播。
  if (j.kind == AMP_LIST && ok && voiceListMode == 2 && inboxBatchCount > 0
      && recPhase == REC_IDLE && !recBusy) {
    inboxBatchPos++;
    if (inboxBatchPos < inboxBatchCount) {
      voiceListSel = inboxBatchQueue[inboxBatchPos];
      requestVoiceItem(voiceListSel, true);
      if (voiceListSel + 1 < voiceListCount) requestVoiceItem(voiceListSel + 1, false);
      voiceListAt = millis();
      showVoiceList();
    } else {
      inboxBatchCount = 0;
      inboxBatchPos = 0;
    }
  }
  // 智能应答逐句连播：本句播完自动推进下一句。
  // 仅文字句（无 URL）不经过这里，由主循环 aiTick 延时推进。
  if (j.kind == AMP_LIST && voiceListMode == 3 && aiBatchCount > 0
      && recPhase == REC_IDLE && !recBusy) {
    if (!ok) aiReplyPlayFailed = true;
    if (aiContinuous) {
      aiContinuousFailed = !ok;
      portENTER_CRITICAL(&aiPageMux);
      aiPageEpoch++; aiPageRequestStart = -1; aiPageMailReady = false;
      portEXIT_CRITICAL(&aiPageMux);
      if (ok) { aiShownPage = voiceListCount - 1; voiceListSel = aiShownPage; }
      aiBatchCount = 0; aiBatchPos = 0;
      aiAnswerHoldUntil = millis() + 5000;
      aiMemoryLog(ok ? "finished" : "failed");
      if (ok) aiScheduleFollowup();
      showVoiceList();
      return;
    }
    aiBatchPos++;
    if (aiBatchPos < aiBatchCount && aiBatchPos < (uint32_t)voiceListCount) {
      aiPlayNext();
    } else {
      aiBatchCount = 0;
      aiBatchPos = 0;
      aiAnswerHoldUntil = millis() + 5000;
      aiScheduleFollowup();
      showVoiceList();
    }
  }
  // oled-8.13 兜底：若非应答身份(留言/音乐)的音频在应答准备页下收尾，
  // 上面的 AMP_LIST 分支不会执行 → aiShownPage 停在 -1、屏幕永远停在「回答正在准备…」。
  // 正常回答以 AMP_LIST 起播时 aiBatchCount 已被清零，这里不会误触发。
  if (j.kind != AMP_LIST && voiceListMode == 3 && aiBatchCount > 0
      && recPhase == REC_IDLE && !recBusy) {
    if (aiShownPage < 0) aiShownPage = voiceListSel;
    aiReplyPlayFailed = true;
    aiBatchCount = 0;
    aiBatchPos = 0;
    aiAnswerHoldUntil = millis() + 5000;
    showVoiceList();
  }
}

// 停止当前播放（切条用）：清 TX 缓冲、释放 WAV、丢弃过期下载/预取。
static void ampStopPlay() {
  espEvent("[i2s] ampStopPlay needEnd=%d busy=%d", ampI2sNeedEnd ? 1 : 0,
           ampBusy() ? 1 : 0);
  // oled-9.10：音乐被打断/被暂停：先记下 job 与断点位置，清完队列后再上报服务端。
  // MF_SILENT=1 表示服务端 stop/新点播/切歌触发的停播，不是打断，不上报 paused。
  char interruptedInbox[40] = {0};
  if (String(ampCur.id).startsWith("iv")) strncpy(interruptedInbox, ampCur.id, sizeof(interruptedInbox) - 1);
  else if (streamActive && String(streamId).startsWith("iv")) strncpy(interruptedInbox, streamId, sizeof(interruptedInbox) - 1);
  char pausedMusicId[40] = {0};
  uint32_t pausedMusicPos = 0;
  bool musicPausedReport = false;
  if (musicOwnsAmp && !(musicFlags & MF_SILENT)) {
    String pausedId = String("mu") + musicSeenJob;
    strncpy(pausedMusicId, pausedId.c_str(), sizeof(pausedMusicId) - 1);
    pausedMusicPos = musicPosMs();
    musicPausedReport = true;
  }
  musicFlags &= (uint8_t)~MF_OWNS;
  // oled-9.62：停播/暂停/切台/被语音抢占都清掉电台字幕，避免残页挂在下一段声音上。
  radioSubtitleClear();
  musicBaseMs = musicPausedReport ? pausedMusicPos : 0;   // 记住断点，供再次暂停上报
  speechJobQueued = false;
  char stoppedAlarmId[sizeof(alarmJobId)] = {0};
  // oled-9.9：无论哪种停止模式（any_key/assigned_key/auto）或哪种打断入口
  // （录音/提问/重播/留言/音乐/新回答抢占/远程），只要打断正在响的闹钟，
  // 都在此处统一按原 jobId 补报 done，避免服务端每 5s 重发同一条闹钟。
  // 回报必须放在下方 ampReqClear() 之后入队，否则会被清掉。
  if (alarmRinging) {
    strncpy(stoppedAlarmId, alarmJobId, sizeof(stoppedAlarmId) - 1);
    alarmRinging = false;
    alarmJobId[0] = 0;
    espEvent("[alarm] ring off (stopped) id=%s", stoppedAlarmId);
  }
  ampEpoch++;                          // 让已在下载的旧请求/结果作废
  // oled-7.61：流代次自增——旧 streamTask 每轮自检到此值变化即静默退出，
  // 不再用旧 URL 把尾巴写进新 ring（第二次接着播零点几秒的根因）。
  streamEpoch++;
  // 流式：通知 streamTask 停下载，作废进行中的流
  streamAbort = true;
  streamActive = false;
  ampStreaming = false;
  if (streamRing) { streamTail = streamHead; }
  ampI2sClose();                       // oled-7.51：先停独立任务再 end I2S
  if (ampCur.wav) { free(ampCur.wav); ampCur.wav = nullptr; }
  ampCur = AmpJob();
  ampPcm = nullptr;
  ampFrames = ampFramePos = 0;
  // 切条：把队列里属于旧条的下载请求/结果/预取全部丢弃，避免切完又冒出旧声音。
  ampReqClear();
  AmpJob drop;
  while (ampDonePop(&drop)) { if (drop.wav) free(drop.wav); }
  taskENTER_CRITICAL(&ampPrefMux);
  if (ampPref.wav) { free(ampPref.wav); ampPref.wav = nullptr; }
  ampPref = AmpJob();
  ampPrefPendingOn = false;            // oled-7.61：丢弃挂起的预取，切条后不再放行
  ampPrefPending = AmpJob();
  taskEXIT_CRITICAL(&ampPrefMux);
  // oled-9.9：清完队列后再补报闹钟 done（带 ok=true，服务端删队列任务、不再重发）。
  if (stoppedAlarmId[0]) {
    AmpJob r;
    r.type = AMPREQ_REPORT;
    r.jobOk = true;
    strncpy(r.id, stoppedAlarmId, sizeof(r.id) - 1);
    ampReqPush(r);
    espEvent("[alarm] report done id=%s", stoppedAlarmId);
  }
  if (interruptedInbox[0]) {
    AmpJob r; r.type = AMPREQ_INBOX_INTERRUPT;
    strncpy(r.id, interruptedInbox, sizeof(r.id) - 1);
    ampReqPush(r);
    espEvent("[inbox] interrupted id=%s", interruptedInbox);
  }
  // oled-9.10：音乐断点上报同样必须在 ampReqClear 之后入队
  if (musicPausedReport) {
    musicQueuePausedReport(pausedMusicId, pausedMusicPos);
    diagPlayFrames = 0;
    diagPlayStartMs = 0;
    musicFlags |= MF_PAUSED_UI;
    musicScreenUntil = millis() + 5000;
  }
  ampSetUi(0);
}

// 主循环每轮调用：最多写 256 帧（16k 下约 16ms 音频），不阻塞按键/OLED/心跳。
static void serviceAmpPlayback() {
  // 录音采集/试听/倒计时期间功放归录音会话独占：试听也写 i2sAmp，
  // 若旧回放状态还在，两路写同一 I2S 就会叠音。
  if (recBusy || recPhase != REC_IDLE) return;
  // oled-9.90：对讲由 ampI2sTask 持续写 I2S、netTask 填 streamRing，不走常规播放收尾状态机。
  if (callTalkActive) return;
  if (ampCur.kind == AMP_NONE) {
    // 流式就绪：streamTask 已解析头且预缓冲足够 → 启动流式播放
    // oled-8.02【短语音永不起播修复】：64KB 预缓冲是为吸收网络抖动（7.48），
    // 但 streamEof 后数据已全部落地、不会再有抖动，此时死等 64KB 只会永久卡住。
    // 实测百炼短句（1.9~2.3s）解完只有约 40KB，下载完成却不开播，屏幕停在 1/2。
    // 兜底：EOF 且 ring 有数据即开播。mp3Drain 在置 eof 前已 flush 解完尾部，
    // ampStartStream 也不清 ring，不会破坏 7.56 的 bit reservoir「咕噜」修复。
    if (streamActive && !streamAbort && !streamFail &&
        (streamUsed() >= STREAM_PREFILL || (streamEof && streamUsed() > 0))) {
      if (strcmp(streamId, "calltone") == 0) espEvent("[call] startplay used=%u active=%d busy=%d phase=%d eof=%d",
                                 (unsigned)streamUsed(), (int)callTestActive, (int)recBusy, (int)recPhase, (int)streamEof);
      AmpJob j;
      j.kind = streamKind;
      j.type = AMPREQ_DOWNLOAD;
      strncpy(j.id, streamId, sizeof(j.id) - 1);
      strncpy(j.url, streamUrl, sizeof(j.url) - 1);   // oled-7.61：补 URL，便于 begin 事件定位
      j.listSel = streamListSel;
      j.remKind = streamRemKind;
      j.remStop = streamRemStop;
      if (!ampStartStream(j)) {
        streamFail = true;
        streamActive = false;
        if (j.kind == AMP_SPEECH) {
          AmpJob r;
          r.type = AMPREQ_REPORT;
          r.jobOk = false;
          strncpy(r.id, j.id, sizeof(r.id) - 1);
          ampReqPush(r);
        }
        ampSetUi(0);
      }
      return;
    }
    // 流式失败/结束但没有可播任务：回报一次，避免队列卡住（speech 会每 5 秒重发）
    if (streamFail && streamId[0]) {
      AmpJob r;
      r.type = AMPREQ_REPORT;
      r.jobOk = false;
      strncpy(r.id, streamId, sizeof(r.id) - 1);
      ampReqPush(r);
      streamId[0] = 0;
      streamFail = false;
      streamActive = false;
    }
    // 整段队列（beep / 短音频兼容路径）
    AmpJob d;
    if (ampDonePop(&d)) {
      bool started = ampStartPlay(d);
      if (!started) {
        if (d.wav) free(d.wav);
        if (d.kind == AMP_SPEECH) {
          AmpJob r;
          r.type = AMPREQ_REPORT;
          r.jobOk = false;
          strncpy(r.id, d.id, sizeof(r.id) - 1);
          ampReqPush(r);
        }
        ampSetUi(0);
      }
    }
    return;
  }
  if (!ampI2sOpen) return;

  static int16_t out[256 * 2];
  if (ampStreaming) {
    // oled-7.51：正常情况由 ampI2sTask 专职写 I2S，主循环只检测播完并收尾。
    // 只有独立任务创建失败（降级）时才回到这里的原写法。
    if (ampI2sTaskH) {
      if (ampPlayDone) {
        ampPlayDone = false;
        streamActive = false;
        // oled-7.61：空等超时失败 → 收尾走失败分支（不标已读、不续播、语音回报失败）
        bool ok = !ampI2sStarved;
        ampFinishPlay(ok);
      }
      return;
    }
    // ---- 降级路径：任务创建失败，主循环自己写（可能卡顿，但能出声）----
    static int16_t mono[256];
    streamRead(mono, 256, ampCh);
    for (uint32_t k = 0; k < 256; k++) {
      int32_t v = (int32_t)mono[k] * ampVolume / 100;
      if (v > 32767) v = 32767;
      else if (v < -32768) v = -32768;
      out[k * 2] = (int16_t)v;
      out[k * 2 + 1] = (int16_t)v;
    }
    if (ampI2sMux) xSemaphoreTake(ampI2sMux, portMAX_DELAY);
    i2sAmp.write((uint8_t *)out, 256 * 4);
    if (ampI2sMux) xSemaphoreGive(ampI2sMux);
    if (streamEof && streamUsed() == 0) {
      streamActive = false;
      ampFinishPlay(true);
    }
    return;
  }

  // 整段：原有按 ampPcm 分块写
  uint32_t n = ampFrames - ampFramePos;
  if (!n) { ampFinishPlay(true); return; }
  if (n > 256) n = 256;
  for (uint32_t k = 0; k < n; k++) {
    int32_t v = ampPcm[(ampFramePos + k) * ampCh];
    if (ampCh == 2) v = (v + ampPcm[(ampFramePos + k) * ampCh + 1]) / 2;
    v = v * ampVolume / 100;
    if (v > 32767) v = 32767;
    else if (v < -32768) v = -32768;
    out[k * 2] = (int16_t)v;
    out[k * 2 + 1] = (int16_t)v;
  }
  i2sAmp.write((uint8_t *)out, n * 4);
  ampFramePos += n;
  if (ampFramePos >= ampFrames) ampFinishPlay(true);
}

// 整段 MP3 → 标准 44 字节 PCM16 WAV（oled-7.46，供预取/无 PSRAM 兜底路径）。
// 解码在 netTask 栈（16K words）上完成；成功返回新分配 buffer，失败返回 nullptr。
static uint8_t *ampMp3ToWav(const uint8_t *mp3, size_t len) {
  if (len < 4 || len > AMP_MAX_BYTES) return nullptr;
  // oled-7.76：这是第二套 minimp3 解码器 + 输出缓冲（原来静态占 11.3KB 内部 SRAM，
  // 与主解码路径 mp3Dec/mp3Pcm 完全重复）。本函数只在「整段下载兜底」路径用，
  // 不追求实时性，整体挪到 PSRAM；分配失败回落内部堆，功能不丢。
  static mp3dec_t *dec = nullptr;
  static int16_t *pcm = nullptr;
  if (!dec) {
    void *m = ps_malloc(sizeof(mp3dec_t));
    if (!m) m = malloc(sizeof(mp3dec_t));
    if (!m) return nullptr;
    dec = (mp3dec_t *)m;
  }
  if (!pcm) {
    void *m = ps_malloc(sizeof(int16_t) * MINIMP3_MAX_SAMPLES_PER_FRAME);
    if (!m) m = malloc(sizeof(int16_t) * MINIMP3_MAX_SAMPLES_PER_FRAME);
    if (!m) return nullptr;
    pcm = (int16_t *)m;
  }
  mp3dec_init(dec);
  const uint32_t MAX_PCM = AMP_MAX_BYTES - 64;
  uint8_t *out = (uint8_t *)ps_malloc(44 + MAX_PCM);
  if (!out) return nullptr;
  size_t off = 0, pcmBytes = 0;
  uint32_t rate = 0;
  uint8_t ch = 0;
  while (off + 4 <= len && pcmBytes + MINIMP3_MAX_SAMPLES_PER_FRAME * 2 <= MAX_PCM) {
    mp3dec_frame_info_t info;
    memset(&info, 0, sizeof(info));
    int samples = mp3dec_decode_frame(dec, mp3 + off, (int)(len - off), pcm, &info);
    if (info.frame_bytes <= 0) { off++; continue; }  // 跳过 ID3/坏字节
    off += info.frame_bytes;
    if (samples > 0 && info.channels >= 1 && info.channels <= 2
        && info.hz >= 8000 && info.hz <= 48000) {
      if (!rate) { rate = (uint32_t)info.hz; ch = (uint8_t)info.channels; }
      size_t n = (size_t)samples * info.channels * 2;
      if (pcmBytes + n <= MAX_PCM) {
        memcpy(out + 44 + pcmBytes, pcm, n);
        pcmBytes += n;
      }
    }
  }
  if (!rate || !pcmBytes) { free(out); return nullptr; }
  // 写标准 44 字节 WAV 头
  const uint32_t byteRate = rate * ch * 2;
  memcpy(out, "RIFF", 4);
  out[4] = (uint8_t)(36 + pcmBytes); out[5] = (uint8_t)((36 + pcmBytes) >> 8);
  out[6] = (uint8_t)((36 + pcmBytes) >> 16); out[7] = (uint8_t)((36 + pcmBytes) >> 24);
  memcpy(out + 8, "WAVEfmt ", 8);
  out[16] = 16; out[17] = 0; out[18] = 0; out[19] = 0;      // fmt chunk size
  out[20] = 1; out[21] = 0;                                  // PCM
  out[22] = ch; out[23] = 0;
  out[24] = (uint8_t)rate; out[25] = (uint8_t)(rate >> 8);
  out[26] = (uint8_t)(rate >> 16); out[27] = (uint8_t)(rate >> 24);
  out[28] = (uint8_t)byteRate; out[29] = (uint8_t)(byteRate >> 8);
  out[30] = (uint8_t)(byteRate >> 16); out[31] = (uint8_t)(byteRate >> 24);
  out[32] = (uint8_t)(ch * 2); out[33] = (uint8_t)((ch * 2) >> 8);
  out[34] = 16; out[35] = 0;
  memcpy(out + 36, "data", 4);
  out[40] = (uint8_t)pcmBytes; out[41] = (uint8_t)(pcmBytes >> 8);
  out[42] = (uint8_t)(pcmBytes >> 16); out[43] = (uint8_t)(pcmBytes >> 24);
  Serial.printf("[amp] mp3 decoded %u bytes -> %u Hz/%dch %uB pcm\n", (unsigned)len,
                (unsigned)rate, (int)ch, (unsigned)pcmBytes);
  return out;
}

// 下载一个播放任务的音频（WAV 或 MP3）到 PSRAM；MP3 整段解码成 WAV。失败返回 nullptr。
// 调用方负责 free。
static uint8_t *ampDownload(const String &path, int *outLen) {
  *outLen = 0;
  WiFiClient client;
  HTTPClient http;
  // yuntu 直链是绝对地址（http://...），走隧道的兜底路径才需要拼 serverBase。
  String full = (path.startsWith("http://") || path.startsWith("https://")) ? path : serverBase + path;
  if (!http.begin(client, full)) return nullptr;
  http.setTimeout(15000);
  int code = http.GET();
  if (code != 200) {
    http.end();
    Serial.printf("[amp] download HTTP %d\n", code);
    return nullptr;
  }
  int size = http.getSize();
  if (size <= 44 || size > (int)AMP_MAX_BYTES) {
    http.end();
    Serial.printf("[amp] size %d rejected\n", size);
    return nullptr;
  }
  uint8_t *buf = (uint8_t *)ps_malloc(size);
  if (!buf) {
    http.end();
    Serial.println("[amp] ps_malloc failed");
    return nullptr;
  }
  WiFiClient *stream = http.getStreamPtr();
  size_t got = 0;
  uint32_t lastData = millis();
  while (got < (size_t)size) {
    size_t avail = stream->available();
    if (avail) {
      size_t want = (size_t)size - got;
      if (want > avail) want = avail;
      int n = stream->readBytes(buf + got, want);
      if (n > 0) {
        got += n;
        lastData = millis();
      }
    } else if (millis() - lastData > 5000) {
      break;
    } else {
      delay(1);
    }
  }
  http.end();
  if (got < 44) {
    free(buf);
    return nullptr;
  }
  Serial.printf("[amp] downloaded %u/%d bytes\n", (unsigned)got, size);
  // oled-7.46：整段兜底路径也支持 MP3——解码成标准 WAV 后交给原 ampParseWav。
  if (memcmp(buf, "RIFF", 4) != 0) {
    uint8_t *wav = ampMp3ToWav(buf, got);
    free(buf);
    if (!wav) return nullptr;
    *outLen = (int)(44 + ((uint32_t)wav[40] | ((uint32_t)wav[41] << 8)
               | ((uint32_t)wav[42] << 16) | ((uint32_t)wav[43] << 24)));
    return wav;
  }
  *outLen = (int)got;
  return buf;
}

// ---- MP3 软解（oled-7.46）：minimp3 增量解码，输出 PCM 写同一环形缓冲 ----
// 解码器状态只在 streamTask 内使用（单生产者）；scratch 在 decode 内部栈上，故 streamTask 栈需加大。
static mp3dec_t mp3Dec;
// oled-7.76：内部 SRAM 只剩 ~19KB，解码输入缓冲改放 PSRAM（顺序访问，无实时性要求）。
// 分配失败时回落到内部堆，保证功能不丢（只是没省到内存）。
#define MP3_IN_CAP 6144
static uint8_t *mp3In = nullptr;                     // 跨网络块的输入暂存（PSRAM）
static size_t mp3InLen = 0;
static int16_t mp3Pcm[MINIMP3_MAX_SAMPLES_PER_FRAME]; // 1152 帧 × 2 声道（留在内部：I2S 供数关键路径）

/** 把暂存缓冲里的 MP3 字节尽量解成 PCM 写环形缓冲；采样率/声道由首帧回传。
 *  环形缓冲剩余空间不足一帧时不消费输入（留待外层让出 CPU 后重试），避免丢帧出杂音。
 *  oled-7.56「咕噜」修复：minimp3 的 bit reservoir 要求解码时能"看到"后续帧头。
 *  7.55 的边下边解（尤其 samples<=0 保留输入重试）会在分块边界用不完整缓冲
 *  重新定帧、memset 掉 reservoir；静音帧几乎不携带位流，音乐第一帧全靠前面
 *  攒的 reservoir，结果静音→音乐过渡帧被解坏 → "损坏CD 咕噜一下"（仿真里
 *  过渡帧差 21616、后续帧削顶到 32768），也解释了"开头就有声音的歌不会"。
 *  修法：攒够 MP3_MIN_FEED 连续字节才解码，保证一次能看到足够帧头；
 *  下载结束时 flush=true 解尾部。固件同款 minimp3 在 64~4096 字节各种分块下
 *  验证：前 60 帧与全量解码逐样本一致。 */
static void mp3Drain(bool *gotHeader, uint32_t *rate, uint8_t *ch, bool flush) {
  const uint32_t FRAME_PCM_MAX = MINIMP3_MAX_SAMPLES_PER_FRAME * 2; // 1152×2ch×2B
  const size_t MP3_MIN_FEED = 4096;    // 约 0.34s@96kbps，足够看清后续帧头
  if (!mp3In) {                        // 惰性分配：PSRAM 优先，失败回落内部堆
    mp3In = (uint8_t *)ps_malloc(MP3_IN_CAP);
    if (!mp3In) mp3In = (uint8_t *)malloc(MP3_IN_CAP);
    if (!mp3In) return;                // 没缓冲就放弃解码，外层会按失败收尾
  }
  while (mp3InLen >= 4 && !streamAbort) {
    if (!flush && mp3InLen < MP3_MIN_FEED) break;  // 攒批不足：保留输入等后续字节
    if (STREAM_CAP - streamUsed() < FRAME_PCM_MAX) break;  // 空间不足，保留本帧输入
    mp3dec_frame_info_t info;
    memset(&info, 0, sizeof(info));
    int samples = mp3dec_decode_frame(&mp3Dec, mp3In, (int)mp3InLen, mp3Pcm, &info);
    if (samples > 0 && info.channels >= 1 && info.channels <= 2
        && info.hz >= 8000 && info.hz <= 48000) {
      if (!*gotHeader) {
        *rate = (uint32_t)info.hz;
        *ch = (uint8_t)info.channels;
        *gotHeader = true;
      }
      size_t wrote = streamWrite((const uint8_t *)mp3Pcm, (size_t)samples * info.channels * 2);
      diagDecodedFrames++;
      diagPcmBytes += (uint32_t)wrote;
      // 只有真正解出 PCM 才按 frame_bytes 消费输入。
      int used = info.frame_bytes;
      if (used >= (int)mp3InLen) mp3InLen = 0;
      else { memmove(mp3In, mp3In + used, mp3InLen - used); mp3InLen -= used; }
    } else {
      // oled-7.55 根因修复：samples<=0 时 minimp3 仍可能已填入 frame_bytes
      //（找到帧头但 reservoir/bitstream 尚未就绪，或仍在跳 ID3/前导同步）。
      // 此时该帧 PCM 并未输出，若照旧按 frame_bytes 消费输入，就等于静默丢掉
      // 整帧音频。网络块越碎丢得越多 → 起播瞬间 TCP 小包丢帧 → 快进+噪音跳变，
      // 待 TCP 窗口打开块变大后才恢复正常，正好对应用户描述。
      // 修法：解不出帧时保留全部暂存字节，等后续数据让解码器在更完整的
      // 缓冲上重新定帧；仅当暂存确实写满才留尾部 4 字节，防止损坏流死锁。
      if (mp3InLen >= MP3_IN_CAP) {
        memmove(mp3In, mp3In + mp3InLen - 4, 4);
        mp3InLen = 4;
      }
      break;
    }
  }
}

// 流式下载任务（oled-7.46）：专职 HTTP，按魔数自动选 WAV/MP3，把解码后的 PCM 持续写入环形缓冲。
// 不碰 I2S、不做心跳——这些在主循环/netTask。缓冲满时让出 CPU 等主循环消费。
// 【栈优化】大局部数组一律 static（单 streamTask 实例，静态存储安全），不占任务栈。
static char streamUrlSnap[384];
static uint8_t streamWavHeader[1024];
static uint8_t streamChunk[2048];

// oled-7.73：放行被挂起的整段预取。
// 【7.61 旧逻辑的致命缺陷】原来只要主播放下载跨过 128KB 就放行预取，导致两个
// 大文件连接（现场 2.8MB + 2.28MB）并发；heap 仅 ~19KB 时 lwIP 的 TCP 接收窗口
// 被两份 RX 缓冲吃光，服务器数据发不过来 —— 现场日志：主播放下到 131329B 放行
// 预取后 12s 无数据 → stalled → retry 重连只下 5255B 再卡死 → 播一半静音。
// 改为：只有当前流「下载完成」(streamEof) 或播放结束(ampFinishPlay) 才放行，
// 保证任意时刻只有一个大文件连接在跑。
static void releasePrefetchIfReady(uint32_t dl) {
  (void)dl;
  if (!streamEof || !ampPrefPendingOn) return;
  AmpJob pr;
  taskENTER_CRITICAL(&ampPrefMux);
  if (!ampPrefPendingOn) { taskEXIT_CRITICAL(&ampPrefMux); return; }
  pr = ampPrefPending;
  ampPrefPendingOn = false;
  ampPrefPending = AmpJob();
  taskEXIT_CRITICAL(&ampPrefMux);
  ampReqPush(pr);
  espEvent("[prefetch] released id=%s dl=%u wait=%ums", pr.id, (unsigned)dl,
           (unsigned)(millis() - prefetchBlockedAt));
}

// oled-9.1：领取第 idx 块音频 URL。返回 true 且 urlOut 写入相对 URL。
// 202=还没合好（调用方稍后重试）；410=该块合成失败；404/其它=应答失效，放弃续播。
// 在 streamTask 内同步调用（独立任务，不阻塞主循环/心跳）。
static int aiFetchChunk(uint8_t idx, String &urlOut) {
  if (!netEnabled || WiFi.status() != WL_CONNECTED) return -1;  // 网络不可用，稍后重试
  String url = serverBase + "/api/device/esp/ai-reply/chunk?deviceId=" + deviceId
      + "&sid=" + String(aiStreamSid) + "&seq=" + String(aiStreamSeq) + "&idx=" + String(idx);
  WiFiClient client;
  HTTPClient http;
  if (!http.begin(client, url)) return -1;
  http.setConnectTimeout(1200); http.setTimeout(1500);
  int code = http.GET();
  String body;
  if (code == 200) {
    int len = http.getSize();
    if (len > 0 && len < 512) body = http.getString();
  }
  http.end();
  if (code == 200 && body.length()) {
    // body: sid|seq|idx|url
    int p1 = body.indexOf('|'), p2 = body.indexOf('|', p1 + 1), p3 = body.indexOf('|', p2 + 1);
    if (p3 > 0 && body.substring(0, p1) == String(aiStreamSid)
        && body.substring(p1 + 1, p2) == String(aiStreamSeq)
        && body.substring(p2 + 1, p3) == String(idx)) {
      urlOut = body.substring(p3 + 1);
      if (urlOut.length() && urlOut.length() < 384) return 1;   // 就绪
    }
    return -2;                                                   // 内容校验失败
  }
  if (code == 202) return 0;    // pending
  if (code == 410) return 2;    // failed
  return -2;                    // 404/其它：应答失效
}

void ampStreamTask(void *) {
  for (;;) {
    if (streamGo) xSemaphoreTake(streamGo, portMAX_DELAY);
    else vTaskDelay(pdMS_TO_TICKS(100));
    if (!streamActive || streamAbort) continue;

    // oled-7.61 代次快照：切条/重播/录音打断时 ampStopPlay 与投递方都会自增
    // streamEpoch。本任务每轮自检，一旦代次变了就静默退出——旧任务的
    // streamEof/streamFail/done 事件绝不能写进新请求的状态（根治「接着播尾巴」）。
    const uint32_t myEpoch = streamEpoch;
    espEvent("[stream] task go id=%s ep=%u", streamId, (unsigned)myEpoch);   // oled-7.80 诊断

    // 本条任务的快照：url/id 由投递方在置 streamActive 前写好
    char *url = streamUrlSnap;
    strncpy(url, streamUrl, sizeof(streamUrlSnap) - 1);
    url[sizeof(streamUrlSnap) - 1] = 0;
    String full = (strncmp(url, "http://", 7) == 0 || strncmp(url, "https://", 8) == 0)
        ? String(url) : serverBase + String(url);
    // oled-9.11 电台直播流：URL 含 /radio/stream 即电台。断流后回到直播边缘无限重连，
    // 且不清空 ring（已缓冲音频继续播）；普通音乐/应答保持"起播后不重下"策略不变。
    // 只用 String::indexOf（String 已在链），不引入新 libc 函数；不解析任何服务端时间戳，
    // 避免历史踩过的 13位毫秒→32位 toInt/strtoul 溢出坑。
    const bool radioLive = String(url).indexOf("/radio/stream") >= 0;

    // oled-7.61 断流自动重试：整个下载流程最多跑 STREAM_MAX_RETRY+1 遍。
    // oled-9.1：分块续播时，每块各自享有 STREAM_MAX_RETRY+1 遍重试（attempt 在续块时归零）。
    // 注意所有失败/收尾分支在写全局标志前都要确认 myEpoch 仍有效。
    uint8_t attempt = 0;
    while (attempt <= STREAM_MAX_RETRY) {
      if (myEpoch != streamEpoch || !streamActive || streamAbort) break;

      WiFiClient client;
      HTTPClient http;
      bool stale = false;        // 代次失效：静默退出，不碰任何全局播放状态
      bool retryWanted = false;  // 本次 stalled 且还有重试机会
      bool isMp3 = true;
      bool gotHeader = false;    // 提到 attempt 块顶：收尾 flush 段也要用
      uint32_t downloaded = 0;
      int64_t contentLen = 0;
      uint32_t rate = 0;
      uint8_t channels = 0;

      if (!http.begin(client, full)) {
        espEvent("[stream] http.begin failed id=%s url=%.100s", streamId, url);
        if (myEpoch == streamEpoch && attempt >= STREAM_MAX_RETRY) streamFail = true;
        break;
      }
      http.setTimeout(15000);
      const char* transferKeys[] = {"Transfer-Encoding"};
      http.collectHeaders(transferKeys, 1);
      int code = http.GET();
      if (code != 200 && code != 206) {   // 206=Range 续传（sendFile 支持）
        espEvent("[stream] HTTP %d id=%s", code, streamId);
        http.end();
        // 电台：服务端首字节看门狗/上游抖动会回 503 或超时(-11)，这里重连一次再判失败；
        // attempt 有上限，源站长期不可用时不至于无限重连。
        if (radioLive && myEpoch == streamEpoch && !streamAbort && attempt < STREAM_MAX_RETRY) {
          attempt++;
          retryWanted = true;
          break;
        }
        if (myEpoch == streamEpoch) streamFail = true;
        break;
      }
      espEvent("[stream] GET %d len=%d id=%s", code, (int)http.getSize(), streamId);   // oled-7.80 诊断

      String transferEncoding = http.header("Transfer-Encoding");
      transferEncoding.trim(); transferEncoding.toLowerCase();
      if (transferEncoding.length() && transferEncoding != "chunked" && transferEncoding != "identity") {
        espEvent("[stream] unsupported transfer id=%s", streamId);
        http.end();
        if (myEpoch == streamEpoch) streamFail = true;
        break;
      }
      HttpAudioBody<WiFiClient> body(http.getStreamPtr(), transferEncoding == "chunked");
      HttpAudioBody<WiFiClient>* net = &body;
      espEvent("[stream] body chunked=%u ep=%u id=%s", transferEncoding == "chunked", (unsigned)myEpoch, streamId);
      // 嗅探前 4 字节：RIFF=WAV；ID3 或 MPEG 同步字(0xFF + 0xE0 掩码)=MP3。
      uint8_t head[4];
      size_t hlen = 0;
      uint32_t hStart = millis();
      while (hlen < 4 && !streamAbort && myEpoch == streamEpoch) {
        size_t avail = net->available();
        if (avail) {
          int n = net->readBytes(head + hlen, avail > (4 - hlen) ? (4 - hlen) : avail);
          if (n > 0) { hlen += n; hStart = millis(); }
        } else if (millis() - hStart > 8000) {
          espEvent("[stream] head timeout hlen=%u id=%s", (unsigned)hlen, streamId);   // oled-7.80 诊断
          break;
        }
        else vTaskDelay(1);
      }
      if (myEpoch != streamEpoch) stale = true;
      else if (hlen < 4 || streamAbort) {
        http.end();
        if (attempt >= STREAM_MAX_RETRY) streamFail = true;
        break;
      }
      if (!stale) {
        espEvent("[stream] head ep=%u bytes=%02x%02x%02x%02x id=%s", (unsigned)myEpoch, head[0], head[1], head[2], head[3], streamId);
        isMp3 = memcmp(head, "RIFF", 4) != 0;
        if (isMp3 && !(head[0] == 0xFF && (head[1] & 0xE0) == 0xE0)
            && memcmp(head, "ID3", 3) != 0) {
          espEvent("[stream] unknown magic %02x %02x %02x %02x ep=%u id=%s", head[0], head[1], head[2], head[3], (unsigned)myEpoch, streamId);
          http.end();
          if (attempt >= STREAM_MAX_RETRY) streamFail = true;
          break;
        }

        if (!isMp3) {
          // === WAV 路径：按 RIFF chunk 结构找 data 段 ===
          uint8_t *header = streamWavHeader;
          memcpy(header, head, 4);
          size_t wlen = 4;
          hStart = millis();
          while (wlen < 44 && !streamAbort && myEpoch == streamEpoch) {
            size_t avail = net->available();
            if (avail) {
              size_t want = 44 - wlen;
              if (want > avail) want = avail;
              if (want > sizeof(streamWavHeader) - wlen) want = sizeof(streamWavHeader) - wlen;
              int n = net->readBytes(header + wlen, want);
              if (n > 0) { wlen += n; hStart = millis(); }
            } else if (millis() - hStart > 8000) break;
            else vTaskDelay(1);
          }
          if (myEpoch != streamEpoch) stale = true;
          else if (wlen < 44 || streamAbort || memcmp(header + 8, "WAVE", 4) != 0) {
            http.end();
            if (attempt >= STREAM_MAX_RETRY) streamFail = true;
            break;
          }
          if (!stale) {
            uint16_t bits = ampLe16(header + 34);
            size_t dataOff = 0;
            size_t pos = 12;
            while (pos + 8 <= wlen) {
              uint32_t csize = ampLe32(header + pos + 4);
              if (memcmp(header + pos, "data", 4) == 0) { dataOff = pos + 8; break; }
              if (csize == 0 || pos + 8 + csize > sizeof(streamWavHeader)) break;
              pos += 8 + csize + (csize & 1);
            }
            rate = ampLe32(header + 24);
            channels = ampLe16(header + 22);
            if (!dataOff || !rate || bits != 16 || (channels != 1 && channels != 2)
                || rate < 8000 || rate > 48000) {
              Serial.printf("[stream] bad wav rate=%u bits=%u ch=%u off=%u\n", rate, bits, channels, (unsigned)dataOff);
              http.end();
              if (attempt >= STREAM_MAX_RETRY) streamFail = true;
              break;
            }
            streamRate = rate; streamCh = channels;
            if (strcmp(streamId, "calltone") == 0) espEvent("[call] wavhead rate=%u ch=%u dataOff=%u bits=%u",
                                 (unsigned)rate, (unsigned)channels, (unsigned)dataOff, (unsigned)bits);
            hlen = wlen; // 已消费完整 WAV 头；否则下载总数永远比 Content-Length 少40字节
            if (wlen > dataOff) streamWrite(header + dataOff, wlen - dataOff);
          }
        } else {
          // === MP3 路径：初始化解码器，喂首 4 字节后增量解码 ===
          // oled-7.81【崩溃根因】mp3In 在 7.76 由静态数组改成惰性 ps_malloc，
          // 但分配写在 mp3Drain 里，而这里在调 mp3Drain 之前就 memcpy 了 4 字节
          // → 写地址 0 → StoreProhibited panic。现场表现完全对得上：
          // 取到 MP3 后 8 秒必重启（poll 一投递就崩）、WAV 走另一分支毫发无损、
          // seq 每次重启 +1（7.78 那次 15 分钟涨了 98）。
          if (!mp3In) {
            mp3In = (uint8_t *)ps_malloc(MP3_IN_CAP);
            if (!mp3In) mp3In = (uint8_t *)malloc(MP3_IN_CAP);
          }
          if (!mp3In) { streamFail = true; break; }   // 没缓冲就别往下走，按失败收尾
          mp3dec_init(&mp3Dec);
          mp3InLen = 0;
          memcpy(mp3In, head, 4); mp3InLen = 4;
          gotHeader = false;
          mp3Drain(&gotHeader, &rate, &channels, false);
          if (gotHeader) { streamRate = rate; streamCh = channels; }
        }
      }

      if (!stale) {
        // 持续读字节填缓冲：WAV 直接写 PCM；MP3 先暂存再解码。满则让出等消费。
        uint8_t *chunk = streamChunk;
        uint32_t lastData = millis();
        uint32_t lastDiag = lastData;
        gotHeader = (rate != 0);
        // Chunked completion is signalled by the body adapter, not socket closure.
        contentLen = transferEncoding == "chunked" ? -1 : http.getSize();
        downloaded = (uint32_t)hlen;   // MP3嗅探4字节；WAV包含完整已消费文件头
        diagDownloadBytes = downloaded;
        while (!streamAbort && streamActive && myEpoch == streamEpoch) {
          if (radioLive && millis() - lastDiag >= 5000) {
            lastDiag = millis();
            espEvent("[radio] progress ep=%u dl=%u ring=%u header=%u idle=%u id=%s", (unsigned)myEpoch, (unsigned)downloaded, (unsigned)streamUsed(), (unsigned)gotHeader, (unsigned)(lastDiag - lastData), streamId);
          }
          size_t avail = net->available();
          if (avail) {
            if (isMp3) {
              // 【oled-7.49 丢数据修复】先把暂存里能解的帧尽量解出，腾出空间。
              // 环形缓冲满时 mp3Drain 会 break 不消费输入——必须等消费后再读 HTTP，
              // 绝不能 read 后丢弃。
              mp3Drain(&gotHeader, &rate, &channels, false);
              if (gotHeader && streamRate != rate) { streamRate = rate; streamCh = channels; }
              size_t inSpace = MP3_IN_CAP - mp3InLen;
              if (inSpace == 0) { vTaskDelay(5); lastData = millis(); continue; }
              size_t want = avail;
              if (want > sizeof(streamChunk)) want = sizeof(streamChunk);
              if (want > inSpace) want = inSpace;   // 只读取暂存装得下的字节
              int n = net->readBytes(chunk, want);
              if (n > 0) {
                downloaded += (uint32_t)n;
                diagDownloadBytes = downloaded;
                releasePrefetchIfReady(downloaded);   // oled-7.73：仅下载完成后真正放行
                lastData = millis();
                streamProgressAt = lastData;          // oled-7.79：真实收到字节才算有进展
                memcpy(mp3In + mp3InLen, chunk, n);
                mp3InLen += (size_t)n;
                mp3Drain(&gotHeader, &rate, &channels, false);
                if (gotHeader && streamRate != rate) { streamRate = rate; streamCh = channels; }
              }
            } else {
              // WAV：按环形缓冲空间限流读取（原始 PCM 直接写入）
              uint32_t used = streamUsed();
              uint32_t space = STREAM_CAP - used;
              if (space == 0) { vTaskDelay(5); lastData = millis(); continue; }
              size_t want = avail;
              if (want > sizeof(streamChunk)) want = sizeof(streamChunk);
              if (want > space) want = space;
              int n = net->readBytes(chunk, want);
              if (n > 0) {
                downloaded += (uint32_t)n;
                diagDownloadBytes = downloaded;
                releasePrefetchIfReady(downloaded);   // oled-7.73：仅下载完成后真正放行
                lastData = millis();
                streamProgressAt = lastData;          // oled-7.79：真实收到字节才算有进展
                streamWrite(chunk, n);
              }
            }
          } else {
            if (body.failed() || body.ended()) {
              espEvent("[stream] body end bad=%u dl=%u ep=%u id=%s", body.failed(), (unsigned)downloaded, (unsigned)myEpoch, streamId);
              if (radioLive) retryWanted = true;
              else if (body.failed()) streamFail = true;
              else diagEofReason = 3;
              break;
            }
            // 没有可读字节：优先用内容长度判断完成（最可靠）。
            if (contentLen > 0 && (int64_t)downloaded >= contentLen) { diagEofReason = 3; break; }
            if (millis() - lastData > STALL_MS) {
              // 一旦识别出音频格式，主循环可能随时起播；禁止重新GET从头追加。
              // 用本次局部rate而非跨任务ampUiState，避免起播竞态导致偷偷重播。
              if (radioLive && myEpoch == streamEpoch && !streamAbort) {
                // oled-9.11 电台断流：直播无限流，回到直播边缘重连。代次/abort 已在 while 条件
                // 与本分支双重校验——stop 会自增 streamEpoch+置 streamAbort，这里立刻不再重连。
                retryWanted = true;
              } else if (attempt < STREAM_MAX_RETRY && rate == 0) {
                retryWanted = true;              // 仅尚未产生可播放音频时允许从头重试
              } else {
                // oled-7.62：重试耗尽必须显式置失败标志。否则 ampI2sTask 因
                // streamEof 正常收尾时 ok=!ampI2sStarved 会判成功、误标已读。
                diagEofReason = 1;
                if (myEpoch == streamEpoch) streamFail = true;
                espEvent("[stream] stalled %us dl=%u/%lld final=%d",
                         (unsigned)(STALL_MS / 1000), downloaded,
                         (long long)contentLen, 1);
                if (rate) espEvent("[stream] no-restart id=%s rate=%u dl=%u/%lld", streamId,
                    (unsigned)rate, downloaded, (long long)contentLen);
              }
              break;
            }
            vTaskDelay(2);
          }
        }
        if (myEpoch != streamEpoch) stale = true;
        if (streamAbort || !streamActive) diagEofReason = 2;
      }

      http.end();
      // oled-7.79：以前这里是纯静默 break，导致「反复重下、永不起播」在设备侧
      // 一行日志都没有（只能靠服务端数请求猜）。补一条，标明被谁作废。
      if (stale) {
        espEvent("[stream] stale abort id=%s dl=%u/%lld ep=%u->%u",
                 streamId, downloaded, (long long)contentLen,
                 (unsigned)myEpoch, (unsigned)streamEpoch);
        break;                      // 代次失效：静默退出，不污染新请求
      }

      if (retryWanted) {
        if (radioLive) {
          // 电台重连：保留 ring 里已缓冲的音频继续播，只丢弃暂存里断口处的残帧。
          // attempt 不递增（直播无限流，无限重连）；间隔稍长避免源站持续失败时忙循环。
          mp3InLen = 0;
          diagEofReason = 0;
          espEvent("[radio] reconnect id=%s dl=%u ep=%u", streamId, downloaded, (unsigned)myEpoch);
          vTaskDelay(pdMS_TO_TICKS(1000));
          // attempt 保持不动 → while(attempt <= STREAM_MAX_RETRY) 继续；顶部重新校验代次。
        } else {
          if (streamRing) streamTail = streamHead;   // 丢弃本次写进 ring 的残缺数据
          mp3InLen = 0;
          diagEofReason = 0;
          espEvent("[stream] retry %u/%u id=%s dl=%u", (unsigned)(attempt + 1),
                   (unsigned)(STREAM_MAX_RETRY + 1), streamId, downloaded);
          vTaskDelay(pdMS_TO_TICKS(250));
          attempt++;                // while 循环：手动递增，等价于原 for 的 attempt++
        }
        continue;                   // 下一次 attempt：重新 GET 同一 URL（电台=直播边缘）
      }

      if (isMp3) {
        // 收尾：把暂存里剩余帧解出，加无进展保护避免死循环卡住任务。
        uint32_t noProgress = 0;
        while (mp3InLen >= 4 && !streamAbort && myEpoch == streamEpoch) {
          size_t before = mp3InLen;
          mp3Drain(&gotHeader, &rate, &channels, true);
          if (mp3InLen >= before) {
            if (++noProgress > 100) {
              Serial.println("[stream] drain stuck, drop tail");
              break;
            }
            vTaskDelay(2);
            continue;
          }
          noProgress = 0;
        }
      }
      releasePrefetchIfReady(downloaded);   // oled-7.73：下载完成才放行预取
      espEvent("[stream] done %s id=%s dl=%u/%lld frames=%u eof=%u chunk=%u/%u",
               isMp3 ? "mp3" : "wav", streamId, downloaded, (long long)contentLen,
               (unsigned)diagDecodedFrames, (unsigned)diagEofReason,
               aiStreamMode ? (unsigned)(aiChunkIdx + 1) : 0, aiStreamMode ? (unsigned)aiChunkTotal : 0);

      // oled-9.1 分块续播：非最后一块时，领取下一块写进同一个 ring，不置 streamEof。
      // 后台还在合成时服务端回 202，这里最多等约 12s（远小于当前块播放时长）；
      // 代次变化/打断则立即放弃。下一块失败(410)/失效(404)时置失败收尾，绝不清空在播的 ring。
      if (aiStreamMode && (aiChunkIdx + 1) < aiChunkTotal) {
        String nextUrl;
        int fr = -1;
        uint32_t fetchStart = millis();
        while (aiChunkIdx + 1 < aiChunkTotal && myEpoch == streamEpoch
               && streamActive && !streamAbort && millis() - fetchStart < 12000) {
          fr = aiFetchChunk(aiChunkIdx + 1, nextUrl);
          if (fr == 1) break;                       // 就绪
          if (fr == 2 || fr == -2) break;           // 失败/失效，不再等
          vTaskDelay(pdMS_TO_TICKS(300));           // 0=pending 或 -1=网络暂不可用
        }
        if (fr == 1 && myEpoch == streamEpoch && streamActive && !streamAbort) {
          aiChunkIdx++;
          strncpy(url, nextUrl.c_str(), sizeof(streamUrlSnap) - 1);
          url[sizeof(streamUrlSnap) - 1] = 0;
          full = (strncmp(url, "http://", 7) == 0 || strncmp(url, "https://", 8) == 0)
              ? String(url) : serverBase + String(url);
          attempt = 0;                              // 每块独立重试预算；while 顶部会重新校验代次
          espEvent("[stream] chunk-next idx=%u url=%.100s", (unsigned)aiChunkIdx, url);
          continue;                                 // 下载下一块，续写同一个 ring
        }
        // 领取失败/超时：把已下好的部分作为本次应答的结尾，标记原因后正常收尾。
        aiChunkFailReason = (fr == 2 || fr == -2) ? 2 : 1;
        espEvent("[stream] chunk-fetch-fail reason=%u idx=%u", (unsigned)aiChunkFailReason, (unsigned)(aiChunkIdx + 1));
      }
      streamEof = true;             // ampI2sTask 播完缓冲后置 ampPlayDone 收尾
      break;                        // 本条完成，退出重试循环
    }
  }
}

// oled-7.51 独立 I2S 播放任务（根治卡顿）：
// 7.50 实测 gap=74ms（主循环两次喂 I2S 的最大间隔）远超 ESP_I2S 的 DMA 缓冲(~32ms)，
// 主循环被 OLED I2C/按键/心跳拖住时 I2S 断供 → 卡顿/忽快忽慢。
// 这里专职流式播放的 I2S 写入：一直在独立任务里循环写，i2s_channel_write 阻塞等待
// DMA 腾位，硬件时钟自然形成恒定节奏，不受主循环调度影响。
// 与录音试听/切条共用 i2sAmp：ampI2sMux 保护 write，结束/停止前先关 ampI2sRun 再取锁。
void ampI2sTask(void *) {
  static int16_t mono[256];
  static int16_t out[256 * 2];
  for (;;) {
    if (ampI2sGo) xSemaphoreTake(ampI2sGo, portMAX_DELAY);
    else { vTaskDelay(pdMS_TO_TICKS(20)); continue; }

    if (strcmp(streamId, "calltone") == 0) espEvent("[call] i2s awake run=%d open=%d streaming=%d abort=%d busy=%d phase=%d ring=%d active=%d",
                                 (int)ampI2sRun, (int)ampI2sOpen, (int)ampStreaming, (int)streamAbort,
                                 (int)recBusy, (int)recPhase, callRefRing ? 1 : 0, (int)callTestActive);
    // 本轮播放：持续写，直到流结束或外部中止（录音/切条会置 ampI2sRun=false）
    SCENE(P_AMP_PLAY);                        // 每次开始播放记一次，死在播放里能看出来
    uint32_t emptySince = millis();           // oled-7.61：缓冲连续空起点
    while (ampI2sRun && ampI2sOpen && ampStreaming && !streamAbort
           && !recBusy && recPhase == REC_IDLE) {
      uint32_t used = streamUsed();
      // oled-9.94：对讲下行由服务端 4ms/128B 细流供给，ampI2sTask 每轮写 256 帧。
      // 必须攒满整块再写，否则半块开写时 streamRead() 会把不足部分补静音，
      // 周期性形成「半块真声 + 半块静音」脉冲（playDiag underrun 偏高）。
      if (callTalkActive && used < (uint32_t)ampCh * 256 * 2) {
        vTaskDelay(1);
        continue;
      }
      if (used < (uint32_t)ampCh * 2) {
        if (streamEof && used) { streamFail = true; } // 截断 PCM 不当作成功
        if (streamEof && !streamFail) break;  // 下载收齐且缓冲空 → 正常播完
        // oled-7.62：streamTask 重试耗尽后的真失败，立即收尾，不等兜底。
        if (streamFail) {
          ampI2sStarved = true;
          espEvent("[play] starved fail dl=%u", (unsigned)diagDownloadBytes);
          break;
        }
        // oled-7.62：缓冲空等兜底从 5s 放宽到 25s。7.61 的 5s 抢在 streamTask
        // 15s stalled retry 之前清掉 streamActive，导致 retry 永远走不到。
        // 现在顺序是：12s stalled → retry 重新 GET（含建连）→ 再 12s，
        // 25s 只覆盖「建连极慢/任务卡死」的兜底，不干预正常重试窗口。
        if (millis() - emptySince > I2S_STARVE_MS) {
          diagEofReason = 1;
          ampI2sStarved = true;
          espEvent("[play] starved %us empty dl=%u",
                   (unsigned)(I2S_STARVE_MS / 1000), (unsigned)diagDownloadBytes);
          break;
        }
        vTaskDelay(1);                        // 缓冲暂时空，等 streamTask 填
        continue;
      }
      emptySince = millis();                  // 有数据，重置空等计时
      size_t validFrames = streamRead(mono, 256, ampCh);
      // oled-9.79：AEC 参考信号直接取「乘过 ampVolume、真正写入 I2S DMA」的这份 PCM，
      // 而不是第二颗麦克风（历史 oled-9.27 双麦 NLMS 失败根因：参考非因果、声学路径不同）。
      const bool refOn = (callTestActive || callTalkActive) && callRefRing;
      int16_t *ring = callRefRing;
      const uint32_t refBase = callRefWritten;
      for (uint32_t k = 0; k < 256; k++) {
        int32_t v = (int32_t)mono[k] * ampVolume / 100;
        if (v > 32767) v = 32767;
        else if (v < -32768) v = -32768;
        out[k * 2] = (int16_t)v;
        out[k * 2 + 1] = (int16_t)v;
        if (refOn) ring[(refBase + k) & (CALL_REF_CAP - 1)] = (int16_t)v;
      }
      if (refOn) { __sync_synchronize(); callRefWritten = refBase + 256; }
      xSemaphoreTake(ampI2sMux, portMAX_DELAY);
      if (!ampI2sRun || !ampI2sOpen) {        // 等锁期间被停止，放弃本次写入
        xSemaphoreGive(ampI2sMux);
        break;
      }
      size_t written = i2sAmp.write((uint8_t *)out, 256 * 4);
      aiWrittenFrames += (uint32_t)min(validFrames, written / 4);
      if (written != 256 * 4) { streamFail = true; ampI2sStarved = true; }
      xSemaphoreGive(ampI2sMux);

      // 节拍诊断（写入节奏现在由本任务保证，不再受主循环影响）
      uint32_t nowMs = millis();
      if (diagPlayStartMs == 0) diagPlayStartMs = nowMs;
      else {
        uint32_t g = nowMs - diagLastWriteMs;
        if (g > diagMaxWriteGapMs) diagMaxWriteGapMs = g;
        if (g > 10) diagSlowWrites++;
      }
      diagLastWriteMs = nowMs;
      diagPlayFrames += 256;
      // oled-7.52：开播前 2 秒窗口，第一次跨过 2000ms 时冻结（只记一次）
      if (!diagWinDone && diagPlayStartMs) {
        uint32_t el = millis() - diagPlayStartMs;
        if (el >= 2000) {
          diagWinFrames = diagPlayFrames;
          diagWinMs = el;
          diagWinUnderrun = diagUnderrun;
          diagWinDone = true;
        }
      }
    }
    // oled-7.52：播完瞬间冻结总账，避免心跳在播放结束后才采到导致 pms 虚高
    diagEndFrames = diagPlayFrames;
    diagEndMs = diagPlayStartMs ? (millis() - diagPlayStartMs) : 0;
    diagEndUnderrun = diagUnderrun;
    ampI2sRun = false;
    ampPlayDone = true;                       // 通知主循环做收尾（UI/队列/回报留在主循环）
  }
}

// 回报播放阶段，后台据此把「下载中」切成「播放中」。
static void postSpeechState(const String &jobId, const char *state) {
  String req = "{\"deviceId\":\"" + deviceId + "\",\"id\":\"" + jobId
      + "\",\"state\":\"" + state + "\"}";
  String resp;
  wsCall("POST", "/api/device/esp/speech/status", req, resp, 4000);
}

// netTask：处理主循环投递的下载/回报请求。只做 HTTP，绝不碰 I2S。
static void serviceAmpRequests() {
  AmpJob req;
  while (popAmpRequest(&req)) {
    if (req.type == AMPREQ_REPORT || req.type == AMPREQ_INBOX_INTERRUPT) {
      // 播放结束回报：失败任务若不回报，服务端会每 5 秒重播一次。
      String body = "{\"deviceId\":\"" + deviceId + "\",\"id\":\"" + String(req.id)
          + "\",\"ok\":" + (req.jobOk ? "true" : "false") + "}";
      String rpath = String(req.id).startsWith("iv") ? (req.type == AMPREQ_INBOX_INTERRUPT ? "/api/device/esp/inbox/voice-interrupt" : "/api/device/esp/inbox/voice-done")
          : String(req.id).startsWith("mu") ? "/api/device/esp/music/done" : "/api/device/esp/speech/done";
      String resp;
      wsCall("POST", rpath, body, resp, 6000);
      continue;
    }
    // oled-9.10：音乐断点上报 / 续播确认（独立于播放完成回报；失败重试一次）
    if (req.type == AMPREQ_MUSIC_PAUSED || req.type == AMPREQ_MUSIC_RESUMED || req.type == AMPREQ_SCHEDULE_ACK) {
      String jobId = String(req.id);
      if (jobId.startsWith("mu")) jobId = jobId.substring(2);
      String path = req.type == AMPREQ_SCHEDULE_ACK ? "/api/device/esp/music/schedule-ack" : req.type == AMPREQ_MUSIC_PAUSED ? "/api/device/esp/music/paused" : "/api/device/esp/music/resumed";
      String body = "{\"deviceId\":\"" + deviceId + "\",\"job\":\"" + jobId + "\"";
      if (req.type == AMPREQ_MUSIC_PAUSED) body += ",\"posMs\":" + String((unsigned long)req.len);
      body += "}";
      for (uint8_t attempt = 0; attempt < 2; attempt++) {
        if (deviceId.isEmpty() || WiFi.status() != WL_CONNECTED) break;
        String resp;
        if (wsCall("POST", path, body, resp, 5000)) break;
        vTaskDelay(pdMS_TO_TICKS(200));
      }
      continue;
    }
    if (req.type != AMPREQ_DOWNLOAD || !req.url[0]) continue;
    // 录音/切条已经打断过播放：这条旧请求作废，不要再出声。
    if (req.epoch != ampEpoch) {
      if (req.kind == AMP_SPEECH) speechJobQueued = false;
      continue;
    }
    if (deviceId.isEmpty() || WiFi.status() != WL_CONNECTED) {
      // 网络断了：回报失败，别让队列卡住。
      if (req.kind == AMP_SPEECH) {
        speechJobQueued = false;
        AmpJob r;
        r.type = AMPREQ_REPORT;
        r.jobOk = false;
        strncpy(r.id, req.id, sizeof(r.id) - 1);
        ampReqPush(r);
      }
      continue;
    }
    ampSetUi(1);                                      // 屏幕：下载中
    // 流式下载（oled-7.44）：交给独立 streamTask，本任务不阻塞（心跳照常）。
    // 预取项暂不走流式（切换会冲掉当前流），保留旧整段路径。
    if (!req.prefetch && streamRing) {
      // oled-7.61：递增流代次，让可能仍在下载的旧 streamTask 自检退出。
      // 旧任务检测到 epoch 变化后静默退出（不写 streamEof/Fail/done、不再写 ring），
      // 随后回到 streamGo 等待；本次 give 的信号会被它在新一轮取到，用新 URL 下载。
      // 单 streamTask 实例串行处理，无需阻塞等待旧任务退出。
      streamEpoch++;
      strncpy(streamUrl, req.url, sizeof(streamUrl) - 1);
      streamUrl[sizeof(streamUrl) - 1] = 0;
      strncpy(streamId, req.id, sizeof(streamId) - 1);
      streamId[sizeof(streamId) - 1] = 0;
      streamKind = req.kind;
      streamListSel = req.listSel;
      streamRemKind = req.remKind;
      streamRemStop = req.remStop;
      streamEof = false;
      streamFail = false;
      streamAbort = false;
      streamHead = streamTail = 0;
      streamProgressAt = millis();                    // oled-7.79：投递即计时，避免误判僵死
      streamActive = true;
      espEvent("[amp] stream go id=%s ep=%u go=%d", streamId, (unsigned)streamEpoch,
               streamGo ? 1 : 0);                     // oled-7.80 诊断
      if (streamGo) xSemaphoreGive(streamGo);
      continue;                                       // streamTask 异步处理，不在此等待
    }
    // oled-7.73 预取节流（收紧）：只要当前流还在下载(streamActive && !streamEof)，
    // 预取一律挂起到 pending，不看已下载多少。旧版 128KB 门槛会让两个大文件并发，
    // 在 heap ~19KB 时吃光 TCP 窗口 → 主播放 stalled（现场日志已证）。
    // 放行时机只有两个：streamTask 下载完成(streamEof=true)，或播放结束(ampFinishPlay)。
    if (req.prefetch && streamActive && !streamEof) {
      taskENTER_CRITICAL(&ampPrefMux);
      ampPrefPending = req;
      ampPrefPendingOn = true;
      taskEXIT_CRITICAL(&ampPrefMux);
      prefetchBlockedAt = millis();
      espEvent("[prefetch] held id=%s dl=%u", req.id, (unsigned)diagDownloadBytes);
      ampSetUi(0);
      continue;
    }
    // 预取 / 无 PSRAM 兜底：原整段下载
    int len = 0;
    espEvent("[amp] whole id=%s ring=%d", req.id, streamRing ? 1 : 0);   // oled-7.80 诊断
    uint8_t *wav = ampDownload(String(req.url), &len);
    // 下载途中被录音打断：结果直接丢弃，否则录完试听时又会冒出旧留言。
    if (wav && req.epoch != ampEpoch) { free(wav); if (req.kind == AMP_SPEECH) speechJobQueued = false; ampSetUi(0); continue; }
    if (wav) {
      req.wav = wav;
      req.len = (uint32_t)len;
      if (req.prefetch) {
        // 预取项放独立槽，覆盖旧的（旧的要 free）；不进播放队列，不自动出声。
        taskENTER_CRITICAL(&ampPrefMux);
        if (ampPref.wav) free(ampPref.wav);
        ampPref = req;
        taskEXIT_CRITICAL(&ampPrefMux);
      } else {
        ampDonePush(req);                             // 主循环取走并启动播放
      }
    } else if (req.kind == AMP_SPEECH) {
      speechJobQueued = false;
      AmpJob r;
      r.type = AMPREQ_REPORT;
      r.jobOk = false;
      strncpy(r.id, req.id, sizeof(r.id) - 1);
      ampReqPush(r);
    }
    ampSetUi(0);
  }
}

// netTask：问服务端有没有待播任务，有就投递下载请求（下载/播放都不占主循环）。
// oled-9.0：从 speech URL 的 query 里取一个参数值（不分配内存，写进调用者 buf）。
static void urlQueryVal(const String &url, const char *key, char *out, size_t cap) {
  out[0] = 0;
  int q = url.indexOf('?');
  if (q < 0) return;
  String query = url.substring(q + 1);
  int start = 0;
  while (start <= query.length()) {
    int amp = query.indexOf('&', start);
    if (amp < 0) amp = query.length();
    String pair = query.substring(start, amp);
    int eq = pair.indexOf('=');
    if (eq > 0 && pair.substring(0, eq).equals(key)) {
      String v = pair.substring(eq + 1);
      // URL 解码：只处理 %XX（rid/rem/sm 都是简单值，够用）。
      String dec;
      for (int i = 0; i < (int)v.length(); i++) {
        if (v.charAt(i) == '%' && i + 2 < (int)v.length()) {
          char h[3] = { v.charAt(i + 1), v.charAt(i + 2), 0 };
          dec += (char)strtol(h, nullptr, 16);
          i += 2;
        } else dec += v.charAt(i);
      }
      strncpy(out, dec.c_str(), cap - 1);
      out[cap - 1] = 0;
      return;
    }
    start = amp + 1;
  }
}

static void pollSpeechPlayback() {
  if (PIN_I2S_AMP_BCLK < 0 || PIN_I2S_AMP_DIN < 0) return;   // 该板没有功放
  // oled-7.75：安全/救援模式停「服务端推来就自动响」这条路径（它要下载+解码+I2S，
  // 是崩溃高发区）。用户按「新留言 / 语音列表」手动播放不受影响。
  if (runMode != MODE_NORMAL) return;
  if (deviceId.isEmpty() || WiFi.status() != WL_CONNECTED) return;
  // oled-9.10：音乐播放中也要轮询新留言/闹钟/提醒——取到后请主循环先暂停音乐（记断点），
  // 播完该条语音后服务端会下发 resume 自动续播。其它播放占用仍等下一轮。
  const bool musicActive = musicOwnsAmp;
  if (ampBusy() && !musicActive) return;              // 试听/列表/后台播放中，等下一轮
  if (speechJobQueued || speechPreemptHit) return;    // 已有待播语音（含抢占请求），不重复投递
  // oled-7.79【长语音永不起播修复】：流式下载攒够 STREAM_PREFILL(64KB) 之前，
  // ampCur.kind 还是 AMP_NONE，ampBusy() 拦不住 → 每轮轮询都重新投递 → 投递方
  // streamEpoch++ → 在途 streamTask 检测到代次变化静默退出 → 新连接从头再下。
  // 只要首块数据在轮询间隔内到不了 64KB（≈13KB/s）就永远攒不满，实测 298s 语音
  // 每 6.14s 重下一次、70+ 次都不断（服务端 morgan 只有请求行、无完成行）。
  // 现在：有在途流且 45s 内收到过字节 → 不重复投递；真僵死才允许重来。
  if (!musicActive && streamActive && (millis() - streamProgressAt) < STREAM_STALE_MS) return;
  // oled-7.80 诊断：7.79 的门闸在实机没拦住（服务端每 8.9s 一次重下），
  // 先把三个判据打出来，看是 streamActive 假、progressAt 过期，还是根本没走流式。
  espEvent("[poll] go act=%d prog=%u ring=%d", (int)streamActive,
           (unsigned)(millis() - streamProgressAt), streamRing ? 1 : 0);
  SCENE(P_SPEECH_POLL);
  String body;
  if (!getText("/api/device/esp/speech?deviceId=" + deviceId + "&format=text", body)) return;
  body.trim();
  if (!body.length()) return;
  int bar = body.indexOf('|');
  if (bar <= 0) return;
  AmpJob req;
  req.type = AMPREQ_DOWNLOAD;
  req.kind = AMP_SPEECH;
  req.epoch = ampEpoch;   // oled-7.80：不填会被 serviceAmpRequests 的 epoch 校验整条丢弃
  strncpy(req.id, body.substring(0, bar).c_str(), sizeof(req.id) - 1);
  String speechUrl = body.substring(bar + 1);
  strncpy(req.url, speechUrl.c_str(), sizeof(req.url) - 1);
  // oled-9.0：解析提醒/闹钟标记（普通语音这两个参数不存在，保持 0）。
  char vRem[16] = {0}, vSm[16] = {0};
  urlQueryVal(speechUrl, "rem", vRem, sizeof(vRem));
  urlQueryVal(speechUrl, "sm", vSm, sizeof(vSm));
  if (strcmp(vRem, "alarm") == 0) req.remKind = 1;
  else if (strcmp(vRem, "reminder") == 0) req.remKind = 2;
  if (strcmp(vSm, "any_key") == 0) req.remStop = 1;
  else if (strcmp(vSm, "assigned_key") == 0) req.remStop = 2;
  else if (strcmp(vSm, "auto") == 0) req.remStop = 3;
  if (musicActive) {
    // 音乐播放中：不能在本任务里动 I2S，交给主循环先 ampStopPlay（上报断点），
    // 主循环停好音乐后置 speechPollNow，本任务立刻重新 GET /speech 并正常投递
    // （不另存 URL 缓冲，省 400+ 字节 RAM；服务端在 done 前会一直返回同一条）。
    speechPreemptHit = true;
    espEvent("[speech] preempt music id=%s", req.id);
    return;
  }
  // 投递成功才置 speechJobQueued（队列满时下一轮 poll 还会取到同一条）
  if (ampReqPush(req)) speechJobQueued = true;
}

// 短提示音：新留言与列表到边界时用，不打断正在播放/试听的音频。
static void ampBeep() {
  if (PIN_I2S_AMP_BCLK < 0 || PIN_I2S_AMP_DIN < 0) return;
  if (ampBusy()) return;   // 试听/列表/后台播放中，不抢同一路 I2S
  // oled-7.76：原 tone[44+8000] 占 8KB 内部 SRAM，但实际只用到 44+1920*2=3884。
  // 缩到 4096 并同步收紧 frames 上限（(4096-44)/2 = 2026），省 3.9KB。
  static uint8_t tone[44 + 4096];
  uint32_t frames = (uint32_t)REC_RATE * 120 / 1000;
  if (frames > 2000) frames = 2000;
  uint32_t dataLen = frames * 2;
  recWriteWavHeader(tone, dataLen);
  for (uint32_t i = 0; i < frames; i++) {
    int16_t v = (int16_t)(16000.0f * sinf(2.0f * PI * 1200.0f * i / REC_RATE));
    tone[44 + i * 2] = (uint8_t)(v & 0xFF);
    tone[45 + i * 2] = (uint8_t)((v >> 8) & 0xFF);
  }
  // 投递到播放队列：提示音也走非阻塞状态机，不占主循环。
  uint8_t *wav = (uint8_t *)ps_malloc(44 + dataLen);
  if (!wav) return;
  memcpy(wav, tone, 44 + dataLen);
  AmpJob j;
  j.type = AMPREQ_DOWNLOAD;
  j.kind = AMP_BEEP;
  j.wav = wav;
  j.len = 44 + dataLen;
  if (!ampDonePush(j)) free(wav);
}

// ------------------------------------------------------------ 设备上的语音列表
//
// 两个列表共用一块缓存：本机录音（服务端已保存的 WAV）与新留言（收件箱）。
// 上/下切换不循环，到边界播短提示音并提示；播放留言后回报已读。

static int splitPipe(const String &line, String *out, int maxParts) {
  int n = 0;
  int start = 0;
  for (int i = 0; i <= (int)line.length() && n < maxParts; i++) {
    if (i == (int)line.length() || line.charAt(i) == '|') {
      out[n++] = line.substring(start, i);
      start = i + 1;
    }
  }
  return n;
}

static String voiceWhen(uint64_t ts) {
  if (!ts) return "--";
  if (ts < 100000000000ULL) ts *= 1000;        // 兼容旧版秒级时间戳
  time_t t = (time_t)(ts / 1000) + 8 * 3600;   // 设备不存时区，固定按北京时间显示
  struct tm tmv;
  gmtime_r(&t, &tmv);
  char buf[20];
  snprintf(buf, sizeof(buf), "%02d-%02d %02d:%02d",
           tmv.tm_mon + 1, tmv.tm_mday, tmv.tm_hour, tmv.tm_min);
  return String(buf);
}

static String voiceDur(uint32_t ms) {
  char buf[16];
  snprintf(buf, sizeof(buf), "%u.%us", (unsigned)(ms / 1000), (unsigned)((ms % 1000) / 100));
  return String(buf);
}

static void clearVoiceList() {
  for (int i = 0; i < VOICE_LIST_MAX; i++) voiceList[i] = VoiceItem();
  voiceListCount = 0;
  voiceListSel = 0;
}

static void cancelInboxBatch() {
  inboxBatchCount = 0;
  inboxBatchPos = 0;
}

// 列表按时间倒序返回（最新在索引 0）。未读要从旧到新播，所以从尾部往前收集；
// 一条未读都没有时只播最新一条（索引 0）。播放中标记已读不会打乱已排好的队列。
static void buildInboxBatch() {
  inboxBatchCount = 0;
  inboxBatchPos = 0;
  for (int i = voiceListCount - 1; i >= 0; i--) {
    if (!voiceList[i].read && inboxBatchCount < VOICE_LIST_MAX) {
      inboxBatchQueue[inboxBatchCount++] = i;
    }
  }
  if (!inboxBatchCount) {
    inboxBatchQueue[0] = 0;
    inboxBatchCount = 1;
  }
}

static void addVoiceLine(const String &line, int mode) {
  if (voiceListCount >= VOICE_LIST_MAX) return;
  String parts[6];
  int need = (mode == 1) ? 5 : 6;
  if (splitPipe(line, parts, need) != need) return;
  VoiceItem &it = voiceList[voiceListCount];
  if (mode == 1) {
    it.name = parts[0];
    // 13 位毫秒时间戳必须 64 位解析；toInt() 32 位会夹到 INT32_MAX，
    // 列表时间固定显示 1970-01-26 04:31（7.59 修复）。
    it.ts = strtoull(parts[1].c_str(), nullptr, 10);
    it.ms = (uint32_t)parts[2].toInt();
    it.size = (uint32_t)parts[3].toInt();
    it.url = parts[4];
  } else {
    it.id = parts[0];
    // 13 位毫秒时间戳必须 64 位解析；toInt() 32 位会夹到 INT32_MAX，
    // 列表时间固定显示 1970-01-26 04:31（7.59 修复）。
    it.ts = strtoull(parts[1].c_str(), nullptr, 10);
    it.ms = (uint32_t)parts[2].toInt();
    it.size = (uint32_t)parts[3].toInt();
    it.read = parts[4].toInt() != 0;
    it.url = parts[5];
  }
  if (it.url.isEmpty()) return;
  voiceListCount++;
}

// oled-9.62：4 行整页文字。智能应答分页和电台字幕共用，text 里的 '\n' 是服务端切好的页内换行。
static void drawTextPage(const char *left, const char *right, const char *text) {
  if (!oledOk || screenOff) return;
  u8g2.clearBuffer();
  u8g2.setFont(u8g2_font_wqy12_t_gb2312);
  // oled-9.74：标题行内容由服务端按后台模板下发，超宽走跑马灯（相位由 drawScreen 的滚动 tick 推进）。
  // 右侧标签存在时给它留出 96px 起的 32px，只在左侧 90px 内滚。
  const int titlePx = (right && *right) ? 90 : 122;
  static String titleCache;
  static int titleCacheW = -1;
  // oled-9.76：文字变了不等于要重滚。时间类占位符每分钟只换数字、显示宽度不变，
  // 这时保留相位继续滚；只有宽度变了（换电台 / 改模板 / 换状态词）才回行首。
  // 按宽度判断不依赖具体模板写法；代价是同宽度的新内容也会接着滚。
  if (titleCache != left) {
    int w = utf8Width(String(left));
    if (w != titleCacheW) { phaseTitle = 0; rowPhaseAt[0] = millis(); }
    titleCache = left;
    titleCacheW = w;
  }
  marqueeLine(String(left), 3, 11, titlePx, phaseTitle, true);
  if (right && *right) {
    u8g2.setFont(u8g2_font_6x10_tf); u8g2.drawStr(96, 10, right);
    u8g2.setFont(u8g2_font_wqy12_t_gb2312);
  }
  char line[64] = {0}; size_t used = 0; int row = 0;
  const char *s = text;
  while (*s && row < 4) {
    uint8_t c = (uint8_t)*s;
    int n = c < 0x80 ? 1 : (c < 0xE0 ? 2 : (c < 0xF0 ? 3 : 4));
    if (*s == '\n') {
      drawTextCN(3, 24 + row++ * 13, line); used = 0; line[0] = 0; s++; continue;
    }
    if (used + n >= sizeof(line)) break;
    memcpy(line + used, s, n); line[used + n] = 0;
    // oled-9.68：折行按 cnWidth 量（繁体回退字算 12px），否则缺字按 0 宽会导致溢出屏宽。
    if (used && cnWidth(line) > 122) {
      line[used] = 0; drawTextCN(3, 24 + row++ * 13, line);
      used = 0; line[0] = 0; continue;
    }
    used += n; s += n;
  }
  if (used && row < 4) drawTextCN(3, 24 + row * 13, line);
  scrScrollRows = (utf8Width(String(left)) > titlePx) ? 1u : 0u;
  u8g2.sendBuffer();
}

static void radioSubtitleClear() {
  // oled-9.67：这里**不能**清 musicIsRadio。它标记的是「当前这一轨是不是电台」，
  // 由 play/resume 时按 URL 赋值；15 秒无新页/暂停/停播都会走到这里，
  // 之前顺手清掉会让同一条电台在首次超时后永久不再认字幕（用户实测）。
  radioSubActive = false;
  radioSubUntil = 0;
  radioSubSeq = 0;
  radioSubText[0] = 0;
  radioHeadLine[0] = 0;
}

static void showVoiceList() {
  // 智能应答：句子文字是主角，放第 2 行走跑马灯；序号放第 3 行。
  if (voiceListMode == 3) {
    if (!voiceListCount) { oledShow("智能应答", "列表为空", ""); return; }
    if (!oledOk || screenOff) return;
    if (aiShownPage < 0) { oledShow("稍等", "回答正在准备…", ""); return; }
    const VoiceItem &it = voiceList[aiShownPage];
    const char *head = aiContinuousFailed ? "播放中断" : ((!aiContinuous && it.url.length() == 0) ? "语音暂不可用" : (aiAnswerHoldUntil ? "回答完毕" : (ampUiState == 2 ? "回答" : "加载中")));
    char page[20]; snprintf(page, sizeof(page), "%d/%d", aiShownPage + 1 + (aiPaged ? aiPageBase : 0), aiPaged ? aiPageTotal : voiceListCount);
    // 服务端分页；旧服务端文本也按真实像素宽度安全换行，不再横向滚动。
    drawTextPage(head, page, it.name.c_str());
    return;
  }
  const char *title = (voiceListMode == 1) ? "本机录音" : "新留言";
  if (!voiceListCount) {
    oledShow(title, "列表为空", "");
    return;
  }
  const VoiceItem &it = voiceList[voiceListSel];
  String line = String(voiceListSel + 1) + "/" + String(voiceListCount) + "  " + voiceWhen(it.ts);
  String info = voiceDur(it.ms) + " · " + String((unsigned)(it.size / 1024)) + "KB";
  if (voiceListMode == 2) info += it.read ? " · 已读" : " · 未读";
  oledShow(title, line, info, "上/下切换 · 播放");
}

// 投递一条列表项的下载请求：命中预取则直接用缓存，否则让 netTask 下载。
// playNow=false 时只预取、不出声（用于打开列表时备好下一条）。
static void requestVoiceItem(int idx, bool playNow) {
  if (idx < 0 || idx >= voiceListCount) return;
  const VoiceItem &it = voiceList[idx];
  // 先看预取槽里是否正好是这条：命中就免下载，直接进播放队列。
  taskENTER_CRITICAL(&ampPrefMux);
  bool prefHit = ampPref.wav && ampPref.kind == AMP_LIST
      && ampPref.listSel == (uint32_t)idx;
  if (prefHit) {
    AmpJob hit = ampPref;
    ampPref = AmpJob();       // 取走后清空，wav 所有权随 hit 转出
    taskEXIT_CRITICAL(&ampPrefMux);
    if (playNow) {
      ampDonePush(hit);
    } else {
      // 不该发生（预取项就是给当前条用的），保险起见释放。
      if (hit.wav) free(hit.wav);
    }
  } else {
    taskEXIT_CRITICAL(&ampPrefMux);
  }
  if (prefHit) return;

  AmpJob req;
  req.type = AMPREQ_DOWNLOAD;
  req.kind = AMP_LIST;
  req.listSel = (uint32_t)idx;
  req.prefetch = !playNow;
  strncpy(req.url, it.url.c_str(), sizeof(req.url) - 1);
  strncpy(req.id, it.id.c_str(), sizeof(req.id) - 1);
  ampReqPush(req);
}

// 播放列表当前条：异步投递下载（netTask 下载 → 主循环分块播放），不阻塞按键。
static void playVoiceListCurrent() {
  if (!voiceListMode || !voiceListCount) {
    oledToast("播放", "还没有可播放的内容", "先打开列表并选择一条");
    return;
  }
  ampStopPlay();                       // 切条/重播：停掉当前并清掉过期下载
  requestVoiceItem(voiceListSel, true);
  // 预取「下一条」：只一条，不按整个列表缓存（PSRAM 上限 1.5MB）。
  if (voiceListSel + 1 < voiceListCount) requestVoiceItem(voiceListSel + 1, false);
  voiceListAt = millis();
  showVoiceList();
}

void openVoiceList(int mode) {
  cancelInboxBatch();                  // 重新打开列表：旧的批量连播作废
  if (recPhase != REC_IDLE) {
    oledToast("列表", "请先处理当前录音", "发送或删除后再看列表");
    return;
  }
  if (deviceId.isEmpty() || WiFi.status() != WL_CONNECTED) {
    oledToast(mode == 1 ? "本机录音" : "新留言", "网络未连接", "连上 WiFi 后再试");
    return;
  }
  String body;
  String path = (mode == 1)
      ? "/api/device/esp/audio/list?deviceId=" + deviceId + "&format=text"
      : "/api/device/esp/inbox?deviceId=" + deviceId + "&format=text";
  oledShow(mode == 1 ? "本机录音" : "新留言", "加载中…");
  if (!getText(path, body)) {
    oledToast(mode == 1 ? "本机录音" : "新留言", "加载失败", "检查网络后重试");
    voiceListMode = 0;
    drawMain();
    return;
  }
  clearVoiceList();
  int start = 0;
  while (start < (int)body.length()) {
    int nl = body.indexOf('\n', start);
    String line = (nl < 0) ? body.substring(start) : body.substring(start, nl);
    line.trim();
    if (line.length()) addVoiceLine(line, mode);
    if (nl < 0) break;
    start = nl + 1;
  }
  if (!voiceListCount) {
    voiceListMode = 0;
    oledToast(mode == 1 ? "本机录音" : "新留言", "暂无内容",
              mode == 1 ? "先长按录音键录一段" : "收到新留言后再打开");
    drawMain();
    return;
  }
  voiceListMode = mode;
  voiceListAt = millis();
  if (mode == 2) {
    // 打开即播全部未读（按旧→新）；一条未读都没有时只播最新一条。
    buildInboxBatch();
    voiceListSel = inboxBatchQueue[0];
  } else {
    voiceListSel = 0;
  }
  // 打开即出声：异步下载后立即播放首条。
  playVoiceListCurrent();
}

void moveVoiceList(int dir) {
  const char *title = (voiceListMode == 1) ? "本机录音" : "新留言";
  if (!voiceListMode) {
    oledToast("列表", "还没有打开列表", "先按「录音列表」或「新留言」");
    return;
  }
  voiceListAt = millis();
  if (!voiceListCount) {
    oledToast(title, "列表为空", "");
    return;
  }
  if (dir < 0 && voiceListSel == 0) {
    oledToast(title, "已经是第一条", "不能继续往前");
    ampBeep();
    return;
  }
  if (dir > 0 && voiceListSel >= voiceListCount - 1) {
    oledToast(title, "已经是最后一条", "不能继续往后");
    ampBeep();
    return;
  }
  voiceListSel += dir;
  // 切条即出声：核心体验，不再需要另按「播放」。
  playVoiceListCurrent();
}

static void markInboxRead(const String &msgId) {
  if (msgId.isEmpty() || WiFi.status() != WL_CONNECTED) return;
  String req = "{\"deviceId\":\"" + deviceId + "\",\"id\":\"" + msgId + "\"}";
  String resp;
  wsCall("POST", "/api/device/esp/inbox/read", req, resp, 5000);
}

// 语音类按键的本地动作：命中返回 true（不再发给服务端）。
bool handleRecAction(const String &act) {
  // oled-9.8：所有进入本地录音动作的路径（433/KWS/按键）统一兜底：
  // 闹钟响铃时先按停止逻辑处理并回报 done，不让动作执行把响铃静默清掉。
  if (stopAlarmByKey(act)) return true;
  aiFollowAt = 0; aiFollowMax = 0;
  // oled-7.67：动作级日志——守卫拒绝、状态冲突都能在后台看到。
  espEvent("[key] act=%s busy=%d phase=%d cap=%d", act.c_str(),
           recBusy ? 1 : 0, (int)recPhase, recCapMicOpen ? 1 : 0);
  // 任何其它语音键都中断未读连播；rec_inbox 例外，由 openVoiceList 重建队列。
  // 已播完的已标记已读，没轮到的保持未读，下次按「新留言」继续播。
  if (act != "rec_inbox") cancelInboxBatch();
  // 「录音」点按切换（oled-7.44）：空闲→开始非阻塞录音；录音中→停止进试听。
  if (act == "record") {
    if (recBusy && recCapMicOpen) { recStopReq = true; return true; }
    if (recBusy || recPhase != REC_IDLE) {
      oledToast("录音", "请先处理当前录音", "发送或丢弃后再录");
      return true;
    }
    kwsStartCapture();
    return true;
  }
  // 「立即发送」：回放或 5 秒倒计时中也能中断并发送（recSendNow 内部会先 end I2S）。
  // rec_send 是旧配置里的「发送当前录音」，语义相同，保留兼容。
  if (act == "rec_send" || act == "record_quick") {
    if (recBuf) recSendNow();
    else oledToast("立即发送", "没有可发送的录音", "短按录音键先录一段");
    return true;
  }
  // 「丢弃当前录音」：回放或倒计时中也能中断并删除。
  if (act == "rec_delete") {
    if (recBuf) recDiscard(false);
    else oledToast("丢弃", "没有可丢弃的录音", "短按录音键先录一段");
    return true;
  }
  // oled-7.58：「重听当前未发送录音」——回放还在内存里、尚未上传的那一条。
  // 与「重播当前录音」不同：后者只播后台已保存的录音列表，等这条自动发送后
  // 才能听到；这里在试听/倒计时阶段随时可绑定按键反复重听。
  if (act == "rec_replay") {
    if (recBuf) recReplay();
    else oledToast("重听录音", "没有待发送的录音", "短按录音键先录一段");
    return true;
  }
  if (act == "rec_list") { openVoiceList(1); return true; }
  if (act == "rec_inbox") { openVoiceList(2); return true; }
  // oled-7.56 切条不丢位置：上一条/下一条/重播永远基于"记忆中那条"（voiceListSel）
  // 切，不管当前是否还在列表态、有没有 30 秒超时退出、按没按过其它键。
  // 30 秒超时只把 voiceListMode 清零并退回主屏，voiceList[]/voiceListSel 都还在内存，
  // 旧代码却因 voiceListMode!=2 走 openVoiceList(2) 重建队列→跳回第一条/最新，
  // 这就是"长按漂移"的根因。现在只要列表数据还在就原地恢复列表态再切，
  // 只有从未打开过列表（voiceListCount==0）才加载。到头由 moveVoiceList 提示不循环。
  if (act == "rec_inbox_prev" || act == "rec_inbox_next" || act == "rec_inbox_play") {
    if (!voiceListCount) { openVoiceList(2); return true; }
    if (voiceListMode != 2) { voiceListMode = 2; voiceListAt = millis(); }
    if (act == "rec_inbox_prev") moveVoiceList(-1);
    else if (act == "rec_inbox_next") moveVoiceList(1);
    else playVoiceListCurrent();
    return true;
  }
  if (act == "rec_list_prev" || act == "rec_list_next" || act == "rec_list_play") {
    if (!voiceListCount) { openVoiceList(1); return true; }
    if (voiceListMode != 1) { voiceListMode = 1; voiceListAt = millis(); }
    if (act == "rec_list_prev") moveVoiceList(-1);
    else if (act == "rec_list_next") moveVoiceList(1);
    else playVoiceListCurrent();
    return true;
  }
  // 旧版通用切条键：保留兼容存量配置（后台已不再展示）。
  if (act == "rec_prev") { moveVoiceList(-1); return true; }
  if (act == "rec_next") { moveVoiceList(1); return true; }
  if (act == "rec_play") { playVoiceListCurrent(); return true; }
  // ---- 智能应答（提问 / 中断 / 重播）----
  if (act == "rec_ai_talk") { aiTalkToggle(); return true; }
  // oled-7.97 实验：提问后本地检测静音，说完自动提交。
  if (act == "rec_ai_talk_silence") {
    // oled-8.03：VAD 抢先自动提交时，用户「说完再按一次」想兜底提交的那一下，
    // 会因为按键手势的 500ms 双击等待姗姗来迟，派发到这儿时已是空闲态 →
    // 被当成新一轮提问（现场表现：屏幕闪回「聆听中」，刚提交的问题作废）。
    // 这里在保护窗口内忽略它。
    // 只作用于本地按键路径：远程 claim 直接调 aiTalkToggle，不经过这里。
    if (aiAutoStopAt && aiPendingUntil && !recBusy && recPhase == REC_IDLE
        && (uint32_t)(millis() - aiAutoStopAt) < AI_AUTOSTOP_GUARD_MS) {
      espEvent("[ai-trace] ignore-late-submit-tap after=%ums",
               (unsigned)(millis() - aiAutoStopAt));
      return true;
    }
    aiTalkToggle(true);
    return true;
  }
  if (act == "rec_ai_abort") { aiAbort(); return true; }
  if (act == "rec_ai_replay") { aiReplay(); return true; }
  return false;
}

// 轮询物理按键：内部上拉，对地短接为按下；60ms 去抖。
// 槽位表来自 NVS（btnCount / btnPins），未启用（-1）的槽位跳过。
void pollButtons() {
  uint32_t now = millis();
  // 首次轮询记录真实电平：上电就处于按下状态视为疑似粘连，先不触发，
  // 等它松开一次（下面松手分支置 btnArmed）之后才恢复正常。
  if (!btnStatesInit) {
    for (int i = 0; i < btnCount; i++) {
      if (btnPins[i] < 0) continue;
      bool down = digitalRead(btnPins[i]) == LOW;
      buttons[i].down = down;
      buttons[i].changedAt = now;
      buttons[i].phase = 0;
      btnArmed[i] = !down;
    }
    btnStatesInit = true;
  }
  for (int i = 0; i < btnCount; i++) {
    if (btnPins[i] < 0) continue;
    const int slot = i + 1;
    bool down = digitalRead(btnPins[i]) == LOW;
    BtnState &b = buttons[i];
    // 三个手势都没开 = 旧行为：按下即单击，零延迟。
    bool gestureMode = btnGestureActive(slot);

    // 防粘连常开：电平必须稳定 60ms 才认；上电就按住要等它松开才会响应。
    if (down != b.down) {
      if (now - b.changedAt < 60) continue;
      // 没经历过松开（开机就按住/粘连）不响应按下；松开事件本身正常处理。
      if (down && !btnArmed[i]) continue;
      if (!down) btnArmed[i] = true;
      b.down = down;
      b.changedAt = now;

      if (down) {
        if (!gestureMode) {
          // oled-7.44：录音键改为点按 toggle，走统一动作分发（handleRecAction 的 record 分支）。
          // 非语音键照旧按下即触发。
          if (peekMode) continue;
          onButtonPress(slot);
          b.phase = 0;
          continue;
        }

        // 手势模式：记录第一次/第二次按下。
        if (b.phase == 2) {
          b.phase = 3;          // 双击的第二下
        } else {
          b.phase = 1;
        }
        b.downAt = now;
        b.longFired = false;
        // oled-7.44：录音键不再占用长按槽位，和其它键一样按手势配置分发。
        continue;
      }

      // ---- 松手 ----
      if (!gestureMode) {
        b.phase = 0;
        continue;
      }
      if (b.phase == 3) {                 // 第二下松手 → 双击
        b.phase = 0;
        if (btnGDouble[slot]) fireButtonGesture(slot, "double");
      } else if (b.phase == 1) {
        if (b.longFired) {                // 长按已触发，不再补单击
          b.phase = 0;
        } else if (btnGDouble[slot]) {    // 等第二下判定
          b.phase = 2;
          b.releaseAt = now;
        } else {
          b.phase = 0;
          if (btnGSingle[slot]) fireButtonGesture(slot, "single");
        }
      } else {
        b.phase = 0;
      }
      continue;
    }

    if (!gestureMode) continue;

    // 长按：到点触发配置的长按动作（oled-7.44 起录音键也按配置分发）。
    if (b.down && b.phase == 1 && !b.longFired && now - b.downAt >= BTN_LONG_MS) {
      if (btnGLong[slot]) {
        b.longFired = true;
        fireButtonGesture(slot, "long");
      }
    }
    // 双击等待超时：没等到第二下，按单击处理。
    if (!b.down && b.phase == 2 && now - b.releaseAt >= BTN_DOUBLE_GAP_MS) {
      b.phase = 0;
      if (btnGSingle[slot]) fireButtonGesture(slot, "single");
    }
  }
}

// 录音会话（试听 / 5 秒倒计时）是覆盖屏：定时刷新和跑马灯都必须画这一屏，
// 否则会和常规页来回切换，看起来像屏幕在闪。
void drawRecSession() {
  if (recPhase == REC_PREVIEW) {
    oledShow("试听录音", "丢弃键可放弃", String(recCountdownMs / 1000) + " 秒后自动上传");
    return;
  }
  if (recPhase == REC_COUNTDOWN) {
    int32_t left = (int32_t)(recCountdownEnd - millis() + 999) / 1000;
    if (left < 0) left = 0;
    if ((int)left == recCountdownShown) return;   // 秒数没变，不重复刷屏
    recCountdownShown = (int)left;
    oledShow("待发送", String(left) + " 秒后自动上传", "丢弃键可放弃");
  }
}

// 「思考中…」占屏。放在 drawMain 的最前面判断，是为了让**所有**重绘路径
// （5s 定时、快照刷新、切页、跑马灯、wifi 恢复）都保持这一屏 —— 之前只在
// 几处调用点加条件，仍有一条路径把「思考中」冲回主界面（用户实测 21:02）。
void drawThinking() {
  uint32_t waited = aiWaitStartAt ? (millis() - aiWaitStartAt) / 1000UL : 0;
  oledShow(aiUploading ? "正在发送你的话…" : "稍等，我来看看",
           aiUploading ? "" : (waited >= 5 ? "已等待 " + String(waited) + " 秒" : ""), "");
}

// oled-9.23 现场配对码：满屏画 8 位大数字，老人一眼能看清。
// 8 位数字用 ncenB18 字体（数字约 11px 宽，8×11=88px < 128px），水平居中。
void drawTalkCode() {
  if (!oledOk || screenOff) return;
  u8g2.clearBuffer();
  u8g2.setFont(u8g2_font_wqy12_t_gb2312);
  int titleW = u8g2.getUTF8Width("语音配对码");
  u8g2.drawUTF8((128 - titleW) / 2, 14, "语音配对码");
  u8g2.setFont(u8g2_font_ncenB18_tr);
  int w = u8g2.getStrWidth(talkCodeDigits.c_str());
  u8g2.drawStr((128 - w) / 2, 44, talkCodeDigits.c_str());
  u8g2.setFont(u8g2_font_wqy12_t_gb2312);
  uint32_t left = (talkCodeUntil > millis()) ? (talkCodeUntil - millis()) / 1000UL : 0;
  // oled-9.24：底部提示走现有跑马灯（超长才滚、放得下就静止），解决静态一行显示不全。
  // 末尾秒数每秒在变，宽度基本稳定；相位由 tickMarquee 的配对码分支推进。
  String foot = String("手机打开 potatokid.cn/pair 输入 · ") + String(left) + "s";
  marqueeLine(foot, 2, 60, 124, talkCodeFootPhase, true);
  u8g2.sendBuffer();
}

// oled-12.11：特殊页（来电页 / 拨号页）渲染。
// 配置与按键表来自服务端 /api/device/esp/actions?special=incoming|dial，
// 与后台页面编辑同构；实时值由 resolveLocalSys 替换。
void drawCallSpecial(int idx) {
  static uint32_t spUiAt = 0;
  static String spUiKey = "";
  // oled-12.12：内容变化立即重绘，同内容按 250ms 节流，避免进入特殊页时残留旧节流窗口。
  String key = String((char)('0' + callMode));
  CallSpecialPage &sp = callSp[idx];
  for (int i = 0; i < 4; i++) key += sp.rows[i] + String((char)'|');
  if (key == spUiKey && millis() - spUiAt < 250) return;
  spUiKey = key;
  spUiAt = millis();
  const uint8_t savedBar = curStatusBar;
  const String savedTime = barTime;
  if (sp.valid) {
    curStatusBar = sp.bar;
    if (sp.time.length()) barTime = sp.time;
  }
  String lines[4];
  if (sp.valid && sp.rowCount > 0) {
    for (int i = 0; i < 4; i++) lines[i] = sp.rows[i];
  } else if (idx == 0) {
    lines[0] = "来电";
    lines[1] = callIncomingName.length() ? callIncomingName : "未知来电";
    lines[2] = "号码 " + callIncomingNumber;
    lines[3] = String(callRingUntil > millis() ? (callRingUntil - millis() + 999) / 1000 : 0) + "秒后超时";
  } else {
    lines[0] = "拨号";
    lines[1] = "已输入 " + callDialBuf + "_";
    lines[2] = callDialStatus.length() ? callDialStatus : "输入 3 位号码";
    lines[3] = "20秒无操作退出";
  }
  drawScreen(lines[0], lines[1], lines[2], lines[3], false, true);
  curStatusBar = savedBar;
  barTime = savedTime;
}

void drawMain() {
  if (screenOff) return;   // 熄屏期间不往面板写数据，等感应到人再恢复
  // oled-12.11：通话忙提示（主叫听到忙音、被叫看到拒绝提示），短暂占屏
  // oled-12.12：来电/拨号页优先，忙提示不盖掉来电页
  if (callMode == CALL_NONE && callNoticeUntil && (int32_t)(callNoticeUntil - millis()) > 0) {
    static uint32_t noticeUiAt = 0;
    if (millis() - noticeUiAt >= 250) {
      noticeUiAt = millis();
      oledShow("来电忙", callNoticeText, "通话中忙", "");
    }
    return;
  }
  // oled-12.11：来电页 / 拨号页优先于一切状态（通话权限最高）
  if (callMode == CALL_INCOMING || callMode == CALL_DIAL) {
    drawCallSpecial(callMode == CALL_INCOMING ? 0 : 1);
    return;
  }
  // oled-9.23 现场配对码覆盖屏：2 分钟内独占，显示 8 位数字；超时自动清除回前一页。
  if (talkCodeUntil && (int32_t)(talkCodeUntil - millis()) > 0) {
    drawTalkCode();
    return;
  }
  // oled-9.90：全双工对讲期间固定显示通话状态，不被音乐/字幕/常规页盖掉。
  if (callTalkActive) {
    static uint32_t talkUiAt = 0;
    if (millis() - talkUiAt >= 250) {
      talkUiAt = millis();
      uint32_t el = millis() - callTalkStartMs;
      oledShow("全双工对讲",
               String(callTalkUseAec ? (callTalkAecOk ? "AEC 工作中" : "AEC 降级直通") : "仅原始上行"),
               "通话 " + String(el / 1000) + "s 上行 " + String(callTalkUpFrames / 16) + "s",
               "下行 " + String(callTalkDownFrames / 16) + "s 堆 " + String(ESP.getFreeHeap()));
    }
    return;
  }
  // oled-9.79：回声消除远程拨打测试期间固定显示测试进度，不被音乐/字幕/常规页盖掉。
  if (callTestActive) {
    static uint32_t callUiAt = 0;
    if (millis() - callUiAt >= 250) {
      callUiAt = millis();
      uint32_t el = millis() - callTestStartMs;
      oledShow("回声消除测试",
               String(callTestUseAec ? (callTestAecOk ? "AEC 工作中" : "AEC 降级直通") : "仅原始录音"),
               "进度 " + String(el / 1000) + "/" + String(callTestSec) + "s",
               "帧 " + String(callCapFrames) + " 堆 " + String(ESP.getFreeHeap()));
    }
    return;
  }
  SCENE(P_DRAW);           // 刷屏是 I2C 阻塞点：屏幕定格但心跳还在时，看这里
  // oled-9.75：按键反馈（音量）占屏期间不做常规重绘，否则采集屏/应答屏/页面
  // 会在 250ms 内把它盖掉，音量看不见。到期后主循环的 toastUntil 分支会补一次重绘。
  if (volToastUntil && (int32_t)(volToastUntil - millis()) > 0) return;
  // oled-7.58：采集阶段 recPhase 还是 IDLE，但麦克风已开；这里必须优先画
  // 采集屏，否则定时刷新/跑马灯/按键 toast 恢复都会把「录音中」盖掉，闪屏。
  // oled-7.71：原来是每轮主循环都画（内部堆反复 new String + 全屏 I2C），
  // 是 mic-begin NO_MEM 的堆碎片来源之一；统一按 250ms 节流，与 kwsStepCapture 同频。
  if (recCapMicOpen) {
    if (millis() - recCapUiAt >= 250) { recCapUiAt = millis(); drawRecCapture(); }
    return;
  }
  // 录音试听/倒计时期间固定显示会话屏，不被常规页或跑马灯盖掉。
  if (recPhase != REC_IDLE) {
    drawRecSession();
    return;
  }
  // 语音列表是本地覆盖层：打开期间优先显示，不被服务端页面刷新盖掉。
  if (voiceListMode) {
    showVoiceList();
    return;
  }
  // 思考中等待应答：屏幕归「思考中…」，任何重绘都保持这一屏，直到应答到达/
  // 中断/超时（aiPendingUntil 清零）。放在页面与固件提示之前，避免 OTA 提示等抢占。
  if (aiPendingUntil && (int32_t)(aiPendingUntil - millis()) > 0) {
    drawThinking();
    return;
  }
  // oled-9.62 / 9.78：电台字幕与音乐歌词页优先于音乐状态屏。闹钟/语音/思考屏在上面已经抢占；
  // 15s 没有新页、暂停/停止、切歌时都会自动退回，不在这里做按键退出。
  if (radioSubActive && radioSubUntil && (int32_t)(radioSubUntil - millis()) > 0
      && (musicOwnsAmp || streamActive)
      && !(musicFlags & MF_PAUSED_UI)
      && !(toastUntil && (int32_t)(toastUntil - millis()) > 0)) {
    // oled-9.66 诊断：字幕分支确实被画到（10 秒最多一条，避免刷日志）。
    {
      static uint32_t lastSubBranchLog = 0;
      if (millis() - lastSubBranchLog > 10000) {
        lastSubBranchLog = millis();
        espEvent("[sub] branch seq=%u", (unsigned)radioSubSeq);
      }
    }
    // oled-9.74：标题行由后台整行模板 + 服务时区在服务端渲染后经 head| 下发；
    // 固件不再硬编码「直播中」或拼装时间，收不到 head| 时回退「电台名 时间」。
    // 超宽由 drawTextPage 跑马灯显示。
    String subHead = radioHeadLine[0] ? String(radioHeadLine)
        : (String(musicScreenName[0] ? musicScreenName : "电台")
           + (barTime.length() ? " " + barTime : ""));
    drawTextPage(subHead.c_str(), "", radioSubText);
    return;
  }
  // oled-9.10：音乐屏默认只在状态变化时短暂提示（musicScreenUntil），不长期占屏；
  // 后台开启 musicKeepScreen 后，播放期间常驻（暂停/未播放时仍只短暂提示）。
  const bool musicKeepNow = musicKeepScreen && musicOwnsAmp && !(musicFlags & MF_PAUSED_UI);
  if (musicKeepNow || (musicScreenUntil && (int32_t)(musicScreenUntil - millis()) > 0)) {
    oledShow("我的音乐", musicScreenName,
             (musicFlags & MF_PAUSED_UI) ? "已暂停" : (ampUiState == 2 ? "正在播放" : "正在准备…"));
    return;
  }
  if (fwAvailable) {
    // 有更新时优先提示：自动更新会自己装，否则引导用户打开本机设置页。
    // 走 oledShow(useArgs=true)，避免正常页的 ROWS 把升级提示盖掉。
    oledShow("Update ready", String("cur ") + APP_VER, String("new ") + fwVersion,
             autoUpdate ? "auto updating..." : "open web page");
    return;
  }
  // oled-7.83：等租约 / 等重试窗口。旧版这时会回到普通页（其实也是误导），
  // 现在给倒计时：屏幕在说「在等」，就真在等，不会停在假的 "auto updating..."。
  if (otaDeferAt && (int32_t)(otaDeferAt - millis()) > 0) {
    uint32_t left = (otaDeferAt - millis() + 999) / 1000;
    oledShow("Update waiting", otaDeferBusy ? "other device" : "retry after error",
             String("retry in ") + left + "s", "");
    return;
  }
  // 常规页：优先显示服务端下发的四行（设备类型字典解析），没配置时退回连接信息。
  // haveDisplay 为真但 main 为空是**正常留白**，不能退回到 WiFi 提示。
  if (haveDisplay || scrMain.length()) {
    drawScreen(scrTitle, scrMain, scrSub, scrKeys, false);
  } else {
    drawScreen("WiFi connected", ssid, WiFi.localIP().toString(),
               (srvOk ? "srv ok " : "srv fail ") + String(WiFi.RSSI()) + "dBm", false);
  }
}

/* ---------------- 人体感应熄屏 ---------------- */

// 亮屏：真正写面板前把 screenOff 清掉；顺手排队一次刷新，唤醒时内容最新。
void wakeScreen() {
  if (!screenOff) return;
  screenOff = false;
  if (oledOk) u8g2.setPowerSave(0);
  drawMain();
  netRefreshAt = millis();
  Serial.println("[screen] wake");
}

// 熄屏：面板进 power save（SH1106 关显示，功耗从 ~18mA 降到 ~1mA 以内）。
void sleepScreen() {
  if (otaInProgress) return;   // 升级期间禁止熄屏，保证进度可见
  if (screenOff || !oledOk) return;
  screenOff = true;
  u8g2.setPowerSave(1);
  Serial.println("[screen] off");
}

// 人在地感应：高电平 = 有人。持续有人就不断刷新 lastPresenceAt，
// 计时永远从「最后一次检测到人」开始，人走后才会熄屏。
// 同时把 0/1 跳变标记为待上报，后台立刻能看到「有人进入 / 人已离开」。
void pollPir() {
  if (pirPin < 0) return;
  bool present = digitalRead(pirPin) == HIGH;
  if (present) {
    lastPresenceAt = millis();
    lastActivityAt = millis();
    wakeScreen();
  }
  if (present != pirPresent) {
    pirPresent = present;
    pirReportPending = true;
    if (!present) rtcPirReportedHigh = false;   // 人离开：允许下次 PIR 唤醒重新上报
  }
}

/* ---------------- 后台网络任务 ---------------- */

/** 请求后台任务立刻拉一次指定页（翻页 / 空闲回首页后调用）。 */
void requestPage(int page) {
  netPage = page;
  netRefreshAt = millis();
}

/* ---------------- 页面持久化（NVS，深睡唤醒显示缓存） ---------------- */

static PersistedPage lastPersisted;    // 最近一次写入的内容，用于跳过重复写（减少 NVS 磨损）
static bool lastPersistedValid = false;

static void fillPersisted(PersistedPage &p) {
  memset(&p, 0, sizeof(p));
  p.magic = PERSIST_MAGIC;
  p.version = PERSIST_VER;
  p.currentPage = currentPage;
  p.pageCount = pageCount;
  p.pageIndex = pageIndex;
  p.statusBar = curStatusBar;
  p.hasImage = curHasImage ? 1 : 0;
  if (curHasImage) memcpy(p.imageBits, curImageBits, 1024);
  copyPersistStr(p.title, scrTitle);
  copyPersistStr(p.main, scrMain);
  copyPersistStr(p.sub, scrSub);
  copyPersistStr(p.keys, scrKeys);
  p.rowCount = scrRowCount;
  for (int i = 0; i < 4; i++) copyPersistStr(p.rows[i], scrRows[i]);
  for (int i = 0; i <= MAX_BTN; i++) {
    copyPersistStr(p.label[i], btnLabel[i]);
    copyPersistStr(p.name[i], btnName[i]);
    copyPersistStr(p.action[i], btnAction[i]);
  }
}

// 把当前显示页写入 NVS；内容未变则跳过（心跳每 60s 拉一次，但大多数轮次内容相同）。
void persistPage() {
  PersistedPage p;
  fillPersisted(p);
  if (lastPersistedValid && memcmp(&p, &lastPersisted, sizeof(p)) == 0) return;
  prefs.begin("page", false);
  prefs.putBytes("p", &p, sizeof(p));
  prefs.end();
  lastPersisted = p;
  lastPersistedValid = true;
}

// 深睡唤醒后从 NVS 恢复当前页到全局变量，返回 true 表示有有效缓存。
bool restorePage() {
  prefs.begin("page", true);
  size_t n = prefs.getBytesLength("p");
  if (n != sizeof(PersistedPage)) { prefs.end(); return false; }
  PersistedPage p;
  prefs.getBytes("p", &p, sizeof(p));
  prefs.end();
  if (p.magic != PERSIST_MAGIC || p.version != PERSIST_VER) return false;
  currentPage = p.currentPage < 1 ? 1 : p.currentPage;
  pageCount   = p.pageCount < 1 ? 1 : p.pageCount;
  pageIndex   = p.pageIndex < 1 ? currentPage : p.pageIndex;
  curStatusBar = p.statusBar;
  curHasImage  = p.hasImage != 0;
  if (curHasImage) memcpy(curImageBits, p.imageBits, 1024);
  scrTitle = p.title; scrMain = p.main; scrSub = p.sub; scrKeys = p.keys;
  scrRowCount = p.rowCount;
  for (int i = 0; i < 4; i++) scrRows[i] = p.rows[i];
  for (int i = 0; i <= MAX_BTN; i++) {
    btnLabel[i] = p.label[i]; btnName[i] = p.name[i]; btnAction[i] = p.action[i];
  }
  haveDisplay = true;
  lastPersisted = p;
  lastPersistedValid = true;
  return true;
}

/**
 * 本地切页：有缓存就直接画出来（零等待），随后后台再拉一次最新状态微调。
 * 翻页键不再走按键 HTTP，按下即出内容。
 */
/** 取某页的缓存槽。create=true 时按需在 PSRAM 分配；返回 nullptr 表示不可用。 */
static PageCache *pageSlot(int page, bool create) {
  if (page < 1) return nullptr;
  int idx = (page - 1) % PAGE_CACHE_MAX;
  PageCache *p = pageCache[idx];
  if (p && p->pageNo == page) return p;
  if (!create) return nullptr;          // 槽里装的是别的页 → 等同于未缓存
  if (!p) {
    void *mem = ps_malloc(sizeof(PageCache));
    if (!mem) return nullptr;
    p = new (mem) PageCache();          // 含 String 成员，必须显式构造
    pageCache[idx] = p;
  }
  p->valid = false;                     // 换成另一页，旧内容作废
  p->pageNo = page;
  return p;
}

void switchPageLocal(int target) {
  if (target < 1) target = 1;
  if (target > pageCount) target = pageCount;
  currentPage = target;
  pageIndex = target;
  PageCache *cp = pageSlot(target, false);
  if (cp && cp->valid) {
    PageCache &c = *cp;
    scrTitle = c.title;
    scrMain  = c.main;
    scrSub   = c.sub;
    scrKeys  = c.keys;
    scrRowCount = c.rowCount;
    for (int i = 0; i < 4; i++) scrRows[i] = c.rows[i];
    haveDisplay = true;
    for (int i = 0; i <= MAX_BTN; i++) {
      btnLabel[i]  = c.label[i];
      btnName[i]   = c.name[i];
      btnAction[i] = c.action[i];
      btnGSingle[i] = c.gSingle[i];
      btnGDouble[i] = c.gDouble[i];
      btnGLong[i]   = c.gLong[i];
      btnGSingleAct[i] = c.gSingleAct[i];
      btnGDoubleAct[i] = c.gDoubleAct[i];
      btnGLongAct[i]   = c.gLongAct[i];
    }
    // 遥控手势表按页变化，切页先清空，等新页 /actions 回来再填。
    rfGestureCount = 0;
    pageLoop = c.pageLoop;
    curStatusBar = c.statusBar;
    curHasImage  = c.hasImage;
    for (int i = 0; i < 1024; i++) curImageBits[i] = c.imageBits[i];
    drawMain();
    persistPage();   // 切到的页要成为下次唤醒显示的缓存
  } else {
    // 该页还没缓存（首次翻到）：先给页码反馈，不等 HTTP 返回。
    drawScreen(String("第 ") + target + "/" + pageCount + " 页", "加载中...", "", "", false);
  }
  requestPage(target);   // 后台补最新数据
}

/**
 * 空闲时预取还没缓存的页：翻页几乎总是命中缓存。
 * 有排队请求、或刚按过键时不抢网络（按键后的刷新优先）。
 */
void schedulePrefetch() {
  static uint32_t lastPrefetchAt = 0;
  if (screenOff) return;   // 熄屏时不预取，省掉无意义的请求
  if (!netEnabled || WiFi.status() != WL_CONNECTED) return;
  if (netRefreshAt != 0 || netBusy) return;         // 已有排队/正在请求
  if (millis() - lastActionAt < 4000) return;       // 操作期间不预取
  if (millis() - lastPrefetchAt < 400) return;      // 节流
  if (pageCount < 2) return;
  int limit = pageCount > PAGE_CACHE_MAX ? PAGE_CACHE_MAX : pageCount;
  for (int p = 1; p <= limit; p++) {
    PageCache *cp = pageSlot(p, false);
    if (cp && cp->valid) continue;
    netPage = p;
    netRefreshAt = millis();
    lastPrefetchAt = millis();
    Serial.printf("[prefetch] page %d\n", p);
    return;
  }
}

/** 把任务解析好的快照发布到共享槽位（任务侧调用，只写 netPending）。 */
void publishSnapshot(NetSnapshot &snap) {
  if (!netMux) return;
  if (xSemaphoreTake(netMux, portMAX_DELAY) == pdTRUE) {
    netPending = snap;
    xSemaphoreGive(netMux);
  }
}

/**
 * 主循环侧：把快照搬进全局变量并重绘。
 *
 * 用非阻塞加锁（0 超时），拿不到锁就下一轮再取——主循环绝不被网络任务卡住。
 */
void applyNetSnapshot() {
  if (!netMux) return;
  // 3.3KB 的快照不放任务栈。oled-7.76 起改放 PSRAM（原来静态占内部 SRAM）；
  // 里面全是 String，必须显式构造。分配失败就本轮跳过，不阻塞主循环。
  static NetSnapshot *snapBuf = nullptr;
  if (!snapBuf) {
    void *m = ps_malloc(sizeof(NetSnapshot));
    if (!m) m = malloc(sizeof(NetSnapshot));
    if (!m) return;
    snapBuf = new (m) NetSnapshot();
  }
  NetSnapshot &snap = *snapBuf;
  if (xSemaphoreTake(netMux, 0) != pdTRUE) return;
  snap = netPending;
  bool dirty = snap.valid || snap.fwKnown;
  netPending.valid = false;
  netPending.fwKnown = false;
  xSemaphoreGive(netMux);
  if (!dirty) return;

  if (snap.valid) {
    // 不论这一页是不是当前页，先入缓存：预取回来的邻页也要留着给本地翻页用。
    PageCache *cp = pageSlot(snap.currentPage, true);
    if (cp) {
      PageCache &c = *cp;
      c.valid = true;
      c.pageCount = snap.pageCount;
      c.pageLoop  = snap.pageLoop;
      c.statusBar = snap.statusBar;
      c.hasImage  = snap.hasImage;
      for (int i = 0; i < 1024; i++) c.imageBits[i] = snap.imageBits[i];
      c.title = snap.title;
      c.main  = snap.main;
      c.sub   = snap.sub;
      c.keys  = snap.keys;
      c.rowCount = snap.rowCount;
      for (int i = 0; i < 4; i++) c.rows[i] = snap.rows[i];
      for (int i = 0; i <= MAX_BTN; i++) {
        c.label[i]  = snap.label[i];
        c.name[i]   = snap.name[i];
        c.action[i] = snap.action[i];
        c.gSingle[i] = snap.gSingle[i];
        c.gDouble[i] = snap.gDouble[i];
        c.gLong[i]   = snap.gLong[i];
        c.gSingleAct[i] = snap.gSingleAct[i];
        c.gDoubleAct[i] = snap.gDoubleAct[i];
        c.gLongAct[i]   = snap.gLongAct[i];
      }
    }
    // 只有「请求的就是当前页」（或服务端把页号收敛到当前页）时才更新屏幕；
    // 预取的其它页只入缓存，不抢当前显示。
    if (snap.requestedPage == currentPage || snap.currentPage == currentPage) {
      scrTitle = snap.title;
      scrMain  = snap.main;
      scrSub   = snap.sub;
      scrKeys  = snap.keys;
      scrRowCount = snap.rowCount;
      for (int i = 0; i < 4; i++) scrRows[i] = snap.rows[i];
      haveDisplay = snap.hasDisplay;
      for (int i = 0; i <= MAX_BTN; i++) {
        btnLabel[i] = snap.label[i];
        btnName[i]  = snap.name[i];
        btnAction[i] = snap.action[i];
        btnGSingle[i] = snap.gSingle[i];
        btnGDouble[i] = snap.gDouble[i];
        btnGLong[i]   = snap.gLong[i];
        btnGSingleAct[i] = snap.gSingleAct[i];
        btnGDoubleAct[i] = snap.gDoubleAct[i];
        btnGLongAct[i]   = snap.gLongAct[i];
      }
      // 433 手势表只对当前页有效；预取邻页的手机表不能覆盖当前页。
      rfGestureCount = snap.rfGestureCount;
      for (int i = 0; i < rfGestureCount && i < RF_GESTURE_MAX; i++) {
        rfGestures[i].code = snap.rfGesture[i].code;
        rfGestures[i].name = snap.rfGesture[i].name;
        rfGestures[i].single = snap.rfGesture[i].single;
        rfGestures[i].dbl = snap.rfGesture[i].dbl;
        rfGestures[i].lng = snap.rfGesture[i].lng;
        rfGestures[i].singleAct = snap.rfGesture[i].singleAct;
        rfGestures[i].doubleAct = snap.rfGesture[i].doubleAct;
        rfGestures[i].longAct = snap.rfGesture[i].longAct;
      }
      pageCount   = snap.pageCount;
      pageIndex   = snap.pageIndex;
      currentPage = snap.currentPage;
      pageLoop    = snap.pageLoop;
      idleSeconds = snap.idleSeconds;
      screenOnSec = snap.screenOnSec;
      curStatusBar = snap.statusBar;
      curHasImage  = snap.hasImage;
      curImageInvert = snap.imageInvert;
      for (int i = 0; i < 1024; i++) curImageBits[i] = snap.imageBits[i];
      if (snap.time.length()) barTime = snap.time;  // 时钟跨页共享
      persistPage();   // 当前页内容刷新 → 更新 NVS 缓存（内容未变会自动跳过）
    }
    // 预取完成后把任务拉回当前页：心跳只刷新用户正在看的那一页。
    // 若有新的刷新请求在排队（requestPage/schedulePrefetch），不要覆盖页码。
    if (netRefreshAt == 0) netPage = currentPage;
  }

  if (snap.fwKnown) {
    fwAvailable = snap.fwAvailable;
    fwVersion   = snap.fwVersion;
    fwNotes     = snap.fwNotes;
    fwSize      = snap.fwSize;
    if (fwAvailable) { otaDeferAt = 0; otaDeferBusy = false; }
    if (!fwAvailable) {
      autoOtaAt = 0;
    } else if (autoUpdate) {
      // 自动更新：延迟 8 秒再写 Flash；同一版本失败过则冷却 OTA_RETRY_MS，
      // 避免远程设备陷入「失败-重启-再失败」。
      bool firstTry = otaTriedVer != fwVersion;
      bool cooled = (millis() - otaTriedAt) > OTA_RETRY_MS;
      if ((firstTry || cooled) && autoOtaAt == 0) {
        autoOtaAt = millis() + 8000;
        Serial.printf("[ota] 自动更新已排队: %s\n", fwVersion.c_str());
      }
    }
  }

  // 思考中等待期：屏幕必须保持「思考中…」，不能被快照刷新冲回主界面。
  // （播放中 voiceListMode=3 时 drawMain 内部会自动 showVoiceList，无需拦。）
  if (!toastUntil && !aiPendingUntil) drawMain();
}

/** 后台任务：心跳 / 拉配置 / 查固件，全部不占用主循环的绘制时间。 */
/* ---------------- oled-7.75 BootScene / Guard 实现 ----------------
 * 全部实现集中在这里：数据结构在文件前部（RTC 区块下方），函数在 netTask 之前。
 * 注意：本区块内不要用 String 拼大串——guardTick 跑在 otaWatchTask 的 4KB 栈上。
 * ------------------------------------------------------------------ */

// NVS 快照：RTC 内存掉电即失，用三槽环兜底「断电前跑到了哪一步」。
// 结构体 SceneSnap 定义在文件前部（原型生成需要），这里只留 magic。
#define BOOT_SNAP_MAGIC 0x50544B33u   // 'PTK3'，与 RTC 的 magic 区分，避免误判

static void sceneNvsWrite() {
  static Preferences bp;
  if (!bp.begin("boot", false)) return;
  SceneSnap s;
  memset(&s, 0, sizeof(s));
  s.magic   = BOOT_SNAP_MAGIC;
  s.seq     = gScene.seq;
  s.up      = gScene.uptimeMs;
  s.safeLeft = gScene.safeLeftMs;
  s.phase   = gScene.phase;
  s.mode    = gScene.mode;
  s.escapeN = gScene.escapeN;
  strncpy(s.fw, APP_VER, sizeof(s.fw) - 1);
  char key[4];
  snprintf(key, sizeof(key), "s%u", (unsigned)(gScene.seq % 3));
  bp.putBytes(key, &s, sizeof(s));
  bp.end();
}

static bool sceneNvsRead(SceneSnap *out) {
  static Preferences bp;
  if (!bp.begin("boot", true)) return false;
  bool found = false;
  SceneSnap best;
  memset(&best, 0, sizeof(best));
  for (int i = 0; i < 3; i++) {
    char key[4];
    snprintf(key, sizeof(key), "s%d", i);
    SceneSnap t;
    size_t n = bp.getBytes(key, &t, sizeof(t));
    if (n != sizeof(t) || t.magic != BOOT_SNAP_MAGIC) continue;
    // seq 回绕也用有符号差值比较
    if (!found || (int32_t)(t.seq - best.seq) > 0) { best = t; found = true; }
  }
  bp.end();
  if (found && out) *out = best;
  return found;
}

// 切模式。安全模式时长按「第几次进来」退避：30min → 1h → 2h → 4h → 6h（封顶）。
static void sceneEnterMode(uint8_t m, const char *why) {
  uint8_t old = runMode;
  if (old == m) return;
  runMode = m;
  gScene.mode = m;
  if (m == MODE_SAFE) {
    uint32_t span = SAFE_BASE_MS;
    for (uint8_t i = 0; i < gScene.escapeN && span < SAFE_MAX_MS; i++) span <<= 1;
    if (span > SAFE_MAX_MS) span = SAFE_MAX_MS;
    safeModeUntil = millis() + span;
    gScene.safeLeftMs = span;
  } else {
    safeModeUntil = 0;
    gScene.safeLeftMs = 0;
    // 每次从安全/救援里出来，下次安全模式时长翻倍：反复崩的设备别每半小时重试一轮。
    if (m == MODE_NORMAL && old != MODE_NORMAL && gScene.escapeN < 8) gScene.escapeN++;
  }
  espEvent("[mode] %d->%d why=%s hang=%u esc=%u", (int)old, (int)m, why,
           (unsigned)gScene.hangTotal, (unsigned)gScene.escapeN);
  sceneNvsWrite();
}

// 开机：判定上次是「软复位」还是「断电」，把现场搬到 gPrev，再按模式继续。
static void sceneInit() {
  uint8_t rst = (uint8_t)esp_reset_reason();
  bool rtcOk = (gScene.magic == BOOT_SCENE_MAGIC);
  uint32_t seq = 1, hang = 0, heapMin = 0, safeLeft = 0, runTotal = 0;
  uint8_t esc = 0, mode = MODE_NORMAL;
  memset(&gPrev, 0, sizeof(gPrev));
  prevValid = false;

  if (rtcOk) {
    gPrev = gScene;                    // RTC 内存里的现场：软复位/看门狗复位都还在
    seq = gScene.seq + 1;
    hang = gScene.hangTotal;
    heapMin = gScene.heapMin;
    runTotal = gScene.runTotalMs;
    esc = gScene.escapeN;
    mode = gScene.mode;
    safeLeft = gScene.safeLeftMs;
    // 深睡唤醒是正常复位（C6 每 60 秒一次），不是死亡现场；但上一段运行时长要累加，
    // 否则电池设备永远攒不够「健康 30 分钟」，自愈计数会一直不清零。
    bool deepWake = (rst == ESP_RST_DEEPSLEEP);
    if (deepWake) runTotal += gScene.uptimeMs;
    // 运行不到 5 秒就没了，没有归因价值（多数是深睡唤醒后的正常复位）。
    prevValid = !deepWake && (gScene.uptimeMs >= 5000);
    // 停在救援模式却又重启了 → 人工断电/复位，给一次正常机会。
    if (mode == MODE_RESCUE) { mode = MODE_NORMAL; hang = 0; }
  } else {
    // RTC 被清 = 断电或首次上电，回读 NVS 快照；读不到就算首次。
    SceneSnap sn;
    if (sceneNvsRead(&sn)) {
      gPrev.seq = sn.seq;
      gPrev.uptimeMs = sn.up;
      gPrev.phase = sn.phase;
      gPrev.mode = sn.mode;
      gPrev.escapeN = sn.escapeN;
      gPrev.torn = 1;                  // 标记：这是断电现场，不是崩溃
      strncpy(gPrev.fw, sn.fw, sizeof(gPrev.fw) - 1);
      seq = sn.seq + 1;
      esc = sn.escapeN;
      prevValid = true;
      // 断电 = 人工介入，自愈计数清零；但安全模式时长继续走完，避免拔电绕过。
      if (sn.mode == MODE_SAFE) { mode = MODE_SAFE; safeLeft = sn.safeLeft; }
    }
  }

  memset(&gScene, 0, sizeof(gScene));
  gScene.magic = BOOT_SCENE_MAGIC;
  gScene.seq = seq;
  gScene.hangTotal = hang;
  gScene.heapMin = heapMin;
  gScene.runTotalMs = runTotal;
  gScene.escapeN = esc;
  gScene.mode = mode;
  gScene.phase = P_BOOT;
  gScene.phaseAt = millis();
  gScene.uptimeMs = 0;
  gScene.rstPrev = rst;
  gScene.safeLeftMs = safeLeft;
  strncpy(gScene.fw, APP_VER, sizeof(gScene.fw) - 1);
  gScene.fwLen = (uint8_t)strlen(gScene.fw);

  runMode = mode;
  if (mode == MODE_SAFE) safeModeUntil = millis() + (safeLeft ? safeLeft : SAFE_BASE_MS);
  else safeModeUntil = 0;
  prevSendLeft = prevValid ? 3 : 0;    // 只在前 3 次心跳带 prev，别每分钟刷后台
  sceneLastDecayAt = millis();
}

// esp_reset_reason 在 sceneInit 里已取过，这里只为日志取一次，避免重复依赖。
static uint8_t rst_now() { return (uint8_t)esp_reset_reason(); }

// 开机事件：必须在 espLogRing 分配之后再调（否则进不了 ring，只打到串口）。
static void sceneAnnounce() {
  if (prevValid) {
    uint8_t ph = gPrev.phase < P_COUNT ? gPrev.phase : (uint8_t)P_HANG;
    // oled-7.78：fw= 是「上一次运行」的版本，容易和当前版本混淆（7.77 那次就被
    // 误读成「升级后还是 7.76」）。补 self= 明确当前正在跑的版本。
    espEvent("[boot] prev=%s up=%us hang=%u rst=%u torn=%u heap=%u fw=%s self=%s",
             kPhaseName[ph], (unsigned)(gPrev.uptimeMs / 1000),
             (unsigned)gPrev.hangTotal, (unsigned)gPrev.rstPrev,
             (unsigned)gPrev.torn, (unsigned)gPrev.heapMin, gPrev.fw, APP_VER);
  } else {
    espEvent("[boot] no prev rst=%u seq=%u self=%s",
             (unsigned)rst_now(), (unsigned)gScene.seq, APP_VER);
  }
  espEvent("[mode] run=%d hang=%u esc=%u seq=%u safeLeft=%lus",
           (int)runMode, (unsigned)gScene.hangTotal, (unsigned)gScene.escapeN,
           (unsigned)gScene.seq, (unsigned long)(gScene.safeLeftMs / 1000));
  // oled-7.87：上一次运行死前的堆快照 + 是哪个 ESP.restart() 触发的重启。
  // rebootSrc=0 表示「不是固件主动重启」——那才是 panic/掉电类，需要另查。
  if (rtDiagMagic == RT_DIAG_MAGIC) {
    espEvent("[boot] prevHeap=%u prevMinHeap=%u rebootSrc=%u rst=%u",
             (unsigned)rtLastHeap, (unsigned)rtLastMinHeap, (unsigned)rtRebootSrc,
             (unsigned)rst_now());
    rtDiagMagic = 0;
    rtRebootSrc = 0;
  } else {
    espEvent("[boot] no diag snapshot (rtc lost) rst=%u", (unsigned)rst_now());
  }
}

// 每轮 loop：刷运行时长、健康衰减、安全模式到期、NVS 低频快照。
static void sceneTick() {
  uint32_t now = millis();
  gScene.uptimeMs = now;
  // 健康衰减：累计运行满 30 分钟没有自愈，就把自愈计数与退避指数清零。
  // 这样「偶发一次崩溃」不会攒成安全模式，只有密集崩溃才会。
  uint32_t ran = gScene.runTotalMs + (now - sceneLastDecayAt);
  if (ran >= HEALTHY_DECAY_MS) {
    gScene.runTotalMs = 0;
    sceneLastDecayAt = now;
    if (gScene.hangTotal) {
      gScene.hangTotal = 0;
      gScene.escapeN = 0;
      espEvent("[guard] healthy 30min, hang counter cleared");
    }
  }
  if (safeModeUntil && (int32_t)(now - safeModeUntil) >= 0) {
    sceneEnterMode(MODE_NORMAL, "safe-timeout");
    if (oledOk) oledToast("正常模式", "自动更新已恢复", "", 2500);
  }
  static uint32_t lastNvs = 0;
  if (now - lastNvs >= SCENE_NVS_MS) {
    lastNvs = now;
    sceneNvsWrite();
  }
  // oled-7.87：每秒把「死前现场」写进 RTC —— 崩溃/看门狗/主动重启都能活到下次开机。
  // 用户实测「播放中突然重启」，只有这一份数据能回答「是不是内存撑爆」。
  static uint32_t lastRt = 0;
  if (now - lastRt >= 1000) {
    lastRt = now;
    rtDiagMagic   = RT_DIAG_MAGIC;
    rtLastHeap    = ESP.getFreeHeap();
    rtLastMinHeap = ESP.getMinFreeHeap();
  }
}

// 心跳成功：记时刻与最低堆。堆持续下降是「慢慢耗尽 RAM」型卡死的唯一前兆。
static void sceneHeartbeatOk() {
  gScene.hbOkAt = millis();
  uint32_t heap = ESP.getFreeHeap();
  if (!gScene.heapMin || (int32_t)(heap - gScene.heapMin) < 0) gScene.heapMin = heap;
}

// 心跳里的 prev 字段（只在开机后前 3 次心跳带）。
static String scenePrevJson() {
  if (!prevValid || !prevSendLeft) return String();
  prevSendLeft--;
  uint8_t ph = gPrev.phase < P_COUNT ? gPrev.phase : (uint8_t)P_HANG;
  char b[180];
  snprintf(b, sizeof(b),
           ",\"prev\":{\"phase\":\"%s\",\"up\":%lu,\"hang\":%lu,\"heapMin\":%lu,"
           "\"rst\":%u,\"torn\":%u,\"mode\":%u,\"fw\":\"%s\",\"seq\":%lu}",
           kPhaseName[ph], (unsigned long)(gPrev.uptimeMs / 1000),
           (unsigned long)gPrev.hangTotal, (unsigned long)gPrev.heapMin,
           (unsigned)gPrev.rstPrev, (unsigned)gPrev.torn, (unsigned)gPrev.mode,
           gPrev.fw, (unsigned long)gPrev.seq);
  return String(b);
}

/* Guard：应用级软看门狗。
 * 判据是「loop 和 netTask 两个拍子同时停 30 秒」——单个任务停住多半是长阻塞
 * （刷屏、I2C、大文件下载），双判据把误杀率压到接近 0。不用 esp_task_wdt，
 * 它会把 OTA / 流播放 / 采集的长阻塞当超时杀掉（7.66 前 OTA 假死、7.69 前
 * 播放被判假连接的根因）。
 * WiFi 掉线时 netTask 仍在跑重连，beatNet 照样涨，所以网络问题不会触发重启。
 *
 * 注意（oled-7.75 铁律）：这里**不新建常驻任务**，由 otaWatchTask 每 2 秒调一次。
 * 7.66/7.72 的「无法录音/采集」根因就是内部 SRAM 被常驻任务栈挤占，
 * 麦克风 I2S DMA 要 ~5.8KB 连续内部块，再多一个 3KB 栈就会重现 NO_MEM。 */
static void guardTick() {
  static uint32_t lastL = 0, lastN = 0, stillSince = 0;
  static bool primed = false;
  if (!guardArmed) { stillSince = 0; primed = false; return; }
  uint32_t l = beatLoop, n = beatNet;
  if (!primed) { lastL = l; lastN = n; primed = true; return; }
  bool loopMove = (l != lastL);
  bool netMove  = (n != lastN);
  lastL = l;
  lastN = n;
  if (loopMove || netMove) { stillSince = 0; return; }
  // 豁免窗口：这些长任务天生会长时间不回到主循环，不能当卡死。
  if (otaInProgress || ampBusy() || recBusy || portal || callTestActive || callTestUploading || callTalkActive) { stillSince = 0; return; }
  if (runMode == MODE_RESCUE) return;   // 救援模式不再自动重启
  if (!stillSince) {
    stillSince = millis();
    if (!stillSince) stillSince = 1;
    sceneSetPhase(P_HANG);
    return;
  }
  if (millis() - stillSince < HANG_REBOOT_MS) return;

  // 判定卡死：先落现场，再决定升级模式还是直接重启。
  gScene.uptimeMs = millis();
  gScene.hangTotal++;
  uint8_t ph = gScene.phase < P_COUNT ? gScene.phase : (uint8_t)P_HANG;
  if (gScene.hangTotal >= RESCUE_AFTER_HANG) {
    espEvent("[guard] hang x%u phase=%s up=%us -> rescue, no more auto reboot",
             (unsigned)gScene.hangTotal, kPhaseName[ph],
             (unsigned)(gScene.uptimeMs / 1000));
    sceneEnterMode(MODE_RESCUE, "hang-limit");
    guardArmed = false;
    stillSince = 0;
    return;
  }
  espEvent("[guard] hang reboot x%u phase=%s up=%us heap=%u mode=%d",
           (unsigned)gScene.hangTotal, kPhaseName[ph],
           (unsigned)(gScene.uptimeMs / 1000), (unsigned)ESP.getFreeHeap(), (int)runMode);
  sceneNvsWrite();
  if (runMode == MODE_NORMAL && gScene.hangTotal >= SAFE_AFTER_HANG) {
    sceneEnterMode(MODE_SAFE, "hang-3");
  }
  if (oledOk) oledShow("Restart", "hang detected", kPhaseName[ph]);
  delay(300);
  PTK_RESTART(__LINE__);
}

/* ---------------- oled-9.79：回声消除（AEC）远程拨打测试 ----------------
 * 只在后台点击「远程拨打」且设备领取一次性 token 后启用；其余时间零开销。
 * 参考信号 = ampI2sTask 写入 I2S DMA 前的 PCM（已乘 ampVolume），
 * 麦克风 = 单颗 INMP441，由主循环分片读、按 delayMs 对齐后送 esp_aec。
 * 两条 16k/mono/16bit WAV 在 netTask 内非阻塞分片回传，绝不新建常驻任务。
 */
static void callTestDone() {
  if (callRawBuf) { free(callRawBuf); callRawBuf = nullptr; }
  if (callAecBuf) { free(callAecBuf); callAecBuf = nullptr; }
  callRawLen = callAecLen = 0;
  callTestUploading = false;
  callTestSeen = "";
  callTestToken = "";
  callTestAecOk = false;
  callTestAecMode[0] = 0;
  callTestToneUrl[0] = 0;
}

static void callTestCleanup() {
  callTestActive = false;
  if (callRefRing) { free(callRefRing); callRefRing = nullptr; }
  callRefWritten = 0;
#if HAVE_ESP_AEC
  if (callAecH) { aec_destroy(callAecH); callAecH = nullptr; }
#endif
  if (callMicChunk) { free(callMicChunk); callMicChunk = nullptr; }
  if (callRefChunk) { free(callRefChunk); callRefChunk = nullptr; }
  if (callOutChunk) { free(callOutChunk); callOutChunk = nullptr; }
  callTestChunk = callTestBufLen = 0;
  callTestHpInit = false;
  if (kwsInMicOpen) kwsCloseMic();
}

static void callTestFinish(const char *reason) {
  if (!callTestActive) return;
  espEvent("[call] finish reason=%s frames=%u/%u ref=%u hit=%u nz=%u ms=%u heap=%u psram=%u",
           reason, (unsigned)callCapFrames, (unsigned)callTargetFrames,
           (unsigned)callRefWritten, (unsigned)callRefHitFrames, (unsigned)callRefNonZeroFrames,
           (unsigned)(millis() - callTestStartMs),
           (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getFreePsram());
  callTestActive = false;         // 先停参考环写入，再停 ampI2sTask（等锁确保写完当前 256 帧）
  if (ampI2sNeedEnd || ampStreaming) ampStopPlay();
  // ampStopPlay 只清 ampStreaming/ampI2sOpen，不清 streamActive；
  // 若测试音从未开播（如 WAV 头失败），残留 streamActive=true 会让后续所有测试误判「设备正忙」。
  streamEpoch++;
  streamAbort = true;
  streamActive = false;
  streamEof = false;
  streamFail = false;
  streamId[0] = 0;
  callTestCleanup();
  if (callRawBuf && callRawLen > 44) {
    recWriteWavHeader(callRawBuf, callRawLen - 44);
    if (callAecBuf && callAecLen > 44) recWriteWavHeader(callAecBuf, callAecLen - 44);
    bool needAec = callTestUseAec && callAecBuf && callAecLen > 44;
    if (callTestUseAec && !needAec) {   // 降级直通：AEC 轨复制原始轨，后台仍能试听/对比
      memcpy(callAecBuf, callRawBuf, callRawLen);
      callAecLen = callRawLen;
    }
    callTestUploading = true;
  } else {
    callTestFailReason = "未采集到有效音频";
    callTestDone();
  }
}

static bool callTestStart(const String &url, uint32_t sec, bool useAec, uint32_t delayMs) {
  sec = constrain(sec, 30U, 60U);
  delayMs = constrain(delayMs, 0U, 600U);
  // 30s 双轨 1.92MB / 60s 双轨 3.84MB，多留 512KB 给 AEC 句柄与协议栈，不够就安全拒绝。
  uint32_t need = sec * 16000U * 2U * (useAec ? 2U : 1U) + 512U * 1024U;
  uint32_t freePs = ESP.getFreePsram();
  if (freePs < need) {
    espEvent("[call] nomem need=%u free=%u sec=%u", (unsigned)need, (unsigned)freePs, (unsigned)sec);
    callTestFailReason = "PSRAM 不足，已安全拒绝";
    return false;
  }
  if (ampI2sNeedEnd || ampStreaming) ampStopPlay();
  streamEpoch++;
  streamAbort = true;
  streamActive = false;
  streamId[0] = 0;
  kwsCloseMic();
  callRawBuf = (uint8_t *)ps_malloc(44 + sec * 16000U * 2U);
  if (useAec) callAecBuf = (uint8_t *)ps_malloc(44 + sec * 16000U * 2U);
  callRefRing = (int16_t *)ps_malloc(CALL_REF_CAP * 2);
  if (!callRawBuf || (useAec && !callAecBuf) || !callRefRing) {
    espEvent("[call] alloc fail heap=%u psram=%u", (unsigned)ESP.getFreeHeap(), (unsigned)freePs);
    callTestFailReason = "PSRAM 分配失败，已安全拒绝";
    callTestCleanup();
    callTestDone();
    return false;
  }
#if HAVE_ESP_AEC
  callAecH = nullptr;
#endif
  if (useAec) {
#if HAVE_ESP_AEC
    aec_config_t cfg = {};
    cfg.mic_num = 1;
    cfg.ref_num = 1;
    cfg.out_num = 1;
    cfg.filter_length = 4;
    cfg.sample_rate = 16000;
    cfg.mode = AEC_MODE_FD_LOW_COST;
    cfg.nlp_level = AEC_NLP_LEVEL_AGGR;
    cfg.caps = MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;
    callAecH = aec_create_from_config(&cfg);
    if (callAecH) {
      callTestChunk = (uint32_t)aec_get_chunksize(callAecH);
      if (callTestChunk == 0 || callTestChunk > 2048) {
        aec_destroy(callAecH); callAecH = nullptr; callTestChunk = 0;
      }
    }
    callTestAecOk = (callAecH != nullptr);
    strncpy(callTestAecMode, callTestAecOk ? "FD_LOW_COST" : "fallback_passthrough",
            sizeof(callTestAecMode) - 1);
    if (callTestAecOk) {
      const char *cfgStr = aec_get_config_string(callAecH);
      espEvent("[call] aec ok chunk=%u cfg=%s", (unsigned)callTestChunk, cfgStr ? cfgStr : "-");
    } else {
      espEvent("[call] aec create FAIL -> passthrough heap=%u psram=%u",
               (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getFreePsram());
    }
#else
    strncpy(callTestAecMode, "no_esp_sr", sizeof(callTestAecMode) - 1);
#endif
  } else {
    strncpy(callTestAecMode, "aec_off", sizeof(callTestAecMode) - 1);
  }
  if (!callTestChunk) callTestChunk = 256;
  // 分块缓冲无论 AEC 开关都必须分配：callTestStep 始终经分块写双轨 WAV。
  callMicChunk = (int16_t *)heap_caps_aligned_alloc(16, callTestChunk * 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  callRefChunk = (int16_t *)heap_caps_aligned_alloc(16, callTestChunk * 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  callOutChunk = (int16_t *)heap_caps_aligned_alloc(16, callTestChunk * 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!callMicChunk || !callRefChunk || !callOutChunk) {
    espEvent("[call] chunk alloc fail heap=%u psram=%u",
             (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getFreePsram());
    callTestFailReason = "AEC 分块缓冲分配失败，已安全拒绝";
    callTestCleanup();
    callTestDone();
    return false;
  }
  strncpy(callTestToneUrl, url.c_str(), sizeof(callTestToneUrl) - 1);
  callTestSec = sec;
  callTestDelayMs = delayMs;
  callTestUseAec = useAec;
  callTargetFrames = sec * 16000U;
  callRefWritten = 0;
  callRefHitFrames = callRefNonZeroFrames = 0;
  callMicFrames = callCapFrames = callTestBufLen = 0;
  callRawLen = callAecLen = 44;
  callTestHpInit = false;
  callTestStartMs = millis();
  callTestActive = true;
  if (!kwsOpenMic()) {
    espEvent("[call] mic begin FAIL");
    callTestFailReason = "麦克风打开失败";
    callTestFinish("mic-fail");
    return false;
  }
  AmpJob j = {};
  j.kind = AMP_BEEP;   // 不触发 speech done / 留言已读 / 应答连播等收尾副作用
  j.type = AMPREQ_DOWNLOAD;
  strncpy(j.id, "calltone", sizeof(j.id) - 1);
  strncpy(j.url, callTestToneUrl, sizeof(j.url) - 1);
  ampReqPush(j);
  espEvent("[call] start sec=%u aec=%d ok=%d delayMs=%u chunk=%u psram=%u url=%.100s",
           (unsigned)sec, useAec ? 1 : 0, callTestAecOk ? 1 : 0, (unsigned)delayMs,
           (unsigned)callTestChunk, (unsigned)ESP.getFreePsram(), callTestToneUrl);
  return true;
}

// 主循环每轮调用：分片读单麦、按延迟对齐参考环、跑 esp_aec，分别写 raw/aec WAV。
static void callTestStep() {
  if (!callTestActive) return;
  if (millis() - callTestStartMs > callTestSec * 1000UL + 20000UL) {
    callTestFinish("timeout"); return;
  }
  if (!kwsInMicOpen || i2sMic.getPort() < 0) {
    callTestFinish("mic-lost"); return;
  }
  static int32_t raw[REC_READ_FRAMES * 2];   // 32bit stereo：每帧 8 字节，取左声道 >>16
  static uint32_t micEmpty = 0;
  const float hpA = 1.0f / (1.0f + 2.0f * PI * 40.0f / (float)REC_RATE);
  const int64_t delayFrames = (int64_t)callTestDelayMs * 16;
  for (int n = 0; n < 2 && callTestActive; n++) {
    size_t got = i2sMic.readBytes((char *)raw, sizeof(raw));
    if (!got) { micEmpty++; if (micEmpty > 200) { callTestFinish("mic-timeout"); return; } break; }
    micEmpty = 0;
    got -= got % 8;
    size_t frames = got / 8;
    if (!frames) break;
    __sync_synchronize();
    // readBytes 返回时拿到的是「块末」已写入参考环的帧数；块内第 f 帧的采样时刻早于块末
    // (frames-1-f) 帧。oled-9.89 修复：必须逐帧回退这个块内偏移，否则每 256 帧（16ms）
    // 就会产生一次 0~16ms 的锯齿对齐误差，AEC 自适应滤波器无法收敛（实测回声仅降 3.8dB）。
    const uint32_t written = callRefWritten;
    int16_t *ring = callRefRing;
    const size_t blockTail = frames - 1;
    for (size_t f = 0; f < frames && callTestActive; f++) {
      int32_t x = raw[f * 2] >> 16;
      if (!callTestHpInit) { callTestHpInit = true; callTestHpX = x; callTestHpY = 0.0f; }
      float y = hpA * (callTestHpY + (float)x - (float)callTestHpX);
      callTestHpX = x;
      callTestHpY = y;
      int16_t micSample = audioProcessSample((int16_t)y);
      // 参考环从「测试音开播」才计数，麦克风从「开麦」就计数，两者起点相差测试音下载时间；
      // 必须以已写入参考帧数 written 为基准回退延迟（TX DMA + 声学传播 + RX DMA，实测 88~105ms）。
      int64_t refIdx = (int64_t)written - (int64_t)(blockTail - f) - delayFrames;
      int16_t refSample = 0;
      if (ring && refIdx >= 0 && (uint64_t)refIdx < written && (written - (uint64_t)refIdx) <= CALL_REF_CAP) {
        refSample = ring[refIdx & (CALL_REF_CAP - 1)];
        callRefHitFrames++;
        if (refSample != 0) callRefNonZeroFrames++;
      }
      callMicFrames++;
      callMicChunk[callTestBufLen] = micSample;
      callRefChunk[callTestBufLen] = refSample;
      callTestBufLen++;
      if (callTestBufLen >= callTestChunk) {
#if HAVE_ESP_AEC
        if (callAecH) aec_process(callAecH, callMicChunk, callRefChunk, callOutChunk);
        else memcpy(callOutChunk, callMicChunk, callTestChunk * 2);
#else
        memcpy(callOutChunk, callMicChunk, callTestChunk * 2);
#endif
        uint32_t room = callTargetFrames - callCapFrames;
        uint32_t take = callTestChunk < room ? callTestChunk : room;
        uint16_t *pRaw = (uint16_t *)(callRawBuf + callRawLen);
        uint16_t *pAec = callAecBuf ? (uint16_t *)(callAecBuf + callAecLen) : nullptr;
        for (uint32_t i = 0; i < take; i++) {
          pRaw[i] = (uint16_t)callMicChunk[i];
          if (pAec) pAec[i] = (uint16_t)callOutChunk[i];
        }
        callRawLen += take * 2;
        if (pAec) callAecLen += take * 2;
        callCapFrames += take;
        callTestBufLen = 0;
        if (callCapFrames >= callTargetFrames) { callTestFinish("captured"); return; }
      }
    }
    if (frames < REC_READ_FRAMES) break;
  }
}

// netTask 内非阻塞分片上传：每轮 ≤4×1KB/2ms，不阻塞 200ms 心跳节拍。
static void callTestNetService() {
  static WiFiClient client;
  static int track = -1;      // 0=raw，1=aec
  static size_t sent = 0, headerSent = 0, total = 0;
  static uint32_t started = 0, lastProgress = 0;
  static String header, statusLine;
  auto finish = [&](const char *reason, int code = 0) {
    espEvent("[call] upload %s track=%s bytes=%u/%u ms=%u code=%d",
             reason, track == 0 ? "raw" : "aec", (unsigned)sent, (unsigned)total,
             (unsigned)(millis() - started), code);
    client.stop();
    track = -1; sent = headerSent = total = 0;
    header = ""; statusLine = "";
  };
  if (callTestFailReason.length() && track < 0) {
    String reason = callTestFailReason;
    callTestFailReason = "";
    postJson("/api/device/esp/call-test/fail",
             "{\"deviceId\":\"" + deviceId + "\",\"token\":\"" + callTestSeen
             + "\",\"reason\":\"" + reason + "\"}");
    return;
  }
  if (!callTestUploading || !netEnabled || WiFi.status() != WL_CONNECTED) {
    if (track >= 0) finish("cancel offline");
    return;
  }
  if (track < 0) {
    if (callRawBuf && callRawLen > 44) track = 0;
    else if (callTestUseAec && callAecBuf && callAecLen > 44) track = 1;
    else { callTestDone(); return; }
    total = track == 0 ? callRawLen : callAecLen;
    String base = serverBase;
    if (!base.startsWith("http://")) {
      espEvent("[call] upload skip non-http serverBase");
      callTestFailReason = "服务器地址非 HTTP";
      callTestDone();
      return;
    }
    base.remove(0, 7);
    int slash = base.indexOf('/');
    String prefix = slash >= 0 ? base.substring(slash) : String();
    String host = slash >= 0 ? base.substring(0, slash) : base;
    while (prefix.endsWith("/")) prefix.remove(prefix.length() - 1);
    int colon = host.indexOf(':');
    uint16_t port = colon >= 0 ? (uint16_t)host.substring(colon + 1).toInt() : 80;
    String hostname = colon >= 0 ? host.substring(0, colon) : host;
    IPAddress ip;
    client.setTimeout(100);
    bool ok = ip.fromString(hostname) && port > 0 && client.connect(ip, port, 100);
    if (!ok) {
      espEvent("[call] upload connect FAIL host=%s port=%u", hostname.c_str(), (unsigned)port);
      callTestFailReason = "上传连接失败";
      callTestDone();
      return;
    }
    header = "POST " + prefix + "/api/device/esp/call-test/upload?deviceId=" + deviceId
        + "&token=" + callTestSeen + "&track=" + (track == 0 ? "raw" : "aec")
        + "&aecMode=" + String(callTestAecMode) + "&frames=" + String(callCapFrames)
        + " HTTP/1.1\r\nHost: " + host
        + "\r\nContent-Type: audio/wav\r\nContent-Length: " + String(total)
        + "\r\nConnection: close\r\n\r\n";
    sent = headerSent = 0; statusLine = "";
    started = lastProgress = millis();
    return;
  }
  if (millis() - started >= 120000) {
    finish("total timeout");
    callTestFailReason = "录音上传超时";
    callTestDone();
    return;
  }
  const uint8_t *body = track == 0 ? callRawBuf : callAecBuf;
  const uint32_t sliceStart = micros();
  for (int chunk = 0; chunk < 24 && micros() - sliceStart < 4000
       && (headerSent < header.length() || sent < total); chunk++) {
    const uint8_t *data = headerSent < header.length()
        ? (const uint8_t *)header.c_str() + headerSent : body + sent;
    size_t left = headerSent < header.length() ? header.length() - headerSent : total - sent;
    size_t amount = left < 4096 ? left : 4096;
    int written = lwip_send(client.fd(), data, amount, MSG_DONTWAIT);
    if (written > 0) {
      if (headerSent < header.length()) headerSent += written; else sent += written;
      lastProgress = millis();
    } else {
      if (written < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
        finish("send error", errno);
        callTestFailReason = "录音上传失败";
        callTestDone();
        return;
      }
      break;
    }
  }
  for (int n = 0; n < 128 && client.available(); n++) {
    char c = (char)client.read();
    lastProgress = millis();
    if (c == '\n') {
      int code = 0;
      if (sscanf(statusLine.c_str(), "HTTP/1.%*d %d", &code) != 1) {
        finish("invalid response");
        callTestFailReason = "录音上传响应异常";
        callTestDone();
        return;
      }
      bool ok = code >= 200 && code < 300 && sent == total;
      int doneTrack = track;   // finish() 会把 track 置 -1，先保存再判断下一轨
      finish(ok ? "upload ok" : "http error", code);
      if (!ok) {
        callTestFailReason = "录音上传被服务端拒绝";
        callTestDone();
      } else if (doneTrack == 0) {
        if (callRawBuf) { free(callRawBuf); callRawBuf = nullptr; }
        callRawLen = 0;
        // 还有 aec 轨待传：下一轮 netTask 继续，不阻塞心跳。
      } else {
        if (callAecBuf) { free(callAecBuf); callAecBuf = nullptr; }
        callAecLen = 0;
        callTestDone();
      }
      return;
    } else if (statusLine.length() < 100) statusLine += c;
    else { finish("response too long"); callTestFailReason = "录音上传响应异常"; callTestDone(); return; }
  }
  if (!client.connected() && !client.available()) {
    finish("peer closed"); callTestFailReason = "录音上传连接中断"; callTestDone(); return;
  }
  if (millis() - lastProgress >= 6000) {
    finish("idle timeout"); callTestFailReason = "录音上传超时"; callTestDone(); return;
  }
}

/* ---- oled-11.00：16k/4bit IMA ADPCM 帧编解码（与服务端 esp_adpcm.js 逐位一致） ----
 * 每帧 160 样本 = 83B：头 3B(int16LE 起始 predictor + uint8 起始 stepIndex) + 80B nibble。
 * 编码跨帧保持预测器/步长提升音质，帧头带起始状态使解码端不依赖前一帧：
 * 链路重连、丢帧、服务端补静音全零帧都不会让解码状态错位产生爆音。
 */
static const int32_t callAdpcmStep[89] = {
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
    34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
    157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658,
    724, 796, 876, 963, 1059, 1165, 1281, 1409, 1550, 1705, 1876, 2063, 2269, 2496, 2744, 3019,
    3321, 3653, 4018, 4420, 4862, 5349, 5885, 6474, 7122, 7834, 8617, 9480, 10430, 11474, 12622, 13884,
    15272, 16800, 18480, 20328, 22362, 24602, 27062, 29768, 32748,
};
static const int8_t callAdpcmIndex[16] = {
    -1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8,
};
static inline int32_t callAdpcmClamp(int32_t v) {
  return v > 32767 ? 32767 : (v < -32768 ? -32768 : v);
}
// pcm: 160 个 int16，out: 83 字节；pred/idx 跨帧连续更新
static void callTalkAdpcmEncodeFrame(const int16_t *pcm, uint8_t *out, int32_t &pred, int32_t &idx) {
  out[0] = (uint8_t)(pred & 0xff);
  out[1] = (uint8_t)((pred >> 8) & 0xff);
  out[2] = (uint8_t)idx;
  for (int i = 0; i < 160; i++) {
    int32_t step = callAdpcmStep[idx];
    int32_t diff = (int32_t)pcm[i] - pred;
    int nib = 0;
    if (diff < 0) { nib = 8; diff = -diff; }
    if (diff >= step) { nib |= 4; diff -= step; }
    if (diff >= (step >> 1)) { nib |= 2; diff -= step >> 1; }
    if (diff >= (step >> 2)) { nib |= 1; }
    int32_t delta = step >> 3;
    if (nib & 1) delta += step >> 2;
    if (nib & 2) delta += step >> 1;
    if (nib & 4) delta += step;
    pred = callAdpcmClamp(pred + ((nib & 8) ? -delta : delta));
    idx += callAdpcmIndex[nib];
    if (idx < 0) idx = 0; else if (idx > 88) idx = 88;
    uint8_t &b = out[3 + (i >> 1)];
    if ((i & 1) == 0) b = (uint8_t)nib;
    else b |= (uint8_t)(nib << 4);
  }
}
// in: 83 字节，pcm: 160 个 int16；只依赖本帧头，不读任何跨帧状态
static void callTalkAdpcmDecodeFrame(const uint8_t *in, int16_t *pcm) {
  int32_t pred = (int16_t)(in[0] | (in[1] << 8));
  int32_t idx = in[2];
  if (idx > 88) idx = 88;
  for (int i = 0; i < 160; i++) {
    int nib = (i & 1) == 0 ? (in[3 + (i >> 1)] & 15) : (in[3 + (i >> 1)] >> 4);
    int32_t step = callAdpcmStep[idx];
    int32_t delta = step >> 3;
    if (nib & 1) delta += step >> 2;
    if (nib & 2) delta += step >> 1;
    if (nib & 4) delta += step;
    pred = callAdpcmClamp(pred + ((nib & 8) ? -delta : delta));
    pcm[i] = (int16_t)pred;
    idx += callAdpcmIndex[nib];
    if (idx < 0) idx = 0; else if (idx > 88) idx = 88;
  }
}

/* ---------------- oled-9.90：全双工对讲（单麦 + 喇叭 PCM 参考 AEC） ----------------
 * 复用 callRefRing / ampI2sTask / streamRing / netTask，不新增常驻任务：
 *   主循环 callTalkStep()：读单麦 → 40Hz HPF → 按 delayMs 对齐 callRefRing → esp_aec
 *                          → AEC 后 PCM 写入 callTalkUpRing
 *   ampI2sTask()：把乘过 ampVolume、真正写入 I2S DMA 的 PCM 写入 callRefRing
 *   netTask callTalkNetService()：下行 GET 解 chunked 写 streamRing，上行 POST 从
 *                          callTalkUpRing 非阻塞分片发出；全部 PSRAM，内存不足安全拒绝。
 */
static void callTalkCleanup() {
  callTalkActive = false;
  if (callRefRing) { free(callRefRing); callRefRing = nullptr; }
  callRefWritten = 0;
  if (callTalkUpRing) { free(callTalkUpRing); callTalkUpRing = nullptr; }
  callTalkUpHead = callTalkUpTail = 0;
#if HAVE_ESP_AEC
  if (callAecH) { aec_destroy(callAecH); callAecH = nullptr; }
#endif
  if (callMicChunk) { free(callMicChunk); callMicChunk = nullptr; }
  if (callRefChunk) { free(callRefChunk); callRefChunk = nullptr; }
  if (callOutChunk) { free(callOutChunk); callOutChunk = nullptr; }
  callTestChunk = callTestBufLen = 0;
  callTestHpInit = false;
  if (kwsInMicOpen) kwsCloseMic();
}

static void callTalkFinish(const char *reason) {
  if (!callTalkActive) return;
  uint32_t upFrames = callTalkUpFrames, downFrames = callTalkDownFrames;
  uint32_t upDrops = callTalkUpDropFrames, downBytes = callTalkDownBytes;
  callTalkActive = false;         // 先停参考环写入，再停 ampI2sTask（等锁确保写完当前 256 帧）
  espEvent("[talk] finish reason=%s ms=%u up=%u down=%u drops=%u db=%u spike=%u heap=%u psram=%u",
           reason, (unsigned)(millis() - callTalkStartMs), (unsigned)upFrames,
           (unsigned)downFrames, (unsigned)upDrops, (unsigned)downBytes, (unsigned)callTalkSpikeBlocks,
           (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getFreePsram());
  if (ampI2sNeedEnd || ampStreaming) ampStopPlay();
  streamEpoch++;
  streamAbort = true;
  streamActive = false;
  streamEof = false;
  streamFail = false;
  streamId[0] = 0;
  callTalkCleanup();
  postJson("/api/device/esp/talk/end",
           "{\"deviceId\":\"" + deviceId + "\",\"token\":\"" + callTalkSeen
           + "\",\"reason\":\"" + String(reason) + "\",\"upFrames\":" + String(upFrames)
           + ",\"downFrames\":" + String(downFrames) + ",\"upDrops\":" + String(upDrops) + "}");
  callTalkSeen = "";
  callTalkToken = "";
  callTalkId[0] = 0;
  callTalkAecOk = false;
  callTalkAecMode[0] = 0;
}

static bool callTalkStart(uint32_t delayMs, bool useAec, const char *sid) {
  delayMs = constrain(delayMs, 0U, 600U);
  // oled-12.02：上行环移入 PSRAM（ps_malloc），不再占用 16KB DRAM 堆；
  // 双核访问仍在 callTalkUpMux 临界区内，PSRAM 由同一 cache 访问安全。
  // 堆阈值同步下调（空闲堆约 28~31KB，原 30000 会把正常空闲态误判为 nomem）。
  uint32_t freePs = ESP.getFreePsram();
  if (freePs < 512U * 1024U || ESP.getFreeHeap() < 18000) {
    espEvent("[talk] nomem psram=%u heap=%u", (unsigned)freePs, (unsigned)ESP.getFreeHeap());
    callTalkFailReason = "PSRAM/堆内存不足，已安全拒绝";
    return false;
  }
  if (ampI2sNeedEnd || ampStreaming) ampStopPlay();
  streamEpoch++;
  streamAbort = true;
  streamActive = false;
  streamEof = false;
  streamFail = false;
  streamId[0] = 0;
  kwsCloseMic();
  callRefRing = (int16_t *)ps_malloc(CALL_REF_CAP * 2);
  callTalkUpRing = (int16_t *)ps_malloc(CALL_TALK_UP_CAP * 2);   // PSRAM：避免占满 DRAM 堆
  if (!callRefRing || !callTalkUpRing) {
    espEvent("[talk] alloc ring FAIL psram=%u heap=%u", (unsigned)ESP.getFreePsram(), (unsigned)ESP.getFreeHeap());
    callTalkFailReason = "环形缓冲分配失败，已安全拒绝";
    callTalkCleanup();
    return false;
  }
#if HAVE_ESP_AEC
  callAecH = nullptr;
#endif
  callTalkUseAec = useAec;
  callTalkAecOk = false;
  if (useAec) {
#if HAVE_ESP_AEC
    aec_config_t cfg = {};
    cfg.mic_num = 1;
    cfg.ref_num = 1;
    cfg.out_num = 1;
    cfg.filter_length = 4;
    cfg.sample_rate = 16000;
    cfg.mode = AEC_MODE_FD_LOW_COST;
    cfg.nlp_level = AEC_NLP_LEVEL_AGGR;
    cfg.caps = MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;
    callAecH = aec_create_from_config(&cfg);
    if (callAecH) {
      callTestChunk = (uint32_t)aec_get_chunksize(callAecH);
      if (callTestChunk == 0 || callTestChunk > 2048) {
        aec_destroy(callAecH); callAecH = nullptr; callTestChunk = 0;
      }
    }
    callTalkAecOk = (callAecH != nullptr);
    strncpy(callTalkAecMode, callTalkAecOk ? "FD_LOW_COST" : "fallback_passthrough",
            sizeof(callTalkAecMode) - 1);
    if (callTalkAecOk) {
      const char *cfgStr = aec_get_config_string(callAecH);
      espEvent("[talk] aec ok chunk=%u cfg=%s", (unsigned)callTestChunk, cfgStr ? cfgStr : "-");
    } else {
      espEvent("[talk] aec create FAIL -> passthrough heap=%u psram=%u",
               (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getFreePsram());
    }
#else
    strncpy(callTalkAecMode, "no_esp_sr", sizeof(callTalkAecMode) - 1);
#endif
  } else {
    strncpy(callTalkAecMode, "aec_off", sizeof(callTalkAecMode) - 1);
  }
  if (!callTestChunk) callTestChunk = 256;
  callMicChunk = (int16_t *)heap_caps_aligned_alloc(16, callTestChunk * 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  callRefChunk = (int16_t *)heap_caps_aligned_alloc(16, callTestChunk * 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  callOutChunk = (int16_t *)heap_caps_aligned_alloc(16, callTestChunk * 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!callMicChunk || !callRefChunk || !callOutChunk) {
    espEvent("[talk] chunk alloc FAIL heap=%u psram=%u",
             (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getFreePsram());
    callTalkFailReason = "AEC 分块缓冲分配失败，已安全拒绝";
    callTalkCleanup();
    return false;
  }
  if (!kwsOpenMic()) {
    espEvent("[talk] mic begin FAIL");
    callTalkFailReason = "麦克风打开失败";
    callTalkCleanup();
    return false;
  }
  callTalkDelayMs = delayMs;
  callTalkStartMs = millis();
  callRefWritten = 0;
  callRefHitFrames = callRefNonZeroFrames = 0;
  callTalkUpHead = callTalkUpTail = 0;
  callTalkUpFrames = callTalkUpDropFrames = 0;
  callTalkDownFrames = callTalkDownBytes = 0;
  callTalkSpikeBlocks = 0;
  callTestBufLen = 0;
  callTestHpInit = false;
  strncpy(callTalkId, sid, sizeof(callTalkId) - 1);
  callTalkId[sizeof(callTalkId) - 1] = 0;
  // 下行 16k/mono/16bit PCM 直接写 streamRing，复用 ampI2sTask 写 I2S 与参考环。
  if (!streamRing) {
    callTalkFailReason = "音频环形缓冲不可用";
    callTalkCleanup();
    return false;
  }
  streamTail = streamHead;   // 清空旧播放残留
  static const uint8_t silence[1280] = {0};
  streamWrite(silence, sizeof(silence));   // 预填 40ms 静音避免起播瞬间 underrun
  streamRate = 16000;
  streamCh = 1;
  strncpy(streamId, "calltalk", sizeof(streamId) - 1);
  streamActive = true;
  streamAbort = false;
  streamEof = false;
  streamFail = false;
  // oled-12.06：每次通话优先尝试音频 WebSocket；握手超时/中断自动回退 HTTP 双流。
  talkTransport = 0;
  talkWsConnected = false;
  talkWsStarted = false;
  talkWsBeginAt = 0;
  talkWsRetryAt = 0;
  talkWsLastRxAt = 0;
  talkWsDownLen = 0;
  callTalkActive = true;
  AmpJob j = {};
  j.kind = AMP_BEEP;   // 无 speech done / 留言已读 / 闹钟 / 连播副作用
  j.type = AMPREQ_DOWNLOAD;
  strncpy(j.id, "calltalk", sizeof(j.id) - 1);
  if (!ampStartStream(j)) {
    espEvent("[talk] ampStartStream FAIL");
    callTalkFailReason = "喇叭 I2S 启动失败";
    callTalkFinish("amp-fail");
    return false;
  }
  espEvent("[talk] start sid=%s delayMs=%u aec=%d ok=%d chunk=%u psram=%u heap=%u",
           callTalkId, (unsigned)delayMs, useAec ? 1 : 0, callTalkAecOk ? 1 : 0,
           (unsigned)callTestChunk, (unsigned)ESP.getFreePsram(), (unsigned)ESP.getFreeHeap());
  return true;
}

static void callTalkStep() {
  if (!callTalkActive) return;
  // 不限制通话时长：结束由服务端事件/挂断或本机链路存活判断决定。
  if (!kwsInMicOpen || i2sMic.getPort() < 0) { callTalkFinish("mic-lost"); return; }
  static int32_t raw[REC_READ_FRAMES * 2];
  static uint32_t micEmpty = 0;
  const float hpA = 1.0f / (1.0f + 2.0f * PI * 40.0f / (float)REC_RATE);
  const int64_t delayFrames = (int64_t)callTalkDelayMs * 16;
  for (int n = 0; n < 2 && callTalkActive; n++) {
    size_t got = i2sMic.readBytes((char *)raw, sizeof(raw));
    if (!got) { micEmpty++; if (micEmpty > 200) { callTalkFinish("mic-timeout"); return; } break; }
    micEmpty = 0;
    got -= got % 8;
    size_t frames = got / 8;
    if (!frames) break;
    __sync_synchronize();
    const uint32_t written = callRefWritten;
    int16_t *ring = callRefRing;
    const size_t blockTail = frames - 1;
    for (size_t f = 0; f < frames && callTalkActive; f++) {
      int32_t x = raw[f * 2] >> 16;
      if (!callTestHpInit) { callTestHpInit = true; callTestHpX = x; callTestHpY = 0.0f; }
      float y = hpA * (callTestHpY + (float)x - (float)callTestHpX);
      callTestHpX = x;
      callTestHpY = y;
      int16_t micSample = audioProcessSample((int16_t)y);
      // 逐帧回退块内偏移 + 声学/DMA 延迟，保证自适应滤波器参考因果对齐（oled-9.89 修复）。
      int64_t refIdx = (int64_t)written - (int64_t)(blockTail - f) - delayFrames;
      int16_t refSample = 0;
      if (ring && refIdx >= 0 && (uint64_t)refIdx < written && (written - (uint64_t)refIdx) <= CALL_REF_CAP) {
        refSample = ring[refIdx & (CALL_REF_CAP - 1)];
        callRefHitFrames++;
        if (refSample != 0) callRefNonZeroFrames++;
      }
      callMicChunk[callTestBufLen] = micSample;
      callRefChunk[callTestBufLen] = refSample;
      callTestBufLen++;
      if (callTestBufLen >= callTestChunk) {
#if HAVE_ESP_AEC
        if (callAecH) aec_process(callAecH, callMicChunk, callRefChunk, callOutChunk);
        else memcpy(callOutChunk, callMicChunk, callTestChunk * 2);
#else
        memcpy(callOutChunk, callMicChunk, callTestChunk * 2);
#endif
        // oled-9.95：双 I2S 并发采集偶发满幅近 Nyquist 坏帧（peak≈32767、zcr≈0.5），
        // 会在网页端形成一阵一阵刺耳爆音。语音/环境声 zcr 通常 <0.2，命中即整块静音。
        {
          uint32_t pk = 0, zc = 0;
          uint64_t sq = 0, dSq = 0;
          int16_t prev = 0;
          for (uint32_t i = 0; i < callTestChunk; i++) {
            const int16_t v = callOutChunk[i];
            const uint32_t av = v < 0 ? (uint32_t)(-v) : (uint32_t)v;
            if (av > pk) pk = av;
            if (i && ((v >= 0) != (prev >= 0))) zc++;
            const int32_t d = (int32_t)v - (int32_t)prev;
            sq += (uint64_t)av * (uint64_t)av;
            dSq += (uint64_t)d * d;
            prev = v;
          }
          // hf = 一阶差分能量 / 信号能量：440Hz 约 0.17、语音 <0.3、满幅爆音 >1.2；
          // 用 hf 补足 zcr，避免下行有低频声音时把坏帧的过零率拉低而漏检。
          const float hf = sq ? sqrtf((float)dSq / callTestChunk) / sqrtf((float)sq / callTestChunk) : 0.0f;
          if (pk > 18000 && (hf > 0.5f || (callTestChunk > 1 && zc * 100 > (callTestChunk - 1) * 35))) {
            memset(callOutChunk, 0, callTestChunk * 2);
            callTalkSpikeBlocks++;
          }
        }
        // oled-9.97：tail 只由 netTask 消费者单向推进，生产者绝不改 tail。
        // 双核无锁同时写 tail 会撕裂/回退，使消费者读出错位 PCM 形成满幅刺耳爆音；
        // 环满时仅少写/丢弃新帧，由消费者自行按 head-CAP 跳过旧帧。
        uint32_t take = 0;
        taskENTER_CRITICAL(&callTalkUpMux);
        uint32_t used = callTalkUpHead - callTalkUpTail;
        uint32_t room = used < CALL_TALK_UP_CAP ? ((CALL_TALK_UP_CAP - used) & ~1U) : 0;
        take = callTestChunk < room ? callTestChunk : room;
        if (take && callTalkUpRing) {
          // 生产者写入地址必须按 head（单调递增写指针），绝不能按 tail（消费者读指针）：
          // 按 tail 写会随消费者推进而不断错位、覆盖正在发送的 PCM，形成满幅高频爆音（oled-9.99 修复）。
          const uint32_t hidx = callTalkUpHead & (CALL_TALK_UP_CAP - 1);
          int16_t *dst = callTalkUpRing + hidx;
          uint32_t first = CALL_TALK_UP_CAP - hidx;
          if (first > take) first = take;
          memcpy(dst, callOutChunk, first * 2);
          if (take > first) memcpy(callTalkUpRing, callOutChunk + first, (take - first) * 2);
          callTalkUpHead += take;   // 主循环是生产者，推进 head；netTask 消费推进 tail
        }
        taskEXIT_CRITICAL(&callTalkUpMux);
        callTalkUpFrames += take;
        callTalkUpDropFrames += callTestChunk - take;
        callTestBufLen = 0;
      }
    }
    if (frames < REC_READ_FRAMES) break;
  }
}

// oled-12.00：控制 WebSocket 连接只由 netTask 拥有；禁止库自己无限重连。
static bool controlWsParseEndpoint(String &host, uint16_t &port, String &path) {
  // oled-12.07：允许无令牌首连（连上后心跳响应下发 wsAuth）；有令牌时服务端校验。
  String base = serverBase;
  if (base.startsWith("http://")) { base.remove(0, 7); port = 80; }
  else if (base.startsWith("https://")) { base.remove(0, 8); port = 443; }
  else return false;
  int slash = base.indexOf('/');
  String authority = slash >= 0 ? base.substring(0, slash) : base;
  path = "/api/device/esp/control?deviceId=" + deviceId;
  if (controlWsAuth.length()) path += "&token=" + controlWsAuth;
  int colon = authority.lastIndexOf(':');
  if (colon > 0 && authority.indexOf(']') < 0) {
    port = (uint16_t)authority.substring(colon + 1).toInt();
    authority = authority.substring(0, colon);
  }
  if (!port || authority.isEmpty()) return false;
  host = authority;
  return true;
}

static void controlWsSend(const String &frame) {
  if (!controlWsConnected || frame.length() > 24000) return;
  String copy = frame;
  controlWs.sendTXT(copy);
}

static uint32_t ctrlEvUint(const String &raw, const char *key, uint32_t def);
static bool ctrlEvJsonString(const String &raw, const char *key, String &out, size_t maxLen);

static void controlWsEvent(WStype_t type, uint8_t *payload, size_t length) {
  if (type == WStype_CONNECTED) {
    controlWsStarted = true;
    controlWsConnected = true;
    controlWsLastConnectAt = millis();
    controlWsRetryMs = CONTROL_WS_RETRY_MS;
    controlWsNextTryAt = 0;
    wsReqInflight = false;
    wsRespReady = false;
    wsJustConnected = true;
    wsConnUp = true;
    wsConnectFails = 0;
    String hello = String("{\"t\":\"hello\",\"deviceId\":\"") + deviceId
        + "\",\"fw\":\"" + APP_VER + "\",\"role\":\""
        + deviceRole + "\"}";
    controlWsSend(hello);
    String resume = String("{\"t\":\"resume\",\"lastAck\":\"")
        + controlWsLastAck + "\"}";
    controlWsSend(resume);
    espEvent("[control-ws] connected");
    return;
  }
  if (type == WStype_DISCONNECTED) {
    controlWsStarted = false;
    controlWsConnected = false;
    wsReqInflight = false;
    wsReqPending = false;
    if (wsConnUp) { wsConnUp = false; wsConnectFails = 0; }
    else if (++wsConnectFails >= 3 && controlWsAuth.length()) {
      // 令牌过期/轮换导致握手被拒：清掉旧令牌改无令牌首连，心跳响应会下发新 wsAuth。
      controlWsAuth = "";
      wsConnectFails = 0;
      espEvent("[control-ws] stale token cleared");
    }
    controlWsNextTryAt = millis() + controlWsRetryMs;
    if (controlWsRetryMs < 60000) controlWsRetryMs = min((uint32_t)60000, controlWsRetryMs * 2);
    espEvent("[control-ws] disconnected retry=%ums", (unsigned)controlWsRetryMs);
    return;
  }
  if (type != WStype_TEXT || !payload || !length) return;
  // oled-12.07：wsCall 的响应帧（{"t":"resp"...}）走专用缓冲，不进事件队列、不计 ack。
  if (length >= 12 && memcmp(payload, "{\"t\":\"resp\",", 12) == 0) {
    if (!wsRespRaw) wsRespRaw = (char *)ps_malloc(WS_RESP_MAX);
    if (!wsRespRaw || length >= WS_RESP_MAX) return;
    memcpy(wsRespRaw, payload, length);
    wsRespRaw[length] = 0;
    String frame(wsRespRaw);
    wsRespId = ctrlEvUint(frame, "id", 0);
    wsRespStatus = (int)ctrlEvUint(frame, "status", 0);
    String body;
    ctrlEvJsonString(frame, "body", body, WS_RESP_MAX - 1);
    wsRespBody = body;
    wsRespReady = true;
    return;
  }
  // oled-12.07：大事件（ai_reply 首帧）走 PSRAM 单槽缓冲；短事件仍入内部小队列。
  if (length > CTRL_EV_LEN - 1) {
    if (!ctrlBigEvBuf) ctrlBigEvBuf = (char *)ps_malloc(CTRL_BIG_EV_LEN);
    if (!ctrlBigEvBuf || length >= CTRL_BIG_EV_LEN) return;
    memcpy(ctrlBigEvBuf, payload, length);
    ctrlBigEvBuf[length] = 0;
    ctrlBigEvReady = true;
    return;
  }
  // oled-12.05：入环形队列（回调只拷贝，不解析/不做重活）。
  portENTER_CRITICAL(&controlWsMux);
  if (controlEvCount >= CTRL_EV_SLOTS) {
    controlEvHead = (uint8_t)((controlEvHead + 1) % CTRL_EV_SLOTS);   // 满时丢最旧
    controlEvCount--;
  }
  uint8_t slot = (uint8_t)((controlEvHead + controlEvCount) % CTRL_EV_SLOTS);
  size_t n = length < CTRL_EV_LEN - 1 ? length : (size_t)(CTRL_EV_LEN - 1);
  memcpy(controlEvBuf[slot], payload, n);
  controlEvBuf[slot][n] = 0;
  controlEvCount++;
  portEXIT_CRITICAL(&controlWsMux);
}

static void controlWsStartIfDue() {
  if (deviceRole == "slave") return; // 从机网络必须继续走主机 ESP-NOW 中继
  if (!netEnabled || !deviceId.length()
      || WiFi.status() != WL_CONNECTED || otaInProgress) return;
  uint32_t now = millis();
  if (controlWsStarted || (controlWsNextTryAt && (int32_t)(now - controlWsNextTryAt) < 0)) return;
  String host, path; uint16_t port = 0;
  if (!controlWsParseEndpoint(host, port, path)) return;
  controlWs.disconnect();
  controlWs.onEvent(controlWsEvent);
  controlWs.setReconnectInterval(0);
  controlWs.begin(host.c_str(), port, path.c_str());
  // loop() 必须持续驱动握手：仅 begin 不会连接，必须由 controlWsService 每轮 loop。
  controlWsStarted = true;
  controlWsLastConnectAt = now;
  controlWsNextTryAt = now + controlWsRetryMs;
}

static void controlWsService() {
  if (!controlWsStarted) return;
  controlWs.loop();
  uint32_t now = millis();
  if (!controlWsConnected && controlWsLastConnectAt && now - controlWsLastConnectAt > 15000) {
    controlWs.disconnect();
    controlWsStarted = false;
    controlWsNextTryAt = now + controlWsRetryMs;
    if (controlWsRetryMs < 60000) controlWsRetryMs = min((uint32_t)60000, controlWsRetryMs * 2);
    espEvent("[control-ws] connect timeout retry=%ums", (unsigned)controlWsRetryMs);
    return;
  }
  if (now - controlWsLastPingAt >= CONTROL_WS_PING_MS) {
    controlWsLastPingAt = now;
    controlWsSend(String("{\"t\":\"ping\",\"ts\":") + String(now) + "}" );
  }
}

// 从事件 JSON 读 48 位 hex token（talk_start / call_test 共用）。
static bool ctrlEvToken(const String &raw, char out[49]) {
  int tk = raw.indexOf("\"token\":\"");
  if (tk < 0) return false;
  int ts = tk + 9, te = raw.indexOf('"', ts);
  if (te - ts != 48) return false;
  for (int i = 0; i < 48; i++) {
    char c = raw[ts + i];
    bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
    if (!ok) return false;
    out[i] = c;
  }
  out[48] = 0;
  return true;
}

// 从事件 JSON 读无符号整数（"sid":123 或 "sid":"123"）。
static uint32_t ctrlEvUint(const String &raw, const char *key, uint32_t def) {
  String pat = String("\"") + key + "\":";
  int at = raw.indexOf(pat);
  if (at < 0) return def;
  int i = at + pat.length();
  while (i < (int)raw.length() && (raw[i] == ' ' || raw[i] == '"')) i++;
  uint32_t v = 0; bool any = false;
  while (i < (int)raw.length() && raw[i] >= '0' && raw[i] <= '9') {
    v = v * 10 + (uint32_t)(raw[i] - '0'); i++; any = true;
  }
  return any ? v : def;
}

// 从事件 JSON 读字符串字段并做 JSON 字符串解码（\n / \" / \\ / \uXXXX）。
static bool ctrlEvJsonString(const String &raw, const char *key, String &out, size_t maxLen) {
  String pat = String("\"") + key + "\":\"";
  int at = raw.indexOf(pat);
  if (at < 0) return false;
  out = "";
  out.reserve(512);
  for (int i = at + pat.length(); i < (int)raw.length(); i++) {
    char c = raw[i];
    if (c == '"') return true;
    if (c != '\\') { out += c; }
    else {
      if (++i >= (int)raw.length()) return false;
      c = raw[i];
      if (c == 'n') out += '\n';
      else if (c == 'r') out += '\r';
      else if (c == 't') out += '\t';
      else if (c == 'b') out += '\b';
      else if (c == 'f') out += '\f';
      else if (c == '"' || c == '\\' || c == '/') out += c;
      else if (c == 'u' && i + 4 < (int)raw.length()) {
        uint16_t code = 0; bool valid = true;
        for (int k = 0; k < 4; k++) {
          char h = raw[++i];
          int v = h >= '0' && h <= '9' ? h - '0' : h >= 'a' && h <= 'f' ? h - 'a' + 10 : h >= 'A' && h <= 'F' ? h - 'A' + 10 : -1;
          if (v < 0) { valid = false; break; }
          code = (code << 4) | v;
        }
        if (!valid || (code >= 0xD800 && code <= 0xDFFF)) return false;
        if (code < 0x80) out += (char)code;
        else if (code < 0x800) { out += (char)(0xC0 | (code >> 6)); out += (char)(0x80 | (code & 63)); }
        else { out += (char)(0xE0 | (code >> 12)); out += (char)(0x80 | ((code >> 6) & 63)); out += (char)(0x80 | (code & 63)); }
      } else return false;
    }
    if (out.length() > maxLen) return false;
  }
  return false;
}

// 从事件 data 对象里读字符串字段（避开顶层 "name":"talk_start" 事件名）。
static bool ctrlEvDataString(const String &raw, const char *key, String &out, size_t maxLen) {
  int d = raw.indexOf("\"data\":{");
  if (d < 0) return false;
  return ctrlEvJsonString(raw.substring(d + 7), key, out, maxLen);
}

static void controlWsConsumeEvent() {
  for (;;) {
    String raw;
    // oled-12.07：先取 PSRAM 大事件（ai_reply），再取内部小队列；两者都在 netTask 同线程写入/消费。
    if (ctrlBigEvReady && ctrlBigEvBuf) {
      raw = ctrlBigEvBuf;
      ctrlBigEvReady = false;
    } else {
      char frame[CTRL_EV_LEN] = {0};
      bool ready = false;
      portENTER_CRITICAL(&controlWsMux);
      if (controlEvCount > 0) {
        memcpy(frame, controlEvBuf[controlEvHead], CTRL_EV_LEN - 1);
        controlEvHead = (uint8_t)((controlEvHead + 1) % CTRL_EV_SLOTS);
        controlEvCount--;
        ready = true;
      }
      portEXIT_CRITICAL(&controlWsMux);
      if (!ready) return;
      raw = frame;
    }
    raw.trim();
    if (raw.indexOf("\"t\":\"event\"") < 0) continue;
    int eid = raw.indexOf("\"eventId\":\"");
    int eend = eid >= 0 ? raw.indexOf('"', eid + 11) : -1;
    String eventId = (eid >= 0 && eend > eid) ? raw.substring(eid + 11, eend) : String();
    // 键名 `"name":"` 共 8 个字符，偏移必须 +8（用 +9 会吃掉首字符）。
    int nameAt = raw.indexOf("\"name\":\"");
    int nameEnd = nameAt >= 0 ? raw.indexOf('"', nameAt + 8) : -1;
    String name = (nameAt >= 0 && nameEnd > nameAt) ? raw.substring(nameAt + 8, nameEnd) : String();
    bool duplicate = eventId.length() && eventId == controlWsLastAck;
    if (eventId.length()) {
      // oled-12.07：ack 入队由 wsTask 发送（发送必须与 WS loop 同任务）。
      portENTER_CRITICAL(&wsAckMux);
      if ((uint8_t)((wsAckTail + 1) % WS_ACK_Q) != wsAckHead) {
        strncpy(wsAckId[wsAckTail], eventId.c_str(), sizeof(wsAckId[0]) - 1);
        wsAckId[wsAckTail][sizeof(wsAckId[0]) - 1] = 0;
        wsAckTail = (uint8_t)((wsAckTail + 1) % WS_ACK_Q);
      }
      portEXIT_CRITICAL(&wsAckMux);
      if (!duplicate) {
        controlWsLastAck = eventId;
        prefs.begin("cfg", false);
        prefs.putString("wsack", controlWsLastAck);
        prefs.end();
      }
    }
    if (duplicate) {
      espEvent("[control-ws] dup skip name=%s id=%s", name.c_str(), eventId.c_str());
      continue;
    }
    if (name == "talk_end") {
      char endTok[49] = {0};
      ctrlEvToken(raw, endTok);
      // oled-12.12：主叫在响铃期挂断时设备还没进通话态，交主循环凭 token 退出来电页/停铃声。
      portENTER_CRITICAL(&callEvMux);
      memcpy(callEvEndToken, endTok, 49);
      callEvEndPending = true;
      portEXIT_CRITICAL(&callEvMux);
      espEvent("[control-ws] talk_end tok=%.12s callMode=%d", endTok, (int)callMode);
      callTalkFinish("server-end");
      continue;
    }
    if (name == "talk_start") {
      char tok[49] = {0};
      bool ok = ctrlEvToken(raw, tok);
      String mode, number, callerName, ringUrl;
      ctrlEvDataString(raw, "mode", mode, 24);
      ctrlEvDataString(raw, "number", number, 16);
      ctrlEvDataString(raw, "name", callerName, 32);
      ctrlEvDataString(raw, "ringUrl", ringUrl, 256);
      if (ok && mode == "incoming") {
        // oled-12.11：来电页不自动领取 token，等设备按「接听」键才领取。
        portENTER_CRITICAL(&callEvMux);
        strncpy(callEvMode, "incoming", sizeof(callEvMode) - 1);
        callEvMode[sizeof(callEvMode) - 1] = 0;
        memcpy(callEvToken, tok, 49);
        strncpy(callEvNumber, number.c_str(), sizeof(callEvNumber) - 1);
        callEvNumber[sizeof(callEvNumber) - 1] = 0;
        strncpy(callEvName, callerName.c_str(), sizeof(callEvName) - 1);
        callEvName[sizeof(callEvName) - 1] = 0;
        strncpy(callEvRingUrl, ringUrl.c_str(), sizeof(callEvRingUrl) - 1);
        callEvRingUrl[sizeof(callEvRingUrl) - 1] = 0;
        callEvStartPending = true;
        portEXIT_CRITICAL(&callEvMux);
        espEvent("[control-ws] talk_start incoming num=%s name=%s ring=%d",
                 callEvNumber, callEvName, ringUrl.length() ? 1 : 0);
      } else if (ok) {
        portENTER_CRITICAL(&ctrlWakeMux);
        memcpy(callTalkWakeToken, tok, 49);
        callTalkWakePending = true;
        portEXIT_CRITICAL(&ctrlWakeMux);
        espEvent("[control-ws] talk_start mode=%s token=1", mode.c_str());
      } else {
        espEvent("[control-ws] talk_start token=0 mode=%s", mode.c_str());
      }
      continue;
    }
    if (name == "call_notice") {
      String text;
      if (ctrlEvDataString(raw, "text", text, 160) && text.length()) {
        portENTER_CRITICAL(&callEvMux);
        strncpy(callEvNotice, text.c_str(), sizeof(callEvNotice) - 1);
        callEvNotice[sizeof(callEvNotice) - 1] = 0;
        callEvNoticePending = true;
        portEXIT_CRITICAL(&callEvMux);
      }
      espEvent("[control-ws] call_notice len=%u", (unsigned)text.length());
      continue;
    }
    if (name == "call_test") {
      char tok[49] = {0};
      bool ok = ctrlEvToken(raw, tok);
      if (ok) {
        portENTER_CRITICAL(&ctrlWakeMux);
        memcpy(callTestWakeToken, tok, 49);
        callTestWakePending = true;
        portEXIT_CRITICAL(&ctrlWakeMux);
      }
      espEvent("[control-ws] call_test token=%d", ok ? 1 : 0);
      continue;
    }
    if (name == "inbox") {
      uint32_t n = ctrlEvUint(raw, "unread", 0);
      if (inboxSeenOnce && (int)n > inboxUnread) {
        inboxNotifyCount = (int)n;
        inboxNotifyPending = true;
      }
      inboxUnread = (int)n;
      inboxSeenOnce = true;
      espEvent("[control-ws] inbox unread=%d", inboxUnread);
      continue;
    }
    if (name == "ai_reply") {
      // oled-12.07：应答首帧随事件直达，不再轮询 /ai-reply/pending。
      String reply;
      uint32_t evSid = ctrlEvUint(raw, "sid", 0);
      bool ok = ctrlEvJsonString(raw, "reply", reply, 6000) && reply.length() > 0;
      if (ok && evSid && evSid == aiSid) {
        aiPollRaw = reply;   // 先写内容再置标志，主循环据此调 aiParseReply
        aiPollHit = true;
        espEvent("[control-ws] ai_reply sid=%u len=%u", (unsigned)evSid, (unsigned)reply.length());
      } else {
        espEvent("[control-ws] ai_reply drop sid=%u cur=%u ok=%d", (unsigned)evSid, (unsigned)aiSid, ok ? 1 : 0);
      }
      continue;
    }
    if (name == "talk_wake") {
      // oled-12.07：远程提问经控制 WS 即时进入思考态，不再等音乐轮询搭车。
      uint32_t wSid = ctrlEvUint(raw, "sid", 0);
      if (wSid) {
        talkWakeSid = wSid;
        talkWakeHit = true;
        espEvent("[control-ws] talk_wake sid=%u", (unsigned)wSid);
      }
      continue;
    }
    // 其余事件唤醒既有业务；音频/文件下载仍走各自数据面。
    if (name == "music" || name == "music_command" || name == "playback" || name == "task") musicWakeNow = true;
    else if (name == "speech") speechPollNow = true;
    else if (name == "config" || name == "refresh") netRefreshAt = millis();
    espEvent("[control-ws] event name=%s ack=%s", name.c_str(), eventId.c_str());
  }
}

// oled-12.07：控制 WS 独立任务：连接/重连/ping/收帧/发 ack/发本机请求帧。
// 所有任务经 wsCall 阻塞等待这条 WS 的请求响应，不再有 HTTP 轮询兜底。
static void wsTask(void *) {
  for (;;) {
    if (otaInProgress) {
      if (controlWsStarted || controlWsConnected) {
        controlWs.disconnect();
        controlWsStarted = false;
        controlWsConnected = false;
        controlWsRetryMs = CONTROL_WS_RETRY_MS;
        controlWsNextTryAt = millis() + 500;
        espEvent("[ota] exclusive: control ws paused");
      }
      wsReqInflight = false;
      vTaskDelay(pdMS_TO_TICKS(50));
      continue;
    }
    controlWsStartIfDue();
    controlWsService();
    // 发事件 ACK（netTask 入队）
    if (controlWsConnected && wsAckHead != wsAckTail) {
      char aid[48] = {0};
      portENTER_CRITICAL(&wsAckMux);
      if (wsAckHead != wsAckTail) {
        memcpy(aid, wsAckId[wsAckHead], sizeof(aid) - 1);
        wsAckHead = (uint8_t)((wsAckHead + 1) % WS_ACK_Q);
      }
      portEXIT_CRITICAL(&wsAckMux);
      if (aid[0]) controlWsSend(String("{\"t\":\"ack\",\"eventId\":\"") + aid + "\"}");
    }
    // 发本机请求帧（wsCall 已写好路径/方法/体并置 wsReqPending）
    if (controlWsConnected && wsReqPending && !wsReqInflight) {
      wsReqInflight = true;
      wsRespReady = false;
      String frame;
      frame.reserve(wsReqPath.length() + wsReqBody.length() + 96);
      frame = String("{\"t\":\"req\",\"id\":") + String(wsReqId)
          + ",\"method\":\"" + wsReqMethod + "\",\"path\":\"";
      jsonEscapeAppend(frame, wsReqPath);
      frame += "\",\"body\":\"";
      jsonEscapeAppend(frame, wsReqBody);
      frame += "\"}";
      controlWsSend(frame);
    }
    if (wsReqInflight && (!controlWsConnected || !wsReqPending)) wsReqInflight = false;
    vTaskDelay(pdMS_TO_TICKS(5));
  }
}

// oled-12.06：设备音频 WebSocket 回调（由 netTask 的 talkWsClient.loop() 驱动，同线程）。
static void talkWsEvent(WStype_t type, uint8_t *payload, size_t length) {
  if (type == WStype_CONNECTED) {
    talkWsConnected = true;
    talkWsStarted = true;
    talkWsLastRxAt = millis();
    if (callTalkActive) talkTransport = 1;
    espEvent("[talk] ws open heap=%u", (unsigned)ESP.getFreeHeap());
    return;
  }
  if (type == WStype_DISCONNECTED) {
    talkWsConnected = false;
    talkWsStarted = false;
    if (callTalkActive && talkTransport != 2) {
      talkTransport = 2;
      espEvent("[talk] ws disconnected -> http fallback");
    }
    return;
  }
  if (type == WStype_TEXT) {
    if (payload && length >= 9 && memcmp(payload, "{\"t\":\"end\"", 9) == 0) {
      callTalkFinish("server-end");
    }
    return;
  }
  if (type != WStype_BIN || !payload || !length) return;
  talkWsLastRxAt = millis();
  for (size_t i = 0; i < length; i++) {
    talkWsDownBuf[talkWsDownLen++] = payload[i];
    if (talkWsDownLen >= 83) {
      int16_t pcm[160];
      callTalkAdpcmDecodeFrame(talkWsDownBuf, pcm);
      if (callTalkActive) {
        streamWrite((const uint8_t *)pcm, 320);
        callTalkDownBytes += 320;
        callTalkDownFrames += 160;
      }
      talkWsDownLen = 0;
    }
  }
}

// netTask 内非阻塞分片收发：下行 GET 解 chunked 写 streamRing，上行 POST 发 callTalkUpRing。
static void callTalkNetService() {
  static WiFiClient down, up;
  static bool downOpen = false, downHdrPending = false, downHdrDone = false;
  static bool upOpen = false, upHdrPending = false;
  static uint32_t downHeaderSent = 0, downRetryAt = 0, downLastData = 0, downStallStreak = 0, downRetryGap = 800;
  static uint32_t upHeaderSent = 0, upRetryAt = 0, upLastSend = 0, upPaceAt = 0, upRetryGap = 800;
  static uint32_t upStatAt = 0, upSentStat = 0, upEagainStat = 0, upErrStat = 0;
  static String downHeader, upHeader, downHdr, upResp;
  static uint8_t chunkBuf[1024];
  static uint32_t chunkLeft = 0;
  static uint8_t chunkState = 0;   // 0=size, 1=data, 2=CRLF
  static String chunkSizeLine;
  static uint8_t downAdpcmBuf[83];   // 下行 83B ADPCM 帧重组
  static uint8_t downAdpcmLen = 0;
  static int16_t downPcmBuf[160];    // 解码后 320B PCM 写 streamRing
  static uint8_t upFrameBuf[1400];   // 单帧 chunked 上行缓冲（size+CRLF+332B ADPCM+CRLF）
  static uint16_t upFrameLen = 0, upFrameSent = 0;
  static int16_t upPcmBuf[320];      // 从上行环取出的 640B PCM（2 帧 ADPCM 源）
  static int32_t upAdpcmPred = 0, upAdpcmIdx = 0;
  static int16_t wsUpPcm[800];       // WS 上行单次最多 5 帧
  static uint8_t wsUpBuf[420];
  static uint32_t wsUpPaceAt = 0, wsUpLastSend = 0, wsUpSentStat = 0, wsUpEagainStat = 0, wsUpStatAt = 0;
  static uint32_t wsUpCredit10 = 0, wsUpTickAt = 0;   // 上行节拍按 1/10 字节累积，避免整拍截断丢额度
  static int32_t wsUpAdpcmPred = 0, wsUpAdpcmIdx = 0;

  auto parseHost = [&](String &hostname, uint16_t &port, String &prefix) -> bool {
    String base = serverBase;
    if (!base.startsWith("http://")) return false;
    base.remove(0, 7);
    int slash = base.indexOf('/');
    prefix = slash >= 0 ? base.substring(slash) : String();
    String host = slash >= 0 ? base.substring(0, slash) : base;
    while (prefix.endsWith("/")) prefix.remove(prefix.length() - 1);
    int colon = host.indexOf(':');
    port = colon >= 0 ? (uint16_t)host.substring(colon + 1).toInt() : 80;
    hostname = colon >= 0 ? host.substring(0, colon) : host;
    return port > 0;
  };
  auto closeDown = [&](const char *why) {
    if (downOpen) espEvent("[talk] down close %s frames=%u", why, (unsigned)callTalkDownFrames);
    down.stop();
    downOpen = downHdrPending = downHdrDone = false;
    downHeaderSent = 0; downHeader = ""; downHdr = "";
    chunkLeft = 0; chunkState = 0; chunkSizeLine = "";
    downAdpcmLen = 0;
    downRetryAt = millis() + downRetryGap;
    downRetryGap = downRetryGap < 2000 ? downRetryGap + 500 : 2500;
  };
  auto closeUp = [&](const char *why) {
    if (upOpen) espEvent("[talk] up close %s frames=%u", why, (unsigned)callTalkUpFrames);
    up.stop();
    upOpen = upHdrPending = false;
    upHeaderSent = 0; upHeader = ""; upResp = "";
    upFrameLen = upFrameSent = 0;
    upAdpcmPred = 0; upAdpcmIdx = 0;
    upPaceAt = 0;
    upRetryAt = millis() + upRetryGap;
    upRetryGap = upRetryGap < 2000 ? upRetryGap + 500 : 2500;
  };

  if (callTalkFailReason.length()) {
    String reason = callTalkFailReason;
    callTalkFailReason = "";
    postJson("/api/device/esp/talk/fail",
             "{\"deviceId\":\"" + deviceId + "\",\"token\":\"" + callTalkSeen
             + "\",\"reason\":\"" + reason + "\"}");
    return;
  }
  if (!callTalkActive) {
    if (downOpen) closeDown("inactive");
    if (upOpen) closeUp("inactive");
    if (talkWsStarted || talkWsConnected) {
      talkWsClient.disconnect();
      talkWsStarted = false;
      talkWsConnected = false;
    }
    talkWsDownLen = 0;
    return;
  }
  if (!netEnabled || WiFi.status() != WL_CONNECTED) {
    if (downOpen) closeDown("offline");
    if (upOpen) closeUp("offline");
    return;
  }
  String hostname, prefix;
  uint16_t port = 0;
  if (!parseHost(hostname, port, prefix)) {
    callTalkFailReason = "服务器地址非 HTTP";
    callTalkFinish("non-http");
    return;
  }
  IPAddress ip;
  bool ipOk = ip.fromString(hostname);

  // ---- oled-12.06：音频 WebSocket 优先；连接超时/中断自动回退 HTTP 双流 ----
  if (talkTransport != 2) {
    if (!talkWsStarted && millis() >= talkWsRetryAt) {
      talkWsClient.disconnect();
      talkWsClient.onEvent(talkWsEvent);
      talkWsClient.setReconnectInterval(0);
      String wsPath = "/api/device/esp/talk/audio?deviceId=" + deviceId
          + "&token=" + callTalkSeen + "&enc=adpcm";
      talkWsClient.begin(hostname.c_str(), port, wsPath.c_str());
      talkWsStarted = true;
      talkWsBeginAt = millis();
      talkWsLastRxAt = 0;
      talkWsDownLen = 0;
      wsUpPaceAt = 0; wsUpLastSend = 0; wsUpSentStat = wsUpEagainStat = 0; wsUpStatAt = 0;
      wsUpCredit10 = 0; wsUpTickAt = 0;
      wsUpAdpcmPred = 0; wsUpAdpcmIdx = 0;
    }
    if (talkWsStarted) {
      // oled-12.09：下行 20ms/帧（166B=2 个 ADPCM 帧）。talkWsClient.loop() 无数据时会阻塞
      // 等下一帧（锁步），有积压时则立即返回；这里把已到达的帧连续处理完，防止 netTask
      // 每轮只消费一帧、慢于服务端产出导致 TCP 积压 + streamRing 欠载（听不清/断续）。
      for (int guard = 0; guard < 24; guard++) {
        talkWsClient.loop();
        if (talkWsClient.bufferedData() <= 0) break;
      }
    }
    if (talkTransport == 1) {
      if (talkWsConnected) {
        const uint32_t nowWs = millis();
        if (!wsUpTickAt) { wsUpTickAt = nowWs; wsUpCredit10 = 0; }
        uint32_t dt = nowWs - wsUpTickAt;
        wsUpTickAt = nowWs;
        if (dt > 200) dt = 200;
        wsUpCredit10 += dt * 83;          // 8.3 B/ms，放大 10 倍按整数累积
        if (wsUpCredit10 > 8300) wsUpCredit10 = 8300;   // 最多补 100ms
        uint32_t maxFrames = wsUpCredit10 / 830;
        if (maxFrames > 5) maxFrames = 5;
        if (maxFrames) {
          uint32_t frames = 0;
          taskENTER_CRITICAL(&callTalkUpMux);
          uint32_t avail = callTalkUpHead - callTalkUpTail;
          if (avail > CALL_TALK_UP_CAP) callTalkUpTail = callTalkUpHead - CALL_TALK_UP_CAP;
          frames = callTalkUpHead - callTalkUpTail;
          if (frames) {
            frames = frames / 160;
            if (frames > maxFrames) frames = maxFrames;
            frames *= 160;
            const uint32_t idx = callTalkUpTail & (CALL_TALK_UP_CAP - 1);
            uint32_t first = CALL_TALK_UP_CAP - idx;
            if (first > frames) first = frames;
            if (callTalkUpRing) {
              memcpy(wsUpPcm, callTalkUpRing + idx, first * 2);
              if (frames > first) memcpy(wsUpPcm + first, callTalkUpRing, (frames - first) * 2);
            }
            callTalkUpTail += frames;
          }
          taskEXIT_CRITICAL(&callTalkUpMux);
          if (frames) {
            uint32_t pos = 0;
            for (uint32_t f = 0; f < frames; f += 160) {
              callTalkAdpcmEncodeFrame(wsUpPcm + f, wsUpBuf + pos, wsUpAdpcmPred, wsUpAdpcmIdx);
              pos += 83;
            }
            if (talkWsClient.sendBIN(wsUpBuf, pos)) {
              wsUpCredit10 -= (pos / 83) * 830;
              wsUpPaceAt = nowWs;
              wsUpLastSend = nowWs;
              wsUpSentStat += pos;
            } else {
              wsUpEagainStat++;
            }
          }
        }
        if (millis() - wsUpStatAt >= 5000) {
          wsUpStatAt = millis();
          espEvent("[talk] ws stat sent=%u eagain=%u heap=%u",
                   (unsigned)wsUpSentStat, (unsigned)wsUpEagainStat, (unsigned)ESP.getFreeHeap());
          wsUpSentStat = wsUpEagainStat = 0;
        }
        const uint32_t lastOk = wsUpLastSend ? wsUpLastSend : talkWsBeginAt;
        if (nowWs - lastOk > 2500) {
          espEvent("[talk] ws tx-stall -> http fallback");
          talkTransport = 2;
        } else if (talkWsLastRxAt && nowWs - talkWsLastRxAt > 2500) {
          espEvent("[talk] ws down-stall -> http fallback");
          talkTransport = 2;
        }
      }
      if (talkTransport == 1) return;
    }
    if (talkTransport == 0) {
      if (!talkWsConnected && talkWsStarted && millis() - talkWsBeginAt > 2500) {
        espEvent("[talk] ws connect timeout -> http fallback heap=%u", (unsigned)ESP.getFreeHeap());
        talkTransport = 2;
      } else return;
    }
    if (talkWsStarted || talkWsConnected) {
      talkWsClient.disconnect();
      talkWsStarted = false;
      talkWsConnected = false;
    }
    downRetryAt = 0; upRetryAt = 0; upPaceAt = 0;
    espEvent("[talk] http fallback heap=%u", (unsigned)ESP.getFreeHeap());
  }

  // ---- 下行 GET ----
  if (!downOpen && millis() >= downRetryAt) {
    down.setTimeout(100);
    if (!ipOk || !down.connect(ip, port, 100)) {
      espEvent("[talk] down connect FAIL host=%s port=%u", hostname.c_str(), (unsigned)port);
      downRetryAt = millis() + 1000;
    } else {
      downHeader = "GET " + prefix + "/api/device/esp/talk/down?deviceId=" + deviceId
          + "&token=" + callTalkSeen + "&enc=adpcm HTTP/1.1\r\nHost: " + hostname
          + "\r\nAccept: application/octet-stream\r\nConnection: close\r\n\r\n";
      downHeaderSent = 0;
      downHdrPending = true;
      downHdrDone = false;
      downOpen = true;
      downHdr = "";
      chunkLeft = 0; chunkState = 0; chunkSizeLine = "";
      downLastData = millis();
    }
  }
  if (downOpen && !downHdrDone) {
    if (downHdrPending) {
      const uint32_t sliceStart = micros();
      for (int k = 0; k < 8 && downHeaderSent < downHeader.length() && micros() - sliceStart < 3000; k++) {
        int n = lwip_send(down.fd(), (const void *)(downHeader.c_str() + downHeaderSent),
                          downHeader.length() - downHeaderSent, MSG_DONTWAIT);
        if (n > 0) downHeaderSent += n;
        else if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) { closeDown("hdr-send-err"); break; }
        else break;
      }
      if (downOpen && downHeaderSent >= downHeader.length()) downHdrPending = false;
    }
    if (downOpen && !downHdrPending) {
      for (int k = 0; k < 128 && down.available(); k++) {
        char c = (char)down.read();
        if (downHdr.length() < 600) downHdr += c;
        if (downHdr.endsWith("\r\n\r\n")) break;
      }
      if (downHdr.endsWith("\r\n\r\n")) {
        int code = 0;
        if (sscanf(downHdr.c_str(), "HTTP/1.%*d %d", &code) != 1 || code < 200 || code >= 300) {
          espEvent("[talk] down http=%d", code);
          // 403/404/410：服务端已结束/不存在该会话（上行中断、挂断或 token 失效）。
          // 必须结束通话并回收堆，否则 callTalkActive 长期为真，设备卡通话界面且无限重试 403。
          if (code == 403 || code == 404 || code == 410) { callTalkFinish("server-gone"); return; }
          closeDown("http-err");
        } else {
          downHdrDone = true;
          downLastData = millis();
          downStallStreak = 0;
          downRetryGap = 800;
          espEvent("[talk] down open code=%d heap=%u", code, (unsigned)ESP.getFreeHeap());
        }
      } else if (millis() - downLastData > 5000) closeDown("hdr-timeout");
    }
  }
  if (downOpen && downHdrDone) {
    int processed = 0;
    const uint32_t sliceStart = micros();
    while (down.available() && processed < 6144 && micros() - sliceStart < 4500) {
      if (chunkState == 0) {
        char c = (char)down.read();
        if (c == '\r') continue;
        if (c == '\n') {
          char *endp = nullptr;
          const char *lineStart = chunkSizeLine.c_str();
          long n = strtol(lineStart, &endp, 16);
          bool bad = (n <= 0 || endp == lineStart);
          bool eof = (n == 0 && endp != lineStart);
          chunkSizeLine = "";
          // 服务端在挂断/后台结束时正常结束 chunked 下行（0\r\n\r\n）：立刻收尾，
          // 绝不能拿旧 token 无限重连（否则后续新拨打会因设备忙碌被拒）。
          if (eof) { callTalkFinish("hangup"); break; }
          if (bad) { closeDown("down-eof"); break; }
          chunkLeft = (uint32_t)n;
          chunkState = 1;
        } else if (chunkSizeLine.length() < 16) chunkSizeLine += c;
        else { closeDown("chunk-size"); break; }
      } else if (chunkState == 1) {
        int want = chunkLeft < sizeof(chunkBuf) ? (int)chunkLeft : (int)sizeof(chunkBuf);
        int n = down.read(chunkBuf, want);
        if (n <= 0) break;
        // oled-11.00：下行 83B/10ms ADPCM 帧，收满一帧解成 320B PCM 写 streamRing。
        for (int q = 0; q < n; q++) {
          downAdpcmBuf[downAdpcmLen++] = chunkBuf[q];
          if (downAdpcmLen >= 83) {
            callTalkAdpcmDecodeFrame(downAdpcmBuf, downPcmBuf);
            streamWrite((const uint8_t *)downPcmBuf, 320);
            downAdpcmLen = 0;
            callTalkDownBytes += 320;
            callTalkDownFrames += 160;
          }
        }
        processed += n;
        chunkLeft -= n;
        downLastData = millis();
        if (chunkLeft == 0) chunkState = 2;
      } else {
        char c = (char)down.read();
        if (c == '\n') chunkState = 0;
      }
    }
    // oled-10.04：1.5s 无下行数据即判定链路黑洞，同时重建上行+下行（两条 TCP
    // 可能只有一条假死，只重连下行会让上行继续往死连接写）。连续 8 次仍无数据
    // 才判定真断线。服务端不再主动 destroy，避免双向重连竞态。
    if (downOpen && millis() - downLastData > 1500) {
      if (++downStallStreak >= 8) callTalkFinish("down-stalled");
      else {
        espEvent("[talk] down stall streak=%u", (unsigned)downStallStreak);
        closeDown("down-stall");
        closeUp("down-stall");
      }
    }
  }

  // ---- 上行 POST（chunked）----
  if (!upOpen && millis() >= upRetryAt) {
    up.setTimeout(100);
    if (!ipOk || !up.connect(ip, port, 100)) {
      espEvent("[talk] up connect FAIL host=%s port=%u", hostname.c_str(), (unsigned)port);
      upRetryAt = millis() + upRetryGap;
    } else {
      upHeader = "POST " + prefix + "/api/device/esp/talk/up?deviceId=" + deviceId
          + "&token=" + callTalkSeen + "&enc=adpcm HTTP/1.1\r\nHost: " + hostname
          + "\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n"
          + "Connection: close\r\n\r\n";
      upHeaderSent = 0;
      upHdrPending = true;
      upOpen = true;
      upResp = "";
      upLastSend = millis();
      upPaceAt = millis();
    }
  }
  if (upOpen && upHdrPending) {
    const uint32_t sliceStart = micros();
    for (int k = 0; k < 8 && upHeaderSent < upHeader.length() && micros() - sliceStart < 3000; k++) {
      int n = lwip_send(up.fd(), (const void *)(upHeader.c_str() + upHeaderSent),
                        upHeader.length() - upHeaderSent, MSG_DONTWAIT);
      if (n > 0) upHeaderSent += n;
      else if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) { closeUp("hdr-send-err"); break; }
      else break;
    }
    if (upOpen && upHeaderSent >= upHeader.length()) {
      upHdrPending = false;
      upRetryGap = 800;
      espEvent("[talk] up open heap=%u", (unsigned)ESP.getFreeHeap());
    }
  }
  if (upOpen && !upHdrPending) {
    // oled-11.00：上行改 16k/4bit ADPCM = 8.3B/ms（83B/10ms），节拍预算按 20ms 匀速发送，
    // 每个 HTTP chunk 打包 1~2 帧（166B=20ms PCM），杜绝 6KB 突发与 TCP 零窗口。
    const uint32_t paceNow = millis();
    uint32_t budget = upPaceAt ? (paceNow - upPaceAt) * 83 / 10 : 166;
    if (budget > 830) budget = 830;
    if (budget >= 1) upPaceAt = paceNow;
    else budget = 0;
    uint32_t sentBytes = 0;
    const uint32_t sliceStart = micros();
    for (int k = 0; k < 12 && sentBytes < budget && micros() - sliceStart < 4500; k++) {
      if (!upFrameLen) {
        // oled-10.00：与 core1 生产者同锁访问上行环，head/tail 与帧内容在同一临界区保持一致。
        uint32_t frames = 0;
        taskENTER_CRITICAL(&callTalkUpMux);
        uint32_t avail = callTalkUpHead - callTalkUpTail;
        if (avail > CALL_TALK_UP_CAP) callTalkUpTail = callTalkUpHead - CALL_TALK_UP_CAP;
        frames = callTalkUpHead - callTalkUpTail;
        if (frames) {
          uint32_t maxChunks = (budget - sentBytes) / 166;
          if (maxChunks < 1) { taskEXIT_CRITICAL(&callTalkUpMux); break; }
          if (maxChunks > 5) maxChunks = 5;   // 允许追最多 100ms 欠账，避免 netTask 抖动让上行环长期接近满
          if (frames > maxChunks * 320) frames = maxChunks * 320;
          frames -= frames % 160;   // 按 160 帧（1 个 ADPCM 帧）对齐，杜绝消费未发送的 PCM
          if (!frames) { taskEXIT_CRITICAL(&callTalkUpMux); break; }
          const uint32_t idx = callTalkUpTail & (CALL_TALK_UP_CAP - 1);
          uint32_t first = CALL_TALK_UP_CAP - idx;
          if (first > frames) first = frames;
          if (callTalkUpRing) {
            memcpy(upPcmBuf, callTalkUpRing + idx, first * 2);
            if (frames > first) memcpy(upPcmBuf + first, callTalkUpRing, (frames - first) * 2);
          }
          callTalkUpTail += frames;
        }
        taskEXIT_CRITICAL(&callTalkUpMux);
        if (!frames) break;
        uint32_t pos = (uint32_t)snprintf((char *)upFrameBuf, 12, "%x\r\n",
                                          (unsigned)(frames / 160 * 83));
        for (uint32_t f = 0; f < frames; f += 160) {
          callTalkAdpcmEncodeFrame(upPcmBuf + f, upFrameBuf + pos, upAdpcmPred, upAdpcmIdx);
          pos += 83;
        }
        upFrameBuf[pos] = '\r';
        upFrameBuf[pos + 1] = '\n';
        upFrameLen = (uint16_t)(pos + 2);
        upFrameSent = 0;
      }
      // 整帧缓冲持续发送，short write 留到下一轮 netTask，绝不重发已发部分破坏 chunk 流。
      int n = lwip_send(up.fd(), upFrameBuf + upFrameSent, upFrameLen - upFrameSent, MSG_DONTWAIT);
      if (n > 0) {
        upFrameSent += n;
        sentBytes += n;
        upSentStat += n;
        upLastSend = millis();
        if (upFrameSent >= upFrameLen) upFrameLen = upFrameSent = 0;
      } else {
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) upEagainStat++;
        else if (n < 0) { upErrStat++; if (errno != EINTR) closeUp("send-err"); }
        break;
      }
    }
    if (millis() - upStatAt >= 5000) {
      upStatAt = millis();
      espEvent("[talk] up stat head=%u tail=%u sent=%u eagain=%u err=%u len=%u heap=%u",
               (unsigned)callTalkUpHead, (unsigned)callTalkUpTail,
               (unsigned)upSentStat, (unsigned)upEagainStat, (unsigned)upErrStat,
               (unsigned)upFrameLen, (unsigned)ESP.getFreeHeap());
      upSentStat = upEagainStat = upErrStat = 0;
    }
    for (int n = 0; n < 64 && up.available(); n++) {
      char c = (char)up.read();
      if (upResp.length() < 100) upResp += c;
    }
    if (upResp.length() >= 12 && (upResp.startsWith("HTTP/1.1 4") || upResp.startsWith("HTTP/1.1 5"))) {
      espEvent("[talk] up rejected %.40s", upResp.c_str());
      callTalkFinish("up-rejected");
      return;
    }
    // oled-10.05：上行 TCP 零窗口（lwip_send 持续 EAGAIN）时 lwIP 发送缓冲填满，
    // 上行环很快挤满、服务端 realUpBytes=0 只能补静音，15s 后被判上行中断挂断。
    // 2.5s 无成功发送即主动重建上行（不影响正常下行），服务端 5s 宽限可接住重连。
    if (upOpen && millis() - upLastSend > 2500) {
      espEvent("[talk] up tx-stall eagain=%u", (unsigned)upEagainStat);
      closeUp("up-tx-stall");
    }
  }
}

void netTask(void *) {
  uint32_t lastHeartbeat = 0;
  uint32_t lastFwCheck = 0;
  uint32_t lastSpeechPoll = 0;
  bool pendingRegister = false;
  uint32_t pirRetryAt = 0;
  static const uint32_t FW_CHECK_MS = 5UL * 60UL * 1000UL;  // OTA 检查 5 分钟一次
  for (;;) {
    beatNet++;   // Guard 拍子：netTask 活着（哪怕一直重连失败）就一直涨
    // oled-12.05：OTA 独占网络模式——下载期间暂停控制 WS、心跳、轮询、日志与转发，
    // 避免与升级连接抢带宽/堆。控制 WS 由 wsTask 按 otaInProgress 暂停；失败后自动恢复。
    if (otaInProgress) {
      vTaskDelay(pdMS_TO_TICKS(50));
      continue;
    }
    // oled-12.07：控制 WS 连上后立刻补一次注册+心跳（首连无需等 20s 周期）。
    if (wsJustConnected) {
      wsJustConnected = false;
      lastHeartbeat = 0;
      pendingRegister = true;
    }
    // 主机：先把从机排队的请求转发完，再做自己的心跳/拉页面。
    processRelayRequests();
    // 功放请求：处理主循环投递的下载/回报（列表播放、预取、speech done）。
    // netTask 只做 HTTP，不碰 I2S；播放由主循环分块写。
    serviceAmpRequests();
    aiSubtitleNet();
    kwsDiagNetService();
    // oled-12.11：按设备独立铃声下载（事件只带 URL，HTTP 在 netTask 做）
    if (callRingDownloadPending) {
      portENTER_CRITICAL(&callEvMux);
      char url[256] = {0};
      strncpy(url, callRingDownloadUrl, sizeof(url) - 1);
      callRingDownloadPending = false;
      portEXIT_CRITICAL(&callEvMux);
      if (callRingWav) { free(callRingWav); callRingWav = nullptr; }
      callRingWavLen = 0;
      int len = 0;
      uint8_t *wav = url[0] ? ampDownload(String(url), &len) : nullptr;
      if (wav && len > 44) { callRingWav = wav; callRingWavLen = (size_t)len; }
      callRingDownloadDone = true;
      espEvent("[call] ring download %s len=%d", wav ? "ok" : "fail", len);
    }
    // oled-12.11：来电页 / 拨号页配置（特殊页），通话态强制刷新
    int spIdx = callMode == CALL_INCOMING ? 0 : (callMode == CALL_DIAL ? 1 : -1);
    if (spIdx >= 0 && millis() - callSp[spIdx].fetchedAt >= 1500) {
      NetSnapshot spSnap;
      if (fetchActionsInto(0, spSnap, spIdx == 0 ? "incoming" : "dial")) {
        CallSpecialPage &sp = callSp[spIdx];
        sp.bar = spSnap.statusBar;
        sp.time = spSnap.time;
        sp.rowCount = spSnap.rowCount;
        for (int i = 0; i < 4; i++) sp.rows[i] = spSnap.rows[i];
        for (int i = 0; i <= MAX_BTN; i++) {
          sp.action[i] = spSnap.action[i];
          sp.name[i] = spSnap.name[i];
        }
        sp.valid = true;
        sp.fetchedAt = millis();
      } else {
        callSp[spIdx].fetchedAt = millis() + 1000;
      }
    }
    // oled-12.07：控制 WS 由独立 wsTask 驱动；netTask 只消费事件队列。
    controlWsConsumeEvent();
    callTestNetService();   // oled-9.79：回声消除测试双轨 WAV 非阻塞分片回传
    callTalkNetService();   // oled-9.90：全双工对讲下行/上行 PCM 非阻塞分片收发
    // oled-7.60 事件日志：定量(>=12条)或定时(60s)上报，成功后清空；
    // 从机休眠期间攒在 PSRAM 环形缓冲，唤醒后 netTask 恢复即随心跳上报。
    if (netEnabled && WiFi.status() == WL_CONNECTED && !otaInProgress && !callTalkActive) {
      uint8_t pending = espLogPending();
      if (pending >= ESP_LOG_SEND_N ||
          (pending && millis() - espLogLastSend >= ESP_LOG_SEND_MS)) {
        flushEspLog();
      }
    }
    // 语音播放：独立于 60 秒心跳，每 5 秒问一次，点播延迟更短。
    if (millis() - lastSpeechPoll >= AMP_POLL_MS) {
      lastSpeechPoll = millis();
      if (netEnabled && !callTalkActive && !callMode) pollSpeechPlayback();
    }
    if (speechPollNow) {
      // oled-9.10：主循环已暂停音乐/腾出通道，立刻重取语音任务，不用等 8s 轮询
      speechPollNow = false;
      if (netEnabled && !callTalkActive && !callMode) pollSpeechPlayback();
    }
    // oled-12.07：AI 应答由控制 WS ai_reply 事件直推（见 controlWsConsumeEvent），
    // 已彻底移除 /ai-reply/pending 的 500ms 轮询；断线期间的事件靠重连 resume 补发。
    // Music control is polled even during music playback, so stop/next can interrupt.
    static uint32_t lastMusicPoll = 0;
    const bool musicWake = musicWakeNow;
    musicWakeNow = false;
    if (netEnabled && !otaInProgress && !recBusy && !aiPendingUntil && !deviceId.isEmpty()
        && WiFi.status() == WL_CONNECTED && !callTalkActive && !callMode
        && (musicWake || millis() - lastMusicPoll >= 1200)) {
      lastMusicPoll = millis();
      String musicBody;
      // oled-9.72 闭环字幕对齐：把环形缓冲里「已收到、还没播」的时长报给服务端，
      // 服务端据此把字幕贴到设备真实播放位置（不再靠一次性提前量猜）。
      // oled-9.73：环形缓冲存的是解码后的 PCM（streamRate × 声道 × 2 字节/样本），
      // 不是 MP3 字节——按 12 字节/毫秒算会把缓冲放大约 7 倍，字幕反而更落后。
      String bufQ = "";
      const uint32_t bytesPerSec = streamRate * (uint32_t)streamCh * 2;
      if (musicIsRadio && streamActive && streamRing && bytesPerSec >= 1000) {
        uint32_t used = streamHead - streamTail;
        bufQ = "&bufms=" + String(used / (bytesPerSec / 1000));
      } else if (musicOwnsAmp && !musicIsRadio) {
        // oled-9.78：音乐播放上报已写入 I2S 的真实位置，服务端按 LRC 时间戳查当前句。
        bufQ = "&mpos=" + String((unsigned long)musicPosMs());
      }
      // oled-9.74：head=1 请求服务端按后台整行模板下发电台标题行；
      // oled-9.78：音乐有歌词时也下发 head|歌名 + sub|歌词页。
      if (getText("/api/device/esp/music/pending?inbox=1&schedule=1&sub=1&head=1&deviceId=" + deviceId + bufQ, musicBody)) {
        // oled-talk：手机经 HTTPS 远程提问时，后端在此响应搭车 wake|<sid>。
        // 只置标志交给主循环处理（netTask 不碰 NVS/绘制）；不写音乐邮箱，不当音乐命令。
        if (musicBody.startsWith("wake|")) {
          String sidStr = musicBody.substring(5);
          sidStr.trim();
          uint32_t wSid = (uint32_t)strtoul(sidStr.c_str(), NULL, 10);
          talkWakeSid = wSid;
          talkWakeHit = true;
          espEvent("[talk-wake] got wake sid=%u", (unsigned)wSid);
        } else {
          portENTER_CRITICAL(&musicMailboxMux);
          if (musicBody.length() > 24 && musicBody.length() < sizeof(musicMailbox)) {
            musicBody.toCharArray(musicMailbox, sizeof(musicMailbox));
            musicPendingHit = true;
          } else {
            // oled-9.10：服务端返回空（如用户暂停停稳后）必须清掉旧邮箱，
            // 否则主循环可能拿上一条 resume 旧指令重复执行。
            musicMailbox[0] = 0;
            musicPendingHit = false;
          }
          portEXIT_CRITICAL(&musicMailboxMux);
        }
      }
    }
    // 到点刷新：翻页是立即，按键动作后延迟 ~0.7 秒等 HA 状态机更新。
    // 用有符号差值比较，millis() 回绕也不会漏触发。
    bool refresh = netRefreshAt != 0 && (int32_t)(millis() - netRefreshAt) >= 0;
    bool heartbeatDue = millis() - lastHeartbeat >= REPORT_MS;
    // 人体感应跳变：不等心跳立刻上报一次；失败 5 秒后重试。
    bool pirDue = pirReportPending && (int32_t)(millis() - pirRetryAt) >= 0;
    if (netEnabled && WiFi.status() == WL_CONNECTED && (refresh || heartbeatDue || pirDue)) {
      // 先清排队标志，避免主循环在这轮请求期间重复排队同一页。
      if (refresh) netRefreshAt = 0;
      netBusy = true;
      int page = netPage;
      // 心跳按 60 秒节奏上报；翻页/按键后的即时刷新只拉页面，
      // 省掉穿透链路上每个请求几百毫秒的往返，状态显示更快。
      if (heartbeatDue || pirDue) {
        if (pendingRegister) { pendingRegister = false; reportToServer(true); }
        else reportToServer(false);
        // oled-7.67：心跳成败计入连续失败数。路由器断电后 WiFi.status() 可能
        // 一直停在 WL_CONNECTED（假连接），只有后台回包才能证伪。
        if (srvOk) { hbFailStreak = 0; sceneHeartbeatOk(); }
        // oled-7.69：播放/流下载/录音中心跳超时不计入假连接——这些场景 WiFi 负载高，
        // 心跳本就容易超时；累加到 3 会在播放中触发 disconnect 掐断下载（实测播一半断）。
        // 成功后仍清零。用 streamActive || ampBusy() 覆盖「请求已入队但流未启动」的窗口。
        else if (!streamActive && !ampBusy() && hbFailStreak < 255) hbFailStreak++;
        // 心跳响应同时带回最新版本和远程更新标记：一次往返完成状态上报与版本检查。
        if (heartbeatDue) {
          handleServerVars();
          checkRemoteConfig();   // 远程配置有更新就拉取并重启
          queueOtaIfNeeded();
        }
        // 只有「到点的 60 秒心跳」才顺延计时。感应跳变的即时上报不算心跳，
        // 否则 PIR 抖动时每几秒报一次，60 秒的心跳（也是唯一的定时拉页面时机）
        // 会被无限顺延，屏幕内容就再也不会自动刷新。
        if (heartbeatDue) lastHeartbeat = millis();
        if (srvOk) pirReportPending = false;
        else if (pirDue) pirRetryAt = millis() + 5000;
      }
      NetSnapshot snap;
      // 屏灭期间只保心跳（后台在线判定 90 秒），不拉页面：
      // 感应到人时 wakeScreen() 会排队一次立即刷新，醒来后内容照样是最新的。
      // 单纯上报感应状态时也不必拉页面。
      if (!screenOff && (refresh || heartbeatDue) && !callTalkActive && !callMode) snap.valid = fetchActionsInto(page, snap);
      // 固件版本检查不影响显示，按 5 分钟自己走，不搭每次刷新的便车。
      if (millis() - lastFwCheck >= FW_CHECK_MS) {
        snap.fwKnown = readFirmwareInto(snap);
        lastFwCheck = millis();
      }
      if (snap.valid || snap.fwKnown) publishSnapshot(snap);
      netBusy = false;
    }
    // oled-12.09：对讲期间 4ms（原 20ms 与下行 20ms 帧间隔持平，加上每轮其它耗时会让
    // 设备消费慢于服务端产出，TCP 积压、streamRing 欠载 13% 断音）；4ms 下 loop() 阻塞
    // 等待下一帧保持锁步，积压时每轮立即返回快速追赶。平时仍 200ms 省电。
    vTaskDelay(pdMS_TO_TICKS(callTalkActive ? 4 : (callMode || callRingDownloadPending ? 50 : 200)));
  }
}

// 跑马灯节拍（E3）：只在屏上真有超长行被滚动时才重绘，避免整屏高频刷新拖慢
// I2C / 心跳 / 按键轮询。相位 = 时间 × 15px/s × 各行倍率（浮点，慢速行不被截断）。
// 7.92：滚动中按 ~17fps（60ms）走，24~48px/s 时每帧 1.5~3px，看不出台阶；
// 静止页仍然是 100ms 的判定节拍，代价几乎为零。
void tickMarquee() {
  if (!oledOk || screenOff) return;
  if (recPhase != REC_IDLE) return;           // 录音会话屏由 serviceRecSession 刷新
  static uint32_t lastTickMs = 0;
  uint32_t now = millis();
  // oled-9.24 配对码覆盖屏独占：scrScrollRows 反映的是普通页，这里单独推进底部提示行。
  // 秒数每秒变化会重画，但相位推进仍走本分支，保证长文字持续滚动。
  if (talkCodeUntil > now) {
    if (now - lastTickMs < 60) return;
    uint32_t dt = now - lastTickMs;
    lastTickMs = now;
    if (now - talkCodeFootAt >= MARQUEE_HOLD_MS) {
      talkCodeFootPhase += 15.0f * dt / 1000.0f * 1.6f; // 底行用最快档，长提示滚得顺
    }
    drawTalkCode();
    return;
  }
  uint32_t interval = scrScrollRows ? 60 : 100;   // 有滚动才提帧率
  if (now - lastTickMs < interval) return;
  uint32_t dt = now - lastTickMs;
  lastTickMs = now;
  if (toastUntil && now < toastUntil) return; // 按键反馈占屏期间不滚
  // 只看上一次真正画到屏上的行是否超宽（drawScreen 回填 scrScrollRows）。
  // 旧写法按 scr*（服务端页面缓存）判断，智能应答屏的正文根本不在 scr* 里，
  // 会出现「屏上是长句却不滚 / 屏上短句却在空转推进相位」两种误判。
  if (!scrScrollRows) return;
  float base = 15.0f * dt / 1000.0f;          // 基准 15px/s
  float *ph[4] = { &phaseTitle, &phaseMain, &phaseSub, &phaseKeys };
  uint8_t moved = 0;
  for (int i = 0; i < 4; i++) {
    if (!(scrScrollRows & (uint8_t)(1u << i))) continue;
    // 换词后先在行首停 MARQUEE_HOLD_MS：开头的字不会一上来就被推走。
    if (now - rowPhaseAt[i] < MARQUEE_HOLD_MS) continue;
    *ph[i] += base * rowSpeed(i);
    moved |= (uint8_t)(1u << i);
  }
  if (!moved) return;                          // 全在停顿窗口里，省一次整屏重绘
  drawMain();                                  // 用新相位重绘
}

void showConnected() {
  String ip = WiFi.localIP().toString();
  Serial.printf("WiFi connected: ssid=%s ip=%s rssi=%d\n", WiFi.SSID().c_str(), ip.c_str(), WiFi.RSSI());
  Serial.printf("web config: http://%s/\n", ip.c_str());
  gApMode = false;
  if (!serverStarted) setupServer();  // 局域网内也能打开配置页

  buildDeviceId();
  initRelay();
  reportToServer(true);
  handleServerVars();      // 注册响应里也可能带最新版本和远程更新标记
  checkRemoteConfig();     // 后台改了设备配置就拉取并应用（会重启）
  queueOtaIfNeeded();
  // 注册完成后交给后台任务：首次拉取 + 之后每 REPORT_MS 一次心跳/配置。
  netEnabled = true;
  netPage = currentPage;
  netRefreshAt = millis();

  drawMain();
}

/* ---------------- 配网页面 ---------------- */

String pageCss() {
  String c;
  c += "body{font-family:-apple-system,sans-serif;margin:0;padding:24px;background:#f5f6f8;color:#222}";
  c += ".card{max-width:460px;margin:0 auto;background:#fff;border-radius:12px;padding:20px;box-shadow:0 2px 12px rgba(0,0,0,.08)}";
  c += "h2{margin:0 0 16px;font-size:20px}h3{margin:18px 0 8px;font-size:15px}";
  c += "label{display:block;font-size:13px;color:#666;margin:12px 0 6px}";
  c += "input{width:100%;box-sizing:border-box;padding:10px;font-size:15px;border:1px solid #ccd;border-radius:8px}";
  c += "button{width:100%;margin-top:18px;padding:12px;font-size:16px;border:0;border-radius:8px;background:#2f6fed;color:#fff}";
  c += "button.mini{width:auto;margin:0;padding:6px 12px;font-size:13px;background:#eef4ff;color:#2f6fed}";
  c += ".tip{font-size:12px;color:#888;margin-top:14px;line-height:1.5}";
  c += ".st{font-size:13px;background:#eef4ff;color:#2f6fed;padding:10px;border-radius:8px;margin-bottom:6px}";
  c += ".err{background:#fdecec;color:#c0392b}";
  c += ".nav{display:flex;gap:8px;margin-bottom:14px}";
  c += ".nav a{padding:6px 12px;border-radius:8px;background:#eef4ff;color:#2f6fed;text-decoration:none;font-size:14px}";
  c += ".nav a.on{background:#2f6fed;color:#fff}";
  c += "table{width:100%;border-collapse:collapse;font-size:13px}";
  c += "th,td{text-align:left;padding:8px 4px;border-bottom:1px solid #eee;vertical-align:middle}";
  c += "th{color:#999;font-weight:500}.mono{font-family:ui-monospace,monospace;font-size:12px;color:#666}";
  c += ".empty{font-size:13px;color:#999;padding:10px 0}";
  c += ".chk{display:flex;align-items:center;gap:8px;font-size:13px;color:#333;margin:12px 0}";
  c += ".chk input{width:auto;margin:0}";
  return c;
}

String pageHead(const String &title) {
  String h;
  h += "<!DOCTYPE html><html><head><meta charset='utf-8'>";
  h += "<meta name='viewport' content='width=device-width,initial-scale=1'>";
  h += "<title>";
  h += title;
  h += "</title><style>";
  h += pageCss();
  h += "</style></head>";
  return h;
}

String pageNav(const char *active) {
  String n = "<div class='nav'>";
  n += String("<a href='/'") + (strcmp(active, "wifi") == 0 ? " class='on'" : "") + ">WiFi</a>";
  n += String("<a href='/settings'") + (strcmp(active, "settings") == 0 ? " class='on'" : "") + ">设置</a>";
  n += "</div>";
  return n;
}

String pageHtml(bool apMode) {
  String opts;
  if (apMode) {
    int n = WiFi.scanNetworks();
    for (int i = 0; i < n; i++) {
      opts += "<option value=\"" + WiFi.SSID(i) + "\">" + WiFi.SSID(i) + " (" + WiFi.RSSI(i) + "dBm)</option>";
    }
  }

  String status;
  if (apMode) {
    status = "当前为配网热点模式，请填写要连接的路由器 WiFi";
  } else {
    status = "已连接 " + WiFi.SSID() + "，IP " + WiFi.localIP().toString() +
             "，信号 " + String(WiFi.RSSI()) + " dBm";
  }

  String h = pageHead("WiFi 设置");
  h += "<body><div class='card'>";
  h += pageNav("wifi");
  h += "<h2>屏幕 WiFi 设置</h2><div class='st'>" + status + "</div>";
  h += "<form method='POST' action='/save'>";
  h += "<label>WiFi 名称（2.4G）</label><input name='ssid' list='nets' value='" + ssid + "' required>";
  h += "<datalist id='nets'>" + opts + "</datalist>";
  h += "<label>WiFi 密码</label><input name='pass' type='password' placeholder='留空表示不修改'>";
  h += "<button type='submit'>保存并连接</button></form>";
  h += "<div class='tip'>保存后设备会自动重启并连接。若连接失败会重新开启热点，可再次配置。</div>";
  h += "</div></body></html>";
  return h;
}

/** 设置页：控制端地址 + 从服务端拉到的已放行控制项（含网页测试按钮）。 */
String pageSettings(const String &listText, const String &err) {
  String h = pageHead("屏幕设置");
  h += "<body><div class='card'>";
  h += pageNav("settings");
  h += "<h2>屏幕设置</h2>";
  h += String("<div class='st'>设备 id：") + deviceId + "</div>";

  h += "<form method='POST' action='/settings/save'>";
  h += "<label>控制端地址（上报 / 读取控制项）</label>";
  h += String("<input name='base' value='") + serverBase + "' placeholder='" + DEFAULT_SERVER_BASE + "'>";
  h += "<button type='submit'>保存并重启</button></form>";
  h += String("<div class='tip'>默认 ") + DEFAULT_SERVER_BASE +
       "；换域名或换服务端时在这里改，不用重新烧录。留空保存恢复默认。</div>";

  // 主从角色：芯片型号决定 OTA 轨道，角色只决定通信方式（从机经主机访问服务端）。
  h += "<h3>主从角色</h3>";
  h += "<form method='POST' action='/settings/role'>";
  h += "<label>本机角色</label><select name='role'>";
  h += String("<option value='master'") + (deviceRole == "master" ? " selected" : "") + ">主机（常供电，保持在线）</option>";
  h += String("<option value='slave'") + (deviceRole == "slave" ? " selected" : "") + ">从机（经主机访问服务端）</option>";
  h += "</select>";
  h += "<label>所属主机 MAC（从机填写，主机可留空）</label>";
  h += String("<input name='master' value='") + masterMac + "' placeholder='AA:BB:CC:DD:EE:FF'>";
  h += "<button type='submit'>保存角色并重启</button></form>";
  h += String("<div class='tip'>当前芯片：") + String(CHIP_MODEL) +
       "（固件轨道 " + String(CHIP_TAG) +
       "）。主机切从机前请先确认其下属从机已解绑；从机切主机会自动解除原绑定。</div>";

  // 电池与休眠：仅 C6 从机生效。S3 为市电常供，不显示这项。
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  h += "<h3>电池与休眠</h3>";
  h += "<form method='POST' action='/settings/power'>";
  h += String("<label>空闲休眠秒数（0 = 不休眠）</label><input name='sleep' type='number' min='0' max='3600' value='") + sleepSeconds + "'>";
  h += String("<label>电池检测 GPIO（-1 = 未接，C6 仅 0~6 可用）</label><input name='batpin' type='number' min='-1' max='6' value='") + batPin + "'>";
  h += String("<label>分压比（电池电压 = 引脚电压 × 该值）</label><input name='batdiv' type='number' min='1' max='10' value='") + batDiv + "'>";
  h += "<button type='submit'>保存并重启</button></form>";
  h += "<div class='tip'>休眠时关屏关 WiFi，按已配置按键（低电平）唤醒；唤醒后重新联网并经主机注册。"
       "人体感应只在本机清醒时生效，休眠期间不唤醒。分压点请勿直接接电池，需加分压电阻。</div>";
#endif

  h += "<h3>可控设备</h3>";
  if (err.length()) {
    h += String("<div class='st err'>") + err + "</div>";
  } else if (listText.length() == 0) {
    h += "<div class='empty'>服务端第 1 页还没有按键。请到 pscreen_server 管理页「ESP 设备分类」里添加页面和按键。</div>";
  } else {
    h += "<table><tr><th>槽位</th><th>板上 GPIO</th><th>名称 / 实体</th><th>动作</th><th></th></tr>";
    int start = 0;
    while (start < (int)listText.length()) {
      int end = listText.indexOf('\n', start);
      if (end < 0) end = listText.length();
      String line = listText.substring(start, end);
      line.trim();
      start = end + 1;
      if (line.length() == 0) continue;
      // 当前页按键：slot|名称|名称|entityId|action|id（第 2 段兼容旧格式）
      String btn = fieldAt(line, 0);
      String label = fieldAt(line, 1);
      String name = fieldAt(line, 2);
      String entity = fieldAt(line, 3);
      String act = fieldAt(line, 4);
      String id = fieldAt(line, 5);
      if (btn.length() == 0) continue;
      String actLabel = act == "toggle" ? "切换" : act == "turn_on" ? "开" : act == "turn_off" ? "关" : "执行";
      String shownName = name.length() ? name : label;
      // 板上 GPIO：来自下方「物理按键槽位」的槽位→引脚映射。
      // 槽位 0 = 仅网页；槽位超出已启用数量 / 引脚为 -1 时显示未映射。
      int slotNo = btn.toInt();
      String pinText = "—";
      if (slotNo >= 1) {
        if (slotNo <= btnCount && btnPins[slotNo - 1] >= 0) {
          pinText = "GPIO" + String(btnPins[slotNo - 1]);
        } else {
          pinText = "未映射";
        }
      }
      h += String("<tr><td>") + (btn == "0" ? String("-") : btn) + "</td>";
      h += "<td>" + pinText + "</td>";
      h += "<td>" + shownName + "<div class='mono'>" + entity + "</div></td>";
      h += String("<td>") + actLabel + "</td>";
      h += "<td><form method='POST' action='/settings/press' style='margin:0'>";
      if (btn == "0") {
        h += String("<input type='hidden' name='actionId' value='") + id + "'>";
      } else {
        h += String("<input type='hidden' name='slot' value='") + btn + "'>";
      }
      h += "<button class='mini' type='submit'>测试</button></form></td></tr>";
    }
    h += "</table>";
    h += "<div class='tip'>「板上 GPIO」来自下方「物理按键槽位」的映射：槽位可增删、"
         "GPIO 可改，保存后重启生效；槽位 0 表示只允许在网页里点。</div>";
  }

  // 物理按键槽位：槽位号 = 行号，与后台页面里的「槽位」一一对应。
  // GPIO 留空 / -1 = 该槽位停用；保存后重启生效。
  h += "<h3>物理按键槽位</h3>";
  h += "<div class='tip'>槽位号要和后台页面里的「槽位」一致。GPIO 留空或填 -1 表示停用；"
       "保存后设备重启生效。用杜邦线把 GPIO 与 GND 短接即触发。</div>";
  h += "<form method='POST' action='/settings/buttons'>";
  h += "<table><tr><th>槽位</th><th>GPIO</th></tr>";
  for (int i = 0; i < MAX_BTN; i++) {
    h += "<tr><td>" + String(i + 1) + "</td><td>";
    h += "<input class='pin' name='p" + String(i + 1) + "' inputmode='numeric' value='"
         + String(btnPins[i] >= 0 ? btnPins[i] : -1) + "'></td></tr>";
  }
  h += "</table>";
  h += "<div class='tip' style='margin-top:12px'>人体感应：VCC→<b>3V3</b>，GND→GND，OUT→下面填的 GPIO。<br>"
       "有人时 OUT 输出高电平，屏幕立即亮起；人持续在就一直亮，人离开后按后台设置的秒数熄屏。</div>";
  h += "<label>人体感应 OUT GPIO（-1 = 未接，屏幕常亮）</label>";
  h += "<input name='pir' inputmode='numeric' value='" + String(pirPin) + "'>";
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  h += "<div class='tip'>省电考虑：C6 只有 <b>GPIO0~7</b> 能唤醒深睡，接在 8 以上的引脚"
       "只能在本机已醒时起作用，睡着时按人体感应不会亮屏。</div>";
#endif
  // oled-5.5：联网键——按下连 AP 进后台并推迟休眠 5 分钟，不执行该槽位的动作。
  // 普通键只开射频走主机中继，所以进后台需要这颗专用键。
  h += "<label>联网键（按下连 WiFi 进后台，不执行动作；不启用时所有按键都连 WiFi）</label>";
  h += "<select name='netslot'>";
  h += String("<option value='0'") + (netSlot == 0 ? " selected" : "") + ">不启用</option>";
  for (int i = 0; i < btnCount; i++) {
    if (btnPins[i] < 0) continue;
    h += String("<option value='") + (i + 1) + "'" + (netSlot == i + 1 ? " selected" : "")
         + ">槽位 " + (i + 1) + "（GPIO" + btnPins[i] + "）</option>";
  }
  h += "</select>";
  h += "<button class='mini' type='button' onclick='addSlot()' style='margin-top:8px'>＋ 添加槽位</button>";
  h += "<button type='submit'>保存按键映射并重启</button></form>";
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  h += "<div class='tip'>本机为 ESP32-C6：OLED 占用 GPIO19/20，可用按键 0~3、6、7、10、11、14、16~18；"
       "避开 4/5/8/9/15（启动配置脚）、12/13（USB）。GPIO15 只能接人体感应，不可配按键。</div>";
  h += "<script>function addSlot(){var ins=document.querySelectorAll('.pin');"
       "var used={};for(var i=0;i<ins.length;i++){if(ins[i].value!=='-1'&&ins[i].value!=='')used[ins[i].value]=1;}"
       "var cand=[3,6,7,10,11,14,16,17,18];"
       "for(var j=0;j<ins.length;j++){if(ins[j].value==='-1'||ins[j].value===''){"
       "for(var k=0;k<cand.length;k++){if(!used[cand[k]]){ins[j].value=cand[k];return;}}}}"
       "alert('槽位已满');}</script>";
#else
  h += "<div class='tip'>避开 GPIO4~13（本机按键 + OLED I2C）、26~37（Flash / PSRAM）、"
       "0/3/19/20/45/46（USB / 启动脚）。人体感应建议 14~18/21/38~42/47/48。</div>";
  h += "<script>function addSlot(){var ins=document.querySelectorAll('.pin');"
       "var used={};for(var i=0;i<ins.length;i++){if(ins[i].value!=='-1'&&ins[i].value!=='')used[ins[i].value]=1;}"
       "var cand=[14,15,16,17,18,21,38,39,40,41,42,47,48];"
       "for(var j=0;j<ins.length;j++){if(ins[j].value==='-1'||ins[j].value===''){"
       "for(var k=0;k<cand.length;k++){if(!used[cand[k]]){ins[j].value=cand[k];return;}}}}"
       "alert('槽位已满');}</script>";
#endif

  h += "<h3>固件升级</h3>";
  h += String("<div class='st'>当前版本：") + APP_VER + "</div>";
  if (fwAvailable) {
    h += String("<div class='st'>新版本：") + fwVersion + "（" + String(fwSize / 1024) + "KB）</div>";
    if (fwNotes.length()) h += String("<div class='tip'>") + fwNotes + "</div>";
    h += "<form method='POST' action='/update'><button type='submit'>立即升级</button></form>";
    h += "<div class='tip'>升级期间不要断电；完成后设备会自动重启，配置不会丢。</div>";
  } else {
    h += "<div class='tip'>已是最新版本（服务端未发布新固件时也显示此项）。</div>";
  }
  h += "<form method='POST' action='/settings/auto'>";
  h += String("<label class='chk'><input type='checkbox' name='auto' value='1'") +
       (autoUpdate ? " checked" : "") + "> 自动更新</label>";
  h += "<div class='tip'>开启后检测到新版本会自动下载安装（约 20 秒，屏幕显示进度），完成后自动重启；"
       "失败会保留当前固件并在 30 分钟后重试。远程设备建议开启。</div>";
  // 定时唤醒间隔：从机深睡时唯一能上报状态 / 发现新版本的途径。
  h += "<label>休眠时唤醒的间隔</label>";
  h += "<select name='otachk'>";
  const uint32_t opts[] = {300, 600, 1800, 3600, 7200, 10800, 21600};
  const char *names[] = {"5 分钟", "10 分钟", "30 分钟", "1 小时", "2 小时", "3 小时", "6 小时（默认）"};
  for (int i = 0; i < 7; i++) {
    h += String("<option value='") + opts[i] + "'" +
         (otaCheckSec == opts[i] ? " selected" : "") + ">" + names[i] + "</option>";
  }
  h += "</select>";
  h += "<div class='tip'>只对从机有效：到点唤醒发一次心跳（顺带上报状态、取最新版本），"
       "有新版才连 WiFi 下载。间隔越短越费电（5 分钟约 6 mAh/天，6 小时约 0.1 mAh/天）。</div>";
  h += "<button type='submit'>保存自动更新设置</button></form>";
  h += "</div></body></html>";
  return h;
}

// STA / AP 两种模式共用同一套页面，apMode 在请求时读取
// 返回 true 表示已发出 401，调用方直接 return
bool authBlocked() {
  if (gApMode) return false;
  if (server.authenticate(WEB_USER, WEB_PASS)) return false;
  server.requestAuthentication();
  return true;
}

void setupServer() {
  server.on("/", []() {
    if (authBlocked()) return;
    server.send(200, "text/html; charset=utf-8", pageHtml(gApMode));
  });
  server.on("/save", HTTP_POST, []() {
    if (authBlocked()) return;
    String s = server.arg("ssid");
    String p = server.arg("pass");
    s.trim();
    if (s.length()) {
      if (p.length() == 0) p = pass;  // 密码留空表示沿用原密码
      prefs.begin("wifi", false);
      prefs.putString("ssid", s);
      prefs.putString("pass", p);
      prefs.end();
      server.send(200, "text/html; charset=utf-8",
                  "<meta charset='utf-8'><h3>已保存，设备正在重启…</h3>");
      delay(1200);
      PTK_RESTART(__LINE__);
    } else {
      server.send(400, "text/html; charset=utf-8", "<meta charset='utf-8'><h3>SSID 不能为空</h3>");
    }
  });

  // 设置页：控制端地址 + 服务端已放行的控制项
  server.on("/settings", []() {
    if (authBlocked()) return;
    // 访问后台后 5 分钟内不休眠，避免页面刚打开或保存途中设备睡过去。
    sleepHoldUntil = millis() + 300000UL;
    if (deviceId.isEmpty()) buildDeviceId();
    String text, err;
    if (gApMode) {
      err = "当前是配网热点模式，连上 WiFi 后才有控制端数据";
    } else {
      String path = "/api/device/esp/actions?format=text&deviceId=" + deviceId;
      if (!getText(path, text)) err = "读取控制项失败：检查控制端地址是否可达";
    }
    server.send(200, "text/html; charset=utf-8", pageSettings(text, err));
  });

  server.on("/settings/save", HTTP_POST, []() {
    if (authBlocked()) return;
    sleepHoldUntil = millis() + 300000UL;
    String base = server.arg("base");
    base.trim();
    while (base.endsWith("/")) base.remove(base.length() - 1);
    if (base.length() == 0) base = DEFAULT_SERVER_BASE;
    if (!base.startsWith("http://") && !base.startsWith("https://")) base = "http://" + base;
    prefs.begin("cfg", false);
    prefs.putString("base", base);
    prefs.end();
    server.send(200, "text/html; charset=utf-8",
                "<meta charset='utf-8'><h3>已保存，设备正在重启…</h3>");
    delay(1200);
    PTK_RESTART(__LINE__);
  });

  // 角色切换：master 会自动解除原本机作为从机的绑定；slave 保留填写的所属主机。
  server.on("/settings/role", HTTP_POST, []() {
    if (authBlocked()) return;
    sleepHoldUntil = millis() + 300000UL;
    String role = server.hasArg("role") ? server.arg("role") : String("master");
    role.trim();
    role.toLowerCase();
    if (role != "slave") role = "master";
    String master = server.hasArg("master") ? server.arg("master") : String();
    master.trim();
    master.toUpperCase();
    master.replace(" ", "");
    if (master.length() && master.length() != 17) master = "";
    prefs.begin("cfg", false);
    prefs.putString("role", role);
    prefs.putString("master", master);
    prefs.end();
    Serial.printf("[role] role=%s master=%s\n", role.c_str(), master.c_str());
    server.send(200, "text/html; charset=utf-8",
                "<meta charset='utf-8'><h3>角色已保存，设备正在重启…</h3>");
    delay(1200);
    PTK_RESTART(__LINE__);
  });

  // 电池与休眠（仅 C6）：校验引脚后写入 NVS，重启生效。
  server.on("/settings/power", HTTP_POST, []() {
    if (authBlocked()) return;
    sleepHoldUntil = millis() + 300000UL;
    int sleepArg = server.hasArg("sleep") ? server.arg("sleep").toInt() : 0;
    if (sleepArg < 0) sleepArg = 0;
    if (sleepArg > 3600) sleepArg = 3600;
    int pinArg = server.hasArg("batpin") ? server.arg("batpin").toInt() : -1;
    if (!pinUsableForBat(pinArg)) pinArg = -1;
    int divArg = server.hasArg("batdiv") ? server.arg("batdiv").toInt() : 2;
    if (divArg < 1 || divArg > 10) divArg = 2;
    prefs.begin("cfg", false);
    prefs.putInt("sleep", sleepArg);
    prefs.putInt("batpin", pinArg);
    prefs.putInt("batdiv", divArg);
    prefs.end();
    Serial.printf("[power] sleep=%ds batPin=%d div=%d\n", sleepArg, pinArg, divArg);
    server.send(200, "text/html; charset=utf-8",
                "<meta charset='utf-8'><h3>电池与休眠已保存，设备正在重启…</h3>");
    delay(1200);
    PTK_RESTART(__LINE__);
  });

  // 按键槽位映射：槽位号 = 表单行号，空 / -1 / 重复引脚视为停用；保存后重启生效。
  server.on("/settings/buttons", HTTP_POST, []() {
    if (authBlocked()) return;
    sleepHoldUntil = millis() + 300000UL;
    int pins[MAX_BTN];
    int maxSlot = 0;
    for (int i = 0; i < MAX_BTN; i++) {
      String key = "p" + String(i + 1);
      String raw = server.hasArg(key.c_str()) ? server.arg(key.c_str()) : String();
      raw.trim();
      int pin = -1;
      bool valid = false;
      if (raw.length() && raw != "-1") {
        pin = raw.toInt();
        valid = pinUsable(pin);
      }
      // 同一 GPIO 只能绑一个槽位，避免两个槽位抢同一颗按键。
      if (valid) {
        for (int j = 0; j < i; j++) {
          if (pins[j] == pin) valid = false;
        }
      }
      pins[i] = valid ? pin : -1;
      if (valid) maxSlot = i + 1;
    }
    prefs.begin("btns", false);
    prefs.putInt("n", maxSlot);
    for (int i = 0; i < MAX_BTN; i++) {
      prefs.putInt(("p" + String(i + 1)).c_str(), pins[i]);
    }
    prefs.end();
    Serial.printf("[btn] 槽位映射已保存：%d 个\n", maxSlot);

    // 人体感应 OUT 引脚（设备级）：空 / -1 = 未接；与任一按键脚冲突时也视为未接。
    String pirRaw = server.hasArg("pir") ? server.arg("pir") : String();
    pirRaw.trim();
    int pir = -1;
    if (pirRaw.length() && pirRaw != "-1") {
      int pin = pirRaw.toInt();
      if (pinUsableForPir(pin)) {
        bool clash = false;
        for (int i = 0; i < MAX_BTN; i++) if (pins[i] == pin) clash = true;
        if (!clash) pir = pin;
      }
    }
    // 联网键槽位（oled-5.5）：0 = 不启用；必须指向一个已启用（pins[]>=0）的槽位。
    int ns = server.hasArg("netslot") ? server.arg("netslot").toInt() : 0;
    if (ns < 0 || ns > MAX_BTN) ns = 0;
    if (ns > 0 && (ns > maxSlot || pins[ns - 1] < 0)) ns = 0;
    prefs.begin("cfg", false);
    prefs.putInt("pir", pir);
    prefs.putInt("netslot", ns);
    prefs.end();
    Serial.printf("[pir] 人体感应 GPIO: %d\n", pir);
    Serial.printf("[cfg] 联网键槽位: %d\n", ns);
    server.send(200, "text/html; charset=utf-8",
                "<meta charset='utf-8'><h3>已保存，设备正在重启…</h3>");
    delay(1200);
    PTK_RESTART(__LINE__);
  });

  // 自动更新开关：只写 NVS，不重启；开启时若已有待装版本则立刻排队
  server.on("/settings/auto", HTTP_POST, []() {
    if (authBlocked()) return;
    autoUpdate = server.arg("auto") == "1";
    // OTA 定时查询间隔：表单没带就保持原值；越界回落到 6 小时。
    uint32_t chk = otaCheckSec;
    if (server.hasArg("otachk")) chk = (uint32_t)server.arg("otachk").toInt();
    if (chk < OTA_CHECK_MIN_SEC || chk > OTA_CHECK_MAX_SEC) chk = 6UL * 3600UL;
    otaCheckSec = chk;
    prefs.begin("cfg", false);
    prefs.putBool("auto", autoUpdate);
    prefs.putUInt("otachk", otaCheckSec);
    prefs.end();
    Serial.printf("[ota] 自动更新: %s, 检查间隔: %lus\n",
                  autoUpdate ? "开" : "关", (unsigned long)otaCheckSec);
    if (autoUpdate && fwAvailable && autoOtaAt == 0) autoOtaAt = millis() + 8000;
    server.sendHeader("Location", "/settings");
    server.send(303, "text/plain", "");
  });

  // 网页「测试」按钮：直接请服务端执行对应动作（同样受白名单约束）
  server.on("/settings/press", HTTP_POST, []() {
    if (authBlocked()) return;
    sleepHoldUntil = millis() + 300000UL;
    if (deviceId.isEmpty()) buildDeviceId();
    String actionId = server.arg("actionId");
    String slot = server.arg("slot");
    String body = "{\"deviceId\":\"" + deviceId + "\"";
    if (actionId.length()) body += ",\"actionId\":\"" + actionId + "\"";
    else body += ",\"slot\":" + (slot.length() ? slot : String("0"));
    body += "}";
    bool ok = WiFi.status() == WL_CONNECTED && pressAction(body);
    String msg = ok ? "已执行" : "执行失败：设备未联网，或该槽位未在后台配置 / HA 未配置（详见设备串口日志）";
    server.send(200, "text/html; charset=utf-8",
                String("<meta charset='utf-8'><div style='font-family:-apple-system;padding:24px'>") +
                msg + "<p><a href='/settings'>返回设置</a></p></div>");
  });
  // 本地页面「立即升级」：先回包再下载，浏览器不用等整个 OTA
  server.on("/update", HTTP_POST, []() {
    if (authBlocked()) return;
    if (!fwAvailable) {
      server.send(200, "text/html; charset=utf-8",
                  "<meta charset='utf-8'><div style='font-family:-apple-system;padding:24px'>没有可用更新"
                  "<p><a href='/settings'>返回设置</a></p></div>");
      return;
    }
    server.send(200, "text/html; charset=utf-8",
                String("<meta charset='utf-8'><div style='font-family:-apple-system;padding:24px'>"
                       "<h3>正在升级到 ") + fwVersion +
                "</h3><p>屏幕会显示进度，完成后设备会自动重启。</p></div>");
    delay(300);
    runOta();
  });

  // ===== oled-talk 局域网语音面板：免认证路由组 =====
  // 安全边界 = 局域网可达（不在同网段根本连不上）。敏感配置页仍然 authBlocked。
  server.on("/talk", []() {
    talkToken = server.hasArg("token") ? server.arg("token") : String();
    server.send_P(200, "text/html; charset=utf-8", TALK_HTML);
  });

  // 状态：音量 + 播放态，供网页轮询显示。
  server.on("/talk/status", []() {
    if (deviceId.isEmpty()) buildDeviceId();
    const bool paused = (musicFlags & MF_PAUSED_UI) != 0;
    const bool playing = ampBusy() || streamActive;
    String j = "{\"id\":\"" + deviceId + "\",\"vol\":" + String(ampVolume)
             + ",\"playing\":" + (playing ? "true" : "false")
             + ",\"paused\":" + (paused ? "true" : "false") + "}";
    server.send(200, "application/json", j);
  });

  // 网页 WAV 上传：multipart 流式写 PSRAM，收齐后走 aiPostWav（与按键提问共用后半段）。
  server.on("/talk/audio", HTTP_POST,
    []() {
      // final：上传结束后由框架调用
      if (talkAudioOvf || !talkAudioBuf || talkAudioLen < 44) {
        if (talkAudioBuf) { free(talkAudioBuf); talkAudioBuf = nullptr; }
        talkAudioLen = 0; talkAudioOvf = false;
        server.send(200, "application/json", "{\"ok\":false,\"msg\":\"录音过大或为空\"}");
        return;
      }
      // 校验 RIFF/WAVE，重算时长。
      if (memcmp(talkAudioBuf, "RIFF", 4) != 0 || memcmp(talkAudioBuf + 8, "WAVE", 4) != 0) {
        free(talkAudioBuf); talkAudioBuf = nullptr; talkAudioLen = 0;
        server.send(200, "application/json", "{\"ok\":false,\"msg\":\"不是 WAV 音频\"}");
        return;
      }
      uint32_t audioMs = (uint32_t)(((uint64_t)(talkAudioLen - 44) * 1000) / (REC_RATE * 2));
      // 网页路径缺 aiStartCapture 的会话初始化：中断旧应答 + 递增 sid。
      if (aiFollowOpening) { /* 跟问态被新提问打断，正常 */ }
      aiAbort();
      aiFollowUsed = 0; aiFollowMode = false; aiFollowLocal = true;
      aiSid++;
      prefs.begin("cfg", false); prefs.putUInt("aisid", aiSid); prefs.end();
      aiAutoStopAt = 0;
      uint8_t *wav = talkAudioBuf;
      uint32_t wavBytes = (uint32_t)talkAudioLen;
      talkAudioBuf = nullptr; talkAudioLen = 0;   // 所有权交给 aiPostWav 之后的释放
      bool ok = aiPostWav(wav, wavBytes, audioMs);
      free(wav);
      server.send(200, "application/json", ok ? "{\"ok\":true}" : "{\"ok\":false,\"msg\":\"发送失败\"}");
    },
    []() {
      HTTPUpload &up = server.upload();
      if (up.status == UPLOAD_FILE_START) {
        if (talkAudioBuf) free(talkAudioBuf);
        talkAudioBuf = (uint8_t *)ps_malloc(TALK_AUDIO_MAX);
        talkAudioLen = 0; talkAudioOvf = (talkAudioBuf == nullptr);
      } else if (up.status == UPLOAD_FILE_WRITE) {
        if (talkAudioBuf && !talkAudioOvf) {
          if (talkAudioLen + up.currentSize <= TALK_AUDIO_MAX) {
            memcpy(talkAudioBuf + talkAudioLen, up.buf, up.currentSize);
            talkAudioLen += up.currentSize;
          } else talkAudioOvf = true;
        }
      } else if (up.status == UPLOAD_FILE_END) {
        // final 回调里处理
      }
    });

  // 简单控制：音量本地执行；暂停/继续/重听走现成通道（音乐命令转后端，重听本地）。
  server.on("/talk/command", HTTP_POST, []() {
    String op = server.hasArg("op") ? server.arg("op") : String();
    String tok = server.hasArg("token") ? server.arg("token") : String();
    if (tok.length()) talkToken = tok;
    sleepHoldUntil = millis() + 120000UL;
    bool ok = false;
    if (op == "vol_up" || op == "vol_down") {
      ok = applySysActionLocal(op);
    } else if (op == "replay") {
      aiReplay(); ok = true;
    } else if (op == "pause" || op == "resume" || op == "stop" || op == "playpause") {
      // 走后端音乐命令，置 pausePending/resumePending，由现有 1.2s music/pending 闭环执行。
      // playpause=toggle：后端按当前 paused 态决定发 pause 还是 resume，固件无需维护状态。
      if (deviceId.isEmpty()) buildDeviceId();
      String path = "/api/device/esp/music/command?deviceId=" + deviceId + "&op=" + op;
      // token 为 URL 安全字符集（短链生成时保证，仅 [A-Za-z0-9_-]），可直接拼接。
      if (tok.length()) path += "&token=" + tok;
      String resp;
      ok = getText(path, resp);   // 后端命令路由按 GET 实现
    }
    server.send(200, "application/json",
                String("{\"ok\":") + (ok ? "true" : "false") + "}");
  });

  server.onNotFound([]() {
    if (gApMode) {
      server.sendHeader("Location", "http://192.168.4.1/");
      server.send(302, "text/plain", "");
    } else {
      server.send(404, "text/plain", "not found");
    }
  });
  server.begin();
  serverStarted = true;
}

void startPortal() {
  kwsCloseMic();   // 配网期间让出麦克风/内存
  Serial.println("STA failed -> starting setup AP");
  if (serverStarted) {
    server.stop();
    serverStarted = false;
  }
  gApMode = true;
  WiFi.mode(WIFI_AP);
  WiFi.softAP(AP_SSID);
  IPAddress ip = WiFi.softAPIP();

  dns.start(53, "*", ip);
  setupServer();

  portal = true;
  lastRetry = millis();
  oledShow("WiFi setup AP", AP_SSID, ip.toString(), "open 192.168.4.1");
}

// 热点模式下用已保存账号偷偷重试，成功就重启回到正常 STA 流程
void portalRetry() {
  Serial.println("portal retry...");
  espEvent("[wifi] portal retry begin");
  WiFi.mode(WIFI_AP_STA);
  WiFi.begin(ssid.c_str(), pass.c_str());
  // oled-7.67：窗口 10s→20s；原实现失败还 disconnect() 重置 STA 状态机，
  // 网络恢复后要撞上那 10s 窗口才回得来。去掉 disconnect，由 mode(AP) 自然停 STA。
  for (int i = 0; i < 80 && WiFi.status() != WL_CONNECTED; i++) delay(250);
  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("portal retry ok, restarting into STA mode");
    espEvent("[wifi] portal retry ok -> restart");
    delay(300);
    PTK_RESTART(__LINE__);
  }
  WiFi.mode(WIFI_AP);
  espEvent("[wifi] portal retry fail sta=%d", (int)WiFi.status());
  oledShow("WiFi setup AP", AP_SSID, "192.168.4.1", "still not joined");
}

/* ---------------- 主流程 ---------------- */

/* ---------------- 电池休眠（C6 从机） ---------------- */

// 空闲到点后进入深度睡眠：关屏、关射频。
// 唤醒源：已配置按键（低电平）+ 人体感应（高电平，若接了）+ 定时（查 OTA）。
// quiet=true 时不亮屏、不提示（定时唤醒查 OTA 回来后静默入睡）。
void enterDeepSleep(bool quiet = false) {
  kwsCloseMic();   // 入睡前关掉麦克风，别把 I2S 留在打开状态
  // 入睡前解除 Guard：深睡期间所有任务停摆，不解除会被当成卡死而重启。
  // 这里不写 NVS——深睡唤醒整机复位但 RTC 内存保留，写 NVS 反而白磨擦写寿命。
  guardArmed = false;
  Serial.printf("[sleep] deep sleep, wake pins:");
  for (int i = 0; i < btnCount; i++) if (btnPins[i] >= 0) Serial.printf(" GPIO%d", btnPins[i]);
  if (pirPin >= 0) Serial.printf(" PIR=GPIO%d(H)", pirPin);
  if (autoUpdate && deviceRole == "slave") Serial.printf(" timer=%lus", (unsigned long)otaCheckSec);
  else if (deviceRole == "slave") Serial.printf(" timer=%lus(status only)", (unsigned long)otaCheckSec);
  Serial.println();
  if (!quiet) {
    oledShow("Sleep", "key or PIR to wake", String(sleepSeconds) + "s idle");
    delay(400);
  }
  // 不论是否静默，睡之前都要把面板关掉：OLED 保持点亮会持续耗电。
  if (oledOk) u8g2.setPowerSave(1);
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  // 注：深睡唤醒 = 整机复位，按键/PIR 映射只能在重启后改变，
  // 故无需先禁用旧唤醒源（避免向 disable 接口传入不兼容枚举）。
  uint64_t mask = 0;
  for (int i = 0; i < btnCount; i++) {
    if (btnPins[i] < 0) continue;
    pinMode(btnPins[i], INPUT_PULLUP);
    mask |= (1ULL << btnPins[i]);
  }
  rtcSlpErrBtn = 0;
  rtcSlpErrPir = 0;
  if (mask) rtcSlpErrBtn = (int8_t)esp_deep_sleep_enable_gpio_wakeup(mask, ESP_GPIO_WAKEUP_GPIO_LOW);
  // PIR 为高电平唤醒：与按键低电平分两次调用，各自设置引脚触发电平。
  // 必须开内部下拉：未接传感器时引脚悬空会被拉高，导致「刚睡下就立刻被唤醒」
  // 的循环（每次唤醒都联网，电池很快耗尽）。
  // C6 只有 RTCIO 0~7 能作为深睡唤醒源，其它引脚配了也不会生效。
  //
  // 人在场（引脚仍为高）时不注册电平唤醒：电平唤醒是「当前为高就立刻醒」，
  // 入睡后会被自身电平立刻叫醒，形成 5 秒一轮的隐形循环（每次都要重启+开屏）。
  // 改为紧凑定时轮询：醒来读一次引脚，人走了就上报无人并恢复成 otachk。
  bool pirHoldHigh = false;
  uint32_t timerSec = 0;
  if (deviceRole == "slave" && otaCheckSec > 0) timerSec = otaCheckSec;
  if (pirPin >= 0) {
    pinMode(pirPin, INPUT_PULLDOWN);
    pirHoldHigh = digitalRead(pirPin) == HIGH;
  }
  // 只要「服务端还认为有人」（rtcPirReportedHigh）就把定时唤醒压到 30 秒，
  // 即便入睡瞬间引脚已经变低也一样——否则人刚走就睡下，要等 otachk（可能 1 小时）
  // 才会有人读到低电平并上报「无人」，灯就一直不灭。
  if (pirPin >= 0 && (pirHoldHigh || rtcPirReportedHigh) && timerSec > PIR_POLL_SEC)
    timerSec = PIR_POLL_SEC;
  if (pirPin >= 0 && (!pirHoldHigh || timerSec == 0)) {
    if (pirPin < 8) {
      // 先试 EXT1（RTC IO 通道，专门用于 RTC 引脚电平唤醒），失败再退回 GPIO wake。
      esp_err_t e = esp_sleep_enable_ext1_wakeup_io(1ULL << pirPin, ESP_EXT1_WAKEUP_ANY_HIGH);
      if (e == ESP_OK) {
        rtcPirWakeMode = 1;
        rtcSlpErrPir = 0;
      } else {
        rtcPirWakeMode = 2;
        rtcSlpErrPir = (int8_t)esp_deep_sleep_enable_gpio_wakeup(1ULL << pirPin, ESP_GPIO_WAKEUP_GPIO_HIGH);
        if (rtcSlpErrPir != 0) rtcSlpErrPir = (int8_t)e;   // 两条都失败时保留 EXT1 的错误码
      }
    } else {
      rtcPirWakeMode = 0;
      rtcSlpErrPir = -2;
      Serial.printf("[sleep] PIR GPIO%d cannot wake this chip (only GPIO0-7)\n", pirPin);
    }
  } else if (pirHoldHigh) {
    rtcPirWakeMode = 3;   // 3 = 有人在，不注册电平唤醒，改用定时轮询
  }
  // 定时唤醒：从机一律启用（即使关了自动更新也要定期上报状态、接收远程更新标记）。
  // 到点只开射频发一次心跳，有新版且允许更新时才连 AP。
  if (timerSec > 0) {
    esp_sleep_enable_timer_wakeup((uint64_t)timerSec * 1000000ULL);
    if (pirHoldHigh) Serial.printf("[sleep] PIR high -> poll every %lus\n", (unsigned long)timerSec);
  }
#endif
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
  delay(100);
  esp_deep_sleep_start();
}

// 不同芯片获取「哪个 GPIO 唤醒了深睡」的接口不同：
// C6/C5/H2 走 gpio 唤醒源（get_gpio_wakeup_status），S3/经典 ESP32 走 EXT1
// （get_ext1_wakeup_status）。两者都返回引脚位掩码。
static uint64_t wakeGpioStatus() {
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  // PIR 可能走 EXT1、按键走 GPIO wake，两条都要查，否则会把唤醒判成「冷启动」。
  return esp_sleep_get_gpio_wakeup_status() | esp_sleep_get_ext1_wakeup_status();
#else
  return esp_sleep_get_ext1_wakeup_status();
#endif
}

// 识别深睡唤醒来源（冷启动返回 WAKE_COLD），并把命中的槽位记到 wakeSlotHit。
// 依据：唤醒原因是 GPIO/EXT1 时用引脚位掩码判断是 PIR 脚还是某个按键脚。
// S3 不深睡，恒为冷启动。
uint8_t detectWakeReason() {
  wakeSlotHit = 0;
  esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
  // 原始诊断先记录，再判断，避免返回太早丢数据。
  rtcWakeCause   = (int8_t)cause;
  rtcResetReason = (int8_t)esp_reset_reason();
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  rtcGpioMask    = (uint32_t)esp_sleep_get_gpio_wakeup_status();
#else
  rtcGpioMask    = 0;
#endif
  rtcExt1Mask    = (uint32_t)esp_sleep_get_ext1_wakeup_status();
  if (cause == ESP_SLEEP_WAKEUP_TIMER) return WAKE_TIMER;
  bool gpioWake = (cause == ESP_SLEEP_WAKEUP_GPIO) || (cause == ESP_SLEEP_WAKEUP_EXT1);
  if (!gpioWake) return WAKE_COLD;
  uint64_t mask = wakeGpioStatus();
  if (pirPin >= 0 && (mask & (1ULL << pirPin))) return WAKE_PIR;
  for (int i = 0; i < btnCount; i++) {
    if (btnPins[i] >= 0 && (mask & (1ULL << btnPins[i]))) {
      wakeSlotHit = i + 1;
      return WAKE_BUTTON;
    }
  }
  return WAKE_COLD;
}

/**
 * 唤醒键直接执行动作：不等 pollButtons，所以"按一下"就能生效，无需按住。
 * 本地动作（翻页/回首页）连射频都不开；实体动作只开射频走主机中继。
 */
void executeActionOnWake(int slot, const char *gesture = "single") {
  screenOff = false;
  if (oledOk) u8g2.setPowerSave(0);
  if (haveDisplay) drawMain();

  const String act = gestureActionOf(slot, gesture);
  bool local = (act == "next_page" || act == "prev_page" || act == "home_page");
  if (!local) {
    // 实体动作要发给服务器：只开射频，不连 AP。
    if (!startRadioOnly()) {
      // 射频起不来（例如从未连过网、扫不到 AP）→ 退化为连 AP 后执行。
      if (connectSTA(STA_TIMEOUT_MS)) showConnected();
    }
  }
  onButtonPress(slot, gesture);
  actionSleepAt = millis() + ACTION_SLEEP_MS;
  Serial.printf("[wake] action slot %d done, sleep in %lums\n", slot, (unsigned long)ACTION_SLEEP_MS);
}

// 定时唤醒：开射频发一次心跳（上报状态 + 拿最新版本 + 远程更新标记），
// 有新版才连 AP 下载，否则立刻回睡。整个流程只有一次中继往返。
void timerWakeOtaCheck() {
  Serial.println("[wake] timer: status + fw check");
  // 有人在时的紧凑轮询（rtcPirWakeMode=3）：引脚仍是高、与上次上报一致，
  // 说明人还在，无需开射频上报；直接再睡 60 秒继续轮询，省掉整轮 WiFi/中继。
  if (rtcPirWakeMode == 3 && pirPresent && rtcPirReportedHigh) {
    Serial.println("[wake] presence poll: still high, skip radio");
    enterDeepSleep(true);
    return;
  }
  if (!startRadioOnly()) { enterDeepSleep(true); return; }
  reportToServer(false);
  // 同步 presence 去重标志：定时唤醒读到 pir 为低，说明人已离开，
  // 允许下一次 PIR 唤醒重新上报「有人」；读到高则保持已上报状态。
  // 上报失败（srvOk=false）时不置位，下次唤醒继续重试。
  rtcPirReportedHigh = pirPresent && srvOk;
  handleServerVars();
  checkRemoteConfig();   // 后台改了配置，醒来时顺手应用（会重启）
  Serial.printf("[wake] timer: latest=%s local=%s forced=%d\n",
                fwVersion.c_str(), APP_VER, fwPushForced ? 1 : 0);
  if (fwAvailable && (autoUpdate || fwPushForced)) {
    // 确实要装才连 AP（TCP 大文件），并点亮面板显示进度。
    if (connectSTA(STA_TIMEOUT_MS)) {
      initOled();
      runOta();
    }
  }
  enterDeepSleep(true);
}

void setup() {
  // 不再固定空等。原来「Serial 后 300ms + 开机画面 400ms」共 0.7 秒，
  // 对每次按键唤醒都是纯浪费。C6 走 USB CDC，最早几行日志可能丢，
  // 但随后的 [wake] 日志仍在，排查够用。
  Serial.begin(115200);
  // oled-7.75：第一件事就判「上次是卡死、panic 还是断电」，后面所有日志才有依据。
  sceneInit();
  loadCreds();
  // 转发缓冲按角色只分配一份（PSRAM）：主机 8KB / 从机 8KB 二选一，省 8KB 内部 SRAM。
  relayBufInit();

  // 按键：槽位映射要先由 loadCreds 从 NVS 读出来，再按槽位配置上拉输入。
  // down 取当前电平而不是一律 false：唤醒那颗键可能还按着，
  // 若当成「新按下」，唤醒时已执行过一次的动作会被重复执行。
  for (int i = 0; i < MAX_BTN; i++) {
    if (i < btnCount && btnPins[i] >= 0) {
      pinMode(btnPins[i], INPUT_PULLUP);
      buttons[i].down = digitalRead(btnPins[i]) == LOW;
    } else {
      buttons[i].down = false;
    }
    buttons[i].changedAt = 0;
  }

  // 人体感应输入：模块 OUT 是推挽输出，不需要上拉。
  // 上电先把「最后有人在」记为当前时间，避免刚开机就按旧的 0 熄屏。
  if (pirPin >= 0) {
    pinMode(pirPin, INPUT);
    pirPresent = digitalRead(pirPin) == HIGH;
  }
  lastPresenceAt = millis();
  lastActivityAt = millis();

  // 433 接收板（串口模式）：D0(TX) → GPIO21，9600 8N1。
  rfBegin();

  // 先识别唤醒来源 + 恢复缓存页，再决定要不要亮屏/联网。
  wakeReason = detectWakeReason();
  bool restored = restorePage();

  // 定时唤醒只查 OTA：连 OLED 都不初始化，面板保持熄灭，不闪屏也不耗电。
  // 其余唤醒（冷启动 / 按键 / PIR）才点亮面板。
  if (wakeReason != WAKE_TIMER) initOled();

  // 只有冷启动才画开机画面并短暂停留：按键 / PIR 直接干活，
  // 不画开机图也不空等，省下这 0.4 秒。
  if (wakeReason == WAKE_COLD) {
    Serial.println("\n=== Potatokid screen boot ===");
    oledShow("Booting", "OLED test ok");
    delay(150);
  }
  Serial.printf("[wake] reason=%d slot=%d restored=%d page=%d\n",
                wakeReason, wakeSlotHit, restored ? 1 : 0, currentPage);

  // 网络任务固定在 core 0：主循环（绘制/I2C/按键）留在 core 1，互不打断。
  // C6 为单核，不能指定 core 1，直接创建普通任务。
  netMux = xSemaphoreCreateMutex();
  httpMux = xSemaphoreCreateMutex();
  // oled-7.47：netTask 栈定为 40KB。
  // ESP-IDF 的 xTaskCreate 栈单位是字节。minimp3 单帧 scratch ~16KB + 解码调用链
  // 需要 >32KB，所以 16KB 不够；但 7.46 的 48KB 也偏大——全局已占 159KB(48%)，
  // 剩余堆约 168KB，两个任务栈不能无限加。40KB 足够整段兜底解码且留有heap余量。
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  xTaskCreate(netTask, "net", 40960, nullptr, 1, &netTaskH);
#else
  xTaskCreatePinnedToCore(netTask, "net", 40960, nullptr, 1, &netTaskH, 0);
#endif

  // oled-12.07：控制 WS 独立任务（连接/loop/收发/请求响应），与所有业务任务解耦。
  wsCallMux = xSemaphoreCreateMutex();
#if defined(CONFIG_IDF_TARGET_ESP32C6)
  xTaskCreate(wsTask, "ws", 8192, nullptr, 1, &wsTaskH);
#else
  {
    BaseType_t wsc = pdFAIL;
#if defined(CONFIG_SPIRAM_ALLOW_STACK_EXTERNAL_MEMORY)
    wsc = xTaskCreatePinnedToCoreWithCaps(wsTask, "ws", 8192, nullptr, 1, &wsTaskH, 0,
                                          MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
#endif
    if (wsc != pdPASS) xTaskCreatePinnedToCore(wsTask, "ws", 8192, nullptr, 1, &wsTaskH, 0);
  }
#endif

  // oled-7.66 OTA 停滞看门狗：4KB 栈、最低优先级，仅升级期间动作。
  xTaskCreate(otaWatchTask, "otawatch", 4096, nullptr, 0, &otaWatchTaskH);

  // oled-7.60 事件日志环形缓冲（PSRAM，所有设备都分配；分配失败则静默降级仅串口）。
  // oled-7.66：快照缓冲 espLogSnap 也移到 PSRAM，避免占用 5.5KB 内部 SRAM 挤爆 I2S DMA。
  espLogRing  = (EspLogItem *)ps_malloc(sizeof(EspLogItem) * ESP_LOG_CAP);
  espLogSnap  = (EspLogItem *)ps_malloc(sizeof(EspLogItem) * ESP_LOG_CAP);
  if (espLogRing && espLogSnap) {
    memset(espLogRing, 0, sizeof(EspLogItem) * ESP_LOG_CAP);
    memset(espLogSnap, 0, sizeof(EspLogItem) * ESP_LOG_CAP);
    espLogHead = espLogTail = 0;
    espLogLastSend = millis();
    espLogBootId = esp_random() ? esp_random() : 1;  // oled-7.62：批次幂等前缀
    espLogBatchNo = 0;
    espEvent("[log] event ring ready %d slots", ESP_LOG_CAP);
  } else {
    Serial.println("[log] ps_malloc failed, serial only");
  }
  // 现场留证的第一条：上次死在哪。必须在 ring 分配之后，才能随事件日志上报。
  sceneAnnounce();
  // oled-9.69：开机自检 VADNet 模型分区；缺失时 [vad] sr FAIL 进事件日志 + 心跳 vad 字段。
  srVadSelfCheck();
  // Guard 不单独建任务（省内部 SRAM，见 guardTick 注释），由后面创建的
  // otaWatchTask 每 2 秒调一拍；这里只开总开关。
  guardArmed = true;

  // oled-7.47 流式播放：PSRAM 环形缓冲 + 独立下载任务（固定 core 0，与 netTask 同核）。
  // 【7.46 没声音根因】7.46 把 stream 栈提到 96KB，与 netTask 48KB 合计 144KB，
  // 加上系统任务栈(WiFi/tcpip/loop/idle ~28KB)超过剩余堆 ~168KB，连续 96KB 块分配失败，
  // xTaskCreate 返回 errCOULD_NOT_ALLOCATE_REQUIRED_MEMORY；旧代码没检查返回值照打印
  // "ring ready"，投递播放后 streamTask 根本没跑、缓冲永远空 → 没声音也不重启。
  // 7.47 降到 48KB（够 scratch 16KB + 解码链 + HTTPClient），并严格检查返回值：
  // 创建失败就释放 streamRing 并置空，播放自动回退到整段下载兜底路径（仍有声音）。
  // 只有带功放的主机需要；从机/C6 无播放能力则不创建，省内存。
  if (PIN_I2S_AMP_BCLK >= 0 && PIN_I2S_AMP_DIN >= 0) {
    streamRing = (uint8_t *)ps_malloc(STREAM_CAP);
    if (streamRing) {
      streamGo = xSemaphoreCreateBinary();
      streamHead = streamTail = 0;
      const uint32_t streamStack = 49152;
      BaseType_t created = pdFAIL;
#if defined(CONFIG_IDF_TARGET_ESP32C6)
      created = xTaskCreate(ampStreamTask, "stream", streamStack, nullptr, 1, &streamTaskH);
#else
      // oled-12.04：streamTask 栈移入 PSRAM，释放 48KB 内部 DRAM 堆。
      // 对讲时 heap 从 ~7KB 提升到 ~50KB，避免低堆导致 TCP EAGAIN/tx-stall 与 WS 掉线。
      // streamTask 只做 HTTP 下载/解码，不碰 NVS/OTA 等 flash 操作，PSRAM 栈安全。
#if defined(CONFIG_SPIRAM_ALLOW_STACK_EXTERNAL_MEMORY)
      created = xTaskCreatePinnedToCoreWithCaps(ampStreamTask, "stream", streamStack, nullptr, 1,
                                                &streamTaskH, 0, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
#else
      created = xTaskCreatePinnedToCore(ampStreamTask, "stream", streamStack, nullptr, 1, &streamTaskH, 0);
#endif
      if (created != pdPASS) {
        // PSRAM 栈创建失败时退回内部 RAM 栈，保证播放链路可用
        created = xTaskCreatePinnedToCore(ampStreamTask, "stream", streamStack, nullptr, 1, &streamTaskH, 0);
      }
#endif
      if (created == pdPASS) {
        Serial.printf("[stream] ring %uKB ready, stack %uB\n",
                      (unsigned)(STREAM_CAP / 1024), (unsigned)streamStack);
      } else {
        // 栈分配失败：不能留一个没人消费的 ring，否则播放投递后永远无声。
        // 释放并置空，让 serviceAmpRequests 走整段 ampDownload 兜底。
        Serial.println("[stream] task create FAILED, fallback to whole-download");
        vSemaphoreDelete(streamGo);
        streamGo = nullptr;
        free(streamRing);
        streamRing = nullptr;
      }
    } else {
      Serial.println("[stream] ps_malloc failed, fallback to whole-download");
    }

    // oled-7.51 独立 I2S 播放任务：专职流式写入，根治主循环调度导致的 DMA 断供卡顿。
    // 栈 12KB（只 streamRead + i2sAmp.write，不解码），优先级 2 高于 net/stream 的 1，
    // 保证喂 I2S 不被抢占。内存账：net 40K + stream 48K + i2s 12K + 系统 ~28K = 128K
    // < 剩余堆 ~168K，安全。音频任务放 core 0，主循环(I2C/OLED/按键)留 core 1。
    ampI2sMux = xSemaphoreCreateMutex();
    ampI2sGo = xSemaphoreCreateBinary();
    if (ampI2sMux && ampI2sGo) {
      BaseType_t ic = pdFAIL;
#if defined(CONFIG_IDF_TARGET_ESP32C6)
      ic = xTaskCreate(ampI2sTask, "ampi2s", 12288, nullptr, 2, &ampI2sTaskH);
#else
      ic = xTaskCreatePinnedToCore(ampI2sTask, "ampi2s", 12288, nullptr, 2, &ampI2sTaskH, 0);
#endif
      if (ic == pdPASS) {
        Serial.println("[ampi2s] task ready");
      } else {
        // 创建失败：释放信号量和锁，ampI2sTaskH 保持 nullptr → serviceAmpPlayback 走降级路径
        Serial.println("[ampi2s] task create FAILED, fallback to main-loop write");
        vSemaphoreDelete(ampI2sGo); vSemaphoreDelete(ampI2sMux);
        ampI2sGo = nullptr; ampI2sMux = nullptr; ampI2sTaskH = nullptr;
      }
    }
  }

  // ① 定时唤醒：只查 OTA，不亮屏、不打扰。
  if (wakeReason == WAKE_TIMER) {
    timerWakeOtaCheck();
    return;
  }

  // ② PIR 唤醒：亮屏显示缓存 5 秒；并且开射频（不连 AP）经主机中继上报一次
  //    「有人」（pir=1），让后台人体感应状态和自动化能秒级触发，不必等定时唤醒。
  //    去重：同一段有人期间只报一次（rtcPirReportedHigh），人离开后才允许再报。
  //    期间按键则交给主循环去执行对应动作。
  if (wakeReason == WAKE_PIR) {
    pirWakeCount++;
    peekMode = true;
    peekUntil = millis() + PEEK_MS;
    screenOff = false;
    if (oledOk) u8g2.setPowerSave(0);
    if (restored) drawMain();
    else oledShow("Wake", "no cached page", "press key", "to load");
    // 先亮屏再上报：人挥手后期望立刻看到内容，上报在显示期间完成。
    if (pirPresent && !rtcPirReportedHigh) {
      if (startRadioOnly()) {
        reportToServer(false);   // body.pir=1，服务端更新 espPresence 并联动自动化
        // 只有真的送达才置去重标志。否则这一次挥手被吞掉后，
        // 整段「有人」期间的后续挥手都不会再上报（要等一次读到低电平才解锁）。
        rtcPirReportedHigh = srvOk;
        Serial.printf("[wake] pir presence reported ok=%d\n", (int)srvOk);
      } else {
        Serial.println("[wake] pir presence report skipped (radio init failed)");
      }
    }
    Serial.printf("[wake] peek %lums\n", (unsigned long)PEEK_MS);
    return;
  }

  // ③ 按键唤醒：联网键进后台；动作键只开射频执行。
  if (wakeReason == WAKE_BUTTON && wakeSlotHit > 0) {
    if (netSlot > 0 && wakeSlotHit == netSlot) {
      Serial.println("[wake] net key -> connect AP");
      if (connectSTA(STA_TIMEOUT_MS)) {
        showConnected();
        sleepHoldUntil = millis() + 300000UL;   // 留 5 分钟操作后台
      } else {
        startPortal();
      }
      return;
    }
    // 没配联网键时，动作键仍按旧行为联网：否则用户没有任何途径打开后台去配它。
    if (netSlot == 0) {
      Serial.println("[wake] no net key configured -> connect AP");
      if (connectSTA(STA_TIMEOUT_MS)) showConnected();
      else startPortal();
      return;
    }
    executeActionOnWake(wakeSlotHit);
    return;
  }

  // ④ 冷启动 / 认不出唤醒键：走完整联网流程（注册、后台、配网都需要）。
  if (connectSTA(STA_TIMEOUT_MS)) {
    showConnected();
  } else {
    startPortal();
  }
}

void loop() {
  beatLoop++;      // Guard 拍子：与 netTask 的 beatNet 同时不动才算卡死
  sceneTick();     // 运行时长 / 健康衰减 / 安全模式到期 / NVS 快照
  // oled-7.76：每 10 秒采一次 loop 任务剩余栈，随心跳上报（缩栈决策的唯一依据）。
  if (millis() - gLoopStackAt > 10000) {
    gLoopStackAt = millis();
    gLoopStackFree = (uint32_t)uxTaskGetStackHighWaterMark(nullptr);
  }
  if (portal) {
    dns.processNextRequest();
    server.handleClient();
    if (millis() - lastRetry > AP_RETRY_MS) {
      lastRetry = millis();
      portalRetry();
    }
    return;
  }

  if (serverStarted) server.handleClient();  // 局域网配置页需要持续处理请求

  // peek 模式（PIR 唤醒）：只显示缓存，不开射频；超时回睡。
  // 期间按键：联网键 → 连 AP 进后台；动作键 → 只开射频执行动作。
  // 必须在 WiFi 状态检查之前返回，否则未联网会被误判成「WiFi 掉线」去重连 / 开热点。
  if (peekMode) {
    pollButtons();
    if (peekActionSlot != 0) {
      int slot = peekActionSlot;
      const String gesture = peekActionGesture.length() ? peekActionGesture : String("single");
      peekActionSlot = 0;
      peekMode = false;
      if (netSlot > 0 && slot == netSlot) {
        Serial.println("[wake] net key -> connect AP");
        if (!connectSTA(STA_TIMEOUT_MS)) startPortal();
        else {
          showConnected();
          sleepHoldUntil = millis() + 300000UL;
        }
      } else if (netSlot == 0) {
        // 没配联网键：保持旧行为（按键即联网），保证后台始终可达。
        if (!connectSTA(STA_TIMEOUT_MS)) startPortal();
        else showConnected();
        onButtonPress(slot, gesture.c_str());
      } else {
        executeActionOnWake(slot, gesture.c_str());
      }
    }
    if (peekMode && (int32_t)(millis() - peekUntil) >= 0) {
      peekMode = false;
      Serial.println("[wake] peek timeout, back to sleep");
      enterDeepSleep();
    }
    return;
  }

  // oled-12.18：433 接收提到 WiFi 判定之前。下面 wifiDown 分支会直接 return，
  // 假连接（状态显示已连接、心跳却连续失败）期间遥控和物理键会被整体饿死，
  // 表现为「日志照常上报、按遥控却毫无反应」，这个坑必须堵死。
  pollRf();
  // 只开射频模式：本来就没打算关联 AP，不能走「WiFi 掉线 → 重连 / 开热点」。
  // oled-7.67：双判据——真断线 或 心跳连续失败（路由器断电后 status 可能假连接）。
  // 主机（常供电）持续重连、永不自动进配网；从机（电池）保留 60s 转配网。
  static int lastWifiSta = -1;
  int staNow = (int)WiFi.status();
  if (staNow == WL_CONNECTED && lastWifiSta != WL_CONNECTED) {
    hbFailStreak = 0;   // 刚关联上：给心跳一次回包机会，别立刻又判假连接
  }
  lastWifiSta = staNow;
  // oled-7.69：播放/流下载/录音进行中，禁用「假连接」判据触发的 disconnect+begin。
  // 7.67 实测：播放大留言时流下载占满 WiFi，心跳连续 3 次超时被判假连接，
  // 于是 WiFi.disconnect() 直接掐断自己正在进行的 HTTP 流 → 播一半断/重播。
  // 真断线（sta != CONNECTED）仍照常重连，那是必需的。
  // 用 ampBusy() 而非只看 streamActive：覆盖「播放请求已入队、流尚未启动」的窗口，
  // 否则 wifiDown 分支的 return 会挡住 serviceAmpPlayback → 流永远起不来（死锁）。
  bool mediaBusy = streamActive || ampBusy() || callTestActive || callTalkActive;
  bool fakeOffline = (hbFailStreak >= HB_FAIL_OFFLINE) && !mediaBusy;
  bool wifiDown = (staNow != WL_CONNECTED) || fakeOffline;
  if (!radioOnly && wifiDown) {
    uint32_t now = millis();
    if (!wifiLostLogged) {
      wifiLostLogged = true;
      lostSince = now;
      wifiRetryAt = 0;
      espEvent("[wifi] lost sta=%d hbFail=%u role=%s", staNow,
               (unsigned)hbFailStreak, deviceRole.c_str());
      oledShow("WiFi lost", ssid, "reconnecting...");
    }
    if (now - wifiRetryAt >= WIFI_RETRY_MS) {
      wifiRetryAt = now;
      // 假连接：status 说连着但后台收不到包，必须先 disconnect 再 begin；
      // 直接 reconnect() 在 WL_CONNECTED 下什么都不做，这就是断网一小时回不来的根因。
      if (staNow == WL_CONNECTED) { WiFi.disconnect(); WiFi.begin(ssid.c_str(), pass.c_str()); }
      else WiFi.reconnect();
      espEvent("[wifi] retry sta=%d hbFail=%u down=%us", staNow,
               (unsigned)hbFailStreak, (unsigned)((now - lostSince) / 1000));
    }
    if (deviceRole == "slave" && now - lostSince > LOST_RESET_MS) {
      lostSince = 0;
      wifiLostLogged = false;
      startPortal();
    }
    return;
  }

  if (wifiLostLogged) {
    espEvent("[wifi] back sta=%d hbFail=%u down=%us", staNow,
             (unsigned)hbFailStreak, (unsigned)((millis() - lostSince) / 1000));
    wifiLostLogged = false;
    lostSince = 0;
    wifiRetryAt = 0;
  }
  pollButtons();
  kwsStepCapture();     // 点按录音：非阻塞分块读 I2S
  serviceRecSession();
  aiTick();               // 智能应答：纯文字句停留到点自动推进下一句
  serviceAmpPlayback();   // 非阻塞功放：每轮最多写 256 帧，不冻结按键/OLED/心跳
  callTestStep();         // oled-9.79：回声消除测试分片采麦 + AEC（未领取时零开销）
  callTalkStep();         // oled-9.90：全双工对讲分片采麦 + AEC（未领取时零开销）
  kwsService();           // 常驻语音识别：分块读麦克风 + 每 500ms 推理一次
  // 语音列表 30 秒无操作自动退出；未读连播期间不退出，避免播到一半列表消失。
  // 智能应答（mode=3）同理：aiBatchCount>0 表示还有句子没播完，不能被 30s 定时器打断。
  if (voiceListMode && !inboxBatchCount && !(voiceListMode == 3 && aiBatchCount)
      && millis() - voiceListAt > 30000UL) {
    voiceListMode = 0;
    drawMain();
  }

  // 人体感应：有人立即亮屏并刷新计时；人走后按服务端给的秒数熄屏。
  // 没接感应（pirPin=-1）或后台设为常亮（screenOnSec=0）时这里什么都不做。
  pollPir();
  if (pirPin >= 0 && screenOnSec > 0 && !screenOff && !otaInProgress
      && recPhase == REC_IDLE && !voiceListMode && !aiPendingUntil
      // oled-9.63：字幕在显示时进白名单——坐到不动 PIR 也常误判无人，不能让字幕跟着熄屏。
      && !radioSubActive
      && millis() - lastPresenceAt > (uint32_t)screenOnSec * 1000UL) {
    sleepScreen();
  }

  // oled-12.07 远程提问唤醒（控制 WS talk_wake 事件）：把 aiSid 对齐到后端 sid，进入思考态。
  // 必须在 aiPollHit 消费之前——旧会话可能残留 in-flight 的结果，醒来后一并丢弃。
  if (talkWakeHit) {
    talkWakeHit = false;
    uint32_t wSid = talkWakeSid;
    aiAbort();                       // 中断旧应答播放/旧会话，但不动 NVS 里的 sid
    aiSid = wSid;                    // 对齐后端应答的 sid，pending 接口按此过滤
    prefs.begin("cfg", false);       // 落 NVS，避免下次开机 aiSid 回退撞上旧会话
    prefs.putUInt("aisid", aiSid);
    prefs.end();
    aiPollHit = false;
    if (aiPollRaw.length()) aiPollRaw = "";
    aiPendingUntil = millis() + 75000;
    aiWaitStartAt = millis();
    drawMain();                      // 立即画「思考中」
    espEvent("[talk-wake] enter thinking sid=%u", (unsigned)wSid);
  }
  // 控制 WS ai_reply 事件直推的应答：在主循环解析（netTask 不碰 NVS / voiceList / 播放链）。
  if (aiPollHit) {
    aiPollHit = false;
    String raw = aiPollRaw;
    aiPollRaw = "";
    if (raw.length()) aiParseReply(raw);
  }
  // oled-9.10：音乐播放中来新留言/闹钟/提醒 → 先暂停音乐（上报断点），再播这条语音；
  // 语音播完后服务端的 pending 会下发 resume，自动从断点续播音乐。
  // oled-9.10：音乐播放中来新留言/闹钟/提醒 → 先暂停音乐（上报断点），再由 netTask
  // 立刻重新取 /speech 正常投递；语音播完后服务端的 pending 会下发 resume 自动续播音乐。
  if (speechPreemptHit && !callMode && !callTalkActive && !recBusy && recPhase == REC_IDLE && !aiPendingUntil && !otaInProgress) {
    speechPreemptHit = false;
    if (musicOwnsAmp) {
      ampStopPlay();       // 打断音乐：上报 paused(posMs)，稍后自动续播
      speechPollNow = true;
    } else if (ampBusy() || streamActive || voiceListMode || alarmRinging) {
      // 通道被别的占用：放弃本次抢占，8s 后下一轮 poll 会再取到同一条
    } else {
      speechPollNow = true;
    }
  }
  if (musicPendingHit && !callMode && !callTalkActive && !recBusy && recPhase == REC_IDLE && !aiPendingUntil && !otaInProgress) {
    char musicRaw[512];
    portENTER_CRITICAL(&musicMailboxMux);
    memcpy(musicRaw, musicMailbox, sizeof(musicRaw));
    musicPendingHit = false;
    portEXIT_CRITICAL(&musicMailboxMux);
    String raw(musicRaw);
    // oled-9.62 / 9.74：新服务端会在音乐命令后追加 head|<标题> 与 sub|<job>|<seq>|<text>。
    // 命令解析只看第一行，避免字幕/标题文本被当成曲名；老服务端没有换行，行为不变。
    String subLine;
    int nl = raw.indexOf('\n');
    if (nl >= 0) {
      String extra = raw.substring(nl + 1);
      raw = raw.substring(0, nl);
      int s = 0;
      while (s < (int)extra.length()) {
        int e = extra.indexOf('\n', s);
        if (e < 0) e = extra.length();
        String line = extra.substring(s, e);
        line.trim();
        s = e + 1;
        if (line.startsWith("head|")) {
          String head = line.substring(5);
          head.replace("|", " ");
          head.toCharArray(radioHeadLine, sizeof(radioHeadLine));
        } else if (line.startsWith("sub|")) subLine = line;
      }
    }
    // oled-9.65：诊断——每 10 秒记录一次「有没有收到字幕行 / 当前是否电台」。
    // 排查「服务端有字幕但屏上不显示」时看设备日志里的 [pend]/[sub] 两行即可。
    {
      static uint32_t lastPendLog = 0;
      if (millis() - lastPendLog > 10000) {
        lastPendLog = millis();
        espEvent("[pend] len=%u sub=%d radio=%d own=%d st=%d pause=%d toast=%d oled=%d",
                 (unsigned)raw.length(), subLine.length() ? 1 : 0, musicIsRadio ? 1 : 0,
                 musicOwnsAmp ? 1 : 0, streamActive ? 1 : 0, (musicFlags & MF_PAUSED_UI) ? 1 : 0,
                 (toastUntil && (int32_t)(toastUntil - millis()) > 0) ? 1 : 0, oledOk ? 1 : 0);
      }
    }
    int p = raw.indexOf('|');
    String job = p == 24 ? raw.substring(0, p) : String();
    if (job.length()) {
      int q = raw.indexOf('|', p + 1);
      String cmd = (q > p) ? raw.substring(p + 1, q) : raw.substring(p + 1);
      bool musicBusyNow = musicOwnsAmp;
      const bool scheduledCmd = cmd == "schedule_play" || cmd == "schedule_stop";
      if (scheduledCmd) {
        if (job == musicSeenJob) {
          AmpJob ack; ack.type = AMPREQ_SCHEDULE_ACK;
          strncpy(ack.id, job.c_str(), sizeof(ack.id) - 1);
          ampReqPush(ack);
          cmd = ""; // Retry acknowledgement, never repeat an applied command.
        } else if (speechJobQueued || alarmRinging || voiceListMode ||
            ((ampBusy() || streamActive) && !musicBusyNow)) {
          cmd = ""; // Busy: do not preempt speech, alarms or recording. Poll retries later.
        } else cmd = cmd == "schedule_play" ? "play" : "stop";
      }
      if (cmd == "inbox_play" || cmd == "inbox_stop") {
        if (job != musicSeenJob && voiceListMode != 3) {
          int r = q > p ? raw.indexOf('|', q + 1) : -1;
          if (cmd == "inbox_stop" || r > q) {
            ampStopPlay(); cancelInboxBatch();
            voiceListMode = 0; aiBatchCount = 0; aiLastCount = 0;
            musicSeenJob = job;
            AmpJob request;
            String fullId = "iv" + job;
            strncpy(request.id, fullId.c_str(), sizeof(request.id) - 1);
            if (cmd == "inbox_stop") {
              request.type = AMPREQ_INBOX_INTERRUPT;
              ampReqPush(request);
              oledToast("留言", "已停止播放", "");
            } else {
              request.type = AMPREQ_DOWNLOAD; request.kind = AMP_SPEECH; request.epoch = ampEpoch;
              String url = raw.substring(q + 1, r);
              strncpy(request.url, url.c_str(), sizeof(request.url) - 1);
              if (!ampReqPush(request)) musicSeenJob = "";
              oledShow("留言", raw.substring(r + 1), "正在准备…");
            }
            espEvent("[inbox] %s job=%s", cmd.c_str(), job.c_str());
          }
        }
      } else if (cmd == "stop") {
        if (job != musicSeenJob) {
          if (musicBusyNow || alarmRinging) {
            // oled-9.9：响铃时收到停止指令也按「停钟并报 done」处理；音乐是显式停止，不上报 paused。
            bool prevSilent = (musicFlags & MF_SILENT) != 0;
            if (!prevSilent) musicFlags |= MF_SILENT;
            ampStopPlay();
            if (!prevSilent) musicFlags &= (uint8_t)~MF_SILENT;
          }
          musicSeenJob = job;
          musicFlags &= (uint8_t)~MF_PAUSED_UI;
          musicBaseMs = 0;
          radioSubtitleClear();   // oled-9.78：显式停止时清掉残留字幕/歌词页
          if (scheduledCmd) { AmpJob ack; ack.type = AMPREQ_SCHEDULE_ACK; strncpy(ack.id, job.c_str(), sizeof(ack.id) - 1); ampReqPush(ack); }
          espEvent("[music] stop job=%s", job.c_str());
        }
      } else if (cmd == "pause") {
        if (!(musicFlags & MF_PAUSE_DONE)) {
          musicFlags |= MF_PAUSE_DONE;
          musicSeenJob = job;
          int r = raw.indexOf('|', q + 1);
          if (r > q) raw.substring(r + 1).toCharArray(musicScreenName, sizeof(musicScreenName));
          if (musicBusyNow) {
            ampStopPlay();   // 内部上报 paused(posMs)
          } else {
            // 音乐已处于暂停/未播：按当前断点补报，结束服务端的 pausePending
            String mid = "mu" + job;
            musicQueuePausedReport(mid.c_str(), musicBaseMs);
          }
          musicFlags |= MF_PAUSED_UI;
          radioSubtitleClear();   // oled-9.62：暂停即退出字幕，续播等新页再显示
          musicScreenUntil = millis() + 5000;
          espEvent("[music] pause cmd job=%s", job.c_str());
        }
      } else if (cmd == "play" || cmd == "resume") {
        const bool resumeCmd = (cmd == "resume");
        if (job != musicSeenJob && q > p) {
          int r = raw.indexOf('|', q + 1);
          if (r > q) {
            String url = raw.substring(q + 1, r);
            String name;
            uint32_t posMs = 0;
            if (resumeCmd) {
              int s2 = raw.indexOf('|', r + 1);
              if (s2 > r) {
                name = raw.substring(r + 1, s2);
                posMs = (uint32_t)strtoul(raw.substring(s2 + 1).c_str(), nullptr, 10);
              } else name = raw.substring(r + 1);
            } else name = raw.substring(r + 1);
            // oled-9.9：响铃时新点播音乐 = 先停闹钟并报 done 再放音乐；自动续播不抢闹钟。
            const bool stoppedAlarmForMusic = alarmRinging && !resumeCmd;
            bool canStart;
            if (resumeCmd) {
              // 续播：必须播放通道空闲，且不处于应答/列表；留言批量播完后的空闲列表可退出后续播。
              // speechJobQueued 拦住“刚暂停音乐、语音还排在队列里”的窗口，避免音乐抢先恢复。
              canStart = !ampBusy() && !streamActive && !speechJobQueued && !alarmRinging
                  && (voiceListMode == 0 || voiceListMode == 2);
            } else {
              canStart = !speechJobQueued && ((!ampBusy() && !streamActive && !voiceListMode) || musicBusyNow || stoppedAlarmForMusic);
            }
            if (canStart) {
              if (musicBusyNow) {
                // 换曲/新点播：静默停旧曲（不上报 paused），旧 job 的断点直接丢弃
                bool prevSilent = (musicFlags & MF_SILENT) != 0;
                if (!prevSilent) musicFlags |= MF_SILENT;
                ampStopPlay();
                if (!prevSilent) musicFlags &= (uint8_t)~MF_SILENT;
              } else if (stoppedAlarmForMusic) {
                espEvent("[music] preempt alarm for job=%s", job.c_str());
                ampStopPlay();
              }
              if (voiceListMode == 2) { voiceListMode = 0; toastUntil = 0; }
              AmpJob request;
              request.type = AMPREQ_DOWNLOAD; request.kind = AMP_SPEECH; request.epoch = ampEpoch;
              String fullId = "mu" + job;
              strncpy(request.id, fullId.c_str(), sizeof(request.id) - 1);
              strncpy(request.url, url.c_str(), sizeof(request.url) - 1);
              if (ampReqPush(request)) {
                name.toCharArray(musicScreenName, sizeof(musicScreenName));
                musicBaseMs = resumeCmd ? posMs : 0;
                diagPlayFrames = 0;           // 本次播放位置从 0 起算（续播基数为 musicBaseMs）
                diagPlayStartMs = 0;
                musicFlags &= (uint8_t)~MF_PAUSED_UI;
                musicScreenUntil = millis() + 5000;   // 状态变化短暂提示，不长期占屏
                musicSeenJob = job;
                musicFlags &= (uint8_t)~MF_PAUSE_DONE;
                musicFlags |= MF_OWNS;
                // oled-9.78：电台与音乐都可能有字幕/歌词页；换台/换曲时旧页在停播里清干净。
                musicIsRadio = url.indexOf("/radio/stream") >= 0;
                if (scheduledCmd) { AmpJob ack; ack.type = AMPREQ_SCHEDULE_ACK; strncpy(ack.id, job.c_str(), sizeof(ack.id) - 1); ampReqPush(ack); }
                if (resumeCmd) {
                  AmpJob rr;
                  rr.type = AMPREQ_MUSIC_RESUMED;
                  strncpy(rr.id, fullId.c_str(), sizeof(rr.id) - 1);
                  ampReqPush(rr);             // 让服务端退出“被打断暂停”状态
                }
                espEvent("[music] %s job=%s pos=%ums", resumeCmd ? "resume" : "play", job.c_str(), (unsigned)musicBaseMs);
              }
            }
          }
        }
      }
      // oled-9.62 / 9.78：第二行是电台字幕页或音乐歌词页。必须和当前 job 对齐，切台/换曲后旧页直接丢弃。
      if (subLine.startsWith("sub|")) {
        int a = 4;
        int b = subLine.indexOf('|', a);
        int c = b > 0 ? subLine.indexOf('|', b + 1) : -1;
        if (b > a && c > b) {
          String sJob = subLine.substring(a, b);
          uint32_t seq = (uint32_t)strtoul(subLine.substring(b + 1, c).c_str(), nullptr, 10);
          if (sJob == job && seq != radioSubSeq) {
            String txt = subLine.substring(c + 1);
            txt.replace("~", "\n");
            txt.toCharArray(radioSubText, sizeof(radioSubText));
            radioSubSeq = seq;
            radioSubActive = true;
            radioSubUntil = millis() + 15000;
            musicScreenUntil = 0;   // 字幕优先，别让音乐屏的 5s 提示盖回来
            espEvent("[sub] show seq=%u own=%d st=%d off=%d", (unsigned)seq,
                     musicOwnsAmp ? 1 : 0, streamActive ? 1 : 0, screenOff ? 1 : 0);
            // oled-9.66 诊断：进入这里的下一步就是 drawMain 的字幕分支，用来区分
            // 「分支没进」和「画了但被覆盖/面板没亮」。
            espEvent("[sub] draw seq=%u", (unsigned)seq);
            // oled-9.64：屏已熄时，新字幕自动点亮（长时间无人时 PIR 可能已把屏关掉）。
            if (screenOff) wakeScreen();
            else drawMain();
          }
        }
      }
    }
  }
  applyNetSnapshot();
  if (aiRemoteToken.length() && aiRemoteToken != aiRemoteSeen) {
    aiRemoteSeen = aiRemoteToken;
    aiRemoteToken = "";
    String claim;
    uint32_t claimAt = millis();
    bool claimed = getText("/api/device/esp/ai-reply/remote-claim?deviceId=" + deviceId
                           + "&token=" + aiRemoteSeen, claim);
    // oled-8.00：新服务端下发 recordvad|sid（VAD 自动收尾），仍兼容旧 record5|sid。
    // oled-9.59：recordmsg|秒 → 统一采集通道的单声道录音，固定时长直传（后台远程点测试用）。
    bool vadClaim = claim.startsWith("recordvad|");
    bool fixedClaim = claim.startsWith("record5|");
    bool fixedAiClaim = claim.startsWith("recordfixed|");
    bool msgClaim = claim.startsWith("recordmsg|");
    if (claimed && (vadClaim || fixedClaim || fixedAiClaim || msgClaim) && millis() - claimAt < 10000) {
      if (deviceRole == "slave" || recBusy || recPhase != REC_IDLE || aiPendingUntil
          || voiceListMode || ampUiState || streamActive || otaInProgress
          || PIN_I2S_MIC_BCLK < 0 || PIN_I2S_MIC_SD < 0) {
        espEvent("[ai-remote] rejected busy-or-no-mic sid=%u msg=%d", (unsigned)aiSid, msgClaim ? 1 : 0);
      } else if (msgClaim) {
        // 远程现场录音：与本地录音同一条非阻塞采集（单声道 + 后台固定增益），
        // 只是固定时长收尾并跳过试听/倒计时直接上传，录音文件与训练集完全同源。
        uint32_t msgSec = constrain((uint32_t)strtoul(claim.substring(10).c_str(), nullptr, 10), 1U, 30U);
        espEvent("[rec-remote] start sec=%u", (unsigned)msgSec);
        recRemoteSend = true;
        aiRemoteCapture = true;    // 复用远程采集的界面文案与固定时长收尾
        aiRemoteVad = false;
        aiRemoteFixedSec = msgSec;
        kwsStartCapture();
        if (!recBusy) {            // 启动被守卫拒绝：清掉远程标记，避免污染下一次录音
          recRemoteSend = false;
          aiRemoteCapture = false;
          aiRemoteFixedSec = 0;
        }
      } else if (fixedAiClaim) {
        // 固定时长 AI 提问：复用真实提问采集链路（常驻 I2S、240ms 预录、单声道、
        // recPostProcess、/audio?purpose=ai、原始提问历史），只是关闭 VAD 并在指定秒数收尾。
        uint32_t fixedSec = constrain((uint32_t)strtoul(claim.substring(12).c_str(), nullptr, 10), 1U, 30U);
        aiTalkToggle(false);
        if (recBusy && recCapMicOpen && recIsAi) {
          aiRemoteCapture = true;
          aiRemoteVad = false;
          aiRemoteFixedSec = fixedSec;
          espEvent("[ai-trace] sid=%u remote-record-start mode=fixed sec=%u", (unsigned)aiSid,
                   (unsigned)fixedSec);
          drawRecCapture();
        } else {
          aiRemoteCapture = false;
          aiRemoteVad = false;
          aiRemoteFixedSec = 0;
          espEvent("[ai-remote] rejected mic-start-failed sid=%u", (unsigned)aiSid);
        }
      } else {
        uint32_t floorSid = (uint32_t)strtoul(claim.substring(vadClaim ? 10 : 8).c_str(), nullptr, 10);
        if (floorSid > aiSid) aiSid = floorSid;
        aiTalkToggle(vadClaim);   // 与物理「说完自动提交」同一个入口，静音检测必定武装
        if (recBusy && recCapMicOpen && recIsAi) {
          aiRemoteCapture = true;
          aiRemoteVad = vadClaim;
          espEvent("[ai-trace] sid=%u remote-record-start mode=%s", (unsigned)aiSid,
                   vadClaim ? "vad" : "fixed5");
          drawRecCapture();
        } else {
          aiRemoteCapture = false;
          aiRemoteVad = false;
          recIsAi = false;
          espEvent("[ai-remote] rejected mic-start-failed sid=%u", (unsigned)aiSid);
        }
      }
    } else espEvent("[ai-remote] cancelled expired-consumed-or-network");
  }
  // oled-12.11：来电 / 忙提示事件邮箱（控制 WS 事件只写邮箱，主循环消费）
  if (callEvNoticePending) {
    char notice[160] = {0};
    portENTER_CRITICAL(&callEvMux);
    strncpy(notice, callEvNotice, sizeof(notice) - 1);
    callEvNotice[0] = 0;
    callEvNoticePending = false;
    portEXIT_CRITICAL(&callEvMux);
    callNoticeText = notice;
    callNoticeUntil = millis() + 5000;
    callBusyTone();
    drawMain();
  }
  if (callEvStartPending) {
    char mode[16] = {0}, tok[49] = {0}, number[16] = {0}, nm[32] = {0}, ring[256] = {0};
    portENTER_CRITICAL(&callEvMux);
    strncpy(mode, callEvMode, sizeof(mode) - 1);
    memcpy(tok, callEvToken, 49);
    strncpy(number, callEvNumber, sizeof(number) - 1);
    strncpy(nm, callEvName, sizeof(nm) - 1);
    strncpy(ring, callEvRingUrl, sizeof(ring) - 1);
    callEvMode[0] = 0; callEvToken[0] = 0; callEvNotice[0] = 0;
    callEvStartPending = false;
    portEXIT_CRITICAL(&callEvMux);
    if (strcmp(mode, "incoming") == 0 && tok[0]) {
      if (callMode != CALL_NONE || callTalkActive || callTestActive) {
        // 设备正忙（拨号页/通话中/回声测试）：直接拒接，让主叫听忙音
        postJson("/api/device/esp/talk/end",
                 "{\"deviceId\":\"" + deviceId + "\",\"token\":\"" + String(tok) + "\",\"reason\":\"设备正忙\"}");
      } else {
        callPreemptAudio();
        callExit(false);
        callMode = CALL_INCOMING;
        callIncomingToken = tok;
        callIncomingNumber = number;
        callIncomingName = nm;
        callRingUrl = ring;
        callRingUntil = millis() + 60000UL;   // 响铃 60 秒
        callSp[0].fetchedAt = 0;              // 立即拉来电页配置
        if (ring[0]) {
          portENTER_CRITICAL(&callEvMux);
          strncpy(callRingDownloadUrl, ring, sizeof(callRingDownloadUrl) - 1);
          callRingDownloadUrl[sizeof(callRingDownloadUrl) - 1] = 0;
          callRingDownloadPending = true;
          callRingDownloadDone = false;
          portEXIT_CRITICAL(&callEvMux);
        } else {
          callRingDownloadDone = true;        // 未配音乐库铃声 → 本地提示音
        }
        espEvent("[call] incoming num=%s name=%s ring=%.64s", number, nm, ring);
        drawMain();
      }
    }
  }
  // oled-12.12：先处理 start 再处理 end（与控制 WS 事件顺序一致），凭 token 匹配，
  // 避免旧会话的 talk_end 误清新来电。
  if (callEvEndPending) {
    char endTok[49] = {0};
    portENTER_CRITICAL(&callEvMux);
    memcpy(endTok, callEvEndToken, 49);
    callEvEndToken[0] = 0;
    callEvEndPending = false;
    portEXIT_CRITICAL(&callEvMux);
    // oled-12.15：token 解析不到时也退出来电页（服务端每设备只有一个当前会话，
    // talk_end 即表示本会话结束，避免邮箱解析异常导致来电页卡住/继续响铃）。
    if (callMode == CALL_INCOMING && (!endTok[0] || callIncomingToken == endTok)) {
      if (callMode) callExit(true);
      drawMain();
      espEvent("[call] end-by-server tok=%.12s", endTok);
    }
  }
  // 来电 60 秒超时 / 铃声循环（按设备独立铃声）
  if (callMode == CALL_INCOMING) {
    if (millis() >= callRingUntil) {
      String tok = callIncomingToken;
      callExit(true);
      postJson("/api/device/esp/talk/end",
               "{\"deviceId\":\"" + deviceId + "\",\"token\":\"" + tok + "\",\"reason\":\"超时未接听\"}");
      drawMain();
    } else if (!callRingQueued && !callTalkActive && !recBusy && recPhase == REC_IDLE) {
      uint8_t *wav = nullptr;
      size_t len = 0;
      if (callRingWav && callRingWavLen > 44) {
        wav = (uint8_t *)ps_malloc(callRingWavLen);
        if (wav) { memcpy(wav, callRingWav, callRingWavLen); len = callRingWavLen; }
      } else if (callRingUrl.length() == 0 || callRingDownloadDone) {
        wav = callToneWav(660, 500, 500, 2, 9000, &len);
      }
      if (wav && callPlayWav(wav, len, "ring")) callRingQueued = true;
    }
  }
  // 拨号页 20 秒无新操作自动退出
  if (callMode == CALL_DIAL && callDialAt && millis() - callDialAt >= 20000UL) {
    callExit(true);
    drawMain();
  }
  // oled-9.79：回声消除远程拨打测试领取（与 ai_reply 远程测试完全独立）。
  if (callTestWakePending) {
    char t[49] = {0};
    portENTER_CRITICAL(&ctrlWakeMux);
    memcpy(t, callTestWakeToken, 49);
    callTestWakeToken[0] = 0;
    callTestWakePending = false;
    portEXIT_CRITICAL(&ctrlWakeMux);
    if (t[0] && callTestSeen != t) callTestToken = t;
  }
  if (callTestToken.length() && callTestToken != callTestSeen) {
    callTestSeen = callTestToken;
    callTestToken = "";
    String claim;
    uint32_t claimAt = millis();
    bool claimed = getText("/api/device/esp/call-test/claim?deviceId=" + deviceId
                           + "&token=" + callTestSeen, claim);
    if (claimed && claim.startsWith("calltest|") && millis() - claimAt < 10000) {
      // "calltest|" 长度 9，首个 '|' 在索引 8；从 9 开始找会漏掉第一个分隔符。
      int p0 = claim.indexOf('|');
      int p1 = p0 >= 0 ? claim.indexOf('|', p0 + 1) : -1;
      int p2 = p1 >= 0 ? claim.indexOf('|', p1 + 1) : -1;
      int p3 = p2 >= 0 ? claim.indexOf('|', p2 + 1) : -1;
      if (p0 == 8 && p1 > p0 + 1 && p2 > p1 && p3 > p2) {
        String tone = claim.substring(p0 + 1, p1);
        uint32_t sec = (uint32_t)strtoul(claim.substring(p1 + 1, p2).c_str(), nullptr, 10);
        bool useAec = claim.substring(p2 + 1, p3) == "1";
        uint32_t delayMs = (uint32_t)strtoul(claim.substring(p3 + 1).c_str(), nullptr, 10);
        if (deviceRole == "slave" || recBusy || recPhase != REC_IDLE || aiPendingUntil
            || voiceListMode || ampUiState || streamActive || ampBusy() || otaInProgress
            || callTestActive || callTestUploading || callTalkActive
            || PIN_I2S_MIC_BCLK < 0 || PIN_I2S_MIC_SD < 0 || PIN_I2S_AMP_BCLK < 0) {
          espEvent("[call] rejected busy-or-no-audio sec=%u", (unsigned)sec);
          callTestFailReason = "设备正忙或音频硬件不可用";
        } else if (!callTestStart(tone, sec, useAec, delayMs)) {
          espEvent("[call] start rejected");
        }
      } else espEvent("[call] claim malformed len=%u head=%.80s",
                      (unsigned)claim.length(), claim.c_str());
    } else espEvent("[call] claim expired-or-network");
  }
  // oled-9.90：全双工对讲领取（与 call-test / ai_reply 完全独立）。
  if (callTalkWakePending) {
    char t[49] = {0};
    portENTER_CRITICAL(&ctrlWakeMux);
    memcpy(t, callTalkWakeToken, 49);
    callTalkWakeToken[0] = 0;
    callTalkWakePending = false;
    portEXIT_CRITICAL(&ctrlWakeMux);
    if (t[0] && callTalkSeen != t) callTalkToken = t;
  }
  if (callTalkToken.length() && callTalkToken != callTalkSeen) {
    callTalkSeen = callTalkToken;
    callTalkToken = "";
    String claim;
    uint32_t claimAt = millis();
    bool claimed = getText("/api/device/esp/talk/claim?deviceId=" + deviceId
                           + "&token=" + callTalkSeen, claim);
    if (claimed && claim.startsWith("calltalk|") && millis() - claimAt < 10000) {
      int p0 = claim.indexOf('|');
      int p1 = p0 >= 0 ? claim.indexOf('|', p0 + 1) : -1;
      int p2 = p1 >= 0 ? claim.indexOf('|', p1 + 1) : -1;
      if (p0 == 8 && p1 > p0 && p2 > p1) {
        uint32_t delayMs = (uint32_t)strtoul(claim.substring(p0 + 1, p1).c_str(), nullptr, 10);
        bool useAec = claim.substring(p1 + 1, p2) == "1";
        String sid = claim.substring(p2 + 1);
        // oled-12.11：呼叫权限最高，可打断电台/音乐/AI应答/留言播放与录音采集。
        if (deviceRole == "slave" || otaInProgress
            || callTestActive || callTestUploading || callTalkActive
            || PIN_I2S_MIC_BCLK < 0 || PIN_I2S_MIC_SD < 0 || PIN_I2S_AMP_BCLK < 0) {
          espEvent("[talk] rejected busy-or-no-audio sid=%s", sid.c_str());
          callTalkFailReason = "设备正忙或音频硬件不可用";
        } else {
          callPreemptAudio();
          if (recBusy || recPhase != REC_IDLE) recDiscard(true);
          // oled-12.14：接通即退出来电页/拨号页并停铃声，否则来电页会一直盖住通话页，
          // 且来电 60 秒超时分支会在通话中误掐断。
          if (callMode) callExit(false);
          if (!callTalkStart(delayMs, useAec, sid.c_str())) {
            espEvent("[talk] start rejected sid=%s", sid.c_str());
          }
        }
      } else espEvent("[talk] claim malformed head=%.80s", claim.c_str());
    } else espEvent("[talk] claim expired-or-network");
  }
  // 新留言提示：录音/试听期间先不打断，等这轮结束再提示。
  if (inboxNotifyPending && recPhase == REC_IDLE) {
    inboxNotifyPending = false;
    ampBeep();
    oledToast("新的语音留言", String(inboxNotifyCount) + " 条未读",
              "按「新留言」查看", 3500);
  }
  // 空闲时把还没缓存的页补齐，之后翻页全部命中本地缓存。
  schedulePrefetch();

#if defined(CONFIG_IDF_TARGET_ESP32C6)
  // 动作执行完（只开射频的那次唤醒）：停留一小会儿让人看清结果就回睡，
  // 不等 sleepSeconds。对电池机来说这是每次按键的耗电大头。
  if (actionSleepAt && (int32_t)(millis() - actionSleepAt) >= 0) {
    actionSleepAt = 0;
    Serial.println("[sleep] action done, back to sleep");
    enterDeepSleep(true);   // 静默入睡：不再画 Sleep 页、不多等 0.4 秒
  }
  // 从机电池休眠：按键/人在场会刷新 lastActivityAt；OTA 中或待自动更新时不睡。
  if (deviceRole == "slave" && sleepSeconds > 0 && !otaInProgress
      && !(autoUpdate && fwAvailable)
      && (int32_t)(millis() - sleepHoldUntil) > 0
      && millis() - lastActivityAt > (uint32_t)sleepSeconds * 1000UL) {
    enterDeepSleep();
  }
#endif

  // 空闲回首页（页面级配置）：超过 idleSeconds 没有按键就回到第 1 页。
  if (idleSeconds > 0 && currentPage != 1
      && millis() - lastActionAt > (uint32_t)idleSeconds * 1000UL) {
    lastActionAt = millis();
    switchPageLocal(1);
  }

  // 自动更新：排队时间到且仍在线才写 Flash（失败后由冷却期避免死循环）
  if (autoOtaAt && millis() >= autoOtaAt) {
    autoOtaAt = 0;
    if (fwAvailable && WiFi.status() == WL_CONNECTED) {
      Serial.println("[ota] auto update start");
      runOta();
    }
  }

  tickMarquee();   // E3：~10fps 分速滚动（仅超长文本触发）

  // 「思考中…」的「已等待 N 秒」必须每秒走一格（7.90 修）。
  // 这个刷新过去是**顺带**来的：跑马灯按 scr* 判超宽，只要当前页正文够长就 10fps
  // 重画，思考屏跟着被刷到。7.90 把跑马灯改成「只重画屏上真实超宽的行」后，
  // 思考屏三行都短 → 再没人画它，秒数就冻在 0。这里给它自己的 1 秒节拍，
  // 不依赖跑马灯，也不动 5s 定时（那段在思考期本来就跳过 drawMain）。
  static uint32_t lastThinkDraw = 0;
  if (aiPendingUntil && (int32_t)(aiPendingUntil - millis()) > 0
      && millis() - lastThinkDraw >= 1000) {
    lastThinkDraw = millis();
    // drawMain 内部优先画思考屏，并会按优先级避开录音/列表/toast，不会盖错屏。
    if (!toastUntil) drawMain();
  }

  // 语音播放状态由网络任务置位，这里统一刷屏（避免两个任务同时操作 I2C）。
  static uint32_t ampUiSeen = 0;
  if (ampUiSeq != ampUiSeen) {
    ampUiSeen = ampUiSeq;
    uint8_t st = ampUiState;
    // oled-12.12：来电/拨号/通话/忙提示期间，铃声与忙音的 ampUiState 变化
    // 不得弹「语音 播放中」覆盖特殊页（否则两屏互抢、一直闪）。
    if (callMode != CALL_NONE || callTalkActive || callNoticeUntil) {
      toastUntil = 0;
      drawMain();
    }
    else if (voiceListMode == 3) {
      // 智能应答：主角是「当前句文字」，不能被通用「语音/播放中」盖掉。
      // 每次状态变化重画当前句；播完(st=0)交由 ampFinishPlay 推进/回主界面。
      toastUntil = 0;
      if (st == 2) aiShownPage = voiceListSel;
      if (st != 0) showVoiceList();
    }
    else if (musicOwnsAmp || String(ampCur.id).startsWith("mu")) {
      toastUntil = 0;
      if (st == 2) musicScreenUntil = millis() + 5000;
      drawMain();
    }
    else if (st == 1) oledToast("语音", "下载中…", "", 60000);
    else if (st == 2) oledToast("语音", "播放中", "", 60000);
    else { toastUntil = 0; drawMain(); }
  }

  if (aiAnswerHoldUntil && (int32_t)(millis() - aiAnswerHoldUntil) >= 0) {
    aiAnswerHoldUntil = 0; voiceListMode = 0;
    if (aiContinuous) aiMemoryLog("idle");
    aiContinuous = false; drawMain();
  }
  if (musicScreenUntil && (int32_t)(millis() - musicScreenUntil) >= 0) {
    musicScreenUntil = 0; drawMain();
  }
  // oled-9.62：电台字幕 15 秒没有新页就自动清屏并退回音乐屏/主屏（断流、停播兜底）。
  if (radioSubActive && (int32_t)(millis() - radioSubUntil) >= 0) {
    radioSubtitleClear();
    drawMain();
  }
  static uint32_t lastDraw = 0;
  // 「思考中」等待期：保持占屏，超时自动退出（心跳 20s，留 75s 兜底）。
  if (aiPendingUntil) {
    if (millis() > aiPendingUntil) {
      aiPendingUntil = 0;
      toastUntil = 0;
      oledToast("暂未收到回答", "请稍后重试", "", 3000);
    }
  }
  if (toastUntil && millis() > toastUntil) {
    toastUntil = 0;
    if (!aiPendingUntil) drawMain();
  }
  if (millis() - lastDraw > 5000) {
    lastDraw = millis();
    // 思考中屏幕归「思考中…」；（播放中 drawMain 会自动 showVoiceList 当前句）
    if (!toastUntil && !aiPendingUntil) drawMain();
    // 放在联网之后打印：USB 原生串口在复位时会重新枚举，启动最早那几行常丢失。
    static const char *wakeNames[] = {"cold", "pir", "button", "timer"};
    Serial.printf("[boot] wake=%s slot=%d reset=%d\n",
                  wakeNames[wakeReason <= 3 ? wakeReason : 0], wakeSlotHit,
                  (int)esp_reset_reason());
    Serial.printf("online ip=%s rssi=%d heap=%u\n", WiFi.localIP().toString().c_str(),
                  WiFi.RSSI(), (unsigned)ESP.getFreeHeap());
  }
}

// 手势配置让 NetSnapshot 涨到约 3.3KB，applyNetSnapshot 会整份拷贝。
// 默认 loop 任务栈仅 8KB，首帧应用快照时溢出（Double exception → 重启循环）。
// 必须放在文件末尾：函数定义若出现在前部，会把 Arduino 自动生成的函数原型
// 插到结构体声明之前，导致大量 “cannot be used as a function” 编译错误。
SET_LOOP_TASK_STACK_SIZE(16 * 1024);

