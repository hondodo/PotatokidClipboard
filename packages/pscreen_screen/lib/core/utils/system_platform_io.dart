import 'dart:io' show File, Platform;

import 'package:pscreen_screen/core/utils/system_platform_format.dart'
    show systemPlatformFromOsRelease;

/// 当前系统的标准标识（windows/android/ios/ubuntu/linux/macos/unknown）。
String detectSystemPlatform() {
  if (Platform.isWindows) return 'windows';
  if (Platform.isAndroid) return 'android';
  if (Platform.isIOS) return 'ios';
  if (Platform.isMacOS) return 'macos';
  if (Platform.isLinux) return _linuxPlatform();
  return 'unknown';
}

/// Linux 读 /etc/os-release 区分 Ubuntu；读不到就按 linux 上报。
String _linuxPlatform() {
  try {
    final String content = File('/etc/os-release').readAsStringSync();
    return systemPlatformFromOsRelease(content);
  } catch (_) {
    return 'linux';
  }
}
