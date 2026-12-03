import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pscreen_screen/core/logging/log_file_sink.dart';

void main() {
  late Directory tempDir;
  late LogFileSink sink;

  setUp(() async {
    tempDir = await Directory.systemTemp.createTemp('log_sink_test_');
    sink = LogFileSink.instance;
    await sink.reset();
    sink.freeBytesProvider = null;
  });

  tearDown(() async {
    await sink.reset();
    sink.freeBytesProvider = null;
    if (await tempDir.exists()) {
      await tempDir.delete(recursive: true);
    }
  });

  List<File> logFiles() => tempDir
      .listSync()
      .whereType<File>()
      .where((File f) => f.path.endsWith('.log'))
      .toList();

  Future<String> readCurrent() async {
    final List<File> files = logFiles();
    return files.isEmpty ? '' : await files.first.readAsString();
  }

  test('路径未就绪时先进内存缓冲，最多 200 条', () async {
    for (int i = 0; i < 250; i++) {
      sink.write(LogLevel.info, '[Test] 第$i条');
    }
    expect(logFiles(), isEmpty);
    await sink.configure(tempDir);
    await sink.flush();

    final String text = await readCurrent();
    final List<String> lines = text
        .split('\n')
        .where((String l) => l.isNotEmpty)
        .toList();
    // 250 条里只保留最后 200 条（前 50 条被裁掉）。
    expect(lines.length, 200);
    expect(text, contains('第249条'));
    expect(text, isNot(contains('第0条')));
  });

  test('落盘格式为 [时间][级别][tag]内容', () async {
    await sink.configure(tempDir);
    sink.write(LogLevel.info, '[HlsProxy] playlist rewritten: 8片');
    sink.write(LogLevel.error, '[Test] 出错了');
    await sink.flush();

    final String text = await readCurrent();
    final List<String> lines = text
        .split('\n')
        .where((String l) => l.isNotEmpty)
        .toList();
    expect(lines.length, 2);
    expect(
      lines[0],
      matches(
        r'^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\]\[info\]\[HlsProxy\] playlist rewritten: 8片$',
      ),
    );
    expect(lines[1], contains('[error][Test] 出错了'));
  });

  test('每次 configure 都新开一份 session 文件', () async {
    await sink.configure(tempDir);
    sink.write(LogLevel.info, '[Test] 第一次');
    await sink.flush();
    expect(logFiles(), hasLength(1));

    await sink.configure(tempDir);
    sink.write(LogLevel.info, '[Test] 第二次');
    await sink.flush();
    expect(logFiles(), hasLength(2));
  });

  test('超过 5MB 轮转，且目录内最多保留 5 份', () async {
    await sink.configure(tempDir);
    // 单条约 1MB，写 27 条 → 至少 5 轮转，触发删除最旧。
    final String blob = 'x' * (1024 * 1024);
    for (int i = 0; i < 27; i++) {
      sink.write(LogLevel.info, '[Test] $blob');
    }
    await sink.flush();

    final List<File> files = logFiles();
    expect(files.length, 5, reason: '最多保留 5 份');
    final int totalBytes = files.fold<int>(
      0,
      (int sum, File f) => sum + f.statSync().size,
    );
    expect(totalBytes, lessThan(5 * 6 * 1024 * 1024));
  });

  test('空间不足时降级为内存缓冲，不写文件', () async {
    sink.freeBytesProvider = () async => 0; // 低于 minFreeBytes
    await sink.configure(tempDir);
    sink.write(LogLevel.info, '[Test] 空间不足时这条');
    await sink.flush();

    expect(logFiles(), isEmpty);
    expect(sink.isSpaceLow, isTrue);
  });

  test('错误写入带堆栈', () async {
    await sink.configure(tempDir);
    sink.writeError(
      StateError('boom'),
      StackTrace.fromString('stack-line'),
      tag: 'flutter.zone',
    );
    await sink.flush();

    final String text = await readCurrent();
    expect(text, contains('[error][flutter.zone] 未捕获异常: Bad state: boom'));
    expect(text, contains('stack-line'));
  });
}
