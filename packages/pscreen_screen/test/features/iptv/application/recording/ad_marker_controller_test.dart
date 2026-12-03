import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pscreen_screen/core/logging/log_file_sink.dart';
import 'package:pscreen_screen/features/iptv/application/recording/ad_marker_controller.dart';

void main() {
  late Directory tempDir;

  setUp(() async {
    tempDir = await Directory.systemTemp.createTemp('ad_marker_test_');
    await LogFileSink.instance.reset();
    await LogFileSink.instance.configure(tempDir);
  });

  tearDown(() async {
    await LogFileSink.instance.reset();
    if (await tempDir.exists()) await tempDir.delete(recursive: true);
  });

  test('两次按下生成一对 START/END 标记并带 HLS 快照', () async {
    final AdMarkerController marker = AdMarkerController.instance;
    expect(marker.marking, isFalse);

    marker.toggle();
    expect(marker.marking, isTrue);
    marker.toggle();
    expect(marker.marking, isFalse);

    await LogFileSink.instance.flush();
    final List<File> files = tempDir
        .listSync()
        .whereType<File>()
        .where((File f) => f.path.endsWith('.log'))
        .toList();
    final String text = await files.first.readAsString();
    expect(text, contains('[AdMarker] MARK START #1'));
    expect(text, contains('[AdMarker] MARK END #1'));
    expect(text, contains('duration='));
    expect(text, contains('gen='));
    expect(text, contains('window='));
    expect(text, contains('md5='));
  });
}
