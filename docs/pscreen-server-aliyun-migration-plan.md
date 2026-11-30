# pscreen_server 迁移到阿里云 ECS（与 HA 分离）清单

> 调研时间：2026-11-30。本文档只做**只读排查**，未对 `100.83.142.107` 做任何改动。
> 目标：把 `ssh 100.83.142.107` 上的 `pscreen_server`（pm2 进程 `my-server`，端口 3000）迁到阿里云 ECS `ssh aliyun`（**现为 `8.163.140.176`**），**HA 继续留在旧机**。最后把 `ptool` 域名解析切到 aliyun 验证。
>
> **2026-11-30 服务器变更**：`aliyun` 别名已改指生产机 **`8.163.140.176`**；原 `8.148.177.121`（含 Tailscale `100.104.90.110`）改名 **`aliyun-test`**，作测试/回退机。本文下方出现 `8.148.177.121`、`100.104.90.110` 的地方均为**旧测试机**信息，不代表当前生产机；新生产机 Tailscale IP 待确认。HA(8123) 仍留在旧机 `100.83.142.107`。

## 一、结论概览

- **代码必须从本地源码上传**，不能从旧机拷——本地源码比旧机新（deviceTypes/admin.html 有新增功能），从旧机拷会回退改动。
- **运行数据必须从旧机快照拷贝**——`datas/` 58M（含实时心跳写入的 machines.json、realtime/outbox）、`uploads/` 57M。
- **HA 不用改地址**：`datas/admin/ha.json` 里的 `http://100.83.142.107:8123` 本身就是 Tailscale 地址，已从 aliyun 实测 HTTP 200，可直接用。
- **aliyun 是干净新机**：无 Node、无 pm2、空目录、无端口占用，需要从零装环境。
- **2GiB 内存必须改 pm2 配置**：单实例 fork + 限堆，绝不能照搬旧机的 cluster 模式。

## 二、要上传的内容

### A. 服务端代码（来源：本地仓库，不是旧机）

用现有 `pscreen_server/server/deploy.sh push` 即可，脚本已排除 `datas/`、`uploads/`、`*.bak-*`：

```bash
cd E:/Code/potatokid_clipboard/pscreen_server/server
./deploy.sh push honghao@aliyun:/home/honghao/services/tools/server
```

覆盖的核心文件（22 个 js）：`server.js` `admin.js` `deviceTypes.js` `ha_catalog.js` `haDeviceVisibility.js` `realtime.js` `programs.js` `scenes.js` `claims.js` `accounts.js` `forward.js` `traffic.js` `esp_sys.js` `parental_family.js` `parental_share.js` `app_update_proxy.js` `config.js` `definds.js` `production.config.js` `ecosystem.config.js` 等。

> **重要分叉**：本地 `deviceTypes.js` 比旧机多 `sleepGraceSeconds`（休眠宽限）和 color 长度 40→400 两处改动；静态 `admin.html`、`admin_js/10-device-types.js` 也相应更新。所以务必以本地为准。

### B. Web 静态资源（来源：本地仓库，deploy.sh 自动带到 `../build/web`）

`admin.html` `admin.css` `index.html` `realtime.html` `realtime.css` `shared.css` + `admin_js/` `realtime_js/` 两个拆分目录。**不要带旧机 build/web 下几十个 `.bak-*` 文件**。

### C. 运行数据（来源：旧机快照，脚本不带，需单独拷）

从旧机 `/home/honghao/services/tools/datas/` 整体打包（58M）：

| 子目录/文件 | 大小 | 说明 | 必带 |
|---|---|---|---|
| `admin/machines.json` | 59K | 设备表，被心跳持续写 | ✅ |
| `admin/layouts.json` `deviceTypes.json` `scenes.json` `parental_*.json` 等 | ~2M | 管理配置、设备类型字典覆盖层 | ✅ |
| `admin/ha.json` | 243B | **HA 连接配置（含 token）** | ✅ |
| `admin/haDeviceVisibility.json` | 238B | HA 设备可见性 | ✅ |
| `realtime/` | 11M | events.jsonl / history.jsonl / reads / outbox | ✅ |
| `firmware/` | 19M | 固件 bin（含历史 .bak-7.x） | ✅（可只留当前 bin） |
| `users/` | 7.3M | 账号与剪贴板数据 | ✅ |
| `esp_audio/` `esp_speech/` `screen/` `translations/` `stats/` `register/` `app_update/` `backups/` | ~12M | ESP 音频、注册账号、更新配置等 | ✅ |
| `forward_config.json` `forward_log.jsonl` | ~10K | 转发配置（含 serviceToken） | ✅ |
| `admin/claim-backups/` | 11M | 历史认领备份 | 可选（可不带） |
| `backups/programs/` | 1.8M | 节目单备份 | 可选 |

`uploads/` 57M 是历史日志/截图（MyStar 上传），**可不带**（新机从零开始收集）；若要完整保留历史，一并拷 `honghao@100.83.142.107:/home/honghao/services/tools/uploads/`。

**拷贝时避开写入竞争**：machines.json、realtime/outbox 正被心跳实时写。建议先在旧机打包快照（`tar czf`），或短窗口内 `rsync`，差异可接受——旧机不停机的话，切域名前最后再增量同步一次 `datas/admin` 和 `datas/realtime`。

### D. 凭据/密钥类文件（随 datas 一起带，注意权限）

- `datas/admin/ha.json`（HA token）
- `datas/forward_config.json`（serviceToken）
- `datas/app_update/config.json`（apiKey）
- `server/.npmrc`（私有源配置，deploy.sh 会带）
- `datas/register/users/`（账号密码体系）

## 三、必须修改的配置

### 1. pm2 启动方式（aliyun 2GiB 关键）

旧机是 `cluster` 模式（uptime 2D、重启 147 次），但**源码 `ecosystem.config.js` 注释明确写着"有状态服务，instances 只能 1，不要 cluster"**（WebSocket 连接表在内存里，多实例不共享）。aliyun 用 fork 单实例 + 限堆，不能照搬旧机。

在 aliyun 的 `ecosystem.config.js` `env` 里加：

```js
env: {
    PORT: 3000,
    NODE_OPTIONS: '--max-old-space-size=256',
},
max_memory_restart: '400M',
instances: 1,
exec_mode: 'fork',
```

（本地源码 `ecosystem.config.js` 当前 `instances: 1` 已经是 fork 默认，只需补 `NODE_OPTIONS` 和 `max_memory_restart`。）

同时给 2GiB 机器加 1GB swap，防 npm install / 突发 OOM。

### 2. HA 地址（无需改，但需验证）

`ha.json` 的 `baseUrl: "http://100.83.142.107:8123"` 是 Tailscale 地址。已从 aliyun 实测 HTTP 200，**保持原样即可**。HA 服务继续在旧机跑，aliyun 的 pscreen_server 通过 Tailscale 调用它。

### 3. 转发 / 更新上游（无需改）

- `forward_config.json` → `http://143.203.52.132:47292`（yuntu app-server），aliyun 实测可达。
- `datas/app_update/config.json` → 同地址，可达。

这两个服务留在 yuntu，不动。

### 4. 目录路径（无需改）

`config.js` 里 `../datas`、`../uploads`、`../build/web` 都相对 cwd 解析。`deploy.sh` 部署到 `/home/honghao/services/tools/server`，从该目录 pm2 start 即可对上。**不要在其他目录裸启 `pm2 start server.js`**。

### 5. 安全组（aliyun 控制台）

放行入方向：
- `TCP 3000`（pscreen_server，来源按需，验证期可用 Tailscale 网段 `100.64.0.0/10`）
- 已有的 `UDP 40000`（Peer Relay）、`TCP 12345`+`UDP 3478`（自建 DERP）保留
- `ptool` 域名若走公网 80/443，需另配 nginx 反代到 3000，并放行 80/443

### 6. Node 环境（aliyun 需安装）

旧机 Node 版本未提供给脚本，aliyun 从零装。建议 **Node 20 LTS**（项目无原生编译依赖）：

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pm2
export PATH="$HOME/.npm-global/bin:$PATH"   # 非交互 ssh 需带
pm2 startup systemd -u honghao --hp /home/honghao
sudo env PATH=$PATH:/usr/bin pm2 startup systemd -u honghao --hp /home/honghao
```

在 server 目录 `npm install`（用 `.npmrc` 的源）后再 `pm2 start ecosystem.config.js`。

## 四、HA 分离的架构与验证

迁移后拓扑：

```
客户端(TV/中控/parent) ──域名 ptool──> aliyun pscreen_server(3000)
                                          │ Tailscale
                                          ├──> 旧机 HA(100.83.142.107:8123)  读设备状态/下发控制
                                          └──> yuntu app-server(143.203.52.132:47292)  更新/转发
旧机 100.83.142.107: HA 继续运行，pscreen_server(my-server) 可停或保留作备份
```

关键点：
- **HA 设备状态的实时通道**：home 端（pscreen_home）是直连 HA WebSocket 的，不经过 pscreen_server；服务端只做设备类型字典解析和带参动作计算。所以 HA 留在旧机、通过 Tailscale 访问，功能不受影响。
- 迁移后在 aliyun 上验证：

```bash
ssh aliyun 'curl -s -o /dev/null -w "%{http_code}\n" http://100.83.142.107:8123/'   # 期望 200
ssh aliyun 'curl -s -o /dev/null -w "%{http_code}\n" http://localhost:3000/'         # pscreen_server 自身
```

## 五、上线切换顺序（建议）

1. aliyun 装 Node 20 + pm2，建 `/home/honghao/services/tools/`，加 swap。
2. `deploy.sh push` 把**本地**代码 + web 静态资源传到 aliyun。
3. 从旧机快照拷 `datas/`（可先不带 claim-backups），按需拷 `uploads/`。
4. 改 aliyun 的 `ecosystem.config.js`（fork 单实例 + 限堆），`npm install`，`pm2 start ecosystem.config.js`。
5. 验证 aliyun:3000 自身、到 HA(8123)、到 yuntu(47292) 都通；用 Tailscale IP `100.104.90.110:3000` 先内部验证功能。
6. **域名切换前**：对旧机 `datas/admin`、`datas/realtime` 做最后一次增量 rsync（心跳还在写）。
7. 把 `ptool` 域名解析改到 aliyun，观察客户端连接与设备状态。
8. 保留旧机 `my-server` 运行一段时间作回退（域名指谁，谁对外服务；两台同时跑不冲突，但注意 machines.json 会被两边心跳写——**回退时要反向同步数据**）。

## 六、待确认 / 风险

- **双机心跳写同一份数据**：切换后旧机的 my-server 若不停，仍有设备心跳写旧机 machines.json。建议切换成功后停掉旧机 my-server（`pm2 stop my-server`，不删除），只留 HA；需要回退时再启。
- **`ptool` 域名当前解析**：未查 DNS 当前指向；切换前确认 TTL，验证期可先改小 TTL。
- **数据一致性窗口**：从快照到切域名之间，realtime/outbox 会继续增长，最后一步增量同步要覆盖到。
- **旧机代码已分叉**：本地 deviceTypes.js/admin.html 更新，旧机若不更新不影响（旧机只留 HA）；但**绝不能从旧机回同步代码到本地**（`deploy.sh pull` 会覆盖本地新改动）——本次全程不要用 pull。
