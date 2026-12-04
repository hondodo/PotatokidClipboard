# 项目长期记忆（potatokid_clipboard）

完整约定见根目录 `rules.md`；部署前先确认。逐日踩坑见 `.workbuddy/memory/YYYY-MM-DD.md`。

## 术语 / 机器
- home端=`pscreen_home`；tv端=`potatokid_screen`；本地服务=`pscreen_server/server`；应用服务=`app_server`。
- `ssh aliyun`=8.163.140.176:3000（生产 my-server）；`ssh yuntu`=143.203.52.132（root→`sudo -u honghao pm2`；app_server 在 `/home/honghao/services/app_server`，静态 `web/`→`build/web/`，47292）。
- `ssh 100.83.142.107`=pscreen-sync 备份同步机：直接 honghao 登录，非交互需 `export PATH="$HOME/.npm-global/bin:$PATH"; export PM2_HOME=/home/honghao/.pm2`；**不开 3000/my-server**，只同步 aliyun 数据和源码。
- `ssh aliyun-test`=8.148.177.121：HA 8123 在此，pscreen_server 已停，旧 my-server 建议 stop 不删。

## 部署铁律
- 全部 pm2；先改源码再部署，绝不在部署机直接改文件；部署前 `git fetch`（共享机曾回退别人 admin.js）。
- `server/*.js`→`/home/honghao/services/tools/server/`；`web/admin.html`→`build/web/admin.html`（machines.json 在 `datas/admin/`）；11-esp.js→`build/web/admin_js/`。
- Windows CRLF：`diff --strip-trailing-cr`，上传前 `tr -d '\r'`、`node --check`、备份、`install -m 644`、md5 对齐后再重启。
- 契约改动必须同步部署服务端。家长端管理接口 `POST /api/admin/login` 需 `username`+`password` 两字段；machines.json 被心跳持续写，md5 不同≠残留。

## 固件编译 / OTA
- Windows 无 arduino-cli；在 `ssh 100.83.142.107` 编译（非交互 `export PATH="$HOME/.local/bin:$PATH"`），arduino-cli 1.6.0 / ESP32 core 3.3.12 / U8g2 2.36.19。
- 命令：`arduino-cli compile --fqbn esp32:esp32:esp32s3:FlashSize=16M,PSRAM=opi,CDCOnBoot=default,UploadSpeed=921600,PartitionScheme=no_fs --build-path <dir> <源码目录>`；不加 `--upload`；源码要带真实 `secrets.h`（不在 git）。
- 流程：源码改完 → **git commit + push** → 拉到编译机编译 → 发布 bin（版本号递增）→ 下载 bin `grep -a` 中文字符串 + meta.json sha256 核对；别只看版本号。禁止在编译机或生产机直接改代码后编译。
- **「立即发送不在」事件真相（12-04 用户举证）**：用户已先 commit+push 再 pull，落后 0 提交；`e888b68`(7.30) 就含 `record_quick` 与长按采集分支、UI 旧文案「空闲时长按=直接录音、录完即发」；`639dcf2`(7.36) 才改成「本身不含录音、三手势可配」。不要把这次误判归因为「没推送」；判定功能是否在，需核对 **bin 字符串 + 对应提交版本 + 线上 UI 版本** 三者。

## 客户端 / 版本发布
- parent APK：`flutter build apk --debug --flavor parent --dart-define=APP_FLAVOR=parent`；触屏只跑 phone flavor（tv 是遥控）：`--flavor phone --dart-define=APP_FLAVOR=phone`，装 `app-arm64-v8a-phone-debug.apk`（`screen.potatokid.tools.phone`）。无 flavor 的 `app-debug.apk` 是历史残留，覆盖安装会跑旧代码——装机必核 md5/versionName。
- Flutter 打包必加 `--no-tree-shake-icons`。adb 在 Git Bash 加 `MSYS_NO_PATHCONV=1`。
- 后台播放仅桌面端开放（用户明确）：`defaultTargetPlatform in [windows,linux,macOS]`（`live_player_widget.dart`）。
- TV 全量 `flutter test` 恒有 5 个历史基线失败（profile_readonly 3 + lock_overlay 2），非回归。App 编译需用户明确指令。
- 三 flavor release 不加 `--split-per-abi`；build 号必须 >2018 递增，发布用 `YUNTU_BUILD=<n>`，正式签名；静态侧载 `/static/apks/`（47293）；admin cookie 用 root 读 `secret.key`+`db.json` 现签 `pk_app_admin`。

## HA / ESP
- HA：WS auth token 在顶层；`/api/states` 无 area/device → WS 注册表；area 无层级，家名取区域名首个空格前。
- ESP 动作动态解析 `server/ha_catalog.js`；ESP 设备 `kind===''`；按键 `POST /api/device/esp/press`；admin 口令 `123456`。
- 设备类型：admin 显式分类为唯一真源；字典层 `server/deviceTypes.js` + 覆盖层 `datas/admin/deviceTypes.json`（`/api/device/device-types`），home 直连 HA WS 通道不共用。home `device_type_dictionary.dart` 的 `isExplicitlyOtherType()` 注入 13 个 Summary 消歧。
- admin.html：下拉挂 body+fixed；滚动 `menu.contains(target)` 不关；中文前缀剥离；表头 sticky 实体色；表格 fixed 完整换行；房间筛选带「家」。
- OLED：三色单色屏无灰阶；层次靠字号/留白/反白块；跑马灯仅超长分速；顶栏=页码+IP(`WiFi.localIP()`)+WiFi；16MB Flash 的 `no_fs` 表仅用前 4MB。固件当前 `oled-7.39`，含非阻塞播放、打开即播/切条即播、本机录音/新留言 4 键、录音 3 键（录音/立即发送/丢弃）、新留言打开即播全部未读（旧→新，其它键中断）。原型见 `docs/esp-screen-{admin,display}-prototype.html` 等。
- **主机/从机 ≠ 芯片型号**：角色由 `deviceRole`（NVS `cfg.role`）决定——master 常供电+ESP-NOW 中继，slave 电池供电可深睡；芯片只决定 OTA 轨。录音/播放属主机能力；从机误配只在 admin 提示，不在固件加守卫。一律用「主机/从机」口径。
- 语音交互铁律：不做淡入淡出/进度/暂停；发送语义为录音→回放→10s 自动发送，`立即发送`/`丢弃`可随时中断；后台下拉按用户目的分组，去掉家长/孩子身份字样，统一「新留言」。

## 直播录制
- 方案 `docs/tv-recording-plan.md`：纯 Dart 拼 HLS .ts（不用 ffmpeg），前台边看边录，切台/退出/退后台自动停，parentOnly；核心在 `packages/pscreen_screen/lib/features/iptv/application/recording/`。
- 切源三级：manual 拦截 / reload 放行 / auto 停录保播放；signature=频道名+源索引+源列表。SAF 选目录经 `RecordingStorageChannel.kt`（`potatokid/recording`）；低空间默认 512MB 停录，单文件 2GB；入口 TV 胶囊→/recording，`PopScope(canPop:false)`+280ms 去重。

## 现场日志
- `LogFileSink` 落 `getApplicationDocumentsDirectory()/logs/`，5×5MB、启动新文件、缓冲200条；TV/Home 均挂错误钩子。上传日志 zip→`POST 143.203.52.132:47292/api/files/mirror`，令牌 `.env` 的 `LOG_UPLOAD_TOKEN`（源=yuntu `server.config.json` 的 `files.serviceToken`），勿硬编码。
- TV 胶囊「标记广告开始/结束」写 `MARK START/END #N`+`HlsLocalProxy.diagnosticSnapshot()`；「重复片跳过」=整片字节 MD5 重复。

## 卡片 JSON 配置（铁律）
- 根目录 `admin页Home设备卡片json配置说明.md` 是唯一协议；`<!-- AUTO:xxx -->` 由 `node pscreen_server/scripts/gen-card-json-doc.mjs` 生成，新增字段/占位符/动作通道须同次跑脚本并提交文档，`--check` 校验。
- 禁止硬编码设备 ID（用功能后缀 `{s:_status_p_2_2}`/`{id:_turn_on_a_6_1}`）；内容必须来自 HA 真实数据；协议表达不了的能力走 App Dart+后端+文档扩展路径，不硬编码绕过。
- 显隐条件只由 JSON `visibleWhen` 决定；`_isVisible()` 在 `_spaced`/`wrap` 生成 children 前过滤，隐藏节点不占位，`SizedBox.shrink()` 兜底保留；禁止 Dart 硬编码判断具体实体/卡片。
- 配色（多巴胺）：禁灰字灰描边；青绿 `#2DD4BF`(关)、薄荷 `#34D399`/`#4ADE80`、天蓝 `#38BDF8`、琥珀 `#FBBF24`、亮紫 `#A78BFA`、红橙 `#FF7043`(开)、玫瑰 `#FB7185`。状态用 `bg`/`bgMap`+`bgRadius`，按钮用 `color`/`colorMap`，`style:"active"` 填 28% 透明底；电源开关大圆按钮 `{"type":"chip","round":true,"value":"power_settings_new","size":56}`。

## 客户端直连 / Tailscale
- 三端直连 `http://8.163.140.176:3000`（必须带 :3000）；`tool.potatokid.cn` 未备案按 Host 403，换端口无用。免登录 `GET /api/apks/:filename` 从 `datas/screen/apks/` 读，白名单 tailscale `{release,debug}.apk`，必须 `res.sendFile`（Range）。
- Tailscale Android 7：tag `1.104.7-tfb3b9b296-g226f029a3`，改动在 `3rd/tailscale-src/android7-compat.patch`；降 minSdk 需 SDK_INT 守卫 + core library desugaring `desugar-jdk-libs 2.1.5`。中转 `8.163.140.176:40000`，用 `tailscale set --relay-server-port=40000 ...`。只分发已签名 release，绝不传 `android-release-aligned.apk`。设备 `192.168.31.5` 须在 MacBook 用 adb。
