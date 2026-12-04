import 'dart:async';

import 'package:pscreen_home/features/home/domain/models/ha_entity_state_model.dart';
import 'package:pscreen_screen/core/network/realtime_channel.dart';

/// 主页状态机事件基类。
abstract class HomeEvent {
  const HomeEvent();
}

/// 加载全部实体状态（连接就绪 / 重连成功后触发）。
class LoadHome extends HomeEvent {
  const LoadHome({this.completer});

  /// 供调用方 await 事件完成。
  final Completer<bool>? completer;
}

/// 冷启动时从本地快照恢复首页实体（连接就绪后再由 [LoadHome] 校准）。
class RestoreCachedHome extends HomeEvent {
  const RestoreCachedHome();
}

/// 收到一条实时实体状态变更（state_changed）。
class EntityStateChanged extends HomeEvent {
  const EntityStateChanged(this.entity);

  final HaEntityStateModel entity;
}

/// 点击快捷控件切换开关（乐观更新，失败回滚）。
class ToggleEntity extends HomeEvent {
  const ToggleEntity({required this.entityId, this.completer});

  final String entityId;

  /// 供调用方 await 事件完成。
  final Completer<bool>? completer;
}

/// 选择家庭标签（homeName 为 `''` 表示「全部」）。切换家庭会清空已选房间。
class HomeSelected extends HomeEvent {
  const HomeSelected(this.homeName);

  final String homeName;
}

/// 选择房间标签（areaId 为 `''` 表示「全部」）。
class AreaSelected extends HomeEvent {
  const AreaSelected(this.areaId);

  final String areaId;
}

/// 拖拽后提交当前视图的卡片顺序。
///
/// [visibleKeys]：当前视图（全部 / 家庭 / 房间）拖动后的可见卡片 key；
/// [homeName]：`''` 表示「全部」，否则为当前家庭名。
///
/// 家庭/房间拖动会同步更新全局顺序中该家庭的槽位；
/// 「全部」拖动只改全局顺序，不反写家庭顺序。
class ReorderCards extends HomeEvent {
  const ReorderCards({required this.visibleKeys, required this.homeName});

  final List<String> visibleKeys;
  final String homeName;
}

/// 服务端下发的家庭白名单变化（Admin 修改后由心跳触发）。
class ApplyHomeVisibility extends HomeEvent {
  const ApplyHomeVisibility(this.homes);

  /// 空列表表示不限制；非空表示只显示这些家庭。
  final List<String> homes;
}

/// 服务端布局比本地新时，用远端顺序覆盖当前状态。
class ApplyCardOrder extends HomeEvent {
  const ApplyCardOrder({required this.all, required this.byHome});

  final List<String> all;
  final Map<String, List<String>> byHome;
}

/// 调整灯光亮度（percent：0-100）。
class SetLightBrightness extends HomeEvent {
  const SetLightBrightness({
    required this.entityId,
    required this.percent,
    this.completer,
  });

  final String entityId;
  final int percent;
  final Completer<bool>? completer;
}

/// 调整灯光色温（开尔文）。
class SetLightColorTemperature extends HomeEvent {
  const SetLightColorTemperature({
    required this.entityId,
    required this.kelvin,
    this.completer,
  });

  final String entityId;
  final int kelvin;
  final Completer<bool>? completer;
}

/// 选择灯光效果（effect_list 中的一项）。
class SetLightEffect extends HomeEvent {
  const SetLightEffect({
    required this.entityId,
    required this.effect,
    this.completer,
  });

  final String entityId;
  final String effect;
  final Completer<bool>? completer;
}

/// 调整空调目标温度。
class SetClimateTemperature extends HomeEvent {
  const SetClimateTemperature({
    required this.entityId,
    required this.temperature,
    this.completer,
  });

  final String entityId;
  final double temperature;
  final Completer<bool>? completer;
}

/// 切换空调运行模式（cool / heat / dry / fan_only / auto / off）。
class SetClimateHvacMode extends HomeEvent {
  const SetClimateHvacMode({
    required this.entityId,
    required this.mode,
    this.completer,
  });

  final String entityId;
  final String mode;
  final Completer<bool>? completer;
}

/// 切换空调风速档位。
class SetClimateFanMode extends HomeEvent {
  const SetClimateFanMode({
    required this.entityId,
    required this.mode,
    this.completer,
  });

  final String entityId;
  final String mode;
  final Completer<bool>? completer;
}

/// 切换空调摆风模式。
class SetClimateSwingMode extends HomeEvent {
  const SetClimateSwingMode({
    required this.entityId,
    required this.mode,
    this.completer,
  });

  final String entityId;
  final String mode;
  final Completer<bool>? completer;
}

/// 切换风扇预设模式（直吹风 / 睡眠风）。
class SetFanPresetMode extends HomeEvent {
  const SetFanPresetMode({
    required this.entityId,
    required this.mode,
    this.completer,
  });

  final String entityId;
  final String mode;
  final Completer<bool>? completer;
}

/// 设置风扇档位（1-3 档，内部换算为 33/66/100%）。
class SetFanPercentage extends HomeEvent {
  const SetFanPercentage({
    required this.entityId,
    required this.percentage,
    this.completer,
  });

  final String entityId;
  final int percentage;
  final Completer<bool>? completer;
}

/// 开关风扇左右摆风。
class SetFanOscillating extends HomeEvent {
  const SetFanOscillating({
    required this.entityId,
    required this.oscillating,
    this.completer,
  });

  final String entityId;
  final bool oscillating;
  final Completer<bool>? completer;
}

/// 按下 button 实体（洗衣机启动 / 暂停 / 停止等）。
class PressEntityButton extends HomeEvent {
  const PressEntityButton({required this.entityId, this.completer});

  final String entityId;
  final Completer<bool>? completer;
}

/// 选择 select 实体的选项（洗衣机模式等）。
class SelectEntityOption extends HomeEvent {
  const SelectEntityOption({
    required this.entityId,
    required this.option,
    this.completer,
  });

  final String entityId;
  final String option;
  final Completer<bool>? completer;
}

/// 设置热水器目标温度。
class SetWaterHeaterTemperature extends HomeEvent {
  const SetWaterHeaterTemperature({
    required this.entityId,
    required this.temperature,
    this.completer,
  });

  final String entityId;
  final double temperature;
  final Completer<bool>? completer;
}

/// 切换热水器洗浴模式。
class SetWaterHeaterOperationMode extends HomeEvent {
  const SetWaterHeaterOperationMode({
    required this.entityId,
    required this.mode,
    this.completer,
  });

  final String entityId;
  final String mode;
  final Completer<bool>? completer;
}

/// 写入 text 实体（热水器定时预热编码串）。
class SetTextEntityValue extends HomeEvent {
  const SetTextEntityValue({
    required this.entityId,
    required this.value,
    this.completer,
  });

  final String entityId;
  final String value;
  final Completer<bool>? completer;
}

/// 设置 number 实体数值（热水瓶温度）。
class SetNumberEntityValue extends HomeEvent {
  const SetNumberEntityValue({
    required this.entityId,
    required this.value,
    this.completer,
  });

  final String entityId;
  final double value;
  final Completer<bool>? completer;
}

/// 触发 notify 动作实体（热水瓶开始加热）。
class PressNotifyAction extends HomeEvent {
  const PressNotifyAction({
    required this.entityId,
    required this.message,
    this.completer,
  });

  final String entityId;

  /// 动作参数（集成按 YAML 解析的列表）
  final String message;
  final Completer<bool>? completer;
}

/// 调用 media_player 实体服务（电源 / 播放 / 音量 / 静音）。
///
/// [command] 为语义命令（turn_on/turn_off/toggle/play/pause/stop/
/// next/previous/volume_up/volume_down/volume_set/mute/unmute），
/// bloc 统一翻译成 HA media_player 域服务；[value] 仅 volume_set 使用（0~1）。
class MediaPlayerCommand extends HomeEvent {
  const MediaPlayerCommand({
    required this.entityId,
    required this.command,
    this.value,
    this.completer,
  });

  final String entityId;
  final String command;
  final double? value;
  final Completer<bool>? completer;
}

/// 清除错误提示（页面展示 SnackBar 后调用）。
class ClearHomeError extends HomeEvent {
  const ClearHomeError();
}

/// 设备类型/布局字典已被服务端热更新，触发 UI 用新字典重建卡片。
/// DeviceTypeDictionary.active 是静态字段，赋值本身不会 rebuild，需借这个事件 emit 新 state。
class DeviceTypesReloaded extends HomeEvent {
  const DeviceTypesReloaded();
}

/// 实时通道推送的一台被控设备状态（scene / playback）。
///
/// 只接纳与虚拟 TV 实体 `attributes.commAccount` 对得上的账号，用于卡片
/// 状态行实时跟随。TV 主动上报本身就是在线证据：字典快照可能滞后
/// （先开中控、后开 TV），收到帧可把滞后的 unavailable 纠正为 online；
/// 停止上报超过期限后仍回退到字典判定，不会让掉线设备卡在在线态。
class HomeRealtimeStateChanged extends HomeEvent {
  const HomeRealtimeStateChanged(this.state);

  final RealtimeDeviceState state;
}

/// 内部节流事件：把缓存的实时属性批量写回虚拟实体。
///
/// 收到 [HomeRealtimeStateChanged] 只更新缓存，最多每 800ms emit 一次，
/// 避免 TV 高频 state 帧把首页上千个实体反复序列化重建。
class FlushHomeRealtimeAttrs extends HomeEvent {
  const FlushHomeRealtimeAttrs();
}

/// 内部定时事件：TV 停止上报后，把本地纠正的在线态回退到字典判定。
/// 只重建展示数据，不下发任何指令。
class RecoverVirtualPresence extends HomeEvent {
  const RecoverVirtualPresence();
}
