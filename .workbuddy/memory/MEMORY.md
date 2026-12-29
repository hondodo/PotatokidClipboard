# 项目长期记忆（potatokid_clipboard）

- **部署/编译边界（2026-12-29 用户明确，覆盖「部署前先确认」）**：当前项目 web 与固件改动完成后**直接部署、编译固件并发布，不再询问**——当前机器是 Windows，App 可以直接运行验证，所以**只有 App 不自动编译**；web 和固件必须部署/发布才能测试。

- 小步提交铁律（2026-12-16）：每次可验证的小改动完成后立即commit+push并记录结果，不积攒大批改动；工作区其他未提交改动也须收尾，按功能分开commit后push，不得遗漏；提交前排查敏感信息与构建产物，不覆盖已有改动。语音留言按完整播完才已读，禁止下载/切条/停止时标读。

- 广播电台关联（2026-12-16 用户确认）：直接按具体源 URL 精确关联，不做稳定 ID/自动换源；从最终有效列表消失（删除/排除/隐藏）标红，用户手动重新选源、禁用或删除；同地址在其他有效条目仍存在则正常。手填独立保留，明确来源标签。

- 后台统计卡“已知家庭”已按用户要求更名“空间数量”（2026-12-15）；移除设计原型按钮与对应ESP类型原型，避免把演示能力当正式能力。

- 后台导航（2026-12-15用户确认）：顶部五分组+组内侧栏；分组名必须为“硬件设备”，不是“家庭与设备”。智能应答内部采用历史/测试/主机设置与授权/全局配置四分区，不靠长页折叠。

完整约定见根目录 `rules.md`；web/固件按上条直接部署发布，不反复询问，逐日踩坑见 `.workbuddy/memory/YYYY-MM-DD.md`。
**ESP 固件编译+发布两场景完整 SOP 已写入 `rules.md` 末章（2026-12-15）**：Windows 走 `ssh 100.83.142.107`，或已在编译机(Ubuntu/Tailscale 100.83.142.107)直接本地操作；编译机可免密 ssh aliyun、直连 3000，两场景都不用绕回 Windows 传文件。下次编译发布直接查该章，别重新找。
**改后台 admin 前必读 `rules.md`「后台 UI 约定（铁律）」**：弹窗必须 `dialog-head/-body/-foot` 三段（`.card.dialog{padding:0}`，裸塞内容必贴边）、浮层挂 body+fixed、`v=` 缓存版本必须升、多勾选列表要独立全选工具栏。

## 术语 / 机器
- home=`pscreen_home`；tv=`potatokid_screen`；本地服务=`pscreen_server/server`；应用服务=`app_server`。
- `ssh aliyun`=8.163.140.176:3000（生产 my-server）；`ssh yuntu`=143.203.52.132（root→`sudo -u honghao pm2`；app_server `/home/honghao/services/app_server`，静态 `build/web/`，47292）。
- `ssh 100.83.142.107`=备份同步机兼固件编译机（直接 honghao 登录；服务 pm2 操作需 `export PATH="$HOME/.npm-global/bin:$PATH"; export PM2_HOME=/home/honghao/.pm2`；编译需 `export PATH="$HOME/.local/bin:$PATH"`）；**不开 3000/my-server**，只同步数据与源码。
- `ssh aliyun-test`=8.148.177.121（HA 8123 在此；pscreen_server 已停）。

## 部署铁律
- 全部 pm2；先改源码再部署，绝不在部署机直接改文件；部署前 `git fetch`（共享机曾回退别人 admin.js）。
- `server/*.js`→`/home/honghao/services/tools/server/`；`web/admin.html`→`build/web/admin.html`（machines.json 在 `datas/admin/`）；`11-esp.js`/`12-smart.js`→`build/web/admin_js/`。
- **后台 `api()` 不自动序列化 body**（`01-core.js`）：所有 PUT/POST 必须 `body: JSON.stringify(obj)`，普通对象会被转成 `[object Object]` 导致 400。
- Windows CRLF：`diff --strip-trailing-cr`；上传前 `tr -d '\r'`、`node --check`、备份、`install -m 644`、md5 对齐后再重启。
- 契约改动必须同步部署服务端。家长端 `POST /api/admin/login` 需 `username`+`password`；machines.json 被心跳持续写，md5 不同≠残留。

## 留言 / 录音链路（2026-12-08 核实）
- **留言、录音走 aliyun，不走 yuntu**：设备从 `8.163.140.176:3000` 下载，文件在 aliyun `datas/esp_inbox/`、`datas/esp_audio/`，下发相对 URL `/api/device/esp/inbox/file?...`、`/api/device/esp/audio/file?...`。
- 依据 `datas/forward_config.json` 的 `espAudioEnabled: false`；线上 `esp_inbox/index.json` 22 条 `fileUrl` 全空，`inboxAudioUrl()` 仅绝对 URL 才走 yuntu。
- yuntu（47292）仅承担普通上传镜像、App 更新元数据代理、图标转发、TV/Home 日志 zip 镜像；**与留言/录音无关**。故障勿臆断「yuntu 链路慢」。开关/baseUrl 若改须同步更新本条。

## 固件编译 / OTA
- Windows 无 arduino-cli；在 100.83.142.107 编译（arduino-cli 1.6.0 / ESP32 core 3.3.12 / U8g2 2.36.19）：`arduino-cli compile --fqbn esp32:esp32:esp32s3:FlashSize=16M,PSRAM=opi,CDCOnBoot=default,UploadSpeed=921600,PartitionScheme=no_fs --build-path <dir> <源码目录>`（不加 `--upload`，源码带真实 `secrets.h`）。
- 流程：源码改完 → **git commit + push** → 拉到编译机编译 → 发布 bin（版本递增）→ 下载 bin `grep -a` 中文字符串 + meta.json sha256 核对；禁止在编译机/生产机直接改代码后编译。
- **栈铁律**：`xTaskCreate` 栈单位是 **bytes**；全局(~159KB/48%)+各任务栈+系统栈(~28KB)≤剩余堆(~168KB)。现值 netTask 40KB / streamTask 48KB（最小 8KB）；返回值必须检查，失败清理 ring/信号量并降级。当前固件 `oled-8.01`（音量百分比）。
- **播放诊断**：心跳 `playDiag`（rate/ch/frames/dl/pcm/underrun/eof/i2s/pf/pms/gap/slow）落 machines.json，**新字段必须进 `normalizeMachine()` 白名单**否则丢失。frames/dl 小=下载断，underrun 大=I2S 断供，rate≠44100=采样率错，gap/slow 大=主循环拖住 DMA。
- **I2S 铁律**：写入必须在独立高优先级任务 `ampI2sTask`（core0/优先级2/栈12KB），绝不能放主循环；关 I2S 前先停 `ampI2sRun`+取 `ampI2sMux` 锁再 end。下载完成用 `http.getSize()` Content-Length，**不用 `net->connected()`**。MP3 暂存满必须限流 read 反压，绝不静默丢字节。
- **OTA 租约**：同一轨道同时只放一台（5min/发完 90s）；503「被占用」≠失败，绝不能记失败版本/触发冷却；`?probe=1` 与本机回环请求不占租约；预探 `/latest`，零字节失败只等 60s。
- 判定功能是否在必须核对 **bin 字符串 + 对应提交版本 + 线上 UI 版本**三者，勿归因「没推送」。

## 客户端 / 版本发布
- parent APK：`flutter build apk --debug --flavor parent --dart-define=APP_FLAVOR=parent`；触屏 phone flavor：`--flavor phone --dart-define=APP_FLAVOR=phone`（装 `app-arm64-v8a-phone-debug.apk`）；无 flavor 的 `app-debug.apk` 是历史残留，装机必核 md5/versionName。打包必加 `--no-tree-shake-icons`；adb 在 Git Bash 加 `MSYS_NO_PATHCONV=1`。
- 后台播放仅桌面端开放（用户明确）；TV 全量 `flutter test` 恒有 5 个历史基线失败（profile_readonly 3 + lock_overlay 2）。App 编译必须等用户明确指令。
- 三 flavor release 不加 `--split-per-abi`；build 号必须 >2018 递增，发布用 `YUNTU_BUILD=<n>`，正式签名；静态侧载 `/static/apks/`（47293）；admin cookie 用 root 读 `secret.key`+`db.json` 现签 `pk_app_admin`。

## HA / ESP / OLED
- HA：WS auth token 在顶层；`/api/states` 无 area/device → WS 注册表；area 无层级，家名取区域名首个空格前。
- ESP 动作动态解析 `server/ha_catalog.js`；ESP 设备 `kind===''`；按键 `POST /api/device/esp/press`；admin 口令 `123456`。
- 设备类型：admin 显式分类为唯一真源；字典层 `server/deviceTypes.js`+覆盖层 `datas/admin/deviceTypes.json`（`/api/device/device-types`），home 直连 HA WS 不共用。
- admin.html：下拉挂 body+fixed；滚动 `menu.contains(target)` 不关；中文前缀剥离；表头 sticky 实体色；表格 fixed 完整换行；房间筛选带「家」。
- OLED：三色单色屏无灰阶；层次靠字号/留白/反白块；跑马灯仅超长分速；顶栏=页码+IP+WiFi；16MB Flash 的 `no_fs` 表仅用前 4MB。原型 `docs/esp-screen-{admin,display}-prototype.html`。
- **主机/从机 ≠ 芯片型号**：角色由 `deviceRole`（NVS `cfg.role`）决定——master 常供电+ESP-NOW 中继，slave 电池可深睡；芯片只决定 OTA 轨；录音/播放属主机能力；从机误配只在 admin 提示。
- 语音交互：不做淡入淡出/进度/暂停；发送=录音→回放→10s 自动发送，`立即发送`/`丢弃`可中断；后台统一「新留言」措辞。

## 直播录制 / 现场日志
- 方案 `docs/tv-recording-plan.md`：纯 Dart 拼 HLS .ts（不用 ffmpeg），前台边看边录，切台/退出/退后台自动停，parentOnly；核心 `packages/pscreen_screen/lib/features/iptv/application/recording/`。切源三级：manual 拦截/reload 放行/auto 停录保播放；SAF 选目录经 `RecordingStorageChannel.kt`；低空间默认 512MB 停录，单文件 2GB；入口 TV 胶囊→/recording，`PopScope(canPop:false)`+280ms 去重。
- `LogFileSink` 落 `getApplicationDocumentsDirectory()/logs/`，5×5MB、启动新文件、缓冲200条；日志 zip 上传 `POST 143.203.52.132:47292/api/files/mirror`，令牌 `.env` 的 `LOG_UPLOAD_TOKEN`（源=yuntu `server.config.json` 的 `files.serviceToken`），勿硬编码。TV 胶囊「标记广告开始/结束」写 `MARK START/END #N`+`HlsLocalProxy.diagnosticSnapshot()`；「重复片跳过」=整片字节 MD5 重复。

## 卡片 JSON 配置（铁律）
- 根目录 `admin页Home设备卡片json配置说明.md` 唯一协议；`<!-- AUTO:xxx -->` 由 `node pscreen_server/scripts/gen-card-json-doc.mjs` 生成，新增字段/占位符/动作通道须同次跑脚本并提交文档，`--check` 校验。
- 禁止硬编码设备 ID（用功能后缀 `{s:_status_p_2_2}`/`{id:_turn_on_a_6_1}`）；内容必须来自 HA 真实数据；协议表达不了走 App Dart+后端+文档扩展，不硬编码绕过。
- 显隐只由 JSON `visibleWhen` 决定；`_isVisible()` 在 `_spaced`/`wrap` 生成 children 前过滤，隐藏节点不占位，`SizedBox.shrink()` 兜底；禁止 Dart 硬编码判断具体实体/卡片。
- 配色（多巴胺）：禁灰字灰描边；青绿 `#2DD4BF`(关)、薄荷 `#34D399`/`#4ADE80`、天蓝 `#38BDF8`、琥珀 `#FBBF24`、亮紫 `#A78BFA`、红橙 `#FF7043`(开)、玫瑰 `#FB7185`。状态用 `bg`/`bgMap`+`bgRadius`，按钮用 `color`/`colorMap`，`style:"active"` 28% 透明底；电源大圆按钮 `{"type":"chip","round":true,"value":"power_settings_new","size":56}`。

## 语音连续任务（2026-12-17）
- 「现在播放X，N分钟后结束」用 playback_schedule 单任务：action:/play/、afterMin:0（立即执行，nextAt=now，触发后 task 自动移除只留 run）、durationMin:N（>0）；afterMin:0 只允许 play 且必须带时长，不能停用或改成定时。ACK 后建 :stop 子 run，手动停止走 cancelCountdown。固件无需改（schedule_play/schedule_stop 同一路径）。

## 智能 · 手动控制 / 自动化
- 语音授权按具体设备，不自动覆盖未来同类设备；授权=语音主机→目标 deviceId/typeKey/wrapperId+定义指纹；操作/参数/匹配目标变化需重确认，名称变化不影响。三页签「手动控制/设备能力/高级读取（兜底）」；状态/属性只读。
- 手动控制 `branches`（独立字段，绝不是 trigger）：顺序判断，第一条命中只跑该分支动作；都不命中跑主动作（可空=空操作）。tick 永不触发手动控制，语音/自动化引用仍 force。
- 分支条件只允许 `ha_state`/`window`；实时 `getStates()` 读一次，不用轮询缓存；读失败整条 failed 不猜分支。等待用动作 `delay`（1–600s），不是条件的「持续秒数」。实现 `server/scenes.js`+`web/admin_js/12-smart.js`，测试 `test/scenes_branches_test.js`。
- 需要「边等边查条件」用动作 `wait_condition`（不是 delay）：`{type,cond(仅ha_state可含valueFrom),intervalSec(1-60默认3),maxTries(1-30默认10),onError}`，interval×tries≤600s；实时轮询、命中即走、超时/读失败按 onError。语音触发有 8s 超时边界，等太久只报「暂未确认」后台继续。测试 `test/scenes_wait_condition_test.js`。
- 被引用手动控制描述：服务端 `actionTexts` 只含主动作，只有分支动作的控制会误显「还没有动作」；前端 paint() 已把 `branchTexts[].actions` 并入描述。
- ha_state 条件支持 `valueFrom:{entityId,attr}`（实体对实体）：比较值取另一实体当前值，`gt/lt` 两侧都是 ISO 时间戳则按时间先后比；右侧读不到不命中。自动化缓存与分支实时两条路径都接入。
- `appname` 应用名封装未进条件选择器（仅 state/attr），当前应用判断先用真实包名实体/属性。
- 封装动作执行是 `Promise.all` 并行无等待；要串行+等待用手动控制动作列表或 HA script。

## 我的音乐 / 智能应答
- 音乐库为顶级独立页「我的音乐」，与「智能应答」并列；歌曲/列表全局共享，按主机授权留在语音白名单，按钮绑定独立；动态列表/本机播放禁止跨设备。
- 链路：ESP 录音 POST `/api/device/esp/audio?purpose=ai&sid=` → `server/ai_reply.js` → `datas/admin/ai_reply/replies.json`（取走即清）+ `history.json`（200 条，后台试听）。
- **music/定时指令字段分级**（2026-12-17）：normalize 仍严格拒绝；执行前 sanitizeMusicCommand 清洗无害多余键（say/name/url/当前主机 deviceId/零值占位/整条信封），定时字段、别台设备、业务目标键（station/url/song/query…）绝不静默忽略，回喂字段名让模型重写一次（judgePlayableRewrite 校验不得丢定时/限时/不得指别台，可改 chat 追问）；重写失败绝不执行原指令，报错带字段名「音乐指令不允许目标设备或额外参数：<fields>」。报错兜底按因说话（NO_MUSIC_QUEUE=没有正在播放或暂停的音乐），全部保留「未完成本次操作」。历史留痕 commandAttempt（成功）/diagnostic.repair（失败含 retryRaw）。
- **Azure REST TTS 在 F0/eastasia 恒 400，必须官方 SDK**（`microsoft-cognitiveservices-speech-sdk` 增量装生产 `server/node_modules`，别跑 npm install）。
- **TTS 铁律：绝不读 `fromAudioFileOutput` 临时文件**（回调时只写一半）；不传 AudioConfig，`new SpeechSynthesizer(speechConfig)`，用 `Buffer.from(result.audioData)`（24k48kbps mono mp3）。分句并行；心跳 20s 才带 aiReply，固件每 1.2s 轮询 `/api/device/esp/ai-reply/pending?deviceId=&sid=`。
- **屏幕铁律**：思考中/播放状态屏必须在 `drawMain()` 最先判断并 return；`aiPendingUntil`（75s 兜底）有效即画思考屏。
- `queryStylePrompt` 只喂表达层 say，不改 JSON/evidence/语言/动作；音量无数据显示「暂时读不到本机音量」，不编造 50%。

## 客户端直连 / Tailscale
- 三端直连 `http://8.163.140.176:3000`（必须带 :3000）；`tool.potatokid.cn` 未备案按 Host 403。免登录 `GET /api/apks/:filename` 从 `datas/screen/apks/` 读，白名单 tailscale `{release,debug}.apk`，必须 `res.sendFile`（Range）。
- Tailscale Android 7：tag `1.104.7-tfb3b9b296-g226f029a3`，改动 `3rd/tailscale-src/android7-compat.patch`；降 minSdk 需 SDK_INT 守卫 + core library desugaring `desugar-jdk-libs 2.1.5`。中转 `8.163.140.176:40000`（`tailscale set --relay-server-port=40000 ...`）。只分发已签名 release，绝不传 `android-release-aligned.apk`。设备 `192.168.31.5` 须在 MacBook 用 adb。

## 排查铁律
- 禁止用「你运行的是旧包」当结论，必须查代码级真因。判断版本以客户端上报为准（WS 握手 `commVersion`/`commBuild`/`platform`/`commApp`）；HTTP heartbeat 的 `appVersion` 常滞后（TV Windows 机实测 1.0.3 vs commBuild 2022）。
