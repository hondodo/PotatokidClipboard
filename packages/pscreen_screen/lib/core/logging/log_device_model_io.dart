import 'dart:io';

import 'package:device_info_plus/device_info_plus.dart';
import 'package:pscreen_screen/core/utils/desktop_device_model.dart';

/// 设备型号：只用于日志 zip 文件名，失败返回空串（不阻断上传）。
///
/// Android 取 `brand + model`（如 `Xiaomi M2007J3SC`），比单取 model 更容易
/// 在多台同型号盒子中区分设备；桌面端复用既有注册表 / sysfs 采集逻辑。
Future<String> currentDeviceModel() async {
  try {
    if (Platform.isAndroid) {
      final AndroidDeviceInfo info = await DeviceInfoPlugin().androidInfo;
      return <String>[info.brand, info.model]
          .where((String part) => part.trim().isNotEmpty)
          .join(' ');
    }
    if (Platform.isIOS) {
      final IosDeviceInfo info = await DeviceInfoPlugin().iosInfo;
      return info.utsname.machine;
    }
  } catch (_) {
    // 插件未注册 / 权限异常：继续走桌面兜底。
  }
  try {
    return await desktopDeviceModel();
  } catch (_) {
    return '';
  }
}
