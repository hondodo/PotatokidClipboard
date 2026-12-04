import 'dart:async';

import 'package:flutter/services.dart';
import 'package:potatokid_clipboard/framework/utils/app_log.dart';

/// 系统剪贴板访问工具。所有读 / 写都必须经过同一条串行队列。
///
/// 历史故障：potatokid_clipboard.exe 运行一段时间后，整个 Windows 的复制粘贴
/// 失效，GetOpenClipboardWindow() 归属本进程——OpenClipboard 后未 Close。
///
/// 根因（12-04 现场日志定位）：曾用 Dart 的 `Future.timeout()` 包住 platform
/// channel 调用做"熔断"。但 timeout 只停止 Dart 等待，**不会取消已发到原生层的
/// 调用**；队列把超时 Future 当成"已完成"立刻推进下一次 setData，于是原生层
/// 出现交错的 OpenClipboard / CloseClipboard，锁最终不再配对而泄漏。锁一旦泄漏
/// 在进程内无法自愈——现场日志显示 code 5 连续失败 737 次，冷却只会刷日志。
///
/// 铁律，不可再犯：
/// 1. 只用纯 await 串行，绝不用 timeout 伪造"完成"；
/// 2. 不重试写入——code 5（被占用）时重试只会加剧原生层竞争；
/// 3. 成功/失败计数由真实 platform 调用结果驱动，冷却中的 fallback 不计数；
/// 4. 所有剪贴板访问（含 push_helper / 计算器 / 时间戳页）都走这里，不许绕过。
class ClipboardUtils {
  /// 队列中最多挂几个待处理操作，超过直接丢弃，防止自动写回风暴堆积。
  static const int _maxPending = 12;

  /// 连续失败达到阈值后冷却，避免锁被占时疯狂重试刷日志。
  /// 注意：冷却不能修复已泄漏的锁，只能减少无效调用；真正解法是不并发。
  static const int _maxConsecutiveFailures = 3;
  static const Duration _baseCooldown = Duration(seconds: 10);
  static const Duration _maxCooldown = Duration(seconds: 60);

  /// 队列只负责串行化，不携带操作结果（读/写结果类型不同）。
  static Future<void> _queue = Future<void>.value();
  static int _pending = 0;
  static int _consecutiveFailures = 0;
  static DateTime? _cooldownUntil;

  ClipboardUtils._();

  /// 是否处于冷却期（service 据此跳过轮询）。
  static bool get isCoolingDown {
    final cooldown = _cooldownUntil;
    return cooldown != null && DateTime.now().isBefore(cooldown);
  }

  /// 连续失败次数（日志用）。
  static int get consecutiveFailures => _consecutiveFailures;

  /// 把操作串行化到同一队列：等上一个真正完成，本次也 await 到真正结束，
  /// 才允许下一个开始。绝不使用 Future.timeout——它会制造假完成信号。
  static Future<T> _enqueue<T>(Future<T> Function() action, {
    required T fallback,
  }) {
    if (isCoolingDown || _pending >= _maxPending) {
      return Future<T>.value(fallback);
    }
    _pending++;
    final operation = _queue.then((_) => action()).whenComplete(() {
      _pending--;
    });
    // 队列本体吞掉所有错误，保证一次失败不污染后续链；
    // 调用方拿到的 operation 仍携带原始异常，可自行处理。
    _queue = operation.then((_) {}, onError: (_) {});
    return operation;
  }

  /// 读取系统剪贴板文本。异常向上传播，由调用方决定如何处理。
  static Future<ClipboardData?> getData() {
    return _enqueue<ClipboardData?>(
      () async {
        try {
          final data = await Clipboard.getData(Clipboard.kTextPlain);
          _recordSuccess();
          return data;
        } catch (e) {
          _recordFailure();
          rethrow;
        }
      },
      fallback: null,
    );
  }

  /// 写入系统剪贴板文本。失败返回 false（不抛，避免 unawaited 未处理异常）。
  static Future<bool> setText(String text) {
    return _enqueue<bool>(
      () async {
        try {
          await Clipboard.setData(ClipboardData(text: text));
          _recordSuccess();
          return true;
        } catch (e) {
          _recordFailure();
          return false;
        }
      },
      fallback: false,
    );
  }

  /// 应用重新进入前台等场景可手动清零冷却，尝试恢复。
  static void resetFailures() {
    _consecutiveFailures = 0;
    _cooldownUntil = null;
  }

  static void _recordSuccess() {
    if (_consecutiveFailures >= _maxConsecutiveFailures) {
      Log.d('ClipboardUtils] 剪贴板访问已恢复');
    }
    _consecutiveFailures = 0;
    _cooldownUntil = null;
  }

  static void _recordFailure() {
    _consecutiveFailures++;
    if (_consecutiveFailures < _maxConsecutiveFailures) return;
    // 指数退避：10s → 15s → ... → 60s，避免像现场那样每 10s 刷一次日志。
    final step = _consecutiveFailures - _maxConsecutiveFailures;
    final seconds = (_baseCooldown.inSeconds + step * 5).clamp(
      _baseCooldown.inSeconds,
      _maxCooldown.inSeconds,
    );
    _cooldownUntil = DateTime.now().add(Duration(seconds: seconds));
    // 日志降频：阈值处与每 10 次各打一条，不再每次失败都刷屏。
    if (_consecutiveFailures == _maxConsecutiveFailures ||
        _consecutiveFailures % 10 == 0) {
      Log.w('ClipboardUtils] 剪贴板访问连续失败$_consecutiveFailures次，暂停${seconds}s（锁可能被独占；若持续失败需重启应用）');
    }
  }
}
