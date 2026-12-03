import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:path_provider/path_provider.dart';
import 'package:pscreen_screen/core/logging/log_file_sink.dart';
import 'package:pscreen_screen/features/iptv/application/recording/recording_platform.dart';

/// 日志持久化启动引导。宿主 main 在 `WidgetsFlutterBinding.ensureInitialized()`
/// 之后尽早调用一次 [initialize]，之后所有经 LogService / onDiagnostic 的日志
/// 都会落盘。
class LogBootstrap {
  LogBootstrap._();

  static bool _installed = false;

  /// 初始化落盘目录并挂上 Flutter 错误捕获。绝不抛异常、不阻塞业务启动。
  ///
  /// [extraErrorHook] 供宿主在记录错误后做额外处理（如显示错误页），
  /// 默认只走 Flutter 自带的 presentError。
  static Future<void> initialize({
    void Function(FlutterErrorDetails details)? extraErrorHook,
  }) async {
    _installErrorHandlers(extraErrorHook: extraErrorHook);
    await _configureDirectory();
  }

  /// 拿应用文档目录下的 logs 子目录并配置 sink。
  /// 取目录失败时 sink 保持内存模式，业务照常启动。
  static Future<void> _configureDirectory() async {
    try {
      // 注入原生可用空间查询：空间不足时 sink 自动降级为内存缓冲。
      // 查询失败（Home 端原生未实现）返回 -1，sink 会回退写探针兜底。
      final MethodChannelRecordingPlatform platform =
          MethodChannelRecordingPlatform();
      LogFileSink.instance.freeBytesProvider = () =>
          platform.freeBytes(location: RecordingLocation.internal);

      final Directory base = await getApplicationDocumentsDirectory();
      final Directory logs = Directory(
        '${base.path}${Platform.pathSeparator}logs',
      );
      await LogFileSink.instance.configure(logs);
    } catch (e) {
      // 只往内存缓冲写：此刻落盘不可用，但仍保留一条线索。
      LogFileSink.instance.write(
        LogLevel.error,
        '[LogBootstrap] 日志目录初始化失败，暂用内存缓冲: $e',
      );
    }
  }

  /// 安装三类 Flutter 错误捕获：
  /// - [FlutterError.onError]：framework 层（build/layout/绘制等）异常；
  /// - [PlatformDispatcher.onError]：engine 层异步异常；
  /// - runZonedGuarded 的 zone error 由各宿主 main 自己写（见其 catch 回调）。
  ///
  /// 重复调用只生效一次，避免热重载/多入口叠加导致重复落盘。
  static void _installErrorHandlers({
    void Function(FlutterErrorDetails details)? extraErrorHook,
  }) {
    if (_installed) return;
    _installed = true;

    final FlutterExceptionHandler? previous = FlutterError.onError;
    FlutterError.onError = (FlutterErrorDetails details) {
      LogFileSink.instance.writeError(
        details.exception,
        details.stack,
        tag: 'flutter.framework',
      );
      if (previous != null) {
        previous(details);
      } else {
        FlutterError.presentError(details);
      }
      extraErrorHook?.call(details);
    };

    final bool Function(Object, StackTrace)? previousPlatform =
        PlatformDispatcher.instance.onError;
    PlatformDispatcher.instance.onError = (Object error, StackTrace stack) {
      LogFileSink.instance.writeError(error, stack, tag: 'flutter.engine');
      if (previousPlatform != null) {
        return previousPlatform(error, stack);
      }
      return true; // 已处理，避免引擎重复上报
    };
  }
}
