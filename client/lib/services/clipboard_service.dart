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

  /// 注意：失败计数与冷却统一由 ClipboardUtils 管理（真实 platform 调用结果驱动）。
  /// 这里曾有一套自己的计数 + timeout，失败被清零导致冷却永不生效，已删除。
  /// 自动写回节流：同一内容在窗口内只写一次系统剪贴板，切断回声环。
  static const Duration _writeThrottle = Duration(seconds: 3);
  String _lastWrittenText = '';
  DateTime? _lastWrittenAt;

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
    final now = DateTime.now();
    final normalized = normalizeLineEndings(text);

    // 节流：WS 推送高峰或回声环下，同一内容会被反复写回系统剪贴板；
    // 每次 setData 都要 OpenClipboard，是原生锁泄漏的直接诱因。
    // 同一内容在窗口内只写一次，切断 A→服务端→B→A 的循环。
    if (normalized == _lastWrittenText &&
        _lastWrittenAt != null &&
        now.difference(_lastWrittenAt!) < _writeThrottle) {
      return;
    }
    _lastWrittenText = normalized;
    _lastWrittenAt = now;

    // 只记录写入意图，不更新 _lastObservedText：
    // 系统剪贴板的实际值由轮询读回确认，写入未生效期间不会产生误判
    _recentLocalWrites.add(_LocalWrite(normalized, now));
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
    ClipboardUtils.resetFailures();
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

  /// 带防重入 + 冷却保护的轮询入口。
  ///
  /// 防重入：某次读取卡在原生层时 _checking 保持 true，后续定时器全部跳过，
  /// 不会堆积并发读取。冷却：由 ClipboardUtils 按真实调用结果触发，这里只读取
  /// 状态并跳过，不再自己计数（旧实现在这里计数，被内层 fallback 清零而失效）。
  void _safeCheckClipboard() {
    if (!_isMonitoring || _checking || ClipboardUtils.isCoolingDown) {
      return;
    }
    _checking = true;
    // 纯串行、无 timeout：绝不用 Future.timeout 伪造"完成"推进队列。
    _checkClipboard().then((_) {
      _checking = false;
    }).catchError((e) {
      _checking = false;
      // 失败计数与冷却已在 ClipboardUtils 内部处理，这里不再刷屏日志。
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
