import 'dart:async';

import 'package:flutter_bloc/flutter_bloc.dart';
import 'package:pscreen_home/app/config/ha_config.dart';
import 'package:pscreen_home/core/di/injection.dart';
import 'package:pscreen_screen/core/logging/log_service.dart';
import 'package:pscreen_home/core/network/ha_connection_label.dart';
import 'package:pscreen_home/core/network/ha_net_exceptions.dart';
import 'package:pscreen_home/core/network/ha_ws_client.dart';
import 'package:pscreen_home/core/server/device_reporter.dart';
import 'package:pscreen_home/core/storage/settings_store.dart';
import 'package:pscreen_screen/core/utils/bloc_event.dart';
import 'package:pscreen_home/core/utils/ha_error_message.dart';
import 'package:pscreen_home/features/connection/domain/repositories/connection_repository.dart';
import 'package:pscreen_home/features/home/application/bloc/home_event.dart';
import 'package:pscreen_home/features/home/application/bloc/home_state.dart';
import 'package:pscreen_home/features/home/application/card_order_planner.dart';
import 'package:pscreen_home/features/home/application/ha_action_report.dart';
import 'package:pscreen_home/features/home/application/metric_history.dart';
import 'package:pscreen_home/features/home/domain/models/device_type_dictionary.dart';
import 'package:pscreen_home/features/home/domain/models/ha_device_group.dart';
import 'package:pscreen_home/features/home/domain/models/ha_entity_state_model.dart';
import 'package:pscreen_home/features/home/domain/models/ha_registry_model.dart';
import 'package:pscreen_home/features/home/domain/models/metric.dart';
import 'package:pscreen_home/features/home/domain/models/metric_entity_resolver.dart';
import 'package:pscreen_home/features/home/domain/models/metric_source.dart';
import 'package:pscreen_home/features/home/domain/models/media_player_command.dart';
import 'package:pscreen_home/features/home/domain/models/virtual_device.dart';
import 'package:pscreen_home/features/home/domain/repositories/home_repository.dart';
import 'package:pscreen_home/features/home/domain/repositories/home_state_cache.dart';
import 'package:pscreen_home/features/home/domain/repositories/registry_cache.dart';
import 'package:pscreen_screen/core/network/realtime_channel.dart';
import 'package:pscreen_screen/features/msg/application/current_scene_provider.dart';

/// 主页状态机：加载实体状态 → 订阅实时变更 → 响应快捷控件操作。
///
/// - [LoadHome]：连接就绪后拉取全量状态（重连成功会再次触发）；
/// - [EntityStateChanged]：WS 推送的单实体状态更新；
/// - [ToggleEntity]：乐观更新 + 失败回滚。
class HomeBloc extends Bloc<HomeEvent, HomeState> {
  HomeBloc({
    required this.repository,
    required MetricSampler sampler,
    SettingsStore? settingsStore,
    List<Duration>? loadRetryDelays,
    HomeStateCache? stateCache,
    RegistryCache? registryCache,
    ConnectionRepository? connection,
    HaActionReporter? actionReporter,
    CurrentSceneProvider? sceneProvider,
    RealtimeChannel? realtime,
    Duration? tvFramePresenceTimeout,
  }) : _sampler = sampler,
       _settingsStore = settingsStore,
       _stateCache = stateCache,
       _registryCache = registryCache,
       _connection = connection,
       _actionReporter = actionReporter,
       _sceneProvider = sceneProvider,
       _realtime = realtime,
       _tvFramePresenceTimeout =
           tvFramePresenceTimeout ?? const Duration(seconds: 120),
       _loadRetryDelays =
           loadRetryDelays ??
           const <Duration>[
             Duration(seconds: 5),
             Duration(seconds: 10),
             Duration(seconds: 30),
           ],
       // .env / 服务端指定了固定家庭时，进入主页即选中它（只显示该家庭的数据）。
       super(
         HomeState.initial().copyWith(
           selectedHomeName: HaConfig.visibleHomes.length == 1
               ? HaConfig.visibleHomes.first
               : '',
           allowedHomes: HaConfig.visibleHomes,
           cardOrderAll: settingsStore?.cardOrderAll ?? const <String>[],
           cardOrderByHome:
               settingsStore?.cardOrderByHome ?? const <String, List<String>>{},
         ),
       ) {
    // 绑定指标采样源并启动：按配置间隔记录各设备最近 24 小时的曲线。
    _sampler.bind(_readMetricValues);
    on<LoadHome>(_onLoadHome);
    on<RestoreCachedHome>(_onRestoreCachedHome);
    on<EntityStateChanged>(_onEntityStateChanged);
    on<ToggleEntity>(_onToggleEntity);
    on<HomeSelected>(_onHomeSelected);
    on<AreaSelected>(_onAreaSelected);
    on<ReorderCards>(_onReorderCards);
    on<ApplyHomeVisibility>(_onApplyHomeVisibility);
    on<ApplyCardOrder>(_onApplyCardOrder);
    on<SetLightBrightness>(_onSetLightBrightness);
    on<SetLightColorTemperature>(_onSetLightColorTemperature);
    on<SetLightEffect>(_onSetLightEffect);
    on<SetClimateTemperature>(_onSetClimateTemperature);
    on<SetClimateHvacMode>(_onSetClimateHvacMode);
    on<SetClimateFanMode>(_onSetClimateFanMode);
    on<SetClimateSwingMode>(_onSetClimateSwingMode);
    on<SetFanPresetMode>(_onSetFanPresetMode);
    on<SetFanPercentage>(_onSetFanPercentage);
    on<SetFanOscillating>(_onSetFanOscillating);
    on<PressEntityButton>(_onPressEntityButton);
    on<SelectEntityOption>(_onSelectEntityOption);
    on<SetWaterHeaterTemperature>(_onSetWaterHeaterTemperature);
    on<SetWaterHeaterOperationMode>(_onSetWaterHeaterOperationMode);
    on<SetTextEntityValue>(_onSetTextEntityValue);
    on<SetNumberEntityValue>(_onSetNumberEntityValue);
    on<PressNotifyAction>(_onPressNotifyAction);
    on<MediaPlayerCommand>(_onMediaPlayerCommand);
    on<ClearHomeError>(_onClearHomeError);
    on<DeviceTypesReloaded>(_onDeviceTypesReloaded);
    on<HomeRealtimeStateChanged>(_onHomeRealtimeStateChanged);
    on<FlushHomeRealtimeAttrs>(_onFlushHomeRealtimeAttrs);
    on<RecoverVirtualPresence>(_onRecoverVirtualPresence);
    _subscription = repository.watchStateChanges().listen(
      (entity) => add(EntityStateChanged(entity)),
      onError: (Object e) => Injection.get<LogService>().warn('状态订阅流异常：$e'),
    );
    // TV 端 scene/playback 走实时通道，不在 HA WS 里。收到帧只写入虚拟实体
    // 的动态属性，不碰 state（在线态仍由服务端字典判）。
    final RealtimeChannel? realtime = _realtime;
    if (realtime != null) {
      _realtimeSub = realtime.deviceStates.listen(
        (RealtimeDeviceState state) {
          if (!isClosed) add(HomeRealtimeStateChanged(state));
        },
        onError: (Object e) =>
            Injection.get<LogService>().warn('实时设备状态订阅异常：$e'),
      );
    }
    // 周期检查 TV 是否停止上报，把本地纠正的在线态回退到字典判定。
    _presenceRecheckTimer = Timer.periodic(_presenceRecheckInterval, (_) {
      if (!isClosed) add(const RecoverVirtualPresence());
    });
    // 冷启动先用本地快照渲染卡片，连接就绪后的 LoadHome 再校准。
    add(const RestoreCachedHome());
  }

  final HomeRepository repository;
  final MetricSampler _sampler;
  final SettingsStore? _settingsStore;
  final HomeStateCache? _stateCache;
  final RegistryCache? _registryCache;
  final ConnectionRepository? _connection;
  final HaActionReporter? _actionReporter;
  final CurrentSceneProvider? _sceneProvider;
  final RealtimeChannel? _realtime;
  final List<Duration> _loadRetryDelays;
  StreamSubscription<HaEntityStateModel>? _subscription;
  StreamSubscription<RealtimeDeviceState>? _realtimeSub;
  Timer? _loadRetryTimer;

  /// commAccount → 虚拟 TV 实体 id，每次 merge 虚拟设备时重建。
  /// 只有 group=tv_terminal 的设备会入表（ESP 不进，小米盒子是 HA 设备）。
  final Map<String, String> _tvEntityByAccount = <String, String>{};

  /// 本 Bloc 自己发起的 watch 账号集合：LoadHome 幂等同步，close 精确 unwatch。
  final Set<String> _watchedAccounts = <String>{};

  /// 从实时通道累加的每个虚拟 TV 实体最新动态属性。
  /// 字典 merge 会用静态 attributes 重建实体，flush 后必须再叠回去。
  final Map<String, Map<String, dynamic>> _realtimeAttrsByEntity =
      <String, Map<String, dynamic>>{};

  /// 卡片状态行节流：state 帧可能每秒多次，最多每 800ms emit 一次整页。
  static const Duration _realtimeFlushInterval = Duration(milliseconds: 800);
  Timer? _realtimeFlushTimer;

  /// TV 主动上报 scene/playback 帧是「确实在线」的证据。Home 先启动、TV 后开时
  /// 字典快照还停留在 unavailable，收到帧后本地纠正为 online；字典原始 state
  /// 单独保存，停止上报超过 [_tvFramePresenceTimeout] 时回退，避免真掉线卡在在线。
  final Duration _tvFramePresenceTimeout;
  static const Duration _presenceRecheckInterval = Duration(seconds: 15);
  final Map<String, DateTime> _lastTvFrameAt = <String, DateTime>{};
  final Map<String, String> _virtualDictionaryState = <String, String>{};
  Timer? _presenceRecheckTimer;
  DateTime? _lastRealtimeFlushAt;
  int _loadRetryAttempt = 0;
  int _actionSeq = 0;

  /// 快照写入节流：重连可能很频繁，序列化一千多个实体会卡一帧，
  /// 首次加载立即写，之后最多每 5 分钟刷新一次。
  static const Duration _cacheSaveInterval = Duration(minutes: 5);
  DateTime? _lastCacheSavedAt;

  /// 采样源：device_id → metric → 当前数值（来自 HA 实时状态，不额外发请求）。
  ///
  /// 遍历全部实体（不受首页家庭/房间筛选影响），保证切换筛选后历史连贯。
  /// 温度 / 湿度优先取同设备数值型 sensor，没有时回退 climate 属性。
  Map<String, Map<Metric, double?>> _readMetricValues() {
    final Map<String, List<HaEntityStateModel>> byDevice =
        <String, List<HaEntityStateModel>>{};
    for (final HaEntityStateModel entity in state.entities.values) {
      final String? deviceId = state.registry.deviceIdOf(entity.entityId);
      if (deviceId == null) continue;
      (byDevice[deviceId] ??= <HaEntityStateModel>[]).add(entity);
    }

    final Map<String, Map<Metric, double?>> out =
        <String, Map<Metric, double?>>{};
    byDevice.forEach((String deviceId, List<HaEntityStateModel> entities) {
      final Map<Metric, MetricSource> sources =
          MetricEntityResolver.resolveEntities(entities);
      if (sources.isEmpty) return;
      out[deviceId] = <Metric, double?>{
        for (final MapEntry<Metric, MetricSource> entry in sources.entries)
          entry.key: state.entities[entry.value.entityId] == null
              ? null
              : entry.value.valueOf(state.entities[entry.value.entityId]!),
      };
    });
    return out;
  }

  /// 冷启动时恢复上次成功加载的实体快照。
  ///
  /// 有快照就先展示卡片（右上角仍显示真实连接状态），连接就绪后
  /// 页面会派发 [LoadHome] 用在线数据覆盖；没有注册表时不恢复：
  /// 上千个实体各自成卡会让首页卡死，等全量加载更安全。
  Future<void> _onRestoreCachedHome(
    RestoreCachedHome event,
    Emitter<HomeState> emit,
  ) async {
    final HomeStateCache? cache = _stateCache;
    if (cache == null) return;
    try {
      final List<HaEntityStateModel>? cached = await cache.read();
      if (cached == null || cached.isEmpty) return;
      if (isClosed || state.hasLoaded || state.isLoading) return;
      final HaRegistry registry = _registryCache?.read() ?? HaRegistry.empty;
      if (registry.areas.isEmpty && registry.devices.isEmpty) {
        Injection.get<LogService>().debug('实体快照缺少注册表，跳过恢复');
        return;
      }
      String selectedHome = state.selectedHomeName;
      if (selectedHome.isNotEmpty &&
          !registry.areas.any((HaArea area) => area.homeName == selectedHome)) {
        selectedHome = '';
      }
      emit(
        state.copyWith(
          isLoading: false,
          hasLoaded: true,
          isFromCache: true,
          entities: <String, HaEntityStateModel>{
            for (final HaEntityStateModel entity in cached)
              entity.entityId: entity,
          },
          registry: registry,
          selectedHomeName: selectedHome,
          selectedAreaId: '',
          loadedAt: DateTime.now(),
          clearError: true,
        ),
      );
      Injection.get<LogService>().debug('已从本地快照恢复 ${cached.length} 个实体');
    } catch (e) {
      Injection.get<LogService>().warn('恢复本地实体快照失败：$e');
    }
  }

  /// 合并「最后一次可用值」：可用时记录当前值，休眠（unavailable/unknown）
  /// 时保留上一次的记录，供门锁这类间歇唤醒设备展示休眠前状态。
  ///
  /// 不改动 [state] / [isAvailable]：可控性、置灰、卡片排序仍按 HA 实时值，
  /// 只有卡片文本通过 `{last:后缀}` 读取这里保留的快照值。
  HaEntityStateModel _withLastKnown(
    HaEntityStateModel incoming,
    HaEntityStateModel? previous,
  ) {
    // 首次观察时刻：可用帧和休眠帧都要记，用于「启动后正好休眠、
    // 从无上报记录」时从首次观察起等满宽限期，而不是用 0 直接判离线。
    final DateTime observedAt =
        incoming.firstObservedAt ?? previous?.firstObservedAt ?? DateTime.now();
    if (incoming.isAvailable) {
      return incoming.copyWith(
        firstObservedAt: observedAt,
        lastKnownState: incoming.state,
        lastKnownAttributes: Map<String, dynamic>.from(incoming.attributes),
        lastKnownAt: DateTime.now(),
      );
    }
    // 休眠帧：保留上一次可用值（含快照恢复出来的旧值）。
    final String? savedState = incoming.lastKnownState ?? previous?.lastKnownState;
    final Map<String, dynamic>? savedAttrs =
        incoming.lastKnownAttributes ?? previous?.lastKnownAttributes;
    final DateTime? savedAt = incoming.lastKnownAt ?? previous?.lastKnownAt;
    if (savedState == null && savedAttrs == null) {
      return incoming.copyWith(firstObservedAt: observedAt);
    }
    return incoming.copyWith(
      firstObservedAt: observedAt,
      lastKnownState: savedState,
      lastKnownAttributes: savedAttrs,
      lastKnownAt: savedAt,
    );
  }

  /// 全量加载成功后异步刷新快照；失败不影响本次展示。
  void _saveStates(List<HaEntityStateModel> states) {
    final HomeStateCache? cache = _stateCache;
    if (cache == null || states.isEmpty) return;
    final DateTime now = DateTime.now();
    final DateTime? last = _lastCacheSavedAt;
    if (last != null && now.difference(last) < _cacheSaveInterval) return;
    _lastCacheSavedAt = now;
    unawaited(cache.write(states));
  }

  /// 非「已连接」时拦截所有会下发到 HA 的控制操作。
  ///
  /// 统一在状态机入口拦截，卡片 / 详情页 / 弹窗的所有控件都覆盖；
  /// 卡片跳转详情不经过这里，因此断线时仍可浏览。
  bool _blockHaInteraction(
    Completer<bool>? completer,
    Emitter<HomeState> emit,
  ) {
    final ConnectionRepository? connection = _connection;
    if (connection == null) return false;
    final HaConnectionInfo info = connection.current;
    if (info.isReady) return false;
    final String message = haInteractionBlockedMessage(
      info.phase,
      retryCount: info.retryCount,
    );
    if (state.errorMessage != message) {
      emit(state.copyWith(errorMessage: message));
    }
    completeBlocEvent(completer, success: false);
    return true;
  }

  Future<void> _onLoadHome(LoadHome event, Emitter<HomeState> emit) async {
    _loadRetryTimer?.cancel();
    _loadRetryTimer = null;
    emit(state.copyWith(isLoading: true, clearError: true));
    try {
      // 状态与注册表并行拉取；注册表失败由 Repository 回退本地缓存 / 空，
      // 不阻断加载。
      final List<Object> results = await Future.wait(<Future<Object>>[
        repository.fetchStates(),
        repository.fetchRegistry(),
      ]);
      final List<HaEntityStateModel> states =
          results[0] as List<HaEntityStateModel>;
      final HaRegistry registry = results[1] as HaRegistry;
      // HA 重启时 WebSocket API 可能先于实体平台就绪，`get_states` 会成功
      // 返回空列表。这不能当成「家里确实没有设备」：保留已有卡片并自动
      // 重试，否则页面会停在「没有找到实体」且再也没有恢复入口。
      if (states.isEmpty) {
        const String message = '暂时没有获取到设备（Home Assistant 可能正在启动），正在自动重试…';
        Injection.get<LogService>().warn('get_states 返回空列表，保留现有数据并重试');
        emit(
          state.copyWith(
            isLoading: false,
            errorMessage: message,
            errorType: HaErrorType.requestError,
          ),
        );
        _scheduleLoadRetry();
        completeBlocEvent(event.completer, success: false);
        return;
      }
      // 服务端 / .env 的家庭白名单优先于用户选择；未配置时沿用当前选择。
      final List<String> allowedHomes = HaConfig.visibleHomes;
      String selectedHome = allowedHomes.length == 1
          ? allowedHomes.first
          : state.selectedHomeName;
      String selectedArea = state.selectedAreaId;
      _loadRetryAttempt = 0;
      // 合并后的实体才写快照：否则门锁休眠时全量 get_states 返回的
      // unavailable 会把 lastKnown 冲掉，冷启动又变回一片 unavailable。
      final Map<String, HaEntityStateModel> mergedEntities =
          <String, HaEntityStateModel>{
        for (final HaEntityStateModel s in states)
          s.entityId: _withLastKnown(s, state.entities[s.entityId]),
      };
      // 自有设备（TV端 / ESP32-S3/C6）不是 HA 设备：服务端把它们投影成虚拟实体
      // 随类型字典下发。这里把它们注入 states + registry，就能复用首页的分组、
      // 家庭/房间筛选与通用卡片渲染。与 HA 设备隔离，小米盒子不在这里。
      final HaRegistry mergedRegistry =
          _mergeVirtualDevices(registry, mergedEntities);
      // 字典 merge 会用静态 attributes 重建虚拟实体，把缓存的 channel/volume/
      // playback_label 叠回去；同时按最新 TV 列表同步 watch 订阅。
      _applyRealtimeAttrs(mergedEntities);
      _syncRealtimeWatch();
      // 家庭/房间有效性校验必须放在虚拟设备合并之后：
      // TV / ESP 的 `varea:` 区域和结构化 home 只存在于 mergedRegistry。
      // 若用原始 HA registry 校验，选中虚拟房间后下一次 get_states 刷新就会
      // 误判为「房间已不存在」并清空，用户看到筛选跳回「全部」。
      // 所选家庭/房间若真的已不存在（改归属 / 消失 / 被移出白名单），回退「全部」。
      if (selectedHome.isNotEmpty &&
          (!mergedRegistry.areas.any((HaArea a) => a.homeName == selectedHome) ||
              (allowedHomes.isNotEmpty &&
                  !allowedHomes.contains(selectedHome)))) {
        selectedHome = allowedHomes.length == 1 ? allowedHomes.first : '';
        selectedArea = '';
      }
      if (selectedArea.isNotEmpty &&
          !mergedRegistry.areas.any((HaArea a) => a.areaId == selectedArea)) {
        selectedArea = '';
      }
      emit(
        state.copyWith(
          isLoading: false,
          hasLoaded: true,
          isFromCache: false,
          entities: mergedEntities,
          registry: mergedRegistry,
          selectedHomeName: selectedHome,
          selectedAreaId: selectedArea,
          allowedHomes: allowedHomes,
          loadedAt: DateTime.now(),
        ),
      );
      _saveStates(mergedEntities.values.toList(growable: false));
      completeBlocEvent(event.completer, success: true);
    } catch (e, s) {
      Injection.get<LogService>().error('加载实体状态失败', error: e, stackTrace: s);
      final HaErrorType errorType = e.toNetErrorType();
      // 已有在线数据时保留旧卡片，只提示错误，不自动重试；
      // 只有「从未成功加载」或「当前展示的是本地快照」才重试，
      // 避免连接看似就绪但请求失败时一直停在旧快照上。
      final bool hasFreshData =
          state.hasLoaded && !state.isFromCache && state.entities.isNotEmpty;
      final bool shouldRetry =
          !hasFreshData &&
          errorType != HaErrorType.authError &&
          errorType != HaErrorType.dataError;
      emit(
        state.copyWith(
          isLoading: false,
          errorMessage: mapHaErrorToMessage(e),
          errorType: errorType,
        ),
      );
      if (shouldRetry) _scheduleLoadRetry();
      completeBlocEvent(event.completer, success: false);
    }
  }

  /// 把服务端下发的自有设备虚拟实体注入首页 registry + states。
  ///
  /// - area：`varea:<deviceId>`，名字用 `家庭 房间`（placement），让 HaArea
  ///   的首空格拆分逻辑自动得到 homeName / roomName；未分配房间时名字为设备名，
  ///   归入「未分配家庭」。
  /// - device：`vdev_xxx` → 名称 + areaId，供 HaDeviceGroup 按设备分组。
  /// - entity：虚拟状态实体 + 两条归属映射，让筛选 / 分组 / 卡片占位符生效。
  /// 幂等：每次 LoadHome 会从最新字典重建，先移除旧的虚拟 id 再写入。
  HaRegistry _mergeVirtualDevices(
    HaRegistry base,
    Map<String, HaEntityStateModel> states,
  ) {
    final List<VirtualDevice> virtuals = DeviceTypeDictionary.active.virtualDevices;
    if (virtuals.isEmpty) return base;

    final List<HaArea> areas = List<HaArea>.from(base.areas);
    final Map<String, HaDevice> devices = Map<String, HaDevice>.from(base.devices);
    final Map<String, String> areaByEntity = Map<String, String>.from(base.areaIdByEntity);
    final Map<String, String> deviceByEntity = Map<String, String>.from(base.deviceIdByEntity);

    // 实时通道的账号映射随字典重建：后台改了归属 / 设备下线后不再 watch 旧账号。
    _tvEntityByAccount.clear();

    // 先清掉上一次的虚拟实体（字典可能已变化：归属改动 / 设备下线）。
    final Set<String> oldVirtualIds = <String>{
      for (final entry in deviceByEntity.entries)
        if (entry.value.startsWith('vdev_')) entry.key,
    };
    for (final entityId in oldVirtualIds) {
      areaByEntity.remove(entityId);
      deviceByEntity.remove(entityId);
      states.remove(entityId);
    }
    areas.removeWhere((HaArea a) => a.areaId.startsWith('varea:'));
    devices.removeWhere((String id, _) => id.startsWith('vdev_'));

    for (final VirtualDevice v in virtuals) {
      if (v.entityId.isEmpty || v.deviceId.isEmpty) continue;
      // 后台显式隐藏的虚拟设备不进首页。
      if (DeviceTypeDictionary.active.isDeviceHidden(v.deviceId)) continue;
      if (v.visible == false) continue;

      // commAccount 是实时通道里这台 TV 的登录账号。只有自有 TV 端
      // (tv_terminal) 才建立映射：ESP 不 watch，小米盒子走 HA 域不在这里。
      final String account = '${v.attributes['commAccount'] ?? ''}'.trim();
      if (v.group == 'tv_terminal' &&
          account.isNotEmpty &&
          account != 'null') {
        _tvEntityByAccount[account] = v.entityId;
      }

      // 区域名只由结构化的 home/room 构造（见 VirtualDevice.areaName），
      // 绝不拿设备名兜底再靠首空格反解——那会把「棠德 ESP32-S3」这类设备名
      // 拆成幽灵家庭「棠德」和幽灵房间「ESP32-S3」。
      final String areaName = v.areaName;
      // 同名 HA 区域存在时复用它的 areaId：placement 指向真实家庭/房间的设备
      // 应并入同一个房间 chip，不能另起一个同名的虚拟 area（会出现两个「客厅」）。
      String? haAreaId;
      for (final HaArea a in base.areas) {
        if (a.name == areaName) {
          haAreaId = a.areaId;
          break;
        }
      }
      final String areaId = haAreaId ?? v.areaId;
      // 同一归属的多台设备共享一个 area，房间栏只出一个 chip（计数=设备数），
      // 否则未归属的每台设备都会冒出一个「未分配设备 1」。
      if (!areas.any((HaArea a) => a.areaId == areaId)) {
        areas.add(HaArea(areaId: areaId, name: areaName));
      }
      devices[v.deviceId] = HaDevice(
        id: v.deviceId,
        name: v.name.isNotEmpty ? v.name : v.entityId,
        areaId: areaId,
      );
      areaByEntity[v.entityId] = areaId;
      deviceByEntity[v.entityId] = v.deviceId;

      // 状态实体：attributes 带齐 kind/fwTarget/version/battery 等真实上报值。
      // 设备在线与否用 state 表达，卡片占位符可直接读 attributes。
      final Map<String, dynamic> attrs = <String, dynamic>{
        ...v.attributes,
        'device_id': v.deviceId,
        'machine_id': v.machineId,
        'group': v.group,
        'type_key': v.typeKey,
        'home': v.home,
        'room': v.room,
      };
      // 记住字典原判，供实时帧纠正后超时回退，不随本地纠正被改写。
      _virtualDictionaryState[v.entityId] = v.state;
      states[v.entityId] = HaEntityStateModel(
        entityId: v.entityId,
        state: v.state,
        attributes: attrs,
        // 用设备真实最后上报时刻作休眠计时起点。深睡从机（如 C6）离线期间
        // 卡片据此判「休眠」而不是「不可用」，与 admin 设备列表口径一致。
        lastKnownAt: v.lastSeen,
      );
    }

    return HaRegistry(
      areas: areas,
      devices: devices,
      areaIdByEntity: areaByEntity,
      deviceIdByEntity: deviceByEntity,
    );
  }

  /// 全量加载 / 字典热更新会把虚拟实体按静态 attributes 重建，
  /// 这里把缓存的 channel / volume / playback_label / recording_* 叠回去，
  /// 并把仍在上报期的 TV 本地纠正为在线（见 [_reconcilePresence]）。
  void _applyRealtimeAttrs(Map<String, HaEntityStateModel> entities) {
    if (_realtimeAttrsByEntity.isEmpty) return;
    for (final MapEntry<String, Map<String, dynamic>> entry
        in _realtimeAttrsByEntity.entries) {
      final HaEntityStateModel? current = entities[entry.key];
      if (current == null) continue;
      entities[entry.key] = current.mergeAttributes(entry.value);
    }
    _reconcilePresence(entities);
  }

  /// 用「最近一帧的时间」修正虚拟 TV 的在线态：
  /// - 有新鲜帧且字典判 unavailable → 本地置 online（先开中控、后开 TV）；
  /// - 帧已超时 → 恢复字典判定，保证真掉线后按钮仍会被禁用。
  /// 只处理字典里存在且曾被实时帧确认过的实体，不影响 HA 设备。
  bool _reconcilePresence(Map<String, HaEntityStateModel> entities) {
    if (_lastTvFrameAt.isEmpty) return false;
    final DateTime now = DateTime.now();
    bool changed = false;
    for (final MapEntry<String, DateTime> entry in _lastTvFrameAt.entries) {
      final HaEntityStateModel? current = entities[entry.key];
      final String? dictState = _virtualDictionaryState[entry.key];
      if (current == null || dictState == null) continue;
      // 字典本来判在线的无需纠正；只有 unavailable 的滞后快照才需要修。
      if (dictState == 'online') continue;
      final bool fresh = now.difference(entry.value) <= _tvFramePresenceTimeout;
      final String want = fresh ? 'online' : dictState;
      if (current.state == want) continue;
      entities[entry.key] = current.copyWith(state: want);
      changed = true;
    }
    return changed;
  }

  /// 按当前虚拟 TV 列表同步实时订阅：新增账号 watch，消失账号 unwatch。
  /// watch 在通道侧有引用计数，这里只管自己登记的账号，不影响遥控页订阅。
  void _syncRealtimeWatch() {
    if (isClosed) return;
    final RealtimeChannel? realtime = _realtime;
    if (realtime == null) return;
    final Set<String> targets = _tvEntityByAccount.keys.toSet();
    for (final String account in _watchedAccounts.toList(growable: false)) {
      if (targets.contains(account)) continue;
      realtime.unwatch(account);
      _watchedAccounts.remove(account);
    }
    for (final String account in targets) {
      if (_watchedAccounts.contains(account)) continue;
      _watchedAccounts.add(account);
      unawaited(realtime.watch(account));
    }
  }

  /// TV 的 scene/playback 帧：只更新缓存并调度一次节流 flush。
  ///
  /// 未知 account、非 TV kind 的帧直接丢弃；在线态不随 presence 变化，
  /// 避免实时通道把服务端判定的 online/unavailable 覆盖掉。
  void _onHomeRealtimeStateChanged(
    HomeRealtimeStateChanged event,
    Emitter<HomeState> emit,
  ) {
    final RealtimeDeviceState remote = event.state;
    if (remote.kind.isNotEmpty && remote.kind != 'tv') return;
    final String? entityId = _tvEntityByAccount[remote.account.trim()];
    if (entityId == null) return;

    // TV 主动上报就是在线证据：记录时间，用于纠正字典里滞后的 unavailable。
    _lastTvFrameAt[entityId] = DateTime.now();
    final int? volume = remote.sceneVolume;
    final bool? muted = remote.sceneMuted;
    final String channel = remote.channelName.isNotEmpty
        ? remote.channelName
        : remote.playbackChannel;
    _realtimeAttrsByEntity[entityId] = <String, dynamic>{
      'channel': channel,
      // 音量未上报时写空串，模板不会显示上一次的陈旧数字。
      'volume': volume ?? '',
      // 静音用 '1'/'0' 方便 visibleWhen 精确比较；未上报按「未静音」处理。
      // 写空串会让 `{attr.muted}=0` 求值为假，卡片状态行既不显示音量也不显示静音。
      'muted': muted == null ? '0' : (muted ? '1' : '0'),
      'playback_label': remote.playbackLabel,
      'playback_state': remote.playbackState,
      'scene_kind': remote.sceneKind,
      // 录制状态来自 scene.recording（TV 端已上报），拆成扁平属性供卡片
      // 用 {attr.recording_*} 直接读取；用 '1'/'0' 方便 visibleWhen 精确比较。
      'recording_active': remote.recordingActive ? '1' : '0',
      'recording_channel': remote.recordingChannel,
      'recording_label': remote.recordingLabel,
      'recording_elapsed': remote.recordingElapsed,
    };

    final DateTime now = DateTime.now();
    final DateTime? last = _lastRealtimeFlushAt;
    if (last != null && now.difference(last) < _realtimeFlushInterval) {
      if (_realtimeFlushTimer != null) return; // 窗口内已有 flush 在排队
      final Duration delay = _realtimeFlushInterval - now.difference(last);
      _realtimeFlushTimer = Timer(delay, () {
        _realtimeFlushTimer = null;
        if (!isClosed) add(const FlushHomeRealtimeAttrs());
      });
      return;
    }
    _flushRealtimeAttrs(emit);
  }

  void _onFlushHomeRealtimeAttrs(
    FlushHomeRealtimeAttrs event,
    Emitter<HomeState> emit,
  ) {
    _flushRealtimeAttrs(emit);
  }

  /// 把缓存属性写回当前实体，只 emit 一次；内容没变则不 emit。
  void _flushRealtimeAttrs(Emitter<HomeState> emit) {
    _lastRealtimeFlushAt = DateTime.now();
    if (!state.hasLoaded || _realtimeAttrsByEntity.isEmpty) return;
    final Map<String, HaEntityStateModel> entities =
        Map<String, HaEntityStateModel>.from(state.entities);
    bool changed = false;
    for (final MapEntry<String, Map<String, dynamic>> entry
        in _realtimeAttrsByEntity.entries) {
      final HaEntityStateModel? current = entities[entry.key];
      if (current == null) continue;
      final bool same = entry.value.entries.every(
        (MapEntry<String, dynamic> attr) => current.attributes[attr.key] == attr.value,
      );
      if (same) continue;
      entities[entry.key] = current.mergeAttributes(entry.value);
      changed = true;
    }
    if (_reconcilePresence(entities)) changed = true;
    if (changed) emit(state.copyWith(entities: entities));
  }

  void _onRecoverVirtualPresence(
    RecoverVirtualPresence event,
    Emitter<HomeState> emit,
  ) {
    if (!state.hasLoaded) return;
    final Map<String, HaEntityStateModel> entities =
        Map<String, HaEntityStateModel>.from(state.entities);
    if (!_reconcilePresence(entities)) return;
    emit(state.copyWith(entities: entities));
  }

  /// 首次全量加载失败后的自动重试（5s / 10s / 30s，之后维持 30s）。
  ///
  /// 只有「还没有在线数据」（从未加载成功，或当前只有本地快照）时才重试；
  /// 已有在线卡片时保留旧数据，避免刷新失败把界面清空。连接恢复后页面的
  /// LoadHome 会取消这里的计时器。
  void _scheduleLoadRetry() {
    _loadRetryTimer?.cancel();
    if (_loadRetryDelays.isEmpty) return;
    final int index = _loadRetryAttempt.clamp(0, _loadRetryDelays.length - 1);
    final Duration delay = _loadRetryDelays[index];
    _loadRetryAttempt++;
    _loadRetryTimer = Timer(delay, () {
      if (isClosed) return;
      add(const LoadHome());
    });
  }

  void _onEntityStateChanged(
    EntityStateChanged event,
    Emitter<HomeState> emit,
  ) {
    // 加载完成前不接收推送，避免全量数据到达前把列表"打脏"；
    // 加载完成后允许补入未知实体：空/不完整加载（例如 HA 重启窗口内
    // 只拿到部分实体）可以靠后续 state_changed 自动补齐，不必等手动刷新。
    if (!state.hasLoaded) return;
    final String id = event.entity.entityId;
    final HaEntityStateModel merged =
        _withLastKnown(event.entity, state.entities[id]);
    emit(
      state.copyWith(
        entities: <String, HaEntityStateModel>{
          ...state.entities,
          id: merged,
        },
      ),
    );
    // 门锁这类设备上报后很快休眠，可用值必须尽快落盘，否则冷启动时
    // get_states 已是 unavailable，lastKnown 就永远补不回来。
    // 「刚从 unavailable 唤醒」是低频事件，重置节流让这一帧必定写入；
    // 普通状态变化仍走 5 分钟节流，避免一千多个实体频繁序列化卡帧。
    final bool wokeUp =
        merged.isAvailable &&
        state.entities[id]?.isUnavailable == true;
    if (merged.isAvailable && merged.lastKnownState != null) {
      if (wokeUp) _lastCacheSavedAt = null;
      _saveStates(state.entities.values.toList(growable: false));
    }
  }

  Future<void> _onToggleEntity(
    ToggleEntity event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null || !current.isSwitchable) {
      completeBlocEvent(event.completer, success: false);
      return;
    }

    final bool turnOn = !current.isOn;
    // 乐观更新：先翻转本地状态，指令成功后由 state_changed 事件校准。
    // climate 的 state 是运行模式，不能写 'on'，按支持列表取一个默认模式。
    final String optimisticState;
    if (current.isClimate || current.isWaterHeater) {
      if (!turnOn) {
        optimisticState = 'off';
      } else {
        final List<String> modes = current.isWaterHeater
            ? current.operationModes.where((String m) => m != 'off').toList()
            : current.hvacModes.where((String m) => m != 'off').toList();
        if (current.isWaterHeater && modes.contains('自定义')) {
          optimisticState = '自定义';
        } else {
          optimisticState = modes.contains('auto')
              ? 'auto'
              : (modes.isNotEmpty ? modes.first : 'cool');
        }
      }
    } else {
      optimisticState = turnOn ? 'on' : 'off';
    }
    emit(
      state.copyWith(
        entities: <String, HaEntityStateModel>{
          ...state.entities,
          event.entityId: current.copyWith(state: optimisticState),
        },
        togglingIds: <String>{...state.togglingIds, event.entityId},
        clearError: true,
      ),
    );

    try {
      await repository.setEntityPower(entityId: event.entityId, turnOn: turnOn);
      emit(
        state.copyWith(
          togglingIds: <String>{...state.togglingIds}..remove(event.entityId),
        ),
      );
      _reportAction(
        entity: current,
        action: turnOn ? 'turn_on' : 'turn_off',
        success: true,
        value: turnOn ? 'on' : 'off',
        previousValue: current.state,
      );
      completeBlocEvent(event.completer, success: true);
    } catch (e, s) {
      Injection.get<LogService>().error(
        '开关控制失败：${event.entityId}',
        error: e,
        stackTrace: s,
      );
      // 失败回滚到切换前的状态
      emit(
        state.copyWith(
          entities: <String, HaEntityStateModel>{
            ...state.entities,
            event.entityId: current,
          },
          togglingIds: <String>{...state.togglingIds}..remove(event.entityId),
          errorMessage: mapHaErrorToMessage(e),
          errorType: e.toNetErrorType(),
        ),
      );
      _reportAction(
        entity: current,
        action: turnOn ? 'turn_on' : 'turn_off',
        success: false,
        value: turnOn ? 'on' : 'off',
        previousValue: current.state,
        error: mapHaErrorToMessage(e),
      );
      completeBlocEvent(event.completer, success: false);
    }
  }

  void _onHomeSelected(HomeSelected event, Emitter<HomeState> emit) {
    final List<String> allowed = state.allowedHomes;
    // 只允许一个家庭时，主页的家庭切换入口已隐藏，这里再兜底一次。
    if (allowed.length == 1) {
      emit(
        state.copyWith(
          selectedHomeName: allowed.first,
          selectedAreaId: '',
        ),
      );
      return;
    }
    // 多家庭白名单：拒绝切到白名单外的家庭。
    if (allowed.isNotEmpty &&
        event.homeName.isNotEmpty &&
        !allowed.contains(event.homeName)) {
      return;
    }
    // 切换家庭后房间行会重新计算，清空已选房间避免无效筛选
    emit(
      state.copyWith(
        selectedHomeName: event.homeName,
        selectedAreaId: '',
      ),
    );
  }

  void _onApplyHomeVisibility(
    ApplyHomeVisibility event,
    Emitter<HomeState> emit,
  ) {
    final List<String> homes = event.homes;
    String selected = state.selectedHomeName;
    if (homes.length == 1) {
      selected = homes.first;
    } else if (selected.isNotEmpty && !homes.contains(selected)) {
      selected = '';
    }
    emit(
      state.copyWith(
        allowedHomes: homes,
        selectedHomeName: selected,
        selectedAreaId: '',
      ),
    );
  }

  void _onApplyCardOrder(ApplyCardOrder event, Emitter<HomeState> emit) {
    emit(
      state.copyWith(
        cardOrderAll: event.all,
        cardOrderByHome: event.byHome,
      ),
    );
  }

  void _onAreaSelected(AreaSelected event, Emitter<HomeState> emit) {
    emit(state.copyWith(selectedAreaId: event.areaId));
  }

  Future<void> _onReorderCards(
    ReorderCards event,
    Emitter<HomeState> emit,
  ) async {
    if (event.visibleKeys.isEmpty) return;

    final List<HaDeviceGroup> allGroups = state.allDeviceGroups;
    final List<String> allKeys = allGroups
        .map((HaDeviceGroup group) => group.orderKey)
        .toList(growable: false);
    final Map<String, String> homeByKey = <String, String>{
      for (final HaDeviceGroup group in allGroups)
        group.orderKey: state.homeNameForEntity(
          (group.primary ?? group.entities.first).entityId,
        ),
    };

    final CardOrderPlan plan = CardOrderPlanner.apply(
      allOrder: state.cardOrderAll,
      homeOrders: state.cardOrderByHome,
      allCurrentKeys: allKeys,
      homeByKey: homeByKey,
      viewHome: event.homeName,
      visibleNewOrder: event.visibleKeys,
    );

    emit(
      state.copyWith(
        cardOrderAll: plan.allOrder,
        cardOrderByHome: plan.homeOrders,
      ),
    );
    final int updatedAt = DateTime.now().millisecondsSinceEpoch;
    await _settingsStore?.saveCardOrders(
      all: plan.allOrder,
      byHome: plan.homeOrders,
      updatedAt: updatedAt,
    );
    // 本地保存后异步推送到服务端；未配置服务端时自动跳过。
    if (Injection.isRegistered<DeviceReporter>()) {
      Injection.get<DeviceReporter>().pushLayout(
        all: plan.allOrder,
        byHome: plan.homeOrders,
        updatedAt: updatedAt,
      );
    }
  }

  void _onClearHomeError(ClearHomeError event, Emitter<HomeState> emit) {
    emit(state.copyWith(clearError: true));
  }

  /// 后台更新设备类型/布局字典后：DeviceTypeDictionary.active 已被替换，
  /// 这里 emit 一个新 state 触发 BlocBuilder 重建，卡片即用新布局渲染。
  ///
  /// 字典里也带自有设备的虚拟实体（含 placement 归属）：后台改了家庭/房间后
  /// 热更新会走这里，用新字典重建虚拟 registry + 状态，无需重启 App。
  /// 只重建展示数据，绝不触碰任何设备控制动作。
  void _onDeviceTypesReloaded(
    DeviceTypesReloaded event,
    Emitter<HomeState> emit,
  ) {
    final Map<String, HaEntityStateModel> entities =
        Map<String, HaEntityStateModel>.from(state.entities);
    final HaRegistry registry = _mergeVirtualDevices(state.registry, entities);
    _applyRealtimeAttrs(entities);
    _syncRealtimeWatch();
    emit(state.copyWith(entities: entities, registry: registry));
  }

  // ------------------------------------------------------------ 参数控制

  Future<void> _onSetLightBrightness(
    SetLightBrightness event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null || !current.isLight || !current.supportsBrightness) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    final int percent = event.percent.clamp(1, 100).toInt();
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current
          .mergeAttributes(<String, dynamic>{
            'brightness': (percent * 255 / 100).round(),
          })
          .copyWith(state: 'on'),
      action: () => repository.setLightBrightness(
        entityId: current.entityId,
        percent: percent,
      ),
      actionCode: 'set_brightness',
      value: percent,
      previousValue: current.brightnessPercent,
      completer: event.completer,
    );
  }

  Future<void> _onSetLightColorTemperature(
    SetLightColorTemperature event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null ||
        !current.isLight ||
        !current.supportsColorTemperature) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    final int kelvin = event.kelvin
        .clamp(current.minColorTempKelvin!, current.maxColorTempKelvin!)
        .toInt();
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current
          .mergeAttributes(<String, dynamic>{'color_temp_kelvin': kelvin})
          .copyWith(state: 'on'),
      action: () => repository.setLightColorTemperature(
        entityId: current.entityId,
        kelvin: kelvin,
      ),
      actionCode: 'set_color_temperature',
      value: kelvin,
      previousValue: current.colorTempKelvin,
      completer: event.completer,
    );
  }

  Future<void> _onSetLightEffect(
    SetLightEffect event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null ||
        !current.isLight ||
        !current.effectList.contains(event.effect)) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current
          .mergeAttributes(<String, dynamic>{'effect': event.effect})
          .copyWith(state: 'on'),
      action: () => repository.setLightEffect(
        entityId: current.entityId,
        effect: event.effect,
      ),
      actionCode: 'set_effect',
      value: event.effect,
      previousValue: current.effect,
      completer: event.completer,
    );
  }

  Future<void> _onSetClimateTemperature(
    SetClimateTemperature event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null || !current.isClimate) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    final double step = current.targetTempStep;
    final double clamped = event.temperature
        .clamp(current.minTargetTemperature, current.maxTargetTemperature)
        .toDouble();
    final double temperature = (clamped / step).round() * step;
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current.mergeAttributes(<String, dynamic>{
        'temperature': temperature,
      }),
      action: () => repository.setClimateTemperature(
        entityId: current.entityId,
        temperature: temperature,
      ),
      actionCode: 'set_temperature',
      value: temperature,
      previousValue: current.targetTemperature,
      completer: event.completer,
    );
  }

  Future<void> _onSetClimateHvacMode(
    SetClimateHvacMode event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null ||
        !current.isClimate ||
        (event.mode != 'off' && !current.hvacModes.contains(event.mode))) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current.copyWith(state: event.mode),
      action: () => repository.setClimateHvacMode(
        entityId: current.entityId,
        mode: event.mode,
      ),
      actionCode: 'set_hvac_mode',
      value: event.mode,
      previousValue: current.state,
      completer: event.completer,
    );
  }

  Future<void> _onSetClimateFanMode(
    SetClimateFanMode event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null ||
        !current.isClimate ||
        !current.fanModes.contains(event.mode)) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current.mergeAttributes(<String, dynamic>{
        'fan_mode': event.mode,
      }),
      action: () => repository.setClimateFanMode(
        entityId: current.entityId,
        mode: event.mode,
      ),
      actionCode: 'set_fan_mode',
      value: event.mode,
      previousValue: current.fanMode,
      completer: event.completer,
    );
  }

  Future<void> _onSetClimateSwingMode(
    SetClimateSwingMode event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null ||
        !current.isClimate ||
        !current.swingModes.contains(event.mode)) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current.mergeAttributes(<String, dynamic>{
        'swing_mode': event.mode,
      }),
      action: () => repository.setClimateSwingMode(
        entityId: current.entityId,
        mode: event.mode,
      ),
      actionCode: 'set_swing_mode',
      value: event.mode,
      previousValue: current.swingMode,
      completer: event.completer,
    );
  }

  Future<void> _onSetFanPresetMode(
    SetFanPresetMode event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null ||
        !current.isFan ||
        !current.presetModes.contains(event.mode)) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current.mergeAttributes(<String, dynamic>{
        'preset_mode': event.mode,
      }),
      action: () => repository.setFanPresetMode(
        entityId: current.entityId,
        mode: event.mode,
      ),
      actionCode: 'set_preset_mode',
      value: event.mode,
      previousValue: current.presetMode,
      completer: event.completer,
    );
  }

  Future<void> _onSetFanPercentage(
    SetFanPercentage event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null || !current.isFan) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    final int percentage = event.percentage.clamp(0, 100).toInt();
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current.mergeAttributes(<String, dynamic>{
        'percentage': percentage,
      }),
      action: () => repository.setFanPercentage(
        entityId: current.entityId,
        percentage: percentage,
      ),
      actionCode: 'set_percentage',
      value: percentage,
      previousValue: current.fanPercentage,
      completer: event.completer,
    );
  }

  Future<void> _onSetFanOscillating(
    SetFanOscillating event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null || !current.isFan) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current.mergeAttributes(<String, dynamic>{
        'oscillating': event.oscillating,
      }),
      action: () => repository.setFanOscillating(
        entityId: current.entityId,
        oscillating: event.oscillating,
      ),
      actionCode: 'set_oscillating',
      value: event.oscillating,
      previousValue: current.isOscillating,
      completer: event.completer,
    );
  }

  Future<void> _onPressEntityButton(
    PressEntityButton event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null ||
        current.domain != 'button' ||
        current.state == 'unavailable') {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    try {
      await repository.pressButton(entityId: current.entityId);
      _reportAction(
        entity: current,
        action: 'press',
        success: true,
      );
      completeBlocEvent(event.completer, success: true);
    } catch (e, s) {
      Injection.get<LogService>().error(
        '按钮操作失败：${current.entityId}',
        error: e,
        stackTrace: s,
      );
      emit(
        state.copyWith(
          errorMessage: mapHaErrorToMessage(e),
          errorType: e.toNetErrorType(),
        ),
      );
      _reportAction(
        entity: current,
        action: 'press',
        success: false,
        error: mapHaErrorToMessage(e),
      );
      completeBlocEvent(event.completer, success: false);
    }
  }

  Future<void> _onSelectEntityOption(
    SelectEntityOption event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null ||
        current.domain != 'select' ||
        !current.isAvailable ||
        !current.options.contains(event.option)) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current.copyWith(state: event.option),
      action: () => repository.selectOption(
        entityId: current.entityId,
        option: event.option,
      ),
      actionCode: 'select_option',
      value: event.option,
      previousValue: current.state,
      completer: event.completer,
    );
  }

  Future<void> _onSetWaterHeaterTemperature(
    SetWaterHeaterTemperature event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null || !current.isWaterHeater) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    final double step = current.targetTempStep;
    final double clamped = event.temperature
        .clamp(current.minTargetTemperature, current.maxTargetTemperature)
        .toDouble();
    final double temperature = (clamped / step).round() * step;
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current.mergeAttributes(<String, dynamic>{
        'temperature': temperature,
      }),
      action: () => repository.setWaterHeaterTemperature(
        entityId: current.entityId,
        temperature: temperature,
      ),
      actionCode: 'set_temperature',
      value: temperature,
      previousValue: current.targetTemperature,
      completer: event.completer,
    );
  }

  Future<void> _onSetWaterHeaterOperationMode(
    SetWaterHeaterOperationMode event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null ||
        !current.isWaterHeater ||
        (event.mode != 'off' && !current.operationModes.contains(event.mode))) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current.copyWith(state: event.mode),
      action: () => repository.setWaterHeaterOperationMode(
        entityId: current.entityId,
        mode: event.mode,
      ),
      actionCode: 'set_operation_mode',
      value: event.mode,
      previousValue: current.operationMode,
      completer: event.completer,
    );
  }

  Future<void> _onSetTextEntityValue(
    SetTextEntityValue event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null || current.domain != 'text' || !current.isAvailable) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current.copyWith(state: event.value),
      action: () => repository.setTextValue(
        entityId: current.entityId,
        value: event.value,
      ),
      actionCode: 'set_text',
      value: event.value,
      previousValue: current.state,
      completer: event.completer,
    );
  }

  Future<void> _onSetNumberEntityValue(
    SetNumberEntityValue event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null || current.domain != 'number' || !current.isAvailable) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    final String text = event.value == event.value.roundToDouble()
        ? event.value.toStringAsFixed(0)
        : event.value.toString();
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: current.copyWith(state: text),
      action: () => repository.setNumberValue(
        entityId: current.entityId,
        value: event.value,
      ),
      actionCode: 'set_number',
      value: event.value,
      previousValue: current.state,
      completer: event.completer,
    );
  }

  Future<void> _onMediaPlayerCommand(
    MediaPlayerCommand event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null || !current.isMediaPlayer || !current.isAvailable) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    final MediaActionPlan? plan = resolveMediaAction(event.command, current);
    if (plan == null) {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    // 音量类命令携带值（+0.1 / -0.1）时才用；_applyEntityPatch 只接受 state，
    // 属性补丁直接合并进 attributes，供卡片占位符实时读取。
    final Map<String, dynamic>? patchedAttributes =
        plan.optimisticAttributes == null
            ? null
            : <String, dynamic>{
                ...current.attributes,
                ...plan.optimisticAttributes!,
              };
    final HaEntityStateModel patched = current.copyWith(
      state: plan.optimisticState,
      attributes: patchedAttributes,
    );
    await _applyEntityPatch(
      emit: emit,
      current: current,
      patched: patched,
      action: () => repository.callMediaService(
        entityId: current.entityId,
        service: plan.service,
        serviceData: plan.serviceData,
      ),
      actionCode: 'media_${event.command}',
      value: event.value ?? plan.optimisticState,
      previousValue: current.state,
      completer: event.completer,
    );
  }

  Future<void> _onPressNotifyAction(
    PressNotifyAction event,
    Emitter<HomeState> emit,
  ) async {
    if (_blockHaInteraction(event.completer, emit)) return;
    final HaEntityStateModel? current = state.entities[event.entityId];
    if (current == null ||
        current.domain != 'notify' ||
        current.state == 'unavailable') {
      completeBlocEvent(event.completer, success: false);
      return;
    }
    try {
      await repository.pressNotifyAction(
        entityId: current.entityId,
        message: event.message,
      );
      _reportAction(
        entity: current,
        action: 'notify',
        success: true,
        value: event.message,
      );
      completeBlocEvent(event.completer, success: true);
    } catch (e, s) {
      Injection.get<LogService>().error(
        'notify 动作执行失败：${current.entityId}',
        error: e,
        stackTrace: s,
      );
      emit(
        state.copyWith(
          errorMessage: mapHaErrorToMessage(e),
          errorType: e.toNetErrorType(),
        ),
      );
      _reportAction(
        entity: current,
        action: 'notify',
        success: false,
        value: event.message,
        error: mapHaErrorToMessage(e),
      );
      completeBlocEvent(event.completer, success: false);
    }
  }

  /// 统一生成 HA 操作事件；没有注入上报器时静默跳过。
  ///
  /// 上报失败不能影响控制链路，因此这里吞掉采集/序列化异常。
  void _reportAction({
    required HaEntityStateModel entity,
    required String action,
    required bool success,
    Object? value,
    Object? previousValue,
    String? error,
    String? entityName,
    String? cardName,
    String? buttonId,
  }) {
    final HaActionReporter? reporter = _actionReporter;
    if (reporter == null) return;
    SceneSnapshot? scene;
    try {
      scene = _sceneProvider?.snapshot();
    } catch (_) {
      // 场景采集失败不影响 HA 操作本身的上报。
    }
    try {
      final DateTime now = DateTime.now();
      final String? deviceId = state.registry.deviceIdOf(entity.entityId);
      final String? areaId = state.registry.areaIdOf(entity.entityId);
      reporter.report(
        HaActionReport(
          eventId: '${now.microsecondsSinceEpoch}-${_actionSeq++}',
          at: now,
          action: action,
          entityId: entity.entityId,
          entityName: entityName ?? entity.displayName,
          deviceId: deviceId,
          deviceName:
              deviceId == null ? null : state.registry.devices[deviceId]?.name,
          areaId: areaId,
          areaName: areaId == null ? null : _areaNameOf(areaId),
          value: _trimReportValue(value),
          previousValue: _trimReportValue(previousValue),
          success: success,
          error: error,
          cardName: cardName,
          buttonId:
              buttonId ?? (action == 'press' ? entity.entityId : null),
          trigger: _actionTrigger(scene),
          scene: scene,
        ),
      );
    } catch (_) {
      // 上报不可用（例如通道未启动/序列化失败）时不打断控制。
    }
  }

  /// 卡片点击进入详情时调用；路由跳转本身不经过 HA，因此单独上报。
  void reportCardOpened(HaDeviceGroup group) {
    if (group.deviceId == null) return;
    final HaEntityStateModel entity = group.primary ?? group.entities.first;
    _reportAction(
      entity: entity,
      action: 'open_device_detail',
      success: true,
      value: group.title,
      entityName: group.title,
      cardName: group.title,
    );
  }

  String? _areaNameOf(String areaId) {
    for (final HaArea area in state.registry.areas) {
      if (area.areaId == areaId) return area.name;
    }
    return null;
  }

  String _actionTrigger(SceneSnapshot? scene) {
    if (scene == null) return 'unknown';
    if (scene.kind == SceneKind.deviceDetail) return 'device_detail';
    if (scene.kind == SceneKind.home) return 'home_card';
    return 'unknown';
  }

  /// 文本类设置值可能很长/含隐私内容，上报时截断。
  Object? _trimReportValue(Object? value) {
    if (value is String && value.length > 120) {
      return '${value.substring(0, 117)}...';
    }
    return value;
  }

  /// 乐观更新单个实体属性，失败时回滚并写入错误。
  Future<void> _applyEntityPatch({
    required Emitter<HomeState> emit,
    required HaEntityStateModel current,
    required HaEntityStateModel patched,
    required Future<void> Function() action,
    required String actionCode,
    Object? value,
    Object? previousValue,
    Completer<bool>? completer,
  }) async {
    emit(
      state.copyWith(
        entities: <String, HaEntityStateModel>{
          ...state.entities,
          current.entityId: patched,
        },
        clearError: true,
      ),
    );
    try {
      await action();
      _reportAction(
        entity: current,
        action: actionCode,
        success: true,
        value: value,
        previousValue: previousValue,
      );
      completeBlocEvent(completer, success: true);
    } catch (e, s) {
      Injection.get<LogService>().error(
        '设备参数控制失败：${current.entityId}',
        error: e,
        stackTrace: s,
      );
      emit(
        state.copyWith(
          entities: <String, HaEntityStateModel>{
            ...state.entities,
            current.entityId: current,
          },
          errorMessage: mapHaErrorToMessage(e),
          errorType: e.toNetErrorType(),
        ),
      );
      _reportAction(
        entity: current,
        action: actionCode,
        success: false,
        value: value,
        previousValue: previousValue,
        error: mapHaErrorToMessage(e),
      );
      completeBlocEvent(completer, success: false);
    }
  }

  @override
  Future<void> close() {
    _loadRetryTimer?.cancel();
    _realtimeFlushTimer?.cancel();
    _presenceRecheckTimer?.cancel();
    // 释放本 Bloc 持有的 watch 引用；遥控页若也在看同一台，通道侧计数不会归零。
    final RealtimeChannel? realtime = _realtime;
    if (realtime != null) {
      for (final String account in _watchedAccounts) {
        realtime.unwatch(account);
      }
      _watchedAccounts.clear();
    }
    _sampler.stop();
    _subscription?.cancel();
    _realtimeSub?.cancel();
    return super.close();
  }
}
