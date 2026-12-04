import 'package:flutter_test/flutter_test.dart';
import 'package:pscreen_screen/core/utils/system_platform.dart';

void main() {
  group('Linux os-release 发行版识别', () {
    test('ID=ubuntu → ubuntu', () {
      expect(
        systemPlatformFromOsRelease(
          'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\nVERSION_ID="22.04"',
        ),
        'ubuntu',
      );
    });

    test('ID_LIKE 含 ubuntu → ubuntu', () {
      expect(
        systemPlatformFromOsRelease('ID=pop\nID_LIKE="ubuntu debian"'),
        'ubuntu',
      );
    });

    test('普通 Linux 发行版 → linux', () {
      expect(
        systemPlatformFromOsRelease('NAME="Debian GNU/Linux"\nID=debian'),
        'linux',
      );
      expect(systemPlatformFromOsRelease('ID=fedora'), 'linux');
    });

    test('带引号与 CRLF 的 ID 也能识别', () {
      expect(systemPlatformFromOsRelease('ID="ubuntu"\r\n'), 'ubuntu');
    });

    test('空内容 / 无 ID → linux', () {
      expect(systemPlatformFromOsRelease(''), 'linux');
      expect(systemPlatformFromOsRelease('NAME=whatever'), 'linux');
    });
  });

  test('detectSystemPlatform 返回约定的小写短标识', () {
    final String value = detectSystemPlatform();
    expect(
      value,
      anyOf(<String>['windows', 'android', 'ios', 'ubuntu', 'linux', 'macos', 'web', 'unknown']),
    );
  });
}
