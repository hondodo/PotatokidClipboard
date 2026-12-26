import 'dart:async';
import 'dart:convert';

import 'package:pscreen_home/core/server/server_api.dart';
import 'package:pscreen_home/features/home/domain/models/device_type_dictionary.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 设备类型字典的运行时持有者：内置 fallback 立即可用，后台异步用服务端规则覆盖。
///
/// 设计取舍：
/// - 构造即用 fallback，保证首页文案/标签不依赖网络；
/// - 启动先恢复上一次成功拉取的本地缓存，再异步向服务端刷新；刷新失败也不退回空白 fallback；
/// - [refresh] 失败带短暂冷却，由心跳/WS 配置帧持续补拉直到成功；
/// - 显式分类映射（HA device_id → deviceType）更新后，下一帧 Summary 即生效。
class DeviceTypeStore {
  DeviceTypeStore(this._api, {this.retryCooldown = _retryCooldown});

  static const String _cacheKey = 'device_types_cache_v1';
  static const Duration _retryCooldown = Duration(seconds: 20);

  final ServerApiClient _api;
  final Duration retryCooldown;

  DeviceTypeDictionary _dictionary = DeviceTypeDictionary();
  DeviceTypeDictionary get dictionary => _dictionary;

  /// 是否已成功加载过服务端字典（本地缓存恢复或在线拉取成功）。
  bool _loaded = false;
  bool get isLoaded => _loaded;

  DateTime? lastUpdated;

  Future<bool>? _inFlight;
  DateTime? _lastFailure;

  /// 恢复上次成功拉取的字典缓存；避免大响应偶发失败导致整屏退回默认卡。
  Future<void> restoreCache() async {
    try {
      final SharedPreferences prefs = await SharedPreferences.getInstance();
      final String? raw = prefs.getString(_cacheKey);
      if (raw == null || raw.isEmpty) return;
      final dynamic decoded = jsonDecode(raw);
      if (decoded is! Map<String, dynamic>) return;
      _dictionary = DeviceTypeDictionary.fromApiJson(decoded);
      DeviceTypeDictionary.active = _dictionary;
      _loaded = true;
    } catch (_) {
      /* 缓存损坏时忽略，等待服务端刷新 */
    }
  }

  /// 从服务端刷新字典；返回是否成功。任何失败都保留现有（缓存 / fallback）字典。
  Future<bool> refresh() async {
    if (!_api.isConfigured) return false;
    final DateTime? last = _lastFailure;
    if (last != null && DateTime.now().difference(last) < retryCooldown) return false;
    final Future<bool>? pending = _inFlight;
    if (pending != null) return pending;
    final Future<bool> task = _refreshOnce();
    _inFlight = task;
    try {
      return await task;
    } finally {
      _inFlight = null;
    }
  }

  Future<bool> _refreshOnce() async {
    try {
      final Map<String, dynamic> data = await _api.fetchDeviceTypes();
      _dictionary = DeviceTypeDictionary.fromApiJson(data);
      DeviceTypeDictionary.active = _dictionary;
      _loaded = true;
      lastUpdated = DateTime.now();
      _lastFailure = null;
      try {
        final SharedPreferences prefs = await SharedPreferences.getInstance();
        await prefs.setString(_cacheKey, jsonEncode(data));
      } catch (_) {
        /* 缓存写入失败不影响内存字典 */
      }
      return true;
    } catch (_) {
      _lastFailure = DateTime.now();
      return false;
    }
  }
}
