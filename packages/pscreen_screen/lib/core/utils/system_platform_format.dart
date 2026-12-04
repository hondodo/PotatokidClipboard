/// Linux 发行版标识解析（纯字符串处理，不依赖 dart:io，便于单测）。
library;

/// 从 `/etc/os-release` 文本内容判断 Linux 发行版标识。
///
/// 只认 Ubuntu（`ID=ubuntu` / `ID_LIKE` 含 ubuntu）→ `ubuntu`，其余 → `linux`。
String systemPlatformFromOsRelease(String content) {
  String? id;
  String? idLike;
  for (final String line in content.split('\n')) {
    final int eq = line.indexOf('=');
    if (eq <= 0) continue;
    final String key = line.substring(0, eq).trim();
    String value = line.substring(eq + 1).trim();
    if (value.length >= 2 &&
        (value.startsWith('"') && value.endsWith('"') ||
            value.startsWith("'") && value.endsWith("'"))) {
      value = value.substring(1, value.length - 1);
    }
    if (key == 'ID') id ??= value.toLowerCase();
    if (key == 'ID_LIKE') idLike ??= value.toLowerCase();
  }
  if (id == 'ubuntu' ||
      (idLike ?? '').split(RegExp(r'\s+')).contains('ubuntu')) {
    return 'ubuntu';
  }
  return 'linux';
}
