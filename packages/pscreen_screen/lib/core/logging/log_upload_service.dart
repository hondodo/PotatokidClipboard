import 'dart:io';

import 'package:archive/archive.dart';
import 'package:dio/dio.dart';
import 'package:pscreen_screen/app/config/app_config.dart';
import 'package:pscreen_screen/core/logging/log_device_model.dart';
import 'package:pscreen_screen/core/logging/log_file_sink.dart';
import 'package:pscreen_screen/core/logging/log_service.dart';

/// 一次日志上传的结果（UI 直接展示 [message]）。
class LogUploadResult {
  const LogUploadResult({
    required this.success,
    required this.message,
    this.name = '',
    this.downloadUrl,
    this.fileCount = 0,
    this.bytes = 0,
  });

  final bool success;
  final String message;
  final String name;
  final String? downloadUrl;
  final int fileCount;
  final int bytes;
}

/// 把本地持久化日志打成 zip 并上传到 yuntu 文件镜像。
///
/// 命名：`flavor_appname_设备型号_时间.zip`（各段做文件名消毒，避免中文/空格
/// 让电视端与后台检索困难）。上传走既有 `POST /api/files/mirror`，令牌只从
/// `.env` 读取（[AppConfig.logUploadToken]），源码不硬编码。
class LogUploadService {
  LogUploadService._();

  static const LogService _log = LogService();

  /// 供 UI 显示「上传中」状态；单飞，重复点击直接复用同一次 Future。
  static Future<LogUploadResult>? _inflight;

  static Future<LogUploadResult> upload({
    required String flavor,
    String? appName,
  }) {
    final Future<LogUploadResult>? running = _inflight;
    if (running != null) return running;
    final Future<LogUploadResult> task = _upload(flavor: flavor, appName: appName);
    _inflight = task;
    return task.whenComplete(() => _inflight = null);
  }

  static Future<LogUploadResult> _upload({
    required String flavor,
    String? appName,
  }) async {
    final String token = AppConfig.logUploadToken.trim();
    if (token.isEmpty) {
      return const LogUploadResult(
        success: false,
        message: '未配置 LOG_UPLOAD_TOKEN，无法上传日志',
      );
    }

    try {
      // 等业务日志写完再打包，避免漏掉最后几行；上传自身的日志随后再写。
      await LogFileSink.instance.idle;
      final Directory? dir = LogFileSink.instance.directory;
      if (dir == null || !await dir.exists()) {
        return const LogUploadResult(
          success: false,
          message: '日志目录尚未就绪',
        );
      }
      final List<File> files = collectLogFiles(dir);
      if (files.isEmpty && LogFileSink.instance.dumpBuffered().isEmpty) {
        return const LogUploadResult(success: false, message: '暂无日志文件');
      }

      final String model = await currentDeviceModel();
      final String name = buildFileName(
        flavor: flavor,
        appName: appName ?? '',
        deviceModel: model,
        now: DateTime.now(),
      );
      final Archive archive = Archive();
      for (final File file in files) {
        try {
          final String content = await file.readAsString();
          archive.addFile(ArchiveFile.string(_entryName(file), content));
        } catch (e) {
          _log.warn('[LogUpload] 跳过无法读取的日志 ${file.path}: $e');
        }
      }
      final String buffered = LogFileSink.instance.dumpBuffered();
      if (buffered.isNotEmpty) {
        archive.addFile(ArchiveFile.string('buffered.log', buffered));
      }
      if (archive.files.isEmpty) {
        return const LogUploadResult(success: false, message: '日志内容为空');
      }
      final List<int> zipBytes = ZipEncoder().encodeBytes(archive);
      final int size = zipBytes.length;
      _log.info(
        '[LogUpload] 打包完成 name=$name files=${archive.files.length} bytes=$size',
      );

      final Dio dio = Dio(
        BaseOptions(
          connectTimeout: const Duration(seconds: 15),
          receiveTimeout: const Duration(seconds: 60),
        ),
      );
      final Response<dynamic> response = await dio.post<dynamic>(
        '${AppConfig.logUploadBaseUrl.replaceAll(RegExp(r"/+$"), "")}/api/files/mirror',
        data: zipBytes,
        options: Options(
          headers: <String, dynamic>{
            'Content-Type': 'application/octet-stream',
            'X-File-Name': name,
            'X-Service-Token': token,
            'X-Origin-Server': 'pscreen-logs',
            'X-Origin-Path': '$flavor/$name',
          },
        ),
      );
      final Object? body = response.data;
      final Object? data = body is Map ? body['data'] : null;
      if (body is! Map || body['code'] != 0) {
        final String msg = body is Map ? '${body['msg']}' : '服务端返回异常';
        _log.error('[LogUpload] 上传失败: $msg');
        return LogUploadResult(success: false, message: '上传失败：$msg');
      }
      final String downloadUrl =
          data is Map ? '${data['downloadUrl'] ?? ''}' : '';
      final String message = '已上传 $name（${_formatBytes(size)}）';
      _log.info('[LogUpload] $message url=$downloadUrl');
      return LogUploadResult(
        success: true,
        message: message,
        name: name,
        downloadUrl: downloadUrl.isEmpty ? null : downloadUrl,
        fileCount: archive.files.length,
        bytes: size,
      );
    } catch (e) {
      _log.error('[LogUpload] 上传异常', error: e);
      return LogUploadResult(success: false, message: '上传失败：$e');
    }
  }

  /// 目录里由 [LogFileSink] 产出的日志，按文件名排序（旧 → 新）。
  static List<File> collectLogFiles(Directory dir) {
    final List<File> files = dir
        .listSync()
        .whereType<File>()
        .where((File f) {
          final String name = f.uri.pathSegments.isEmpty
              ? ''
              : f.uri.pathSegments.last;
          return name.startsWith(LogFileSink.filePrefix) &&
              name.endsWith('.log');
        })
        .toList();
    files.sort((File a, File b) => a.path.compareTo(b.path));
    return files;
  }

  static String _entryName(File file) {
    final List<String> parts = file.uri.pathSegments;
    return parts.isEmpty ? 'log.log' : parts.last;
  }

  /// 生成 `tv_potatokid_screen_Xiaomi-M2007J3SC_20261203_145500.zip`。
  static String buildFileName({
    required String flavor,
    required String appName,
    required String deviceModel,
    required DateTime now,
  }) {
    final String y = '${now.year}';
    final String mo = now.month.toString().padLeft(2, '0');
    final String d = now.day.toString().padLeft(2, '0');
    final String h = now.hour.toString().padLeft(2, '0');
    final String mi = now.minute.toString().padLeft(2, '0');
    final String s = now.second.toString().padLeft(2, '0');
    final String base = <String>[
      sanitizePart(flavor),
      sanitizePart(appName),
      sanitizePart(deviceModel),
      '$y$mo${d}_$h$mi$s',
    ]
        .where((String part) => part.isNotEmpty)
        .join('_');
    return '$base.zip';
  }

  /// 文件名单段消毒：只留 `[A-Za-z0-9._-]`，空格转 `-`，限长 48。
  static String sanitizePart(String raw) {
    final String cleaned = raw
        .trim()
        .replaceAll(RegExp(r'\s+'), '-')
        .replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '');
    if (cleaned.isEmpty) return '';
    return cleaned.length > 48 ? cleaned.substring(0, 48) : cleaned;
  }

  static String _formatBytes(int bytes) =>
      bytes >= 1024 * 1024
          ? '${(bytes / 1024 / 1024).toStringAsFixed(2)}MB'
          : '${(bytes / 1024).toStringAsFixed(1)}KB';
}
