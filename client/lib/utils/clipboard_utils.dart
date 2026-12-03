import 'dart:async';

import 'package:flutter/services.dart';
import 'package:potatokid_clipboard/framework/utils/app_log.dart';

/// 系统剪贴板访问工具。所有读 / 写都必须经过同一条串行队列。
///
/// 历史故障：`potatokid_clipboard.exe` 运行几天后，整个 Windows 的复制粘贴
/// 失效，杀进程才恢复。实测 GetOpenClipboardWindow() 归属本进程——即本进程
/// OpenClipboard 后未 Close。根因在于读（Clipboard.getData，500ms 定时）
/// 与写（Clipboard.setData，自动同步）是两条独立路径，在原生层并发交错，
/// 加上无限串联的 Future 链，一旦某次平台调用挂起就永久卡死。
///
/// 加固措施：
/// 1. 所有读写统一走一条串行队列，原生层同一时刻只有一个剪贴板调用；
/// 2. 单次调用超时熔断，队列待处理数有上限；
/// 3. 连续失败进入冷却，避免锁被占时疯狂重试；
/// 4. 队列本体吞掉异常，任何一次失败都不会污染后续调用。
class ClipboardUtils {
  /// 单次剪贴板调用的超时。平台通道因锁被独占而挂起时必须熔断。
  static const Duration _opTimeout = Duration(seconds: 3);

  /// 仅针对"剪贴板被占用"(code 5) 的写入重试次数。
  static const int _maxAttempts = 3;

  /// 队列中最多挂几个待处理操作，超过直接丢弃，防止自动写回风暴堆积。
  static const int _maxPending = 6;

  /// 连续失败达到阈值后短暂冷却，避免在锁被占时加剧竞争。
  static const int _maxConsecutiveFailures = 3;
  static const Duration _failureCooldown = Duration(seconds: 5);

  /// 队列只负责串行化，不携带操作结果（读/写结果类型不同）。
  static Future<void> _queue = Future<void>.value();
  static int _pending = 0;
  static int _consecutiveFailures = 0;
  static DateTime? _cooldownUntil;

  ClipboardUtils._();

  /// 把任意剪贴板操作串行化到同一队列，保证原生层不会并发访问剪贴板。
  ///
  /// [fallback] 用于超时/异常时返回，泛型结果由调用方决定。
  static Future<T> _enqueue<T>(Future<T> Function() action, {
    required T fallback,
    required String label,
  }) {
    final now = DateTime.now();
    final cooldown = _cooldownUntil;
    if (cooldown != null && now.isBefore(cooldown)) {
      Log.w('ClipboardUtils] 冷却中，丢弃$label: ${_labelPreview(label)}');
      return Future<T>.value(fallback);
    }
    if (_pending >= _maxPending) {
      Log.w('ClipboardUtils] 队列已满($_pending)，丢弃$label: ${_labelPreview(label)}');
      return Future<T>.value(fallback);
    }

    _pending++;
    final operation = _queue.then((_) => action()).timeout(
      _opTimeout,
      onTimeout: () {
        Log.e('ClipboardUtils] $label 超时（剪贴板可能被独占）');
        _recordFailure();
        return fallback;
      },
    ).whenComplete(() => _pending--);
    // 队列本体吞掉所有错误，保证任何一次异常都不会污染后续链。
    _queue = operation.then((_) {}).catchError((_) {});
    return operation;
  }

  static String _labelPreview(String label) => label;

  /// 读取系统剪贴板文本。失败/超时返回 null，由调用方按"无变化"处理。
  static Future<ClipboardData?> getData() {
    return _enqueue<ClipboardData?>(
      () => Clipboard.getData(Clipboard.kTextPlain),
      fallback: null,
      label: '读取剪贴板',
    );
  }

  /// 写入系统剪贴板文本。
  static Future<bool> setText(String text) {
    return _enqueue<bool>(
      () => _setTextWithRetry(text),
      fallback: false,
      label: '写入剪贴板 ${_preview(text)}',
    );
  }

  static String _preview(String text) =>
      text.length > 40 ? '${text.substring(0, 40)}...' : text;

  static Future<bool> _setTextWithRetry(String text) async {
    for (var attempt = 1; attempt <= _maxAttempts; attempt++) {
      try {
        await Clipboard.setData(ClipboardData(text: text));
        _consecutiveFailures = 0;
        return true;
      } on PlatformException catch (error) {
        final isClipboardBusy =
            error.code == 'Clipboard error' && error.details?.toString() == '5';
        if (!isClipboardBusy) {
          Log.e('ClipboardUtils] 设置剪贴板失败: $error');
          _recordFailure();
          return false;
        }
        if (attempt == _maxAttempts) {
          Log.e('ClipboardUtils] 设置剪贴板失败（被占用，已重试$_maxAttempts次）');
          _recordFailure();
          return false;
        }
        await Future<void>.delayed(Duration(milliseconds: attempt * 50));
      } catch (error) {
        Log.e('ClipboardUtils] 设置剪贴板失败: $error');
        _recordFailure();
        return false;
      }
    }
    return false;
  }

  static void _recordFailure() {
    _consecutiveFailures++;
    if (_consecutiveFailures >= _maxConsecutiveFailures) {
      _cooldownUntil = DateTime.now().add(_failureCooldown);
      Log.w('ClipboardUtils] 连续失败$_consecutiveFailures次，冷却${_failureCooldown.inSeconds}s');
    }
  }
}
