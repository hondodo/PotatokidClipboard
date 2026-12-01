# 项目长期记忆（potatokid_clipboard）

完整约定见项目根目录 `rules.md`；部署前先确认。详细踩坑见 `.workbuddy/memory/2026-11-{11,12,13,16}.md`。

## 术语对照（用户口径，勿替换）
- home端/中控端 = `pscreen_home`；tv端 = `potatokid_screen`（`pscreen/potatokid_screen`）
- 本地服务/数据服务 = `pscreen_server/server`；应用服务 = `app_server`
- 本地部署 = `ssh 100.83.142.107`；远程/yuntu部署 = `ssh yuntu`

## 部署铁律
- 所有服务用 **pm2**；**先改源码再部署**，绝不在部署机上直接改文件。
- `yuntu` = root@143.203.52.132（honghao 直连被 reset）：root 登录后用 `sudo -u honghao pm2 ...`（`pm2 -u honghao` 会连错空守护）。app-server 部署 `/home/honghao/services/app_server`，静态 `web/`→`build/web/`，端口 47292。
- `100.83.142.107`：直接 honghao 登录；非交互 ssh 需 `export PATH="$HOME/.npm-global/bin:$PATH"; export PM2_HOME=/home/honghao/.pm2`；进程 `my-server`（**cluster 模式**，非 fork），端口 3000，用 `pm2 restart`。
- Windows CRLF vs Linux LF：比对用 `diff --strip-trailing-cr`；上传前 `tr -d '\r'`、`node --check`、备份、`install -m` 保权限、md5 对齐后再重启。
- `server/*.js` → `/home/honghao/services/tools/server/`；`web/admin.html` → `build/web/admin.html`（machines.json 在 `datas/admin/`）。
- 契约改动（客户端 API）必须同步部署服务端，否则新旧错配（已踩两次）。
- **部署前先 `git fetch`**：部署机共享，远端若有新提交（别人已部署的更动）必须先在本地合并再上传，否则旧基线覆盖会把对方改动回退（2026-11-20 已发生一次 admin.js）。
- 家长端管理接口鉴权：`POST /api/admin/login` 拿 `pk_admin` cookie，需 `username`+`password` 两个字段（实际账号名不是 m10s，别乱猜）；machines.json 会被心跳持续写，md5 不同≠残留，清理走接口。

## 关键约定
- 设备型号：WS 握手上报一次，取不到返回空串；禁止 Process.run 调 ps（闪黑框），用 FFI 注册表/sysfs；`device_info_plus ^13.3.0` + `win32_registry ^3.0.3`。
- parent APK：`flutter build apk --debug --flavor parent --dart-define=APP_FLAVOR=parent`（两个参数缺一不可）。
- **触屏只跑 `phone` flavor（2026-11-17 用户明确）**：`tv` flavor = 电视/电视盒子，**无触屏、只有遥控**；触屏方案验证与装机一律用
  `flutter build apk --debug --flavor phone --dart-define=APP_FLAVOR=phone`，装 `app-arm64-v8a-phone-debug.apk`
  （包名 `screen.potatokid.tools.phone`，与 tv 包共存不冲突；启动 `screen.potatokid.tools.phone/.MainActivity`）。
- **装机必须核对 md5**：无 flavor 的 `app-debug.apk` 是引入 flavor 前的**历史残留**（2026-11-05 构建），
  其 applicationId 仍是 `screen.potatokid.tools`（与 tv flavor **同包名**），覆盖安装后**静默跑旧代码**——
  这是"改了没生效/看到旧界面"的元凶。装完务必 `md5sum` 与目标产物对齐，并查 `versionName` 是否等于 pubspec 的 `version:`。
- 我的页目标设备联动：`parental_mine_tab.dart` / `parental_unlock_section.dart`；断言设备名用 `findsWidgets`；变更前同步 `docs/parent-app-redesign-prototype.html`。
- adb：Git Bash 加 `MSYS_NO_PATHCONV=1`；install/pull 本地路径用 Windows 反斜杠。USB R58M349S90M 当前登录 m10s。
- **后台播放只在桌面端（Windows/Ubuntu/macOS）开放（2026-11-17 用户明确）**：桌面窗口失焦（lifecycle hidden/inactive）不算真后台，儿童模式闸门解除应照常恢复出声；移动端（Android/iOS）按真实生命周期，退后台不偷播。判定用 `defaultTargetPlatform` in [windows, linux, macOS]（`live_player_widget.dart` 的 `_allowBackgroundPlayback`）。

## HA / ESP（2026-11-16）
- HA 取数铁律：WS auth token 在顶层；`/api/states` 无 area/device → 走 WS 注册表；area 无层级，家名按区域名首个空格切。
- ESP 动作动态解析 `server/ha_catalog.js`（cover/lock/button/valve/vacuum），存储仍 `toggle/turn_on/turn_off/run`。ESP 设备 `kind === ''`；按键路径 `POST /api/device/esp/press`；admin 口令 `123456`。
- admin.html 下拉挂 `document.body` + `position:fixed`；滚动时 `menu.contains(target)` 不关；blur 判定排除 `document.body`；中文用前缀剥离；表头 sticky 实体色；表格 fixed 布局 + 完整换行（禁省略号/title）；房间筛选必须带「家」。
- 设备类型识别：**admin 显式分类**（deviceType + 绑定实体）为唯一真源，服务端字典解析，home/ESP **共用字典层**；home 直连 HA WS 的实时通道不共用。home 端后缀推断有串类 bug（`_status_p_2_2` 三类共用）。
- OLED：三色单色屏，单一亮色无灰阶/无虚线；层次靠字号+留白+反白块；跑马灯仅超长触发、各行分速（0.45/0.75/1.1/1.6×，基准 15px/s）；顶栏=页码+IP(仅已连接)+WiFi。IP 必须 `WiFi.localIP()`，原型假值禁抄（已写 esp_devices/README.md）。Flash 16MB 但 `no_fs` 表只用前 4MB，后 12MB 闲置，字库空间不是瓶颈。
- 设备字典共用已落地（2026-11-16）：服务端 `server/deviceTypes.js`（唯一真源，覆盖层 `datas/admin/deviceTypes.json`）+ admin 两顶层 Tab「设备类型字典/ESP 设备分类」+ 公开读 `/api/device/device-types`。home 端 `features/home/domain/models/device_type_dictionary.dart` 的 `isExplicitlyOtherType()` 注入 13 个 Summary 的 tryBuild 消歧（首页静态 `active` 由 `DeviceTypeStore.refresh` 设置）；取数仍直连 HA WS。带参动作 `set_temperature(+0.5)` 等在 `callHaService` 算好值下发。
- 固件 `potatokid_esp.ino` 已改 `oled-2.0`：`drawScreen` 四行 + 顶栏真实 IP + 分速跑马灯 + 反白块 + DISPLAY 协议 + sys 翻页；arduino-cli 编译通过（flash 61%/RAM 15%），未真机烧录。编译命令见 README（fqbn `esp32:esp32:esp32s3:...PartitionScheme=no_fs`）。实施计划/进度 `docs/esp-device-dict-rollout-plan.md`（23/23 完成）。
- 原型：`docs/esp-screen-{admin,display}-prototype.html`、`docs/esp-device-type-prototype.html`。

## 直播录制（2026-11-17）
- 方案文档 `docs/tv-recording-plan.md`；纯 Dart 下载 HLS 分片拼 .ts（不用 ffmpeg，用户怕盒子卡），与 relay 无关。录原始源（relay 改写前），前台边看边录、切台/退出/退后台自动停，parentOnly。
- **核心在共享包** `packages/pscreen_screen/lib/features/iptv/application/recording/`（hls_playlist / recording_controller / recording_source_provider / recording_sink / recording_platform / recording_storage / recording_library_controller）；共享包无 UI 层，controller 不发 SnackBar/不持 context，靠 ValueNotifier + onEvent。
- 切源三级策略：manual 拦截、reload（同 URL）放行、auto（看门狗换源）停录保播放；signature = 频道名+源索引+源列表（防动态 token 误判）；切台（频道名变）任何 origin 都放行停录。
- **存储**：默认 app 私有目录；SAF 选目录（U 盘/SD）经两端原生 `RecordingStorageChannel.kt`（通道 `potatokid/recording`，framework DocumentsContract + StatFs，无新依赖）。空间检测录前+每分片查，低于阈值（AppSettings 可配，默认 512MB）发 lowSpace 停录；单文件默认 2GB。
- **入口**：TV 胶囊「录制中心」→ 路由 /recording + /recording/playback（不占我的页 16 行焦点链）；home 设置页内嵌 RecordingSettingsSection + RecordingPlaybackPage。home 无 i18n 文案硬编码。
- 两端各 1 个 RecordingStorageChannel.kt + MainActivity attach/onActivityResult 转发。编译验证：`./gradlew.bat :app:compileTvDebugKotlin`（TV）/ `:app:compileBoardDebugKotlin`（home），有 SDK，跨盘 Kotlin 缓存告警非错误。

## 版本发布 / 更新（2026-11-21 起，取代旧的 ABI 偏移规则）
- **三 flavor（tv/phone/board）release 一律不加 `--split-per-abi`**：`build.gradle.kts` 的 `splits{abi}` 已产分包且不加 versionCode 偏移，九包 vc 全等于 pubspec 的 build；`upload_parent_apks.mjs` 对 screen 系列自动取消 `ABI_BUILD_OFFSET`，三轨写同一 `YUNTU_BUILD`（`YUNTU_ABI_OFFSET=1` 可应急回退，parent 端仍用旧偏移）。**旧的三轨 18/1018/2018 偏移机制已废弃**。
- **统一 build 必须 > 2018 并逐次递增**：服务端 `assertBuildMonotonic` 按 ABI 轨要求 `build > 该轨 latest`，Android 也不许 versionCode 降级；当前基线 `1.0.6+2019`。发布只需 `YUNTU_BUILD=<单一递增数字>`，不用再组合 universal + split 两步构建。
- **上传只用 release**（用户明确所有包都不要 debug），正式签名 `6b8a0bac…`；静态侧载目录 `/static/apks/`（47293 端口）同步同版 6 个分包。admin 发布凭据用 root 读 `secret.key` + `db.json` 的 sessionId/authEpoch 现签 `pk_app_admin` cookie（无明文密码）。
- **更新提示**：`UpdatePromptGate` 下载完成后只出 6 秒 SnackBar（不再弹模态框），按 `appId+releaseId` 存 `AppUpdatePromptStore`（SharedPreferences）跨重启去重、同版本只提示一次；强更（`forceBlocked`）仍走 `ForceUpdatePage` 整页、不参与去重；`AppSettings.clearAllPersisted()` 跳过该前缀。
- **覆盖路由遥控铁律**：`/recording` 等 push 到根 Navigator 的页不在 `MainApp.rootOkHandler` 焦点子树内，必须自己挂祖先 Focus 把按键映射成 `RemoteButton` 交 `RemoteKeyDispatcher`；返回键用 `PopScope(canPop:false)` + 280ms 去重归一到直接 `AppRouter.pop()`（`_handleBack` 覆盖分支已不判 `canPop()`，否则悬浮遥控返回失效）。
- TV 全量 `flutter test` 恒有 **5 个历史基线失败**（`main_app_profile_readonly_test` 3 + `parental_lock_overlay_test` 2），与本轮改动无关，勿误判为回归。

## 卡片 JSON 配置文档（2026-11-24）
- 根目录 `admin页Home设备卡片json配置说明.md` 是 Home 卡片 JSON 协议唯一说明；`<!-- AUTO:xxx -->` 区块由 `node pscreen_server/scripts/gen-card-json-doc.mjs` 从源码提取，`--check` 可校验是否过期。
- **以后新增占位符 / 内联规则 / card 或节点字段 / 动作通道时，必须在同一次改动里运行该脚本并把文档一起提交**；描述取自源码紧邻 `//` 注释与脚本内 `PLACEHOLDER_DESC` / `INLINE_META` / `ACTION_META` / `CARD_FIELD_DESC`。

## 服务器角色 / 阿里云（2026-11-30）
- `ssh aliyun` = **生产机 8.163.140.176**（Ubuntu 26.04，pscreen_server 生产服务，端口 3000，pm2 `my-server` fork 单实例）；`ssh aliyun-test` = **旧机 8.148.177.121**（HA 8123 仍在此机，pscreen_server 已停）。旧机 `my-server` **仍建议 stop**（不删），避免双机心跳写同一份 machines.json。
- 客户端三端已改**直连 IP** `http://8.163.140.176:3000`（`packages/pscreen_screen/lib/app/config/app_constants.dart:30`、`client/lib/framework/net/net_config.dart:4`、`esp_devices/firmware/potatokid_esp/potatokid_esp.ino:88`）。**IP 必须带 :3000**；旧路由侠域名 `ptool.w1.luyouxia.net` 走 80 才不带端口且延迟 1.1~1.4s。自有域名 `tool.potatokid.cn` 未备案 → 阿里云按 Host 头 403（不限端口），别再想"换端口规避备案"。
- 服务端新增**免登录** `GET /api/apks/:filename`（`pscreen_server/server/server.js`），从 `datas/screen/apks/` 读，白名单 `tailscale-release.apk` / `tailscale-debug.apk`；**必须用 `res.sendFile`**（手写 stream 不支持 Range，100MB+ 包断了没法续传）。
- Home 设置页「Tailscale 安装包」小节仅 `!parentOnly` 显示，用 `AppUpdateInstaller().openExternal()` 走系统浏览器下载（App 无法写 Downloads 的机型）。
- Flutter 打包必加 `--no-tree-shake-icons`（`json_card_renderer.dart:850` 非常量 IconData 会让默认 tree-shake 失败）。board flavor 已发 yuntu：`1.0.7+2024`。

## Tailscale 自编译 Android 7 版（2026-11-30）
- 目的：让 Android 7 设备用上 **Peer Relay**（官方 <1.86 不支持，走 DERP 350~800ms）。Peer Relay 中转节点 = 新生产机 `8.163.140.176:40000`，配 `tailscale set --relay-server-port=40000 --relay-server-static-endpoints=8.163.140.176:40000`（**不是 tailscaled 启动参数**，写 FLAGS 会 INVALIDARGUMENT 起不来）。
- 源码 = tailscale-android tag `1.104.7-tfb3b9b296-g226f029a3`；改动全在 `3rd/tailscale-src/android7-compat.patch`（minSdk 26→24、Makefile -androidapi 24、手写 tailscale.version、local.properties、API 26 守卫、core library desugaring）。
- **降 minSdk 的连锁坑**（两轮闪退）：① `NotificationChannel`/`Notification.Builder(app,id)`/`PendingIntent.getForegroundService` 是 API 26+ → 加 `SDK_INT` 守卫 + 改 androidx 兼容类；② `java.time.*` 是 API 26+ → 必须 `isCoreLibraryDesugaringEnabled = true` + `desugar-jdk-libs 2.1.5`。症状都是 `NoClassDefFoundError`。
- 产物：release md5 `a0a329b2dc30c2c1a63bbb471f480096`、debug md5 `08bcf39ebf977714eaedf9a83385f251`（签名证书 SHA-256 `d98535d7…`，v2+v3）。**分发铁律：服务端必须放已签名 release，绝不能传 `android-release-aligned.apk`（zipalign 后、签名前的中间产物，Android 7 报"软件包似乎已损坏"）**。
- 真机验证：192.168.31.5（Android 7.1.2，节点 `rk3288` 100.77.101.61）→ 无 FATAL，隧道建立，`tailscale ping` 由 DERP(nue) 582ms 切到 peer-relay 30~130ms。
- **入库策略**：解压后的源码树 1.2GB、APK 100MB+ **不入库**（`.gitignore` 已排除）；仓库只留 tarball + patch + keystore + `.idsig` + README。重建 = 解压 → `git apply android7-compat.patch` → 按 README §6 编译。
- 设备连接：`192.168.31.5:5555` 本机 adb 直连不通，要在 MacBook 上用 `/home/honghao/Android/Sdk/platform-tools/adb`（非交互 ssh 的 PATH 里没有 adb）。另一台板子是 `192.168.31.105`（Tailscale `100.65.72.126`），别混淆。

## 卡片 JSON 配置铁律（2026-12-01 用户明确）
- **不允许硬编码**：如果 admin 在线编辑的卡片 JSON 协议表达不了某个能力（如把 HA 返回的 JSON 数组展开成动态按钮），不要写死具体值糊弄；应明确告诉用户「这个能力需要 App 端 Dart + 后端/文档一起加」，然后按协议扩展路径实现。
- 扩展路径：`card_layout.dart`（占位符/解析）+ `json_card_renderer.dart`（渲染）+ `deviceTypes.js`（字段白名单）+ `admin_js/10-device-types.js`（后台预览）+ `gen-card-json-doc.mjs`（文档脚本，加 PLACEHOLDER_DESC 后运行生成并 `--check`）+ 重编 App。新增 Dart 解析能力必须重编安装 App 才生效，后台预览只是近似。

### 卡片配色规范（2026-12-01 用户明确，做每张卡片前必读，勿再重复询问）
- **禁用灰色禁用色**：任何 `color: "outline"` / `theme.colorScheme.outline` 的灰字灰描边都不允许；状态文字、次要 chip、静态标签一律改成明确彩色。用户认为灰色"严肃/像禁用"。
- **多巴胺配色**：用明亮、明确的彩色，不要纯蓝纯绿。常用色板：青绿 `#2DD4BF`（关闭态）、薄荷绿 `#34D399`/`#4ADE80`、天蓝 `#38BDF8`、琥珀 `#FBBF24`、亮紫 `#A78BFA`、珊瑚红橙 `#FF7043`（开启态）、玫瑰红 `#FB7185`。`{color}` = 设备主题色，图标/标题可用。
- **按状态显示不同背景颜色**：状态文字节点用 `bg`/`bgMap` + `bgRadius` 做彩色胶囊底（如 `{s:...}` 映射 on/off）；按钮用 `color`/`colorMap` 映射状态色；`style:"active"` 会让按钮填 28% 透明底，可作开启态高亮。
- **电源开关必须是大圆按钮**：用 `{"type":"chip","round":true,"value":"power_settings_new","size":56,...}`（`round` 走 `_buildButton` 圆形分支，`size` 服务端 clamp 16~96）。**关闭态：青绿 `#2DD4BF`（非纯蓝纯绿）空心圆**；**开启态：红橙 `#FF7043` 圆 + `style:"active"` 填充底色**。用两个 `visibleWhen` 互斥按钮按 HA 开关状态切换。参考用户截图：风扇（关=青绿圆）、智能插座（开=红橙圆）、小爱音箱（紫色主题）。
- 渲染实现位置：`json_card_renderer.dart` 的 `_buildButton`（round 分支约 520 行、chip 分支约 555 行）；`_color` 支持 `#RRGGBBAA` 透明度后缀（约 815 行）。改配置即可生效，通常无需改 Dart。

