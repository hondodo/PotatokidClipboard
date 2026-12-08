# 动作封装 · 实现排期 v0.2

> 状态：**用户已拍板开工（2026-12-08 11:51），P1~P6 全部实现**。日期：2026-12-08
> 落地记录见 `.workbuddy/memory/2026-12-08.md`；服务端/Admin 已部署；Home Dart 仅改源码未编译（App 编译需用户明确指令）。
> 下方「开工前需拍板」一节保留为当时的决策记录：token 格式已定为 `{@w:<deviceId>.<wrapperId>}`。

---

## 实现状态速览

| 批次 | 状态 | 关键落点 |
|---|---|---|
| P1 后端地基 | ✅ | `server/deviceTypes.js` `normalizeWrappers`；`server/admin.js` `parseEspWrapperTokens` / `resolveEspWrapperValues` / `renderEspTemplate` 未解析保留原文 |
| P2 编辑器 | ✅ | `web/admin.html` 动作封装 details；`web/admin_js/10-device-types.js` `renderReWrappers` / `readReWrappers` / `verifyReWrappers` |
| P3 模板场景 | ✅ | 新 `web/admin_js/12b-wrappers.js`；`04-ha.js` `wrappers` 入参 + `__wrapperBadge`；`11-esp.js` 点选插入 + 同构预览 |
| P4 系统变量虚拟设备化 | ✅ | `11-esp.js` `espSysVarVirtualEntities()` 替代顶部固定块，home 卡片机制不动 |
| P5 测试与部署 | ✅ | `test/wrapper_test.js` 8 项；全量回归通过；按部署铁律上线 |
| P6 智能控制 + 卡片动作 | ✅（Dart 未编译） | `12-smart.js` 翻译到 SMART_HA_ACTIONS；`device_type_dictionary.dart` + `home_controll_board.dart` 支持 `wrapper@`，复用现有 onClick 白名单 |

> 原草稿内容（排期依据）如下，保留备查。

---

## 原草稿：`待确认后开工` 版本

> 状态：**排期草稿，待确认后开工**。日期：2026-12-08
> 依据：`docs/device-action-wrapper-draft.md` v0.2（总纲）+ `docs/device-action-wrapper-editor-design.md` v0.1（编辑器设计）。
> 排期用「批次 + 依赖」表达，不写死日历日期——每批有独立可验证产出，按实际节奏推进。

---

## 一、总原则（边界先钉死）

- **不动**：ESP 固件、Home/TV 客户端、不新增 OTA；现有写 entity_id 的模板与卡片 JSON 保持可用（新旧并存）。
- **不新造**：动作通道、实体匹配规则——全部复用现有白名单（`SMART_HA_ACTIONS` + 卡片 onClick）与后缀匹配（`{s:后缀}` 规则）。
- **每批独立可验证**：一批交付一个能用的能力，不攒到最后一次性上线。
- **服务端/后台可直接部署**（用户此前明确）；App 编译需单独指令——本计划不涉及 App 改动。

---

## 二、开工前需拍板的 1 个点：封装 token 的格式

解析器输入格式必须先定，否则服务端和测试都没法写。设计已定方向：**token 由点选生成、用户不可见、封装引用而非固化实体**（改封装全局生效）。沿用草稿 3.5 的锚点原则，建议：

```
{@w:<设备锚点>.<封装id>}     例：{@w:dev_3030f96cd03c.on}
```

- `@w` 前缀与现有 `ESP_TPL_TOKEN_RE`（点号小写，admin.js:4527）和 `{sys.xxx}` 都不冲突，单独一条正则解析，不动现有规则。
- `<设备锚点>` 用 deviceId（改名不变）；`<封装id>` 类型内唯一。
- 解析链：`@w` token → deviceId → typeKey（`classification`/`virtualClasses`）→ 该类型封装定义 → feature 匹配实体 → 取 state/attr 或翻译动作。
- 界面上用户只看到"开机 / 当前风速"，插入的是上面这串，不用管。

**这个格式一旦定下，服务端解析、前端插入、单测三处同时按它实现，中途不改。** 请确认或给出你想要的写法。

---

## 三、批次总览

| 批次 | 交付物（可验证） | 主要文件 | 依赖 |
|---|---|---|---|
| P1 后端地基 | 封装能定义、能存、能热更新 | `deviceTypes.js`、`admin.js` | token 格式拍板 |
| P2 编辑器 | 判定规则页能配封装、能试运行、能保存 | `admin.html`、`10-device-types.js` | P1 |
| P3 模板场景打通 | ESP 模板里点选封装即插入、上屏正确 | `11-esp.js`、`04-ha.js`、`admin.js` | P1 + P2 |
| P4 系统变量虚拟设备化 | 弹窗顶部固定块取消，系统/天气进设备下拉 | `11-esp.js`、`admin.js` | 可与 P3 并行 |
| P5 测试与部署 | 单测 + 无头断言 + 上 aliyun | `test/`、部署流程 | P1~P4 |
| P6 二期：智能控制 + 卡片动作 | 手动控制/卡片 onClick 也能引用封装 | `12-smart.js`、`admin.js`、卡片 JSON | P1~P5 验证通过 |

---

## 四、各批次详细任务

### P1 后端地基
1. `deviceTypes.js`：类型条目新增 `wrappers: [...]`，新增 `normalizeWrappers()` 白名单清洗（字段长度、`class`/`op` 枚举、空 feature 丢弃并提示），仿 `normalizeCard()`（`:1029`）。保存经现有 `update()`/`bumpRevision()`（`:1100,1160`），随 `/ws config` 热更新。
2. `admin.js`：新增封装 token 正则 + `parseEspWrapperTokens()`，与 `parseEspTemplateTokens()`（`:4539`）并列；在 `renderEspTemplate()`（取数/渲染处，`:4693` 附近）加一步：查封装 → deviceId→typeKey → feature 匹配 → 取 state/attr 或翻译动作。
3. 查不到封装/命中不到实体：保留 token 原文 + 预览标黄，不静默显示空。

### P2 编辑器
1. `admin.html:450` 卡片布局 details 之后加「动作封装」details（默认折叠），7 列表格 + 添加/删除 + 试运行区，形态见编辑器设计草稿。
2. `10-device-types.js`：随类型切换加载/渲染 `wrappers`；`saveReType()`（`:346`）把 wrappers 一起写入；试运行复用 `renderReTestSel()` 的设备候选，验证特征命中 + 动作合法性；保存前 JSON/枚举校验，脏数据不落库。

### P3 模板场景打通
1. `04-ha.js:openEntityPicker`（`:500`）新增 `wrappers` 入参；`matched()`（`:638`）加 `__wrapperBadge` 置顶（仿 `__remoteBadge`）。
2. `11-esp.js:1536` 模板插入弹窗：按选中设备的 typeKey 取该类型封装，按场景过滤（模板只列 state/attr），点选插入封装 token；预览解析走服务端同构逻辑。
3. 保留原始实体列表（用户要"快速选择 + 原始配置并存"）。

### P4 系统变量虚拟设备化（可与 P3 并行）
1. 弹窗侧构造两个虚拟实体源（本机状态 `vdev_sys` / 天气城市 `vdev_weather`），带 home/room/device 归属，喂进 `extraEntities`（`04-ha.js:581`）。
2. 取消 `espSysVarGroups()`（`11-esp.js:560`）返回的顶部固定块，插入内容仍是 `{sys.xxx}`。
3. home 卡片沿用现有虚拟设备机制，**不改**（用户已确认需要、已实现）。

### P5 测试与部署
1. 新增 `test/wrapper_test.js`：token 解析、`normalizeWrappers()` 清洗、feature 命中、typeKey 解析、动作翻译、查不到降级。
2. 回归 `esp_template_token_test.js` / `esp_sys_test.js` / `device_types_layout_test.js` / `entity_attr_token_test.js`。
3. admin 无头断言（复用现有方式）：编辑器渲染、保存往返、弹窗封装置顶。
4. 部署铁律：先改源码 → `tr -d '\r'` → `node --check` → 备份 → 上传 → md5 对齐 → `pm2 restart my-server`。路径：`server/*.js`→`/home/honghao/services/tools/server/`；`web/admin.html`→`build/web/admin.html`；`10-esp.js`→`build/web/admin_js/`（实际 11-esp.js 同目录）。

### P6 二期（P1~P5 实测通过后再做）
1. `12-smart.js` 手动控制动作配置（`:432,956` 弹窗）接入封装，翻译到 `SMART_HA_ACTIONS`。
2. 卡片 `onClick` 引用封装：语义 key → `toggle@{id:后缀}` / `climateTemp@...` 等（编辑器设计第四节翻译表），复用现有卡片白名单。
3. 虚拟设备若要在 home 首页有卡片：在类型里配卡片 JSON（复用现有机制），不单独做组件。

---

## 五、验证标准（每批怎么算过）

- P1：单测通过；保存一条封装后重启 my-server 数据仍在、`/ws config` 能热更新。
- P2：判定规则页能增删封装、切类型不串、试运行显示命中实体、保存往返一致。
- P3：ESP 模板里点"开机"插入 token，预览显示正确值，真机上下发正确（用户实测体验为准）。
- P4：手机端弹窗顶部不再被系统状态/天气城市吃掉，设备下拉能筛到这两项。
- P5：全量测试无新增失败；线上静态文件 md5 对齐、curl 200。

---

## 六、风险与回退

- **解析错实体/发错动作**：宁可"不翻译 + 标黄提示不支持"，不猜；动作只在现有白名单内翻译。
- **热更新影响存量**：wrappers 是新增字段，旧类型条目无此字段→空数组，不影响现有卡片与模板。
- **改封装影响已引用处**：首版不做引用检查/快照，出现真实误改事故再补（设计草稿风险节已记）。
- **回退**：每批部署前备份对应文件；封装功能出问题可临时清空 wrappers 或回退到上一版文件，老模板/卡片不受影响。

---

## 七、实测后调整（用户明确的态度）

编辑器设计草稿列了 T1~T8 首版假设（attr 表达、turn_on/off 翻译、多实体取值、试运行形式、窄屏布局、设备级覆盖、数量上限、参数格式）。这些在 P2/P3 真实操作后大概率要改——**属于正常迭代，不视为返工**。每批完成后留一段实际操作验证，发现别扭当场记入 T 列表并调整。
