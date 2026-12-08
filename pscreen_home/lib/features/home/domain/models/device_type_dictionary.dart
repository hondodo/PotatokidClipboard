import 'dart:convert';

import 'package:pscreen_home/features/home/domain/models/card_layout.dart';
import 'package:pscreen_home/features/home/domain/models/virtual_device.dart';

/// 设备类型字典（home 端与 ESP 端共用的「规则源」在服务端）。
///
/// 背景：home 端原来靠 entity_id 后缀猜设备类型，`_status_p_2_2` 同时被
/// 洗衣机 / 空气炸锅 / 净水器使用，改一类规则就串到另一类。现在服务端
/// `pscreen_server/server/deviceTypes.js` 是唯一真源：admin 里每台设备显式
/// 声明类型，服务端经公开接口 `/api/device/device-types` 下发「类型规则 +
/// 设备分类映射」。本模型：
///  - 内置一份 fallback（与服务端默认规则一致），服务端不可达时用；
///  - 提供 [resolveExplicitType] 做显式类型判定，供 Summary 择机消歧；
///  - 提供 [displayLabel] / [step] 供详情页大字标签与步长统一取值。
///
/// 注意：home 仍直连 HA WebSocket 取实时状态（令牌在客户端），这里只替换
/// 「某类设备的主状态取哪个属性 / 怎么拼文案 / 大字标签 / 步长」这类语义规则，
/// 不改变取数通道，实时性不降级。

/// 判定条件（字段 + 操作符 + 值），与服务端 deviceTypes.js 的 cond 对齐。
/// 支持 domain / entity_id / name / state / attr.xxx / device.model|name|manufacturer。
class DeviceRuleCondition {
  const DeviceRuleCondition({
    required this.field,
    required this.op,
    required this.value,
  });

  final String field;
  final String op;
  final String value;

  factory DeviceRuleCondition.fromJson(Map<String, dynamic> json) {
    return DeviceRuleCondition(
      field: '${json['field'] ?? ''}',
      op: '${json['op'] ?? 'eq'}',
      value: '${json['value'] ?? ''}',
    );
  }

  /// 从一条实体记录取值。entity 至少含 id/domain/name/state/attrs/device。
  Object? _actual(Map<String, dynamic> entity) {
    if (field.startsWith('attr.')) {
      final dynamic attrs = entity['attrs'];
      final String k = field.substring(5);
      return attrs is Map ? attrs[k] : null;
    }
    if (field.startsWith('device.')) {
      final dynamic dev = entity['device'];
      final String k = field.substring(7);
      return dev is Map ? dev[k] : null;
    }
    return entity[field == 'entity_id' ? 'id' : field];
  }

  bool matches(Map<String, dynamic> entity) {
    final Object? actual = _actual(entity);
    if (op == 'exists') return actual != null && '$actual'.isNotEmpty;
    if (actual == null) return false;
    final String a = '$actual';
    final String v = value;
    switch (op) {
      case 'eq':
        return a == v;
      case 'neq':
        return a != v;
      case 'contains':
        if (actual is List) return actual.map((dynamic e) => '$e').join('|').contains(v);
        return a.contains(v);
      case 'not_contains':
        return !a.contains(v);
      case 'startsWith':
        // 与服务端一致：忽略 button. / switch. 域前缀。
        final int dot = a.indexOf('.');
        final String bare = dot >= 0 ? a.substring(dot + 1) : a;
        return a.startsWith(v) || bare.startsWith(v);
      case 'not_startsWith':
        final int dot = a.indexOf('.');
        final String bare = dot >= 0 ? a.substring(dot + 1) : a;
        return !a.startsWith(v) && !bare.startsWith(v);
      case 'gt':
        return (num.tryParse(a) ?? double.nan) > (num.tryParse(v) ?? double.infinity);
      case 'lt':
        return (num.tryParse(a) ?? double.nan) < (num.tryParse(v) ?? double.negativeInfinity);
      default:
        return false;
    }
  }
}

/// 一条判定规则：条件之间 AND，条件可由同一设备下不同实体满足。
class DeviceRule {
  const DeviceRule({
    required this.id,
    required this.name,
    required this.enabled,
    required this.conds,
  });

  final String id;
  final String name;
  final bool enabled;
  final List<DeviceRuleCondition> conds;

  factory DeviceRule.fromJson(Map<String, dynamic> json) {
    final dynamic raw = json['conds'];
    final List<DeviceRuleCondition> conds = <DeviceRuleCondition>[];
    if (raw is List) {
      for (final dynamic c in raw) {
        if (c is Map) {
          conds.add(DeviceRuleCondition.fromJson(
              c.map((dynamic k, dynamic v) => MapEntry<String, dynamic>('$k', v))));
        }
      }
    }
    return DeviceRule(
      id: '${json['id'] ?? ''}',
      name: '${json['name'] ?? ''}',
      enabled: json['enabled'] != false,
      conds: conds,
    );
  }

  bool matches(List<Map<String, dynamic>> entities) {
    if (!enabled || conds.isEmpty) return false;
    return conds.every((DeviceRuleCondition c) => entities.any(c.matches));
  }

  int get specificity => conds.length;
}

/// 通用卡片上的一个按钮（文案 + 动作 kind）。
class DeviceCardButton {
  const DeviceCardButton({required this.label, required this.action});
  final String label;
  final String action;

  factory DeviceCardButton.fromJson(Map<String, dynamic> json) {
    return DeviceCardButton(
      label: '${json['label'] ?? '按钮'}',
      action: '${json['action'] ?? 'toggle'}',
    );
  }
}

/// 通用卡片配置：字段与服务端 card 对齐。
class DeviceCardConfig {
  const DeviceCardConfig({
    this.label = '当前值',
    this.mainAttr = 'state',
    this.mainFmt = '{v}',
    this.subTpl = '{state}',
    this.icon = '✦',
    this.color = '#4dd4ac',
    // 卡片容器背景：留空沿用主题色；可由后台 card.bg / card.disabledBg 覆盖。
    this.bg = '',
    this.disabledBg = '',
    // 休眠型设备（门锁等）的宽限秒数：HA 报 unavailable 时，距最后一次
    // 上报未超过该值按「休眠」渲染（不灰），超过则判「离线」（灰 + 显示离线）。
    // 0 = 不启用，休眠即离线。只影响视觉；控制下发仍按真实可用性拦截。
    this.sleepGraceSeconds = 0,
    this.mainEntity = '',
    this.buttons = const <DeviceCardButton>[],
    this.genericEnabled = false,
    this.layout,
    this.span = const CardSpan(),
  });

  final String label;
  final String mainAttr;
  final String mainFmt;
  final String subTpl;
  final String icon;
  final String color;
  /// 卡片正常背景（空串 = 主题 surfaceContainerHighest）。
  final String bg;
  /// 设备不可用 / 断线时的卡片背景（空串 = 主题 surfaceContainerLowest）。
  final String disabledBg;
  /// 休眠宽限秒数（card 层单字段，0 = 关闭）。组内实体全部 unavailable 时：
  /// 距最后一次上报（lastKnownAt，无则用 firstObservedAt）<= 该值 → 休眠，
  /// 视觉按可用态渲染；> 该值 → 离线，按故障态渲染并显示「离线」。
  /// 只影响视觉，不下发任何控制；按钮依旧由真实 available 决定是否可点。
  final int sleepGraceSeconds;
  final String mainEntity;
  final List<DeviceCardButton> buttons;
  final bool genericEnabled;

  /// 服务端下发的 JSON 布局树。为 null 时渲染器按类型生成默认布局。
  final CardLayoutNode? layout;

  /// 卡片跨格尺寸（1~4）。
  final CardSpan span;

  factory DeviceCardConfig.fromJson(Map<String, dynamic> json) {
    final dynamic rawBtns = json['buttons'];
    final List<DeviceCardButton> buttons = <DeviceCardButton>[];
    if (rawBtns is List) {
      for (final dynamic b in rawBtns) {
        if (b is Map) {
          buttons.add(DeviceCardButton.fromJson(
              b.map((dynamic k, dynamic v) => MapEntry<String, dynamic>('$k', v))));
        }
      }
    }
    final dynamic rawLayout = json['layout'];
    return DeviceCardConfig(
      label: '${json['label'] ?? '当前值'}',
      mainAttr: '${json['mainAttr'] ?? 'state'}',
      mainFmt: '${json['mainFmt'] ?? '{v}'}',
      subTpl: '${json['subTpl'] ?? '{state}'}',
      icon: '${json['icon'] ?? '✦'}',
      color: '${json['color'] ?? '#4dd4ac'}',
      bg: '${json['bg'] ?? ''}',
      disabledBg: '${json['disabledBg'] ?? ''}',
      sleepGraceSeconds: json['sleepGraceSeconds'] is num
          ? (json['sleepGraceSeconds'] as num).round().clamp(0, 2592000)
          : 0,
      mainEntity: '${json['mainEntity'] ?? ''}',
      buttons: buttons,
      genericEnabled: json['genericEnabled'] == true,
      layout: rawLayout is Map
          ? CardLayoutNode.fromJson(
              rawLayout.map((dynamic k, dynamic v) => MapEntry<String, dynamic>('$k', v)))
          : null,
      span: json['span'] is Map
          ? CardSpan.fromJson(
              (json['span'] as Map).map((dynamic k, dynamic v) => MapEntry<String, dynamic>('$k', v)))
          : const CardSpan(),
    );
  }
}

/// 动作封装：后台在「设备判定规则」页按类型配置，随类型字典下发。
/// 卡片 onClick 写 `wrapper@<id>` 时，home 用本条定义的 feature 在当前设备实体组
/// 内定位实体，再翻译成现有 onClick 白名单通道，不新造动作通道。
class DeviceWrapper {
  const DeviceWrapper({
    required this.id,
    required this.name,
    required this.classType,
    required this.feature,
    required this.op,
    this.param = '',
    this.domain = '',
    this.enabled = true,
  });

  factory DeviceWrapper.fromJson(Map<String, dynamic> json) {
    return DeviceWrapper(
      id: '${json['id'] ?? ''}',
      name: '${json['name'] ?? json['id'] ?? ''}',
      classType: '${json['class'] ?? 'state'}',
      feature: '${json['feature'] ?? ''}',
      op: '${json['op'] ?? 'state'}',
      param: '${json['param'] ?? ''}',
      domain: '${json['domain'] ?? ''}',
      enabled: json['enabled'] != false,
    );
  }

  final String id;
  final String name;
  final String classType;
  final String feature;
  final String op;
  final String param;
  final String domain;
  final bool enabled;
}

/// 单条类型规则。字段与服务端 DICT_DEFAULTS 一致，另含判定规则与卡片配置。
class DeviceTypeRule {
  const DeviceTypeRule({
    required this.key,
    required this.label,
    this.mainAttr = 'state',
    this.mainFmt = '{v}',
    this.subTpl = '{s1} · {s2}',
    this.step = '1',
    this.homeLabel = '当前状态',
    this.icon = '✦',
    this.color = '#4dd4ac',
    this.priority = 5,
    this.rules = const <DeviceRule>[],
    this.card,
    this.wrappers = const <DeviceWrapper>[],
  });

  final String key;
  final String label;
  final String mainAttr;
  final String mainFmt;
  final String subTpl;
  final String step;
  final String homeLabel;
  final String icon;
  final String color;
  final int priority;
  final List<DeviceRule> rules;
  final DeviceCardConfig? card;
  final List<DeviceWrapper> wrappers;

  factory DeviceTypeRule.fromJson(Map<String, dynamic> json) {
    final String key = '${json['key'] ?? ''}';
    final dynamic raw = json['dict'];
    final Map<String, dynamic> dict = raw is Map
        ? raw.map((dynamic k, dynamic v) => MapEntry<String, dynamic>('$k', v))
        : <String, dynamic>{};
    final List<DeviceRule> rules = <DeviceRule>[];
    final dynamic rawRules = json['rules'];
    if (rawRules is List) {
      for (final dynamic r in rawRules) {
        if (r is Map) {
          rules.add(DeviceRule.fromJson(
              r.map((dynamic k, dynamic v) => MapEntry<String, dynamic>('$k', v))));
        }
      }
    }
    final List<DeviceWrapper> wrappers = <DeviceWrapper>[];
    final dynamic rawWrappers = json['wrappers'];
    if (rawWrappers is List) {
      for (final dynamic w in rawWrappers) {
        if (w is Map) {
          wrappers.add(DeviceWrapper.fromJson(
              w.map((dynamic k, dynamic v) => MapEntry<String, dynamic>('$k', v))));
        }
      }
    }
    final dynamic rawCard = json['card'];
    return DeviceTypeRule(
      key: key,
      label: '${json['label'] ?? key}',
      mainAttr: '${dict['mainAttr'] ?? 'state'}',
      mainFmt: '${dict['mainFmt'] ?? '{v}'}',
      subTpl: '${dict['subTpl'] ?? '{s1} · {s2}'}',
      step: '${dict['step'] ?? '1'}',
      homeLabel: '${dict['homeLabel'] ?? '当前状态'}',
      icon: '${json['icon'] ?? '✦'}',
      color: '${json['color'] ?? '#4dd4ac'}',
      priority: int.tryParse('${json['priority'] ?? 5}') ?? 5,
      rules: rules,
      card: rawCard is Map
          ? DeviceCardConfig.fromJson(
              rawCard.map((dynamic k, dynamic v) => MapEntry<String, dynamic>('$k', v)))
          : null,
      wrappers: wrappers,
    );
  }

  /// 把主状态值套进格式模板（{v} 替换为实际值）。
  String formatMain(String value) => mainFmt.replaceAll('{v}', value);

  /// 该类型是否命中给定实体集合（本地兜底判定，规则 OR）。
  DeviceRule? firstMatchingRule(List<Map<String, dynamic>> entities) {
    for (final DeviceRule r in rules) {
      if (r.matches(entities)) return r;
    }
    return null;
  }
}

/// 内置 fallback：与服务端 DICT_DEFAULTS / DICT_DETAIL 的最小子集一致。
/// 只在服务端字典尚未拉到时使用；拉到后整体覆盖。
class DeviceTypeDictionary {
  DeviceTypeDictionary({
    Map<String, DeviceTypeRule>? rules,
    Map<String, String>? classification,
    Map<String, String>? autoClassification,
    Map<String, String>? manualClassification,
    Set<String>? genericCardTypes,
    Map<String, bool>? deviceVisibility,
    List<VirtualDevice>? virtualDevices,
  })  : _rules = rules ?? _fallbackRules(),
        _classification = classification ?? const <String, String>{},
        _autoClassification = autoClassification ?? const <String, String>{},
        _manualClassification = manualClassification ?? const <String, String>{},
        _genericCardTypes = genericCardTypes ?? const <String>{},
        _deviceVisibility = deviceVisibility ?? const <String, bool>{},
        _virtualDevices = virtualDevices ?? const <VirtualDevice>[];

  final Map<String, DeviceTypeRule> _rules;
  final Map<String, String> _classification;

  /// 服务端按规则自动判定的结果（device_id → 类型 key）。
  final Map<String, String> _autoClassification;

  /// admin 手动指定的分类，优先级高于自动判定。
  final Map<String, String> _manualClassification;

  /// 灰度：已开启通用卡片渲染的类型 key。
  final Set<String> _genericCardTypes;

  /// HA 设备「是否显示到中控屏」显式配置（device_id → bool）。
  /// 仅在后台显式设置过的设备才会出现在这个 map 里；未出现的设备保持现状。
  final Map<String, bool> _deviceVisibility;

  /// 服务端下发的自有设备虚拟实体（TV端 / ESP32-S3 / ESP32-C6）。
  /// HomeBloc 把它们注入首页 registry + states，按 placement 分组显示。
  final List<VirtualDevice> _virtualDevices;

  List<VirtualDevice> get virtualDevices => _virtualDevices;

  /// 设备在后台被显式设为「隐藏」。未配置（null）返回 false——保持现状，平滑过渡。
  bool isDeviceHidden(String deviceId) => _deviceVisibility[deviceId] == false;

  /// 当前生效字典（由 DeviceTypeStore 在 refresh 成功后设置）。
  /// 各 Summary 的 tryBuild 用它做显式类型消歧：admin 已声明类型的设备，
  /// 不再让靠后缀猜的另一类 Summary 误认领。默认 fallback，网络无关。
  static DeviceTypeDictionary active = DeviceTypeDictionary();

  DeviceTypeRule? rule(String key) => _rules[key];

  /// admin 显式分类映射：HA device_id → deviceType。空表示未分类。
  String? explicitTypeOf(String deviceId) => _classification[deviceId];

  /// 取某设备所属类型的动作封装定义（卡片 onClick 的 `wrapper@<id>` 用）。
  DeviceWrapper? wrapperOf(String deviceId, String wrapperId) {
    final String? key = classifiedTypeOf(deviceId) ?? explicitTypeOf(deviceId);
    if (key == null || key.isEmpty) return null;
    final DeviceTypeRule? rule = _rules[key];
    if (rule == null) return null;
    for (final DeviceWrapper w in rule.wrappers) {
      if (w.id == wrapperId && w.enabled) return w;
    }
    return null;
  }

  /// 显式消歧守卫：设备已被 admin 声明为别的类型时返回 true，
  /// 对应 Summary 的 tryBuild 应据此跳过该设备（根治后缀串类）。
  /// 未声明（null）或声明为自己类型时返回 false，保留原有后缀逻辑。
  bool isExplicitlyOtherType(String deviceId, String myTypeKey) {
    final String? explicit = explicitTypeOf(deviceId);
    return explicit != null && explicit.isNotEmpty && explicit != myTypeKey;
  }

  /// 服务端判定的类型（手动 > 自动）。供通用卡片与详情页按配置渲染。
  String? classifiedTypeOf(String deviceId) =>
      _manualClassification[deviceId] ?? _autoClassification[deviceId];

  /// 灰度开关：该类型是否已开启通用卡片。未开启时继续用 13 个专用 Summary。
  bool useGenericCard(String typeKey) => _genericCardTypes.contains(typeKey);

  /// 本地兜底判定（服务端不可达时）：规则 OR、具体度优先、再按优先级。
  /// entities 为一组实体记录（id/domain/name/state/attrs/device）。
  String? classifyLocally(List<Map<String, dynamic>> entities) {
    String? bestKey;
    int bestSpecificity = -1;
    int bestPriority = -1;
    _rules.forEach((String key, DeviceTypeRule rule) {
      final DeviceRule? hit = rule.firstMatchingRule(entities);
      if (hit == null) return;
      final int specificity = hit.specificity;
      final int priority = rule.priority;
      if (specificity > bestSpecificity
          || (specificity == bestSpecificity && priority > bestPriority)) {
        bestKey = key;
        bestSpecificity = specificity;
        bestPriority = priority;
      }
    });
    return bestKey;
  }

  /// 详情页大字标签：优先取字典 homeLabel，缺失回退给定默认。
  String displayLabel(String key, {String fallback = '当前状态'}) =>
      _rules[key]?.homeLabel ?? fallback;

  /// 步长（如 0.5 / 1 / 25）：优先取字典 step，非数值返回 null。
  num? step(String key) {
    final String raw = _rules[key]?.step ?? '';
    return num.tryParse(raw);
  }

  /// 把某状态值按该类型的显示格式渲染（如 42.5 → 42.5°C）。
  String formatMain(String key, String value, {String fallback = '{v}'}) {
    final DeviceTypeRule? r = _rules[key];
    if (r == null) return fallback.replaceAll('{v}', value);
    return r.formatMain(value);
  }

  /// 从 `/api/device/device-types` 响应解析。返回新实例，失败抛 FormatException。
  factory DeviceTypeDictionary.fromApiJson(Map<String, dynamic> data) {
    final dynamic rawTypes = data['types'];
    final Map<String, DeviceTypeRule> rules = <String, DeviceTypeRule>{};
    if (rawTypes is List) {
      for (final dynamic item in rawTypes) {
        if (item is Map) {
          final Map<String, dynamic> m =
              item.map((dynamic k, dynamic v) => MapEntry<String, dynamic>('$k', v));
          final String key = '${m['key'] ?? ''}';
          if (key.isNotEmpty) rules[key] = DeviceTypeRule.fromJson(m);
        }
      }
    }
    final dynamic rawClass = data['classification'];
    final Map<String, String> classification = <String, String>{};
    if (rawClass is Map) {
      rawClass.forEach((dynamic k, dynamic v) {
        if (k is String && v is String && v.isNotEmpty) classification[k] = v;
      });
    }
    Map<String, String> parseMap(String key) {
      final Map<String, String> out = <String, String>{};
      final dynamic raw = data[key];
      if (raw is Map) {
        raw.forEach((dynamic k, dynamic v) {
          if (k is String && v is String && v.isNotEmpty) out[k] = v;
        });
      }
      return out;
    }

    final Set<String> generic = <String>{};
    final dynamic rawGeneric = data['genericCardTypes'];
    if (rawGeneric is List) {
      for (final dynamic g in rawGeneric) {
        if (g is String && g.isNotEmpty) generic.add(g);
      }
    }
    final Map<String, bool> visibility = <String, bool>{};
    final dynamic rawVis = data['deviceVisibility'];
    if (rawVis is Map) {
      rawVis.forEach((dynamic k, dynamic v) {
        if (k is String) {
          if (v is bool) {
            visibility[k] = v;
          } else if (v is String) {
            // 兼容 "true"/"false" 字符串
            visibility[k] = v.toLowerCase() == 'true';
          }
        }
      });
    }
    final List<VirtualDevice> virtuals = <VirtualDevice>[];
    final dynamic rawVirtual = data['virtualDevices'];
    if (rawVirtual is List) {
      for (final dynamic item in rawVirtual) {
        if (item is Map) {
          virtuals.add(VirtualDevice.fromJson(item.map(
            (dynamic k, dynamic v) => MapEntry<String, dynamic>('$k', v),
          )));
        }
      }
    }

    return DeviceTypeDictionary(
      rules: rules,
      classification: classification,
      autoClassification: parseMap('autoClassification'),
      manualClassification: parseMap('manualClassification'),
      genericCardTypes: generic,
      deviceVisibility: visibility,
      virtualDevices: virtuals,
    );
  }

  /// 解析 {"code":0,"data":{...}} 包装。
  factory DeviceTypeDictionary.fromEnvelope(String body) {
    final dynamic decoded = jsonDecode(body);
    if (decoded is! Map) throw const FormatException('字典响应不是对象');
    final dynamic data = decoded['data'];
    if (data is! Map) throw const FormatException('字典响应缺 data');
    return DeviceTypeDictionary.fromApiJson(
        data.map((dynamic k, dynamic v) => MapEntry<String, dynamic>('$k', v)));
  }

  static Map<String, DeviceTypeRule> _fallbackRules() {
    // 只列 home 端需要展示格式 / 标签 / 步长的常见类型；其余走通用默认。
    const Map<String, List<String>> seed = <String, List<String>>{
      // key, homeLabel, mainFmt, step
      'water_heater': <String>['当前水温', '{v}°C', '0.5'],
      'kettle': <String>['当前温度', '{v}°C', '1'],
      'fan': <String>['当前风速', '风速 {v}%', '25'],
      'climate': <String>['当前室温', '{v}°C', '0.5'],
      'light': <String>['灯光状态', '{v}', '10'],
      'air_fryer': <String>['工作状态', '{v}', '5'],
      'washer': <String>['运行状态', '{v}', '1'],
      'fridge': <String>['冷藏温度', '{v}°C', '1'],
      'rice_cooker': <String>['工作状态', '{v}', '1'],
      'socket': <String>['开关状态', '{v}', '1'],
      'ac_socket': <String>['设定温度', '{v}°C', '0.5'],
      'purifier': <String>['运行状态', '{v}', '1'],
      'range_hood': <String>['运行状态', '{v}', '1'],
      'projector': <String>['播放状态', '{v}', '1'],
      'lock': <String>['门锁状态', '{v}', '1'],
      'fan_light': <String>['风扇灯状态', '{v}', '10'],
      'smart_speaker': <String>['播放状态', '{v}', '—'],
      'water_leak': <String>['水浸状态', '{v}', '—'],
      'camera': <String>['监控状态', '{v}', '—'],
      'tv_box': <String>['播放状态', '{v}', '—'],
      'router': <String>['运行状态', '{v}', '—'],
      'router_lite': <String>['路由器', '{v}', '—'],
      'aroma_diffuser': <String>['当前值', '{v}', '—'],
      'multi_gateway': <String>['当前值', '{v}', '—'],
      'wireless_switch_1': <String>['开关状态', '{v}', '—'],
      'wireless_switch_2': <String>['已开启路数', '开启 {v}', '—'],
      'wireless_switch_3': <String>['已开启路数', '开启 {v}', '—'],
      'home_climate': <String>['室内温度', '{v}°C', '1'],
    };
    final Map<String, DeviceTypeRule> out = <String, DeviceTypeRule>{};
    seed.forEach((String key, List<String> v) {
      out[key] = DeviceTypeRule(
          key: key, label: key, homeLabel: v[0], mainFmt: v[1], step: v[2]);
    });
    return out;
  }
}
