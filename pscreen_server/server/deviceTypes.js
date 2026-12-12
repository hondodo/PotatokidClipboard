// 设备类型字典：home 端与 ESP 端共用的「唯一真源」。
//
// 为什么需要这一层：
// - home 端原来靠 entity_id 后缀猜设备类型（_status_p_2_2 被洗衣机/空气炸锅/
//   净水器共用），改一类规则就串到另一类。现在判定规则由 admin 后台显式配置，
//   判定统一在服务端算（deviceTypes.classify），home 拿结果直接选卡片。
// - 固件保持「哑巴」：服务端按字典把 HA 状态解析成 title/main/sub/keys 四行
//   纯文本下发，固件不认识任何设备类型，新类型接入不用重烧固件。
// - home 直连 HA WS 拿实时状态，但「某类设备的主状态取哪个属性、怎么拼副
//   状态」也读这份字典 → 两端同源、改一处全生效。
//
// 存储：默认规则在本文件（DEVICE_TYPES / DICT_DEFAULTS / DETAIL / DEFAULT_RULES）；
// admin 页的改动作为覆盖层写进 datas/admin/deviceTypes.json。覆盖层同时兼容
// 旧格式（顶层直接是 dict 字段）和新格式（{dict, rules, card, priority, meta}）。

const fs = require('fs');
const path = require('path');

// 类型清单：key 与 home 端 XXXSummary / 原型 DICT_DETAIL 对齐。
const DEVICE_TYPES = [
    { key: 'water_heater', icon: '♨', label: '热水器', color: '#ff6b6b', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'kettle', icon: 'water_drop', label: '热水瓶', color: '#2dd4bf', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'fan', icon: '✦', label: '风扇', color: '#4dd4ac', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'climate', icon: '❄', label: '空调', color: '#2f9cff', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'light', icon: '☀', label: '灯光', color: '#facc15', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'projector', icon: '▤', label: '投影仪', color: '#60a5fa', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'air_fryer', icon: '▣', label: '空气炸锅', color: '#fb923c', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'washer', icon: '◉', label: '洗衣机', color: '#b98cff', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'fridge', icon: '▥', label: '冰箱', color: '#7dd3fc', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'rice_cooker', icon: '▢', label: '电饭煲', color: '#fda4af', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'socket', icon: '⏻', label: '插座', color: '#4dd4ac', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'ac_socket', icon: '❄', label: '空调插座', color: '#38bdf8', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'purifier', icon: '◌', label: '净水器', color: '#38bdf8', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'range_hood', icon: '⌇', label: '油烟机', color: '#94a3b8', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'multi_switch', icon: '▦', label: '多路开关', color: '#a3a3a3', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'lock', icon: '⚿', label: '门锁', color: '#f87171', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'fan_light', icon: '✺', label: '风扇灯', color: '#fbbf24', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'smart_speaker', icon: '♫', label: '智能音箱', color: '#a78bfa', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'water_leak', icon: '◍', label: '水浸传感器', color: '#38bdf8', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'camera', icon: '⊙', label: '摄像机', color: '#60a5fa', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'tv_box', icon: '▧', label: '电视盒子', color: '#f472b6', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'router', icon: '⇄', label: '路由器', color: '#34d399', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'router_lite', icon: '⇄', label: '路由器（简版）', color: '#34d399', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'aroma_diffuser', icon: '✿', label: '香薰机', color: '#4ade80', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'multi_gateway', icon: '⇄', label: '多模网关', color: '#4dd4ac', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'wireless_switch_1', icon: '▭', label: '无线开关（单键）', color: '#7dd3fc', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'wireless_switch_2', icon: '▬', label: '无线开关（双键）', color: '#c4b5fd', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'wireless_switch_3', icon: '▩', label: '无线开关（多键）', color: '#fcd34d', roles: ['主状态', '副状态1', '副状态2'] },
    { key: 'home_climate', icon: '⌂', label: '全屋环境', color: '#5eead4', roles: ['主状态', '副状态1', '副状态2'] },
    { key: '', icon: '?', label: '通用兜底', color: '#9ca3af', roles: ['主状态', '副状态1', '副状态2'] },
];

// 通用默认字段：未单独声明的类型继承这些。
const DICT_DEFAULTS = {
    mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · {s2}', step: '1',
    homeLabel: '当前状态', homeCtrls: '电源', homeActs: 'toggle',
    espTitle: '{device}', espMain: '{main}', espSub: '{sub}', espKeys: '{buttons}',
    simMain: '--', simSub1: '在线', simSub2: '就绪',
};

// 各类型的默认解析规则（字段与 admin 字典 Tab 一致）。
const DICT_DETAIL = {
    water_heater: { mainAttr: 'current_temperature', mainFmt: '{v}°C', subTpl: '{s1} · 目标 {s2}°C', step: '0.5', homeLabel: '当前水温', homeCtrls: '电源 温度− 温度+ 预热', homeActs: 'toggle set_temperature(-0.5) set_temperature(+0.5) toggle', simMain: '42.5', simSub1: '制热中', simSub2: '45' },
    kettle: { mainAttr: 'temperature', mainFmt: '{v}°C', subTpl: '{s1} · 保温 {s2}°C', step: '1', homeLabel: '当前温度', mainEntity: '_temperature_p_2_6', homeCtrls: '电源 保温', homeActs: 'toggle select_option', simMain: '98', simSub1: '加热中', simSub2: '55' },
    fan: { mainAttr: 'percentage', mainFmt: '风速 {v}%', subTpl: '{s1} · {s2}', step: '25', homeLabel: '当前风速', homeCtrls: '电源 风+ 风− 摆头', homeActs: 'toggle set_percentage(+25) set_percentage(-25) toggle', simMain: '60', simSub1: '自然风', simSub2: '延时 30min' },
    climate: { mainAttr: 'current_temperature', mainFmt: '{v}°C', subTpl: '{s1} · 目标 {s2}°C', step: '0.5', homeLabel: '当前室温', homeCtrls: '电源 温度− 温度+ 模式', homeActs: 'toggle set_temperature(-0.5) set_temperature(+0.5) set_hvac_mode', simMain: '26', simSub1: '制冷', simSub2: '24' },
    light: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · {s2}', step: '10', homeLabel: '灯光状态', homeCtrls: '电源 亮度+ 亮度− 场景', homeActs: 'turn_on brightness(+10) brightness(-10) next_effect', simMain: '已开启', simSub1: '亮度 80%', simSub2: '4000K' },
    projector: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · {s2}', step: '—', homeLabel: '播放状态', homeCtrls: '电源 信号源 亮度', homeActs: 'toggle select_option set_percentage', simMain: '播放中', simSub1: 'HDMI1', simSub2: '亮度 70%' },
    air_fryer: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · 剩 {s2}min', step: '5', homeLabel: '工作状态', homeCtrls: '开始 温度+ 时间+ 取消', homeActs: 'press number(+5) number(+1) press', simMain: '烹饪中', simSub1: '180°C', simSub2: '12' },
    washer: { mainAttr: 'state', mainFmt: '{v}', subTpl: '剩 {s1} · {s2}', step: '—', homeLabel: '运行状态', homeCtrls: '启动 暂停 停止 模式', homeActs: 'press press press next_option', simMain: '洗涤中', simSub1: '23min', simSub2: '标准洗' },
    fridge: { mainAttr: 'temperature', mainFmt: '{v}°C', subTpl: '{s1} · {s2}', step: '1', homeLabel: '冷藏温度', homeCtrls: '模式', homeActs: '只读', simMain: '4', simSub1: '冷冻 −18°C', simSub2: '节能' },
    rice_cooker: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · 剩 {s2}min', step: '—', homeLabel: '工作状态', homeCtrls: '开始 取消 预约', homeActs: 'press press select_option', simMain: '煮饭中', simSub1: '标准', simSub2: '18' },
    socket: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · {s2}', step: '—', homeLabel: '开关状态', homeCtrls: '电源', homeActs: 'toggle', simMain: '已开启', simSub1: '功率 65W', simSub2: '220V' },
    ac_socket: { mainAttr: 'temperature', mainFmt: '{v}°C', subTpl: '目标 {s1} · {s2}', step: '0.5', homeLabel: '设定温度', mainEntity: 'climate', homeCtrls: '电源 温度− 温度+ 模式', homeActs: 'toggle set_temperature(-0.5) set_temperature(+0.5) set_hvac_mode', simMain: '25°C', simSub1: '24°C', simSub2: '制冷' },
    purifier: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · {s2}', step: '—', homeLabel: '运行状态', homeCtrls: '电源', homeActs: 'toggle', simMain: '制水中', simSub1: '滤芯 82%', simSub2: 'TDS 18' },
    range_hood: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · {s2}', step: '1', homeLabel: '运行状态', homeCtrls: '电源 档位+ 档位− 照明', homeActs: 'toggle set_percentage(+25) set_percentage(-25) toggle', simMain: '已开启', simSub1: '档位 2', simSub2: '照明开' },
    multi_switch: { mainAttr: 'state', mainFmt: '开启 {v}', subTpl: '{s1} · {s2}', step: '—', homeLabel: '已开启路数', homeCtrls: '1 2 3 4', homeActs: 'toggle ×4', simMain: '2/4', simSub1: '1开 2开', simSub2: '3关 4关' },
    lock: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1}', step: '—', homeLabel: '门锁状态', homeCtrls: '只读', homeActs: '只读', simMain: '已上锁', simSub1: '安全', simSub2: '' },
    fan_light: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · {s2}', step: '10', homeLabel: '风扇灯状态', homeCtrls: '电源 灯 风扇 亮度+ 亮度−', homeActs: 'toggle toggle toggle brightness(+10) brightness(-10)', simMain: '已开启', simSub1: '灯开', simSub2: '风速 3档' },
    smart_speaker: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · {s2}', step: '—', homeLabel: '播放状态', homeCtrls: '电源 播放 音量+ 音量−', homeActs: 'toggle media_play_pause volume_up volume_down', simMain: '待机', simSub1: '音量 30%', simSub2: 'Wi-Fi 已连接' },
    water_leak: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1}', step: '—', homeLabel: '水浸状态', homeCtrls: '只读', homeActs: '只读', simMain: '正常', simSub1: '电池 86%', simSub2: '' },
    camera: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · {s2}', step: '—', homeLabel: '监控状态', homeCtrls: '电源 录像', homeActs: 'toggle toggle', simMain: '已开启', simSub1: '已接入 7/18', simSub2: '存储正常' },
    tv_box: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · {s2}', step: '—', homeLabel: '播放状态', homeCtrls: '电源 信号源', homeActs: 'toggle select_option', simMain: '待机', simSub1: 'HDMI2', simSub2: '可用 2/21' },
    router: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1} · {s2}', step: '—', homeLabel: '运行状态', homeCtrls: '重启', homeActs: 'press', simMain: '在线', simSub1: '已开启 1/1', simSub2: '局域网正常' },
    router_lite: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1}', step: '—', homeLabel: '路由器', homeCtrls: '只读', homeActs: '只读', simMain: '路由器', simSub1: '', simSub2: '' },
    aroma_diffuser: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1}', step: '—', homeLabel: '当前值', mainEntity: '_on_p_2_2', homeCtrls: '电源', homeActs: 'toggle', simMain: 'off', simSub1: '在线', simSub2: '' },
    multi_gateway: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1}', step: '—', homeLabel: '当前值', mainEntity: '_ip_address_p_2_2', homeCtrls: '只读', homeActs: '只读', simMain: '192.168.31.30', simSub1: '有线', simSub2: '' },
    wireless_switch_1: { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1}', step: '—', homeLabel: '开关状态', homeCtrls: '按键', homeActs: 'toggle', simMain: '可用', simSub1: '电量 90%', simSub2: '' },
    wireless_switch_2: { mainAttr: 'state', mainFmt: '开启 {v}', subTpl: '{s1} · {s2}', step: '—', homeLabel: '已开启路数', homeCtrls: '按键1 按键2', homeActs: 'toggle toggle', simMain: '2/2', simSub1: '1开', simSub2: '2关' },
    wireless_switch_3: { mainAttr: 'state', mainFmt: '开启 {v}', subTpl: '{s1} · {s2}', step: '—', homeLabel: '已开启路数', homeCtrls: '按键1 按键2 按键3', homeActs: 'toggle ×3', simMain: '3/4', simSub1: '1开 2开', simSub2: '3关 4关' },
    home_climate: { mainAttr: 'temperature', mainFmt: '{v}°C', subTpl: '{s1} · 湿度 {s2}%', step: '1', homeLabel: '室内温度', homeCtrls: '只读', homeActs: '只读', simMain: '26', simSub1: '舒适', simSub2: '55' },
    '': { mainAttr: 'state', mainFmt: '{v}', subTpl: '{s1}', step: '—', homeLabel: '当前状态', homeCtrls: '电源', homeActs: 'toggle', simMain: '开启', simSub1: 'switch · 在线', simSub2: '' },
};

// 默认判定规则 + 通用卡片配置（从 docs/device-type-rule-engine-prototype.html 迁移）。
// 字段可在 admin「设备判定规则」Tab 里改；规则间 OR、规则内条件 AND。
const DEFAULT_RULES = {
    climate: { priority: 10, rules: [
        { id: 'c1', name: '米家空调（有当前温度）', enabled: true, conds: [
            { field: 'domain', op: 'eq', value: 'climate' },
            { field: 'attr.current_temperature', op: 'exists', value: '' },
        ] },
    ] },
    socket: { priority: 20, rules: [
        { id: 's2', name: '普通开关插座（按型号）', enabled: true, conds: [
            { field: 'device.model', op: 'startsWith', value: 'cuco.plug.v' },
        ] },
        // 兜底：名字含「插座」且有 switch 实体（device 元信息缺失时也能命中）。
        // 空调插座也有「插座」字样，但它是 climate 域、spec=2，会被 ac_socket 抢先。
        { id: 's3', name: '普通开关插座（按名称兜底）', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '插座' },
            { field: 'domain', op: 'eq', value: 'switch' },
        ] },
    ] },
    // 空调插座（绿米 mcn02 等）：设备名含「空调插座」且有 climate 实体。
    // 两条条件拿 specificity=2，压过 climate 的 spec=2 + 更低优先级，也压过 socket。
    ac_socket: { priority: 24, rules: [
        { id: 'as1', name: '空调插座（按名称识别）', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '空调插座' },
            { field: 'domain', op: 'eq', value: 'climate' },
        ] },
    ] },
    kettle: { priority: 15, rules: [
        { id: 'k1', name: '米家电热水瓶', enabled: true, conds: [
            { field: 'entity_id', op: 'contains', value: '_temperature_p_2_6' },
            { field: 'attr.options', op: 'contains', value: '自来水' },
        ] },
    ] },
    water_heater: { priority: 12, rules: [
        { id: 'w1', name: '米家热水器', enabled: true, conds: [
            { field: 'domain', op: 'eq', value: 'water_heater' },
        ] },
    ] },
    washer: { priority: 12, rules: [
        { id: 'wa1', name: '米家洗衣机', enabled: true, conds: [
            { field: 'entity_id', op: 'contains', value: '_status_p_2_2' },
            { field: 'attr.options', op: 'contains', value: '标准洗' },
        ] },
    ] },
    fan: { priority: 8, rules: [
        { id: 'f1', name: '米家风扇', enabled: true, conds: [
            { field: 'attr.percentage', op: 'exists', value: '' },
            { field: 'name', op: 'contains', value: '风扇' },
        ] },
    ] },
    // 新增类型默认只给按名称识别的宽松规则；admin 里可随时改成 entity_id / 属性条件。
    fan_light: { priority: 12, rules: [
        { id: 'fl1', name: '风扇灯（名称 + 亮度属性）', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '风扇灯' },
            { field: 'attr.brightness', op: 'exists', value: '' },
        ] },
    ] },
    smart_speaker: { priority: 6, rules: [
        { id: 'sp1', name: '智能音箱（按名称）', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '音箱' },
        ] },
    ] },
    water_leak: { priority: 6, rules: [
        { id: 'wl1', name: '水浸传感器（按名称）', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '水浸' },
        ] },
    ] },
    camera: { priority: 6, rules: [
        { id: 'cam1', name: '摄像机（按名称）', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '摄像' },
        ] },
    ] },
    tv_box: { priority: 6, rules: [
        { id: 'tb1', name: '电视盒子（按名称）', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '盒子' },
        ] },
    ] },
    // 两台 Potatokid 固件能力不同：rd08 上报速度/设备数/事件，rd03 只上报基础状态。
    // 用 device.model 精确分流，避免宽泛规则把 rd03 也判成完整卡片。
    router: { priority: 6, rules: [
        { id: 'rt1', name: 'Potatokid 路由器 rd08（完整上报）', enabled: true, conds: [
            { field: 'device.model', op: 'startsWith', value: 'xiaomi.router.rd08' },
        ] },
    ] },
    router_lite: { priority: 6, rules: [
        { id: 'rtl1', name: 'Potatokid 路由器 rd03（简版）', enabled: true, conds: [
            { field: 'device.model', op: 'startsWith', value: 'xiaomi.router.rd03' },
        ] },
    ] },
    // 香薰机（米家智能香氛机）：设备名含「香氛机」且有主开关 _on_p_2_2。
    // 名称用于让实体命中，entity_id 限定到这台型号，避免误伤其他含「香」的设备。
    aroma_diffuser: { priority: 12, rules: [
        { id: 'ad1', name: '米家智能香氛机（按名称 + 主开关）', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '香氛机' },
            { field: 'entity_id', op: 'contains', value: '_on_p_2_2' },
        ] },
    ] },
    // 多模网关：设备名含「网关」且有 IP 地址传感器 _ip_address_p_2_2（只读展示）。
    multi_gateway: { priority: 12, rules: [
        { id: 'mg1', name: '小米智能多模网关（按名称 + IP 实体）', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '网关' },
            { field: 'entity_id', op: 'contains', value: '_ip_address_p_2_2' },
        ] },
    ] },
    wireless_switch_1: { priority: 6, rules: [
        { id: 'ws1', name: '单键无线开关', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '单键' },
        ] },
    ] },
    wireless_switch_2: { priority: 6, rules: [
        { id: 'ws2a', name: '双键无线开关', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '双键' },
        ] },
        { id: 'ws2b', name: '双开无线开关', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '双开' },
        ] },
    ] },
    wireless_switch_3: { priority: 6, rules: [
        { id: 'ws3', name: '多键无线开关', enabled: true, conds: [
            { field: 'name', op: 'contains', value: '多键' },
        ] },
    ] },
};

const CARD_DEFAULTS = {
    label: '当前值', mainAttr: 'state', mainFmt: '{v}', subTpl: '{state}',
    icon: '✦', color: '#4dd4ac', bg: '', disabledBg: '', mainEntity: '主实体', buttons: [{ label: '开关', action: 'toggle' }],
    // 休眠型设备（门锁）宽限秒数：全组 unavailable 时距最后上报未超过该值
    // 按「休眠」渲染（不灰），超过判「离线」（灰 + 显示离线）。0=关闭。
    // 只影响外观，控制指令仍按 HA 实时可用性拦截。
    sleepGraceSeconds: 0,
    // 灰度开关：home 端是否启用通用卡片渲染（全量切换后所有类型都为 true）。
    genericEnabled: false,
    // 跨格尺寸：col/row 各 1~4；默认 1×1。
    span: { col: 1, row: 1 },
    // JSON 布局树：admin 可配；为空时 home 用 defaultLayoutFor 生成的通用布局。
    layout: null,
};

// 按类型定制的卡片布局：优先于 defaultLayoutFor，admin 保存后可覆盖。
// 热水瓶：状态/模式/目标温度分散在同设备的多个实体里，用 {s:<entity_id 后缀>}
// 精确取值，避免依赖组内实体下标。
const CARD_LAYOUTS = {
    // 空调（米家巨省电等）：1×2 交互卡。当前温度/湿度/目标温度/模式/风速全部从
    // 主实体（climate）的 attributes 取，避免 {s1}/{s2} 按组内下标取错实体（旧版
    // 「目标 on°C」就是这个 bug）。空调设备组主实体恒为 climate，两台空调通用。
    // 右上角圆形电源键走 toggle@{primary.entityId} 安全通道（主实体就是 climate）。
    // 目标温度 ±/模式/风速用 climate*@{primary.entityId} 安全通道，
    // 节能/睡眠/防直吹是独立 switch 实体，用 toggle@{id:后缀} 精确控制。
    climate: {
        type: 'column', fill: true, gap: 8, padding: [12, 10],
        children: [
            {
                type: 'row', gap: 10, crossAlign: 'center',
                children: [
                    {
                        type: 'icon', value: '{icon}', size: 24,
                        box: { size: 42, radius: 12, bg: '{color}26', color: '{color}' },
                    },
                    {
                        type: 'column', expand: true, gap: 2,
                        children: [
                            { type: 'text', value: '{title}', size: 14, weight: 700, maxLines: 1,
                              marquee: true, marqueeMode: 'pingpong', marqueePause: 3 },
                            { type: 'text', value: '{state|cool=制冷,dry=除湿,fan_only=送风,heat=制热,off=已关闭,auto=自动} · 湿度 {attr.current_humidity}%',
                              size: 12, color: '{color}', maxLines: 1 },
                        ],
                    },
                    { type: 'chip', round: true, icon: 'power_settings_new', size: 40,
                      style: '{state|off=normal,on=active}', color: '{color}',
                      onClick: 'toggle@{primary.entityId}' },
                ],
            },
            {
                // 四组按内容宽度排列，spaceBetween 均匀铺开；
                // 第一列必须显式 crossAlign:'start'，否则 column 默认 stretch
                // 会把分配到的宽度撑满，看起来"当前温度"占了很多空间。
                type: 'row', gap: 8, crossAlign: 'center', mainAlign: 'spaceBetween',
                children: [
                    {
                        type: 'column', gap: 1, crossAlign: 'start',
                        children: [
                            { type: 'text', value: '当前温度',
                              size: 11, color: 'outline', maxLines: 1 },
                            { type: 'text', value: '{attr.current_temperature}°C',
                              size: 28, weight: 700, color: '{color}', maxLines: 1 },
                        ],
                    },
                    {
                        type: 'column', gap: 1, crossAlign: 'center',
                        children: [
                            { type: 'text', value: '目标温度', size: 11, color: 'outline', maxLines: 1 },
                            {
                                type: 'row', gap: 4, crossAlign: 'center',
                                children: [
                                    { type: 'chip', label: '−', size: 16, height: 34,
                                      enabledWhen: '{state}!=off',
                                      onClick: 'climateTemp@{primary.entityId}:-0.5' },
                                    { type: 'text', value: '{attr.temperature}°C',
                                      size: 20, weight: 700, color: '{color}', maxLines: 1 },
                                    { type: 'chip', label: '+', size: 16, height: 34,
                                      enabledWhen: '{state}!=off',
                                      onClick: 'climateTemp@{primary.entityId}:+0.5' },
                                ],
                            },
                        ],
                    },
                    // 风速 ± 步进：档位列表取实体 fan_modes，按索引步进并钳制在两端。
                    // 关机时不操作（enabledWhen），但按钮仍显示让用户知道有此能力。
                    {
                        type: 'column', gap: 1, crossAlign: 'center',
                        children: [
                            { type: 'text', value: '风速', size: 11, color: '#EF8CD1', maxLines: 1 },
                            {
                                type: 'row', gap: 4, crossAlign: 'center',
                                children: [
                                    { type: 'chip', label: '−', size: 16, height: 34,
                                      enabledWhen: '{state}!=off',
                                      onClick: 'climateFan@{primary.entityId}:-1' },
                                    { type: 'text', value: '{attr.fan_mode}',
                                      size: 15, weight: 700, color: '#EF8CD1', maxLines: 1 },
                                    { type: 'chip', label: '+', size: 16, height: 34,
                                      enabledWhen: '{state}!=off',
                                      onClick: 'climateFan@{primary.entityId}:+1' },
                                ],
                            },
                        ],
                    },
                ],
            },
            {
                type: 'wrap', gap: 6,
                children: [
                    { type: 'chip', label: '{state|cool=制冷,dry=除湿,fan_only=送风,heat=制热,off=已关闭,auto=自动}',
                      size: 12, height: 28, color: '{color}', enabledWhen: '{state}!=off',
                      onClick: 'climateMode@{primary.entityId}' },
                    { type: 'chip', label: '{attr.fan_mode}',
                      size: 12, height: 28, color: '{color}', enabledWhen: '{state}!=off',
                      onClick: 'climateFan@{primary.entityId}' },
                    { type: 'chip', label: '{s:_eco_p_2_7|on=✓ 节能,off=节能}', size: 12, height: 28,
                      color: '{s:_eco_p_2_7|on=#2f9cff,off=outline}', enabledWhen: '{state}!=off',
                      onClick: 'toggle@{id:_eco_p_2_7}' },
                    { type: 'chip', label: '{s:_sleep_mode_p_2_11|on=✓ 睡眠,off=睡眠}', size: 12, height: 28,
                      color: '{s:_sleep_mode_p_2_11|on=#2f9cff,off=outline}', enabledWhen: '{state}!=off',
                      onClick: 'toggle@{id:_sleep_mode_p_2_11}' },
                    { type: 'chip', label: '{s:_un_straight_blowing_p_2_15|on=✓ 防直吹,off=防直吹}', size: 12, height: 28,
                      color: '{s:_un_straight_blowing_p_2_15|on=#2f9cff,off=outline}', enabledWhen: '{state}!=off',
                      onClick: 'toggle@{id:_un_straight_blowing_p_2_15}' },
                ],
            },
        ],
    },
    // 空调插座：绿米 mcn02 这类设备把空调 climate 实体和电功率传感器聚在一台设备里。
    // 主实体是 climate（可按后缀 climate 精确取），设定温度读 attributes.temperature、
    // 模式读 attributes.hvac_mode，功率曲线走 sparkline。温度调节带参动作走详情页面板。
    ac_socket: {
        type: 'column', fill: true, gap: 10, padding: [12, 10],
        children: [
            {
                type: 'row', gap: 10, crossAlign: 'center',
                children: [
                    {
                        type: 'icon', value: '❄', size: 24,
                        box: { size: 46, radius: 12, bg: '#38bdf826', color: '#38bdf8' },
                    },
                    {
                        type: 'column', expand: true, gap: 3,
                        children: [
                            { type: 'text', value: '{title}', size: 14, weight: 600, maxLines: 1 },
                            {
                                type: 'text',
                                value: '{s:climate} · {a:climate.hvac_mode}',
                                map: 'off=关闭,on=开启,cool=制冷,heat=制热,dry=除湿,fan_only=送风,auto=自动',
                                size: 12, color: '#38bdf8', maxLines: 1,
                            },
                        ],
                    },
                    {
                        type: 'button', round: true, value: 'power_settings_new', size: 52,
                        color: '#38bdf8', onClick: 'toggle@{id:climate}',
                    },
                ],
            },
            {
                type: 'row', crossAlign: 'end', mainAlign: 'spaceBetween', gap: 8,
                children: [
                    {
                        type: 'column', gap: 2,
                        children: [
                            { type: 'text', value: '设定温度', size: 11, color: 'outline', maxLines: 1 },
                            { type: 'text', value: '{a:climate.temperature}°C', size: 32, weight: 700, color: '#38bdf8', maxLines: 1 },
                        ],
                    },
                    {
                        type: 'text', value: '点卡片调温', size: 11, color: 'outline', maxLines: 1,
                    },
                ],
            },
            {
                type: 'sparkline', metric: 'power', expand: true,
                color: '#38bdf8', showLabels: false,
            },
        ],
    },
    kettle: {
        // fill 让列占满卡片高度；spaceBetween 把头部与底部读数分开，
        // 中间自然留白（等价旧版 KettleWidget 的 Spacer）。
        type: 'column', fill: true, mainAlign: 'spaceBetween', gap: 8, padding: [12, 10],
        children: [
            {
                type: 'row', gap: 10, crossAlign: 'center',
                children: [
                    {
                        type: 'icon', value: '{icon}', size: 24,
                        box: { size: 46, radius: 12, bg: '{color}26', color: '{color}' },
                    },
                    {
                        type: 'column', expand: true, gap: 3,
                        children: [
                            { type: 'text', value: '{title}', size: 15, weight: 700, maxLines: 1 },
                            {
                                type: 'text',
                                value: '{room} · {s:_status_p_2_1} · {s:_mode_p_2_3}',
                                size: 13, color: '{color}', maxLines: 1,
                            },
                        ],
                    },
                ],
            },
            {
                type: 'row', crossAlign: 'end', mainAlign: 'spaceBetween', gap: 8,
                children: [
                    {
                        type: 'column', gap: 2,
                        children: [
                            { type: 'text', value: '{label}', size: 13, color: 'outline', maxLines: 1 },
                            { type: 'text', value: '{main}', size: 38, weight: 700, maxLines: 1 },
                        ],
                    },
                    {
                        type: 'column', crossAlign: 'end', gap: 4,
                        children: [
                            { type: 'text', value: '目标 {s:_target_temperature_p_2_5}°C', size: 14, color: 'outline', maxLines: 1 },
                            // 专用安全通道：onClick 不带实体 id，App 按 KettleSummary 实时状态
                            // 走旧版确认过的 PressNotifyAction(8 参数) / PressEntityButton。
                            {
                                type: 'chip', label: '{s:_status_p_2_1}', style: 'outlined',
                                size: 15, height: 42,
                                onClick: 'kettle@action',
                                map: '待机中…=加热,烧水完成=加热,关机=加热,烧水中…=停止加热,除氯中…=停止加热,风冷中…=停止保温,保温中…=停止保温,保温完成=停止保温,降温中…=停止保温',
                            },
                        ],
                    },
                ],
            },
        ],
    },
    // 香薰机（米家智能香氛机）：复刻米家 App——图标+标题、状态行（待机中·电量）、
    // 右侧圆按钮，下方 2×2 四个快捷按钮；关机时快捷按钮禁用变灰（enabledWhen + colorMap）。
    // 所有动作精确绑定真实实体后缀，不猜设备。
    aroma_diffuser: {
        type: 'column', fill: true, gap: 8, mainAlign: 'spaceBetween', padding: [12, 10],
        children: [
            {
                type: 'row', gap: 10, crossAlign: 'center',
                children: [
                    {
                        type: 'icon', value: '{icon}', size: 24,
                        box: { size: 46, radius: 12, bg: '{color}26', color: '{color}' },
                    },
                    {
                        type: 'column', expand: true, gap: 3,
                        children: [
                            { type: 'text', value: '{title}', size: 15, weight: 700, maxLines: 1 },
                            {
                                type: 'text',
                                // 内联映射：各占位符各用各的 on/off 文案；亮度段只在氛围灯 on 时显示
                                // （用 state 映射输出左右括号，off 给空串，亮度属性 off 时本身也为空）。
                                value: '{s:_on_p_2_2|on=已开机,off=待机中,when=s:_charging_state_p_5_2:Charging=充电中} · 氛围灯{s:_s_3_ambient_light|on=已开启,off=已关闭}{s:_s_3_ambient_light|on=(,off=}{s:_s_3_ambient_light.brightness|pct}{s:_s_3_ambient_light|on=%),off=} · {s:_charging_state_p_5_2|Charging=充电中,Not Charging=电量,Not Chargeable=电量} {s:_battery_level_p_5_1}%',
                                size: 13, color: '{color}', maxLines: 1,
                            },
                        ],
                    },
                    {
                        type: 'button', round: true, value: 'power_settings_new', size: 46,
                        color: '{s:_on_p_2_2}', colorMap: 'on=#FF7043,off=#4ade80',
                        onClick: 'toggle@{id:_on_p_2_2}',
                    },
                ],
            },
            {
                // 不要写 expand:true——否则它会吃光剩余高度，顶层 spaceBetween 失效、按钮无法贴底。
                type: 'column', gap: 6,
                children: [
                    {
                        type: 'row', gap: 8,
                        children: [
                            {
                                type: 'chip', label: '快速出香', size: 13, height: 34, expand: true,
                                color: '{s:_on_p_2_2}', colorMap: 'on=#fb923c,off=#6b7280',
                                enabledWhen: '{s:_on_p_2_2}=on',
                                onClick: 'press@{id:_fragrance_delivery_a_4_1}',
                            },
                            {
                                type: 'chip', label: '氛围灯', size: 13, height: 34, expand: true,
                                color: '{s:_on_p_2_2}', colorMap: 'on=#facc15,off=#6b7280',
                                enabledWhen: '{s:_on_p_2_2}=on',
                                onClick: 'toggle@{id:_s_3_ambient_light}',
                            },
                        ],
                    },
                    {
                        type: 'row', gap: 8,
                        children: [
                            {
                                type: 'chip', label: '人来增香', size: 13, height: 34, expand: true,
                                color: '{s:_on_p_2_2}', colorMap: 'on=#a78bfa,off=#6b7280',
                                enabledWhen: '{s:_on_p_2_2}=on',
                                onClick: 'toggle@{id:_auto_fragrance_p_4_1}',
                            },
                            {
                                type: 'chip', label: '感应夜灯', size: 13, height: 34, expand: true,
                                color: '{s:_on_p_2_2}', colorMap: 'on=#60a5fa,off=#6b7280',
                                enabledWhen: '{s:_on_p_2_2}=on',
                                onClick: 'toggle@{id:_auto_light_p_4_2}',
                            },
                        ],
                    },
                ],
            },
        ],
    },
    // 多模网关：只读展示——标题 + 接入方式，底部 IP 地址大字（网关本身不可开关）。
    // 实体后缀取真实 HA：access_mode_p_2_1 / ip_address_p_2_2；
    // 顶层 spaceBetween 让 IP 块贴底，复刻米家卡片（客厅 小米智能多模网关2 / 有线 / 当前值 / IP）。
    multi_gateway: {
        type: 'column', fill: true, mainAlign: 'spaceBetween', gap: 8, padding: [12, 10],
        children: [
            {
                type: 'row', gap: 10, crossAlign: 'center',
                children: [
                    {
                        type: 'icon', value: '{icon}', size: 24,
                        box: { size: 46, radius: 12, bg: '{color}26', color: '{color}' },
                    },
                    {
                        type: 'column', expand: true, gap: 3,
                        children: [
                            {
                                type: 'text', value: '{title}', size: 15, weight: 700, maxLines: 1,
                                marquee: true, marqueeMode: 'pingpong', marqueePause: 3, marqueeSpeed: 30,
                            },
                            {
                                type: 'text',
                                value: '{s:_access_mode_p_2_1|有线=有线,2 Point 4 GHz Wireless=无线,unknown=—,unavailable=—}',
                                size: 12, color: '{color}', maxLines: 1,
                            },
                        ],
                    },
                ],
            },
            {
                type: 'column', gap: 2,
                children: [
                    { type: 'text', value: '{label}', size: 12, color: 'outline', maxLines: 1 },
                    {
                        type: 'text',
                        value: '{s:_ip_address_p_2_2|unknown=—,unavailable=—}',
                        size: 30, weight: 700, color: '{color}', maxLines: 1,
                    },
                ],
            },
        ],
    },
    // 路由器（Potatokid / 小米路由器 rd08）：只读卡片。
    // 副标题取「最后接入 / 最后断开」中时间较晚的一个，并转成 HA 风格的相对时间。
    // 下行三行分别显示上传/下载速度与接入设备数；另一台 rd03 报 unknown 时显示 —。
    // 实体后缀均按真实 HA id 精确匹配，不猜实体、不绑动作。
    router: {
        type: 'column', fill: true, mainAlign: 'spaceBetween', gap: 10, padding: [12, 10],
        children: [
            {
                type: 'row', gap: 10, crossAlign: 'center',
                children: [
                    {
                        type: 'icon', value: '{icon}', size: 24,
                        box: { size: 46, radius: 12, bg: '{color}26', color: '{color}' },
                    },
                    {
                        type: 'column', expand: true, gap: 3,
                        children: [
                            {
                                type: 'text', value: '{title}', size: 15, weight: 700, maxLines: 1,
                                marquee: true, marqueeMode: 'pingpong', marqueePause: 3, marqueeSpeed: 30,
                            },
                            {
                                type: 'text',
                                value: '最近活动 {s:_device_connect_e_2_1|maxWith=s:_device_disconnect_e_2_2,ago,unknown=—,unavailable=—}',
                                size: 12, color: '{color}', maxLines: 1,
                            },
                        ],
                    },
                ],
            },
            {
                type: 'column', gap: 6,
                children: [
                    {
                        type: 'row', mainAlign: 'spaceBetween', crossAlign: 'center', gap: 8,
                        children: [
                            { type: 'text', value: '上传速度', size: 12, color: 'outline', maxLines: 1 },
                            {
                                type: 'text', value: '{s:_upload_speed_p_2_2|unknown=—,unavailable=—} B/s',
                                size: 14, weight: 600, align: 'right', maxLines: 1,
                            },
                        ],
                    },
                    {
                        type: 'row', mainAlign: 'spaceBetween', crossAlign: 'center', gap: 8,
                        children: [
                            { type: 'text', value: '下载速度', size: 12, color: 'outline', maxLines: 1 },
                            {
                                type: 'text', value: '{s:_download_speed_p_2_1|unknown=—,unavailable=—} B/s',
                                size: 14, weight: 600, align: 'right', maxLines: 1,
                            },
                        ],
                    },
                    {
                        type: 'row', mainAlign: 'spaceBetween', crossAlign: 'center', gap: 8,
                        children: [
                            { type: 'text', value: '接入设备数', size: 12, color: 'outline', maxLines: 1 },
                            {
                                type: 'text', value: '{s:_connected_device_number_p_2_3|unknown=—,unavailable=—} 台',
                                size: 14, weight: 600, align: 'right', maxLines: 1,
                            },
                        ],
                    },
                ],
            },
        ],
    },
    // 简版路由器（rd03）：固件不上报速度/设备数/事件，只显示标题与「路由器」，
    // 避免完整卡片出现一排 — B/s 的空读数。
    router_lite: {
        type: 'column', fill: true, mainAlign: 'spaceBetween', gap: 8, padding: [12, 10],
        children: [
            {
                type: 'row', gap: 10, crossAlign: 'center',
                children: [
                    {
                        type: 'icon', value: '{icon}', size: 24,
                        box: { size: 46, radius: 12, bg: '{color}26', color: '{color}' },
                    },
                    {
                        type: 'column', expand: true, gap: 3,
                        children: [
                            {
                                type: 'text', value: '{title}', size: 15, weight: 700, maxLines: 1,
                                marquee: true, marqueeMode: 'pingpong', marqueePause: 3, marqueeSpeed: 30,
                            },
                        ],
                    },
                ],
            },
            { type: 'text', value: '路由器', size: 26, weight: 700, color: '{color}', maxLines: 1 },
        ],
    },
    // 无线开关：只读电量卡片。电池电量 sensor 后缀 _battery_level_p_2_1003，
    // 单击 event 后缀 _click_e_3_1012（state 是 ISO 时间，用 |date: 规则格式化）。
    // 单键 / 双键 / 多键共用同一布局，仅 {icon}/{color}/{title} 随类型变化。
    wireless_switch_1: {
        type: 'column', fill: true, mainAlign: 'spaceBetween', gap: 8, padding: [12, 10],
        children: [
            {
                type: 'row', gap: 10, crossAlign: 'center',
                children: [
                    {
                        type: 'icon', value: '{icon}', size: 24,
                        box: { size: 46, radius: 12, bg: '{color}26', color: '{color}' },
                    },
                    {
                        type: 'column', gap: 2, expand: true,
                        children: [
                            { type: 'text', value: '{title}', size: 14, weight: 600, maxLines: 1 },
                        ],
                    },
                ],
            },
            {
                type: 'column', gap: 3,
                children: [
                    { type: 'text', value: '电量 {s:battery_level_p_2_1003}%', size: 26, weight: 700, color: '{color}', maxLines: 1 },
                    { type: 'text', value: '更新时间：{s:click_e_3_1012|date:yyyy-MM-dd HH:mm,unknown=—}', size: 11, color: 'outline', maxLines: 1 },
                    { type: 'text', value: '电池型号：纽扣电池CR2032', size: 11, color: 'outline', maxLines: 1 },
                ],
            },
        ],
    },
    wireless_switch_2: {
        type: 'column', fill: true, mainAlign: 'spaceBetween', gap: 8, padding: [12, 10],
        children: [
            {
                type: 'row', gap: 10, crossAlign: 'center',
                children: [
                    {
                        type: 'icon', value: '{icon}', size: 24,
                        box: { size: 46, radius: 12, bg: '{color}26', color: '{color}' },
                    },
                    {
                        type: 'column', gap: 2, expand: true,
                        children: [
                            { type: 'text', value: '{title}', size: 14, weight: 600, maxLines: 1 },
                        ],
                    },
                ],
            },
            {
                type: 'column', gap: 3,
                children: [
                    { type: 'text', value: '电量 {s:battery_level_p_2_1003}%', size: 26, weight: 700, color: '{color}', maxLines: 1 },
                    { type: 'text', value: '更新时间：{s:click_e_3_1012|date:yyyy-MM-dd HH:mm,unknown=—}', size: 11, color: 'outline', maxLines: 1 },
                    { type: 'text', value: '电池型号：纽扣电池CR2032', size: 11, color: 'outline', maxLines: 1 },
                ],
            },
        ],
    },
};

// ---------------------------------------------------------------------------
// 通用卡片布局协议（JSON 布局树）
// ---------------------------------------------------------------------------
// 节点类型（一期）：row / column / wrap / text / icon / button / chip /
// progress / sparkline / repeat / divider。占位符在 home 端求值（{title}
// {sub} {main} {label} {icon} {color} {state} {attr.xxx} {gangCount}
// {gangOnCount}，repeat 项用 {item.xxx}），服务端只做白名单校验与透传。
const LAYOUT_NODE_TYPES = new Set([
    'row', 'column', 'wrap', 'stack', 'text', 'icon', 'button', 'chip',
    'progress', 'sparkline', 'repeat', 'divider', 'spacer', 'sizedBox',
]);
const LAYOUT_MAX_DEPTH = 8;
const LAYOUT_MAX_NODES = 120;
const LAYOUT_MAX_CHILDREN = 24;

/** 递归清洗布局树：只保留白名单节点与已知字段，限深限宽，杜绝脏配置压垮渲染器。 */
function sanitizeLayout(value, depth = 0, counter = { n: 0 }) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const type = String(value.type || '');
    if (!LAYOUT_NODE_TYPES.has(type) || depth > LAYOUT_MAX_DEPTH) return null;
    if (++counter.n > LAYOUT_MAX_NODES) return null;

    const str = (v, max = 120) => clampText(v == null ? '' : v, max);
    const num = (v, def, lo, hi) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def;
    };
    const node = { type };

    // 通用样式字段（各节点按需取用，统一校验避免遗漏）
    if (value.gap != null) node.gap = num(value.gap, 8, 0, 64);
    if (value.crossAlign === 'start' || value.crossAlign === 'center' || value.crossAlign === 'end') {
        node.crossAlign = value.crossAlign;
    }
    if (['start', 'center', 'end', 'spaceBetween', 'spaceAround', 'spaceEvenly'].includes(value.mainAlign)) {
        node.mainAlign = value.mainAlign;
    }
    if (value.expand === true) node.expand = true;
    // column 填满可用高度（配合 mainAlign:spaceBetween 做上下分布，中间留白）。
    if (value.fill === true) node.fill = true;
    // 节点级值替换（on=着灯,off=关闭），客户端 resolve() 应用；不影响 visibleWhen 条件。
    if (value.map != null) node.map = str(value.map, 240);
    // 节点级子串替换（旧=新，新留空即删）：与 map 的整值精确匹配互补，
    // 用于截取/清理占位符求值结果（如去掉 friendly_name 里的设备型号前缀）。
    if (value.replace != null) node.replace = str(value.replace, 360);
    // 条件属性映射：分别对 color/label/icon 的占位符求值做整值替换，
    // 让一个节点按状态变色/变文案/变图标（如 colorMap: on=#FF7043,off=#4dd4ac）。
    if (value.colorMap != null) node.colorMap = str(value.colorMap, 240);
    // 设备不可用时的前景色：icon/text 渲染时优先用它，留空回退主题禁用色 outline。
    // 支持 #RRGGBB / #RRGGBBAA / 语义色名 / {color} 占位符 / colorMap 阈值规则。
    if (value.unavailableColor != null) node.unavailableColor = str(value.unavailableColor, 400);
    // 设备在线但 enabledWhen 不满足（如关机禁用）时的前景色；留空回退 color 本身。
    // 与 unavailableColor（离线态）、color（可用态）职责分离。
    if (value.disableColor != null) node.disableColor = str(value.disableColor, 400);
    if (value.labelMap != null) node.labelMap = str(value.labelMap, 240);
    if (value.iconMap != null) node.iconMap = str(value.iconMap, 240);
    // 节点动态背景：bg 为颜色规范/占位符，bgMap 按求值结果做阈值着色（>=30=#FF5252,default=#4CAF50）。
    if (value.bg != null) node.bg = str(value.bg, 400);
    if (value.bgMap != null) node.bgMap = str(value.bgMap, 240);
    if (value.bgRadius != null) node.bgRadius = num(value.bgRadius, 12, 0, 32);
    // progress 滑条配色：trackColor=底轨/槽色，thumbColor=拖动拇指（白条）色。
    // 留空保持主题默认；支持 #RRGGBB / #RRGGBBAA / 语义色名 / {color} 占位符 / 阈值规则。
    if (value.trackColor != null) node.trackColor = str(value.trackColor, 400);
    if (value.thumbColor != null) node.thumbColor = str(value.thumbColor, 400);
    // 条件显隐是渲染层通用能力（_buildNode 开头统一判断），所有节点都该保留，
    // 不能只放在 chip/progress 分支里——否则 text/row 的 visibleWhen 会被 persist 吃掉。
    if (value.visibleWhen != null) node.visibleWhen = str(value.visibleWhen, 120);
    // 按钮可点条件：不满足时按钮仍显示但禁用（配合 colorMap 做暗色）。
    if (value.enabledWhen != null) node.enabledWhen = str(value.enabledWhen, 120);
    // text 跑马灯（单行）：loop=单向连续无缝；pingpong=往返且两端停留。
    // direction 对 loop 是滚动方向、对 pingpong 是先往哪边跑；pause 单位秒，speed 逻辑像素/秒。
    if (value.marquee === true) node.marquee = true;
    if (value.marqueeMode === 'loop' || value.marqueeMode === 'pingpong') node.marqueeMode = value.marqueeMode;
    if (value.marqueeDirection === 'left' || value.marqueeDirection === 'right') {
        node.marqueeDirection = value.marqueeDirection;
    }
    if (value.marqueePause != null) node.marqueePause = num(value.marqueePause, 2, 0, 30);
    if (value.marqueeSpeed != null) node.marqueeSpeed = num(value.marqueeSpeed, 40, 5, 300);
    // stack 子节点定位：stackAlign 九宫格对齐 / position 绝对定位（像素）。
    if (['topLeft', 'topCenter', 'topRight', 'centerLeft', 'center', 'centerRight',
         'bottomLeft', 'bottomCenter', 'bottomRight'].includes(value.stackAlign)) {
        node.stackAlign = value.stackAlign;
    }
    if (value.position && typeof value.position === 'object') {
        node.position = {};
        for (const edge of ['left', 'top', 'right', 'bottom', 'width', 'height']) {
            if (value.position[edge] != null) node.position[edge] = num(value.position[edge], 0, -2000, 2000);
        }
    }
    if (value.padding != null) {
        const p = Array.isArray(value.padding) ? value.padding : [];
        node.padding = [num(p[0], 12, 0, 48), num(p[1] != null ? p[1] : p[0], 10, 0, 48)];
    }
    switch (type) {
        case 'text':
            // 状态行可能内联多个占位符规则（|on=…|pct），放宽上限避免被截断。
            node.value = str(value.value, 400);
            if (value.size != null) node.size = num(value.size, 14, 8, 48);
            if (value.weight != null) node.weight = num(value.weight, 400, 100, 900);
            // color 同样支持内联规则（如 {s:xxx|on=#fff,off=outline}），40 会截断导致占位符不闭合。
            if (value.color != null) node.color = str(value.color, 400);
            if (value.maxLines != null) node.maxLines = num(value.maxLines, 1, 1, 6);
            if (value.align === 'left' || value.align === 'center' || value.align === 'right') node.align = value.align;
            break;
        case 'icon':
            node.value = str(value.value, 40);
            if (value.size != null) node.size = num(value.size, 24, 8, 64);
            // color 也支持内联状态规则（如 {s:status|烹饪中=#FB923C,...,default=#7DD3C0}），
            // 40 会截掉右花括号导致占位符不闭合、颜色回退；与 text/chip 一致放宽到 400。
            if (value.color != null) node.color = str(value.color, 400);
            if (value.box && typeof value.box === 'object') {
                node.box = {
                    size: num(value.box.size, 46, 16, 96),
                    radius: num(value.box.radius, 12, 0, 32),
                    // 图标底同理：按状态着色的长规则常被 40 截断。
                    bg: str(value.box.bg, 400),
                    color: str(value.box.color, 400),
                };
            }
            break;
        case 'button':
        case 'chip':
            // label/subLabel 常放整段占位符+内联映射（如 {state|cool=制冷,...}），
            // 40 字符会截掉右花括号，客户端只能把模板原文显示出来。统一放宽到 400。
            node.label = str(value.label, 400);
            if (value.subLabel != null) node.subLabel = str(value.subLabel, 400);
            if (value.icon != null) node.icon = str(value.icon, 400);
            // value 复用为圆形按钮的图标名（round=true 时渲染器优先取 value）
            if (value.value != null) node.value = str(value.value, 400);
            if (value.round === true) node.round = true;
            if (value.size != null) node.size = num(value.size, 52, 16, 96);
            // 触屏点击高度：普通按钮/chip 可配到 56，默认仍 30 保持其它卡片不变。
            if (value.height != null) node.height = num(value.height, 30, 24, 72);
            node.onClick = str(value.onClick, 120);
            // style 可为固定枚举，或运行时占位符（如 {gang.style} → active/normal）。
            const styleRaw = str(value.style, 40);
            if (['filled', 'outlined', 'active', 'tonal', 'normal'].includes(styleRaw) || /\{[^}]+\}/.test(styleRaw)) {
                node.style = styleRaw;
            }
            // color 可以是条件内联模板；与 text.color 同样放宽，避免 `|on=...` 被截断。
            if (value.color != null) node.color = str(value.color, 400);
            if (value.visibleWhen != null) node.visibleWhen = str(value.visibleWhen, 120);
            if (value.confirm != null) node.confirm = str(value.confirm, 60);
            break;
        case 'progress':
            node.value = str(value.value, 40);
            if (value.min != null) node.min = str(value.min, 40);
            if (value.max != null) node.max = str(value.max, 40);
            if (value.color != null) node.color = str(value.color, 400);
            if (value.height != null) node.height = num(value.height, 6, 2, 24);
            if (value.interactive === true) node.interactive = true;
            // 可交互进度条松手动作的实体通道（brightness@/fan@...），与 chip 同理保留。
            if (value.onClick != null) node.onClick = str(value.onClick, 120);
            if (value.visibleWhen != null) node.visibleWhen = str(value.visibleWhen, 120);
            break;
        case 'sparkline':
            node.metric = ['power', 'temperature', 'humidity'].includes(value.metric) ? value.metric : 'power';
            if (value.window != null) node.window = str(value.window, 20);
            if (value.color != null) node.color = str(value.color, 40);
            if (value.labelColor != null) node.labelColor = str(value.labelColor, 40);
            if (value.height != null) node.height = num(value.height, 60, 24, 180);
            // expand=true 时占满父级剩余空间（插座卡片下半部分功率曲线）。
            if (value.expand === true) node.expand = true;
            node.showLabels = value.showLabels === true;
            break;
        case 'divider':
            if (value.color != null) node.color = str(value.color, 40);
            if (value.thickness != null) node.thickness = num(value.thickness, 1, 1, 8);
            break;
        case 'spacer':
            // 弹性空白：flex 权重 1~20（整数），默认 1。
            if (value.flex != null) node.flex = Math.round(num(value.flex, 1, 1, 20));
            break;
        case 'sizedBox':
            // 固定空白：宽高各 0~2000 像素，省略的维度不约束。
            if (value.width != null) node.width = num(value.width, 0, 0, 2000);
            if (value.height != null) node.height = num(value.height, 0, 0, 2000);
            break;
        case 'repeat':
            node.source = str(value.source || 'gangs', 40);
            node.item = str(value.item || 'item', 20).replace(/[^a-zA-Z0-9_]/g, '') || 'item';
            if (value.columns != null) node.columns = num(value.columns, 2, 1, 4);
            if (value.gap != null) node.gap = num(value.gap, 8, 0, 32);
            // source=apps 的应用过滤：include=只显示这些，exclude=隐藏这些，逗号分隔；
            // 每一项精确匹配应用 name 或 pkg，留空不过滤。渲染端只对 apps 源生效。
            if (value.include != null) node.include = str(value.include, 400);
            if (value.exclude != null) node.exclude = str(value.exclude, 400);
            // autoWidth=true：每个 chip 按自身内容宽度自适应换行，不再按 columns 均分固定宽度。
            if (value.autoWidth === true) node.autoWidth = true;
            if (value.template && typeof value.template === 'object') {
                node.template = sanitizeLayout(value.template, depth + 1, counter);
            }
            return node;
        case 'row':
        case 'column':
        case 'wrap':
        case 'stack':
            break;
    }
    if (Array.isArray(value.children)) {
        node.children = value.children.slice(0, LAYOUT_MAX_CHILDREN)
            .map((c) => sanitizeLayout(c, depth + 1, counter))
            .filter(Boolean);
    }
    return node;
}

/** 为未配 layout 的类型生成通用默认布局——保证全量切换后每张卡都能渲染。
 *  复用 card 现有字段（icon/color/label/mainFmt 等），admin 可再逐个覆盖。 */
function defaultLayoutFor(key, card) {
    const c = card || {};
    const header = {
        type: 'row', gap: 10, crossAlign: 'center',
        children: [
            {
                type: 'icon', value: c.icon || '✦', size: 24,
                box: { size: 46, radius: 12, bg: '{color}', color: '{color}' },
            },
            {
                type: 'column', expand: 1, gap: 2,
                children: [
                    { type: 'text', value: '{title}', size: 14, weight: 600, maxLines: 1 },
                    { type: 'text', value: '{sub}', size: 12, color: '{color}', maxLines: 1 },
                ],
            },
        ],
    };
    // 多路开关：主区换成 N 个大按钮（每路一个），去掉「已开启路数」与总电源键。
    if (key === 'multi_switch') {
        return {
            type: 'column', gap: 8, padding: [12, 10],
            children: [
                header,
                {
                    type: 'repeat', source: 'gangs', item: 'gang', columns: 2, gap: 8,
                    template: {
                        type: 'button', label: '{gang.label}',
                        subLabel: '{gang.stateLabel}', style: '{gang.style}',
                        onClick: 'toggle@' + '{gang.entityId}',
                    },
                },
            ],
        };
    }
    // 通用卡片：主数值行（label + main + 可选电源键）+ 按钮组。
    const mainChildren = [
        {
            type: 'column', expand: 1, gap: 1,
            children: [
                { type: 'text', value: '{label}', size: 11, color: 'outline', maxLines: 1 },
                { type: 'text', value: '{main}', size: 24, weight: 700, color: '{color}', maxLines: 1 },
            ],
        },
    ];
    mainChildren.push({
        type: 'button', icon: 'power_settings_new', style: 'filled',
        onClick: 'toggle', visibleWhen: '{primary.switchable}',
    });
    const children = [header, { type: 'row', crossAlign: 'end', gap: 8, children: mainChildren }];
    if (Array.isArray(c.buttons) && c.buttons.length) {
        children.push({
            type: 'wrap', gap: 6,
            children: c.buttons.slice(0, 4).map((b, i) => ({
                type: 'chip', label: b.label || ('按钮' + (i + 1)),
                onClick: b.action || 'toggle', style: 'outlined',
            })),
        });
    }
    return { type: 'column', gap: 8, padding: [12, 10], children };
}

const TYPE_KEYS = new Set(DEVICE_TYPES.map((t) => t.key));
const DICT_FIELDS = Object.keys(DICT_DEFAULTS);
const RULE_OPS = new Set(['eq', 'neq', 'contains', 'not_contains', 'startsWith', 'not_startsWith', 'exists', 'gt', 'lt']);

function clampText(value, max = 120) {
    // 保留用户显式输入的行换行（label / text.value 可多行），只把 Windows 的 \r\n 归一成 \n。
    // map / replace 等规则字段仍用 \n 作分隔符，客户端解析逻辑无需改动。
    return String(value == null ? '' : value).replace(/\r\n?/g, '\n').slice(0, max);
}

/** 单条字典规则归一：默认 → 覆盖 → 字段白名单。 */
function normalizeDictEntry(key, value) {
    const base = Object.assign({}, DICT_DEFAULTS, DICT_DETAIL[key] || {});
    if (!value || typeof value !== 'object') return base;
    for (const field of DICT_FIELDS) {
        if (value[field] != null) base[field] = clampText(value[field]);
    }
    return base;
}

// 动作封装：按设备类型定义一套语义能力，同类设备全复用。
// 四类：action 动作 / state 读 state / attr 读属性 / appname 应用名解析；动作枚举收敛自
// 12-smart.js 的 SMART_HA_ACTIONS 与卡片 JSON 的 onClick 白名单。
// appname 是通用派生读取：feature=应用列表实体，param=当前包名实体，
// 读取时从列表的 name/pkg 映射查出当前包名的中文名（查不到回落包名）。
const WRAPPER_CLASSES = new Set(['action', 'state', 'attr', 'appname']);
const WRAPPER_ACTIONS = new Set([
    'turn_on', 'turn_off', 'toggle', 'press', 'run',
    'set_temperature', 'set_hvac_mode', 'set_operation_mode', 'set_percentage',
    'fan_mode', 'media_play',
    'fan_oscillate', 'fan_percentage', 'light_brightness', 'notify',
    // 统一动作表补齐的带参/媒体动作（与 server/ha_catalog.js 的 ACTION_SPECS 对齐）。
    'brightness', 'color_temp', 'set_position',
    'volume_up', 'volume_down', 'volume_set', 'volume_mute',
    'media_pause', 'media_play_pause', 'media_previous_track', 'media_next_track',
    'select_source', 'select_option', 'number_set', 'next_effect', 'next_option',
]);

/**
 * 清洗动作封装列表。
 * - 空 feature 直接丢弃（没有匹配规则的封装没有意义）；
 * - id 类型内唯一，非法字符剔除，重复只留第一条；
 * - class/op 只允许白名单枚举，非法值按类别兜底，不写脏数据。
 */
function normalizeWrappers(value) {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    const out = [];
    value.slice(0, 100).forEach((raw, i) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
        let id = String(raw.id == null ? '' : raw.id).trim().replace(/[^a-zA-Z0-9_]/g, '').slice(0, 40);
        if (!id) id = `w${i + 1}`;
        if (seen.has(id)) return;
        const feature = clampText(raw.feature == null ? '' : raw.feature, 120).trim();
        if (!feature) return;
        seen.add(id);
        const cls = WRAPPER_CLASSES.has(raw.class) ? raw.class : 'state';
        let op;
        if (cls === 'action') {
            op = WRAPPER_ACTIONS.has(raw.op) ? raw.op : 'toggle';
        } else if (cls === 'state') {
            op = 'state';
        } else if (cls === 'appname') {
            op = 'appname';
        } else {
            const candidate = String(raw.op == null ? '' : raw.op).trim();
            // T1：op=attr:<属性名>；未填时回落到 feature 本身（feature 即属性名）。
            op = /^attr:[a-zA-Z0-9_.]+$/.test(candidate)
                ? candidate
                : `attr:${feature.replace(/[^a-zA-Z0-9_.]/g, '') || 'state'}`;
        }
        const domain = String(raw.domain == null ? '' : raw.domain).trim().toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40);
        out.push({
            id,
            name: clampText(raw.name || id, 60),
            class: cls,
            feature,
            op,
            param: clampText(raw.param == null ? '' : raw.param, 80),
            domain,
            enabled: raw.enabled !== false,
        });
    });
    return out;
}

function normalizeRules(value) {
    if (!Array.isArray(value)) return [];
    return value.slice(0, 50).filter((r) => r && typeof r === 'object').map((r, i) => ({
        id: String(r.id || ('r' + i)).slice(0, 40),
        name: clampText(r.name || ('规则 ' + (i + 1)), 60),
        enabled: r.enabled !== false,
        conds: (Array.isArray(r.conds) ? r.conds : []).slice(0, 20).filter((c) => c && typeof c === 'object').map((c) => ({
            field: clampText(c.field || 'domain', 80),
            op: RULE_OPS.has(c.op) ? c.op : 'eq',
            value: clampText(c.value == null ? '' : c.value, 120),
        })),
    }));
}

function normalizeCard(value, key) {
    const meta = DEVICE_TYPES.find((t) => t.key === key) || {};
    const base = Object.assign({}, CARD_DEFAULTS, {
        label: (DICT_DETAIL[key] || {}).homeLabel || CARD_DEFAULTS.label,
        mainAttr: (DICT_DETAIL[key] || {}).mainAttr || CARD_DEFAULTS.mainAttr,
        mainFmt: (DICT_DETAIL[key] || {}).mainFmt || CARD_DEFAULTS.mainFmt,
        subTpl: (DICT_DETAIL[key] || {}).subTpl || CARD_DEFAULTS.subTpl,
        mainEntity: (DICT_DETAIL[key] || {}).mainEntity || CARD_DEFAULTS.mainEntity,
        icon: meta.icon || CARD_DEFAULTS.icon,
        color: meta.color || CARD_DEFAULTS.color,
    });
    // 默认布局依赖 base 的 icon/buttons 等字段，这里先算好。
    const fallbackLayout = sanitizeLayout(CARD_LAYOUTS[key] || defaultLayoutFor(key, base));
    if (!value || typeof value !== 'object') {
        return Object.assign({}, base, { span: { col: 1, row: 1 }, layout: fallbackLayout });
    }
    const out = Object.assign({}, base);
    // bg / disabledBg 是卡片容器背景（支持 #RRGGBB / #RRGGBBAA / {color} 占位符），
    // 留空沿用主题色；必须进白名单，否则 admin 保存后会被丢掉。
    for (const f of ['label', 'mainAttr', 'mainFmt', 'subTpl', 'icon', 'color', 'mainEntity', 'bg', 'disabledBg']) {
        const max = f === 'mainEntity' ? 120 : ((f === 'bg' || f === 'disabledBg') ? 40 : 80);
        if (value[f] != null) out[f] = clampText(value[f], max);
    }
    if (Array.isArray(value.buttons)) {
        out.buttons = value.buttons.slice(0, 8).filter((b) => b && typeof b === 'object').map((b) => ({
            label: clampText(b.label || '按钮', 24),
            action: clampText(b.action || 'toggle', 60),
        }));
    }
    // 休眠宽限秒数：0~2592000（30 天），非数值归 0。
    const grace = Number(value.sleepGraceSeconds);
    out.sleepGraceSeconds = Number.isFinite(grace)
        ? Math.max(0, Math.min(2592000, Math.round(grace)))
        : 0;
    out.genericEnabled = value.genericEnabled === true;
    // 跨格：col/row 各 1~4，默认 1×1。
    if (value.span && typeof value.span === 'object') {
        const col = Number(value.span.col), row = Number(value.span.row);
        out.span = {
            col: Number.isFinite(col) ? Math.max(1, Math.min(4, Math.round(col))) : 1,
            row: Number.isFinite(row) ? Math.max(1, Math.min(4, Math.round(row))) : 1,
        };
    } else {
        out.span = { col: 1, row: 1 };
    }
    // 布局树：配了就清洗；没配则服务端直接生成默认布局下发，
    // 这样 admin 编辑时能立刻看到当前布局、home 收到即渲染无需再算。
    // home 端仍保留一份同样的默认逻辑作为服务端不可达时的 fallback。
    out.layout = sanitizeLayout(value.layout) || fallbackLayout;
    return out;
}

/**
 * 创建字典服务：读默认规则 + 覆盖层，提供查询 / 更新 / 判定 / 状态解析。
 */
function createDeviceTypeService({ file } = {}) {
    let overrides = {};
    // 字典版本号：每次保存（更新/新建/恢复默认）递增并写入覆盖层的 _revision 键，
    // 通过 /ws 的 config 帧（deviceTypesUpdatedAt）下发给在线 App，App 据此热更新布局，
    // 不必重启。_revision 是内部字段，不作为设备类型暴露给 list()/get()。
    let revision = 0;
    if (file && fs.existsSync(file)) {
        try {
            const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) overrides = raw;
            revision = Number(overrides._revision) || 0;
        } catch (error) {
            console.error('[deviceTypes] 读取覆盖层失败，使用默认:', error.message);
        }
    }

    function bumpRevision() {
        revision = Math.max(Date.now(), revision + 1);
    }

    function persist() {
        if (!file) return;
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            overrides._revision = revision;
            const tmp = `${file}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(overrides, null, 2), 'utf8');
            fs.renameSync(tmp, file);
        } catch (error) {
            console.error('[deviceTypes] 写入覆盖层失败:', error.message);
        }
    }

    // 兼容旧格式：旧覆盖层顶层直接是 dict 字段；新格式含 dict/rules/card。
    function entryOf(key) {
        const ov = overrides[key] || {};
        const isNew = Object.prototype.hasOwnProperty.call(ov, 'dict')
            || Object.prototype.hasOwnProperty.call(ov, 'rules')
            || Object.prototype.hasOwnProperty.call(ov, 'card')
            || Object.prototype.hasOwnProperty.call(ov, 'wrappers')
            || Object.prototype.hasOwnProperty.call(ov, 'meta');
        const dictPatch = isNew ? (ov.dict || {}) : ov;
        const defaultRule = DEFAULT_RULES[key] || {};
        const meta = DEVICE_TYPES.find((t) => t.key === key);
        return {
            key,
            icon: (ov.meta && ov.meta.icon) || (meta && meta.icon) || '✦',
            label: clampText((ov.meta && ov.meta.label) || (meta && meta.label) || key || '未命名', 40),
            color: (ov.meta && ov.meta.color) || (meta && meta.color) || '#4dd4ac',
            roles: meta ? meta.roles : ['主状态', '副状态1', '副状态2'],
            dict: normalizeDictEntry(key, dictPatch),
            rules: normalizeRules(ov.rules != null ? ov.rules : defaultRule.rules),
            card: normalizeCard(ov.card, key),
            wrappers: normalizeWrappers(ov.wrappers),
            priority: Number.isFinite(ov.priority) ? ov.priority : (defaultRule.priority || 5),
            customized: Object.prototype.hasOwnProperty.call(overrides, key),
            dynamic: !meta,
        };
    }

    /** 返回完整字典（含默认），供 admin 编辑器与 home 端读取。 */
    function list() {
        const built = DEVICE_TYPES.map((t) => entryOf(t.key));
        const dynamic = Object.keys(overrides)
            .filter((k) => !TYPE_KEYS.has(k) && k !== '_revision')
            .map((k) => entryOf(k));
        return built.concat(dynamic);
    }

    function get(key) {
        const k = String(key == null ? '' : key);
        if (!TYPE_KEYS.has(k) && !Object.prototype.hasOwnProperty.call(overrides, k)) {
            return entryOf('');
        }
        return entryOf(k);
    }

    /** admin 覆盖某个类型（支持 dict / rules / card / priority / meta）。 */
    function update(key, patch) {
        const k = String(key == null ? '' : key);
        if (!TYPE_KEYS.has(k) && !Object.prototype.hasOwnProperty.call(overrides, k)) {
            throw new Error('未知设备类型');
        }
        if (!patch || typeof patch !== 'object') throw new Error('字典内容无效');
        const cur = entryOf(k);
        const next = {
            dict: Object.assign({}, cur.dict),
            rules: patch.rules != null ? normalizeRules(patch.rules) : cur.rules,
            card: patch.card != null ? normalizeCard(patch.card, k) : cur.card,
            wrappers: patch.wrappers != null ? normalizeWrappers(patch.wrappers) : cur.wrappers,
            priority: patch.priority != null ? Number(patch.priority) || 5 : cur.priority,
            meta: patch.meta != null ? {
                label: clampText(patch.meta.label || cur.label, 40),
                icon: clampText(patch.meta.icon || cur.icon, 8),
                color: clampText(patch.meta.color || cur.color, 24),
            } : (cur.dynamic ? { label: cur.label, icon: cur.icon, color: cur.color } : undefined),
        };
        if (patch.dict && typeof patch.dict === 'object') {
            for (const f of DICT_FIELDS) {
                if (patch.dict[f] != null) next.dict[f] = clampText(patch.dict[f]);
            }
        }
        overrides[k] = next;
        bumpRevision();
        persist();
        return entryOf(k);
    }

    /** 新建自定义类型（key 必须唯一）。 */
    function create(key, meta) {
        const k = String(key == null ? '' : key).trim();
        if (!k || !/^[a-z0-9_]{1,40}$/i.test(k)) throw new Error('类型 key 只能用字母数字下划线（1-40 位）');
        if (TYPE_KEYS.has(k) || Object.prototype.hasOwnProperty.call(overrides, k)) throw new Error('类型 key 已存在');
        overrides[k] = {
            dict: {},
            rules: normalizeRules((meta && meta.rules) || [{ id: 'r' + Date.now(), name: '新类型规则 1', enabled: true, conds: [{ field: 'domain', op: 'eq', value: '' }] }]),
            card: normalizeCard(meta && meta.card, k),
            wrappers: normalizeWrappers(meta && meta.wrappers),
            priority: meta && meta.priority != null ? Number(meta.priority) || 5 : 5,
            meta: {
                label: clampText((meta && meta.label) || k, 40),
                icon: clampText((meta && meta.icon) || '✦', 8),
                color: clampText((meta && meta.color) || '#4dd4ac', 24),
            },
        };
        bumpRevision();
        persist();
        return entryOf(k);
    }

    /** 恢复某类型为默认（删除覆盖层条目；内置类型恢复默认，动态类型删除）。 */
    function reset(key) {
        const k = String(key == null ? '' : key);
        if (!TYPE_KEYS.has(k) && !Object.prototype.hasOwnProperty.call(overrides, k)) {
            throw new Error('未知设备类型');
        }
        delete overrides[k];
        bumpRevision();
        persist();
        return TYPE_KEYS.has(k) ? entryOf(k) : entryOf('');
    }

    /** 灰度开关：启用了通用卡片的类型 key 列表（home 据此决定是否替换专用卡片）。 */
    function genericCardTypes() {
        return list().filter((t) => t.card && t.card.genericEnabled === true).map((t) => t.key);
    }

    /** 字典版本号：保存后递增，供 /ws config 帧下发触发 App 热更新。 */
    function version() {
        return revision;
    }

    /**
     * 仅递增版本号（不改类型内容）：设备级 placement 变更会让虚拟实体归属
     * 变化，公开字典里的 virtualDevices 随之变化，需要触发中控端热重拉。
     */
    function touch() {
        bumpRevision();
        persist();
        return revision;
    }

    return { list, get, update, create, reset, touch, genericCardTypes, version, typeKeys: TYPE_KEYS };
}

// ---------------------------------------------------------------------------
// 判定引擎：把「设备的一组实体」按类型规则判成某一类。
// 输入 entities: [{id, domain, name, state, attrs, device:{name,model,manufacturer}}]
// 规则间 OR、规则内条件 AND（每个条件可由不同实体满足），具体度优先、再按 priority。
// ---------------------------------------------------------------------------

function fieldValue(entity, field) {
    const f = String(field || '');
    if (f.indexOf('attr.') === 0) {
        const k = f.slice(5);
        return entity.attrs && entity.attrs[k] != null ? entity.attrs[k] : undefined;
    }
    if (f.indexOf('device.') === 0) {
        const k = f.slice(7);
        return entity.device && entity.device[k] != null ? entity.device[k] : undefined;
    }
    if (f === 'domain') return entity.domain;
    if (f === 'entity_id') return entity.id;
    if (f === 'name') return entity.name;
    if (f === 'state') return entity.state;
    return undefined;
}

function opMatch(actualValue, op, value) {
    if (op === 'exists') return actualValue !== undefined && actualValue !== '' && actualValue !== null;
    if (actualValue === undefined || actualValue === null) return false;
    const a = String(actualValue);
    const v = String(value == null ? '' : value);
    if (op === 'eq') return a === v;
    if (op === 'neq') return a !== v;
    if (op === 'contains') {
        if (Array.isArray(actualValue)) return actualValue.join('|').indexOf(v) >= 0;
        return a.indexOf(v) >= 0;
    }
    if (op === 'not_contains') return a.indexOf(v) < 0;
    // entity_id 的「开头是」自动忽略 button. / switch. 域前缀。
    if (op === 'startsWith') {
        const bare = a.slice(a.indexOf('.') + 1);
        return a.indexOf(v) === 0 || bare.indexOf(v) === 0;
    }
    if (op === 'not_startsWith') {
        const bare = a.slice(a.indexOf('.') + 1);
        return a.indexOf(v) !== 0 && bare.indexOf(v) !== 0;
    }
    if (op === 'gt') return parseFloat(a) > parseFloat(v);
    if (op === 'lt') return parseFloat(a) < parseFloat(v);
    return false;
}

function condHit(cond, entities) {
    for (const entity of entities || []) {
        if (opMatch(fieldValue(entity, cond.field), cond.op, cond.value)) return true;
    }
    return false;
}

function ruleHit(rule, entities) {
    if (rule.enabled === false) return false;
    if (!Array.isArray(rule.conds) || !rule.conds.length) return false;
    return rule.conds.every((c) => condHit(c, entities));
}

/**
 * 判定设备类型。
 * @param {Array} entities 设备下的实体（含 device 元信息）
 * @param {Array} types deviceTypeService.list() 的类型清单
 * @returns {{key,label,specificity,priority,matchedRules}|null}
 */
function classify(entities, types, options) {
    let best = null;
    const allHits = [];
    for (const type of types || []) {
        const matched = (type.rules || []).filter((r) => ruleHit(r, entities));
        if (!matched.length) continue;
        const specificity = Math.max.apply(null, matched.map((r) => (r.conds || []).length));
        const priority = Number(type.priority) || 5;
        const hit = {
            key: type.key,
            label: type.label,
            specificity,
            priority,
            matchedRules: matched.map((r) => r.name),
        };
        allHits.push(hit);
        if (!best || specificity > best.specificity
            || (specificity === best.specificity && priority > best.priority)) {
            best = hit;
        }
    }
    // 命中测试用：附带全部命中类型，便于看清「为什么选了它」。
    // 普通调用（自动分类）不传 options，行为完全不变。
    if (best && options && options.includeAll) {
        best.allHits = allHits.slice().sort((a, b) =>
            b.specificity - a.specificity || b.priority - a.priority);
    }
    return best;
}

/**
 * 按字典把「设备类型 + 绑定实体的状态」解析成屏幕四行文本。
 */
function resolveDisplay({ deviceType, bindings, states, deviceName, buttonText }) {
    const dict = normalizeDictEntry(deviceType, null);
    const b = bindings || {};
    const stateMap = states || {};

    const mainState = b.main ? stateMap[b.main] : null;
    const s1State = b.s1 ? stateMap[b.s1] : null;
    const s2State = b.s2 ? stateMap[b.s2] : null;

    // 缺失值返回 null（而不是 '--'）：上层据此把整行/整段留白。
    // 例如副状态只绑了 s1 时，subTpl `{s1} · {s2}` 不能渲染成 `亮度 80% · --`。
    function valueOf(stateObj, attr) {
        if (!stateObj) return null;
        const attrs = stateObj.attributes || {};
        const v = attrs[attr];
        if (v != null && v !== '') return String(v);
        if (stateObj.state != null && stateObj.state !== '') return String(stateObj.state);
        return null;
    }

    // 用哨兵标记缺失段：按 `·` 切开后，含缺失值的段整段丢弃，
    // 这样既不会留下 `--`，也不会留下 `·` 或 `目标 °C` 这种半个单位。
    const MISSING = '\u0000';
    function renderSub(tpl, s1Value, s2Value) {
        const text = String(tpl || '')
            .replace('{s1}', s1Value == null ? MISSING : s1Value)
            .replace('{s2}', s2Value == null ? MISSING : s2Value);
        return text.split(/\s*·\s*/)
            .map((part) => part.trim())
            .filter((part) => part !== '' && !part.includes(MISSING))
            .join(' · ')
            .replace(/--/g, '')
            .trim();
    }

    const mainValue = valueOf(mainState, dict.mainAttr);
    const main = mainValue == null
        ? ''
        : dict.mainFmt.replace('{v}', mainValue).replace(/--/g, '').trim();
    const sub = renderSub(dict.subTpl, valueOf(s1State, 'state'), valueOf(s2State, 'state'));
    const title = deviceName || '';
    const keys = buttonText || '';

    return { title, main, sub, keys, homeLabel: dict.homeLabel, step: dict.step };
}

module.exports = {
    DEVICE_TYPES,
    DICT_DEFAULTS,
    DICT_DETAIL,
    DICT_FIELDS,
    DEFAULT_RULES,
    CARD_DEFAULTS,
    normalizeDictEntry,
    normalizeRules,
    normalizeCard,
    normalizeWrappers,
    WRAPPER_CLASSES,
    WRAPPER_ACTIONS,
    createDeviceTypeService,
    classify,
    fieldValue,
    opMatch,
    resolveDisplay,
};
