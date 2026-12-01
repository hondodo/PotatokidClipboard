/// Home Assistant 实体状态（light.xxx / switch.xxx …）。
///
/// 对应 `get_states` 返回项，也是 `state_changed` 事件里 `new_state` 的结构。
/// 不可变，通过 copyWith 更新；由 data 层反序列化（fromJson），domain 与
/// presentation 统一使用本模型。
///
/// 注：按 AGENT.md 约定复杂模型应使用 freezed 生成，但当前 freezed 3.2.5
/// 在 Dart 3.13 下对「含集合字段的模型」会生成非法的 `final` 构造参数，
/// 故暂按 potatokid_screen 的 weather_models 风格手写，待升级 freezed 后恢复。
class HaEntityStateModel {
  const HaEntityStateModel({
    required this.entityId,
    required this.state,
    required this.attributes,
    this.lastChanged,
    this.lastUpdated,
    this.lastKnownState,
    this.lastKnownAttributes,
    this.lastKnownAt,
    this.firstObservedAt,
  });

  factory HaEntityStateModel.fromJson(Map<String, dynamic> json) {
    final Object? rawId = json['entity_id'];
    if (rawId is! String || rawId.isEmpty) {
      throw FormatException('实体状态缺少 entity_id：$json');
    }
    final dynamic rawState = json['state'];
    final dynamic rawAttributes = json['attributes'];
    return HaEntityStateModel(
      entityId: rawId,
      state: rawState is String ? rawState : '$rawState',
      attributes: rawAttributes is Map
          ? Map<String, dynamic>.from(rawAttributes)
          : const <String, dynamic>{},
      lastChanged: _parseTime(json['last_changed']),
      lastUpdated: _parseTime(json['last_updated']),
      lastKnownState: json['lastKnownState'] is String
          ? json['lastKnownState'] as String
          : null,
      lastKnownAttributes: json['lastKnownAttributes'] is Map
          ? Map<String, dynamic>.from(json['lastKnownAttributes'] as Map)
          : null,
      lastKnownAt: _parseTime(json['lastKnownAt']),
      firstObservedAt: _parseTime(json['firstObservedAt']),
    );
  }

  /// 序列化为 HA `get_states` 同构 JSON，供本地快照持久化。
  Map<String, dynamic> toJson() => <String, dynamic>{
    'entity_id': entityId,
    'state': state,
    'attributes': attributes,
    if (lastChanged != null)
      'last_changed': lastChanged!.toUtc().toIso8601String(),
    if (lastUpdated != null)
      'last_updated': lastUpdated!.toUtc().toIso8601String(),
    // 休眠设备（门锁等）最后一次可用值：随快照落盘，冷启动仍可展示。
    if (lastKnownState != null) 'lastKnownState': lastKnownState,
    if (lastKnownAttributes != null)
      'lastKnownAttributes': lastKnownAttributes,
    if (lastKnownAt != null)
      'lastKnownAt': lastKnownAt!.toUtc().toIso8601String(),
    if (firstObservedAt != null)
      'firstObservedAt': firstObservedAt!.toUtc().toIso8601String(),
  };

  /// 支持控制（开关 / 参数）的实体域
  static const Set<String> switchableDomains = <String>{
    'light',
    'switch',
    'climate',
    'water_heater',
    'fan',
  };

  /// 动作类实体域：执行一次性动作（按一下），无开关态，暂不支持交互
  static const Set<String> actionDomains = <String>{
    'button',
    'event',
    'notify',
    'script',
    'tts',
    'conversation',
    'todo',
    'update',
    'automation',
    'scene',
    'remote',
  };

  /// 实体 id，如 light.bedroom_light
  final String entityId;

  /// 实体状态值，如 on / off / unavailable
  final String state;

  /// 实体属性（含 friendly_name、brightness 等）
  final Map<String, dynamic> attributes;

  /// 状态最后变更时间（进入 unavailable 的时刻）
  final DateTime? lastChanged;

  /// 状态最后更新时间（含属性变化，不能用来算离线时长）
  final DateTime? lastUpdated;

  /// 最后一次可用时的 state。
  ///
  /// 门锁等设备休眠后 HA 把 state 置为 unavailable，但设备真实状态
  /// （已上锁 / 电量）停留在休眠前那一帧。App 收到可用值时把它记下来，
  /// 休眠后卡片用 `{last:<后缀>}` 展示这段值，而不是干巴巴的 unavailable。
  /// 随快照落盘，冷启动仍可显示；仅用于展示，不参与可控性判断。
  final String? lastKnownState;

  /// 最后一次可用时的 attributes（用于 `{last:<后缀>.<属性>}`）。
  final Map<String, dynamic>? lastKnownAttributes;

  /// 写入 lastKnown 的时刻（本地时间），配合 `|ago` 显示「上次上报 N 分钟前」。
  final DateTime? lastKnownAt;

  /// 本实体首次被 App 观察到的时刻（本地时间）。
  ///
  /// 用于「启动后正好休眠、从无上报记录」的场景：此时 [lastKnownAt] 为空，
  /// 若直接用 0 算差值会立刻判离线。改为从首次观察起等满一个宽限周期，
  /// 才算真的离线。随快照持久化，重启后仍沿用第一次观察时间。
  final DateTime? firstObservedAt;

  /// 取展示用的最后已知 state：优先快照里存下来的值，
  /// 没有时若当前仍可用则退化为当前 state。
  String? get displayLastState {
    final String? saved = lastKnownState;
    if (saved != null && saved.isNotEmpty) return saved;
    return isAvailable ? state : null;
  }

  /// 取展示用的最后已知属性值。
  Object? displayLastAttribute(String key) {
    final Object? saved = lastKnownAttributes?[key];
    if (saved != null) return saved;
    return isAvailable ? attributes[key] : null;
  }

  /// 实体域（entity_id 的前缀，如 light）
  String get domain => entityId.split('.').first;

  /// 显示名：优先 friendly_name，其次 entity_id 去掉域前缀
  String get displayName {
    final Object? name = attributes['friendly_name'];
    if (name is String && name.isNotEmpty) return name;
    return entityId.split('.').skip(1).join('.');
  }

  /// 去掉指定前缀后的显示名。
  ///
  /// 详情页标题已展示设备名，列表项再拼一次会重复；传入设备名即可裁剪
  /// friendly_name 的前缀。不匹配或裁完为空时原样返回。
  String displayNameWithout(String prefix) {
    final String name = displayName.trim();
    if (prefix.isEmpty || !name.startsWith(prefix)) return name;
    final String trimmed = name.substring(prefix.length).trim();
    return trimmed.isEmpty ? name : trimmed;
  }

  /// 返回裁剪掉设备名前缀的副本（同步 friendly_name）。
  HaEntityStateModel withoutDeviceName(String deviceName) {
    final String stripped = displayNameWithout(deviceName);
    if (stripped == displayName) return this;
    return copyWith(
      attributes: <String, dynamic>{...attributes, 'friendly_name': stripped},
    );
  }

  /// 是否为开（climate / water_heater 的状态是模式，off 以外均视为开启）
  bool get isOn {
    if (!isAvailable) return false;
    if (domain == 'climate' || domain == 'water_heater') {
      return state != 'off';
    }
    return state == 'on';
  }

  /// 设备是否在线可用（unavailable / unknown 均不可控）
  bool get isAvailable => state != 'unavailable' && state != 'unknown';

  /// 是否为快捷控件可控实体
  bool get isSwitchable => isAvailable && switchableDomains.contains(domain);

  /// 是否不可用（unavailable / unknown）
  bool get isUnavailable => !isAvailable;

  /// 已不可用多久；在线、无时间戳或时间在未来时为 null
  Duration? unavailableFor(DateTime now) {
    final DateTime? since = lastChanged;
    if (!isUnavailable || since == null) return null;
    final Duration duration = now.difference(since);
    return duration.isNegative ? null : duration;
  }

  /// 是否为动作类实体（无开关态，仅展示不交互）
  bool get isAction => actionDomains.contains(domain);

  /// 是否为媒体播放器实体（音箱 / 电视盒子）。
  /// 不加进 switchableDomains——那会让所有 media_player 走 homeassistant.toggle，
  /// 影响面过大；媒体控制统一走 media@ 通道。
  bool get isMediaPlayer => domain == 'media_player';

  /// 媒体音量（0~1）。HA 以 volume_level 属性上报，缺失时返回 null。
  double? get volumeLevel {
    final Object? raw = attributes['volume_level'];
    if (raw is num) return raw.toDouble();
    return double.tryParse('$raw');
  }

  /// 播放静音状态。HA 以 is_volume_muted 属性上报。
  bool get isMediaMuted => attributes['is_volume_muted'] == true;

  /// 数据值 label：数据类实体的展示文案（如 `24.5 °C`、`开`、`55%`）。
  ///
  /// 拼接 state 与单位属性；on/off 中文化（binary_sensor 等）。
  String get valueLabel {
    final String unit = attributes['unit_of_measurement']?.toString() ?? '';
    final String text = switch (state) {
      'on' => '开',
      'off' => '关',
      _ => state,
    };
    return unit.isEmpty ? text : '$text $unit';
  }

  /// 是否为灯光实体
  bool get isLight => domain == 'light';

  /// 是否为空调 / 温控实体
  bool get isClimate => domain == 'climate';

  /// 是否为热水器实体
  bool get isWaterHeater => domain == 'water_heater';

  /// 是否为风扇实体
  bool get isFan => domain == 'fan';

  /// 风扇预设模式（如 直吹风 / 睡眠风）
  List<String> get presetModes => _asStrings(attributes['preset_modes']);

  /// 当前预设模式
  String? get presetMode {
    final Object? value = attributes['preset_mode'];
    return value is String && value.isNotEmpty ? value : null;
  }

  /// 风扇档位百分比（0-100）
  int? get fanPercentage => _asInt(attributes['percentage']);

  /// 是否正在左右摆风
  bool get isOscillating => attributes['oscillating'] == true;

  /// 热水器可选模式（operation_list）
  List<String> get operationModes => _asStrings(attributes['operation_list']);

  /// 热水器当前模式（water_heater 的 state 即 operation_mode）
  String get operationMode => state;

  /// select 实体的可选项（HA 通用 options 属性）
  List<String> get options => _asStrings(attributes['options']);

  /// number 实体的数值（state 本质是字符串）
  double? get numericState => double.tryParse(state);

  // ---------------------------------------------------------------- 灯光参数

  /// 当前亮度原始值（0-255，HA light 规范）
  int? get brightnessValue => _asInt(attributes['brightness']);

  /// 当前亮度百分比（0-100），关闭 / 不支持时为 null
  int? get brightnessPercent {
    final int? value = brightnessValue;
    if (value == null) return null;
    return (value / 255 * 100).round();
  }

  /// 支持的调光模式（onoff / brightness / color_temp / hs / rgb / xy …）
  List<String> get supportedColorModes =>
      _asStrings(attributes['supported_color_modes']);

  /// 是否支持调亮度（非纯开关灯）
  bool get supportsBrightness =>
      isLight && supportedColorModes.any((String m) => m != 'onoff');

  /// 是否支持色温调节（且拿到色温范围）
  bool get supportsColorTemperature =>
      isLight &&
      supportedColorModes.contains('color_temp') &&
      minColorTempKelvin != null &&
      maxColorTempKelvin != null;

  int? get minColorTempKelvin => _asInt(attributes['min_color_temp_kelvin']);
  int? get maxColorTempKelvin => _asInt(attributes['max_color_temp_kelvin']);
  int? get colorTempKelvin => _asInt(attributes['color_temp_kelvin']);

  /// 灯光效果（情景模式）列表，如 明亮模式 / 电视模式
  List<String> get effectList => _asStrings(attributes['effect_list']);

  /// 当前灯光效果，未启用时为 null
  String? get effect {
    final Object? value = attributes['effect'];
    return value is String && value.isNotEmpty ? value : null;
  }

  /// 是否支持灯光效果
  bool get supportsEffect => isLight && effectList.isNotEmpty;

  // ---------------------------------------------------------------- 空调参数

  /// 当前环境温度
  double? get currentTemperature =>
      _asDouble(attributes['current_temperature']);

  /// 目标温度（HA climate 的 temperature 属性）
  double? get targetTemperature => _asDouble(attributes['temperature']);

  /// 温度步进（0.5 / 1.0）
  double get targetTempStep => _asDouble(attributes['target_temp_step']) ?? 0.5;

  /// 可设定最低温度
  double get minTargetTemperature => _asDouble(attributes['min_temp']) ?? 16;

  /// 可设定最高温度
  double get maxTargetTemperature => _asDouble(attributes['max_temp']) ?? 30;

  /// 当前湿度（%）
  int? get currentHumidity => _asInt(attributes['current_humidity']);

  /// 支持的运行模式（cool / heat / dry / fan_only / auto / off）
  List<String> get hvacModes => _asStrings(attributes['hvac_modes']);

  /// 当前运行模式（climate 的 state 即 hvac 模式）
  String get hvacMode => state;

  /// 运行状态（cooling / heating / idle / off …）
  String? get hvacAction {
    final Object? value = attributes['hvac_action'];
    return value is String && value.isNotEmpty ? value : null;
  }

  /// 风速档位列表（如 自动 / 一档 … / Max档）
  List<String> get fanModes => _asStrings(attributes['fan_modes']);

  /// 当前风速档位
  String? get fanMode {
    final Object? value = attributes['fan_mode'];
    return value is String && value.isNotEmpty ? value : null;
  }

  /// 摆风模式列表（off / vertical …）
  List<String> get swingModes => _asStrings(attributes['swing_modes']);

  /// 当前摆风模式
  String? get swingMode {
    final Object? value = attributes['swing_mode'];
    return value is String && value.isNotEmpty ? value : null;
  }

  /// 温度单位（默认摄氏度）
  String get temperatureUnit {
    final Object? value = attributes['temperature_unit'];
    return value is String && value.isNotEmpty ? value : '°C';
  }

  /// 合并属性补丁（乐观更新用）
  HaEntityStateModel mergeAttributes(Map<String, dynamic> patch) =>
      copyWith(attributes: <String, dynamic>{...attributes, ...patch});

  HaEntityStateModel copyWith({
    String? entityId,
    String? state,
    Map<String, dynamic>? attributes,
    DateTime? lastChanged,
    DateTime? lastUpdated,
    String? lastKnownState,
    Map<String, dynamic>? lastKnownAttributes,
    DateTime? lastKnownAt,
    DateTime? firstObservedAt,
  }) {
    return HaEntityStateModel(
      entityId: entityId ?? this.entityId,
      state: state ?? this.state,
      attributes: attributes ?? this.attributes,
      lastChanged: lastChanged ?? this.lastChanged,
      lastUpdated: lastUpdated ?? this.lastUpdated,
      lastKnownState: lastKnownState ?? this.lastKnownState,
      lastKnownAttributes: lastKnownAttributes ?? this.lastKnownAttributes,
      lastKnownAt: lastKnownAt ?? this.lastKnownAt,
      firstObservedAt: firstObservedAt ?? this.firstObservedAt,
    );
  }

  @override
  bool operator ==(Object other) =>
      other is HaEntityStateModel &&
      other.entityId == entityId &&
      other.state == state &&
      _mapEquals(other.attributes, attributes);

  @override
  int get hashCode => Object.hash(entityId, state, attributes.length);

  @override
  String toString() => 'HaEntityStateModel($entityId, $state)';

  static DateTime? _parseTime(Object? value) {
    if (value is! String || value.isEmpty) return null;
    return DateTime.tryParse(value);
  }

  static int? _asInt(Object? value) {
    if (value is int) return value;
    if (value is num) return value.toInt();
    if (value is String) return int.tryParse(value);
    return null;
  }

  static double? _asDouble(Object? value) {
    if (value is num) return value.toDouble();
    if (value is String) return double.tryParse(value);
    return null;
  }

  static List<String> _asStrings(Object? value) {
    if (value is! List) return const <String>[];
    return value.whereType<String>().toList(growable: false);
  }

  static bool _mapEquals(Map<String, dynamic> a, Map<String, dynamic> b) {
    if (identical(a, b)) return true;
    if (a.length != b.length) return false;
    for (final MapEntry<String, dynamic> entry in a.entries) {
      if (!b.containsKey(entry.key) || b[entry.key] != entry.value) {
        return false;
      }
    }
    return true;
  }
}
