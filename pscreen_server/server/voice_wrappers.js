'use strict';

const crypto = require('crypto');
const deviceTypes = require('./deviceTypes');
const haCatalog = require('./ha_catalog');
const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keyOf = (item) => 'wa_' + hash([item.deviceId, item.typeKey, item.wrapperId]).slice(0, 32);
// 语音执行通道能跑的动作、参数是否必填、参数类型，统一由 ha_catalog.ACTION_SPECS
// 提供（含 fan_percentage / light_brightness 别名），不再维护第二份白名单。

// 权限存具体设备引用与定义指纹，绝不存「某类型全部设备」规则。
function normalizeGrants(value) {
    const out = [], seen = new Set();
    for (const raw of (Array.isArray(value) ? value : []).slice(0, 500)) {
        if (!raw || typeof raw !== 'object') continue;
        const item = {};
        for (const field of ['deviceId', 'typeKey', 'wrapperId']) item[field] = String(raw[field] || '').trim();
        if (!item.deviceId || item.deviceId.length > 200 || !item.typeKey || item.typeKey.length > 100
            || !/^[a-zA-Z0-9_]{1,40}$/.test(item.wrapperId) || !/^[a-f0-9]{64}$/.test(String(raw.fingerprint || ''))) continue;
        item.fingerprint = raw.fingerprint;
        item.id = keyOf(item);
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
    }
    return out;
}

function buildCatalog(catalog, types) {
    const out = [];
    for (const dev of ((catalog && catalog.devices) || [])) {
        const entities = (dev.entities || []).map((e) => ({ ...e, attrs: e.attributes || {},
            device: { name: dev.name || '', model: dev.model || '', manufacturer: dev.manufacturer || '' } }));
        const hit = deviceTypes.classify(entities, types);
        const type = hit && types.find((t) => t.key === hit.key);
        if (!type) continue;
        for (const w of (type.wrappers || []).filter((w) => ['action', 'state', 'attr', 'appname'].includes(w.class))) {
            const scoped = entities.filter((e) => e.id && (!w.domain || String(e.domain || '').toLowerCase() === w.domain));
            const feature = String(w.feature || '').toLowerCase();
            const exact = feature ? scoped.filter((e) => e.id.toLowerCase().endsWith(feature)) : [];
            const matches = exact.length ? exact : (feature ? scoped.filter((e) => e.id.toLowerCase().includes(feature)) : []);
            const entity = matches.length === 1 ? matches[0] : null;
            const param = String(w.param == null ? '' : w.param).trim();
            // appname 是双实体读取：param 用于匹配「当前包名实体」，不限域（后缀足够唯一）。
            // 与 feature 命中的应用列表实体一起，在读取阶段合成中文应用名。
            let entity2 = null;
            let reason2 = '';
            if (w.class === 'appname') {
                if (!param) {
                    reason2 = '应用名封装缺少当前包名实体特征（填在参数栏）';
                } else {
                    const f2 = param.toLowerCase();
                    const exact2 = entities.filter((e) => e.id && e.id.toLowerCase().endsWith(f2));
                    const hits2 = exact2.length ? exact2 : entities.filter((e) => e.id && e.id.toLowerCase().includes(f2));
                    if (!hits2.length) reason2 = '当前包名实体未命中（检查参数栏特征）';
                    else if (hits2.length > 1) reason2 = '当前包名实体匹配到多个，请收紧参数栏特征';
                    else entity2 = hits2[0];
                }
            }
            const spec = w.class === 'action' ? haCatalog.actionSpec(w.op) : null;
            const needsParam = Boolean(spec && haCatalog.paramKeyFor(w.op, ''));
            let reason = w.enabled === false ? '封装已停用'
                : w.class === 'action' && !spec ? '当前语音执行通道暂不支持此操作'
                    : !matches.length ? '未匹配实体' : matches.length > 1 ? '匹配到多个实体，请收紧封装规则'
                        : Boolean(spec && spec.required && !param) ? '封装缺少固定参数' : '';
            if (!reason && reason2) reason = reason2;
            // 数值参数允许绝对值或 +10 / -10 相对写法；文本参数（模式/信源/包名）不做格式限制。
            // {N} 是"运行时数值占位符"：授权时固定为占位符（进指纹），执行时由模型给出的
            // value 替换成具体数值，数值范围仍由 ha_catalog 的 spec.min/max 强校验。
            // 这样授权的是"这个封装的这个动作"，不是写死的某个数字，符合按封装授权原则。
            const isDynamicParam = String(param).includes('{N}');
            if (!reason && spec && needsParam && param && spec.type === 'number'
                && !isDynamicParam && !/^[+-]?\d+(?:\.\d+)?$/.test(param)) reason = '数值参数无效';
            const attr = w.class === 'attr' ? String(w.op || '').replace(/^attr:/, '') : '';
            if (!reason && w.class === 'attr' && (!/^attr:[a-zA-Z0-9_.]+$/.test(w.op) || !Object.prototype.hasOwnProperty.call(entity.attributes || {}, attr))) reason = '实体缺少指定属性';
            const area = String(dev.areaName || '');
            const space = area.indexOf(' ');
            const item = {
                deviceId: dev.id, typeKey: type.key, wrapperId: w.id,
                deviceName: dev.name || dev.id, typeName: type.label || type.key,
                home: dev.home || (space > 0 ? area.slice(0, space) : ''),
                room: dev.room || (space > 0 ? area.slice(space + 1) : area),
                name: w.name || w.id, entityId: entity ? entity.id : '', entityId2: entity2 ? entity2.id : '',
                op: w.op, param, class: w.class, attr,
                available: !reason, reason,
            };
            item.id = keyOf(item);
            // 名称变化无需重新授权；匹配规则、执行目标、操作、参数变化必须重授权。
            item.fingerprint = hash([item.deviceId, item.typeKey, item.wrapperId, w.domain || '', feature, w.op, param, item.entityId]);
            if (w.class !== 'action') item.fingerprint = hash([item.fingerprint, w.class, attr]);
            // appname 的第二实体变化也必须让旧授权失效，避免悄悄换了映射来源。
            if (w.class === 'appname') item.fingerprint = hash([item.fingerprint, item.entityId2]);
            out.push(item);
        }
    }
    return out;
}

/**
 * 从 HA 应用列表实体的 state 里提取完整的 name/pkg 对。
 * HA state 上限 255 字符，JSON 常被截在半截字符串处，JSON.parse 会失败；
 * 用正则只取闭合完整的 name/pkg 对，跳过被截断的最后一项——宁可少一项，不编造。
 * 返回 [{name, pkg}]，顺序与 HA 上报一致。
 */
function parseAppList(raw) {
    const out = [];
    const re = /"name"\s*:\s*"([^"]*)"\s*,\s*"pkg"\s*:\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(String(raw == null ? '' : raw)))) {
        const name = m[1].trim();
        const pkg = m[2].trim();
        if (name && pkg) out.push({ name, pkg });
    }
    return out;
}

/**
 * 通用应用名解析：用当前包名在应用列表里查中文名。
 * - 命中映射：返回中文名；
 * - 列表里没有该包名（如被 255 字符截断掉）：回落包名本身，不猜名字；
 * - 当前包名为空：返回空串，由读取层标记 ok=false。
 */
function appNameOf(listRaw, pkgRaw) {
    const pkg = String(pkgRaw == null ? '' : pkgRaw).trim();
    if (!pkg || pkg === 'unknown' || pkg === 'unavailable') return '';
    const hit = parseAppList(listRaw).find((a) => a.pkg === pkg);
    return hit ? hit.name : pkg;
}

function authorized(grants, catalog) {
    const byId = new Map(catalog.map((item) => [item.id, item]));
    return normalizeGrants(grants).map((g) => {
        const item = byId.get(g.id);
        return item && item.available && item.fingerprint === g.fingerprint ? item : null;
    }).filter(Boolean);
}

function validateSave(requested, catalog, previous) {
    if (!Array.isArray(requested) || requested.length > 500) throw new Error('设备动作授权必须为数组且不超过 500 项');
    const grants = normalizeGrants(requested);
    if (grants.length !== requested.length) throw new Error('设备动作授权格式无效或重复，请刷新后重试');
    const current = new Map(catalog.map((item) => [item.id, item]));
    const old = new Map(normalizeGrants(previous).map((item) => [item.id, item]));
    for (const grant of grants) {
        const item = current.get(grant.id);
        // 失效授权可以原样保留以便展示与移除，但绝不自动更新指纹恢复授权。
        if (old.get(grant.id)?.fingerprint === grant.fingerprint) continue;
        if (!item || !item.available || item.fingerprint !== grant.fingerprint) throw new Error('动作已变化或不可用，请刷新动作目录后重新勾选');
    }
    return grants;
}

module.exports = { keyOf, normalizeGrants, buildCatalog, authorized, validateSave, parseAppList, appNameOf };
