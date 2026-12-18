import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:media_kit/media_kit.dart';
import 'package:media_kit_video/media_kit_video.dart';
import 'package:pscreen_home/core/di/injection.dart';
import 'package:pscreen_home/core/storage/settings_store.dart';
import 'package:pscreen_screen/app/config/app_config.dart';
import 'package:pscreen_screen/core/utils/app_settings.dart';
import 'package:pscreen_screen/core/utils/device_credentials.dart';
import 'package:pscreen_screen/features/iptv/application/buffer_stall_watchdog.dart';
import 'package:pscreen_screen/features/iptv/application/channel_info_provider.dart';
import 'package:pscreen_screen/features/iptv/application/channel_source_cache.dart';
import 'package:pscreen_screen/features/iptv/application/home_now_playing_controller.dart';
import 'package:pscreen_screen/features/iptv/application/live_channel_controller.dart';
import 'package:pscreen_screen/features/iptv/application/media_kind_probe.dart';
import 'package:pscreen_screen/features/iptv/application/playback_retry_controller.dart';
import 'package:pscreen_screen/features/iptv/application/playback_watchdog.dart';
import 'package:pscreen_screen/features/iptv/application/relay_policy.dart';
import 'package:pscreen_screen/features/iptv/application/recording/hls_local_proxy.dart';
import 'package:pscreen_screen/features/iptv/application/recording/recording_controller.dart';
import 'package:pscreen_screen/features/iptv/application/recording/recording_source_provider.dart';
import 'package:pscreen_screen/features/iptv/domain/models/iptv_channel.dart';
import 'package:pscreen_screen/features/msg/application/reporting_service.dart';

/// 触屏版直播播放器：负责「打开当前频道 + 视频铺满 + 音频台识别」。
///
/// 与电视端 `LivePlayerWidget` 的差异：不做遥控焦点 / 频道条 / 代理池等
/// TV 专属逻辑。频道切换统一走共享包的 [LiveChannelController]
/// （触屏点选走 `select`，立即提交播放，不延迟）。
///
/// 播放失败重试 / 看门狗 / 媒体类型判定 / 缓冲卡死恢复统一复用共享包四件套
/// （[PlaybackRetryController] / [PlaybackWatchdog] / [MediaKindProbe] /
/// [BufferStallWatchdog]），与电视端行为一致：多源循环回退、一轮退避
/// 1→2→4→8s、打开后无画面超时回退；出画面后持续缓冲 10s 先**原地重载同源**
/// （吸收 relay 会话重建空窗），额度用尽仍卡 60s 才换源回退；
/// 触屏不注入 TV 的代理池换路由，但同样支持 `.env` 的 `REPLY_SOURCE`
/// 云端 HLS 中转（命中白名单的源才改写）；看门狗超时固定 60 秒。
/// 判定为音频时叠加「正在播放」层（收音机图标 + 频道名 + 贴底跳动声条氛围层）。
///
/// 播放器**铺满父级**（由外层 [Stack] 的 `Positioned.fill` 约束），视频用
/// [BoxFit.contain] 自适应留边；频道名 / 切台按钮 / 频道列表等浮层一律由外层
/// 页面的 [Stack] 负责，本控件不内置任何 controls。

class LivePlayerView extends StatefulWidget {
  const LivePlayerView({super.key, required this.channels});

  /// 已解析的频道列表（非空）。
  final List<IptvChannel> channels;

  @override
  State<LivePlayerView> createState() => _LivePlayerViewState();
}

class _LivePlayerViewState extends State<LivePlayerView> {
  late final Player _player;
  late final VideoController _videoController;

  /// 最近一次 open 的时间（播放事件上报的耗时基准）。
  DateTime _lastOpenAt = DateTime.fromMillisecondsSinceEpoch(0);

  /// 打开请求序号（并发保护）：每次 `_openCurrent` / 手动换源自增，`_openSource`
  /// 在 await 期间发现序号已变化即丢弃过期请求，避免旧源的 open 晚于新源完成
  /// 造成串台/重复 open（与电视端 `_openSeq` 一致）。
  int _openSeq = 0;

  /// 当前源是否已记录过一次「忽略音频解码错误」，避免同一错误反复刷日志。
  bool _audioDecodeErrorLogged = false;

  /// 最近一次记住的「频道名|源URL」，避免重复写盘（与电视端一致）。
  String? _lastRemembered;

  StreamSubscription<bool>? _playingSub;
  StreamSubscription<String>? _errorSub;
  StreamSubscription<bool>? _completedSub;
  StreamSubscription<Tracks>? _tracksSub;
  StreamSubscription<int?>? _widthSub;
  StreamSubscription<AudioParams>? _audioParamsSub;

  /// 卡顿事件记账（buffering 边沿，毫秒级）：playing 期间 buffering=true
  /// 记起点，恢复时超过 1s 打一条——用于与 relay 侧的请求空窗对表。
  StreamSubscription<bool>? _bufferingSub;
  DateTime? _stallStart;

  /// 播放失败重试状态机（共享包）：冷却 / 多源循环回退 / 一轮退避 1→2→4→8s。
  late final PlaybackRetryController _retry;

  /// 媒体类型判定（共享包）：只看真实轨道区分音频台 / 视频台。
  late final MediaKindProbe _probe;

  /// 「打开后长时间无画面」看门狗（共享包）：超时固定 [_watchdogTimeout]。
  late final PlaybackWatchdog _watchdog;

  /// 「持续缓冲卡死」两级看门狗（共享包 `BufferStallWatchdog`）：
  /// 一级 10s 原地重载同源（吸收 relay 会话重建空窗）、二级 60s 换源回退；
  /// 只有真正起播后才计时，稳定播放 5s 才补满重载额度（启动期不算卡死）。
  late final BufferStallWatchdog _bufferStall;
  Timer? _bufferStallTimer;

  /// 打开后多久没进入播放 / 没出画面即判坏源回退（与电视端直连一致）。
  static const Duration _watchdogTimeout = Duration(seconds: 60);

  /// 是否已应用 Android 音频输出后端（全局选项，只需在首次 open 前设一次）。
  bool _audioOutputApplied = false;

  /// 当前源的媒体类型判定结果（真值在共享判定器里，见 [MediaKindProbe.kind]）。
  /// 默认 [MediaKind.unknown] → 按视频（严格）处理，拿到确凿证据才改结论。
  MediaKind get _mediaKind => _probe.kind;

  /// 音频输出参数就绪 → 音频节目「确实在出声」的证据。
  bool get _audioParamsReady => _probe.audioParamsReady;

  /// 声条是否跳动（判定为音频且确实在出声才为 true）。
  final ValueNotifier<bool> _barsActiveVN = ValueNotifier<bool>(false);

  @override
  void initState() {
    super.initState();
    _player = Player();
    _videoController = VideoController(_player);
    // ---- 共享包四件套（媒体判定 / 看门狗 / 重试状态机 / 缓冲卡死看门狗），先建再挂订阅 ----
    _probe = MediaKindProbe(onChanged: _onProbeChanged);
    _watchdog = PlaybackWatchdog(
      probe: _probe,
      isPlaying: () => _player.state.playing,
      onIssue: (String reason) => _onIssue(reason: reason),
      timeoutOf: () => _watchdogTimeout,
    );
    // 两级「持续缓冲」看门狗：一级原地重载同源（与电视端同参数 10s/60s/2 次），
    // 二级才进重试换源。
    _bufferStall = BufferStallWatchdog(
      onReload: (int attempt) {
        debugPrint('[LivePlayerView] 一级看门狗 原地重载 源(${_retry.sourceIndex + 1}) (第$attempt/${_bufferStall.reloadMax} 次)');
        unawaited(_openSource(_retry.sourceIndex, isReload: true));
      },
      onStuck: (Duration accum) {
        debugPrint(
          '[LivePlayerView] 看门狗 持续缓冲卡死 源(${_retry.sourceIndex + 1}) 累计${accum.inSeconds}s width=${_player.state.width}',
        );
        _onIssue(reason: '持续缓冲卡死(${accum.inSeconds}s)');
      },
    );
    _retry = PlaybackRetryController(
      sourceCount: _currentSourceCount,
      open: _openSource,
      // 失败现场（换源之前）：上报 play_retry，防刷屏由上报服务限流。
      onEnterRetry: (String reason) => _report('play_retry', reason: reason),
      // 触屏仅直连：不注入换路由（电视端的代理池才需要）。
      isActive: () => mounted,
    );
    ChannelInfoProvider.instance.setChannels(widget.channels);
    LiveChannelController.instance.setCount(widget.channels.length);
    LiveChannelController.instance.onPlayCommit.addListener(_openCurrent);
    // 遥控/壳层「切换播放源」通路（与电视端一致）：播放器负责真正的换源。
    HomeNowPlayingController.instance.onSwitchSource = _switchSource;
    // ---- 播放状态上报 + 重试状态机事件喂入 ----
    // 进入播放：本轮退避清零；推进看门狗结算；按电视端标准报成功
    // （视频要出过真实画面帧，音频要已判定为音频）。
    _playingSub = _player.stream.playing.listen((bool value) {
      if (value) {
        // 真的开始播放了：本轮退避清零，下次再坏重新从 1 秒起算。
        _retry.resetRound();
        // 记住当前可用源，下次换台优先从它起播（与电视端一致）。
        _rememberCurrentSource();
      }
      _watchdog.notifyState();
      // 音频节目「已出声」的证据之一 → 声条可以开始跳。
      _syncBarsActive();
      if (value) _maybeReportOk();
    });
    // 播放失败：进重试状态机（冷却过滤 → 报 play_retry → 循环回退到下一个源）。
    // 忽略与电视端同组的非致命 seek 报错。
    _errorSub = _player.stream.error.listen((String msg) {
      final String trimmed = msg.trim();
      if (trimmed.contains('Cannot seek in this stream') || trimmed.contains('--force-seekable')) {
        return;
      }
      // 音轨解码失败但画面正常：重开整个流只会黑屏一下、声音中断，单源频道
      // 还会陷入「重开→报错→重开」循环。这类源的问题只在音轨，画面既已正常
      // 就让它继续播（与电视端 `_isAudioDecodeError && _isPlaybackHealthy` 一致）。
      if (_isAudioDecodeError(trimmed) && _isPlaybackHealthy()) {
        if (!_audioDecodeErrorLogged) {
          _audioDecodeErrorLogged = true;
          debugPrint('[LivePlayerView] 忽略音频解码错误(画面正常，不重开该源): $trimmed');
        }
        return;
      }
      final String detail = trimmed.length > 120 ? '${trimmed.substring(0, 120)}…' : trimmed;
      // 真实 open 失败跳过冷却，允许连续打不开的源一路回退。
      _onIssue(reason: 'error: $detail', bypassCooldown: true);
    });
    // 直播流被对端断开且无 error 时会走到 completed，同样进重试。
    _completedSub = _player.stream.completed.listen((bool done) {
      if (done) _onIssue(reason: 'completed=true');
    });
    // ---- 媒体类型判定（共享判定器：只看真实轨道，不看地址/名称）----
    // 规则（排除 auto/no 伪轨与封面图、空表不作数、音频立即下结论、兜底窗口）
    // 都在共享包 [MediaKindProbe] 里；轨道表是判定主入口。
    _tracksSub = _player.stream.tracks.listen((Tracks tracks) {
      if (!mounted) return;
      _probe.handleTracks(tracks);
      // 判定可能刚落定 → 推进挂起的看门狗结算。
      _watchdog.notifyState();
    });
    // 出过视频帧（width>0）→ 有画面即确认是视频节目（可推翻音频误判），
    // 「打开后无画面」看门狗随即解除。
    _widthSub = _player.stream.width.listen((int? w) {
      if (!mounted) return;
      if (w != null && w > 0) {
        _probe.handleWidth(w);
        _watchdog.cancel();
        // 有真实画面 = 视频节目播放成功。
        _maybeReportOk();
      }
    });
    // 音频输出参数就绪 → 音频节目「确实在出声」的证据，声条开始跳。
    _audioParamsSub = _player.stream.audioParams.listen((AudioParams p) {
      if (!mounted) return;
      if (p.channelCount != null || p.sampleRate != null || p.format != null) {
        _probe.handleAudioParams(p);
        _watchdog.notifyState();
        _syncBarsActive();
        if (_mediaKind == MediaKind.audio) _maybeReportOk();
      }
    });
    // 卡顿事件记账（毫秒级边沿）：playing 期间进入 buffering 即记起点，
    // 恢复时超过 1s 打一条「卡顿 X.Xs 后恢复」——与 relay 侧请求空窗对表。
    _bufferingSub = _player.stream.buffering.listen((bool b) {
      if (!mounted) return;
      if (b) {
        // 门控：只记「已经在播」的卡，首次 open 的 buffering 是正常起播。
        if (_player.state.playing) _stallStart ??= DateTime.now();
      } else if (_stallStart != null) {
        final int ms = DateTime.now().difference(_stallStart!).inMilliseconds;
        _stallStart = null;
        if (ms >= 1000) {
          debugPrint(
            '[LivePlayerView] 卡顿 ${(ms / 1000).toStringAsFixed(1)}s 后恢复 '
            '源(${_retry.sourceIndex + 1}) width=${_player.state.width}',
          );
        }
      }
    });
    // 每秒把播放状态喂给两级缓冲看门狗（真正起播后才累计计时，
    // 稳定播放满 5s 才补满重载额度，启动拉流阶段交给 60s 打开看门狗）。
    _bufferStallTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (!mounted) return;
      final dynamic s = _player.state;
      _bufferStall.notifyState(
        playing: s.playing,
        buffering: s.buffering,
        established: _probe.playedVideo || _probe.audioParamsReady,
      );
    });
    WidgetsBinding.instance.addPostFrameCallback((_) => _openCurrent());
  }

  @override
  void didUpdateWidget(covariant LivePlayerView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (_sameChannels(oldWidget.channels, widget.channels)) return;
    ChannelInfoProvider.instance.setChannels(widget.channels);
    LiveChannelController.instance.setCount(widget.channels.length);
    // 后台改列表顺序 / 缓存列表被网络列表替换：按「正在播放的频道名」把
    // 选中序号校准回同一个频道，避免停留在旧序号导致高亮/数字键/播放错位。
    // 这里不主动重开流：home 的播放流由 onPlayCommit 驱动，列表替换本身
    // 不改变「正在播的频道」，重开反而会打断播放。
    LiveChannelController.instance.relocateByName(widget.channels.map((IptvChannel c) => c.name).toList());
  }

  /// 两个频道列表是否内容一致（名称 + 源列表逐一比较）。
  /// 长度相同但顺序/源变化也算不同——这类重排同样需要按频道名校准序号。
  bool _sameChannels(List<IptvChannel> a, List<IptvChannel> b) {
    if (a.length != b.length) return false;
    for (int i = 0; i < a.length; i++) {
      final IptvChannel x = a[i];
      final IptvChannel y = b[i];
      if (x.name != y.name) return false;
      if (x.sources.length != y.sources.length) return false;
      for (int j = 0; j < x.sources.length; j++) {
        if (x.sources[j] != y.sources[j]) return false;
      }
    }
    return true;
  }

  @override
  void dispose() {
    // home 端退出是「返回主页」，播放器 dispose 即离页 → 静默停录保存。
    unawaited(RecordingController.instance.stopOnExit());
    unawaited(HlsLocalProxy.instance.stop());
    HomeNowPlayingController.instance.onSwitchSource = null;
    LiveChannelController.instance.onPlayCommit.removeListener(_openCurrent);
    _playingSub?.cancel();
    _errorSub?.cancel();
    _completedSub?.cancel();
    _tracksSub?.cancel();
    _widthSub?.cancel();
    _audioParamsSub?.cancel();
    _bufferingSub?.cancel();
    _bufferStallTimer?.cancel();
    _watchdog.dispose();
    _probe.dispose();
    _barsActiveVN.dispose();
    _player.dispose();
    super.dispose();
  }

  /// 播放状态上报（**纯观测**：只读当前索引/耗时，不参与播放决策；
  /// DI 未就绪等异常一律吞掉，绝不影响播放）。防刷屏由上报服务内部完成。
  void _report(String state, {int? index, String reason = ''}) {
    try {
      final int i = index ?? LiveChannelController.instance.index;
      if (i < 0 || i >= widget.channels.length) return;
      final IptvChannel channel = widget.channels[i];
      if (channel.sources.isEmpty) return;
      // 源号 / 轮次取重试状态机的现场值（与电视端一致）。
      final int idx = _retry.sourceIndex.clamp(0, channel.sources.length - 1);
      Injection.get<ReportingService>().notifyPlayback(
        state,
        channel: channel.name,
        sourceIndex: idx + 1,
        sourceTotal: channel.sources.length,
        sourceUrl: channel.sources[idx],
        reason: reason,
        // failedRounds 从 0 计：对外语义是「正在尝试第几轮」（1 起）。
        round: _retry.failedRounds + 1,
        elapsed: DateTime.now().difference(_lastOpenAt),
      );
    } catch (_) {
      // 上报不可用不影响播放。
    }
  }

  /// 播放成功判定（与电视端同标准）：视频要出过真实画面帧（width>0），
  /// 音频要已进入播放且类型已判定为音频。
  void _maybeReportOk() {
    final bool playing = _player.state.playing;
    if (_probe.playedVideo || (_mediaKind == MediaKind.audio && playing)) {
      _report('play_ok');
    }
  }

  /// 媒体类型判定结论变化（共享判定器 [_probe] 的 onChanged 回调）：
  /// 刷新界面（音频层要显示/淡出收音机界面）并同步声条。
  ///
  /// 必须在判定回调里 setState：这些回调不经过 build，
  /// 不 setState 的话音频界面要等到别的重建时机才出现。
  void _onProbeChanged(MediaKind kind) {
    if (mounted) setState(() {});
    _syncBarsActive();
  }

  /// 声条是否跳动：只有**已经断定是音频、而且确实出声了**才跳。
  ///
  /// - [MediaKind.unknown]（还在连接）或视频节目 → 不跳；
  /// - 音频且已出声（进入播放 / 音频输出参数就绪）→ 跳。
  void _syncBarsActive() {
    final bool outputReady = _audioParamsReady || _player.state.playing;
    final bool active = _mediaKind == MediaKind.audio && outputReady;
    if (_barsActiveVN.value != active) _barsActiveVN.value = active;
  }

  /// 音频整屏的频道名与源序号（形如 `甘肃新闻综合\n源 1/2`），
  /// 源号取重试状态机的当前源。
  String _channelLabel() {
    final int index = LiveChannelController.instance.index;
    if (index < 0 || index >= widget.channels.length) return '';
    final IptvChannel channel = widget.channels[index];
    if (channel.sources.isEmpty) return channel.name;
    final int i = _retry.sourceIndex.clamp(0, channel.sources.length - 1) + 1;
    return '${channel.name}\n源 $i/${channel.sources.length}';
  }

  /// 当前频道的源总数（重试状态机的 `sourceCount` 回调）。
  int _currentSourceCount() {
    final int index = LiveChannelController.instance.index;
    if (index < 0 || index >= widget.channels.length) return 0;
    return widget.channels[index].sources.length;
  }

  /// 换台（触屏点选 / 首次进入）：源序号回 0、本轮退避清零，
  /// 并推进世代号让退避中的过期回退自动作废，随后打开首源。
  void _openCurrent() {
    if (!mounted) return;
    final int index = LiveChannelController.instance.index;
    if (index < 0 || index >= widget.channels.length) return;
    final IptvChannel channel = widget.channels[index];
    if (channel.sources.isEmpty) return;
    // 记住当前频道：与电视端 `onPlayCommit → _rememberCurrentChannel` 同一时机。
    // 所有切台路径（遥控 _channel / UI 点选 / 数字键 / 上下台 / 恢复）最终都会
    // 走 onPlayCommit → _openCurrent，因此在这里写盘可保证「播的即记的」，
    // 不受 LivePage 生命周期 / _restored 门禁影响——修复遥控选台没落盘、
    // 随后被 _restoreLastChannel 读回旧频道而「跳频道」的问题。
    if (channel.name.isNotEmpty && Injection.isRegistered<SettingsStore>()) {
      unawaited(Injection.get<SettingsStore>().saveLastLiveChannel(channel.name));
    }
    // 记录身份锚点：列表重排/替换时据此把序号校准回同一个频道。
    LiveChannelController.instance.setPlayingName(channel.name);
    // 换台是全新一轮试源：源序号回 0、退避从 1 秒重新起算，
    // 并推进世代号，让退避中的过期回退自动作废。
    _retry.resetForChannel(0);
    // 本次打开请求的序号：await 期间若又切了台，过期请求直接丢弃，
    // 避免两次 open 交错（重复 open/stop 正是长按卡顿的成因）。
    final int seq = ++_openSeq;
    // 换台期间抑制旧流残留的 error/completed 干扰（与电视端一致）。
    _retry.setBusy(true);
    unawaited(_openCurrentInner(index, channel, seq));
  }

  /// `_openCurrent` 的异步续段：先查「上次可用源」再打开。
  ///
  /// 优先从 [ChannelSourceCache] 记住的可用源起播（记忆的 URL 已不在此频道
  /// 则回落首源），避免每次换台都从失效源 0 起、白等看门狗 60 秒（与电视端
  /// `_openChannel` 一致）；等待期间若已切台/离页则丢弃本次打开。
  Future<void> _openCurrentInner(int index, IptvChannel channel, int seq) async {
    final String? preferred = await ChannelSourceCache.instance.preferredSourceOf(channel.name);
    if (!mounted || seq != _openSeq) return;
    if (preferred != null) {
      final int idx = channel.sources.indexOf(preferred);
      if (idx >= 0) _retry.sourceIndex = idx;
    }
    await _openSource(_retry.sourceIndex);
    if (mounted && seq == _openSeq) _retry.setBusy(false);
  }

  /// 当前源播放成功后，记住这个频道可用源的 URL（与电视端 `_rememberCurrentSource` 一致）。
  void _rememberCurrentSource() {
    final int index = LiveChannelController.instance.index;
    if (index < 0 || index >= widget.channels.length) return;
    final IptvChannel channel = widget.channels[index];
    if (channel.sources.isEmpty) return;
    final int idx = _retry.sourceIndex.clamp(0, channel.sources.length - 1);
    final String url = channel.sources[idx];
    if (url.isEmpty) return;
    final String marker = '${channel.name}|$url';
    if (marker == _lastRemembered) return; // 未变化则跳过写盘
    _lastRemembered = marker;
    // 异步记盘，不阻塞播放。
    unawaited(ChannelSourceCache.instance.rememberSource(channel.name, url));
  }

  /// 是否为「音轨解码失败」类错误（画面可能完全正常）。
  static bool _isAudioDecodeError(String msg) =>
      msg.contains('Error decoding audio') || msg.contains('Failed to decode audio');

  /// 画面是否已经健康：出过真实视频帧、已判定为「有视频轨的节目」、或已在播放。
  bool _isPlaybackHealthy() => _probe.playedVideo || _mediaKind == MediaKind.video || _player.state.playing;

  /// 打开当前频道的第 [sourceIndex] 个源（重试状态机的 open 回调）。
  ///
  /// [isReload] = 一级看门狗的原地重载：沿用同一源，**不清零**重载额度
  /// （否则额度永不消耗会无限重载）；其余调用恢复满额。
  Future<void> _openSource(int sourceIndex, {bool isReload = false}) async {
    if (!mounted) return;
    final int seq = _openSeq;
    if (!isReload) _bufferStall.onFreshOpen();
    final int index = LiveChannelController.instance.index;
    if (index < 0 || index >= widget.channels.length) return;
    final IptvChannel channel = widget.channels[index];
    if (channel.sources.isEmpty) return;
    final int idx = sourceIndex.clamp(0, channel.sources.length - 1);
    String url = channel.sources[idx];
    if (url.isEmpty) return;
    // 录制上报原始源（relay 改写之前，方案 D-3）。
    // reload（一级看门狗同源重载）signature 不变、录制继续；auto（首次/换源/重试）
    // 真换源时由 provider 停录保播放。
    RecordingSourceProvider.instance.report(
      RecordingSource(
        channelName: channel.name,
        originalUrl: url,
        sourceIndex: idx,
        sources: channel.sources,
        origin: isReload ? RecordingSourceOrigin.reload : RecordingSourceOrigin.auto,
      ),
    );
    // 云端 HLS 中转（`.env` 的 `REPLY_SOURCE`，与电视端同源配置）：非空且
    // 源域名命中服务端下发的中转白名单（/api/allow_reply_host，见 RelayPolicy）
    // 时才改写为「中转前缀 + urlencode(源地址)」，未命中则直连播放。
    // 末尾追加稳定设备号，relay 可识别同一设备换源并立即淘汰旧转码进程。
    final String relay = AppConfig.relaySource;
    if (relay.isNotEmpty && await RelayPolicy.instance.shouldRelay(url)) {
      if (!mounted || seq != _openSeq) return;
      url = '$relay${Uri.encodeComponent(url)}';
      try {
        final String devId = await DeviceCredentials.deviceId();
        if (!mounted || seq != _openSeq) return;
        if (devId.isNotEmpty) url = '$url&dev=$devId';
      } catch (_) {
        // 设备号不可用时省略 dev 参数，不阻断播放。
      }
    }
    if (!mounted || seq != _openSeq) return;
    // 每次 open 重新允许记录一次「忽略音频解码错误」。
    _audioDecodeErrorLogged = false;
    // 换源后媒体类型重新判定：地址/名称都不作依据，只看新源的真实轨道；
    // 声条一并停掉（此刻 playing 很可能还是上一个源的值，会误判成「已出声」）。
    _probe.reset();
    // 开新流：丢弃上一条流未收尾的卡顿起点，避免跨 open 误记时长。
    _stallStart = null;
    _barsActiveVN.value = false;
    _watchdog.arm();
    _lastOpenAt = DateTime.now();
    // 刷新重试状态机的 700ms 冷却基准。
    _retry.markOpen();
    try {
      // 确保解码方式（软解/硬解）已应用到播放器（mpv 的 hwdec 需在 open 前设置才生效）。
      await _applyHwdecSetting();
      if (!mounted || seq != _openSeq) return;
      await _applyAudioOutput();
      if (!mounted || seq != _openSeq) return;

      /// 直播真的很小声，只能调整到120，可能出现爆音；遥控的音量指的是改系统全局，不要将遥控的音量接入到这里修改
      _player.setVolume(120);
      // 进程内本地代理：最终地址交给代理，播放器 open 本地地址，录制从同一
      // 缓存取流（外网只拉一路）。失败时 prepare 原样返回，回退直连。
      final String openUrl = await HlsLocalProxy.instance.prepare(url);
      if (!mounted || seq != _openSeq) return;
      await _player.open(Media(openUrl));
      if (!mounted || seq != _openSeq) return;
      _report('play_start', index: index);
    } catch (_) {
      // 打开失败由 error 流 / 看门狗进入重试；不向上抛，避免卡住状态机的 busy 位。
    }
  }

  /// 遥控「切换播放源」/ 壳层左/右键：手动切换当前频道的源（循环换向）。
  ///
  /// 手动换源是用户主动重试：[PlaybackRetryController.setSource] 换源 +
  /// 本轮退避清零，并作废退避中的过期回退；随后立即打开新源。
  void _switchSource(int delta) {
    if (!mounted) return;
    final int index = LiveChannelController.instance.index;
    if (index < 0 || index >= widget.channels.length) return;
    final int total = widget.channels[index].sources.length;
    if (total == 0) return;
    final IptvChannel channel = widget.channels[index];
    final int next = (_retry.sourceIndex + delta + total) % total;
    // 录制中手动切源拦截（D-11）：被拒则整段不执行，不换源、不弹提示。
    // 提示由 controller.onEvent 注册方（live_page）统一处理。
    final bool allowed = RecordingSourceProvider.instance.report(
      RecordingSource(
        channelName: channel.name,
        originalUrl: channel.sources[next],
        sourceIndex: next,
        sources: channel.sources,
        origin: RecordingSourceOrigin.manual,
      ),
    );
    if (!allowed) return;
    _retry.setSource(next);
    // 手动换源同样推进请求序号：作废在途的旧源 open（并发保护）。
    final int seq = ++_openSeq;
    _retry.setBusy(true);
    unawaited(
      _openSource(next).whenComplete(() {
        if (mounted && seq == _openSeq) _retry.setBusy(false);
      }),
    );
  }

  /// 应用解码方式设置（软解/硬解）：每次打开前读取最新设置（默认软解，
  /// 与电视端一致），设置页切换后下次换台/换源即生效。
  Future<void> _applyHwdecSetting() async {
    try {
      await AppSettings.instance.ensureLoaded();
      if (_player.platform is! NativePlayer) return;
      final bool enabled = AppSettings.instance.hwdecEnabled;
      await (_player.platform as NativePlayer).setProperty('hwdec', enabled ? 'auto' : 'no');
      // media_kit 默认 mpv network-timeout=5s：弱网 / 慢 CDN（珠江台播放列表常要
      // 10s+）会在起播前被 ffurl_read ETIMEDOUT 掐断，表现为一直打不开、反复重试。
      // 放宽到 30s；真正的坏源由打开看门狗兜底。
      await (_player.platform as NativePlayer).setProperty('network-timeout', '30');
    } catch (_) {
      // 设置失败不阻断播放（回落 mpv 默认解码方式）。
    }
  }

  /// 切换 Android 音频输出后端（仅 Android，且只在首次 open 前设一次）。
  ///
  /// media_kit 在 Android 默认用 OpenSL ES（`ao=opensles`），部分设备上对
  /// URL 直播源的输出电平偏低 / 音质偏差；改走 AudioTrack（`ao=audiotrack`）
  /// 可直接改善这一现象。写成 `audiotrack,opensles` 的驱动列表：audiotrack
  /// 在个别设备上初始化失败时 mpv 会自动回退到 opensles，不会变成无声。
  Future<void> _applyAudioOutput() async {
    if (_audioOutputApplied) return;
    _audioOutputApplied = true;
    try {
      if (defaultTargetPlatform != TargetPlatform.android) return;
      if (_player.platform is! NativePlayer) return;
      await (_player.platform as NativePlayer).setProperty('ao', 'audiotrack,opensles');
    } catch (_) {
      // 设置失败不阻断播放（回落 media_kit 默认的 opensles）。
    }
  }

  /// 播放失败/结束/看门狗到期：交给共享重试状态机（冷却过滤 → 报 play_retry
  /// → 一轮退避 → 循环回退到下一个源）。触屏仅直连，不注入换路由回调。
  void _onIssue({String reason = '', bool bypassCooldown = false}) {
    unawaited(_retry.handleIssue(reason: reason, bypassCooldown: bypassCooldown));
  }

  @override
  Widget build(BuildContext context) {
    // 黑底铺满父级，视频按 contain 自适应（不同画幅的流都完整显示、留边）。
    return ColoredBox(
      color: Colors.black,
      child: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          Video(controller: _videoController, controls: NoVideoControls, fit: BoxFit.contain),
          // 音频节目（广播台）没有画面：居中收音机图标 + 频道名，
          // 贴底叠一层跳动声条氛围。只在判定为音频时淡入显示
          // （unknown / 视频保持原画面），且不可点击、不影响浮层交互。
          Positioned.fill(
            child: IgnorePointer(
              child: _AudioNowPlaying(
                label: _channelLabel(),
                visible: _mediaKind == MediaKind.audio,
                barsActive: _barsActiveVN,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// 音频节目（广播台）的「正在播放」层（与电视端 `_AudioNowPlaying` 同排版，
/// 触屏版不含时钟 / 天气行）：
/// ```text
///              📻              ← 收音机图标
///            甘肃新闻综合        ← 频道名
///              源 1/2
///   ▁▃▅▇█▆▄▂▁▃▅▇█▆▄▂▁▃▅▇ (跳动声条，贴底氛围层)
/// ```
///
/// **显示条件**：只在判定为音频时显示。[unknown]（还没拿到轨道表、仍在连接）
/// 保持黑屏；音频的判定由轨道表立刻给出，不用等兜底窗口。
///
/// 显隐用淡入淡出避免切台瞬间突兀，且始终留在树上以便做过渡动画。
class _AudioNowPlaying extends StatelessWidget {
  const _AudioNowPlaying({required this.label, required this.visible, required this.barsActive});

  /// 频道名与源序号（形如 `甘肃新闻综合\n源 1/2`，由
  /// `_LivePlayerViewState._channelLabel()` 生成）。
  final String label;

  /// 是否显示。
  final bool visible;

  /// 声条是否跳动。与 [visible] 分开：连接中（unknown）界面已显示，
  /// 但还没出声，声条不跳，避免造成「已经在播」的错觉。
  final ValueListenable<bool> barsActive;

  @override
  Widget build(BuildContext context) {
    final List<String> lines = label.split('\n');
    final String name = lines.isNotEmpty ? lines.first : label;
    final String sourceTips = lines.length > 1 ? lines.sublist(1).join(' ') : '';
    // 以短边为基准缩放，横竖屏都协调。
    final Size size = MediaQuery.sizeOf(context);
    final double shortSide = size.shortestSide;
    final double iconSize = (shortSide * 0.11).clamp(56.0, 132.0);
    final double nameSize = (shortSide * 0.042).clamp(24.0, 54.0);
    final double tipsSize = (shortSide * 0.026).clamp(16.0, 32.0);
    return AnimatedOpacity(
      opacity: visible ? 1 : 0,
      duration: const Duration(milliseconds: 300),
      curve: Curves.easeInOut,
      child: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          // 氛围层：贴底的跳动声条。低透明度，只做背景，不抢前景信息。
          // 用 ValueListenableBuilder 局部刷新：播放状态变化只重建这一层。
          Align(
            alignment: Alignment.bottomCenter,
            child: RepaintBoundary(
              child: SizedBox(
                height: shortSide * 0.3,
                width: double.infinity,
                child: ValueListenableBuilder<bool>(
                  valueListenable: barsActive,
                  builder: (BuildContext context, bool active, Widget? _) => _EqualizerBars(active: active),
                ),
              ),
            ),
          ),
          // 前景信息：收音机图标 + 频道名 + 源序号，纵向居中。
          Center(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Icon(Icons.radio_rounded, size: iconSize, color: Colors.white.withValues(alpha: 0.92)),
                const SizedBox(height: 16),
                Text(
                  name,
                  textAlign: TextAlign.center,
                  style: TextStyle(
                    color: Colors.white,
                    fontSize: nameSize,
                    fontWeight: FontWeight.w600,
                    letterSpacing: 1.5,
                  ),
                ),
                if (sourceTips.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 8),
                  Text(
                    sourceTips,
                    textAlign: TextAlign.center,
                    style: TextStyle(color: Colors.white.withValues(alpha: 0.7), fontSize: tipsSize),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// 跳动声条（音频界面的背景氛围层）。
///
/// **是模拟动画，不是真实频谱**：取真实频谱需要从原生侧拿 PCM 数据做 FFT，
/// 而 media_kit/mpv 没有把这层暴露给 Dart；对「正在播放」的氛围表达，
/// 多条不同频率正弦叠加已经足够，且零依赖、可控开销。
///
/// [active] 为 false 时停掉动画：该层始终留在树上（做淡入淡出），
/// 不主动停会导致「连接中/不播音频」时也在后台逐帧空转。
class _EqualizerBars extends StatefulWidget {
  const _EqualizerBars({required this.active});

  /// 是否让声条跳动（判定为音频节目且确实出声了才为 true）。
  final bool active;

  @override
  State<_EqualizerBars> createState() => _EqualizerBarsState();
}

class _EqualizerBarsState extends State<_EqualizerBars> with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(vsync: this, duration: const Duration(seconds: 6));

  @override
  void initState() {
    super.initState();
    if (widget.active) _controller.repeat();
  }

  @override
  void didUpdateWidget(covariant _EqualizerBars oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.active == oldWidget.active) return;
    if (widget.active) {
      _controller.repeat();
    } else {
      _controller.stop();
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return CustomPaint(
      painter: _EqualizerBarsPainter(animation: _controller, color: Colors.white.withValues(alpha: 0.22)),
    );
  }
}

/// 声条绘制：把时间轴映射成每条柱子的高度。
class _EqualizerBarsPainter extends CustomPainter {
  _EqualizerBarsPainter({required this.animation, required this.color}) : super(repaint: animation);

  final Animation<double> animation;
  final Color color;

  /// 柱子数量：够密才有氛围，又不至于在低端设备上浪费绘制。
  static const int _barCount = 44;

  /// 最低高度占比：留一条视觉基线，避免柱子「归零」后整排消失。
  static const double _minRatio = 0.06;

  @override
  void paint(Canvas canvas, Size size) {
    if (size.isEmpty) return;
    // 一个动画周期内走 3 个来回，速度接近真人声/音乐的起伏。
    final double t = animation.value * 2 * math.pi * 3;
    final double slot = size.width / _barCount;
    final double barWidth = slot * 0.62;
    final Radius radius = Radius.circular(barWidth / 2);
    final Paint paint = Paint()..color = color;
    for (int i = 0; i < _barCount; i++) {
      // 三条频率不同、相位按序号错开的正弦叠加：形成此起彼伏、不重复的跳动。
      final double phase = i * 0.9;
      final double wave =
          0.5 * math.sin(t + phase) + 0.3 * math.sin(t * 1.7 + phase * 1.6) + 0.2 * math.sin(t * 3.1 + phase * 0.7);
      final double ratio = _minRatio + (1 - _minRatio) * ((wave + 1) / 2);
      final double barHeight = size.height * ratio;
      final double left = i * slot + (slot - barWidth) / 2;
      canvas.drawRRect(
        RRect.fromRectAndRadius(Rect.fromLTWH(left, size.height - barHeight, barWidth, barHeight), radius),
        paint,
      );
    }
  }

  /// 逐帧重绘由 `super(repaint: animation)` 驱动，这里只比较静态属性。
  @override
  bool shouldRepaint(covariant _EqualizerBarsPainter oldDelegate) => oldDelegate.color != color;
}
