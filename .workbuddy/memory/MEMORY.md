# 项目长期记忆（potatokid_clipboard）

完整约定见根目录 `rules.md`；部署前先确认。逐日踩坑见 `.workbuddy/memory/YYYY-MM-DD.md`。
**改后台 admin 页面前必读 `rules.md`「后台 UI 约定（铁律）」**：弹窗必须 `dialog-head/-body/-foot` 三段（`.card.dialog{padding:0}`，裸塞内容必贴边）、浮层挂 body+fixed、`v=` 缓存版本必须升、多勾选列表要独立全选工具栏。2026-12-12 因音乐弹窗贴边踩坑补充。

## 术语 / 机器
- home端=`pscreen_home`；tv端=`potatokid_screen`；本地服务=`pscreen_server/server`；应用服务=`app_server`。
- `ssh aliyun`=8.163.140.176:3000（生产 my-server）；`ssh yuntu`=143.203.52.132（root→`sudo -u honghao pm2`；app_server 在 `/home/honghao/services/app_server`，静态 `web/`→`build/web/`，47292）。
- `ssh 100.83.142.107`=pscreen-sync 备份同步机：直接 honghao 登录，非交互需 `export PATH="$HOME/.npm-global/bin:$PATH"; export PM2_HOME=/home/honghao/.pm2`；**不开 3000/my-server**，只同步 aliyun 数据和源码。
- `ssh aliyun-test`=8.148.177.121：HA 8123 在此，pscreen_server 已停，旧 my-server 建议 stop 不删。

## 留言 / 录音文件链路（用户明确要求记住，2026-12-08 核实）
- **留言、录音都走 aliyun，不走 yuntu**：设备从 `8.163.140.176:3000` 下载，文件在 aliyun `datas/esp_inbox/`（留言）、`datas/esp_audio/`（本机录音），下发 URL 是本机相对路径 `/api/device/esp/inbox/file?...`、`/api/device/esp/audio/file?...`。
- 依据：`datas/forward_config.json` 的 **`espAudioEnabled: false`**（总开关 `enabled: true` 只管普通上传镜像，不代表留言走 yuntu）；线上 `esp_inbox/index.json` 22 条留言 `fileUrl` 全为空。`inboxAudioUrl()` 仅在 `item.fileUrl` 是绝对 URL 时才用 yuntu 签名直链，当前不触发。
- yuntu（`143.203.52.132:47292`）目前仍承担：普通上传镜像、App 更新元数据代理、图标转发、TV/Home 日志 zip 镜像。**与留言/录音音频无关**。
- 排查播放/下载故障不要再臆断「yuntu 链路慢」；先看上述开关与实际下发的 URL。若以后把 `espAudioEnabled` 改回 true 或改了 baseUrl/地址，**必须同步更新本条**。

## 部署铁律
- 全部 pm2；先改源码再部署，绝不在部署机直接改文件；部署前 `git fetch`（共享机曾回退别人 admin.js）。
- `server/*.js`→`/home/honghao/services/tools/server/`；`web/admin.html`→`build/web/admin.html`（machines.json 在 `datas/admin/`）；11-esp.js→`build/web/admin_js/`。
- **后台 `api()` 不会自动序列化 body**（`web/admin_js/01-core.js`）：所有 `api(path,{method:'PUT/POST',body:...})` 必须写 `body: JSON.stringify(obj)`。传普通对象会被 fetch 转成 `[object Object]`，Express JSON 解析直接 400。2026-12-12 配置页天气/转发/HA 保存全踩过。
- Windows CRLF：`diff --strip-trailing-cr`，上传前 `tr -d '\r'`、`node --check`、备份、`install -m 644`、md5 对齐后再重启。
- 契约改动必须同步部署服务端。家长端管理接口 `POST /api/admin/login` 需 `username`+`password` 两字段；machines.json 被心跳持续写，md5 不同≠残留。

## 固件编译 / OTA
- Windows 无 arduino-cli；在 `ssh 100.83.142.107` 编译（非交互 `export PATH="$HOME/.local/bin:$PATH"`），arduino-cli 1.6.0 / ESP32 core 3.3.12 / U8g2 2.36.19。
- 命令：`arduino-cli compile --fqbn esp32:esp32:esp32s3:FlashSize=16M,PSRAM=opi,CDCOnBoot=default,UploadSpeed=921600,PartitionScheme=no_fs --build-path <dir> <源码目录>`；不加 `--upload`；源码要带真实 `secrets.h`（不在 git）。
- 流程：源码改完 → **git commit + push** → 拉到编译机编译 → 发布 bin（版本号递增）→ 下载 bin `grep -a` 中文字符串 + meta.json sha256 核对；别只看版本号。禁止在编译机或生产机直接改代码后编译。
- **任务栈铁律**：`xTaskCreate` 栈单位在 ESP-IDF 是 **bytes**。加栈前必算总账：`全局(编译报告, 现~159KB/48%) + 各任务栈 + 系统栈(WiFi/tcpip/loop/idle ~28KB) ≤ 剩余堆(~168KB)`。7.46 曾把 netTask 48KB+streamTask 96KB=144KB 撑爆 → streamTask 创建失败但没检查返回值 → 打印假 "ring ready" → 播放无声。现值：netTask 40KB / streamTask 48KB（够 minimp3 scratch ~16KB+解码链+HTTPClient）。**`xTaskCreate` 返回值必须检查**，失败要 `vSemaphoreDelete`+`free(streamRing)`+置空降级到整段兜底，绝不留没人消费的 ring 假装 ready。当前固件 `oled-7.51`。
- **播放诊断**：ESP 心跳上报 `playDiag`（rate/ch/frames/dl/pcm/underrun/eof/i2s），落在 machines.json 的 `playDiag`。**注意：新字段必须同时加进 `normalizeMachine()` 白名单，否则 upsertMachine 赋值了也会被过滤丢失**（7.48 踩过：playDiag 一直 null）。排查「播一小节/快/跳播/卡顿」先读它：frames/dl 小=下载提前断，underrun 大=I2S 供给不足，rate≠44100=采样率解析错。7.50 起 playDiag 另有节拍字段 `pf/pms/gap/slow`：`pf/pms*1000`=实际 I2S 帧率(应≈44100)，gap/slow 大=主循环被拖住致 DMA 断供（区分「真变速」与「调度卡顿」）。**7.51 根治「卡顿/忽快忽慢」**：实测 gap=74ms 远超 ESP_I2S DMA 缓冲~32ms → 主循环喂 I2S 断供（不是采样率/下载/解码问题）。修法=把流式 I2S 写入从主循环解耦到独立高优先级任务 `ampI2sTask`（core0/优先级2/栈12KB），`i2s_channel_write` 阻塞等 DMA 自然形成恒定节奏；主循环只检测 `ampPlayDone` 收尾。**铁律：I2S 写入绝不能放在主循环**（OLED I2C/按键/心跳会拖住导致断供），必须独立任务。关 I2S 前先关 `ampI2sRun` + 取 `ampI2sMux` 锁再 end，避免与任务 write 并发；录音/切条打断靠 `!recBusy && recPhase==REC_IDLE` + ampI2sRun 停任务。下载完成判定用 `http.getSize()` Content-Length，**不要用 `net->connected()`**（数据间隙会误判提前 break）。**流式下载绝不丢字节**：MP3 暂存 `mp3In` 装不下时不能 read 后静默丢弃（7.48 的 bug，导致 30s 歌只播 10s+跳播），要按 `sizeof(mp3In)-mp3InLen` 限流读取，暂存满则 `vTaskDelay` 反压等主循环消费环形缓冲，HTTP/TCP 层会缓冲数据。
- **OTA 升级租约铁律（12-09 两台机卡死）**：`/api/device/firmware/download` 同一轨道同时只放一台（租约 5min / 发完后 90s）。**「被占用」≠「升级失败」**：503 绝不能记成失败版本（旧固件因此 30 分钟冷却 + 屏上假 "auto updating..."）。7.83 起：开下前 `otaAskServer()` 预探 `/latest`（空内容=轮不到）、零字节失败只等 60s、屏显 `Update waiting/retry in Ns`；服务端 `otaIsOpsRequest()` 让 `?probe=1` 与本机回环请求**不占租约**（发布后 curl 核对 sha256 曾把全家设备堵 90 秒）。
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

## 语音指令授权（2026-12-11 用户确认）
- 按具体设备授权，不自动覆盖未来同类设备；类型只复用封装定义。授权=语音主机→目标 deviceId/typeKey/wrapperId+定义指纹，新增设备/封装不自动继承；操作/参数/匹配目标变化需重确认，名称变化不影响。
- 实现在 server/voice_wrappers.js + ai_reply.js/admin.js。用户要求动作/状态/属性统一勾选，后台三页签为「手动控制 / 设备能力 / 高级读取（兜底）」。设备能力含三类封装，状态与属性严格只读，旧手填读取作兜底。动作固定参数，仅支持现有 HA 通道可执行操作，不支持项明确标注。

## 我的音乐（用户要求）
- 全局音乐库管理必须为顶级独立「我的音乐」页面，与「智能应答」并列，不放在设备页面下。歌曲/列表全局共享，按具体主机授权留在语音白名单，按钮绑定独立；动态列表、本机播放禁止跨设备。

## 智能应答（ESP 语音提问 → STT → DeepSeek → TTS）
- 链路：ESP 录音 POST `/api/device/esp/audio?purpose=ai&sid=`（需设备已注册）→ 服务端 `pscreen_server/server/ai_reply.js` 异步处理 → 存 `datas/admin/ai_reply/replies.json`（设备取走即清）+ `history.json`（留 200 条，后台可试听）。
- **Azure REST TTS 在该 F0/eastasia 资源恒 400，必须走官方 SDK**（`microsoft-cognitiveservices-speech-sdk`，增量装进生产 `server/node_modules`，别跑 npm install）。
- **TTS 铁律：绝不读 `AudioConfig.fromAudioFileOutput` 的临时文件**——异步落盘，`speakTextAsync` 回调时只写了一半（22 字 20880/最终 27936B），读出来就是「半句」。正确做法：不传 AudioConfig，`new SpeechSynthesizer(speechConfig)`，用 `Buffer.from(result.audioData)`（完整、与最终文件等长，24k48kbps mono mp3）。
- 分句 TTS 并行（F0 实测 3 句 1.14s 无 429）；整链 4s 左右。应答下发：心跳 20s 才带 `aiReply`，故固件思考中每 1.2s 轮询 `GET /api/device/esp/ai-reply/pending?deviceId=&sid=`（sid 不匹配返空）。
- **固件屏幕铁律**：状态屏（思考中/播放当前句）必须在 `drawMain()` 内部最先判断并 return，不能只在各调用点加条件——5s 定时、`applyNetSnapshot`、切页、跑马灯、wifi 恢复都会绕过局部条件把屏幕冲回主界面。`aiPendingUntil`（75s 兜底）有效即画思考屏。

## 客户端直连 / Tailscale
- 三端直连 `http://8.163.140.176:3000`（必须带 :3000）；`tool.potatokid.cn` 未备案按 Host 403，换端口无用。免登录 `GET /api/apks/:filename` 从 `datas/screen/apks/` 读，白名单 tailscale `{release,debug}.apk`，必须 `res.sendFile`（Range）。
- Tailscale Android 7：tag `1.104.7-tfb3b9b296-g226f029a3`，改动在 `3rd/tailscale-src/android7-compat.patch`；降 minSdk 需 SDK_INT 守卫 + core library desugaring `desugar-jdk-libs 2.1.5`。中转 `8.163.140.176:40000`，用 `tailscale set --relay-server-port=40000 ...`。只分发已签名 release，绝不传 `android-release-aligned.apk`。设备 `192.168.31.5` 须在 MacBook 用 adb。
