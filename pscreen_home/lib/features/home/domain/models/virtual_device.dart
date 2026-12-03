/// 服务端公开接口 `/api/device/device-types` 下发的自有设备虚拟实体。
///
/// TV端（machines.kind=tv）与 ESP32-S3/C6（machines.fwTarget）不是 HA 设备，
/// 不在 HA 注册表里，因此服务端把它们投影成虚拟实体下发。App 把这些实体
/// 连同虚拟 area/device 映射注入首页 registry + states，就能按 placement 的
/// 「家庭 房间」分组显示，并复用通用 JSON 卡片渲染器。
///
/// 家庭/房间来源：设备级 placement（与 HA area 完全隔离）；
/// 小米盒子是 HA 设备，只在 HA catalog 里出现，绝不进这里。
class VirtualDevice {
  const VirtualDevice({
    required this.entityId,
    required this.deviceId,
    required this.machineId,
    required this.group,
    required this.name,
    required this.typeKey,
    required this.home,
    required this.room,
    required this.state,
    this.attributes = const <String, dynamic>{},
    this.visible,
    this.lastSeen,
    this.sleepSec = 0,
    this.sleeping = false,
  });

  factory VirtualDevice.fromJson(Map<String, dynamic> json) {
    final dynamic rawAttrs = json['attributes'];
    final Map<String, dynamic> attrs = rawAttrs is Map
        ? Map<String, dynamic>.from(rawAttrs)
        : const <String, dynamic>{};
    final Object? rawLastSeen = json['lastSeen'] ?? attrs['lastSeen'];
    final int lastSeenMs = rawLastSeen is num
        ? rawLastSeen.toInt()
        : int.tryParse('$rawLastSeen') ?? 0;
    final Object? rawSleepSec = json['sleepSec'] ?? attrs['sleepSec'];
    final int sleepSec = rawSleepSec is num
        ? rawSleepSec.toInt()
        : int.tryParse('$rawSleepSec') ?? 0;
    final Object? rawSleeping = json['sleeping'] ?? attrs['sleeping'];
    return VirtualDevice(
      entityId: '${json['entityId'] ?? ''}',
      deviceId: '${json['deviceId'] ?? ''}',
      machineId: '${json['machineId'] ?? ''}',
      group: '${json['group'] ?? ''}',
      name: '${json['name'] ?? ''}',
      typeKey: '${json['typeKey'] ?? ''}',
      home: '${json['home'] ?? ''}',
      room: '${json['room'] ?? ''}',
      state: '${json['state'] ?? ''}',
      attributes: attrs,
      visible: json['visible'] is bool ? json['visible'] as bool : null,
      lastSeen: lastSeenMs > 0
          ? DateTime.fromMillisecondsSinceEpoch(lastSeenMs)
          : null,
      sleepSec: sleepSec,
      sleeping: rawSleeping is bool ? rawSleeping : '$rawSleeping' == 'true',
    );
  }

  /// 虚拟实体 id，如 `virtual.tv_terminal_47e8df5d0a7b7f90`。
  final String entityId;

  /// 虚拟设备 id（分组 key），如 `vdev_47e8df5d0a7b7f90`。
  final String deviceId;

  /// 服务端 machines.json 主键。命令中继按它寻址。
  final String machineId;

  /// 细分类：`tv_terminal` / `esp32_s3` / `esp32_c6`。
  final String group;

  final String name;

  /// 规则引擎判定的设备类型 key（可能为空——后台还没建对应分类）。
  final String typeKey;

  final String home;
  final String room;
  final String state;
  final Map<String, dynamic> attributes;

  /// 后台「显示到中控屏」三态：null=未配置（保持显示）。
  final bool? visible;

  /// 最后一次上报时刻（服务端 machines.lastSeen）。
  /// 注入实体后作为卡片休眠宽限的计时起点，避免从 App 首次观察时刻起算。
  final DateTime? lastSeen;

  /// 深睡从机自报的定时唤醒间隔（秒），0 表示不休眠。
  final int sleepSec;

  /// 服务端按「lastSeen + sleepSec + 10 分钟宽限」算出的休眠态。
  final bool sleeping;

  bool get isOnline => state == 'online';

  /// 注入首页 registry 的虚拟区域名（格式「家庭 房间」，HaArea 按首个空格拆家庭）。
  ///
  /// 家庭/房间是结构化字段，**绝不能拿设备名兜底再靠空格反解**：设备名如
  /// 「棠德 ESP32-S3」「ESP32-S3 小屏」含空格，会被拆成幽灵家庭与幽灵房间。
  /// - 有家庭：带上房间（无房间用占位），保证首空格前一定是真实家庭名；
  /// - 无家庭有房间：房间名本身不带空格时直接作房间；
  /// - 都为空：用不带空格的占位名，归入「未分配家庭」，只在「全部」下可见。
  String get areaName {
    final String h = home.trim();
    final String r = room.trim();
    if (h.isNotEmpty) return '$h${r.isNotEmpty ? ' $r' : ' 未分配房间'}';
    if (r.isNotEmpty) return r;
    return '未分配设备';
  }

  /// 虚拟区域 id：按归属（家庭+房间）分组，而不是按设备 id。
  /// 同一归属的设备共享一个 area，房间筛选栏只出现一个 chip（计数为该归属下的设备数），
  /// 避免未归属设备各自建同名 area 导致「未分配设备 1」重复一串。
  String get areaId => 'varea:$areaName';
}
