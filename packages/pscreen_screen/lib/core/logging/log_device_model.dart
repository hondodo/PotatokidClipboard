/// 日志文件名用的设备型号来源。
///
/// Web 端没有 `dart:io` / 原生设备信息，编译期切到 stub 返回空串；
/// Android / iOS / 桌面端走 `log_device_model_io.dart`。
library;

export 'log_device_model_stub.dart'
    if (dart.library.io) 'log_device_model_io.dart';
