import 'package:flutter_dotenv/flutter_dotenv.dart';

/// 环境配置，值来源于根目录 .env（通过 pubspec assets 声明）。
/// 在 main() 中调用 AppConfig.initialize() 后使用。
class AppConfig {
  const AppConfig._();

  static String baseUrl = 'https://api.example.com';
  static bool isDebug = true;
  static bool enableProxy = false;
  static bool enableDevTools = true;

  /// 是否允许手动改实时通道账号 / 口令（`.env` 的 `ENABLE_CHANGE_ACCOUNT`）。
  /// 默认关闭：账号恒为 `<flavor>.<kind>.<设备号>`，口令固定为默认值。
  static bool enableChangeAccount = false;

  /// 心知天气 V3（免费版）：key 私钥鉴权
  static String seniverseV3Key = '';
  static String seniverseWeatherHostV3 = 'https://api.seniverse.com/v3';

  /// IP 反查城市不受免费版覆盖（AP010006）时的默认回退城市。
  static String seniverseDefaultLocation = '湛江';

  /// 心知天气 V4（公钥签名验证，需购买 V4 数据产品权限）
  static String seniversePublicKey = '';
  static String seniverseSecretKey = '';
  static String seniverseWeatherHost = 'https://api.seniverse.com/v4';
  static String seniverseIpGeoHost = 'https://ipwho.is/';
  static String seniverseIpGeoHostB = 'https://ipapi.co/json/';

  /// `.env` 兜底的 ptools 账号（`TOOLS_TOKEN`）；正常情况下账号用设备号或
  /// 设置页自定义值，见 [DeviceCredentials]（core/utils/device_credentials.dart）。
  static String toolsToken = '';

  /// `.env` 兜底的 ptools 口令（`TOOLS_PASSWORD`，明文；提交前客户端做 MD5）。
  static String toolsPassword = '';

  /// 云端 HLS 中转（relay）地址前缀（`.env` 的 `REPLY_SOURCE`）。
  ///
  /// 非空时起播把源地址改写为 `relaySource + Uri.encodeComponent(源地址)`，
  /// 由云端 relay 代抓并改写分片，绕开 mpv 对 https 源走代理（CONNECT 认证）
  /// 的缺陷；留空则直连播放。
  static String relaySource = '';

  /// 「我的」页「天气城市」可选列表（不含「自动」——自动即空值，为隐式首项）。
  ///
  /// 实际取值由 DataFiles 决定（`weather_cities.txt`：git 同步结果 → 本地缓存 →
  /// 包内 assets 默认），`.env` 的 `WEATHER_CITIES` 仅作兼容兜底。
  static List<String> weatherCities = const <String>[];

  /// 日志打包上传：yuntu 业务端口（文件镜像接口在此端口，
  /// 管理页 `/files` 在 47293，两者共用同一份文件库）。
  static String logUploadBaseUrl = 'http://143.203.52.132:47292';

  /// 文件镜像接口的 `x-service-token`（与 yuntu server.config.json 的
  /// files.serviceToken 一致）。仅来自宿主 .env，不硬编码进源码。
  static String logUploadToken = '';

  static Future<void> initialize() async {
    try {
      await dotenv.load(fileName: '.env');
    } catch (_) {
      // 已初始化或资源缺失时忽略，后续读取使用 fallback
    }
    baseUrl = _readString('BASE_URL', baseUrl);
    isDebug = _readBool('IS_DEBUG', isDebug);
    enableProxy = _readBool('ENABLE_PROXY', enableProxy);
    enableDevTools = _readBool('ENABLE_DEV_TOOLS', enableDevTools);
    enableChangeAccount = _readBool('ENABLE_CHANGE_ACCOUNT', enableChangeAccount);

    seniverseV3Key = _readString('SENIVERSE_V3_KEY', seniverseV3Key);
    seniverseWeatherHostV3 = _readString('SENIVERSE_WEATHER_HOST_V3', seniverseWeatherHostV3);
    seniverseDefaultLocation = _readString('SENIVERSE_DEFAULT_LOCATION', seniverseDefaultLocation);
    seniversePublicKey = _readString('SENIVERSE_PUBLIC_KEY', seniversePublicKey);
    seniverseSecretKey = _readString('SENIVERSE_SECRET_KEY', seniverseSecretKey);
    seniverseWeatherHost = _readString('SENIVERSE_WEATHER_HOST', seniverseWeatherHost);
    seniverseIpGeoHost = _readString('SENIVERSE_IP_GEO_HOST', seniverseIpGeoHost);
    seniverseIpGeoHostB = _readString('SENIVERSE_IP_GEO_HOST_B', seniverseIpGeoHostB);

    toolsToken = _readString('TOOLS_TOKEN', toolsToken);
    toolsPassword = _readString('TOOLS_PASSWORD', toolsPassword);

    weatherCities = _readStringList('WEATHER_CITIES', weatherCities);

    logUploadBaseUrl = _readString('LOG_UPLOAD_BASE_URL', logUploadBaseUrl);
    logUploadToken = _readString('LOG_UPLOAD_TOKEN', logUploadToken);

    relaySource = _readString('REPLY_SOURCE', relaySource);
  }

  /// V3 请求用的 key：优先取显式配置的 V3 key，否则回退到私钥（二者常为同一值）。
  static String get seniverseV3KeyEffective => seniverseV3Key.isNotEmpty ? seniverseV3Key : seniverseSecretKey;

  static String _readString(String key, String fallback) {
    try {
      return dotenv.maybeGet(key) ?? fallback;
    } catch (_) {
      return fallback;
    }
  }

  static bool _readBool(String key, bool fallback) => _readString(key, fallback.toString()).toLowerCase() == 'true';

  /// 读取逗号分隔的字符串列表；空值/全空白时返回 [fallback]。
  static List<String> _readStringList(String key, List<String> fallback) {
    final String raw = _readString(key, '');
    if (raw.trim().isEmpty) return fallback;
    final List<String> items = raw.split(',').map((String s) => s.trim()).where((String s) => s.isNotEmpty).toList();
    return items.isEmpty ? fallback : items;
  }
}
