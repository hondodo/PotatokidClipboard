# pscreen_server_sync

把 aliyun 生产机上运行的 pscreen_server（源码 + 运行时数据）备份到本机，用于阿里云到期后的本地接管，避免数据丢失。

```
aliyun:~/services/tools/   ──(rsync over ssh)──▶   /home/honghao/services/tools/
        server/  build/web/  datas/  uploads/
```

本服务自身运行在 `/home/honghao/services/tool_sync`，监听 **127.0.0.1:3001**，页面 `http://localhost:3001/sync`。

## 守则（必须遵守）

1. **改代码只在源码目录**：`~/codes/PotatokidClipboard/pscreen_server_sync/`。
2. **部署目录不许手改**：`~/services/tool_sync/` 只接收从源码复制过来的文件，任何手动修改都会在下次部署时被覆盖。
3. **服务只能从部署目录启动**，禁止在源码目录 `node server.js` 或 `pm2 start`，否则会出现「两份代码、两个状态文件、端口抢占」。
4. 改完后按「部署」一节同步过去并 `pm2 restart`。
5. 备份目录 `/home/honghao/services/tools` 是**数据副本**，同样不要手改；要改配置去改 aliyun 上的源。

## 部署（修改源码后）

```bash
~/codes/PotatokidClipboard/pscreen_server_sync/deploy.sh
```

脚本做的事：把 `server.js` `sync.js` `package.json` `deploy.sh` 和 `public/` 复制到 `~/services/tool_sync`，然后 `pm2 restart pscreen-sync`（没跑过则 start）。它会在源码目录执行时拒绝运行于部署目录，避免从部署目录反向覆盖。

手动等价命令（脚本不可用时）：

```bash
SRC=~/codes/PotatokidClipboard/pscreen_server_sync
DST=~/services/tool_sync
cp -f $SRC/server.js $SRC/sync.js $SRC/package.json $DST/
rm -rf $DST/public && cp -r $SRC/public $DST/public
~/.npm-global/bin/pm2 restart pscreen-sync
```

注意：

- `config.json` / `state.json` 只存在于部署目录，**部署时不要覆盖**（它们记录间隔设置和同步历史）。
- pm2 不在 PATH 里，必须用全路径 `~/.npm-global/bin/pm2`。

## 启动 / 停止 / 状态

```bash
export PATH=$HOME/.npm-global/bin:$PATH

pm2 start ~/services/tool_sync/server.js --name pscreen-sync --cwd ~/services/tool_sync --time
pm2 restart pscreen-sync
pm2 stop pscreen-sync
pm2 ls
pm2 save            # 保存进程列表，重启机器后 pm2 resurrect 自动拉起
```

端口：3001（`lsof -nP -iTCP:3001 -sTCP:LISTEN` 查看占用）。

## 查日志

```bash
export PATH=$HOME/.npm-global/bin:$PATH
pm2 logs pscreen-sync --lines 100          # 实时
pm2 logs pscreen-sync --lines 100 --nostream
```

日志文件：`~/.pm2/logs/pscreen-sync-out.log`（同步结果）、`~/.pm2/logs/pscreen-sync-error.log`（失败原因）。

每次运行输出一行：`[sync] 增量完成：N 项，Xms`；失败会打印 rsync 的最后两行错误。

## 页面能做什么

- 看上次同步时间、模式、变更数量、耗时、本地占用
- 看最近变更的文件清单和历史记录
- 改同步间隔（5~720 分钟，默认 60）和开关自动同步
- 手动触发「立即增量同步」；「全量同步（镜像）」会弹确认

## 同步语义

| 模式 | 命令 | 行为 |
|---|---|---|
| 增量（定时/默认） | `rsync -a --itemize-changes` | 按 mtime + size 只传有变化的文件；本地多出来的旧文件**保留** |
| 全量（手动） | 同上 + `--delete` | 严格镜像，本地多余文件会被删除 |

- **首次启动**（state.json 里没有 lastRun）自动做一次全量；远端约 868MB，视带宽要跑几十分钟。
- 之后每次启动先跑一次增量，再按间隔定时增量。
- 依赖本机 `~/.ssh/config` 里的 `aliyun` 别名（honghao@8.163.140.176，免密）；别名失效时同步会报 `ssh: Could not resolve hostname` 或超时。

## 配置文件

`~/services/tool_sync/config.json`（页面保存时自动写入）：

```json
{
  "remote": "aliyun",
  "remotePath": "~/services/tools/",
  "localPath": "/home/honghao/services/tools",
  "intervalMinutes": 60,
  "autoSync": true
}
```

`state.json` 记录最近一次结果、最近 500 条变更、最近 50 次历史、本地占用。**删掉它会触发下一次全量同步。**

## 注意事项

1. **数据滞后窗口 = 同步间隔。** 默认 60 分钟，意味着 aliyun 若在最坏时刻挂掉，最近 1 小时的写入（录音、配置改动）会丢。在意的话把间隔调到 15~30 分钟，增量只传差异，开销很小。
2. **全量有删除风险。** `--delete` 会删掉本地有、远端没有的文件；执行前确认 aliyun 上的数据是完整的。
3. **本机不再常驻 pscreen_server 主服务。** 原来的 `my-server`（3000 端口）已 stop + delete + `pm2 save`；要用本地备份接管，需手动在 `~/services/tools/server` 启动，且注意端口与前端 API 地址。
4. **mtime 陷阱**：rsync 默认用 mtime+size 判断变化，远端文件内容改了但时间戳没变时会漏同步，此时手动点一次全量。
5. **别在部署目录留草稿**：调试请在源码目录进行，部署目录保持与源码一致。
6. pm2 的 `pm2-logrotate` 管着日志轮转，不要手动删正在写入的日志。

## 故障排查

| 现象 | 处理 |
|---|---|
| 页面「服务不可达」 | `pm2 ls` 看是否 online；`pm2 logs pscreen-sync` 看崩溃原因 |
| 提示「已有同步任务在进行中」 | 等当前 rsync 结束；必要时 `pkill -f itemize-changes` 后重启服务 |
| 同步一直失败、日志是 `Permission denied` | 检查 `ssh aliyun 'echo ok'` 是否免密 |
| 本地文件比远端多很多 | 手动点一次「全量同步（镜像）」 |
| 想重置全部状态 | 停服务 → 删 `state.json` → 启动（会重新全量） |
