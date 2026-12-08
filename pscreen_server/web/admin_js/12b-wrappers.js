'use strict';

  // ------------------------------------------------------------ 动作封装（Admin 前端公共层）
  // 作用：把「判定规则页配的类型封装」投影成插入弹窗里可点选的语义项。
  // 用户看到中文名，插入的 {@w:deviceId.wrapperId} 由系统生成、不手写。
  // 服务端解析逻辑在 admin.js 的 parseEspWrapperTokens / resolveEspWrapperValues，
  // 本文件的预览解析与其同构，保证「预览对、上屏也对」。

  let wrapperClassesCache = null;

  /** 从服务端拉 deviceId -> typeKey 映射（判定引擎单一真源，前端不自己算）。 */
  async function loadWrapperClasses(force = false) {
    if (!force && wrapperClassesCache) return wrapperClassesCache;
    try {
      const data = await api('/api/admin/device-types/classify-all', {
        method: 'POST', body: JSON.stringify({ onlyVisible: false }),
      });
      const map = {};
      for (const r of (data.results || [])) {
        if (r.id && r.key) map[r.id] = r.key;
      }
      wrapperClassesCache = map;
      return map;
    } catch (error) {
      wrapperClassesCache = {};
      return wrapperClassesCache;
    }
  }
  function invalidateWrapperClasses() { wrapperClassesCache = null; }
  function wrapperClassesNow() { return wrapperClassesCache || {}; }

  function wrapperTypeMap() {
    const types = state.deviceTypes || state.espTypes || [];
    return new Map(types.map((t) => [t.key, t]));
  }

  /**
   * 构造插入弹窗的封装伪实体。
   * 它们带真实设备的 home/room/device 归属，因此会跟着「设备」筛选一起出现；
   * __wrapperBadge 让它们排在该设备的真实实体前面。
   * @param {string[]} classes 场景过滤：状态模板传 ['state','attr']，动作场景传 ['action']
   */
  async function buildWrapperPickerEntities(classes = ['state', 'attr']) {
    const classMap = await loadWrapperClasses();
    const typeMap = wrapperTypeMap();
    const byDevice = new Map();
    for (const e of ((state.haEntities && state.haEntities.entities) || [])) {
      const key = e.deviceId || e.id;
      if (!byDevice.has(key)) {
        byDevice.set(key, {
          key,
          home: e.home || '',
          room: e.room || e.areaName || '',
          device: e.device || e.name || key,
        });
      }
    }
    const out = [];
    for (const dev of byDevice.values()) {
      const type = typeMap.get(classMap[dev.key]);
      const wrappers = ((type && type.wrappers) || []).filter((w) =>
        w.enabled !== false && classes.indexOf(w.class) >= 0);
      for (const w of wrappers) {
        out.push({
          id: `@w:${dev.key}.${w.id}`,
          name: String(w.name || w.id || '未命名封装'),
          domain: '__wrapper',
          home: dev.home,
          room: dev.room,
          device: dev.device,
          deviceId: dev.key,
          actions: ['wrapper'],
          state: w.class === 'action' ? '动作封装' : (w.class === 'state' ? '状态封装' : '属性封装'),
          __wrapperBadge: '封装',
          __wrapper: { deviceId: dev.key, wrapperId: w.id, class: w.class },
        });
      }
    }
    return out;
  }

  /** onPick 里优先识别封装，返回 token；非封装返回 null。 */
  function wrapperTokenOf(entity) {
    if (!entity || !entity.__wrapper) return null;
    const { deviceId, wrapperId } = entity.__wrapper;
    return `{@w:${deviceId}.${wrapperId}}`;
  }

  /**
   * 动作类封装 → 智能手动控制可直接存的 {entityId, action, param}。
   * 手动控制执行链路不认 {@w:} 令牌，所以点选时在这里翻译成现有白名单动作；
   * 翻译不了（如 select_option/fan_mode）返回 null，由调用方提示不支持。
   */
  function wrapperActionOf(entity) {
    if (!entity || !entity.__wrapper || entity.__wrapper.class !== 'action') return null;
    const { deviceId, wrapperId } = entity.__wrapper;
    const typeMap = wrapperTypeMap();
    const type = typeMap.get(wrapperClassesNow()[deviceId]);
    const w = ((type && type.wrappers) || []).find((item) =>
      item.id === wrapperId && item.enabled !== false);
    if (!w) return null;
    const entities = [];
    for (const e of ((state.haEntities && state.haEntities.entities) || [])) {
      if ((e.deviceId || e.id) === deviceId) entities.push(e);
    }
    const hit = wrapperMatchEntity(entities, w)[0];
    if (!hit) return null;
    let action = w.op;
    let param = String(w.param || '');
    if (w.op === 'set_temperature' || w.op === 'set_percentage') {
      const p = param || (w.op === 'set_temperature' ? '+0.5' : '+25');
      action = `${w.op}(${p})`;
      param = '';
    } else if (w.op === 'press') {
      action = 'run';
    } else if (['select_option', 'notify', 'fan_mode', 'media_play', 'fan_oscillate', 'fan_percentage', 'light_brightness'].indexOf(w.op) >= 0) {
      // 智能手动控制没有对应动作通道（摆风/风扇档位/灯亮度只有卡片 JSON 通道），宁可提示不支持也不猜。
      return null;
    }
    return {
      entityId: hit.id,
      action,
      param,
      name: w.name || wrapperId,
      entityName: hit.name || hit.id,
    };
  }

  /** 预览用：按 feature 在设备实体组内匹配（与服务端 matchWrapperEntity 同构）。 */
  function wrapperMatchEntity(entities, wrapper) {
    const scoped = (entities || []).filter((e) => e && e.id
      && (!wrapper.domain || String(e.domain || '').toLowerCase() === wrapper.domain));
    const feature = String(wrapper.feature || '').toLowerCase();
    if (!feature) return [];
    const exact = scoped.filter((e) => String(e.id).toLowerCase().endsWith(feature));
    return exact.length ? exact : scoped.filter((e) => String(e.id).toLowerCase().includes(feature));
  }

  /**
   * 预览用：把模板里的 {@w:...} 解析成显示值字典（与服务端 resolveEspWrapperValues 同构）。
   * 未解析的 token 不填字典，由 espRenderTemplate 保留原文并标黄提示。
   */
  function wrapperPreviewValues(text, valueMap, entityValueMap) {
    // 类映射原本只在点「插入实体」时异步拉取：强刷后首次预览早于它返回，
    // {@w:} 会被当成未知令牌保留原文（点一次插入后就好了）。这里主动触发一次，
    // 加载完成后重绘。loadWrapperClasses 内部一定会写入缓存（失败也写 {}），
    // 所以最多触发一次，不会循环重绘。
    if (wrapperClassesCache === null && typeof loadWrapperClasses === 'function'
      && typeof drawEspPreview === 'function') {
      loadWrapperClasses().then(() => drawEspPreview()).catch(() => {});
    }
    const out = {};
    const re = /\{@w:([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_]+)\}/g;
    const classMap = wrapperClassesNow();
    const typeMap = wrapperTypeMap();
    const byDevice = new Map();
    for (const e of ((state.haEntities && state.haEntities.entities) || [])) {
      const key = e.deviceId || e.id;
      if (!byDevice.has(key)) byDevice.set(key, []);
      byDevice.get(key).push({
        id: e.id, domain: e.domain, name: e.name, state: e.state, attributes: e.attributes || {},
      });
    }
    let m;
    while ((m = re.exec(String(text || '')))) {
      const key = `@w:${m[1]}.${m[2]}`;
      const entities = byDevice.get(m[1]);
      const type = typeMap.get(classMap[m[1]]);
      const wrapper = ((type && type.wrappers) || []).find((w) => w.id === m[2] && w.enabled !== false);
      if (!entities || !wrapper || wrapper.class === 'action') continue;
      const entity = wrapperMatchEntity(entities, wrapper)[0];
      if (!entity) continue;
      let value;
      if (wrapper.class === 'state') {
        value = entity.state;
      } else {
        const attr = String(wrapper.op || '').slice(5);
        const attrs = entity.attributes || {};
        value = attrs[attr] != null && attrs[attr] !== '' ? attrs[attr] : entity.state;
      }
      value = value == null ? '' : String(value);
      const own = entityValueMap && entityValueMap.get(entity.id);
      if (own && own.has(value)) value = own.get(value);
      else if (valueMap && valueMap.has(value)) value = valueMap.get(value);
      out[key] = value;
    }
    return out;
  }
