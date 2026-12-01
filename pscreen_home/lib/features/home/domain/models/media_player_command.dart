import 'ha_entity_state_model.dart';

/// media_player 命令解析结果：要下发的 HA 服务 + 乐观更新补丁。
///
/// 纯 Dart，无 Flutter 依赖，卡片动作解析与 bloc 共用同一份翻译规则，
/// 避免 UI 校验通过但 bloc 拒绝（或反之）的错配。
class MediaActionPlan {
  const MediaActionPlan({
    required this.service,
    this.serviceData,
    this.optimisticState,
    this.optimisticAttributes,
  });

  /// HA media_player 域的服务名（turn_on / media_play / volume_set …）
  final String service;
  final Map<String, dynamic>? serviceData;

  /// 乐观更新的 state；null 表示不改 state。
  final String? optimisticState;

  /// 乐观更新的属性补丁（与当前 attributes 合并）。
  final Map<String, dynamic>? optimisticAttributes;
}

/// 把卡片里的语义命令翻译成 HA media_player 服务。
///
/// 支持：on / off / toggle / play / pause / stop / next / previous /
/// `volume:<delta>`（如 +0.1 / -0.1，范围 0~1）/ volume_up / volume_down /
/// mute / unmute / mute_toggle。
///
/// 返回 null 表示命令非法（卡片配置错误），调用方应拒绝动作。
MediaActionPlan? resolveMediaAction(String rawCommand, HaEntityStateModel current) {
  final String command = rawCommand.trim().toLowerCase();
  if (command.isEmpty) return null;

  switch (command) {
    case 'on':
      return const MediaActionPlan(service: 'turn_on', optimisticState: 'on');
    case 'off':
      return const MediaActionPlan(service: 'turn_off', optimisticState: 'off');
    case 'toggle':
      return current.isOn
          ? const MediaActionPlan(service: 'turn_off', optimisticState: 'off')
          : const MediaActionPlan(service: 'turn_on', optimisticState: 'on');
    case 'play':
      return const MediaActionPlan(service: 'media_play', optimisticState: 'playing');
    case 'pause':
      return const MediaActionPlan(service: 'media_pause', optimisticState: 'paused');
    case 'stop':
      return const MediaActionPlan(service: 'media_stop', optimisticState: 'idle');
    case 'next':
      return const MediaActionPlan(service: 'media_next_track');
    case 'previous':
      return const MediaActionPlan(service: 'media_previous_track');
    case 'volume_up':
    case 'volume_down':
      return MediaActionPlan(service: command);
  }

  if (command.startsWith('volume:')) {
    final double? delta = double.tryParse(command.substring('volume:'.length));
    if (delta == null) return null;
    final double base = current.volumeLevel ?? 0;
    final double target = (base + delta).clamp(0.0, 1.0);
    return MediaActionPlan(
      service: 'volume_set',
      serviceData: <String, dynamic>{'volume_level': target},
      optimisticAttributes: <String, dynamic>{'volume_level': target},
    );
  }

  if (command == 'mute' || command == 'unmute') {
    final bool muted = command == 'mute';
    return MediaActionPlan(
      service: 'volume_mute',
      serviceData: <String, dynamic>{'is_volume_muted': muted},
      optimisticAttributes: <String, dynamic>{'is_volume_muted': muted},
    );
  }
  if (command == 'mute_toggle') {
    final bool muted = !current.isMediaMuted;
    return MediaActionPlan(
      service: 'volume_mute',
      serviceData: <String, dynamic>{'is_volume_muted': muted},
      optimisticAttributes: <String, dynamic>{'is_volume_muted': muted},
    );
  }

  return null;
}
