import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:pscreen_home/app/config/ha_config.dart';
import 'package:pscreen_home/core/di/get_it.dart';
import 'package:pscreen_home/core/storage/settings_store.dart';
import 'package:pscreen_screen/core/logging/log_service.dart';
import 'package:pscreen_screen/core/network/realtime_channel.dart';
import 'package:pscreen_home/core/network/ha_net_exceptions.dart';
import 'package:pscreen_home/core/network/ha_ws_client.dart';
import 'package:pscreen_home/features/connection/domain/repositories/connection_repository.dart';
import 'package:pscreen_home/features/home/application/bloc/home_bloc.dart';
import 'package:pscreen_home/features/home/application/bloc/home_event.dart';
import 'package:pscreen_home/features/home/application/bloc/home_state.dart';
import 'package:pscreen_home/features/home/application/metric_history.dart';
import 'package:pscreen_home/features/home/domain/models/device_type_dictionary.dart';
import 'package:pscreen_home/features/home/domain/models/ha_device_group.dart';
import 'package:pscreen_home/features/home/domain/models/ha_entity_state_model.dart';
import 'package:pscreen_home/features/home/domain/models/ha_registry_model.dart';
import 'package:pscreen_home/features/home/domain/models/fan_summary.dart';
import 'package:pscreen_home/features/home/domain/models/home_climate_summary.dart';
import 'package:pscreen_home/features/home/domain/models/kettle_summary.dart';
import 'package:pscreen_home/features/home/domain/models/metric.dart';
import 'package:pscreen_home/features/home/domain/models/metric_sample.dart';
import 'package:pscreen_home/features/home/domain/models/washer_summary.dart';
import 'package:pscreen_home/features/home/domain/models/water_heater_summary.dart';
import 'package:pscreen_home/features/home/domain/models/water_usage_record.dart';
import 'package:pscreen_home/features/home/domain/repositories/home_repository.dart';
import 'package:pscreen_home/features/home/domain/repositories/home_state_cache.dart';
import 'package:pscreen_home/features/home/domain/repositories/registry_cache.dart';

/// 内存版卡片顺序存储：验证 Bloc 读取与写回。
class _FakeCardOrderStore extends SettingsStore {
  _FakeCardOrderStore({
    this.all = const <String>[],
    this.byHome = const <String, List<String>>{},
  });

  List<String> all;
  Map<String, List<String>> byHome;
  int saveCalls = 0;

  @override
  List<String> get cardOrderAll => all;

  @override
  Map<String, List<String>> get cardOrderByHome => byHome;

  @override
  Future<void> saveCardOrders({
    required List<String> all,
    required Map<String, List<String>> byHome,
    int? updatedAt,
  }) async {
    this.all = List<String>.of(all);
    this.byHome = <String, List<String>>{
      for (final MapEntry<String, List<String>> entry in byHome.entries)
        entry.key: List<String>.of(entry.value),
    };
    saveCalls++;
  }
}

/// 内存版 HomeRepository：可控成功/失败，可注入实时状态事件
class _FakeHomeRepository implements HomeRepository {
  _FakeHomeRepository({required this.states});

  List<HaEntityStateModel> states;
  HaRegistry registry = HaRegistry.empty;
  Object? fetchError;
  Object? toggleError;
  Object? controlError;
  final List<(String, bool)> toggleCalls = <(String, bool)>[];
  final List<(String, int)> brightnessCalls = <(String, int)>[];
  final List<(String, int)> colorTempCalls = <(String, int)>[];
  final List<(String, String)> effectCalls = <(String, String)>[];
  final List<(String, double)> climateTempCalls = <(String, double)>[];
  final List<(String, String)> hvacModeCalls = <(String, String)>[];
  final List<(String, String)> fanModeCalls = <(String, String)>[];
  final List<(String, String)> swingModeCalls = <(String, String)>[];
  final List<(String, String)> fanPresetCalls = <(String, String)>[];
  final List<(String, int)> fanPercentageCalls = <(String, int)>[];
  final List<(String, bool)> fanOscillatingCalls = <(String, bool)>[];
  final List<String> buttonCalls = <String>[];
  final List<(String, String)> selectCalls = <(String, String)>[];
  final List<(String, double)> waterHeaterTempCalls = <(String, double)>[];
  final List<(String, String)> waterHeaterModeCalls = <(String, String)>[];
  final List<(String, String)> textCalls = <(String, String)>[];
  final List<(String, double)> numberCalls = <(String, double)>[];
  final List<(String, String)> notifyCalls = <(String, String)>[];
  List<WaterUsageRecord> usageRecords = <WaterUsageRecord>[];
  final StreamController<HaEntityStateModel> _events =
      StreamController<HaEntityStateModel>.broadcast();

  @override
  Future<List<HaEntityStateModel>> fetchStates() async {
    if (fetchError != null) throw fetchError!;
    return states;
  }

  @override
  Future<HaRegistry> fetchRegistry() async => registry;

  @override
  Stream<HaEntityStateModel> watchStateChanges() => _events.stream;

  @override
  Future<void> setEntityPower({
    required String entityId,
    required bool turnOn,
  }) async {
    toggleCalls.add((entityId, turnOn));
    if (toggleError != null) throw toggleError!;
  }

  @override
  Future<void> setLightBrightness({
    required String entityId,
    required int percent,
  }) async {
    brightnessCalls.add((entityId, percent));
    _throwControlError();
  }

  @override
  Future<void> setLightColorTemperature({
    required String entityId,
    required int kelvin,
  }) async {
    colorTempCalls.add((entityId, kelvin));
    _throwControlError();
  }

  @override
  Future<void> setLightEffect({
    required String entityId,
    required String effect,
  }) async {
    effectCalls.add((entityId, effect));
    _throwControlError();
  }

  @override
  Future<void> setClimateTemperature({
    required String entityId,
    required double temperature,
  }) async {
    climateTempCalls.add((entityId, temperature));
    _throwControlError();
  }

  @override
  Future<void> setClimateHvacMode({
    required String entityId,
    required String mode,
  }) async {
    hvacModeCalls.add((entityId, mode));
    _throwControlError();
  }

  @override
  Future<void> setClimateFanMode({
    required String entityId,
    required String mode,
  }) async {
    fanModeCalls.add((entityId, mode));
    _throwControlError();
  }

  @override
  Future<void> setClimateSwingMode({
    required String entityId,
    required String mode,
  }) async {
    swingModeCalls.add((entityId, mode));
    _throwControlError();
  }

  @override
  Future<void> setFanPresetMode({
    required String entityId,
    required String mode,
  }) async {
    fanPresetCalls.add((entityId, mode));
    _throwControlError();
  }

  @override
  Future<void> setFanPercentage({
    required String entityId,
    required int percentage,
  }) async {
    fanPercentageCalls.add((entityId, percentage));
    _throwControlError();
  }

  @override
  Future<void> setFanOscillating({
    required String entityId,
    required bool oscillating,
  }) async {
    fanOscillatingCalls.add((entityId, oscillating));
    _throwControlError();
  }

  @override
  Future<void> pressButton({required String entityId}) async {
    buttonCalls.add(entityId);
    _throwControlError();
  }

  @override
  Future<void> selectOption({
    required String entityId,
    required String option,
  }) async {
    selectCalls.add((entityId, option));
    _throwControlError();
  }

  @override
  Future<void> setWaterHeaterTemperature({
    required String entityId,
    required double temperature,
  }) async {
    waterHeaterTempCalls.add((entityId, temperature));
    _throwControlError();
  }

  @override
  Future<void> setWaterHeaterOperationMode({
    required String entityId,
    required String mode,
  }) async {
    waterHeaterModeCalls.add((entityId, mode));
    _throwControlError();
  }

  @override
  Future<List<WaterUsageRecord>> fetchWaterUsageRecords({
    required String entityId,
    required DateTime start,
    required DateTime end,
  }) async => usageRecords;

  @override
  Future<List<MetricSample>> fetchMetricDetail({
    required List<String> entityIds,
    required DateTime start,
    required DateTime end,
  }) async => const <MetricSample>[];

  @override
  Future<List<MetricSample>> fetchMetricStats({
    required List<String> statisticIds,
    required DateTime start,
    required DateTime end,
    required String period,
  }) async => const <MetricSample>[];

  @override
  Future<void> setTextValue({
    required String entityId,
    required String value,
  }) async {
    textCalls.add((entityId, value));
    _throwControlError();
  }

  @override
  Future<void> setNumberValue({
    required String entityId,
    required double value,
  }) async {
    numberCalls.add((entityId, value));
    _throwControlError();
  }

  @override
  Future<void> pressNotifyAction({
    required String entityId,
    required String message,
  }) async {
    notifyCalls.add((entityId, message));
    _throwControlError();
  }

  final List<({String entityId, String service, Map<String, dynamic>? data})> mediaCalls =
      <({String entityId, String service, Map<String, dynamic>? data})>[];

  @override
  Future<void> callMediaService({
    required String entityId,
    required String service,
    Map<String, dynamic>? serviceData,
  }) async {
    mediaCalls.add((entityId: entityId, service: service, data: serviceData));
    _throwControlError();
  }

  void _throwControlError() {
    if (controlError != null) throw controlError!;
  }

  void emitChange(HaEntityStateModel entity) => _events.add(entity);
}

HaEntityStateModel _entity(
  String entityId,
  String state, {
  Map<String, dynamic> attributes = const <String, dynamic>{},
}) => HaEntityStateModel(
  entityId: entityId,
  state: state,
  attributes: <String, dynamic>{'friendly_name': entityId, ...attributes},
);

Future<bool> _load(HomeBloc bloc) {
  final Completer<bool> completer = Completer<bool>();
  bloc.add(LoadHome(completer: completer));
  return completer.future.timeout(const Duration(seconds: 5));
}

Future<bool> _toggle(HomeBloc bloc, String entityId) {
  final Completer<bool> completer = Completer<bool>();
  bloc.add(ToggleEntity(entityId: entityId, completer: completer));
  return completer.future.timeout(const Duration(seconds: 5));
}

/// 派发带 completer 的事件并等待完成。
Future<bool> _run(
  HomeBloc bloc,
  void Function(Completer<bool> completer) dispatch,
) {
  final Completer<bool> completer = Completer<bool>();
  dispatch(completer);
  return completer.future.timeout(const Duration(seconds: 5));
}

const Map<String, dynamic> _lightAttributes = <String, dynamic>{
  'friendly_name': '卧室大灯',
  'brightness': 204,
  'color_temp_kelvin': 3500,
  'min_color_temp_kelvin': 2700,
  'max_color_temp_kelvin': 5700,
  'supported_color_modes': <String>['color_temp'],
  'effect_list': <String>['明亮模式', '电视模式'],
  'effect': '电视模式',
};

const Map<String, dynamic> _climateAttributes = <String, dynamic>{
  'friendly_name': '卧室空调',
  'temperature': 26.5,
  'min_temp': 16,
  'max_temp': 31,
  'target_temp_step': 0.5,
  'current_temperature': 35.0,
  'current_humidity': 55,
  'hvac_modes': <String>['cool', 'heat', 'off'],
  'fan_modes': <String>['自动', '三档'],
  'fan_mode': '三档',
  'swing_modes': <String>['off', 'vertical'],
  'swing_mode': 'off',
};

/// 测试用采样器：独立内存历史，避免用例之间互相污染。
MetricSampler _powerSampler() =>
    MetricSampler(store: MetricHistoryStore(), log: getIt<LogService>());

void main() {
  setUp(() {
    getIt.registerLazySingleton<LogService>(() => const LogService());
  });
  tearDown(() async {
    await getIt.reset();
  });

  group('HomeBloc 加载', () {
    test('LoadHome 成功：实体入缓存，quickControls 灯在前、开关在后', () async {
      final _FakeHomeRepository repo = _FakeHomeRepository(
        states: <HaEntityStateModel>[
          _entity('switch.plug', 'on'),
          _entity('light.bedroom', 'on'),
          _entity('sensor.temp', '24'),
        ],
      );
      final HomeBloc bloc = HomeBloc(
        repository: repo,
        sampler: _powerSampler(),
      );
      addTearDown(bloc.close);

      expect(await _load(bloc), isTrue);
      expect(bloc.state.entities.length, 3);
      expect(bloc.state.quickControls.map((e) => e.entityId).toList(), <String>[
        'light.bedroom',
        'switch.plug',
      ]);
      expect(bloc.state.isLoading, isFalse);
      expect(bloc.state.hasLoaded, isTrue);
      expect(bloc.state.errorMessage, isNull);

      // 全实体分组：sensor 也会成组，但没有可开关主实体
      expect(bloc.state.deviceGroups.length, 3);
      final HaDeviceGroup sensorGroup = bloc.state.deviceGroups.firstWhere(
        (HaDeviceGroup g) => g.title == 'sensor.temp',
      );
      expect(sensorGroup.primary, isNull);
      expect(sensorGroup.statusLabel, contains('可用'));
    });

    test('LoadHome 失败：写入 errorMessage 与 errorType', () async {
      final _FakeHomeRepository repo = _FakeHomeRepository(
        states: <HaEntityStateModel>[],
      )..fetchError = const HaDisconnectException();
      final HomeBloc bloc = HomeBloc(
        repository: repo,
        sampler: _powerSampler(),
      );
      addTearDown(bloc.close);

      expect(await _load(bloc), isFalse);
      expect(bloc.state.errorMessage, '与 Home Assistant 的连接已断开');
      expect(bloc.state.errorType, HaErrorType.disconnect);
      expect(bloc.state.hasLoaded, isFalse);
    });

    test('首次加载失败后自动重试，成功后 hasLoaded=true', () async {
      final _FakeHomeRepository repo = _FakeHomeRepository(
        states: <HaEntityStateModel>[_entity('light.bedroom', 'on')],
      )..fetchError = const HaDisconnectException();
      final HomeBloc bloc = HomeBloc(
        repository: repo,
        sampler: _powerSampler(),
        loadRetryDelays: const <Duration>[Duration(milliseconds: 20)],
      );
      addTearDown(bloc.close);

      expect(await _load(bloc), isFalse);
      expect(bloc.state.hasLoaded, isFalse);

      final Future<HomeState> loaded = bloc.stream.firstWhere(
        (HomeState state) => state.hasLoaded,
      );
      repo.fetchError = null;
      final HomeState state = await loaded.timeout(const Duration(seconds: 2));

      expect(state.entities.length, 1);
      expect(state.isLoading, isFalse);
      expect(state.errorMessage, isNull);
    });

    test('get_states 返回空列表：保留已有实体并自动重试恢复', () async {
      final _FakeHomeRepository repo = _FakeHomeRepository(
        states: <HaEntityStateModel>[_entity('switch.plug', 'on')],
      );
      final HomeBloc bloc = HomeBloc(
        repository: repo,
        sampler: _powerSampler(),
        loadRetryDelays: const <Duration>[Duration(milliseconds: 20)],
      );
      addTearDown(bloc.close);

      expect(await _load(bloc), isTrue);
      expect(bloc.state.entities.length, 1);

      // HA 重启窗口内 WebSocket 已就绪但实体尚未加载完：get_states 返回空。
      repo.states = <HaEntityStateModel>[];
      expect(await _load(bloc), isFalse);
      expect(bloc.state.hasLoaded, isTrue);
      expect(bloc.state.entities.length, 1, reason: '空响应不能清空已有卡片');
      expect(bloc.state.errorMessage, isNotNull);

      // 自动重试期间 HA 完成启动，下一轮拿到完整实体后恢复正常。
      final Future<HomeState> recovered = bloc.stream.firstWhere(
        (HomeState s) =>
            s.errorMessage == null && s.entities.containsKey('light.bedroom'),
      );
      repo.states = <HaEntityStateModel>[
        _entity('switch.plug', 'on'),
        _entity('light.bedroom', 'off'),
      ];
      final HomeState state = await recovered.timeout(
        const Duration(seconds: 2),
      );
      expect(state.entities.length, 2);
      expect(state.errorMessage, isNull);
    });

    test('加载完成前的实时事件被忽略，避免把列表打脏', () async {
      final _FakeHomeRepository repo = _FakeHomeRepository(
        states: <HaEntityStateModel>[_entity('light.bedroom', 'on')],
      );
      final HomeBloc bloc = HomeBloc(
        repository: repo,
        sampler: _powerSampler(),
      );
      addTearDown(bloc.close);

      repo.emitChange(_entity('light.early', 'on'));
      await Future<void>.delayed(const Duration(milliseconds: 50));

      expect(bloc.state.hasLoaded, isFalse);
      expect(bloc.state.entities, isEmpty);
    });
  });

  group('HomeBloc 开关控制', () {
    late _FakeHomeRepository repo;
    late HomeBloc bloc;

    setUp(() async {
      repo = _FakeHomeRepository(
        states: <HaEntityStateModel>[
          _entity('light.bedroom', 'on'),
          _entity('switch.plug', 'off'),
        ],
      );
      bloc = HomeBloc(repository: repo, sampler: _powerSampler());
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    test('成功：乐观翻转 + 指令下发后清理 pending', () async {
      expect(await _toggle(bloc, 'light.bedroom'), isTrue);
      expect(repo.toggleCalls, <(String, bool)>[('light.bedroom', false)]);
      expect(bloc.state.entities['light.bedroom']!.isOn, isFalse);
      expect(bloc.state.togglingIds, isEmpty);
      expect(bloc.state.errorMessage, isNull);
    });

    test('失败：回滚到原状态并写入错误', () async {
      repo.toggleError = const HaRequestException(1, '设备离线');

      expect(await _toggle(bloc, 'light.bedroom'), isFalse);
      expect(
        bloc.state.entities['light.bedroom']!.isOn,
        isTrue,
        reason: '控制失败必须回滚乐观更新',
      );
      expect(bloc.state.togglingIds, isEmpty);
      expect(bloc.state.errorMessage, '设备离线');
      expect(bloc.state.errorType, HaErrorType.requestError);
    });

    test('不可控实体（sensor 域）直接拒绝', () async {
      repo.states = <HaEntityStateModel>[_entity('sensor.temp', '24')];
      expect(await _load(bloc), isTrue);

      expect(await _toggle(bloc, 'sensor.temp'), isFalse);
      expect(repo.toggleCalls, isEmpty);
    });

    test('实时事件：更新已加载实体，补齐未加载实体', () async {
      repo.emitChange(_entity('light.bedroom', 'off'));
      await bloc.stream.firstWhere(
        (HomeState s) => s.entities['light.bedroom']?.state == 'off',
      );
      expect(bloc.state.entities['light.bedroom']!.isOn, isFalse);

      final int before = bloc.state.entities.length;
      repo.emitChange(_entity('light.not_loaded', 'on'));
      // 加载完成后未知实体要被补进来，否则空 / 不完整加载后无法自愈。
      await bloc.stream.firstWhere(
        (HomeState s) => s.entities.containsKey('light.not_loaded'),
      );
      expect(bloc.state.entities.length, before + 1);
      expect(bloc.state.entities['light.not_loaded']!.isOn, isTrue);
    });

    test('ClearHomeError 清除错误提示', () async {
      repo.toggleError = const HaRequestException(1, '失败');
      await _toggle(bloc, 'light.bedroom');
      expect(bloc.state.errorMessage, isNotNull);

      bloc.add(const ClearHomeError());
      await bloc.stream.firstWhere((HomeState s) => s.errorMessage == null);
      expect(bloc.state.errorMessage, isNull);
    });
  });

  group('HomeBloc 房间分组', () {
    late _FakeHomeRepository repo;
    late HomeBloc bloc;

    setUp(() async {
      repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity('light.bedroom', 'on'),
                _entity('light.living', 'off'),
                _entity('switch.plug', 'off'),
              ],
            )
            ..registry = HaRegistry(
              areas: <HaArea>[
                const HaArea(areaId: 'living', name: '客厅'),
                const HaArea(areaId: 'bedroom', name: '卧室'),
                const HaArea(areaId: 'kitchen', name: '厨房'),
              ],
              areaIdByEntity: <String, String>{
                'light.bedroom': 'bedroom',
                'light.living': 'living',
              },
            );
      bloc = HomeBloc(repository: repo, sampler: _powerSampler());
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    test('availableAreas 仅含可控实体的房间，数量与归属标注正确', () {
      expect(
        bloc.state.availableAreas.map((HaArea a) => a.name).toList(),
        <String>['客厅', '卧室'],
        reason: '厨房无可控实体，不应出现',
      );
      expect(bloc.state.areaCount('living'), 1);
      expect(bloc.state.areaLabelFor('light.living'), '客厅');
      expect(bloc.state.areaLabelFor('switch.plug'), '未分配房间');
    });

    test('AreaSelected 按房间过滤网格，切回全部恢复', () async {
      bloc.add(const AreaSelected('bedroom'));
      await bloc.stream.firstWhere(
        (HomeState s) => s.selectedAreaId == 'bedroom',
      );
      expect(bloc.state.quickControls.map((e) => e.entityId).toList(), <String>[
        'light.bedroom',
      ]);

      bloc.add(const AreaSelected(''));
      await bloc.stream.firstWhere((HomeState s) => s.selectedAreaId.isEmpty);
      expect(bloc.state.quickControls.length, 3);
    });

    test('所选房间不在可筛选集合时回退「全部」', () async {
      bloc.add(const AreaSelected('kitchen'));
      await bloc.stream.firstWhere(
        (HomeState s) =>
            s.selectedAreaId == 'kitchen' && s.effectiveAreaId.isEmpty,
      );
      expect(bloc.state.quickControls.length, 3);
    });

    test('重新加载后所选房间从注册表消失则自动清空', () async {
      bloc.add(const AreaSelected('bedroom'));
      await bloc.stream.firstWhere(
        (HomeState s) => s.selectedAreaId == 'bedroom',
      );

      repo.registry = const HaRegistry(
        areas: <HaArea>[HaArea(areaId: 'living', name: '客厅')],
      );
      expect(await _load(bloc), isTrue);
      expect(bloc.state.selectedAreaId, '');
    });

    test('选中虚拟设备（TV/ESP）的房间后重新加载不被清空回「全部」', () async {
      final DeviceTypeDictionary previous = DeviceTypeDictionary.active;
      DeviceTypeDictionary.active = DeviceTypeDictionary.fromApiJson(
        <String, dynamic>{
          'virtualDevices': <dynamic>[
            <String, dynamic>{
              'entityId': 'virtual.tv_terminal_m1',
              'deviceId': 'vdev_m1',
              'machineId': 'm1',
              'group': 'tv_terminal',
              'name': '虚拟电视',
              'typeKey': 'tv_terminal',
              'home': '棠德304',
              'room': '客厅',
              'state': 'online',
            },
          ],
        },
      );
      addTearDown(() => DeviceTypeDictionary.active = previous);
      expect(await _load(bloc), isTrue);

      const String virtualAreaId = 'varea:棠德304 客厅';
      expect(
        bloc.state.availableAreas.map((HaArea a) => a.areaId),
        contains(virtualAreaId),
      );
      bloc.add(const AreaSelected(virtualAreaId));
      await bloc.stream.firstWhere(
        (HomeState s) => s.selectedAreaId == virtualAreaId,
      );
      expect(bloc.state.effectiveAreaId, virtualAreaId);

      // 模拟下一次 get_states 刷新：虚拟房间只存在于合并后的 registry，
      // 不能被当成「已从 HA 注册表消失」而清空。
      expect(await _load(bloc), isTrue);
      expect(
        bloc.state.selectedAreaId,
        virtualAreaId,
        reason: '虚拟设备的房间在 HA registry 里本就不存在，刷新不能误判为失效',
      );
      expect(bloc.state.effectiveAreaId, virtualAreaId);
    });

    test('虚拟设备归属与 HA 同名区域合并为一个房间，不出现两个客厅', () async {
      final DeviceTypeDictionary previous = DeviceTypeDictionary.active;
      DeviceTypeDictionary.active = DeviceTypeDictionary.fromApiJson(
        <String, dynamic>{
          'virtualDevices': <dynamic>[
            <String, dynamic>{
              'entityId': 'virtual.tv_terminal_m2',
              'deviceId': 'vdev_m2',
              'machineId': 'm2',
              'group': 'tv_terminal',
              'name': '虚拟电视2',
              'typeKey': 'tv_terminal',
              'home': '棠德304',
              'room': '客厅',
              'state': 'online',
            },
          ],
        },
      );
      addTearDown(() => DeviceTypeDictionary.active = previous);

      // HA 已有「棠德304 客厅」，虚拟设备 placement 也指向它。
      repo.registry = const HaRegistry(
        areas: <HaArea>[
          HaArea(areaId: 'area.td_living', name: '棠德304 客厅'),
        ],
        areaIdByEntity: <String, String>{
          'light.ha_living': 'area.td_living',
        },
      );
      repo.states = <HaEntityStateModel>[_entity('light.ha_living', 'on')];
      expect(await _load(bloc), isTrue);

      final List<HaArea> livingAreas = bloc.state.availableAreas
          .where((HaArea a) => a.name == '棠德304 客厅')
          .toList();
      expect(livingAreas.length, 1, reason: '同名房间只能有一个 chip');
      expect(livingAreas.single.areaId, 'area.td_living');
      expect(
        bloc.state.registry.areaIdOf('virtual.tv_terminal_m2'),
        'area.td_living',
        reason: '虚拟实体必须并入 HA 同区域，计数才会合并',
      );
      expect(bloc.state.areaCount('area.td_living'), 2);
    });
  });

  group('HomeBloc 家庭分组', () {
    late _FakeHomeRepository repo;
    late HomeBloc bloc;

    setUp(() async {
      repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity('light.jk_living', 'on'),
                _entity('light.jk_bedroom', 'on'),
                _entity('light.td_living', 'off'),
                _entity('switch.legacy', 'off'),
              ],
            )
            ..registry = const HaRegistry(
              areas: <HaArea>[
                HaArea(areaId: 'legacy', name: '客厅'),
                HaArea(areaId: 'jk_kt', name: '金科1204 客厅'),
                HaArea(areaId: 'jk_ws', name: '金科1204 卧室'),
                HaArea(areaId: 'td_kt', name: '棠德304 客厅'),
              ],
              areaIdByEntity: <String, String>{
                'light.jk_living': 'jk_kt',
                'light.jk_bedroom': 'jk_ws',
                'light.td_living': 'td_kt',
                'switch.legacy': 'legacy',
              },
            );
      bloc = HomeBloc(repository: repo, sampler: _powerSampler());
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    test('availableHomes 仅含命名家庭，数量统计正确', () {
      expect(bloc.state.availableHomes, <String>[
        '金科1204',
        '棠德304',
      ], reason: '未分配家庭的 legacy 客厅不进家庭标签');
      expect(bloc.state.homeCount('金科1204'), 2);
      expect(bloc.state.homeCount('棠德304'), 1);
      expect(bloc.state.visibleAreas.length, 4, reason: '未选家庭时展示全部房间');
    });

    test('HomeSelected 按家庭过滤，未分配家庭的实体被排除', () async {
      bloc.add(const HomeSelected('金科1204'));
      await bloc.stream.firstWhere(
        (HomeState s) => s.selectedHomeName == '金科1204',
      );
      expect(bloc.state.quickControls.map((e) => e.entityId).toList(), <String>[
        'light.jk_bedroom',
        'light.jk_living',
      ]);
      expect(bloc.state.visibleAreas.map((a) => a.areaId).toList(), <String>[
        'jk_kt',
        'jk_ws',
      ]);
      expect(
        bloc.state.areaLabelFor('light.jk_living'),
        '客厅',
        reason: '选中家庭时卡片房间用短名',
      );
    });

    test('切换家庭清空房间选择；卡片始终用短房间名', () async {
      bloc.add(const HomeSelected('金科1204'));
      await bloc.stream.firstWhere(
        (HomeState s) => s.selectedHomeName == '金科1204',
      );
      bloc.add(const AreaSelected('jk_kt'));
      await bloc.stream.firstWhere(
        (HomeState s) => s.selectedAreaId == 'jk_kt',
      );

      bloc.add(const HomeSelected('棠德304'));
      await bloc.stream.firstWhere(
        (HomeState s) => s.selectedHomeName == '棠德304',
      );
      expect(bloc.state.selectedAreaId, '', reason: '切换家庭必须清空房间选择');
      expect(bloc.state.quickControls.single.entityId, 'light.td_living');

      bloc.add(const HomeSelected(''));
      await bloc.stream.firstWhere((HomeState s) => s.selectedHomeName.isEmpty);
      expect(bloc.state.areaLabelFor('light.jk_living'), '客厅');
      expect(bloc.state.quickControls.length, 4);
    });

    test('所选家庭失效时回退「全部」', () async {
      bloc.add(const HomeSelected('不存在的家'));
      await bloc.stream.firstWhere(
        (HomeState s) =>
            s.selectedHomeName == '不存在的家' && s.effectiveHomeName.isEmpty,
      );
      expect(bloc.state.quickControls.length, 4);
    });

    test('重新加载后所选家庭从注册表消失则自动清空', () async {
      bloc.add(const HomeSelected('金科1204'));
      await bloc.stream.firstWhere(
        (HomeState s) => s.selectedHomeName == '金科1204',
      );

      repo.registry = const HaRegistry(
        areas: <HaArea>[HaArea(areaId: 'td_kt', name: '棠德304 客厅')],
      );
      expect(await _load(bloc), isTrue);
      expect(bloc.state.selectedHomeName, '');
      expect(bloc.state.selectedAreaId, '');
    });
  });

  group('HomeBloc 固定家庭（.env HONE_MANE）', () {
    late _FakeHomeRepository repo;
    late HomeBloc bloc;

    setUp(() async {
      HaConfig.envHomeName = '金科1204';
      repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity('light.jk_living', 'on'),
                _entity('light.jk_bedroom', 'on'),
                _entity('light.td_living', 'off'),
                _entity('switch.legacy', 'off'),
              ],
            )
            ..registry = const HaRegistry(
              areas: <HaArea>[
                HaArea(areaId: 'legacy', name: '客厅'),
                HaArea(areaId: 'jk_kt', name: '金科1204 客厅'),
                HaArea(areaId: 'jk_ws', name: '金科1204 卧室'),
                HaArea(areaId: 'td_kt', name: '棠德304 客厅'),
              ],
              areaIdByEntity: <String, String>{
                'light.jk_living': 'jk_kt',
                'light.jk_bedroom': 'jk_ws',
                'light.td_living': 'td_kt',
                'switch.legacy': 'legacy',
              },
            );
      bloc = HomeBloc(repository: repo, sampler: _powerSampler());
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    tearDown(() {
      HaConfig.envHomeName = '';
    });

    test('进入即选中固定家庭，只显示该家庭的房间与设备', () {
      expect(bloc.state.selectedHomeName, '金科1204');
      expect(bloc.state.effectiveHomeName, '金科1204');
      expect(
        bloc.state.visibleAreas.map((HaArea a) => a.areaId).toList(),
        <String>['jk_kt', 'jk_ws'],
      );
      expect(
        bloc.state.quickControls
            .map((HaEntityStateModel e) => e.entityId)
            .toList(),
        <String>['light.jk_bedroom', 'light.jk_living'],
      );
      expect(
        bloc.state.availableHomes,
        <String>['金科1204'],
        reason: '固定家庭后其他家庭不再出现在家庭标签中',
      );
      expect(
        bloc.state.entities.length,
        4,
        reason: '数据仍全量加载，只是可见范围被固定',
      );
    });

    test('HomeSelected 无法切到其他家庭或「全部」', () async {
      final Future<HomeState> afterSelectAll = bloc.stream.firstWhere(
        (HomeState s) =>
            s.selectedHomeName == '金科1204' && s.selectedAreaId.isEmpty,
      );
      bloc.add(const HomeSelected(''));
      await afterSelectAll;
      expect(bloc.state.effectiveHomeName, '金科1204');

      final Future<HomeState> afterSelectOther = bloc.stream.firstWhere(
        (HomeState s) => s.selectedHomeName == '金科1204',
      );
      bloc.add(const HomeSelected('棠德304'));
      await afterSelectOther;
      expect(bloc.state.effectiveHomeName, '金科1204');
      expect(
        bloc.state.quickControls
            .map((HaEntityStateModel e) => e.entityId)
            .toList(),
        <String>['light.jk_bedroom', 'light.jk_living'],
      );
    });
  });

  group('HomeBloc 卡片顺序', () {
    late _FakeHomeRepository repo;
    late _FakeCardOrderStore store;
    late HomeBloc bloc;

    setUp(() async {
      repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity('light.jk_living', 'on'),
                _entity('light.jk_bedroom', 'on'),
                _entity('light.td_living', 'off'),
              ],
            )
            ..registry = const HaRegistry(
              areas: <HaArea>[
                HaArea(areaId: 'jk_kt', name: '金科1204 客厅'),
                HaArea(areaId: 'jk_ws', name: '金科1204 卧室'),
                HaArea(areaId: 'td_kt', name: '棠德304 客厅'),
              ],
              areaIdByEntity: <String, String>{
                'light.jk_living': 'jk_kt',
                'light.jk_bedroom': 'jk_ws',
                'light.td_living': 'td_kt',
              },
            );
      store = _FakeCardOrderStore(
        all: const <String>[
          'entity:light.jk_bedroom',
          'entity:light.jk_living',
          'entity:light.td_living',
        ],
        byHome: const <String, List<String>>{
          '金科1204': <String>[
            'entity:light.jk_bedroom',
            'entity:light.jk_living',
          ],
        },
      );
      bloc = HomeBloc(
        repository: repo,
        sampler: _powerSampler(),
        settingsStore: store,
      );
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    test('初始顺序来自持久化；家庭拖动同步全部并写回', () async {
      expect(bloc.state.deviceGroups.map((g) => g.orderKey).toList(), <String>[
        'entity:light.jk_bedroom',
        'entity:light.jk_living',
        'entity:light.td_living',
      ]);

      bloc.add(const HomeSelected('金科1204'));
      await bloc.stream.firstWhere(
        (HomeState s) => s.effectiveHomeName == '金科1204',
      );

      final Future<HomeState> reordered = bloc.stream.firstWhere(
        (HomeState s) =>
            s.cardOrderAll.first == 'entity:light.jk_living' &&
            s.cardOrderByHome['金科1204']?.first == 'entity:light.jk_living',
      );
      bloc.add(
        const ReorderCards(
          visibleKeys: <String>[
            'entity:light.jk_living',
            'entity:light.jk_bedroom',
          ],
          homeName: '金科1204',
        ),
      );
      await reordered;
      await Future<void>.delayed(Duration.zero);

      expect(bloc.state.deviceGroups.map((g) => g.orderKey).toList(), <String>[
        'entity:light.jk_living',
        'entity:light.jk_bedroom',
      ]);
      expect(store.all, <String>[
        'entity:light.jk_living',
        'entity:light.jk_bedroom',
        'entity:light.td_living',
      ]);
      expect(store.byHome['金科1204'], <String>[
        'entity:light.jk_living',
        'entity:light.jk_bedroom',
      ]);
      expect(store.saveCalls, 1);
    });
  });

  group('HomeBloc 设备分组', () {
    late _FakeHomeRepository repo;
    late HomeBloc bloc;

    setUp(() async {
      repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity('light.fan_light', 'on'),
                _entity('switch.fan_delay', 'off'),
                _entity('light.plant_light', 'on'),
                _entity('switch.plant_power', 'off'),
                _entity('switch.lonely', 'off'),
              ],
            )
            ..registry = const HaRegistry(
              areas: <HaArea>[
                HaArea(areaId: 'balcony', name: '金科1204 阳台'),
                HaArea(areaId: 'bedroom', name: '金科1204 卧室'),
              ],
              devices: <String, HaDevice>{
                'dev_fan': HaDevice(id: 'dev_fan', name: '风扇灯'),
                'dev_plant': HaDevice(id: 'dev_plant', name: '阳台植物灯'),
              },
              deviceIdByEntity: <String, String>{
                'light.fan_light': 'dev_fan',
                'switch.fan_delay': 'dev_fan',
                'light.plant_light': 'dev_plant',
                'switch.plant_power': 'dev_plant',
              },
              areaIdByEntity: <String, String>{
                'light.fan_light': 'balcony',
                'switch.fan_delay': 'balcony',
                'light.plant_light': 'bedroom',
                'switch.plant_power': 'bedroom',
                'switch.lonely': 'bedroom',
              },
            );
      bloc = HomeBloc(repository: repo, sampler: _powerSampler());
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    test('同设备实体合并为一张卡，标题用设备名', () {
      final List<HaDeviceGroup> groups = bloc.state.deviceGroups;
      expect(groups.length, 3, reason: '5 个可控实体 → 3 张设备卡');

      final HaDeviceGroup fan = groups.singleWhere(
        (HaDeviceGroup g) => g.deviceId == 'dev_fan',
      );
      expect(fan.title, '风扇灯');
      expect(fan.isMerged, isTrue);
      expect(fan.primary!.entityId, 'light.fan_light', reason: '真灯应被选为主实体');
      expect(fan.onCount, 1);
      expect(fan.statusLabel, '已开启 1/2');
    });

    test('卡片角标按设备卡计数，同设备多实体只算一次', () {
      expect(bloc.state.areaCount('balcony'), 1, reason: '风扇灯 2 实体合并为 1 卡');
      expect(bloc.state.areaCount('bedroom'), 2, reason: '植物灯 + 孤独开关 = 2 卡');
      expect(bloc.state.homeCount('金科1204'), 3);
      expect(bloc.state.quickControls.length, 5, reason: '实体级列表不受合并影响');
    });

    test('deviceGroupOf 按设备查分组，不受家庭/房间筛选影响', () async {
      bloc.add(const AreaSelected('balcony'));
      await bloc.stream.firstWhere(
        (HomeState s) => s.selectedAreaId == 'balcony',
      );
      expect(bloc.state.deviceGroups.length, 1, reason: '筛选只留阳台卡');

      final HaDeviceGroup? plant = bloc.state.deviceGroupOf('dev_plant');
      expect(plant, isNotNull, reason: '详情页入口不依赖当前筛选');
      expect(plant!.title, '阳台植物灯');
      expect(
        plant.entities.map((HaEntityStateModel e) => e.entityId).toList(),
        <String>['light.plant_light', 'switch.plant_power'],
      );
      expect(bloc.state.deviceGroupOf('dev_unknown'), isNull);
    });

    test('注册表降级（无设备映射）时退化为一实体一卡', () async {
      repo.registry = const HaRegistry(
        areas: <HaArea>[HaArea(areaId: 'bedroom', name: '金科1204 卧室')],
        areaIdByEntity: <String, String>{
          'light.fan_light': 'bedroom',
          'switch.fan_delay': 'bedroom',
          'light.plant_light': 'bedroom',
          'switch.plant_power': 'bedroom',
          'switch.lonely': 'bedroom',
        },
      );
      expect(await _load(bloc), isTrue);
      expect(bloc.state.deviceGroups.length, 5, reason: '无映射时逐实体成卡');
      expect(
        bloc.state.deviceGroups.every((HaDeviceGroup g) => g.deviceId == null),
        isTrue,
      );
      expect(bloc.state.areaCount('bedroom'), 5);
    });
  });

  group('HomeBloc 参数控制', () {
    late _FakeHomeRepository repo;
    late HomeBloc bloc;

    setUp(() async {
      repo = _FakeHomeRepository(
        states: <HaEntityStateModel>[
          _entity('light.bedroom', 'on', attributes: _lightAttributes),
          _entity('climate.bedroom', 'cool', attributes: _climateAttributes),
        ],
      );
      bloc = HomeBloc(repository: repo, sampler: _powerSampler());
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    test('亮度：乐观写入 0-255 属性，下发百分比', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetLightBrightness(
              entityId: 'light.bedroom',
              percent: 50,
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.brightnessCalls, <(String, int)>[('light.bedroom', 50)]);
      expect(bloc.state.entities['light.bedroom']!.brightnessValue, 128);
      expect(bloc.state.errorMessage, isNull);
    });

    test('色温：超出范围时夹到 min/max', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetLightColorTemperature(
              entityId: 'light.bedroom',
              kelvin: 1000,
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.colorTempCalls, <(String, int)>[('light.bedroom', 2700)]);
      expect(bloc.state.entities['light.bedroom']!.colorTempKelvin, 2700);
    });

    test('灯光效果：仅接受 effect_list 中的值', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetLightEffect(
              entityId: 'light.bedroom',
              effect: '电视模式',
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.effectCalls, <(String, String)>[('light.bedroom', '电视模式')]);

      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetLightEffect(
              entityId: 'light.bedroom',
              effect: '不存在',
              completer: c,
            ),
          ),
        ),
        isFalse,
      );
      expect(repo.effectCalls.length, 1, reason: '非法效果不应下发');
    });

    test('空调温度：按 0.5 步进并夹在 16-31', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetClimateTemperature(
              entityId: 'climate.bedroom',
              temperature: 40,
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.climateTempCalls, <(String, double)>[
        ('climate.bedroom', 31.0),
      ]);
      expect(bloc.state.entities['climate.bedroom']!.targetTemperature, 31.0);

      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetClimateTemperature(
              entityId: 'climate.bedroom',
              temperature: 26.7,
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(
        bloc.state.entities['climate.bedroom']!.targetTemperature,
        26.5,
        reason: '0.5 步进应把 26.7 归到 26.5',
      );
    });

    test('空调模式 / 风速 / 摆风', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetClimateHvacMode(
              entityId: 'climate.bedroom',
              mode: 'heat',
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(bloc.state.entities['climate.bedroom']!.state, 'heat');

      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetClimateFanMode(
              entityId: 'climate.bedroom',
              mode: '自动',
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(bloc.state.entities['climate.bedroom']!.fanMode, '自动');

      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetClimateSwingMode(
              entityId: 'climate.bedroom',
              mode: 'vertical',
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(bloc.state.entities['climate.bedroom']!.swingMode, 'vertical');

      expect(repo.hvacModeCalls, <(String, String)>[
        ('climate.bedroom', 'heat'),
      ]);
      expect(repo.fanModeCalls, <(String, String)>[('climate.bedroom', '自动')]);
      expect(repo.swingModeCalls, <(String, String)>[
        ('climate.bedroom', 'vertical'),
      ]);
    });

    test('空调开关：cool 状态切换为 turn_off，isOn 随模式变化', () async {
      expect(await _toggle(bloc, 'climate.bedroom'), isTrue);
      expect(repo.toggleCalls, <(String, bool)>[('climate.bedroom', false)]);
      expect(bloc.state.entities['climate.bedroom']!.isOn, isFalse);
    });

    test('参数控制失败：回滚原属性并写入错误', () async {
      repo.controlError = const HaRequestException(1, '设备离线');

      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetLightBrightness(
              entityId: 'light.bedroom',
              percent: 30,
              completer: c,
            ),
          ),
        ),
        isFalse,
      );
      expect(
        bloc.state.entities['light.bedroom']!.brightnessValue,
        204,
        reason: '失败必须回滚亮度',
      );
      expect(bloc.state.errorMessage, '设备离线');
    });
  });

  group('HomeBloc 风扇控制', () {
    late _FakeHomeRepository repo;
    late HomeBloc bloc;

    setUp(() async {
      repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity(
                  'fan.dmaker_cn_811545409_p8_s_2_fan',
                  'on',
                  attributes: const <String, dynamic>{
                    'friendly_name': '风扇  风扇',
                    'preset_modes': <String>['直吹风', '睡眠风'],
                    'preset_mode': '直吹风',
                    'percentage': 100,
                    'oscillating': false,
                  },
                ),
                _entity(
                  'number.dmaker_cn_811545409_p8_off_delay_time_p_2_10',
                  '259',
                  attributes: const <String, dynamic>{
                    'friendly_name': '风扇  风扇 关机延时时间',
                  },
                ),
              ],
            )
            ..registry = const HaRegistry(
              devices: <String, HaDevice>{
                'dev_fan': HaDevice(id: 'dev_fan', name: '风扇'),
              },
              deviceIdByEntity: <String, String>{
                'fan.dmaker_cn_811545409_p8_s_2_fan': 'dev_fan',
                'number.dmaker_cn_811545409_p8_off_delay_time_p_2_10':
                    'dev_fan',
              },
            );
      bloc = HomeBloc(repository: repo, sampler: _powerSampler());
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    test('fanSummaries 解析模式 / 档位 / 摆风 / 延时', () {
      final FanSummary? summary = bloc.state.fanSummaries['dev_fan'];
      expect(summary, isNotNull);
      expect(summary!.mode, '直吹风');
      expect(summary.speedLevel, 3);
      expect(summary.oscillating, isFalse);
      expect(summary.delayMinutes, 259);
    });

    test('切换模式：乐观更新并下发 set_preset_mode', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetFanPresetMode(
              entityId: 'fan.dmaker_cn_811545409_p8_s_2_fan',
              mode: '睡眠风',
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(
        bloc.state.entities['fan.dmaker_cn_811545409_p8_s_2_fan']!.presetMode,
        '睡眠风',
      );
      expect(repo.fanPresetCalls, <(String, String)>[
        ('fan.dmaker_cn_811545409_p8_s_2_fan', '睡眠风'),
      ]);
    });

    test('设置档位：JSON percentage 下发', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetFanPercentage(
              entityId: 'fan.dmaker_cn_811545409_p8_s_2_fan',
              percentage: 66,
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(
        bloc
            .state
            .entities['fan.dmaker_cn_811545409_p8_s_2_fan']!
            .fanPercentage,
        66,
      );
      expect(repo.fanPercentageCalls, <(String, int)>[
        ('fan.dmaker_cn_811545409_p8_s_2_fan', 66),
      ]);
    });

    test('开关摆风', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetFanOscillating(
              entityId: 'fan.dmaker_cn_811545409_p8_s_2_fan',
              oscillating: true,
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(
        bloc
            .state
            .entities['fan.dmaker_cn_811545409_p8_s_2_fan']!
            .isOscillating,
        isTrue,
      );
      expect(repo.fanOscillatingCalls, <(String, bool)>[
        ('fan.dmaker_cn_811545409_p8_s_2_fan', true),
      ]);
    });
  });

  group('HomeBloc 洗衣机控制', () {
    late _FakeHomeRepository repo;
    late HomeBloc bloc;

    setUp(() async {
      repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity(
                  'switch.wm_on_p_2_1',
                  'off',
                  attributes: const <String, dynamic>{
                    'friendly_name': '米家洗衣机 洗衣机 开关',
                  },
                ),
                _entity(
                  'switch.wm_alarm',
                  'on',
                  attributes: const <String, dynamic>{
                    'friendly_name': '米家洗衣机 提示音 提示音',
                  },
                ),
                _entity(
                  'select.wm_mode_p_2_3',
                  '智能洗',
                  attributes: const <String, dynamic>{
                    'friendly_name': '米家洗衣机 洗衣机 模式',
                    'options': <String>['智能洗', '快速洗', '单烘干'],
                  },
                ),
                _entity(
                  'button.wm_start_wash_a_2_2',
                  'unknown',
                  attributes: const <String, dynamic>{
                    'friendly_name': '米家洗衣机 洗衣机 开始洗涤',
                  },
                ),
                _entity(
                  'sensor.wm_status_p_2_2',
                  '已关机',
                  attributes: const <String, dynamic>{
                    'friendly_name': '米家洗衣机 洗衣机 工作状态',
                  },
                ),
                _entity(
                  'sensor.wm_run_status_p_2_11',
                  '未运行',
                  attributes: const <String, dynamic>{
                    'friendly_name': '米家洗衣机 洗衣机 运行状态',
                  },
                ),
              ],
            )
            ..registry = const HaRegistry(
              devices: <String, HaDevice>{
                'dev_wm': HaDevice(id: 'dev_wm', name: '米家洗衣机 洗烘12kg'),
              },
              deviceIdByEntity: <String, String>{
                'switch.wm_on_p_2_1': 'dev_wm',
                'switch.wm_alarm': 'dev_wm',
                'select.wm_mode_p_2_3': 'dev_wm',
                'button.wm_start_wash_a_2_2': 'dev_wm',
                'sensor.wm_status_p_2_2': 'dev_wm',
                'sensor.wm_run_status_p_2_11': 'dev_wm',
              },
            );
      bloc = HomeBloc(repository: repo, sampler: _powerSampler());
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    test('washerSummaries 选出真正的电源开关', () {
      final WasherSummary? summary = bloc.state.washerSummaries['dev_wm'];
      expect(summary, isNotNull);
      expect(
        summary!.powerEntityId,
        'switch.wm_on_p_2_1',
        reason: '不能选到提示音 / 静音',
      );
      expect(summary.isOn, isFalse);
      expect(summary.modes, <String>['智能洗', '快速洗', '单烘干']);
    });

    test('选择模式：乐观更新并下发 select_option', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SelectEntityOption(
              entityId: 'select.wm_mode_p_2_3',
              option: '快速洗',
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.selectCalls, <(String, String)>[
        ('select.wm_mode_p_2_3', '快速洗'),
      ]);
      expect(bloc.state.entities['select.wm_mode_p_2_3']!.state, '快速洗');
    });

    test('按钮：unknown 状态也可以按下', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            PressEntityButton(
              entityId: 'button.wm_start_wash_a_2_2',
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.buttonCalls, <String>['button.wm_start_wash_a_2_2']);
    });

    test('按钮失败：写入错误提示', () async {
      repo.controlError = const HaRequestException(1, '设备离线');
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            PressEntityButton(
              entityId: 'button.wm_start_wash_a_2_2',
              completer: c,
            ),
          ),
        ),
        isFalse,
      );
      expect(bloc.state.errorMessage, '设备离线');
    });
  });

  group('HomeBloc 热水器控制', () {
    late _FakeHomeRepository repo;
    late HomeBloc bloc;

    setUp(() async {
      repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity(
                  'water_heater.wh',
                  '自定义',
                  attributes: const <String, dynamic>{
                    'friendly_name': '米家智能零冷水燃气热水器16L N1  热水器',
                    'min_temp': 35,
                    'max_temp': 65,
                    'target_temp_step': 1,
                    'temperature': 40,
                    'current_temperature': 33,
                    'operation_list': <String>[
                      '自定义',
                      'AI控温',
                      '婴童洗',
                      '舒适洗',
                      '宠物洗',
                      '厨房用',
                      'off',
                    ],
                  },
                ),
                _entity(
                  'switch.wh_hot_water_recirculation_p_2_10',
                  'off',
                  attributes: const <String, dynamic>{
                    'friendly_name': '米家智能零冷水燃气热水器16L N1  热水器 预热',
                  },
                ),
                _entity(
                  'sensor.wh_status_p_2_5',
                  '待机中',
                  attributes: const <String, dynamic>{
                    'friendly_name': '米家智能零冷水燃气热水器16L N1  热水器 工作状态',
                  },
                ),
                _entity(
                  'text.wh_preheat_timer_p_2_13',
                  '0&2315&2316&0&0-0&0000&0000&0&9-0&0000&0000&0&9'
                      '-0&0000&0000&0&9-0&0000&0000&0&9',
                  attributes: const <String, dynamic>{
                    'friendly_name': '米家智能零冷水燃气热水器16L N1  热水器 预热定时（格式规范）',
                  },
                ),
              ],
            )
            ..registry = const HaRegistry(
              devices: <String, HaDevice>{
                'dev_wh': HaDevice(id: 'dev_wh', name: '米家智能零冷水燃气热水器16L N1'),
              },
              deviceIdByEntity: <String, String>{
                'water_heater.wh': 'dev_wh',
                'switch.wh_hot_water_recirculation_p_2_10': 'dev_wh',
                'sensor.wh_status_p_2_5': 'dev_wh',
                'text.wh_preheat_timer_p_2_13': 'dev_wh',
              },
            );
      bloc = HomeBloc(repository: repo, sampler: _powerSampler());
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    test('waterHeaterSummaries 解析目标温度与模式', () {
      final WaterHeaterSummary? summary =
          bloc.state.waterHeaterSummaries['dev_wh'];
      expect(summary, isNotNull);
      expect(summary!.isOn, isTrue);
      expect(summary.targetTemperature, 40);
      expect(summary.modes.length, 6);
      expect(
        summary.preheatEntityId,
        'switch.wh_hot_water_recirculation_p_2_10',
      );
    });

    test('设置目标温度：夹在 35-65', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetWaterHeaterTemperature(
              entityId: 'water_heater.wh',
              temperature: 70,
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.waterHeaterTempCalls, <(String, double)>[
        ('water_heater.wh', 65.0),
      ]);
      expect(bloc.state.entities['water_heater.wh']!.targetTemperature, 65);
    });

    test('切换洗浴模式', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetWaterHeaterOperationMode(
              entityId: 'water_heater.wh',
              mode: 'AI控温',
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.waterHeaterModeCalls, <(String, String)>[
        ('water_heater.wh', 'AI控温'),
      ]);
      expect(bloc.state.entities['water_heater.wh']!.state, 'AI控温');
    });

    test('热水器开关：自定义状态切换为 turn_off', () async {
      expect(await _toggle(bloc, 'water_heater.wh'), isTrue);
      expect(repo.toggleCalls, <(String, bool)>[('water_heater.wh', false)]);
      expect(bloc.state.entities['water_heater.wh']!.isOn, isFalse);
    });

    test('写入定时预热编码串', () async {
      const String value =
          '0&2315&2316&1&0-0&0000&0000&0&9-0&0000&0000&0&9'
          '-0&0000&0000&0&9-0&0000&0000&0&9';
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetTextEntityValue(
              entityId: 'text.wh_preheat_timer_p_2_13',
              value: value,
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.textCalls, <(String, String)>[
        ('text.wh_preheat_timer_p_2_13', value),
      ]);
      expect(bloc.state.entities['text.wh_preheat_timer_p_2_13']!.state, value);
    });
  });

  group('HomeBloc 热水瓶控制', () {
    late _FakeHomeRepository repo;
    late HomeBloc bloc;

    setUp(() async {
      repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity(
                  'sensor.k_status_p_2_1',
                  '待机中',
                  attributes: const <String, dynamic>{
                    'friendly_name': '热水瓶 工作状态',
                  },
                ),
                _entity(
                  'sensor.k_temperature_p_2_6',
                  '51',
                  attributes: const <String, dynamic>{
                    'friendly_name': '热水瓶 温度',
                  },
                ),
                _entity(
                  'select.k_mode_p_2_3',
                  '自来水',
                  attributes: const <String, dynamic>{
                    'friendly_name': '热水瓶 模式',
                    'options': <String>['自来水', '纯净水', '凉白开'],
                  },
                ),
                _entity(
                  'number.k_target_temperature_p_2_5',
                  '100',
                  attributes: const <String, dynamic>{
                    'friendly_name': '热水瓶 设定温度',
                  },
                ),
                _entity(
                  'switch.k_auto_keep_warm_p_2_7',
                  'on',
                  attributes: const <String, dynamic>{
                    'friendly_name': '热水瓶 保温',
                  },
                ),
                _entity(
                  'notify.k_start_cook_a_2_1',
                  'unknown',
                  attributes: const <String, dynamic>{
                    'friendly_name': '热水瓶 开始加热',
                  },
                ),
                _entity(
                  'button.k_cancel_cooking_a_2_2',
                  'unknown',
                  attributes: const <String, dynamic>{
                    'friendly_name': '热水瓶 停止',
                  },
                ),
              ],
            )
            ..registry = const HaRegistry(
              devices: <String, HaDevice>{
                'dev_k': HaDevice(id: 'dev_k', name: '米家智能电热水瓶 5L'),
              },
              deviceIdByEntity: <String, String>{
                'sensor.k_status_p_2_1': 'dev_k',
                'sensor.k_temperature_p_2_6': 'dev_k',
                'select.k_mode_p_2_3': 'dev_k',
                'number.k_target_temperature_p_2_5': 'dev_k',
                'switch.k_auto_keep_warm_p_2_7': 'dev_k',
                'notify.k_start_cook_a_2_1': 'dev_k',
                'button.k_cancel_cooking_a_2_2': 'dev_k',
              },
            );
      bloc = HomeBloc(repository: repo, sampler: _powerSampler());
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    test('kettleSummaries 解析内置模式与参数', () {
      final KettleSummary? summary = bloc.state.kettleSummaries['dev_k'];
      expect(summary, isNotNull);
      expect(summary!.mode, '自来水');
      expect(summary.targetTemperature, 100);
      expect(summary.keepWarmOn, isTrue);
      expect(summary.startEntityId, 'notify.k_start_cook_a_2_1');
    });

    test('设置 number 目标温度', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            SetNumberEntityValue(
              entityId: 'number.k_target_temperature_p_2_5',
              value: 95,
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.numberCalls, <(String, double)>[
        ('number.k_target_temperature_p_2_5', 95),
      ]);
      expect(
        bloc.state.entities['number.k_target_temperature_p_2_5']!.state,
        '95',
      );
    });

    test('notify 开始加热', () async {
      final String message = bloc.state.kettleSummaries['dev_k']!.startMessage;
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            PressNotifyAction(
              entityId: 'notify.k_start_cook_a_2_1',
              message: message,
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.notifyCalls, <(String, String)>[
        ('notify.k_start_cook_a_2_1', message),
      ]);
    });
  });

  group('HomeBloc 媒体播放器控制', () {
    late _FakeHomeRepository repo;
    late HomeBloc bloc;

    setUp(() async {
      repo = _FakeHomeRepository(
        states: <HaEntityStateModel>[
          _entity(
            'media_player.speaker',
            'on',
            attributes: const <String, dynamic>{
              'friendly_name': '小爱音箱',
              'volume_level': 0.2,
              'is_volume_muted': true,
              'supported_features': 87101,
            },
          ),
          _entity(
            'switch.speaker_mic_mute',
            'off',
            attributes: const <String, dynamic>{'friendly_name': '麦克风静音'},
          ),
        ],
      );
      bloc = HomeBloc(repository: repo, sampler: _powerSampler());
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    test('电源 toggle：当前 on 下发 turn_off', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            MediaPlayerCommand(
              entityId: 'media_player.speaker',
              command: 'toggle',
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.mediaCalls, hasLength(1));
      expect(repo.mediaCalls.first.service, 'turn_off');
      expect(bloc.state.entities['media_player.speaker']!.state, 'off');
    });

    test('音量步进：volume:+0.1 → volume_set=0.3，乐观更新属性', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            MediaPlayerCommand(
              entityId: 'media_player.speaker',
              command: 'volume:+0.1',
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.mediaCalls.first.service, 'volume_set');
      expect(repo.mediaCalls.first.data?['volume_level'], closeTo(0.3, 0.0001));
      expect(
        bloc.state.entities['media_player.speaker']!.attributes['volume_level'],
        closeTo(0.3, 0.0001),
      );
    });

    test('播放静音取反：当前 true → volume_mute=false', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            MediaPlayerCommand(
              entityId: 'media_player.speaker',
              command: 'mute_toggle',
              completer: c,
            ),
          ),
        ),
        isTrue,
      );
      expect(repo.mediaCalls.first.data?['is_volume_muted'], isFalse);
      expect(
        bloc.state.entities['media_player.speaker']!.isMediaMuted,
        isFalse,
      );
    });

    test('非 media_player 实体被拒绝，不下发任何服务', () async {
      expect(
        await _run(
          bloc,
          (Completer<bool> c) => bloc.add(
            MediaPlayerCommand(
              entityId: 'switch.speaker_mic_mute',
              command: 'on',
              completer: c,
            ),
          ),
        ),
        isFalse,
      );
      expect(repo.mediaCalls, isEmpty);
    });
  });

  group('HomeState 家庭温湿度概览', () {
    late HomeBloc bloc;

    setUp(() async {
      final _FakeHomeRepository repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity(
                  'climate.jk_ac',
                  'cool',
                  attributes: const <String, dynamic>{
                    'friendly_name': '金科空调',
                    'current_temperature': 34.9,
                    'current_humidity': 56,
                  },
                ),
                // 同家庭里先出现一台只有温度的设备：应被「温+湿」的更完整来源取代
                _entity(
                  'climate.td_plug',
                  'off',
                  attributes: const <String, dynamic>{
                    'friendly_name': '空调插座',
                    'current_temperature': 30.0,
                  },
                ),
                _entity(
                  'climate.td_ac',
                  'off',
                  attributes: const <String, dynamic>{
                    'friendly_name': '棠德空调',
                    'current_temperature': 29.4,
                    'current_humidity': 71,
                  },
                ),
                // 离线设备即使带旧值也不参与
                _entity(
                  'climate.td_offline',
                  'unavailable',
                  attributes: const <String, dynamic>{
                    'friendly_name': '离线空调',
                    'current_temperature': 20.0,
                    'current_humidity': 40,
                  },
                ),
                // 该家庭没有空调，只有开关 → 概览条目存在但温湿度为空
                _entity('switch.sz_plug', 'off'),
              ],
            )
            ..registry = const HaRegistry(
              areas: <HaArea>[
                HaArea(areaId: 'jk_ws', name: '金科1204 卧室'),
                HaArea(areaId: 'td_ws', name: '棠德304 卧室'),
                HaArea(areaId: 'sz_3f', name: '薯仔4号的家 3楼房间'),
              ],
              areaIdByEntity: <String, String>{
                'climate.jk_ac': 'jk_ws',
                'climate.td_plug': 'td_ws',
                'climate.td_ac': 'td_ws',
                'climate.td_offline': 'td_ws',
                'switch.sz_plug': 'sz_3f',
              },
            );
      bloc = HomeBloc(repository: repo, sampler: _powerSampler());
      addTearDown(bloc.close);
      expect(await _load(bloc), isTrue);
    });

    test('按家庭聚合：优先温+湿来源，缺失项为 null', () {
      final List<HomeClimateSummary> summaries =
          bloc.state.homeClimateSummaries;
      expect(
        summaries.map((HomeClimateSummary s) => s.homeName).toList(),
        <String>['金科1204', '棠德304', '薯仔4号的家'],
      );

      final HomeClimateSummary jk = summaries[0];
      expect(jk.temperature, 34.9);
      expect(jk.humidity, 56);
      expect(jk.sourceName, '金科空调');
      expect(jk.hasData, isTrue);

      final HomeClimateSummary td = summaries[1];
      expect(td.temperature, 29.4, reason: '应选同时有温度和湿度的空调');
      expect(td.humidity, 71);
      expect(td.sourceName, '棠德空调');

      final HomeClimateSummary sz = summaries[2];
      expect(sz.hasData, isFalse);
      expect(sz.temperature, isNull);
      expect(sz.humidity, isNull);
    });
  });

  group('HomeBloc 指标采样', () {
    test('按设备记录功率 / 温度 / 湿度', () async {
      final _FakeHomeRepository repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity('switch.plug', 'on'),
                _entity('sensor.plug_electric_power_1', '12.5'),
                _entity('sensor.plug_temperature_1', '31.2'),
                _entity('sensor.plug_humidity_1', '48'),
                _entity('sensor.plug_temperature_2', '99'),
              ],
            )
            ..registry = const HaRegistry(
              deviceIdByEntity: <String, String>{
                'sensor.plug_electric_power_1': 'dev-plug',
                'sensor.plug_temperature_1': 'dev-plug',
                'sensor.plug_temperature_2': 'dev-plug',
                'sensor.plug_humidity_1': 'dev-plug',
              },
            );
      final MetricHistoryStore store = MetricHistoryStore();
      final HomeBloc bloc = HomeBloc(
        repository: repo,
        sampler: MetricSampler(
          store: store,
          log: getIt<LogService>(),
          interval: const Duration(milliseconds: 10),
        ),
      );
      addTearDown(bloc.close);

      expect(await _load(bloc), isTrue);
      await Future<void>.delayed(const Duration(milliseconds: 40));

      expect(store.seriesOf('dev-plug', Metric.power).last.value, 12.5);
      expect(
        store.seriesOf('dev-plug', Metric.temperature).last.value,
        31.2,
        reason: '同设备多个温度传感器时取首个匹配',
      );
      expect(store.seriesOf('dev-plug', Metric.humidity).last.value, 48);
    });

    test('空调温湿度取 climate 属性', () async {
      final _FakeHomeRepository repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity(
                  'climate.ac',
                  'cool',
                  attributes: <String, dynamic>{
                    'current_temperature': 26.5,
                    'current_humidity': 55,
                  },
                ),
              ],
            )
            ..registry = const HaRegistry(
              deviceIdByEntity: <String, String>{'climate.ac': 'dev-ac'},
            );
      final MetricHistoryStore store = MetricHistoryStore();
      final HomeBloc bloc = HomeBloc(
        repository: repo,
        sampler: MetricSampler(
          store: store,
          log: getIt<LogService>(),
          interval: const Duration(milliseconds: 10),
        ),
      );
      addTearDown(bloc.close);

      expect(await _load(bloc), isTrue);
      await Future<void>.delayed(const Duration(milliseconds: 40));

      expect(store.seriesOf('dev-ac', Metric.temperature).last.value, 26.5);
      expect(store.seriesOf('dev-ac', Metric.humidity).last.value, 55);
      expect(store.seriesOf('dev-ac', Metric.power), isEmpty);
    });

    test('同设备有温度 sensor 时不重复记 climate 属性', () async {
      final _FakeHomeRepository repo =
          _FakeHomeRepository(
              states: <HaEntityStateModel>[
                _entity(
                  'climate.ac2',
                  'heat',
                  attributes: <String, dynamic>{'current_temperature': 30.0},
                ),
                _entity('sensor.ac2_temperature_p_1_1', '25.3'),
              ],
            )
            ..registry = const HaRegistry(
              deviceIdByEntity: <String, String>{
                'climate.ac2': 'dev-ac2',
                'sensor.ac2_temperature_p_1_1': 'dev-ac2',
              },
            );
      final MetricHistoryStore store = MetricHistoryStore();
      final HomeBloc bloc = HomeBloc(
        repository: repo,
        sampler: MetricSampler(
          store: store,
          log: getIt<LogService>(),
          interval: const Duration(milliseconds: 10),
        ),
      );
      addTearDown(bloc.close);

      expect(await _load(bloc), isTrue);
      await Future<void>.delayed(const Duration(milliseconds: 40));

      final List<double> values = store
          .seriesOf('dev-ac2', Metric.temperature)
          .map((MetricSample s) => s.value)
          .toList();
      expect(values, isNotEmpty);
      expect(values.every((double v) => v == 25.3), isTrue);
    });
  });

  group('离线状态与本地快照', () {
    test('非「已连接」时拦截开关操作并提示当前状态', () async {
      final _FakeHomeRepository repo = _FakeHomeRepository(
        states: <HaEntityStateModel>[_entity('switch.plug', 'off')],
      );
      final HomeBloc bloc = HomeBloc(
        repository: repo,
        sampler: _powerSampler(),
        connection: _FakeConnectionRepository(
          const HaConnectionInfo(phase: HaConnectionPhase.disconnected),
        ),
      );
      addTearDown(bloc.close);

      expect(await _load(bloc), isTrue);
      bloc.add(const ToggleEntity(entityId: 'switch.plug'));
      await pumpEventQueue();

      expect(repo.toggleCalls, isEmpty);
      expect(bloc.state.entities['switch.plug']!.state, 'off');
      expect(bloc.state.errorMessage, '未连接，请稍后操作');
    });

    test('自动重连中提示「重连中，请稍后操作」', () async {
      final _FakeHomeRepository repo = _FakeHomeRepository(
        states: <HaEntityStateModel>[_entity('switch.plug', 'off')],
      );
      final HomeBloc bloc = HomeBloc(
        repository: repo,
        sampler: _powerSampler(),
        connection: _FakeConnectionRepository(
          const HaConnectionInfo(
            phase: HaConnectionPhase.disconnected,
            retryCount: 3,
          ),
        ),
      );
      addTearDown(bloc.close);

      expect(await _load(bloc), isTrue);
      bloc.add(const ToggleEntity(entityId: 'switch.plug'));
      await pumpEventQueue();

      expect(repo.toggleCalls, isEmpty);
      expect(bloc.state.errorMessage, '重连中，请稍后操作');
    });

    test('已连接时正常下发控制', () async {
      final _FakeHomeRepository repo = _FakeHomeRepository(
        states: <HaEntityStateModel>[_entity('switch.plug', 'off')],
      );
      final HomeBloc bloc = HomeBloc(
        repository: repo,
        sampler: _powerSampler(),
        connection: _FakeConnectionRepository(
          const HaConnectionInfo(phase: HaConnectionPhase.ready),
        ),
      );
      addTearDown(bloc.close);

      expect(await _load(bloc), isTrue);
      expect(await _toggle(bloc, 'switch.plug'), isTrue);
      expect(repo.toggleCalls, <(String, bool)>[('switch.plug', true)]);
      expect(bloc.state.errorMessage, isNull);
    });

    test('冷启动从快照恢复卡片并标记 isFromCache', () async {
      final HomeBloc bloc = HomeBloc(
        repository: _FakeHomeRepository(states: <HaEntityStateModel>[]),
        sampler: _powerSampler(),
        stateCache: _FakeHomeStateCache(
          cached: <HaEntityStateModel>[_entity('light.cached', 'on')],
        ),
        registryCache: _FakeRegistryCache(
          registry: const HaRegistry(
            areas: <HaArea>[HaArea(areaId: 'a1', name: '家 客厅')],
            devices: <String, HaDevice>{
              'dev-1': HaDevice(id: 'dev-1', name: '客厅灯'),
            },
            deviceIdByEntity: <String, String>{'light.cached': 'dev-1'},
          ),
        ),
        connection: _FakeConnectionRepository(
          const HaConnectionInfo(phase: HaConnectionPhase.disconnected),
        ),
      );
      addTearDown(bloc.close);
      await pumpEventQueue();

      expect(bloc.state.hasLoaded, isTrue);
      expect(bloc.state.isFromCache, isTrue);
      expect(bloc.state.entities.length, 1);
      expect(bloc.state.deviceGroups.length, 1);
      expect(bloc.state.deviceGroups.first.title, '客厅灯');
    });

    test('没有注册表快照时不恢复实体', () async {
      final HomeBloc bloc = HomeBloc(
        repository: _FakeHomeRepository(states: <HaEntityStateModel>[]),
        sampler: _powerSampler(),
        stateCache: _FakeHomeStateCache(
          cached: <HaEntityStateModel>[_entity('light.cached', 'on')],
        ),
      );
      addTearDown(bloc.close);
      await pumpEventQueue();

      expect(bloc.state.hasLoaded, isFalse);
      expect(bloc.state.entities, isEmpty);
    });

    test('全量加载成功后写入快照', () async {
      final _FakeHomeStateCache cache = _FakeHomeStateCache();
      final HomeBloc bloc = HomeBloc(
        repository: _FakeHomeRepository(
          states: <HaEntityStateModel>[_entity('switch.plug', 'on')],
        ),
        sampler: _powerSampler(),
        stateCache: cache,
      );
      addTearDown(bloc.close);

      expect(await _load(bloc), isTrue);
      await pumpEventQueue();

      expect(cache.written?.map((HaEntityStateModel e) => e.entityId), <String>[
        'switch.plug',
      ]);
      expect(bloc.state.isFromCache, isFalse);
    });
  });

  group('HomeState 家庭三态（全部 / 已分配 / 未分配）', () {
    // 带家庭前缀的区域：金科1204 有客厅+卧室，棠德304 有卧室。
    final HaRegistry prefixedRegistry = HaRegistry(
      areas: <HaArea>[
        const HaArea(areaId: 'jk_kt', name: '金科1204 客厅'),
        const HaArea(areaId: 'jk_ws', name: '金科1204 卧室'),
        const HaArea(areaId: 'td_ws', name: '棠德304 卧室'),
      ],
      areaIdByEntity: <String, String>{
        'light.jk_kt': 'jk_kt',
        'light.jk_ws': 'jk_ws',
        'light.td_ws': 'td_ws',
      },
    );
    final Map<String, HaEntityStateModel> threeEntities =
        <String, HaEntityStateModel>{
      'light.jk_kt': _entity('light.jk_kt', 'on'),
      'light.jk_ws': _entity('light.jk_ws', 'on'),
      'light.td_ws': _entity('light.td_ws', 'on'),
    };

    // ---- 态一：全部家庭（allowedHomes 为空）----
    test('全部家庭：家庭条、房间条、卡片都显示所有数据', () {
      final HomeState state = HomeState.initial().copyWith(
        registry: prefixedRegistry,
        entities: threeEntities,
        allowedHomes: const <String>[],
      );
      expect(state.isHomeUnassigned, isFalse);
      expect(state.availableHomes, <String>['金科1204', '棠德304']);
      expect(state.visibleAreas, hasLength(3));
      expect(state.deviceGroups, hasLength(3));
    });

    // ---- 态二：已分配（白名单在 HA 里匹配到家庭）----
    test('已分配单家庭：隐藏家庭条但保留房间条，只显示该家庭卡片', () {
      final HomeState state = HomeState.initial().copyWith(
        registry: prefixedRegistry,
        entities: threeEntities,
        allowedHomes: const <String>['金科1204'],
        selectedHomeName: '金科1204',
      );
      expect(state.isHomeUnassigned, isFalse);
      expect(state.effectiveHomeName, '金科1204');
      // 房间条：只包含该家庭的房间（用户核心诉求：单家庭也要能切房间）。
      expect(state.visibleAreas.map((HaArea a) => a.areaId),
          <String>['jk_kt', 'jk_ws']);
      // 卡片：只显示该家庭的 2 张，棠德304 的被过滤。
      expect(state.deviceGroups, hasLength(2));
    });

    test('已分配多家庭白名单：只显示白名单内家庭', () {
      final HomeState state = HomeState.initial().copyWith(
        registry: prefixedRegistry,
        entities: threeEntities,
        allowedHomes: const <String>['棠德304'],
      );
      expect(state.isHomeUnassigned, isFalse);
      expect(state.visibleAreas.map((HaArea a) => a.areaId), <String>['td_ws']);
      expect(state.deviceGroups, hasLength(1));
    });

    // ---- 态三：未分配（白名单非空，但 HA 里找不到任何匹配家庭）----
    test('未分配（.env 占位文案）：卡片、房间条全空，isHomeUnassigned 为真', () {
      final HomeState state = HomeState.initial().copyWith(
        registry: prefixedRegistry,
        entities: threeEntities,
        allowedHomes: const <String>['不默认显示任何家庭需要要后台设置'],
      );
      expect(state.isHomeUnassigned, isTrue);
      expect(state.availableHomes, isEmpty);
      expect(state.visibleAreas, isEmpty);
      expect(state.deviceGroups, isEmpty);
      expect(state.quickControls, isEmpty);
    });

    test('未分配（none / 不存在的家庭名）：同样判定为未分配', () {
      for (final String bad in <String>['none', '不存在的家']) {
        final HomeState state = HomeState.initial().copyWith(
          registry: prefixedRegistry,
          entities: threeEntities,
          allowedHomes: <String>[bad],
        );
        expect(state.isHomeUnassigned, isTrue, reason: '$bad 应判未分配');
        expect(state.deviceGroups, isEmpty);
      }
    });

    test('未分配多白名单全部无效才算未分配；有一个有效则不隐藏', () {
      final HomeState allBad = HomeState.initial().copyWith(
        registry: prefixedRegistry,
        entities: threeEntities,
        allowedHomes: const <String>['a', 'b'],
      );
      expect(allBad.isHomeUnassigned, isTrue);

      final HomeState oneGood = HomeState.initial().copyWith(
        registry: prefixedRegistry,
        entities: threeEntities,
        allowedHomes: const <String>['a', '金科1204'],
      );
      expect(oneGood.isHomeUnassigned, isFalse);
      expect(oneGood.deviceGroups, hasLength(2));
    });

    test('注册表尚未加载时不判未分配（防止加载中闪空白）', () {
      final HomeState state = HomeState.initial().copyWith(
        registry: HaRegistry.empty, // areas 为空 = 尚未加载
        entities: threeEntities,
        allowedHomes: const <String>['金科1204'],
      );
      expect(state.isHomeUnassigned, isFalse,
          reason: '注册表空时不能断定家庭不存在');
    });

    test('区域名无家庭前缀 + 配了家庭名 → 视为未分配（HA 无该家庭）', () {
      final HaRegistry noPrefix = HaRegistry(
        areas: <HaArea>[
          const HaArea(areaId: 'bedroom', name: '卧室'),
          const HaArea(areaId: 'living', name: '客厅'),
        ],
        areaIdByEntity: <String, String>{
          'light.bed': 'bedroom',
          'light.living': 'living',
        },
      );
      final HomeState state = HomeState.initial().copyWith(
        registry: noPrefix,
        entities: <String, HaEntityStateModel>{
          'light.bed': _entity('light.bed', 'on'),
          'light.living': _entity('light.living', 'on'),
        },
        allowedHomes: const <String>['某家庭'],
      );
      // HA 区域名全无前缀 → 注册表里没有任何家庭 → 配置指向的家庭不存在。
      expect(state.isHomeUnassigned, isTrue);
      expect(state.deviceGroups, isEmpty);
    });
  });

  group('HomeBloc 卡片状态实时跟随', () {
    late _FakeHomeRepository repo;
    late _FakeRealtimeChannel channel;
    late HomeBloc bloc;
    late DeviceTypeDictionary previousDict;

    const String tvAccount = 'tv.tv.abc123';
    const String tvEntityId = 'virtual.tv_terminal_t1';

    DeviceTypeDictionary buildDict({String state = 'online'}) =>
        DeviceTypeDictionary.fromApiJson(
      <String, dynamic>{
        'virtualDevices': <dynamic>[
          <String, dynamic>{
            'entityId': tvEntityId,
            'deviceId': 'vdev_t1',
            'machineId': 't1',
            'group': 'tv_terminal',
            'name': '客厅电视',
            'typeKey': 'tv_terminal',
            'home': '棠德304',
            'room': '客厅',
            'state': state,
            'attributes': <String, dynamic>{'commAccount': tvAccount},
          },
          <String, dynamic>{
            'entityId': 'virtual.esp32_c6_e1',
            'deviceId': 'vdev_e1',
            'machineId': 'e1',
            'group': 'esp32_c6',
            'name': 'C6 从机',
            'typeKey': 'esp32_c6',
            'home': '棠德304',
            'room': '卧室',
            'state': 'unavailable',
            'attributes': <String, dynamic>{'commAccount': 'esp.esp.abc'},
          },
        ],
      },
    );

    RealtimeDeviceState tvState({
      String account = tvAccount,
      String kind = 'tv',
      String name = '珠江台',
      int? volume = 42,
      bool? muted,
      String label = '播放正常',
      Map<String, Object?>? recording,
    }) =>
        RealtimeDeviceState(
          account: account,
          kind: kind,
          scene: <String, Object?>{
            'kind': 'live',
            'channelName': name,
            if (volume != null) 'volume': volume,
            if (muted != null) 'muted': muted,
            if (recording != null) 'recording': recording,
          },
          playback: <String, Object?>{
            'label': label,
            'state': 'play_ok',
            'channel': name,
          },
        );

    setUp(() {
      previousDict = DeviceTypeDictionary.active;
      DeviceTypeDictionary.active = buildDict();
      channel = _FakeRealtimeChannel();
      repo = _FakeHomeRepository(states: <HaEntityStateModel>[
        _entity('light.living', 'on'),
      ]);
      bloc = HomeBloc(
        repository: repo,
        sampler: _powerSampler(),
        realtime: channel,
        tvFramePresenceTimeout: const Duration(milliseconds: 200),
      );
    });

    tearDown(() async {
      await bloc.close();
      await channel.dispose();
      DeviceTypeDictionary.active = previousDict;
    });

    test('先开中控后开 TV：上报帧把字典里滞后的 unavailable 纠正为在线', () async {
      DeviceTypeDictionary.active = buildDict(state: 'unavailable');
      expect(await _load(bloc), isTrue);
      expect(bloc.state.entities[tvEntityId]!.state, 'unavailable');

      channel.push(tvState());
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(bloc.state.entities[tvEntityId]!.state, 'online',
          reason: 'TV 主动上报就是在线证据，卡片不应停在旧字典的离线态');
    });

    test('TV 停止上报后在线态回退到字典判定，不会卡在在线', () async {
      DeviceTypeDictionary.active = buildDict(state: 'unavailable');
      expect(await _load(bloc), isTrue);
      channel.push(tvState());
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(bloc.state.entities[tvEntityId]!.state, 'online');

      await Future<void>.delayed(const Duration(milliseconds: 250));
      bloc.add(const RecoverVirtualPresence());
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(bloc.state.entities[tvEntityId]!.state, 'unavailable',
          reason: '帧已超时，应按服务端字典判定离线并禁用按钮');
    });

    test('全量加载后只 watch TV 端账号，ESP 不订阅', () async {
      expect(await _load(bloc), isTrue);
      expect(channel.watched, <String>[tvAccount]);
      expect(channel.watched, isNot(contains('esp.esp.abc')));
    });

    test('实时 scene/playback 写入虚拟实体属性，不改在线态', () async {
      expect(await _load(bloc), isTrue);
      channel.push(tvState());
      await Future<void>.delayed(const Duration(milliseconds: 20));

      final HaEntityStateModel entity = bloc.state.entities[tvEntityId]!;
      expect(entity.attributes['channel'], '珠江台');
      expect(entity.attributes['volume'], 42);
      expect(entity.attributes['playback_label'], '播放正常');
      expect(entity.attributes['playback_state'], 'play_ok');
      expect(entity.state, 'online', reason: '实时状态不得覆盖在线态');
    });

    test('静音状态写入 muted 属性，未上报时按未静音处理', () async {
      expect(await _load(bloc), isTrue);
      channel.push(tvState(muted: true));
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(bloc.state.entities[tvEntityId]!.attributes['muted'], '1');

      channel.push(tvState(muted: false));
      await Future<void>.delayed(const Duration(milliseconds: 20));
      bloc.add(const FlushHomeRealtimeAttrs());
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(bloc.state.entities[tvEntityId]!.attributes['muted'], '0');
      expect(bloc.state.entities[tvEntityId]!.state, 'online',
          reason: '静音帧不得覆盖在线态');

      channel.push(tvState());
      await Future<void>.delayed(const Duration(milliseconds: 20));
      bloc.add(const FlushHomeRealtimeAttrs());
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(bloc.state.entities[tvEntityId]!.attributes['muted'], '0',
          reason: '未上报静音时按未静音处理，避免互斥 visibleWhen 同时成立');
    });

    test('录制状态写入 recording_* 属性，停止后清空', () async {
      expect(await _load(bloc), isTrue);
      channel.push(tvState(recording: <String, Object?>{
        'active': true,
        'channel': '翡翠台',
        'elapsed': 125,
        'label': '02:05',
      }));
      await Future<void>.delayed(const Duration(milliseconds: 20));

      final HaEntityStateModel recording = bloc.state.entities[tvEntityId]!;
      expect(recording.attributes['recording_active'], '1');
      expect(recording.attributes['recording_channel'], '翡翠台');
      expect(recording.attributes['recording_label'], '02:05');
      expect(recording.attributes['recording_elapsed'], 125);
      expect(recording.state, 'online', reason: '录制帧不得覆盖在线态');

      // 停止录制后 TV 端仍上报 recording 快照（active=false、空文案），
      // 卡片必须立刻回到未录制态，不能残留上一次的频道和时长。
      channel.push(tvState());
      // 先让实时帧事件把缓存更新；第二帧落在 800ms 节流窗口内，
      // 所以再手动触发一次 flush 立即写回，避免测试干等计时器。
      await Future<void>.delayed(const Duration(milliseconds: 20));
      bloc.add(const FlushHomeRealtimeAttrs());
      await Future<void>.delayed(const Duration(milliseconds: 20));
      final HaEntityStateModel stopped = bloc.state.entities[tvEntityId]!;
      expect(stopped.attributes['recording_active'], '0');
      expect(stopped.attributes['recording_channel'], '');
      expect(stopped.attributes['recording_label'], '');
      expect(stopped.attributes['recording_elapsed'], 0);
    });

    test('字典热更新后动态属性仍保留', () async {
      expect(await _load(bloc), isTrue);
      channel.push(tvState(name: '广州新闻'));
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(bloc.state.entities[tvEntityId]!.attributes['channel'], '广州新闻');

      bloc.add(const DeviceTypesReloaded());
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(
        bloc.state.entities[tvEntityId]!.attributes['channel'],
        '广州新闻',
        reason: '字典 merge 不能把实时状态冲掉',
      );
      expect(bloc.state.entities[tvEntityId]!.attributes['volume'], 42);
    });

    test('未知账号和非 TV kind 的帧被忽略', () async {
      expect(await _load(bloc), isTrue);
      channel.push(tvState(account: 'unknown.account'));
      channel.push(tvState(kind: 'home'));
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(
        bloc.state.entities[tvEntityId]!.attributes.containsKey('channel'),
        isFalse,
      );
    });

    test('close 时释放 watch 引用', () async {
      expect(await _load(bloc), isTrue);
      await bloc.close();
      expect(channel.unwatched, contains(tvAccount));
    });
  });
}

/// 可控连接状态：只提供 HomeBloc 需要的当前连接信息。
class _FakeConnectionRepository implements ConnectionRepository {
  _FakeConnectionRepository(this._current);

  final HaConnectionInfo _current;

  @override
  HaConnectionInfo get current => _current;
  @override
  Stream<HaConnectionInfo> watchConnection() =>
      const Stream<HaConnectionInfo>.empty();

  @override
  Future<void> connect() async {}

  @override
  Future<void> disconnect() async {}
}

/// 内存版实体快照。
class _FakeHomeStateCache implements HomeStateCache {
  _FakeHomeStateCache({this.cached});

  List<HaEntityStateModel>? cached;
  List<HaEntityStateModel>? written;

  @override
  Future<List<HaEntityStateModel>?> read() async => cached;

  @override
  Future<void> write(List<HaEntityStateModel> states) async {
    written = List<HaEntityStateModel>.of(states);
  }
}

/// 内存版注册表快照。
class _FakeRegistryCache implements RegistryCache {
  _FakeRegistryCache({this.registry});

  HaRegistry? registry;

  @override
  HaRegistry? read() => registry;

  @override
  Future<void> write(HaRegistry registry) async {
    this.registry = registry;
  }
}

/// 可控实时通道：只替换状态流与 watch/unwatch，不建立任何连接。
class _FakeRealtimeChannel extends RealtimeChannel {
  _FakeRealtimeChannel() : super(url: 'ws://127.0.0.1:1');

  final StreamController<RealtimeDeviceState> _states =
      StreamController<RealtimeDeviceState>.broadcast();
  final List<String> watched = <String>[];
  final List<String> unwatched = <String>[];

  @override
  Stream<RealtimeDeviceState> get deviceStates => _states.stream;

  @override
  Future<bool> watch(String account) async {
    watched.add(account);
    return true;
  }

  @override
  void unwatch(String account) {
    unwatched.add(account);
  }

  void push(RealtimeDeviceState state) => _states.add(state);

  @override
  Future<void> dispose() async {
    await _states.close();
  }
}
