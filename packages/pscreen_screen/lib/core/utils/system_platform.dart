/// 统一系统标识：供 WS 握手与 HTTP 注册/心跳上报，服务端写入 machines.platform。
///
/// 取值固定为小写短标识：`windows` / `android` / `ios` / `ubuntu` / `linux` /
/// `macos` / `web`；未知环境返回 `unknown`。Linux 读 `/etc/os-release` 的
/// `ID` 区分 Ubuntu 与普通 Linux（容器/无权限时回落 `linux`）。
///
/// Web 无 `dart:io`，编译期切到 stub 恒返回 `web`；其余平台走 io 实现。
library;

export 'system_platform_format.dart' show systemPlatformFromOsRelease;
export 'system_platform_stub.dart'
    if (dart.library.io) 'system_platform_io.dart';
