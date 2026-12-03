# 项目长期记忆（potatokid_clipboard）

完整约定见根目录 `rules.md`；部署前先确认。逐日踩坑见 `.workbuddy/memory/YYYY-MM-DD.md`。

## 术语对照（用户口径，勿替换）
home端/中控端=`pscreen_home`；tv端=`potatokid_screen`；本地服务/数据服务=`pscreen_server/server`；应用服务=`app_server`；**备份同步机=`ssh 100.83.142.107`（pscreen-sync，只同步 aliyun 数据与源码，不开 my-server，作为 aliyun 不续费后的本地后备）**；生产服务=`ssh aliyun`（三端直连 8.163.140.176:3000）；远程/yuntu=`ssh yuntu`。

## 部署铁律
- 所有服务用 **pm2**；**先改源码再部署**，绝不在部署机上直接改文件。
- `yuntu`=root@143.203.52.132（honghao 直连被 reset）：root 登录后 `sudo -u honghao pm2 ...`（`pm2 -u honghao` 连错空守护）。app-server 在 `/home/honghao/services/app_server`，静态 `web/`→`build/web/`，端口 47292。
- **`100.83.142.107`（pscreen-sync）**：直接 honghao 登录；非交互 ssh 需 `export PATH="$HOME/.npm-global/bin:$PATH"; export PM2_HOME=/home/honghao/.pm2`。**此机不开 my-server、不跑 3000 服务**（2026-12-02 用户明确）；pm2 里只有 `pscreen-sync`（同步 aliyun 数据与源码的备份机）。它是 aliyun 不续费后的数据后备，不要再把它当部署目标或尝试 restart my-server。
- `server/*.js`→`/home/honghao/services/tools/server/`；`web/admin.html`→`build/web/admin.html`（machines.json 在 `datas/admin/`）。
- Windows CRLF vs Linux LF：比对 `diff --strip-trailing-cr`；上传前 `tr -d '\r'`、`node --check`、备份、`install -m` 保权限、md5 对齐后再重启。
- 契约改动（客户端 API）必须同步部署服务端，否则新旧错配（已踩两次）。
- **部署前先 `git fetch`**：部署机共享，远端有新提交须先本地合并再上传（2026-11-20 曾回退别人的 admin.js）。
- 家长端管理接口：`POST /api/admin/login` 拿 `pk_admin` cookie，需 `username`+`password` 两字段；machines.json 被心跳持续写，md5 不同≠残留，清理走接口。
- 生产机 `ssh aliyun`=8.163.140.176（Ubuntu 26.04，pm2 `my-server` fork，3000）；`ssh aliyun-test`=8.148.177.121（HA 8123 在此，pscreen_server 已停，旧 `my-server` 建议 stop 不删，避免双机写 machines.json）。

## 固件编译环境（Windows 本机没有 arduino-cli）
- **编译/语法验证在 `ssh 100.83.142.107`（pscreen-sync 机）上做**：该机也能 `ssh yuntu` / `ssh aliyun`。
- arduino-cli 在 `~/.local/bin/arduino-cli`（非交互 ssh 需 `export PATH="$HOME/.local/bin:$PATH"`），版本 1.6.0；ESP32 core `esp32:esp32` 3.3.12；U8g2 2.36.19（装在该机 `~/Arduino/libraries`）。
- 编译命令：把源码（含真实 `secrets.h`，git 里没有）传到该机临时目录，再 `arduino-cli compile --fqbn esp32:esp32:esp32s3:FlashSize=16M,PSRAM=opi,CDCOnBoot=default,UploadSpeed=921600,PartitionScheme=no_fs <dir>`（**不加 `--upload`** 即只验证语法）。Windows→该机传文件用 `tr -d '\r'` 去 CRLF。原版固件直接 `git show HEAD:...` 会因缺 secrets.h 报 SECRET_* 未定义，属预期。

## 客户端 / 编译
- 设备型号：WS 握手上报一次，取不到返回空串；禁 `Process.run` 调 ps（闪黑框），用 FFI 注册表/sysfs；`device_info_plus ^13.3.0` + `win32_registry ^3.0.3`。
- parent APK：`flutter build apk --debug --flavor parent --dart-define=APP_FLAVOR=parent`（两参数缺一不可）。
- **触屏只跑 `phone` flavor（用户明确）**：`tv`=电视/电视盒子，无触屏只有遥控。`flutter build apk --debug --flavor phone --dart-define=APP_FLAVOR=phone`，装 `app-arm64-v8a-phone-debug.apk`（包名 `screen.potatokid.tools.phone`，与 tv 共存；启动 `screen.potatokid.tools.phone/.MainActivity`）。
- **装机必核 md5**：无 flavor 的 `app-debug.apk` 是历史残留（applicationId=`screen.potatokid.tools`，与 tv 同包名），覆盖安装会静默跑旧代码——"改了没生效"元凶。装完 `md5sum` 对齐并查 `versionName`。
- **Flutter 打包必加 `--no-tree-shake-icons`**（`json_card_renderer.dart` 非常量 IconData）。
- adb：Git Bash 加 `MSYS_NO_PATHCONV=1`；install/pull 本地路径用 Windows 反斜杠。
- **后台播放仅桌面端开放（用户明确）**：桌面失焦不算真后台，闸门解除照常出声；移动端按真实生命周期。判定 `defaultTargetPlatform` in [windows,linux,macOS]（`live_player_widget.dart` 的 `_allowBackgroundPlayback`）。
- 我的页目标设备联动：`parental_mine_tab.dart`/`parental_unlock_section.dart`；断言设备名用 `findsWidgets`；变更前同步 `docs/parent-app-redesign-prototype.html`。
- TV 全量 `flutter test` 恒有 5 个历史基线失败（`main_app_profile_readonly_test` 3 + `parental_lock_overlay_test` 2），非回归。

## HA / ESP
- HA 取数：WS auth token 在顶层；`/api/states` 无 area/device → 走 WS 注册表；area 无层级，家名按区域名首个空格切。
- ESP 动作动态解析 `server/ha_catalog.js`（cover/lock/button/valve/vacuum），存储仍 `toggle/turn_on/turn_off/run`；ESP 设备 `kind===''`；按键路径 `POST /api/device/esp/press`；admin 口令 `123456`。
- 设备类型识别：**admin 显式分类**（deviceType+绑定实体）为唯一真源，home/ESP 共用字典层 `server/deviceTypes.js`（覆盖层 `datas/admin/deviceTypes.json`，公开读 `/api/device/device-types`）；home 直连 HA WS 的实时通道不共用。home 端 `device_type_dictionary.dart` 的 `isExplicitlyOtherType()` 注入 13 个 Summary tryBuild 消歧。带参动作在 `callHaService` 算好值下发。
- admin.html：下拉挂 `document.body`+`position:fixed`；滚动 `menu.contains(target)` 不关；blur 排除 body；中文前缀剥离；表头 sticky 实体色；表格 fixed 布局+完整换行（禁省略号/title）；房间筛选带「家」。
- OLED：三色单色屏，无灰阶/虚线；层次靠字号+留白+反白块；跑马灯仅超长触发、分速（0.45/0.75/1.1/1.6×，基准 15px/s）；顶栏=页码+IP(仅已连接)+WiFi，IP 必用 `WiFi.localIP()`。Flash 16MB 但 `no_fs` 表只用前 4MB。固件当前 `oled-7.30`，已含录音试听/倒计时、本机录音/新留言列表（打开即播全部未读、旧→新连播、其它键可中断）、433 可绑录音动作。编译命令见 `esp_devices/README.md`。
- 原型：`docs/esp-screen-{admin,display}-prototype.html`、`docs/esp-device-type-prototype.html`、`docs/esp-smart-tab-prototype.html`。
- **主机/从机 ≠ 芯片型号（用户明确，勿混用）**：角色由 `deviceRole`（NVS `cfg.role`）决定——master 常供电、直连并给从机做 ESP-NOW 中继；slave 电池供电、可深睡、经主机中继（`ino:468-479`）。芯片只决定 OTA 轨（`esp32s3`/`esp32c6`，`admin.js:6458-6459`）。录音/播放属主机能力：从机录音被 `recordAndUpload()` 显式拒绝（`ino:2171-2173`），后台一般不给从机配语音动作。分析与方案一律用「主机/从机」口径，不要用 S3/C6 代替。

### ESP 语音留言交互（2026-12-02 分析，未改代码）
- 现状：设备 9 个录音语音动作 = `record`(试听+10s倒计时自动发)/`record_quick`(立即发)/`rec_send`/`rec_delete`/`rec_list`(本机录音)/`rec_inbox`(家长留言)/`rec_prev`/`rec_next`/`rec_play`。服务端 `ESP_REC_MODES`、后台下拉 `ESP_REC_MODE_LABELS`、固件 `handleRecAction()`。
- **现状按键成本**：听 1 条留言 2 次（列表+播放）、听 N 条 2N 次；根因 `moveVoiceList()` 只切条不播、`playVoiceListCurrent()` 只播不切条，两个函数被做成两个键。
- 推荐方案「按键即出声」：`rec_inbox`/`rec_list` 打开即播最新；`rec_prev`/`rec_next` 切条即播；`rec_play` 保留为重播。听 N 条=N 次。仅改固件语义，后台动作名不变。发送端对称改造：家长松开→试听→发送/重录（`voice_message_page.dart` 目前松开即发）；设备试听后按发送键确认（取消 10s 强发）。
- **关键约束**：`ampPlayWav()`（ino ~2435）是**阻塞式整段播放**（最长 30s 主循环不跑），录音试听 `serviceRecSession()` 是分块非阻塞。故"播放中跳过/暂停"需二期把播放改非阻塞，不在一期范围。
- **落地状态（2026-12-03）**：以上均已实现且超出原方案——非阻塞播放（`ampStartPlay`/`serviceAmpPlayback`/`ampFinishPlay`）、打开即播、切条即播、留言/录音各自独立 4 键、录音 3 键（录音/立即发送/丢弃）。**7.30 起「新留言」打开即播全部未读**：服务端 `/api/device/esp/inbox` 按时间倒序返回，固件 `buildInboxBatch()` 从尾部往前收集未读索引（旧→新），播完一条由 `ampFinishPlay()` 自动推进；无未读只播最新一条；任何其它语音键经 `handleRecAction()` 中断，已播标已读、未播保持未读。屏显/后台文案统一「新留言」，不标家长/孩子身份。

## 直播录制（2026-11-17）
- 方案 `docs/tv-recording-plan.md`；纯 Dart 下 HLS 分片拼 .ts（不用 ffmpeg），录原始源，前台边看边录，切台/退出/退后台自动停，parentOnly。
- 核心在共享包 `packages/pscreen_screen/lib/features/iptv/application/recording/`（无 UI 层，靠 ValueNotifier+onEvent）。切源三级：manual 拦截、reload 放行、auto 停录保播放；signature=频道名+源索引+源列表。
- 存储默认 app 私有目录；SAF 选目录经两端 `RecordingStorageChannel.kt`（通道 `potatokid/recording`）；低空间（默认 512MB）停录，单文件 2GB。入口 TV 胶囊「录制中心」→/recording；覆盖路由须自挂祖先 Focus，返回键 `PopScope(canPop:false)`+280ms 去重直接 `AppRouter.pop()`。

## 版本发布 / 更新
- **三 flavor（tv/phone/board）release 不加 `--split-per-abi`**：gradle 的 `splits{abi}` 已产分包且无偏移；`upload_parent_apks.mjs` 对 screen 自动取消 `ABI_BUILD_OFFSET`。旧三轨 18/1018/2018 偏移已废弃。
- **统一 build 必须 >2018 递增**（服务端 `assertBuildMonotonic`）；发布只需 `YUNTU_BUILD=<递增数字>`。只用 release，正式签名 `6b8a0bac…`；静态侧载 `/static/apks/`（47293）。admin 凭据用 root 读 `secret.key`+`db.json` 现签 `pk_app_admin`。
- 更新提示：`UpdatePromptGate` 下载完只出 6s SnackBar，`AppUpdatePromptStore` 按 appId+releaseId 跨重启去重；强更走 `ForceUpdatePage`。

## 现场日志排障（2026-12-03）
- 日志落盘：`LogFileSink`（`getApplicationDocumentsDirectory()/logs/`，5份×5MB、启动新文件、内存缓冲200条），TV/Home 双端 main 均挂 Flutter 错误钩子。**App 编译需用户明确指令**。
- 设置页「上传日志」：共享包 `LogUploadService` 把 `pscreen_*.log` 打 zip（含 buffered.log）→ `POST http://143.203.52.132:47292/api/files/mirror`（47293 `/files` 是管理页，同一文件库）。文件名 `flavor_appname_设备型号_时间.zip`。令牌取 `.env` 的 `LOG_UPLOAD_TOKEN`（源=yuntu `datas/app_update/server.config.json` 的 `files.serviceToken`），`LOG_UPLOAD_BASE_URL` 默认 47292，勿硬编码进源码。
- TV 胶囊「标记广告开始/结束」：`AdMarkerController` 写一对 `MARK START/END #N` 日志并带 `HlsLocalProxy.diagnosticSnapshot()`（gen/window/缓存片 MD5）；录制日志的分片 MD5 由 `GateDecision.digest` 提供，便于 grep 交叉定位。
- 「重复片跳过」= 整片字节 MD5 重复，不是索引重复内容不同；同一个逻辑 URL 再下也仍会被判重。

## 卡片 JSON 配置（铁律）
- 根目录 `admin页Home设备卡片json配置说明.md` 是唯一协议说明；`<!-- AUTO:xxx -->` 由 `node pscreen_server/scripts/gen-card-json-doc.mjs` 生成，**新增占位符/字段/动作通道必须同次运行脚本并提交文档**，`--check` 校验。
- **禁止硬编码**：JSON 协议表达不了的能力，明确告知需 App Dart+后端+文档一起加，走扩展路径（`card_layout.dart`+`json_card_renderer.dart`+`deviceTypes.js`+`admin_js/10-device-types.js`+文档脚本），不写死糊弄。Dart 改动须重编装 App 才生效。
- **显隐条件只由 JSON 的 `visibleWhen` 决定**；隐藏节点不占位是引擎通用能力：`_isVisible()` 在 `_spaced` 和 `wrap` 生成 children 前过滤，`SizedBox.shrink()` 兜底保留。禁止 Dart 硬编码判断具体实体/卡片去隐藏 JSON 中 visibleWhen 成立的节点。
- **配色（多巴胺，勿再询问）**：禁 `color:"outline"`/`theme.colorScheme.outline` 灰字灰描边。色板：青绿 `#2DD4BF`(关)、薄荷 `#34D399`/`#4ADE80`、天蓝 `#38BDF8`、琥珀 `#FBBF24`、亮紫 `#A78BFA`、珊瑚红橙 `#FF7043`(开)、玫瑰 `#FB7185`。状态用 `bg`/`bgMap`+`bgRadius` 彩色胶囊底，按钮用 `color`/`colorMap`，`style:"active"` 填 28% 透明底。电源开关必须大圆按钮 `{"type":"chip","round":true,"value":"power_settings_new","size":56}`（size clamp 16~96）：关=青绿空心圆、开=红橙圆+active。实现在 `json_card_renderer.dart` 的 `_buildButton`、`_color`（支持 `#RRGGBBAA`）。

## 客户端直连 / 阿里云
- 三端直连 `http://8.163.140.176:3000`（**必须带 :3000**）：`app_constants.dart:30`、`net_config.dart:4`、ino `:88`。自有域名 `tool.potatokid.cn` 未备案→按 Host 头 403，换端口无用。
- 免登录 `GET /api/apks/:filename`（`server.js`）从 `datas/screen/apks/` 读，白名单 tailscale `{release,debug}.apk`，**必须 `res.sendFile`**（手写 stream 无 Range）。Home 设置页「Tailscale 安装包」仅 `!parentOnly` 显示，走 `AppUpdateInstaller().openExternal()`。

## Tailscale 自编译 Android 7（2026-11-30）
- 目的：Android 7 用 Peer Relay。中转节点 `8.163.140.176:40000`，配 `tailscale set --relay-server-port=40000 --relay-server-static-endpoints=...`（**非 tailscaled 启动参数**）。
- 源码 tag `1.104.7-tfb3b9b296-g226f029a3`，改动全在 `3rd/tailscale-src/android7-compat.patch`。降 minSdk 连锁坑：API 26 类（NotificationChannel 等）加 SDK_INT 守卫+androidx；`java.time.*` 需 core library desugaring + `desugar-jdk-libs 2.1.5`。症状 `NoClassDefFoundError`。
- **分发铁律：只放已签名 release，绝不传 `android-release-aligned.apk`**（签名前中间产物，Android 7 报"软件包似乎已损坏"）。源码树 1.2GB/APK 不入库，只留 tarball+patch+keystore+.idsig+README。
- 设备 `192.168.31.5`（Android 7.1.2）本机 adb 不通，须在 MacBook 用 `/home/honghao/Android/Sdk/platform-tools/adb`；另一台 `192.168.31.105`（Tailscale 100.65.72.126）别混淆。
