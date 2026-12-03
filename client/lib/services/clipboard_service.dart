import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:get/get.dart';
import 'package:potatokid_clipboard/framework/utils/app_log.dart';
import 'package:potatokid_clipboard/pages/home/tabs/clipboard/repository/clipboard_repository.dart';
import 'package:potatokid_clipboard/services/settings_service.dart';
import 'package:potatokid_clipboard/user/user_service.dart';
import 'package:potatokid_clipboard/utils/clipboard_utils.dart';
import 'package:potatokid_clipboard/utils/device_utils.dart';
import 'package:potatokid_clipboard/utils/error_utils.dart';

/// 一次本地写入的记录，用于回声抑制。
class _LocalWrite {
  final String text;
  final DateTime at;

  _LocalWrite(this.text, this.at);
}

class ClipboardService extends GetxService {
  StreamController<String> clipboardTextStreamController =
      StreamController<String>.broadcast();
  Stream<String> get clipboardTextStream =>
      clipboardTextStreamController.stream;

  /// 最近一次实际从系统剪贴板读到的值（变化检测以此为准，而非"意向值"，
  /// 避免写入系统剪贴板尚未生效/被系统归一化时，轮询把旧值误判为新复制）
  String _lastObservedText = '';

  /// 最近若干次由本 App 写入系统剪贴板的内容与时间，用于识别自己的回声。
  /// 用列表而非单一值：跨设备连续同步多条时，单值只记得最后一条，
  /// 前面的写入在写队列里排队、稍后才生效，会被轮询误判为"新复制"上传，
  /// 形成 A→服务端→B→A 的回声风暴。
  final List<_LocalWrite> _recentLocalWrites = <_LocalWrite>[];
  static const int _maxRecentLocalWrites = 20;

  /// 回声抑制窗口：写入系统剪贴板后的一段时间内，读回内容与写入内容
  /// 归一化后一致的，视为自己的回声，不再上传
  static const Duration _echoSuppressWindow = Duration(seconds: 15);

  Timer? _pollingTimer;
  bool _isMonitoring = false;

  /// 轮询防重入标志：某次 Clipboard.getData 因系统剪贴板被独占而挂起时，
  /// 绝不能再发起第二个并发读取，否则会在原生层堆积 OpenClipboard 调用。
  bool _checking = false;

  /// 单次轮询读取的超时。比 ClipboardUtils 内部队列超时(3s)更宽松，
  /// 让内层先超时返回；若仍超时说明底层确实卡在剪贴板锁上，必须熔断。
  static const Duration _checkTimeout = Duration(seconds: 5);

  /// 连续失败达到阈值后暂停轮询一段时间，让系统剪贴板有机会恢复。
  static const int _maxConsecutiveFailures = 3;
  static const Duration _pollCooldown = Duration(seconds: 10);
  int _consecutivePollFailures = 0;
  DateTime? _pollCooldownUntil;

  ClipboardService() {
    syncClipboardNotPostToServer();
  }

  /// 统一换行符，消除 Windows(\r\n) 与 Linux/Android(\n) 之间的回声差异
  static String normalizeLineEndings(String text) =>
      text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');

  Future syncClipboardNotPostToServer() async {
    return ClipboardUtils.getData().then((value) {
      if (value != null && value.text != null) {
        String text = value.text!;
        if (text.isNotEmpty) {
          // 首次进入时，记录剪贴板内容，不触发监听，只有打开app后，剪贴板有内容变化时，才会触发监听，避免重复触发监听
          _lastObservedText = text;
        }
      }
    }).catchError((e) {
      Log.e('ClipboardService] 获取剪贴板内容失败: $e');
    });
  }

  /// 设置当前剪贴板内容，为避免点击app里的复制按钮，触发监听，导致重复保存
  void setCurrentClipboard(String text) {
    if (text.isEmpty) {
      return;
    }
    // 只记录写入意图，不更新 _lastObservedText：
    // 系统剪贴板的实际值由轮询读回确认，写入未生效期间不会产生误判
    final now = DateTime.now();
    _recentLocalWrites.add(_LocalWrite(normalizeLineEndings(text), now));
    if (_recentLocalWrites.length > _maxRecentLocalWrites) {
      _recentLocalWrites.removeAt(0);
    }
    unawaited(ClipboardUtils.setText(text));
  }

  /// 读回内容是否为本 App 刚写入剪贴板的回声（含系统归一化差异，如 \r\n -> \n）
  bool _isSelfEcho(String text) {
    final normalized = normalizeLineEndings(text);
    final now = DateTime.now();
    // 顺手清理过期记录，避免列表无限增长
    _recentLocalWrites
        .removeWhere((w) => now.difference(w.at) > _echoSuppressWindow);
    for (final w in _recentLocalWrites) {
      if (w.text == normalized) {
        return true;
      }
    }
    return false;
  }

  /// 启动监控
  /// 使用 Flutter 自带的 Clipboard API，通过轮询机制监控剪贴板变化
  void startMonitoring() {
    if (_isMonitoring) {
      Log.w('ClipboardService] 监控已经启动');
      return;
    }

    _isMonitoring = true;
    _consecutivePollFailures = 0;
    _pollCooldownUntil = null;
    Log.d('ClipboardService] 启动剪贴板监控（使用轮询机制）');
    syncClipboardNotPostToServer();
    _startPolling();
  }

  /// 停止监控
  void stopMonitoring() {
    if (!_isMonitoring) {
      return;
    }

    _isMonitoring = false;
    _stopPolling();
    Log.d('ClipboardService] 剪贴板监控已停止');
  }

  /// 启动轮询机制
  void _startPolling() {
    // 立即检查一次
    _safeCheckClipboard();

    // 每 600ms 轮询一次
    _pollingTimer = Timer.periodic(const Duration(milliseconds: 600), (_) {
      _safeCheckClipboard();
    });

    Log.d('ClipboardService] 轮询机制已启动，间隔: 600ms');
  }

  /// 停止轮询
  void _stopPolling() {
    _pollingTimer?.cancel();
    _pollingTimer = null;
    Log.d('ClipboardService] 轮询机制已停止');
  }

  /// 带防重入 / 超时 / 冷却保护的轮询入口。
  ///
  /// 这是防止"剪贴板被本进程独占"的关键：一旦某次读取卡在原生层，
  /// _checking 会保持 true，后续定时器全部跳过，不会堆积并发读取；
  /// 超时后再进入冷却期，彻底停止对系统剪贴板的访问直到窗口结束。
  void _safeCheckClipboard() {
    if (!_isMonitoring || _checking) {
      return;
    }
    final cooldown = _pollCooldownUntil;
    if (cooldown != null && DateTime.now().isBefore(cooldown)) {
      return;
    }
    _checking = true;
    _checkClipboard().timeout(_checkTimeout).then((_) {
      _checking = false;
      _consecutivePollFailures = 0;
    }).catchError((e) {
      _checking = false;
      _consecutivePollFailures++;
      Log.e('ClipboardService] 轮询检查剪贴板失败($e)，连续第$_consecutivePollFailures次');
      if (_consecutivePollFailures >= _maxConsecutiveFailures) {
        _pollCooldownUntil = DateTime.now().add(_pollCooldown);
        Log.w('ClipboardService] 暂停轮询 ${_pollCooldown.inSeconds}s，避免持续占用系统剪贴板');
      }
    });
  }

  /// 检查剪贴板内容
  Future<void> _checkClipboard() async {
    // 系统限制，只有在应用处于前台时才能访问剪贴板；如果处于后台，剪贴板返回内容为null(Android 10+)
    // 走统一串行队列，避免读写并发交错导致原生层 OpenClipboard 不配对。
    final ClipboardData? data = await ClipboardUtils.getData();
    if (data != null && data.text != null) {
      String text = data.text!;
      if (text.isNotEmpty && _lastObservedText != text) {
        // 以实际读回值为准更新基准，之后相同内容不会再被判定为变化
        _lastObservedText = text;
        // 自己刚写入剪贴板的内容（含系统归一化差异）不视为新复制，避免回声上传
        if (_isSelfEcho(text)) {
          return;
        }
        // 如果是ios，那么要设置剪贴板内容，否则会一直提示获取剪贴板的来源
        if (DeviceUtils.instance.isMobile()) {
          await ClipboardUtils.setText(text);
        }
        _handleClipboardChange(text);
      }
    }
  }

  /// 处理剪贴板变化
  void _handleClipboardChange(String text) {
    Log.d(
        'ClipboardService] 剪贴板内容变化: ${text.length > 50 ? "${text.substring(0, 50)}..." : text}');

    if (clipboardTextStreamController.isClosed) {
      Log.w('ClipboardService] StreamController 已关闭，无法发送数据');
      return;
    }

    clipboardTextStreamController.add(text);

    if (!Get.find<UserService>().hasLogin) {
      debugPrint('ClipboardService] 未登录，不保存剪贴板内容');
      return;
    }
    Get.find<SettingsService>().isUploadingClipboard.value = true;
    Get.find<SettingsService>().isUploadingClipboardFailed.value = false;
    Get.find<ClipboardRepository>().setClipboard(text).catchError((e) {
      Log.e('ClipboardService] 保存剪贴板内容失败: $e');
      ErrorUtils.showErrorToast(e);
      Get.find<SettingsService>().isUploadingClipboardFailed.value = true;
    }).whenComplete(() {
      Get.find<SettingsService>().isUploadingClipboard.value = false;
    });
  }

  @override
  void onClose() {
    stopMonitoring();
    clipboardTextStreamController.close();
    super.onClose();
  }

  String get lastClipboardText => _lastObservedText;
}
