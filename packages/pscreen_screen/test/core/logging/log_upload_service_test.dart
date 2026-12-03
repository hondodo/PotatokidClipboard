import 'dart:convert';
import 'dart:io';

import 'package:archive/archive.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pscreen_screen/app/config/app_config.dart';
import 'package:pscreen_screen/core/logging/log_file_sink.dart';
import 'package:pscreen_screen/core/logging/log_upload_service.dart';

void main() {
  late Directory tempDir;
  late HttpServer server;
  late String oldBase;
  late String oldToken;
  HttpHeaders? capturedHeaders;
  List<int>? capturedBody;

  setUp(() async {
    tempDir = await Directory.systemTemp.createTemp('log_upload_test_');
    oldBase = AppConfig.logUploadBaseUrl;
    oldToken = AppConfig.logUploadToken;
    await LogFileSink.instance.reset();
    await LogFileSink.instance.configure(tempDir);
    LogFileSink.instance.write(LogLevel.info, '[Test] 第一行');
    LogFileSink.instance.write(LogLevel.info, '[Test] 第二行');
    await LogFileSink.instance.flush();

    capturedHeaders = null;
    capturedBody = null;
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((HttpRequest req) async {
      capturedHeaders = req.headers;
      capturedBody = (await req.toList()).expand((List<int> chunk) => chunk).toList();
      req.response.headers.contentType = ContentType.json;
      req.response.write(
        jsonEncode(<String, Object?>{
          'code': 0,
          'msg': 'ok',
          'data': <String, Object?>{
            'id': 'f_test',
            'name': 'test.zip',
            'size': capturedBody!.length,
            'downloadUrl': 'http://example.test/api/files/f_test/download',
          },
        }),
      );
      await req.response.close();
    });
    AppConfig.logUploadBaseUrl = 'http://127.0.0.1:${server.port}';
    AppConfig.logUploadToken = 'unit-test-token';
  });

  tearDown(() async {
    await server.close(force: true);
    AppConfig.logUploadBaseUrl = oldBase;
    AppConfig.logUploadToken = oldToken;
    await LogFileSink.instance.reset();
    if (await tempDir.exists()) await tempDir.delete(recursive: true);
  });

  test('文件名按 flavor_应用名_设备型号_时间 消毒生成', () {
    final String name = LogUploadService.buildFileName(
      flavor: 'tv',
      appName: 'PotatoKid Screen',
      deviceModel: 'Xiaomi M2007J3SC/CN',
      now: DateTime(2026, 12, 3, 14, 52, 50),
    );
    expect(name, 'tv_PotatoKid-Screen_Xiaomi-M2007J3SCCN_20261203_145250.zip');
    expect(LogUploadService.sanitizePart(' 中/文 '), '');
  });

  test('上传 zip 含落盘日志、带服务令牌与文件名请求头', () async {
    final LogUploadResult result = await LogUploadService.upload(
      flavor: 'tv',
      appName: 'PotatoKid Screen',
    );

    expect(result.success, isTrue, reason: result.message);
    expect(result.name, matches(RegExp(r'^tv_PotatoKid-Screen_.*\.zip$')));
    expect(result.downloadUrl, contains('f_test'));
    expect(capturedHeaders!.value('x-service-token'), 'unit-test-token');
    expect(capturedHeaders!.value('x-file-name'), result.name);

    final Archive archive = ZipDecoder().decodeBytes(capturedBody!);
    expect(
      archive.files.map((ArchiveFile f) => f.name).any((String n) => n.endsWith('.log')),
      isTrue,
    );
    final String content = archive.files
        .map((ArchiveFile f) => utf8.decode(f.content as List<int>))
        .join('\n');
    expect(content, contains('[Test] 第一行'));
    expect(content, contains('[Test] 第二行'));
  });

  test('未配置令牌时不发起网络请求', () async {
    AppConfig.logUploadToken = '';
    final LogUploadResult result = await LogUploadService.upload(
      flavor: 'tv',
      appName: 'app',
    );
    expect(result.success, isFalse);
    expect(result.message, contains('LOG_UPLOAD_TOKEN'));
    expect(capturedHeaders, isNull);
  });
}
