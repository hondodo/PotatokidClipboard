import 'package:pscreen_home/app/config/ha_config.dart';
import 'package:pscreen_home/core/di/get_it.dart';
import 'package:pscreen_screen/core/logging/log_service.dart';
import 'package:pscreen_screen/core/network/realtime_channel.dart';
import 'package:pscreen_home/core/network/ha_ws_client.dart';
import 'package:pscreen_home/core/server/server_api.dart';
import 'package:pscreen_home/core/storage/settings_store.dart';
import 'package:pscreen_home/features/connection/domain/repositories/connection_repository.dart';
import 'package:pscreen_home/features/home/application/bloc/home_bloc.dart';
import 'package:pscreen_home/features/home/application/ha_action_report.dart';
import 'package:pscreen_home/features/home/application/history_service.dart';
import 'package:pscreen_home/features/home/application/metric_history.dart';
import 'package:pscreen_screen/features/msg/application/current_scene_provider.dart';
import 'package:pscreen_screen/features/msg/application/reporting_service.dart';
import 'package:pscreen_home/features/home/data/cache/file_home_state_cache.dart';
import 'package:pscreen_home/features/home/data/cache/settings_registry_cache.dart';
import 'package:pscreen_home/features/home/data/device_type_store.dart';
import 'package:pscreen_home/features/home/data/repositories/home_repository_impl.dart';
import 'package:pscreen_home/features/home/domain/repositories/home_repository.dart';
import 'package:pscreen_home/features/home/domain/repositories/home_state_cache.dart';
import 'package:pscreen_home/features/home/domain/repositories/registry_cache.dart';

/// 主页模块：Repository → 指标历史/采样器 → 历史服务 → Bloc。
class HomeModule {
  const HomeModule._();

  static Future<void> register() async {
    // 设备类型字典：home 与 ESP 共用的规则源。fallback 立即可用，
    // 后台由 main 触发 refresh（公开接口，失败 fail-open）。
    getIt.registerLazySingleton<ServerApiClient>(
      () => ServerApiClient(baseUrl: HaConfig.serverBaseUrl),
    );
    getIt.registerLazySingleton<DeviceTypeStore>(
      () => DeviceTypeStore(getIt<ServerApiClient>()),
    );
    getIt.registerLazySingleton<RegistryCache>(
      () => SettingsRegistryCache(
        store: getIt<SettingsStore>(),
        log: getIt<LogService>(),
      ),
    );
    getIt.registerLazySingleton<HomeStateCache>(
      () => FileHomeStateCache(
        log: getIt<LogService>(),
        hostProvider: () => HaConfig.haHost,
      ),
    );
    getIt.registerLazySingleton<HomeRepository>(
      () => HomeRepositoryImpl(
        client: getIt<HaWsClient>(),
        log: getIt<LogService>(),
        cache: getIt<RegistryCache>(),
      ),
    );
    // 指标历史仅驻内存；采样间隔取自持久化配置（默认 5 秒）。
    getIt.registerLazySingleton<MetricHistoryStore>(() => MetricHistoryStore());
    getIt.registerLazySingleton<MetricSampler>(
      () => MetricSampler(
        store: getIt<MetricHistoryStore>(),
        log: getIt<LogService>(),
        interval: Duration(seconds: getIt<SettingsStore>().powerSampleSeconds),
      ),
    );
    getIt.registerLazySingleton<HistoryService>(
      () => HistoryService(
        repository: getIt<HomeRepository>(),
        store: getIt<MetricHistoryStore>(),
      ),
    );
    getIt.registerLazySingleton<HaActionReporter>(
      () => ReportingHaActionReporter(getIt<ReportingService>()),
    );
    // HomeBloc 用单例：主页是唯一消费方，连接恢复后由页面重新 LoadHome。
    getIt.registerLazySingleton<HomeBloc>(
      () => HomeBloc(
        repository: getIt<HomeRepository>(),
        sampler: getIt<MetricSampler>(),
        settingsStore: getIt<SettingsStore>(),
        stateCache: getIt<HomeStateCache>(),
        registryCache: getIt<RegistryCache>(),
        connection: getIt<ConnectionRepository>(),
        actionReporter: getIt<HaActionReporter>(),
        sceneProvider: getIt<CurrentSceneProvider>(),
        // 共享包已在 ScreenModules 阶段注册；TV 卡片状态跟随靠它。
        realtime: getIt<RealtimeChannel>(),
      ),
    );
  }

  static Future<void> unregister() async {
    await getIt.unregister<HomeBloc>();
    await getIt.unregister<HaActionReporter>();
    await getIt.unregister<HistoryService>();
    await getIt.unregister<MetricSampler>();
    await getIt.unregister<MetricHistoryStore>();
    await getIt.unregister<HomeRepository>();
    await getIt.unregister<HomeStateCache>();
    await getIt.unregister<RegistryCache>();
    await getIt.unregister<DeviceTypeStore>();
    await getIt.unregister<ServerApiClient>();
  }
}
