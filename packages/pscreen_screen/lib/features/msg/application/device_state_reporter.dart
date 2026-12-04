import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:pscreen_screen/app/app_log.dart';
import 'package:pscreen_screen/core/media/sleep_timer_controller.dart';
import 'package:pscreen_screen/core/network/realtime_channel.dart';
import 'package:pscreen_screen/core/utils/platform_channel_service.dart';
import 'package:pscreen_screen/features/iptv/application/channel_info_provider.dart';
import 'package:pscreen_screen/features/iptv/application/recording/recording_controller.dart';
import 'package:pscreen_screen/features/iptv/domain/models/iptv_channel.dart';
import 'package:pscreen_screen/features/msg/application/current_scene_provider.dart';
import 'package:pscreen_screen/features/msg/application/playback_state_provider.dart';

/// 被控端状态上报（`state` 帧）。
///
/// - 场景变化：防抖后推送场景快照（~几百字节）；
/// - 频道列表：只有版本（FNV-1a 摘要）变化时才随 `state` 下发完整名单，
///   首次连接/服务端重启后整体重发一次；
/// - 音量（0-100）与静音状态并进 scene 快照：命令后 [requestPush] 立即刷新，
///   另有周期轮询兜底（设备本机调音量/静音也要能同步给遥控端）；
/// - 断线期间不缓存，重连成功立即整体重发。
///
/// 控制端通过 `watch` 订阅后由服务端转发，不需要向设备反查。

class DeviceStateReporter {
  DeviceStateReporter({
    required this.channel,
    required this.sceneProvider,
    this.listCheckInterval = const Duration(seconds: 10),
    AudioStateProbe? audioProbe,
  }) : _audio = audioProbe ?? PlatformChannelService.instance;

  final RealtimeChannel channel;
  final CurrentSceneProvider sceneProvider;

  /// 列表变化轮询间隔（频道列表加载通常不伴随场景变化）。
  final Duration listCheckInterval;

  final AudioStateProbe _audio;

  /// 场景切换防抖：路由 push/pop 常连续触发，只推送最终落点。
  static const Duration sceneDebounce = Duration(milliseconds: 250);

  StreamSubscription<RealtimeConnectionState>? _connSub;
  Timer? _debounce;
  Timer? _listTimer;
  Listenable? _sceneChanges;
  String? _lastListVersion;

  /// 最近一次有效播放快照：电视端离开直播后 [PlaybackStateProvider.current]
  /// 已被 `clear()` 置空，仍用它随 state 下发「上次播放」（中控端不用）。
  Map<String, Object?>? _lastPlayback;
  bool _started = false;

  /// 最近一次读到的媒体音量（0-100）；null = 尚未读到（非 Android 等）。
  int? _volume;

  /// 最近一次读到的媒体静音状态；null = 尚未读到（原生未实现）。
  bool? _muted;

  /// 最近一次上报的定时状态签名（开启与否 + 剩余整秒），轮询时据此判断
  /// 是否要补推一帧，让 ESP 屏幕的「定时剩余」标签按 ~10s 精度刷新。
  String _lastSleepSig = '';

  /// 最近一次上报的录制状态签名（状态 + 频道 + 10 秒档时长）。
  ///
  /// [RecordingController.state] 每秒 tick 都会通知，直接每帧上报会造成
  /// 无谓的 WS 流量；按 10 秒档节流，兼顾 start/stop 立即推送与时长刷新。
  String _lastRecordingSig = '';

  void start() {
    if (_started) return;
    _started = true;
    _connSub = channel.connectionState.listen((RealtimeConnectionState s) {
      if (s == RealtimeConnectionState.connected) {
        // 新连接（含服务端重启）：丢弃旧的列表版本，整体重发。
        _lastListVersion = null;
        unawaited(_pushWithVolume(full: true));
        _startListWatch();
      } else if (s == RealtimeConnectionState.disconnected ||
          s == RealtimeConnectionState.error) {
        _stopListWatch();
        _lastListVersion = null;
      }
    });
    try {
      _sceneChanges = sceneProvider.changes;
      _sceneChanges?.addListener(_onSceneChanged);
    } catch (e) {
      // 宿主尚未初始化时降级为仅列表变化时上报，不能影响连接。
      Log.i('[DeviceStateReporter] 场景订阅失败: $e');
    }
    // 播放状态变化（起播/正常/重试/失败）也要立刻推一次，否则设备头
    // 要等到下次场景变化才更新。
    PlaybackStateProvider.instance.notifier.addListener(_onPlaybackChanged);
    // 录制状态变化（开/停/切台自动停/时长 tick）→ 节流后随 state 上报，
    // 遥控端与 admin「录制频道/已录时长」标签据此刷新。
    RecordingController.instance.state.addListener(_onRecordingChanged);
    _lastRecordingSig = _recordingSignature();
    // 注册时通道可能已经连上（错过 connectionState 事件）。
    if (channel.isConnected) {
      unawaited(_pushWithVolume(full: true));
      _startListWatch();
    }
  }

  void stop() {
    _started = false;
    _connSub?.cancel();
    _connSub = null;
    _debounce?.cancel();
    _debounce = null;
    _stopListWatch();
    _sceneChanges?.removeListener(_onSceneChanged);
    _sceneChanges = null;
    PlaybackStateProvider.instance.notifier.removeListener(_onPlaybackChanged);
    RecordingController.instance.state.removeListener(_onRecordingChanged);
    _lastListVersion = null;
    _volume = null;
    _muted = null;
    _lastPlayback = null;
    _lastSleepSig = '';
    _lastRecordingSig = '';
  }

  /// 换台：丢弃上一频道的播放快照，避免新频道出结果前把旧状态当成当前。
  ///
  /// 仅换台路径调用（`ReportingService.notifyPlayback` 检测到频道变化时经
  /// `onChannelSwitch` 回调触发）；离开直播只清 [PlaybackStateProvider]、
  /// 不走这里，电视端仍保留「上次播放」。
  void clearLastPlayback() => _lastPlayback = null;

  void _onSceneChanged() {
    if (!_started) return;
    _debounce?.cancel();
    _debounce = Timer(sceneDebounce, () => unawaited(_pushWithVolume()));
  }

  /// 命令（音量±/静音）执行后的推送入口：防抖一次，先读最新音量再上报。
  ///
  /// 与场景变化共用一个防抖定时器，连续按键只推最后一帧。
  void requestPush() {
    if (!_started) return;
    _debounce?.cancel();
    _debounce = Timer(sceneDebounce, () => unawaited(_pushWithVolume()));
  }

  /// 播放状态变化：立即推一次，让控制端徽标即时刷新（是否下发由 [_push]
  /// 按端类型与场景决定）。
  void _onPlaybackChanged() {
    if (!_started || !channel.isConnected) return;
    _push();
  }

  /// 录制状态签名：只在开/停、频道或 10 秒档时长变化时补推。
  String _recordingSignature() {
    final RecordingState rec = RecordingController.instance.state.value;
    return '${rec.status.name}:${rec.channelName}:${rec.elapsed.inSeconds ~/ 10}';
  }

  void _onRecordingChanged() {
    if (!_started || !channel.isConnected) return;
    final String sig = _recordingSignature();
    if (sig == _lastRecordingSig) return;
    _lastRecordingSig = sig;
    _push();
  }

  /// mm:ss 时长文案，与电视端录制胶囊一致。
  static String _recordingLabel(Duration elapsed) {
    final int s = elapsed.inSeconds;
    return '${(s ~/ 60).toString().padLeft(2, '0')}:${(s % 60).toString().padLeft(2, '0')}';
  }

  void _startListWatch() {
    _listTimer?.cancel();
    _listTimer = Timer.periodic(listCheckInterval, (Timer timer) async {
      if (!channel.isConnected) return;
      // 音量可能被设备本机按键改掉：变了也要推一次（遥控端音量胶囊跟随）。
      final bool audioChanged = await _refreshAudio();
      final String version = _versionOf(_channelNames());
      // 定时剩余随时间变化：签名不同也补推一帧（ESP 屏幕标签按轮询精度刷新）。
      final bool sleepChanged =
          _sleepSignature(SleepTimerController.instance) != _lastSleepSig;
      if (!audioChanged && !sleepChanged && version == _lastListVersion) return;
      _push();
    });
  }

  void _stopListWatch() {
    _listTimer?.cancel();
    _listTimer = null;
  }

  /// 定时状态签名：开启与否 + 剩余整秒。剩余按 10s 轮询，整秒变化即触发补推。
  String _sleepSignature(SleepTimerController sleep) =>
      '${sleep.active ? 1 : 0}:${sleep.active ? sleep.remaining.inSeconds : 0}';

  /// 读一次系统音量与静音状态；返回是否发生变化（变了才值得触发上报）。
  Future<bool> _refreshAudio() async {
    bool changed = false;
    try {
      final int? volume = await _audio.getVolume();
      if (volume != null && volume != _volume) {
        _volume = volume;
        changed = true;
      }
    } catch (_) {
      // 取不到就保留上次值，不阻断后续上报
    }
    try {
      final bool? muted = await _audio.isMuted();
      if (muted != null && muted != _muted) {
        _muted = muted;
        changed = true;
      }
    } catch (_) {
      // 同上
    }
    return changed;
  }

  /// 先刷新音量再推送（命令/场景变化的统一入口）。
  Future<void> _pushWithVolume({bool full = false}) async {
    await _refreshAudio();
    _push(full: full);
  }

  void _push({bool full = false}) {
    if (!_started || !channel.isConnected) return;
    try {
      final SceneSnapshot scene = sceneProvider.snapshot();
      final List<String> names = _channelNames();
      final String version = _versionOf(names);
      final bool sendList = full || version != _lastListVersion;
      if (sendList) _lastListVersion = version;
      // 音量并进 scene 快照（服务端原样缓存转发，控制端读 scene.volume）。
      final Map<String, Object?> sceneJson = scene.toJson();
      final int? volume = _volume;
      if (volume != null) sceneJson['volume'] = volume;
      final bool? muted = _muted;
      if (muted != null) sceneJson['muted'] = muted;
      // 定时关闭状态并入 scene（供 ESP 遥控页模板的「定时开关/剩余」标签用）。
      final SleepTimerController sleep = SleepTimerController.instance;
      final Map<String, Object?> sleepJson = <String, Object?>{
        'active': sleep.active,
        'remaining': sleep.active ? sleep.remaining.inSeconds : 0,
        'label': sleep.active ? sleep.remainingLabel : '',
      };
      sceneJson['sleepTimer'] = sleepJson;
      _lastSleepSig = _sleepSignature(sleep);
      // 录制状态并入 scene：遥控端按钮/胶囊与 admin 的「录制频道/已录时长」
      // 标签都读这份快照，服务端只做原样缓存转发（无需改协议）。
      final RecordingState rec = RecordingController.instance.state.value;
      sceneJson['recording'] = <String, Object?>{
        'active': rec.isRecording,
        'channel': rec.channelName,
        'elapsed': rec.elapsed.inSeconds,
        'label': rec.isRecording ? _recordingLabel(rec.elapsed) : '',
      };
      _lastRecordingSig = _recordingSignature();
      final Map<String, Object?>? playbackNow =
          PlaybackStateProvider.instance.current?.toJson();
      if (playbackNow != null) _lastPlayback = playbackNow;
      channel.sendState(
        scene: sceneJson,
        channels: sendList ? names : null,
        listVersion: sendList ? version : null,
        // 播放状态按端类型下发：
        // - 中控屏（home）只有直播场景才真正播放，非直播发 null 让控制端清空；
        // - 电视端（tv）任何页面都可能在播，非直播也保留上次播放快照。
        playback: channel.kind == 'tv'
            ? playbackNow ?? _lastPlayback
            : (scene.kind == SceneKind.live ? playbackNow : null),
      );
    } catch (e) {
      Log.warn('[DeviceStateReporter] 状态上报异常: $e');
    }
  }

  static List<String> _channelNames() => ChannelInfoProvider.instance.channels
      .map((IptvChannel channel) => channel.name)
      .toList(growable: false);

  /// 频道名列表摘要（FNV-1a 32 位）：列表未变时避免重复下发近千条名称。
  static String _versionOf(List<String> names) {
    int hash = 0x811c9dc5;
    for (final String name in names) {
      for (final int code in name.codeUnits) {
        hash ^= code;
        hash = (hash * 0x01000193) & 0xFFFFFFFF;
      }
      hash ^= 0x0a;
      hash = (hash * 0x01000193) & 0xFFFFFFFF;
    }
    return hash.toRadixString(16).padLeft(8, '0');
  }
}
