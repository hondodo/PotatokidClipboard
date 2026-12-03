import 'package:flutter/foundation.dart';
import 'package:pscreen_screen/app/config/app_config.dart';
import 'package:pscreen_screen/core/logging/log_file_sink.dart';

/// 统一日志服务，通过 DI 注入使用：`ScreenInjection.get<LogService>()`
///
/// 每条日志同时走两条路：
/// 1. 控制台（debugPrint），保持原有调试体验与 [_verbose] 门控；
/// 2. 持久化文件（[LogFileSink]），不受 [_verbose] 影响——现场 release 包
///    排障要的就是完整日志，不能因为 .env 关了 IS_DEBUG 就没有落盘。
///
/// 路径未就绪时 sink 自动进内存缓冲（200 条），[LogBootstrap.configure] 在
/// 启动期拿到目录后冲刷，因此启动最早期的日志也不会丢。
class LogService {
  const LogService();

  static final LogFileSink _sink = LogFileSink.instance;

  /// 是否输出 info 日志到控制台：调试构建，或 `.env` 显式打开 `IS_DEBUG=true`。
  ///
  /// release 包现场排障（电视盒子无法连调试器）依赖它：默认 `.env` 就是 true，
  /// 需要安静时在 `.env` 改成 false 重打包即可。注意它只影响控制台，不影响落盘。
  static bool get _verbose => kDebugMode || AppConfig.isDebug;

  void debug(String message) {
    _sink.write(LogLevel.debug, message);
    if (kDebugMode) {
      debugPrint('[DEBUG] $message');
    }
  }

  void info(String message) {
    _sink.write(LogLevel.info, message);
    if (_verbose) {
      debugPrint('[INFO][${DateTime.now()}] $message');
    }
  }

  void warn(String message) {
    _sink.write(LogLevel.warning, message);
    debugPrint('[WARN] $message');
  }

  void error(String message, {Object? error, StackTrace? stackTrace}) {
    _sink.write(LogLevel.error, message, error: error, stackTrace: stackTrace);
    debugPrint('[ERROR] $message${error == null ? '' : ' | $error'}');
    if (kDebugMode && stackTrace != null) {
      debugPrint(stackTrace.toString());
    }
  }
}
