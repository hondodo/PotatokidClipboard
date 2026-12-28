# 项目术语与部署约定

## 术语对照

| 日常称呼 | 实际指向 |
| --- | --- |
| home端 / 中控端 | `pscreen_home` |
| tv端 | `potatokid_screen`（源码在 `pscreen/potatokid_screen`） |
| 本地服务 / 数据服务 | `pscreen_server/server` |
| 应用服务 | `app_server` |
| 本地部署 | `ssh 100.83.142.107` 这台机，部署目录 `services/tools/` 不做生产部署了，现在生产部署在aliyun 这台机只做备份的语音转文字服务 |
| 远程部署 / yuntu部署 | `ssh yuntu` 这台机 |
| 阿里云生产机 / aliyun | `ssh aliyun` = `8.163.140.176`，pscreen_server 生产服务 |
| 阿里云测试机 / aliyun-test | `ssh aliyun-test` = `8.148.177.121`（原 aliyun），测试/回退机，HA 仍在此机 |

## 部署规则

- 进程管理统一使用 **pm2**。
- **必须先改源码，再部署到目标机器**。禁止直接修改部署机器里的文件，否则源码与部署代码不同步，会导致功能缺失。

## ⚠️ yuntu / honghao 连接与 pm2 操作注意（极易踩坑，先读这段）

**背景**：app_server 部署在 yuntu（`root@143.203.52.132`）。SSH 配置里 `Host yuntu` 的 `User` 是 **root**，不是 honghao。

- **`honghao@143.203.52.132` 不能直接 SSH 登录**（对端会 `Connection reset by peer`）。所有操作必须先 `ssh yuntu`（root 登录），再切到 honghao。
- **pm2 最坑的一点**：远程 `/home/honghao/.pm2` 下其实并存**两个**守护进程——
  1. 由 **root** 启动的（执行 `pm2 -u honghao` 从 root 跑时连到的就是它）——它是**空的**，list 显示空、reload 不到任何进程；
  2. 由 **honghao 用户**自己启动的——这才是真正在管 `app-server`（pid 属主 honghao）的那个。
  - 所以：**不要用 `pm2 -u honghao`（root 下执行）**，那样连错守护、白忙活一天都查不出原因。正确写法是 **`sudo -u honghao pm2 <命令>`**（例如 `sudo -u honghao pm2 reload app-server` / `sudo -u honghao pm2 list`）。
- 部署目录：`/home/honghao/services/app_server`；前端静态由源码 `web/` → 远程 `build/web/`（`webDir()` 优先读 build/web），文件属主必须是 honghao。
- 本机（Windows Git Bash）**没有 rsync**，但有 `ssh` / `scp`。仅改静态文件时可：`scp` 到 `/tmp` → `install -o honghao -g honghao -m 644` 落到 `build/web/`，保持属主为 honghao，避免 root 写入导致权限错位。
- 健康检查：业务端口 `127.0.0.1:47292/healthz`（返回 200 即通过）。
- `deploy/deploy.sh` 默认 `REMOTE=honghao@143.203.52.132` 直连，在本机直连不通；如需用它，要先改成经 root 跳板再切 honghao，或手动按上面的方式同步。

## 环境相关的部署位置（原有记录）

如果当前在windows这台机：
app_server 在ssh yuntu  ；pscreen_server 服务在 ssh 100.83.142.107 (honghao@honghao-MacBookPro12-1:~/services/tools$) 如果需要查看可在这两台机看，但必须保证在源代码里修改再部署，不能直接在部署目录修改导致代码不同步。它们都是pm2
如果当前在ubuntu这台机：
app_server 在ssh yuntu  ；pscreen_server 服务在当前ubuntu这台机 (honghao@honghao-MacBookPro12-1:~/services/tools$) 如果需要查看可在这两台机看，但必须保证在源代码里修改再部署，不能直接在部署目录修改导致代码不同步。它们都是pm2

# 阿里云（2026-11-30 更新）
ssh aliyun → 生产机 8.163.140.176，以 honghao 登录，pscreen_server 部署目标
ssh aliyun-root → 生产机 root 登录入口，需要时再用
ssh aliyun-test → 测试机 8.148.177.121（原 aliyun），以 honghao 登录，保留作回退/测试；HA(8123) 仍留在旧机 100.83.142.107
ssh aliyun-test-root → 测试机 root 登录入口
注意：ssh aliyun 与 aliyun-test 是两台不同的机器，部署目标以 alias 为准，勿混用。

## 后台 UI 约定（铁律，改 admin 页面前必读）

后台是单一深色主题，样式集中在 `pscreen_server/web/admin.css`，JS 只拼结构。**新增页面／弹窗／表格一律照抄已有范例，不要裸写新结构**。2026-12-12 音乐弹窗贴边就是因为违反这些约定。

### 1. 弹窗必须 `dialog-head / dialog-body / dialog-foot` 三段（最常踩）

CSS 事实（不是建议）：

```css
.card          { padding: var(--space-4); }
.card.dialog   { padding: 0; }   /* 弹窗内边距强制归零 */
.dialog-head   { padding: 16px 18px; border-bottom: 1px solid var(--line); }
.dialog-body   { padding: 18px; overflow: auto; display: grid; gap: 14px; }
.dialog-foot   { padding: 14px 18px; border-top: 1px solid var(--line); }
.dialog        { width: min(560px, 100%); max-height: 88vh; display: flex; flex-direction: column; }
.dialog.wide   { width: min(880px, 100%); }
```

所以**把内容直接塞进 `.card dialog` = padding:0 = 全部贴边**。正确模板（参照 `web/admin_js/15-ai-reply.js` 波形弹窗）：

```js
root.innerHTML = `<div class="overlay">
  <div class="card dialog" role="dialog" aria-modal="true">
    <div class="dialog-head">
      <h3>标题</h3>
      <button class="icon-btn" type="button" data-close>×</button>
    </div>
    <div class="dialog-body">
      ...实际内容（搜索框、列表、表单）...
    </div>
    <div class="dialog-foot">
      <button class="btn" data-cancel>取消</button>
      <button class="btn primary" data-save>保存</button>
    </div>
  </div>
</div>`;
```

要点：
- 内容多时滚动交给 `.dialog-body`（已有 `overflow:auto`），**不要给整个 dialog 加 `max-height;overflow:auto`**，否则头/脚会被一起滚走。
- **不要**用内联 `padding:24px` 之类的补丁绕过约定。已知历史例外：「编辑歌曲信息」弹窗用了内联 padding，不要照抄它当范例。
- 关闭入口：头部 `×` 和底部「取消」都要绑定；点遮罩关闭是可选加分项。
- 标题和说明文字分两行：`h3` / `h4` + 独立 `<p class="hint">`。**不要**把 `.hint` 写成行内 `span` 紧跟标题（会挤成一行）。

### 2. 遮罩与浮层层级

- `.overlay` 是 `position:fixed; inset:0; z-index:50`，自带 `padding:18px`。
- 候选菜单／下拉**必须挂到 `body` 上用 `position:fixed`**（z-index 95/96），放弹窗里会被 `.dialog-body` 的 `overflow:auto` 裁掉；放表格里会被 `overflow:auto` / sticky 表头裁掉。参照 `.re-combo-menu` / `.dp-menu`。
- 叠在弹窗之上的第二层选择器用 `.ent-pick-layer`（z-index 60，高于 overlay）。

### 3. 令牌与卡片间距

`:root` 里已有字号/间距令牌，**新增页面一律引用，不要写魔法数字**：

- 字号：`--fs-xs:11px` `--fs-sm:12px` `--fs-base:13px` `--fs-lg:14px` `--fs-xl:16px` `--fs-2xl:19px`
- 间距：`--space-1:4px` `--space-2:8px` `--space-3:12px` `--space-4:16px`
- `input / select / textarea / button` 统一用 `--fs-base`，别再单独写 13px。
- 普通卡片自带 `padding: var(--space-4)`；`.dialog` 是唯一例外，靠三段结构给 padding。

### 4. 表格

- 外层 `.table-wrap`，`table{min-width:980px}`；需要固定列宽时 `table-layout:fixed` + 手写每列 `th` 宽度 + `td{overflow-wrap:anywhere}`（参照 `.esp-btn-table`）。
- sticky 表头背景**必须不透明**，否则内容会透上来。
- 长文本完整换行，不要 `white-space:nowrap` 截断关键内容。

### 5. 新增顶级页面（tab）

`admin.html` 里同时加 `data-tab="xxx"` 按钮和 `<section id="tab-xxx" class="panel" hidden>`；`web/admin_js/99-boot.js` 的 tab 列表和首次进入加载分支也要加，否则 JS 不加载。

**还必须登记导航分组（血泪坑，2026-12-16 广播电台踩过）**：`98-navigation.js` 的 `adminNavGroups` 会在运行时 `oldNav.replaceWith(...)` 把 `admin.html` 里那一排平铺 tab **整个替换掉**，只渲染登记进某分组 `tabs:[]` 的入口。**新增 tab 若漏登记 → HTML 里有按钮有 section 也永远显示不出来**，用户会以为"整个功能没部署"。所以每加一个顶级 tab，必须在 `98-navigation.js` 的某个分组 `tabs` 数组里加上它（内容/播放类归 `content`，如 music/radio；设备类归 devices；智能语音类归 intelligence），并升 `98-navigation.js?v=` 版本。新增电台页时就因为漏这一步，后端全通但后台点不出来。范例：独立「我的音乐」页。

### 6. 静态资源缓存版本

改 `admin.html` 或 `admin_js/*.js` **必须同步升 `<script src="...?v=...">` 的版本号**，否则浏览器吃旧缓存，线上看不出改动。部署后用 `fetch` 核对版本字符串和新增代码标记，别只看 HTTP 200。

### 7. 多勾选列表的交互（用户明确要求，反复强调过）

任何"勾选一批歌曲／设备"的地方：
- 必须有**搜索筛选 + 全选筛选结果 + 取消筛选结果选择**；**各区域独立一套**（例如「动态列表授权」和「单独授权歌曲」不能共用工具栏，否则选歌曲会连列表一起选上）。
- 流程尽量两步：**勾选 → 保存**，不要要求"先点加入、再点保存"三步（用户漏过导致列表为空）。需要保存前调序时，"加入"按钮才作为可选步骤保留。
- 搜索为空时，"全选筛选结果"= 全选当前区域全部项；隐藏项已有勾选不被搜索清除。
- 上传队列：**成功项自动移出**，失败项保留可重试；批次结束清空文件选择框。
- 提示语要具体（指出哪个字段、来源是什么）；没有诊断原因时明说"旧记录无法还原"，不要写"请核对信息"这种空泛提示。

### 8. 改完 UI 的自查清单

- [ ] 弹窗用了三段结构，没有裸塞内容、没有内联 padding 补丁
- [ ] 头部 × 和底部取消都能关闭
- [ ] 浮层挂 body + fixed，z-index 高于 overlay
- [ ] 引用令牌，没有新写的魔法数字
- [ ] 新 tab 已在 `99-boot.js` 注册
- [ ] 新 tab 已登记进 `98-navigation.js` 的 `adminNavGroups` 某分组（否则五分组导航里看不见）
- [ ] `v=` 缓存版本已升（含 `98-navigation.js?v=`）
- [ ] `node --check` + 线上 `fetch` 核对版本字符串与实际代码
- [ ] 纯静态改动可只部署 `build/web/`；服务端契约变了才重启 pm2，固件逻辑变了才编译 OTA（三件事不要混为一谈）

## ESP 固件编译与发布 SOP（2026-12-15 实测跑通，下次直接照抄）

**编译机 ≠ 生产机**：编译机是 `100.83.142.107`（Tailscale 内网名同为 100.83.142.107，Ubuntu，git 仓库 `~/codes/PotatokidClipboard`），生产机是 `ssh aliyun`（8.163.140.176）。编译产物必须再送到 aliyun 发布才会触发 OTA。编译机可免密 `ssh aliyun`、可直连 `http://8.163.140.176:3000`，所以两种场景都不用绕回 Windows 传文件。

**铁律**：源码只能在 Windows 本地改 → `git commit + push` → 编译机 `fetch + reset` 取最新，**绝不在编译机/生产机直接改代码后编译**。真实 `secrets.h` 只在编译机仓库里、不入版本库；`git reset --hard` 不会删它，编译前确认仍在。版本号每次递增（`APP_VER` oled-x.y）。同一 FQBN/core/库版本复用构建目录，不再每版新建缓存：S3 主机 oled-9.69 起用 `esp_devices/tools/build_s3_fw.sh`（`~/build-s3-custom`，`PartitionScheme=custom` + 临时的同目录 `partitions.csv`，编完自动删）；旧 `~/build-9.11` 是 `no_fs` 缓存，不可与 custom 混用。版本产物统一在 `~/firmware-artifacts/oled-<版本>/`。2026-12-16 oled-9.12 增量编译实测56.95秒。芯片/编译选项变化用独立缓存；必要时才 --clean。下方旧示例的 `build-<VER>` 仅历史写法，核验/发布一律以 `~/firmware-artifacts/oled-<VER>/` 的版本产物为准，禁止以缓存目录名判断版本。

### 场景 A：当前在 Windows（Git Bash）

```bash
# ① 本地改源码 → 提交推送
cd E:/Code/potatokid_clipboard
git add <改动文件> && git commit -m "..." && git push origin HEAD

# ② 编译机拉取到最新提交（确认 APP_VER 已递增）
ssh 100.83.142.107 'cd ~/codes/PotatokidClipboard && git fetch origin && git reset --hard origin/main && git log -1 --oneline && grep -n "APP_VER" esp_devices/firmware/potatokid_esp/potatokid_esp.ino | head -1 && ls esp_devices/firmware/potatokid_esp/secrets.h'

# ③ 编译（只编译，不 --upload；<VER> 换成本次版本号，如 9.1）
#    【S3 主机 · oled-9.69 起】必须先复制 partitions.csv 并用 PartitionScheme=custom；直接跑脚本最稳：
ssh 100.83.142.107 'cd ~/codes/PotatokidClipboard && bash esp_devices/tools/build_s3_fw.sh'

# ④ 核对 bin 含新版本/新协议字符串 + 记录 sha256
ssh 100.83.142.107 'grep -a -o "oled-<VER>" ~/firmware-artifacts/oled-<VER>/potatokid_esp.ino.bin | head -1; sha256sum ~/firmware-artifacts/oled-<VER>/potatokid_esp.ino.bin'

# ⑤ 编译机 → 生产机中转目录（先建目录，否则 scp 报 Failure）
ssh 100.83.142.107 'mkdir -p /tmp/pk-ota && cp ~/firmware-artifacts/oled-<VER>/potatokid_esp.ino.bin /tmp/pk-ota/firmware.bin'
ssh aliyun 'mkdir -p /tmp/pk-ota'
scp 100.83.142.107:/tmp/pk-ota/firmware.bin aliyun:/tmp/pk-ota/firmware.bin

# ⑥ 到【发布】一节（在三台任一处执行均可，见下）
```

### 场景 B：当前已在编译机（Ubuntu / Tailscale 100.83.142.107）

源码仍须先在 Windows 端 commit+push（铁律），本场景只是**编译与发布全程不回 Windows**：

```bash
# ① 编译机拉最新（同上，无 ssh 前缀）
cd ~/codes/PotatokidClipboard
git fetch origin && git reset --hard origin/main && git log -1 --oneline
grep -n "APP_VER" esp_devices/firmware/potatokid_esp/potatokid_esp.ino | head -1
ls esp_devices/firmware/potatokid_esp/secrets.h

# ② 编译（S3 主机：脚本自动复制 partitions.csv + PartitionScheme=custom，编完删临时文件）
bash esp_devices/tools/build_s3_fw.sh

# ③ 核对 bin
grep -a -o "oled-<VER>" ~/firmware-artifacts/oled-<VER>/potatokid_esp.ino.bin | head -1
sha256sum ~/firmware-artifacts/oled-<VER>/potatokid_esp.ino.bin

# ④ 编译机直接 scp 到生产机（免密已验证，无需回 Windows）
ssh aliyun 'mkdir -p /tmp/pk-ota'
scp ~/firmware-artifacts/oled-<VER>/potatokid_esp.ino.bin aliyun:/tmp/pk-ota/firmware.bin

# ⑤ 到【发布】一节
```

### 发布（两场景相同，在 aliyun 上执行）

后台口令 `honghao` / `123456`。接口 `POST /api/admin/firmware` 自动算 size/sha256/uploadedAt 并清旧 OTA 租约；`version` 由请求体传入，**必须与源码 APP_VER 一致**，不要靠从 bin 里读。S3 用 `target=esp32s3`（firmware.bin + meta.json），C6 是另一条轨 `target=esp32c6`（firmware-c6.bin + meta-c6.json），别发错。

```bash
ssh aliyun 'set -e
D=/home/honghao/services/tools/datas/firmware
cp -p "$D/firmware.bin" /tmp/pk-ota/firmware.bin.before   # 备份旧固件
cp -p "$D/meta.json" /tmp/pk-ota/meta.json.before
curl -s -c /tmp/pk-cookie.txt -X POST http://127.0.0.1:3000/api/admin/login \
  -H "Content-Type: application/json" -d "{\"username\":\"honghao\",\"password\":\"123456\"}" >/dev/null
curl -s -b /tmp/pk-cookie.txt -X POST http://127.0.0.1:3000/api/admin/firmware \
  -F "target=esp32s3" -F "version=oled-<VER>" -F "notes=<本次改动说明>" \
  -F "file=@/tmp/pk-ota/firmware.bin"'
```

### 发布后核对（三者 sha256 必须一致，缺一不可）

```bash
ssh aliyun 'cat /home/honghao/services/tools/datas/firmware/meta.json; \
sha256sum /home/honghao/services/tools/datas/firmware/firmware.bin; \
curl -s http://127.0.0.1:3000/api/device/firmware/download -o /tmp/pk-ota/dl.bin; \
sha256sum /tmp/pk-ota/dl.bin; \
grep -a -o "oled-<VER>" /home/honghao/services/tools/datas/firmware/firmware.bin | head -1'
```

**核对点**：meta.json 的 sha256 = 磁盘 firmware.bin = 设备下载接口返回，三值相同；bin 内能 grep 到 `oled-<VER>` 和本次新增协议字符串。设备下次心跳检测到版本不同会自行下载升级，无需手动推 OTA。真机升级后用后台测试台下发光照 sid 筛 `[stream] chunk-next` / `[play] end` 验证。

### S3 主机分区表 / VADNet 模型分区（oled-9.69 起的铁律）

**完整契约见 `docs/esp32s3-host-partitions.md`，改分区前必读。** 要点：

- **S3 主机（16MB Flash）**：sketch 目录的 `partitions_s3.csv` 复制为 `partitions.csv` + `PartitionScheme=custom` 编译；当前表 = 4MB `app0`(0x10000) + 4MB `app1`(0x410000) + `model` **0x810000 / 0x3E0000** + `coredump` 0xBF0000 + `storage` 0xC00000/0x400000；`nvs` 仍是 0x9000/0x5000。
  - **不得自行删掉/缩小 `model` 分区**（放 `srmodels.bin`，VADNet 模型，3340296B）。12-27 为了挤 4MB 双槽删掉它导致 VADNet 静默失效、退回本地 RMS VAD——这是不可接受的事故。除非用户明确表示要调整分区，否则不许改分区表。
  - 改表必须同一次改动更新 `partitions_s3.csv`、`docs/esp32s3-host-partitions.md`、`rules.md`、`esp_devices/README.md`，重新线刷分区表并重烧 `srmodels.bin`。
  - **禁用 `merged.bin` 整片刷写**（16MB 整片写会擦掉 model 分区）。线刷：`esptool --chip esp32s3 --port <串口> --baud 921600 write_flash --flash-mode dio --flash-freq 80m --flash-size 16MB 0x0 bootloader.bin 0x8000 partitions.bin 0xe000 boot_app0.bin 0x10000 app.bin 0x810000 srmodels.bin`。线刷前先确认已接线；本机无线刷条件时请用户提供的端口。
  - `srmodels.bin` 来源：`~/.arduino15/packages/esp32/tools/esp32s3-libs/3.3.12/esp_sr/srmodels.bin`（sha256 `c7ea0195…`）；`boot_app0.bin` 在 `~/.arduino15/packages/esp32/hardware/esp32/3.3.12/tools/partitions/`。
  - 编译选项变了（`no_fs` → `custom`）要用独立构建缓存（脚本用 `~/build-s3-custom`），不要复用旧 `~/build-9.11`。
- **C6 从机（4MB Flash）**：内置 `no_fs`，FQBN `esp32:esp32:esp32c6:FlashSize=4M,PartitionScheme=no_fs`（app 槽 `0x1F0000`），**不套用 S3 分区表**，sketch 目录不能残留 `partitions.csv`；C6 库里没有 esp-sr，固件用 `#if !defined(CONFIG_IDF_TARGET_ESP32C6)` 走空实现，心跳 `vad:{"ok":0,"e":"n/a"}`，后台不报警。
- **固件只用 VADNet**：本地 RMS 阈值 VAD 已删除（oled-9.69）。模型/分区缺失时：开机自检 `[vad] sr FAIL err=no-model`、心跳 `vad:{"ok":0,"e":"no-model"}`、后台卡片红标「VADNet 不可用」、按键提问屏幕提示「VADNet 不可用 / 模型分区缺失」并中止采集。**绝不静默降级**。
- **发布顺序**：两台 S3 主机 `auto=1`，先线刷（分区表 + `srmodels.bin` + 新 app）再发布 OTA；若先发 OTA 必须立刻线刷，否则设备会报 VADNet 不可用（预期行为）。
- 服务端 `FW_APP_SLOT = { esp32s3: 0x400000, esp32c6: 0x1F0000 }`；心跳 `vad` 字段必须在 `normalizeMachine` 白名单里（`normalizeVad` + `MACHINES_VOLATILE_KEYS`），否则后台看不到。

