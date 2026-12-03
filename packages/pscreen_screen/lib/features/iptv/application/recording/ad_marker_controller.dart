import 'package:flutter/foundation.dart';
import 'package:pscreen_screen/core/logging/log_service.dart';
import 'package:pscreen_screen/features/iptv/application/recording/hls_local_proxy.dart';
import 'package:pscreen_screen/features/iptv/application/recording/recording_controller.dart';

/// 广告起止标记器。
///
/// 现场排查插播广告时，按一次「标记广告开始」，广告结束再按一次，
/// 日志里会出现一对 `MARK START #N` / `MARK END #N`，并带上当时的
/// HLS 窗口片号与分片内容 MD5 前缀，方便用 grep 直接定位对应片段。
///
/// 状态只在内存（换频道/重启不保留），不写持久化配置。
class AdMarkerController extends ChangeNotifier {
  AdMarkerController._();

  static final AdMarkerController instance = AdMarkerController._();

  static const LogService _log = LogService();

  bool _marking = false;
  int _sequence = 0;
  DateTime? _startAt;

  /// 当前是否处于「已标记广告开始、等待结束」状态。
  bool get marking => _marking;

  /// 由胶囊按钮调用：第一次按下标记开始，第二次标记结束。
  void toggle() => _marking ? markEnd() : markStart();

  void markStart() {
    _sequence++;
    _startAt = DateTime.now();
    _marking = true;
    _log.info(
      '[AdMarker] MARK START #$_sequence t=${_iso(_startAt!)} ${_context()}',
    );
    notifyListeners();
  }

  void markEnd() {
    final DateTime end = DateTime.now();
    final Duration? duration = _startAt == null ? null : end.difference(_startAt!);
    _log.info(
      '[AdMarker] MARK END #$_sequence t=${_iso(end)} '
      'duration=${duration == null ? '?' : '${(duration.inMilliseconds / 1000).toStringAsFixed(1)}s'} '
      '${_context()}',
    );
    _marking = false;
    _startAt = null;
    notifyListeners();
  }

  String _context() {
    final RecordingController rec = RecordingController.instance;
    final String channel = rec.recordingSource?.channelName ?? '';
    final Map<String, Object?> proxy = HlsLocalProxy.instance.diagnosticSnapshot();
    return 'rec=${rec.isRecording} channel=${channel.isEmpty ? '-' : channel} '
        'gen=${proxy['gen']} window=${proxy['window']} cached=${proxy['cached']} '
        'first=${proxy['firstTag']} last=${proxy['lastTag']} '
        'md5=${proxy['md5']}';
  }

  static String _iso(DateTime t) => t.toIso8601String();
}
