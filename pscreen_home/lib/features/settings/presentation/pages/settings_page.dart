import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart' hide ConnectionState;
import 'package:flutter_bloc/flutter_bloc.dart';
import 'package:go_router/go_router.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:pscreen_home/app/config/ha_config.dart';
import 'package:pscreen_home/app/config/app_flavor.dart';
import 'package:pscreen_home/core/di/injection.dart';
import 'package:pscreen_home/core/device/device_identity.dart';
import 'package:pscreen_home/core/network/ha_ws_client.dart';
import 'package:pscreen_home/core/router/route_names.dart';
import 'package:pscreen_home/core/screensaver/screensaver_controller.dart';
import 'package:pscreen_home/core/server/account_session.dart';
import 'package:pscreen_home/core/server/device_reporter.dart';
import 'package:pscreen_home/core/storage/settings_store.dart';
import 'package:pscreen_home/core/wallpaper/wallpaper_controller.dart';
import 'package:pscreen_home/features/connection/application/bloc/connection_bloc.dart';
import 'package:pscreen_home/features/connection/application/bloc/connection_event.dart';
import 'package:pscreen_home/features/connection/application/bloc/connection_state.dart';
import 'package:pscreen_home/features/home/application/metric_history.dart';
import 'package:pscreen_home/features/remote_control/core/control_log.dart';
import 'package:pscreen_home/features/settings/presentation/widgets/realtime_status_section.dart';
import 'package:pscreen_home/features/settings/presentation/widgets/recording_settings_section.dart';
import 'package:pscreen_home/features/update/presentation/update_pill.dart';
import 'package:pscreen_screen/app/config/app_config.dart';
import 'package:pscreen_screen/core/media/sleep_timer_controller.dart';
import 'package:pscreen_screen/core/logging/log_upload_service.dart';
import 'package:pscreen_screen/core/network/realtime_channel.dart';
import 'package:pscreen_screen/core/update/app_update_controller.dart';
import 'package:pscreen_screen/core/update/app_update_installer.dart';
import 'package:pscreen_screen/core/utils/account_profile_api.dart';
import 'package:pscreen_screen/core/utils/app_settings.dart';
import 'package:pscreen_screen/core/utils/app_version.dart';
import 'package:pscreen_screen/core/utils/client_info.dart';
import 'package:pscreen_screen/core/utils/device_credentials.dart';
import 'package:pscreen_screen/features/weather/application/bloc/weather_bloc.dart';
import 'package:pscreen_screen/features/weather/application/bloc/weather_event.dart';

/// 设置页：Home Assistant 连接配置（地址 + 长期访问令牌）。
///
/// - 输入框回显**生效值**：持久化覆盖 > `.env`（默认即 localhost）；
/// - 保存时：非空输入存入 `SettingsStore` 作为覆盖，**清空保存则删除覆盖
///   回落 `.env`**；生效值发生变化时触发 `Reconnect` 断开重建连接，
///   连接就绪后主页自动重新加载（刷新）；
/// - 底部实时显示连接状态，便于换地址后确认是否连通。
class SettingsPage extends StatefulWidget {
  const SettingsPage({super.key});

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> {
  late final TextEditingController _hostController;
  late final TextEditingController _tokenController;
  late final TextEditingController _serverController;
  late final TextEditingController _remoteAccountController;
  late final TextEditingController _remoteTokenController;
  late final TextEditingController _displayNameController;
  late final TextEditingController _deviceNameController;
  bool _tokenVisible = false;
  bool _saving = false;
  late int _sampleSeconds;
  late int _screensaverMinutes;
  late final WallpaperController _wallpaper;
  late final TextEditingController _wallpaperApiController;
  late bool _wallpaperEnabled;
  late int _wallpaperMinutes;

  /// 天气城市（空串 = 自动，按出口 IP 定位）。
  String _weatherCity = AppSettings.instance.weatherCity;

  /// 播放器解码方式：true = 硬解（HWDEC），false = 软解（默认，与电视端一致）。
  bool _hwdecEnabled = AppSettings.instance.hwdecEnabled;

  /// 日志上传状态（按钮旁展示，保留最后一次结果便于确认）。
  final ValueNotifier<String?> _logUploadMsg = ValueNotifier<String?>(null);
  bool _logUploading = false;

  @override
  void initState() {
    super.initState();
    final SettingsStore store = Injection.get<SettingsStore>();
    _hostController = TextEditingController(text: HaConfig.haHost);
    _tokenController = TextEditingController(text: HaConfig.haToken);
    _serverController = TextEditingController(text: HaConfig.serverBaseUrl);
    _sampleSeconds = store.powerSampleSeconds;
    _screensaverMinutes = Injection.get<ScreensaverController>().minutes;
    _wallpaper = Injection.get<WallpaperController>();
    _wallpaperEnabled = _wallpaper.enabled;
    _wallpaperMinutes = _wallpaper.minutes;
    _wallpaperApiController = TextEditingController(text: _wallpaper.apiUrl);
    _remoteAccountController = TextEditingController(
      text: AppSettings.instance.remoteAccount,
    );
    _remoteTokenController = TextEditingController(
      text: AppSettings.instance.remotePassword,
    );
    _displayNameController = TextEditingController(
      text: AppSettings.instance.displayName,
    );
    _deviceNameController = TextEditingController(
      text: AppSettings.instance.deviceLabel,
    );
    // 天气城市由共享包 AppSettings 持久化：确保首次加载完成后再回显。
    AppSettings.instance.ensureLoaded().then((_) {
      if (!mounted) return;
      setState(() {
        _weatherCity = AppSettings.instance.weatherCity;
        _hwdecEnabled = AppSettings.instance.hwdecEnabled;
        if (_displayNameController.text.isEmpty) {
          _displayNameController.text = AppSettings.instance.displayName;
        }
        if (_deviceNameController.text.isEmpty) {
          _deviceNameController.text = AppSettings.instance.deviceLabel;
        }
      });
    });
  }

  @override
  void dispose() {
    _hostController.dispose();
    _tokenController.dispose();
    _serverController.dispose();
    _remoteAccountController.dispose();
    _remoteTokenController.dispose();
    _displayNameController.dispose();
    _deviceNameController.dispose();
    _wallpaperApiController.dispose();
    _logUploadMsg.dispose();
    super.dispose();
  }

  /// 保存：持久化输入 → 更新生效值 → 生效值变化时重连刷新。
  Future<void> _save() async {
    final String hostInput = _hostController.text.trim();
    final String tokenInput = _tokenController.text.trim();
    final String serverInput = _serverController.text.trim();

    // 覆盖语义：与 .env 默认值相同（或清空）= 不覆盖，保持跟随 .env；
    // 不同才存持久化。生效值据此归一化后与当前生效值比较，判定是否刷新。
    final String hostPersist = hostInput == HaConfig.envHost ? '' : hostInput;
    final String tokenPersist = tokenInput == HaConfig.envToken
        ? ''
        : tokenInput;
    final String serverPersist = serverInput == HaConfig.envServerBaseUrl
        ? ''
        : serverInput;
    final String newHost = hostPersist.isEmpty ? HaConfig.envHost : hostPersist;
    final String newToken = tokenPersist.isEmpty
        ? HaConfig.envToken
        : tokenPersist;
    final bool changed =
        newHost != HaConfig.haHost || newToken != HaConfig.haToken;
    final bool serverChanged = serverPersist != HaConfig.serverBaseUrl;

    setState(() => _saving = true);
    final SettingsStore store = Injection.get<SettingsStore>();
    await store.save(host: hostPersist, token: tokenPersist);
    await store.saveServerBaseUrl(serverPersist);
    // 从存储回读（保证与实际持久化结果一致，失败时自动回落）
    HaConfig.applyOverrides(
      host: store.hostOverride,
      token: store.tokenOverride,
      serverBaseUrl: store.serverBaseUrlOverride,
    );
    if (!mounted) return;
    setState(() => _saving = false);

    // 回显生效值：清空保存后输入框显示回落的 .env 值
    _hostController.text = HaConfig.haHost;
    _tokenController.text = HaConfig.haToken;
    _serverController.text = HaConfig.serverBaseUrl;

    if (changed) {
      context.read<ConnectionBloc>().add(const Reconnect());
    }
    if (serverChanged && mounted) {
      // 重新注册设备并同步布局；失败只记日志，不阻塞设置页。
      unawaited(Injection.get<DeviceReporter>().reinitialize());
    }
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            changed
                ? '已保存，正在用新配置重新连接…'
                : (serverChanged ? '已保存，正在重新同步设备配置…' : '已保存'),
          ),
          behavior: SnackBarBehavior.floating,
        ),
      );
  }

  /// 保存实时通道账号 / 口令，并立即重连（失败仅提示，不阻断中控台）。
  ///
  /// 仅调试开关打开时可达：账号留空 = 固定派生账号（flavor.kind.设备号），
  /// 口令留空 = 默认 123456。重连顺序与启动一致：先 HTTP 登录（账号不存在时
  /// 按默认口令自动建档），再连 ws，否则 ws 握手会因「账号不存在」被拒。
  Future<void> _saveRemoteCredentials() async {
    final String account = _remoteAccountController.text.trim();
    final String password = _remoteTokenController.text.trim().isEmpty
        ? DeviceCredentials.defaultPassword
        : _remoteTokenController.text.trim();
    await AppSettings.instance.setDisplayName(_displayNameController.text);
    await AppSettings.instance.setRemoteAccount(account);
    await AppSettings.instance.setRemotePassword(password);

    // 立即用新凭据重连，让当前会话生效（失败只提示，不阻断中控台）。
    final RealtimeChannel channel = Injection.get<RealtimeChannel>();
    bool ok = false;
    await channel.disconnect();
    try {
      // 先 HTTP 登录完成账号建档（失败返回 false，不阻断：ws 侧独立报错）。
      await AccountSession.loginWithSaved();
      final ClientInfo info = await ClientInfo.current();
      // ws 恒用设备派生号；家长号只作 principal 附加（仅 parent flavor）。
      final String principal = AppFlavorConfig.isParentOnly
          ? (await DeviceCredentials.account()).trim()
          : '';
      await channel
          .connect(
            account: await DeviceCredentials.channelAccount(),
            token: DeviceCredentials.channelPasswordMd5(),
            principal: principal,
            principalToken: principal.isNotEmpty
                ? DeviceCredentials.passwordMd5()
                : '',
            // 与心跳注册同源（android_/gen_ 前缀），服务端据此回写 admin 设备表。
            deviceId: await DeviceIdentity.deviceId(),
            role: 'controller',
            // 家长端默认 `parent`，其余 `home`；服务端据此在 roster 回显设备类型。
            kind: AppFlavorConfig.deviceKind,
            name: AppFlavorConfig.deviceName,
            app: info.app,
            version: info.version,
            build: info.build,
            // 型号/平台只随连接上报一次，服务端回写 admin 设备表。
            model: await DeviceIdentity.model(),
            platform: kIsWeb ? 'web' : defaultTargetPlatform.name,
          )
          .timeout(
            const Duration(seconds: 25),
            onTimeout: () {
              throw const RealtimeException(-3, '连接超时');
            },
          );
      ok = true;
    } catch (e) {
      ControlLog.e('[实时通道] 连接失败: $e');
    }
    // 新账号登录后再同步展示名（调试包允许改账号，cookie 已是新账号）。
    if (ok) {
      await AccountProfileApi.updateDisplayName(_displayNameController.text);
    }

    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            account.isEmpty
                ? (ok ? '已恢复固定派生账号' : '已恢复固定派生账号，暂未连接成功')
                : (ok ? '已保存遥控配置' : '已保存，暂未连接成功（断网时自动重试）'),
          ),
          behavior: SnackBarBehavior.floating,
        ),
      );
  }

  /// 保存展示名：仅影响展示，不改账号与连接。
  Future<void> _saveDisplayName() async {
    final String name = _displayNameController.text.trim();
    await AppSettings.instance.setDisplayName(name);
    final bool synced = await AccountProfileApi.updateDisplayName(name);
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            synced ? '名称已保存（仅展示，不影响账号与连接）' : '名称已保存到本机，服务端同步失败（联网后重试）',
          ),
          behavior: SnackBarBehavior.floating,
        ),
      );
  }

  /// 保存设备名称：写入服务端 machines.json 的 machine.name（全局可见，
  /// 遥控列表/插入实体弹窗都显示它），不影响上报通道（deviceId / commAccount）。
  Future<void> _saveDeviceName() async {
    final String name = _deviceNameController.text.trim();
    await AppSettings.instance.setDeviceLabel(name);
    final bool synced = await AccountProfileApi.updateMachineName(name);
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            synced
                ? (name.isEmpty ? '设备名称已清除' : '设备名称已保存（遥控列表将显示此名）')
                : '设备名称已保存到本机，服务端同步失败（联网后重试）',
          ),
          behavior: SnackBarBehavior.floating,
        ),
      );
  }

  /// 选择功率采样间隔：持久化并即时生效（运行中调整采样周期）。
  Future<void> _applySampleSeconds(int seconds) async {
    setState(() => _sampleSeconds = seconds);
    final SettingsStore store = Injection.get<SettingsStore>();
    await store.savePowerSampleSeconds(seconds);
    Injection.get<MetricSampler>().setInterval(Duration(seconds: seconds));
  }

  /// 选择屏保空闲时长：持久化并立即重置全局计时。
  Future<void> _applyScreensaverMinutes(int minutes) async {
    setState(() => _screensaverMinutes = minutes);
    await Injection.get<ScreensaverController>().setMinutes(minutes);
  }

  /// 壁纸开关：立即生效并持久化。
  Future<void> _applyWallpaperEnabled(bool enabled) async {
    setState(() => _wallpaperEnabled = enabled);
    await _wallpaper.setEnabled(enabled);
  }

  /// 壁纸刷新间隔：立即生效并持久化。
  Future<void> _applyWallpaperMinutes(int minutes) async {
    setState(() => _wallpaperMinutes = minutes);
    await _wallpaper.setMinutes(minutes);
  }

  /// 保存壁纸 API；只接受 http/https 地址，空输入恢复默认风景接口。
  Future<void> _saveWallpaperApi() async {
    final String input = _wallpaperApiController.text.trim();
    if (input.isNotEmpty) {
      final Uri? uri = Uri.tryParse(input);
      if (uri == null || !(uri.isScheme('http') || uri.isScheme('https'))) {
        if (!mounted) return;
        ScaffoldMessenger.of(context)
          ..hideCurrentSnackBar()
          ..showSnackBar(
            const SnackBar(
              content: Text('壁纸 API 需要 http/https 地址'),
              behavior: SnackBarBehavior.floating,
            ),
          );
        return;
      }
    }

    await _wallpaper.setApiUrl(input);
    if (!mounted) return;
    _wallpaperApiController.text = _wallpaper.apiUrl;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        const SnackBar(
          content: Text('已保存壁纸 API'),
          behavior: SnackBarBehavior.floating,
        ),
      );
  }

  /// 恢复默认的 Uapis 风景接口。
  Future<void> _resetWallpaperApi() async {
    _wallpaperApiController.text = SettingsStore.defaultWallpaperApiUrl;
    await _saveWallpaperApi();
  }

  /// 切换天气城市：持久化并立即重新拉取；「自动」传空串（按出口 IP 定位）。
  ///
  /// 数据写入共享包的 [AppSettings]，天气页与中控台标题读的是同一个
  /// [WeatherBloc]，所以切换后两处同时更新。
  Future<void> _applyWeatherCity(String city) async {
    if (city == _weatherCity) return;
    setState(() => _weatherCity = city);
    await AppSettings.instance.setWeatherCity(city);
    if (!mounted) return;
    context.read<WeatherBloc>().add(const LoadWeather());
  }

  /// 播放器解码方式：持久化到共享包 [AppSettings]（与电视端同一份设置）。
  /// 直播页每次打开流前读取该值设置 mpv 的 hwdec，切换后下次换台/换源生效。
  Future<void> _applyHwdec(bool enabled) async {
    setState(() => _hwdecEnabled = enabled);
    await AppSettings.instance.setHwdecEnabled(enabled);
  }

  /// 用系统浏览器打开 Tailscale 安装包下载链接。
  ///
  /// 走浏览器而非 App 内下载：某些系统不允许 App 直接写 Downloads 等目录，
  /// 浏览器有自己的下载管理器与权限，可稳定落盘。服务端 /api/apks 免登录
  /// （浏览器不带 App cookie），并做了文件名白名单。
  Future<void> _downloadTailscaleApk(String filename) async {
    // 基于当前生效的服务端地址拼接，去掉可能的结尾斜杠
    final String base = HaConfig.serverBaseUrl.trim().replaceAll(
      RegExp(r'/+$'),
      '',
    );
    if (base.isEmpty) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(
          const SnackBar(
            content: Text('请先在上方设置 Admin 服务端地址'),
            behavior: SnackBarBehavior.floating,
          ),
        );
      return;
    }
    final String url = '$base/api/apks/$filename';
    final bool opened = await const AppUpdateInstaller().openExternal(url);
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            opened
                ? '已打开浏览器，请等待下载完成后安装'
                : '无法打开浏览器，请确认系统已安装浏览器',
          ),
          behavior: SnackBarBehavior.floating,
        ),
      );
  }

  /// 把持久化日志打包 zip 上传到 yuntu files，状态就地在按钮旁显示。
  Future<void> _uploadLogs() async {
    if (_logUploading) return;
    _logUploading = true;
    if (mounted) setState(() {});
    _logUploadMsg.value = '上传中…';
    try {
      String appName = AppFlavorConfig.raw;
      try {
        appName = (await PackageInfo.fromPlatform()).appName;
      } catch (_) {
        // 兜底用 flavor 名。
      }
      final LogUploadResult result = await LogUploadService.upload(
        flavor: AppFlavorConfig.raw,
        appName: appName,
      );
      _logUploadMsg.value = result.message;
    } finally {
      _logUploading = false;
      if (mounted) setState(() {});
    }
  }

  @override
  Widget build(BuildContext context) {
    // parent flavor 只保留遥控（实时通道）/ 设备列表 / 儿童模式相关设置：
    // HA 中控地址与令牌、天气、功率采样、屏保、壁纸、解码、缩放等中控专属项全部隐藏。
    final bool parentOnly = AppFlavorConfig.isParentOnly;
    return Scaffold(
      appBar: AppBar(title: const Text('设置')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: <Widget>[
          if (!parentOnly) ...<Widget>[
            TextField(
              controller: _hostController,
              decoration: InputDecoration(
                labelText: 'Home Assistant 地址',
                hintText: '如 192.168.1.10:8123 或 home.example.com:8123',
                helperText: HaConfig.hasHostOverride
                    ? '已手动设置，优先于 .env（清空保存可恢复）'
                    : '当前使用 .env 默认值',
                border: const OutlineInputBorder(),
              ),
              keyboardType: TextInputType.url,
              maxLines: 1,
            ),
            const SizedBox(height: 16),
            TextField(
              controller: _tokenController,
              obscureText: !_tokenVisible,
              decoration: InputDecoration(
                labelText: '长期访问令牌 (KEY)',
                helperText: HaConfig.hasTokenOverride
                    ? '已手动设置，优先于 .env（清空保存可恢复）'
                    : '当前使用 .env 默认值',
                border: const OutlineInputBorder(),
                suffixIcon: IconButton(
                  tooltip: _tokenVisible ? '隐藏' : '显示',
                  icon: Icon(
                    _tokenVisible
                        ? Icons.visibility_off_rounded
                        : Icons.visibility_rounded,
                  ),
                  onPressed: () =>
                      setState(() => _tokenVisible = !_tokenVisible),
                ),
              ),
              maxLines: 1,
            ),
          ],
          const SizedBox(height: 24),
          Text(
            'Admin 服务端（可选）',
            style: Theme.of(
              context,
            ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 4),
          Text(
            parentOnly
                ? '填写本地 pscreen_server 服务地址（如 http://192.168.31.2:3000）。'
                      '遥控、设备列表与 App 更新检查都走它；留空则用 .env 的 SERVER_BASE_URL。'
                : '填写运行 Admin 管理页的服务器地址（如 http://192.168.31.2:3000）。'
                      '配置后由 Admin 决定本机可见家庭，并把首页卡片顺序同步到服务端；'
                      '留空则完全按 .env 的 HONE_MANE 运行。',
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: Theme.of(context).colorScheme.outline,
            ),
          ),
          const SizedBox(height: 10),
          TextField(
            controller: _serverController,
            decoration: InputDecoration(
              labelText: 'Admin 服务端地址',
              hintText: 'http://192.168.31.2:3000',
              helperText: HaConfig.hasServerBaseUrlOverride
                  ? '已手动设置，优先于 .env（清空保存可恢复）'
                  : '当前使用 .env 的 SERVER_BASE_URL',
              border: const OutlineInputBorder(),
            ),
            keyboardType: TextInputType.url,
            maxLines: 1,
          ),
          // 家长视图入口（仅 admin）：现状没有独立 admin 后台，admin
          // 复用家长视图代码代管全部 TV（方案 4.2 风险 #13 的取舍）。
          // parent 登录后直接落在家长视图，无需此入口；user 不展示。
          ValueListenableBuilder<String>(
            valueListenable: AccountSession.roleNotifier,
            builder: (BuildContext context, String role, Widget? _) {
              if (role != 'admin') return const SizedBox.shrink();
              return Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  const SizedBox(height: 24),
                  Text(
                    '家长视图（管理员代管）',
                    style: Theme.of(context).textTheme.titleSmall?.copyWith(
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    '当前账号角色为 admin，可代管查看全部设备的儿童档案、当前观看者'
                    '与解锁记录；家长账号（parent）登录后会直接进入家长视图。',
                    style: Theme.of(context).textTheme.bodySmall?.copyWith(
                      color: Theme.of(context).colorScheme.outline,
                    ),
                  ),
                  const SizedBox(height: 10),
                  OutlinedButton.icon(
                    onPressed: () => context.go(RouteNames.parentalPath),
                    icon: const Icon(Icons.shield_rounded),
                    label: const Text('打开家长视图'),
                  ),
                ],
              );
            },
          ),
          if (!parentOnly) ...<Widget>[
            const SizedBox(height: 24),
            Text(
              '天气城市',
              style: Theme.of(
                context,
              ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 4),
            Text(
              '中控台标题与天气页共用的查询位置；「自动」每次按出口 IP 定位。可选城市来自 WEATHER_CITIES 配置。',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.outline,
              ),
            ),
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: <Widget>[
                ChoiceChip(
                  label: const Text('自动'),
                  selected: _weatherCity.isEmpty,
                  onSelected: (_) => _applyWeatherCity(''),
                ),
                for (final String city in AppConfig.weatherCities)
                  ChoiceChip(
                    label: Text(city),
                    selected: _weatherCity == city,
                    onSelected: (_) => _applyWeatherCity(city),
                  ),
              ],
            ),
            const SizedBox(height: 24),
            Text(
              '功率采样间隔',
              style: Theme.of(
                context,
              ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 4),
            Text(
              '当前功率图表的记录频率，仅保留最近 1 小时（不持久化）。',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.outline,
              ),
            ),
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: <Widget>[
                for (final int seconds in SettingsStore.powerSampleOptions)
                  ChoiceChip(
                    label: Text('$seconds 秒'),
                    selected: _sampleSeconds == seconds,
                    onSelected: (_) => _applySampleSeconds(seconds),
                  ),
              ],
            ),
            const SizedBox(height: 24),
            Text(
              '屏保时间',
              style: Theme.of(
                context,
              ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 4),
            Text(
              '无触摸操作达到设定时长后自动进入时钟屏保；直播页不触发。点击屏保任意位置返回上一页。选择「从不」则不再自动进入屏保。',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.outline,
              ),
            ),
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: <Widget>[
                for (final int minutes in SettingsStore.screensaverOptions)
                  ChoiceChip(
                    label: Text(
                      minutes == SettingsStore.screensaverNeverMinutes
                          ? '从不'
                          : '$minutes 分钟',
                    ),
                    selected: _screensaverMinutes == minutes,
                    onSelected: (_) => _applyScreensaverMinutes(minutes),
                  ),
              ],
            ),
            const SizedBox(height: 24),
            Text(
              '直播定时关闭',
              style: Theme.of(
                context,
              ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 4),
            Text(
              '倒计时结束后关闭本机直播并返回主页，不会退出中控台；仅本次运行有效，重启后不保留。'
              '要给电视端/其它中控屏设置，请到「遥控会话」页用「定时关闭」按钮。',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.outline,
              ),
            ),
            const SizedBox(height: 10),
            ListenableBuilder(
              listenable: SleepTimerController.instance,
              builder: (BuildContext context, Widget? _) {
                final SleepTimerController timer =
                    SleepTimerController.instance;
                return Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: <Widget>[
                        for (final int? minutes in SleepTimerController.options)
                          ChoiceChip(
                            label: Text(minutes == null ? '关闭' : '$minutes 分钟'),
                            selected: timer.minutes == minutes,
                            onSelected: (_) => timer.setMinutes(minutes),
                          ),
                      ],
                    ),
                    if (timer.active)
                      Padding(
                        padding: const EdgeInsets.only(top: 8),
                        child: Text(
                          '倒计时剩余 ${timer.remainingLabel}',
                          style: Theme.of(context).textTheme.bodySmall
                              ?.copyWith(
                                color: Theme.of(context).colorScheme.primary,
                                fontWeight: FontWeight.w600,
                              ),
                        ),
                      ),
                  ],
                );
              },
            ),
            const SizedBox(height: 24),
            Text(
              '屏保壁纸',
              style: Theme.of(
                context,
              ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 4),
            Text(
              '屏保时钟的背景图，默认 30 分钟换一张。默认使用真实风景照片接口；Uapis 随机壁纸可填 https://uapis.cn/api/v1/random/image?category=landscape，但它会聚合外部图源，仍可能混入动漫/插画。',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.outline,
              ),
            ),
            const SizedBox(height: 10),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              secondary: const Icon(Icons.wallpaper_rounded),
              title: const Text('启用屏保壁纸'),
              subtitle: const Text('关闭后屏保只显示黑底；时钟页左下角也可随时关闭/开启。'),
              value: _wallpaperEnabled,
              onChanged: _applyWallpaperEnabled,
            ),
            const SizedBox(height: 8),
            TextField(
              controller: _wallpaperApiController,
              decoration: const InputDecoration(
                labelText: '壁纸 API 地址',
                hintText: SettingsStore.defaultWallpaperApiUrl,
                helperText: '默认使用真实风景照片；也可以换成其它返回图片的 API。',
                border: OutlineInputBorder(),
              ),
              keyboardType: TextInputType.url,
              minLines: 1,
              maxLines: 2,
            ),
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: <Widget>[
                FilledButton.tonalIcon(
                  onPressed: _saveWallpaperApi,
                  icon: const Icon(Icons.save_rounded),
                  label: const Text('保存壁纸 API'),
                ),
                TextButton(
                  onPressed: _resetWallpaperApi,
                  child: const Text('恢复默认'),
                ),
              ],
            ),
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: <Widget>[
                for (final int minutes in SettingsStore.wallpaperMinuteOptions)
                  ChoiceChip(
                    label: Text(SettingsStore.wallpaperMinuteLabel(minutes)),
                    selected: _wallpaperMinutes == minutes,
                    onSelected: (_) => _applyWallpaperMinutes(minutes),
                  ),
              ],
            ),
            const SizedBox(height: 24),
            Text(
              '播放器解码',
              style: Theme.of(
                context,
              ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 4),
            Text(
              '直播播放器的视频解码方式。默认软解（FFmpeg），兼容性最好、与电视端一致；'
              '硬解由 GPU 解码，CPU 占用低但部分机型兼容性差，播放异常时切回软解即可。切换后下次换台/换源生效。',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.outline,
              ),
            ),
            const SizedBox(height: 4),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              secondary: const Icon(Icons.memory_rounded),
              title: const Text('硬件解码（硬解）'),
              subtitle: const Text('关闭为软解（默认）'),
              value: _hwdecEnabled,
              onChanged: _applyHwdec,
            ),
            const SizedBox(height: 24),
            Text(
              '界面缩放（自动）',
              style: Theme.of(
                context,
              ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 4),
            Text(
              '整块界面（卡片、字号、间距、点击热区）整屏等比缩放，内容比例不随分辨率变化：'
              '横屏以 960×540 为设计基准（4 列，1920×1080 为 150%），'
              '竖屏以 390×844 手机画布为基准（2 列，100%）；'
              '随窗口尺寸自动适配，无需手动调整。',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.outline,
              ),
            ),
          ],
          const SizedBox(height: 8),
          FilledButton.icon(
            onPressed: _saving ? null : _save,
            icon: _saving
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.save_rounded),
            label: const Text('保存'),
          ),
          const SizedBox(height: 24),
          Text(
            '遥控（实时通道）',
            style: Theme.of(
              context,
            ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 4),
          Text(
            '用于向电视端下发音量 / 切台 / 文本指令。账号由设备自动生成；'
            '「更改名称」只改展示名，不影响连接与账号。',
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: Theme.of(context).colorScheme.outline,
            ),
          ),
          const SizedBox(height: 10),
          TextField(
            controller: _displayNameController,
            decoration: const InputDecoration(
              labelText: '更改名称',
              helperText: '仅用于展示；留空则显示账号',
              border: OutlineInputBorder(),
            ),
            maxLines: 1,
          ),
          const SizedBox(height: 24),
          Text(
            '设备名称',
            style: Theme.of(
              context,
            ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 4),
          Text(
            '设置后，管理端遥控列表与插入实体弹窗会显示此别名；'
            '不影响上报通道（设备号 / 通信账号）。留空则恢复默认值。',
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: Theme.of(context).colorScheme.outline,
            ),
          ),
          const SizedBox(height: 10),
          TextField(
            controller: _deviceNameController,
            decoration: const InputDecoration(
              labelText: '设备名称',
              helperText: '例：客厅电视；留空则清除',
              border: OutlineInputBorder(),
            ),
            maxLines: 1,
          ),
          const SizedBox(height: 10),
          FilledButton.tonalIcon(
            onPressed: _saveDeviceName,
            icon: const Icon(Icons.save_rounded),
            label: const Text('保存设备名称'),
          ),
          // 调试包才开放账号/口令编辑；正式包账号恒为派生值。
          if (AppConfig.enableChangeAccount) ...<Widget>[
            const SizedBox(height: 12),
            TextField(
              controller: _remoteAccountController,
              decoration: const InputDecoration(
                labelText: '实时账号',
                helperText: '留空则使用固定派生账号（flavor.kind.设备号）',
                border: OutlineInputBorder(),
              ),
              maxLines: 1,
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _remoteTokenController,
              decoration: InputDecoration(
                labelText: '实时口令',
                helperText: '默认 ${DeviceCredentials.defaultPassword}',
                border: const OutlineInputBorder(),
              ),
              maxLines: 1,
            ),
          ],
          const SizedBox(height: 10),
          FilledButton.tonalIcon(
            onPressed: AppConfig.enableChangeAccount
                ? _saveRemoteCredentials
                : _saveDisplayName,
            icon: const Icon(Icons.save_rounded),
            label: Text(AppConfig.enableChangeAccount ? '保存遥控配置' : '保存名称'),
          ),
          const SizedBox(height: 10),
          const RealtimeStatusSection(),
          // 录制设置 + 录制文件（存储位置 / 空间 / 回放）。
          const RecordingSettingsSection(),
          // Tailscale 安装包：仅 Home 中控端可见（与天气/屏保等中控专属项一致）。
          if (!parentOnly) ...<Widget>[
            const SizedBox(height: 24),
            Text(
              'Tailscale 安装包',
              style: Theme.of(
                context,
              ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 4),
            Text(
              '点击后用系统浏览器打开下载链接，由浏览器下载管理器保存安装包。'
              '适用于无法直接写入 Download 等目录的系统。'
              '用于给 Android 7 设备安装新版 Tailscale（旧版官方客户端不支持 Peer Relay 中继）。',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.outline,
              ),
            ),
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: <Widget>[
                OutlinedButton.icon(
                  onPressed: () =>
                      unawaited(_downloadTailscaleApk('tailscale-release.apk')),
                  icon: const Icon(Icons.download_rounded),
                  label: const Text('下载正式版 (release)'),
                ),
                OutlinedButton.icon(
                  onPressed: () =>
                      unawaited(_downloadTailscaleApk('tailscale-debug.apk')),
                  icon: const Icon(Icons.download_rounded),
                  label: const Text('下载测试版 (debug)'),
                ),
              ],
            ),
          ],
          // 日志上传：安卓端不方便从文件管理器找 logs 目录，一键打包上传。
          const SizedBox(height: 24),
          Text(
            '日志上传',
            style: Theme.of(
              context,
            ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 4),
          Text(
            '把本机日志压缩成 zip 上传到 yuntu 文件管理，文件名含变体、应用名、设备型号与时间。',
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: Theme.of(context).colorScheme.outline,
            ),
          ),
          const SizedBox(height: 10),
          ValueListenableBuilder<String?>(
            valueListenable: _logUploadMsg,
            builder: (BuildContext context, String? msg, Widget? _) {
              return Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  OutlinedButton.icon(
                    onPressed: _logUploading
                        ? null
                        : () => unawaited(_uploadLogs()),
                    icon: const Icon(Icons.upload_file_rounded),
                    label: Text(_logUploading ? '上传中…' : '上传日志'),
                  ),
                  if (msg != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 6),
                      child: Text(
                        msg,
                        style: Theme.of(context).textTheme.bodySmall,
                      ),
                    ),
                ],
              );
            },
          ),
          // 关于 / 版本：展示当前版本 + 更新状态（非强更可一直忽略）。
          const SizedBox(height: 24),
          ValueListenableBuilder<AppUpdateState>(
            valueListenable: AppUpdateController.instance,
            builder: (BuildContext context, AppUpdateState update, Widget? _) {
              final bool hasUpdate = update.result?.hasUpdate ?? false;
              final String latest = update.result?.latest?.version ?? '';
              final String status;
              if (update.phase == AppUpdatePhase.checking) {
                status = '正在检查更新…';
              } else if (!hasUpdate) {
                status = '已是最新版本';
              } else if (update.phase == AppUpdatePhase.ready ||
                  update.phase == AppUpdatePhase.installing) {
                status = '新版本 v$latest 已就绪，点右侧「更新」安装';
              } else if (update.phase == AppUpdatePhase.downloading) {
                final int percent = ((update.progress ?? 0) * 100).round();
                status = '正在后台下载 v$latest（$percent%）';
              } else {
                status = '发现新版本 v$latest，点「更新」下载';
              }
              // 自动下载被场景门控（如直播中）挂起时 showPill 为 false，
              // 这里用显式按钮兜底，保证设置页始终有可点的升级入口。
              final bool showButton = hasUpdate && !update.showPill;
              return Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    leading: const Icon(Icons.info_outline_rounded),
                    title: const Text('当前版本'),
                    subtitle: Text(
                      '${Injection.get<AppVersion>().display} · $status',
                    ),
                    trailing: showButton
                        ? FilledButton.tonal(
                            onPressed: () =>
                                unawaited(handleUpdatePillTap(context, update)),
                            child: Text(
                              update.phase == AppUpdatePhase.failed
                                  ? '重试'
                                  : '更新',
                            ),
                          )
                        : const AppUpdatePill(),
                    onTap: hasUpdate
                        ? () => unawaited(handleUpdatePillTap(context, update))
                        // 无更新也可点：手动再查一次，避免「点了没反应」。
                        : () => unawaited(
                            AppUpdateController.instance.check(manual: true),
                          ),
                  ),
                  // 检查更新按钮：任何状态都能主动查一次（检查中置灰）。
                  Align(
                    alignment: Alignment.centerLeft,
                    child: OutlinedButton.icon(
                      onPressed: update.phase == AppUpdatePhase.checking
                          ? null
                          : () => unawaited(
                              AppUpdateController.instance.check(manual: true),
                            ),
                      icon: const Icon(Icons.sync_rounded),
                      label: Text(
                        update.phase == AppUpdatePhase.checking
                            ? '检查中…'
                            : '检查更新',
                      ),
                    ),
                  ),
                  if (update.result?.iosHintOnly == true)
                    OutlinedButton.icon(
                      onPressed: () =>
                          AppUpdateController.instance.openExternalUrl(),
                      icon: const Icon(Icons.open_in_new_rounded),
                      label: const Text('前往应用商店更新'),
                    ),
                ],
              );
            },
          ),
          const SizedBox(height: 24),
          // HA 连接状态属于中控专属信息，parent flavor 不展示。
          if (!parentOnly) const _ConnectionStatusLine(),
        ],
      ),
    );
  }
}

/// 底部连接状态行：换地址保存后无需返回主页即可确认连通性。
class _ConnectionStatusLine extends StatelessWidget {
  const _ConnectionStatusLine();

  @override
  Widget build(BuildContext context) {
    return BlocBuilder<ConnectionBloc, ConnectionState>(
      builder: (BuildContext context, ConnectionState state) {
        final (String label, Color color) = switch (state.phase) {
          HaConnectionPhase.ready => ('已连接', Colors.greenAccent),
          HaConnectionPhase.connecting => ('连接中…', Colors.orangeAccent),
          HaConnectionPhase.authenticating => ('认证中…', Colors.orangeAccent),
          HaConnectionPhase.authFailed => (
            state.message ?? '认证失败',
            Colors.redAccent,
          ),
          HaConnectionPhase.disconnected => (
            state.isRetrying ? '重连中…' : '未连接',
            Colors.redAccent,
          ),
        };
        return Row(
          children: <Widget>[
            Container(
              width: 8,
              height: 8,
              decoration: BoxDecoration(color: color, shape: BoxShape.circle),
            ),
            const SizedBox(width: 8),
            Text(label, style: Theme.of(context).textTheme.bodySmall),
          ],
        );
      },
    );
  }
}
