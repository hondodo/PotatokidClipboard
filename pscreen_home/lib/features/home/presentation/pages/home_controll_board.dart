import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart' hide ConnectionState;
import 'package:pscreen_home/core/server/server_api.dart';
import 'package:flutter_bloc/flutter_bloc.dart';
import 'package:pscreen_home/app/config/ha_config.dart';
import 'package:pscreen_home/core/di/injection.dart';
import 'package:pscreen_home/core/network/ha_connection_label.dart';
import 'package:pscreen_home/core/network/ha_ws_client.dart';
import 'package:pscreen_home/core/router/app_router.dart';
import 'package:pscreen_home/core/router/route_names.dart';
import 'package:pscreen_home/core/ui/ui_scale.dart';
import 'package:pscreen_home/features/update/presentation/update_pill.dart';
import 'package:pscreen_home/features/connection/application/bloc/connection_bloc.dart';
import 'package:pscreen_home/features/connection/application/bloc/connection_event.dart';
import 'package:pscreen_home/features/connection/application/bloc/connection_state.dart';
import 'package:pscreen_home/features/home/application/bloc/home_bloc.dart';
import 'package:pscreen_home/features/home/application/bloc/home_event.dart';
import 'package:pscreen_home/features/home/application/bloc/home_state.dart';
import 'package:pscreen_home/features/home/application/history_service.dart';
import 'package:pscreen_home/features/home/application/metric_history.dart';
import 'package:pscreen_home/features/home/data/cache/card_draft_store.dart';
import 'package:pscreen_home/features/screen/application/clock_formatter.dart';
import 'package:pscreen_home/features/screen/application/live_stage_controller.dart';
import 'package:pscreen_home/features/home/domain/models/card_layout.dart';
import 'package:pscreen_home/features/home/domain/models/device_type_dictionary.dart';
import 'package:pscreen_home/features/home/domain/models/ha_device_group.dart';
import 'package:pscreen_home/features/home/domain/models/ha_entity_state_model.dart';
import 'package:pscreen_home/features/home/domain/models/ha_registry_model.dart';
import 'package:pscreen_home/features/home/domain/models/home_climate_summary.dart';
import 'package:pscreen_home/features/home/domain/models/metric.dart';
import 'package:pscreen_home/features/home/domain/models/metric_source.dart';
import 'package:pscreen_home/features/home/domain/models/media_player_command.dart';
import 'package:pscreen_home/features/home/domain/models/air_fryer_summary.dart';
import 'package:pscreen_home/features/home/domain/models/fan_summary.dart';
import 'package:pscreen_home/features/home/domain/models/fridge_summary.dart';
import 'package:pscreen_home/features/home/domain/models/kettle_summary.dart';
import 'package:pscreen_home/features/home/domain/models/lock_summary.dart';
import 'package:pscreen_home/features/home/domain/models/projector_summary.dart';
import 'package:pscreen_home/features/home/domain/models/rice_cooker_summary.dart';
import 'package:pscreen_home/features/home/domain/models/range_hood_summary.dart';
import 'package:pscreen_home/features/home/domain/models/water_purifier_summary.dart';
import 'package:pscreen_home/features/home/domain/models/multi_switch_summary.dart';
import 'package:pscreen_home/features/home/domain/models/socket_summary.dart';
import 'package:pscreen_home/features/home/domain/models/washer_summary.dart';
import 'package:pscreen_home/features/home/domain/models/water_heater_summary.dart';
import 'package:pscreen_home/features/home/presentation/components/button_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/climate_display.dart';
import 'package:pscreen_home/features/home/presentation/components/climate_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/device_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/json_card_renderer.dart';
import 'package:pscreen_home/features/home/presentation/components/span_reorderable_grid.dart';
import 'package:pscreen_home/features/home/presentation/components/fan_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/fan_light_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/air_fryer_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/fridge_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/kettle_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/light_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/lock_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/projector_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/rice_cooker_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/range_hood_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/multi_switch_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/socket_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/value_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/washer_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/water_heater_widget.dart';
import 'package:pscreen_home/features/home/presentation/components/water_purifier_widget.dart';
import 'package:pscreen_screen/core/media/sleep_timer_controller.dart';
import 'package:pscreen_screen/features/weather/application/bloc/weather_bloc.dart';
import 'package:pscreen_screen/features/weather/application/bloc/weather_state.dart';
import 'package:pscreen_screen/features/weather/data/weather_data_convert.dart';
import 'package:pscreen_screen/features/weather/domain/models/weather_models.dart';

/// 临时调试开关：true 时用彩色占位块代替真实卡片，验证跨格布局。
const bool _debugGridPlaceholder = false;

/// 打开设备详情并上报「点击卡片」；卡片本身不直接下发 HA 指令。
void _openDeviceDetail(BuildContext context, HaDeviceGroup group) {
  final String? deviceId = group.deviceId;
  if (deviceId == null) return;
  context.read<HomeBloc>().reportCardOpened(group);
  Injection.get<AppRouter>().push(RouteNames.deviceDetailPath(deviceId));
}

/// 主页面：中控台。
///
/// 布局（对应原构想注释）：
/// - 顶部第一行：**家庭**标签（✅ 区域名前缀解析：薯仔4号的家 / 金科1204 / 棠德304）
/// - 第二行：**房间**标签（✅ 基于 area 注册表，受家庭筛选，后缀为可控实体数）
/// - 下方网格：按 家庭 ▸ 房间 两级过滤，卡片标注实体所属房间
/// - 待实现：常用设备横向列表（M3，设置页勾选常用实体）
class HomeControllBoard extends StatefulWidget {
  const HomeControllBoard({super.key});

  @override
  State<HomeControllBoard> createState() => _HomeControllBoardState();
}

class _HomeControllBoardState extends State<HomeControllBoard> with WidgetsBindingObserver, RouteAware {
  /// 返回首页 / 回到前台时，距上次成功加载超过这个时长就补一次全量加载。
  ///
  /// 直播页是 push 上去的，首页一直挂在下面：`initState` 不会重跑，
  /// 连接状态也一直是 ready，所以从直播页返回时不会有任何自动刷新。
  static const Duration _reloadStaleAfter = Duration(seconds: 60);

  ModalRoute<void>? _route;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // 暂存只存内存：进程重启即清空，{draft:后缀|fallback=s:后缀} 会回退显示设备当前值。
    // 连接可能在页面挂载前就已就绪（例如从其他页面返回 / 热重启），
    // BlocListener 只监听后续状态变化，这里补一次初始检查。
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final ConnectionState connection = context.read<ConnectionBloc>().state;
      final HomeState home = context.read<HomeBloc>().state;
      // isFromCache：冷启动先显示了本地快照，连接已就绪时仍要拉一次在线数据。
      if (connection.isReady && (!home.hasLoaded || home.isFromCache) && !home.isLoading) {
        context.read<HomeBloc>().add(const LoadHome());
      }
    });
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final ModalRoute<void>? route = ModalRoute.of(context);
    if (route == _route) return;
    if (_route != null) {
      Injection.get<AppRouter>().routeObserver.unsubscribe(this);
    }
    _route = route;
    if (route != null) {
      Injection.get<AppRouter>().routeObserver.subscribe(this, route);
    }
  }

  @override
  void dispose() {
    if (_route != null) {
      Injection.get<AppRouter>().routeObserver.unsubscribe(this);
    }
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  /// 从直播 / 时钟 / 天气 / 设置等页面返回首页：数据过旧或为空就补加载。
  @override
  void didPopNext() => _reloadIfStale();

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) _reloadIfStale();
  }

  void _reloadIfStale() {
    if (!mounted) return;
    // didPopNext 也可能来自首页上的弹窗 / 底部抽屉，只有首页确实在最上层
    // 时才刷新，避免关一个面板就发一次全量请求。
    if (_route?.isCurrent != true) return;
    if (!context.read<ConnectionBloc>().state.isReady) return;
    final HomeState home = context.read<HomeBloc>().state;
    if (home.isLoading) return;
    final DateTime? loadedAt = home.loadedAt;
    final bool stale = loadedAt == null || DateTime.now().difference(loadedAt) > _reloadStaleAfter;
    if (!home.hasLoaded || home.entities.isEmpty || stale) {
      context.read<HomeBloc>().add(const LoadHome());
    }
  }

  @override
  Widget build(BuildContext context) {
    // 手机（尤其竖屏）逻辑宽度只有 320~430dp：保留完整 AppBar 会放不下
    // 标题和 6 个操作按钮，这里切成紧凑形态（标题只留时钟/日期，次要入口
    // 收进「更多」菜单），大屏保持原样。
    final bool compact = MediaQuery.sizeOf(context).width < 600;
    return MultiBlocListener(
      listeners: <BlocListener<dynamic, dynamic>>[
        // 连接就绪（含重连成功）时加载数据
        BlocListener<ConnectionBloc, ConnectionState>(
          listenWhen: (ConnectionState prev, ConnectionState cur) => !prev.isReady && cur.isReady,
          listener: (BuildContext context, ConnectionState state) => context.read<HomeBloc>().add(const LoadHome()),
        ),
        // 控制失败提示；空数据时的加载错误保留在页面上，供重试。
        BlocListener<HomeBloc, HomeState>(
          listenWhen: (HomeState prev, HomeState cur) =>
              cur.errorMessage != null && cur.errorMessage != prev.errorMessage,
          listener: (BuildContext context, HomeState state) {
            if (state.entities.isNotEmpty) {
              ScaffoldMessenger.of(context)
                ..hideCurrentSnackBar()
                ..showSnackBar(SnackBar(content: Text(state.errorMessage ?? ''), behavior: SnackBarBehavior.floating));
              context.read<HomeBloc>().add(const ClearHomeError());
            }
          },
        ),
      ],
      child: Scaffold(
        appBar: AppBar(
          // 标题含两行（时钟 + 日期），比默认单行 toolbar 略高；紧凑形态用标准高度。
          toolbarHeight: compact ? 64 : 72,
          title: _HomeTitle(compact: compact),
          iconTheme: const IconThemeData(size: 32),
          actions: compact
              ? <Widget>[
                  const _ConnectionStatus(compact: true),
                  const _SleepTimerBadge(),
                  const AppUpdatePill(compact: true),
                  const _RefreshAction(),
                  PopupMenuButton<_MoreAction>(
                    tooltip: '更多',
                    icon: const Icon(Icons.more_vert_rounded),
                    onSelected: _onMoreAction,
                    itemBuilder: (BuildContext context) => const <PopupMenuEntry<_MoreAction>>[
                      PopupMenuItem<_MoreAction>(value: _MoreAction.clock, child: Text('时钟')),
                      PopupMenuItem<_MoreAction>(value: _MoreAction.live, child: Text('直播')),
                      PopupMenuItem<_MoreAction>(value: _MoreAction.weather, child: Text('天气')),
                      PopupMenuItem<_MoreAction>(value: _MoreAction.remote, child: Text('遥控')),
                    ],
                  ),
                  IconButton(
                    tooltip: '设置',
                    icon: const Icon(Icons.settings_rounded),
                    onPressed: () => Injection.get<AppRouter>().push(RouteNames.settingsPath),
                  ),
                ]
              : <Widget>[
                  const _ConnectionStatus(),
                  const _SleepTimerBadge(),
                  const AppUpdatePill(),
                  const _RefreshAction(),
                  IconButton(
                    tooltip: '时钟',
                    icon: const Icon(Icons.schedule_rounded),
                    onPressed: () => Injection.get<AppRouter>().push(RouteNames.clockPath),
                  ),
                  IconButton(
                    tooltip: '直播',
                    icon: const Icon(Icons.live_tv_rounded),
                    onPressed: () => Injection.get<LiveStageController>().openFullscreen(),
                  ),
                  IconButton(
                    tooltip: '天气',
                    icon: const Icon(Icons.cloud_outlined),
                    onPressed: () => Injection.get<AppRouter>().push(RouteNames.weatherPath),
                  ),
                  IconButton(
                    tooltip: '遥控',
                    icon: const Icon(Icons.cast_rounded),
                    onPressed: () => Injection.get<AppRouter>().push(RouteNames.remoteControlPath),
                  ),
                  IconButton(
                    tooltip: '设置',
                    icon: const Icon(Icons.settings_rounded),
                    onPressed: () => Injection.get<AppRouter>().push(RouteNames.settingsPath),
                  ),
                ],
        ),
        body: const _Body(),
      ),
    );
  }

  /// 紧凑 AppBar「更多」菜单的跳转入口。
  void _onMoreAction(_MoreAction action) {
    switch (action) {
      case _MoreAction.clock:
        Injection.get<AppRouter>().push(RouteNames.clockPath);
      case _MoreAction.live:
        Injection.get<LiveStageController>().openFullscreen();
      case _MoreAction.weather:
        Injection.get<AppRouter>().push(RouteNames.weatherPath);
      case _MoreAction.remote:
        Injection.get<AppRouter>().push(RouteNames.remoteControlPath);
    }
  }
}

/// 紧凑 AppBar 中收进「更多」菜单的次要入口。
enum _MoreAction { clock, live, weather, remote }

/// AppBar 标题：时钟（数字等宽）+ 日期 / 农历 / 星期 + 当前天气。
///
/// 天气取自全局 [WeatherBloc]，与天气页共享同一份数据；自动刷新由该状态机
/// 内置的 5 分钟定时器驱动。时间每秒刷新。紧凑形态（手机竖屏）只保留
/// 时钟 + 日期，避免标题把 AppBar 顶出屏幕。
class _HomeTitle extends StatefulWidget {
  const _HomeTitle({this.compact = false});

  final bool compact;

  @override
  State<_HomeTitle> createState() => _HomeTitleState();
}

class _HomeTitleState extends State<_HomeTitle> {
  DateTime _now = DateTime.now();
  Timer? _ticker;

  @override
  void initState() {
    super.initState();
    _ticker = Timer.periodic(const Duration(milliseconds: 200), (_) {
      if (!mounted) return;
      final DateTime now = DateTime.now();
      // 200ms 轮询、秒数变化才 setState：避免 1s 周期计时器漂移
      // 导致显示 18 后直接跳到 20，同时不会增加每秒重建次数。
      if (now.second == _now.second) return;
      setState(() => _now = now);
    });
  }

  @override
  void dispose() {
    _ticker?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final Widget clockAndDate = Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          formatClockTime(_now),
          style: theme.textTheme.titleLarge?.copyWith(
            fontSize: 28,
            fontWeight: FontWeight.w700,
            height: 1.1,
            // 数字等宽：秒数跳动时标题宽度不抖动。
            fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
          ),
        ),
        Text(
          formatDate(_now),
          style: theme.textTheme.labelLarge?.copyWith(color: theme.colorScheme.onSurfaceVariant, height: 1.2),
        ),
      ],
    );
    // 手机竖屏只留时钟 + 日期，避免固定的农历 / 天气块把标题撑出 AppBar。
    if (widget.compact) return clockAndDate;
    return Row(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.end,
      children: <Widget>[
        const _PinnedHomeBadge(),
        clockAndDate,
        const SizedBox(width: 8),
        Column(
          mainAxisAlignment: MainAxisAlignment.spaceAround,
          crossAxisAlignment: CrossAxisAlignment.end,
          children: <Widget>[
            Text(
              formatLunarLine(_now),
              style: theme.textTheme.labelLarge?.copyWith(color: theme.colorScheme.onSurfaceVariant, height: 1.2),
            ),
            Text(
              formatWeekLine(_now),
              style: theme.textTheme.labelLarge?.copyWith(color: theme.colorScheme.onSurfaceVariant, height: 1.2),
            ),
          ],
        ),
        const SizedBox(width: 16),
        const _NowWeather(),
      ],
    );
  }
}

/// 顶部左上角的固定家庭摘要（仅 `.env` 指定家庭时显示）。
///
/// 指定家庭后主页会隐藏家庭概览条，这里用紧凑样式补回家名与温湿度：
/// 家庭图标 + [家庭名 | 温度 湿度]，温湿度前带图标；两行布局适配 AppBar 高度。
class _PinnedHomeBadge extends StatelessWidget {
  const _PinnedHomeBadge();

  static const Color _accent = Color(0xFF5FD3C4);

  @override
  Widget build(BuildContext context) {
    return BlocBuilder<HomeBloc, HomeState>(
      builder: (BuildContext context, HomeState state) {
        final String pinnedHome = state.allowedHomes.length == 1 ? state.allowedHomes.first : '';
        if (pinnedHome.isEmpty) return const SizedBox.shrink();

        if (!state.availableHomes.contains(pinnedHome)) {
          return const SizedBox.shrink();
        }
        final List<HomeClimateSummary> summaries = state.homeClimateSummaries;
        if (summaries.isEmpty) return const SizedBox.shrink();
        final HomeClimateSummary summary = summaries.firstWhere(
          (HomeClimateSummary item) => item.homeName == pinnedHome,
          orElse: () => summaries.first,
        );

        final ThemeData theme = Theme.of(context);
        return Padding(
          padding: const EdgeInsets.only(right: 16),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              const Icon(Icons.home_rounded, size: 36, color: _accent),
              const SizedBox(width: 8),
              Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    summary.homeName,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w700, height: 1.1),
                  ),
                  if (summary.hasData) ...<Widget>[
                    const SizedBox(height: 2),
                    Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        if (summary.temperature != null) ...<Widget>[
                          const Icon(Icons.thermostat_rounded, size: 18, color: _accent),
                          Text(
                            '${formatTemperature(summary.temperature)}°',
                            style: theme.textTheme.titleMedium?.copyWith(
                              fontWeight: FontWeight.w700,
                              color: _accent,
                              height: 1.1,
                            ),
                          ),
                        ],
                        if (summary.temperature != null && summary.humidity != null) const SizedBox(width: 8),
                        if (summary.humidity != null) ...<Widget>[
                          Icon(Icons.water_drop_rounded, size: 15, color: theme.colorScheme.onSurfaceVariant),
                          Text(
                            '${summary.humidity}%',
                            style: theme.textTheme.titleMedium?.copyWith(
                              color: theme.colorScheme.onSurfaceVariant,
                              height: 1.1,
                            ),
                          ),
                        ],
                      ],
                    ),
                  ],
                ],
              ),
            ],
          ),
        );
      },
    );
  }
}

/// 当前天气：图标 + 气温，无数据时静默隐藏。
class _NowWeather extends StatelessWidget {
  const _NowWeather();

  @override
  Widget build(BuildContext context) {
    return BlocBuilder<WeatherBloc, WeatherState>(
      builder: (BuildContext context, WeatherState state) {
        final WeatherNow? now = state.data?.now;
        final ThemeData theme = Theme.of(context);
        if (now == null) return const SizedBox.shrink();
        return Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            WeatherDataConvert.weatherIcon(context, now.skycon, size: 36),
            const SizedBox(width: 8),
            Column(
              children: [
                Text(
                  '${now.temperature?.round() ?? '--'}°',
                  style: Theme.of(context).textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w700),
                ),
                Text(
                  now.city,
                  style: theme.textTheme.labelMedium?.copyWith(color: theme.colorScheme.onSurfaceVariant, height: 1.2),
                ),
              ],
            ),
          ],
        );
      },
    );
  }
}

/// AppBar 的定时关闭倒计时角标（`⏱ mm:ss`），未开启时隐藏。
///
/// 与电视端首页角标同一套语义：监听全局 [SleepTimerController]，
/// 无论是本机设置页还是遥控下发，都能在这里看到剩余时间。
class _SleepTimerBadge extends StatelessWidget {
  const _SleepTimerBadge();

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: SleepTimerController.instance,
      builder: (BuildContext context, Widget? _) {
        final SleepTimerController timer = SleepTimerController.instance;
        if (!timer.active) return const SizedBox.shrink();
        return Tooltip(
          message: '直播定时关闭中',
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 6),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Icon(Icons.timer_outlined, size: 18, color: Theme.of(context).colorScheme.primary),
                const SizedBox(width: 4),
                Text(
                  timer.remainingLabel,
                  style: TextStyle(
                    fontWeight: FontWeight.w600,
                    color: Theme.of(context).colorScheme.primary,
                    fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}

/// AppBar 右侧的 HA 连接状态：固定宽度的状态点 + 文案。
/// 只做展示，不再内嵌重试按钮：断线时若这里再出现一个刷新图标，
/// 会和右侧固定的「刷新」并排，既重复又会让整排图标左右跳动。
/// 固定宽度保证文案（已连接 / 重连中 / 认证失败）变化时其余图标不位移。
class _ConnectionStatus extends StatelessWidget {
  const _ConnectionStatus({this.compact = false});

  /// 紧凑形态只显示状态点（文案进 Tooltip），给标题让出宽度。
  final bool compact;

  @override
  Widget build(BuildContext context) {
    return BlocBuilder<ConnectionBloc, ConnectionState>(
      builder: (BuildContext context, ConnectionState state) {
        final int retryCount = state.retryCount ?? 0;
        final String label = haConnectionLabel(state.phase, retryCount: retryCount);
        final Color color = switch (state.phase) {
          HaConnectionPhase.ready => Colors.greenAccent,
          HaConnectionPhase.connecting || HaConnectionPhase.authenticating => Colors.orangeAccent,
          HaConnectionPhase.authFailed => Colors.redAccent,
          HaConnectionPhase.disconnected => retryCount > 0 ? Colors.orangeAccent : Colors.redAccent,
        };
        final String? detail = state.message;
        return Tooltip(
          message: detail == null || detail.isEmpty ? label : '$label：$detail',
          child: SizedBox(
            width: compact ? 24 : 92,
            child: Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: <Widget>[
                Container(
                  width: 10,
                  height: 10,
                  decoration: BoxDecoration(color: color, shape: BoxShape.circle),
                ),
                if (!compact) ...<Widget>[
                  const SizedBox(width: 6),
                  Flexible(
                    child: Text(
                      label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: Theme.of(context).textTheme.bodyMedium,
                    ),
                  ),
                ],
              ],
            ),
          ),
        );
      },
    );
  }
}

/// AppBar 唯一的刷新入口：已连接时刷新数据，其余状态只提示、不下发请求。
class _RefreshAction extends StatelessWidget {
  const _RefreshAction();

  @override
  Widget build(BuildContext context) {
    return BlocBuilder<ConnectionBloc, ConnectionState>(
      builder: (BuildContext context, ConnectionState conn) {
        return IconButton(
          tooltip: conn.isReady ? '刷新' : '刷新（${haConnectionLabel(conn.phase, retryCount: conn.retryCount ?? 0)}）',
          icon: const Icon(Icons.refresh_rounded),
          onPressed: () {
            if (conn.isReady) {
              context.read<HomeBloc>().add(const LoadHome());
              return;
            }
            ScaffoldMessenger.of(context)
              ..hideCurrentSnackBar()
              ..showSnackBar(
                SnackBar(
                  content: Text(haInteractionBlockedMessage(conn.phase, retryCount: conn.retryCount ?? 0)),
                  behavior: SnackBarBehavior.floating,
                ),
              );
          },
        );
      },
    );
  }
}

/// 主体：有本地快照 / 在线数据时始终显示卡片；只有完全无数据且未连接时
/// 才显示连接占位。断线不再把整页替换成占位视图。
class _Body extends StatelessWidget {
  const _Body();

  @override
  Widget build(BuildContext context) {
    return BlocBuilder<ConnectionBloc, ConnectionState>(
      builder: (BuildContext context, ConnectionState conn) {
        return BlocBuilder<HomeBloc, HomeState>(
          builder: (BuildContext context, HomeState home) {
            if (!conn.isReady && home.entities.isEmpty) {
              return _ConnectionPlaceholder(state: conn);
            }
            return const Column(
              children: <Widget>[
                _HomeOverviewBar(),
                _AreaBar(),
                Expanded(child: _ControlGrid()),
              ],
            );
          },
        );
      },
    );
  }
}

/// 家庭概览条：家庭名 + 温度 / 湿度。
///
/// - 未选家庭：横向列出全部家庭，每张卡显示该家庭的温湿度；
/// - 已选家庭：只显示所选家庭的摘要，并提供「全部」返回；
/// - `.env` 的 [HaConfig.pinnedHomeName] 指定了家庭时整条隐藏：
///   此时主页已固定只显示该家庭，无需再提供家庭切换入口。
///
/// 温湿度来自家庭内 climate 实体的 current_temperature / current_humidity，
/// 缺失的项直接不渲染（不显示占位符）。
class _HomeOverviewBar extends StatelessWidget {
  const _HomeOverviewBar();

  static const Color _accent = Color(0xFF5FD3C4);

  @override
  Widget build(BuildContext context) {
    return BlocBuilder<HomeBloc, HomeState>(
      builder: (BuildContext context, HomeState state) {
        // 只允许一个家庭：主页只展示该家庭，概览条里的家庭名 /
        // 「全部」按钮不再有意义，直接隐藏，给设备网格腾出空间。
        final List<String> allowed = state.allowedHomes;
        if (allowed.length == 1 && state.availableHomes.contains(allowed.first)) {
          return const SizedBox.shrink();
        }

        final List<HomeClimateSummary> summaries = state.homeClimateSummaries;
        if (summaries.isEmpty) return const SizedBox.shrink();

        final String selected = state.effectiveHomeName;
        if (selected.isNotEmpty) {
          final HomeClimateSummary summary = summaries.firstWhere(
            (HomeClimateSummary item) => item.homeName == selected,
            orElse: () => summaries.first,
          );
          return SizedBox(
            height: 84,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
              child: _SelectedHomeSummary(
                summary: summary,
                onShowAll: () => context.read<HomeBloc>().add(const HomeSelected('')),
              ),
            ),
          );
        }

        return SizedBox(
          height: 84,
          child: ListView.separated(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
            itemCount: summaries.length,
            separatorBuilder: (BuildContext context, int index) => const SizedBox(width: 8),
            itemBuilder: (BuildContext context, int index) {
              final HomeClimateSummary summary = summaries[index];
              return _HomeSummaryCard(
                summary: summary,
                onTap: () => context.read<HomeBloc>().add(HomeSelected(summary.homeName)),
              );
            },
          ),
        );
      },
    );
  }
}

/// 未选家庭时的家庭温湿度卡（点击选中该家庭）。
class _HomeSummaryCard extends StatelessWidget {
  const _HomeSummaryCard({required this.summary, required this.onTap});

  final HomeClimateSummary summary;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    return SizedBox(
      width: 190,
      height: 68,
      child: Material(
        color: theme.colorScheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(14),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            child: Column(
              mainAxisAlignment: MainAxisAlignment.start,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Icon(Icons.home_rounded, size: 15, color: theme.colorScheme.outline),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        summary.homeName,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.labelLarge?.copyWith(fontWeight: FontWeight.w600),
                      ),
                    ),
                  ],
                ),
                if (summary.hasData) ...<Widget>[const SizedBox(height: 4), _ClimateValues(summary: summary)],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 已选家庭的摘要（更宽，右侧「全部」返回）。
class _SelectedHomeSummary extends StatelessWidget {
  const _SelectedHomeSummary({required this.summary, required this.onShowAll});

  final HomeClimateSummary summary;
  final VoidCallback onShowAll;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 14),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(14),
      ),
      child: Row(
        children: <Widget>[
          const Icon(Icons.home_rounded, size: 20, color: _HomeOverviewBar._accent),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  summary.homeName,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w700),
                ),
                if (summary.hasData) ...<Widget>[const SizedBox(height: 2), _ClimateValues(summary: summary)],
              ],
            ),
          ),
          TextButton(
            onPressed: onShowAll,
            style: TextButton.styleFrom(
              visualDensity: VisualDensity.compact,
              padding: const EdgeInsets.symmetric(horizontal: 10),
            ),
            child: const Text('全部'),
          ),
        ],
      ),
    );
  }
}

/// 温度 / 湿度数值行（任一项缺失就不渲染该项，来源设备通过长按提示）。
class _ClimateValues extends StatelessWidget {
  const _ClimateValues({required this.summary});

  final HomeClimateSummary summary;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final Widget values = Row(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.end,
      children: <Widget>[
        if (summary.temperature != null)
          Text(
            '${formatTemperature(summary.temperature)}°C',
            style: theme.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w700, color: _HomeOverviewBar._accent),
          ),
        if (summary.temperature != null && summary.humidity != null) const SizedBox(width: 8),
        if (summary.humidity != null)
          Text(
            '${summary.humidity}%',
            style: theme.textTheme.bodyMedium?.copyWith(color: theme.colorScheme.onSurfaceVariant),
          ),
      ],
    );
    final String? source = summary.sourceName;
    if (source == null) return values;
    return Tooltip(message: '数据来源：$source', child: values);
  }
}

/// 第二行：房间标签（原构想的「地区名称」行），受家庭标签筛选。
/// 仅展示含可控实体的房间，标签后缀为该房间的可控实体数量。
class _AreaBar extends StatelessWidget {
  const _AreaBar();

  @override
  Widget build(BuildContext context) {
    return BlocBuilder<HomeBloc, HomeState>(
      builder: (BuildContext context, HomeState state) {
        final List<HaArea> areas = state.visibleAreas;
        if (areas.isEmpty) return const SizedBox.shrink();
        final String current = state.effectiveAreaId;
        final bool scopedByHome = state.effectiveHomeName.isNotEmpty;
        return SizedBox(
          height: 52,
          child: ListView.separated(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
            itemCount: areas.length + 1,
            separatorBuilder: (BuildContext context, int index) => const SizedBox(width: 8),
            itemBuilder: (BuildContext context, int index) {
              if (index == 0) {
                return ChoiceChip(
                  label: const Text('全部'),
                  selected: current.isEmpty,
                  onSelected: (_) => context.read<HomeBloc>().add(const AreaSelected('')),
                );
              }
              final HaArea area = areas[index - 1];
              // 已选家庭时房间名天然不重复，用短名；否则用完整区域名区分
              final String label = scopedByHome ? area.roomName : area.name;
              return ChoiceChip(
                label: Text('$label ${state.areaCount(area.areaId)}'),
                selected: current == area.areaId,
                onSelected: (_) => context.read<HomeBloc>().add(AreaSelected(area.areaId)),
              );
            },
          ),
        );
      },
    );
  }
}

/// 连接占位视图：连接中转圈，失败给出原因与重试入口。
class _ConnectionPlaceholder extends StatelessWidget {
  const _ConnectionPlaceholder({required this.state});

  final ConnectionState state;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final bool connecting =
        state.phase == HaConnectionPhase.connecting || state.phase == HaConnectionPhase.authenticating;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            if (connecting) ...<Widget>[
              const CircularProgressIndicator(),
              const SizedBox(height: 16),
              Text('正在连接 Home Assistant…', style: theme.textTheme.bodyMedium),
            ] else ...<Widget>[
              Icon(
                state.phase == HaConnectionPhase.authFailed ? Icons.lock_rounded : Icons.cloud_off_rounded,
                size: 48,
                color: theme.colorScheme.outline,
              ),
              const SizedBox(height: 16),
              Text(
                state.message ?? (state.isRetrying ? '连接中断，正在自动重试…' : '未连接到 Home Assistant'),
                textAlign: TextAlign.center,
                style: theme.textTheme.bodyMedium,
              ),
              if (state.canRetry) ...<Widget>[
                const SizedBox(height: 16),
                FilledButton.tonal(
                  onPressed: () => context.read<ConnectionBloc>().add(const RetryConnection()),
                  child: const Text('立即重试'),
                ),
              ],
            ],
          ],
        ),
      ),
    );
  }
}

/// 快捷控件网格：按设备分组，同设备多实体合并为一张卡。
///
/// - 单实体设备：保持原卡片样式，点击即开关（灯在前、开关在后）；
/// - 多实体设备：[DeviceWidget] 合并卡，外层展示设备名 + 聚合状态 +
///   电源键（切主实体），点击卡片其余区域进入设备详情页逐实体控制。
class _ControlGrid extends StatefulWidget {
  const _ControlGrid();

  @override
  State<_ControlGrid> createState() => _ControlGridState();
}

class _ControlGridState extends State<_ControlGrid> {
  final ScrollController _scrollController = ScrollController();

  @override
  void dispose() {
    _scrollController.dispose();
    super.dispose();
  }

  /// 手动重试：连接看似在线但请求超时时，先强制重建 WebSocket；
  /// 重建成功后由页面监听自动 LoadHome。非 ready 状态按连接页逻辑重试。
  void _retryLoad(BuildContext context) {
    final ConnectionState connection = context.read<ConnectionBloc>().state;
    if (connection.isReady) {
      context.read<ConnectionBloc>().add(const Reconnect());
    } else if (connection.canRetry) {
      context.read<ConnectionBloc>().add(const RetryConnection());
    } else {
      context.read<HomeBloc>().add(const LoadHome());
    }
  }

  @override
  Widget build(BuildContext context) {
    // 连接就绪后才让插座卡片补拉 24h 历史；冷启动的缓存卡片先只画实时曲线。
    final bool isConnected = context.select<ConnectionBloc, bool>(
      (ConnectionBloc connection) => connection.state.isReady,
    );
    return BlocBuilder<HomeBloc, HomeState>(
      builder: (BuildContext context, HomeState state) {
        if (state.isLoading && state.entities.isEmpty) {
          return const Center(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[CircularProgressIndicator(), SizedBox(height: 16), Text('正在加载设备…')],
            ),
          );
        }

        // 首次加载失败：保留错误页，等待自动重试或用户手动重连。
        if (state.entities.isEmpty && state.errorMessage != null) {
          return _HomeLoadError(message: state.errorMessage!, onRetry: () => _retryLoad(context));
        }

        // 还没成功加载过：不要提前显示「没有找到实体」。
        if (!state.hasLoaded && state.entities.isEmpty) {
          return const Center(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[CircularProgressIndicator(), SizedBox(height: 16), Text('正在加载设备…')],
            ),
          );
        }

        final List<HaDeviceGroup> groups = state.deviceGroups;
        if (groups.isEmpty) {
          // 家庭白名单配了但 HA 里找不到对应家庭（.env 占位文案 / none /
          // 不存在的家庭名）：给出明确提示，等待后台下发有效家庭配置。
          if (state.isHomeUnassigned) {
            return const Center(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Icon(Icons.house_outlined, size: 48, color: Colors.grey),
                  SizedBox(height: 16),
                  Text('等待后台分配家庭'),
                  SizedBox(height: 8),
                  Padding(
                    padding: EdgeInsets.symmetric(horizontal: 32),
                    child: Text(
                      '当前未指定有效家庭，请在后台为本机分配家庭后重试',
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 12, color: Colors.grey),
                    ),
                  ),
                ],
              ),
            );
          }
          return const Center(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Icon(Icons.lightbulb_outline_rounded, size: 48, color: Colors.grey),
                SizedBox(height: 16),
                Text('没有找到实体'),
              ],
            ),
          );
        }

        final Map<String, LockSummary> locks = state.lockSummaries;
        final Map<String, WasherSummary> washers = state.washerSummaries;
        final Map<String, WaterHeaterSummary> waterHeaters = state.waterHeaterSummaries;
        final Map<String, KettleSummary> kettles = state.kettleSummaries;
        final Map<String, FanSummary> fans = state.fanSummaries;
        final Map<String, ProjectorSummary> projectors = state.projectorSummaries;
        final Map<String, FridgeSummary> fridges = state.fridgeSummaries;
        final Map<String, SocketSummary> sockets = state.socketSummaries;
        final Map<String, MultiSwitchSummary> multiSwitches = state.multiSwitchSummaries;
        final Map<String, RiceCookerSummary> riceCookers = state.riceCookerSummaries;
        final Map<String, AirFryerSummary> airFryers = state.airFryerSummaries;
        final Map<String, WaterPurifierSummary> purifiers = state.waterPurifierSummaries;
        final Map<String, RangeHoodSummary> hoods = state.rangeHoodSummaries;
        final MetricHistoryStore historyStore = Injection.get<MetricHistoryStore>();

        Widget buildCard(BuildContext context, int index) {
          final HaDeviceGroup group = groups[index];
          final String areaLabel = state.areaLabelFor(group.primary?.entityId ?? group.entities.first.entityId);

          // 全量动态卡片：所有设备统一走服务端下发的 JSON 布局渲染器。
          // 13 个专用 Summary 保留在下方作为代码兜底，但正常路径不再命中。
          final DeviceTypeDictionary ruleDict = DeviceTypeDictionary.active;
          final String? classifiedType = group.deviceId == null ? null : ruleDict.classifiedTypeOf(group.deviceId!);
          final String typeKey = classifiedType ?? '';
          final DeviceTypeRule? typeRule = ruleDict.rule(typeKey);
          // 兜底配置：服务端未下发时用一份内联默认，保证任何设备都能渲染。
          final DeviceCardConfig cardCfg = typeRule?.card ?? const DeviceCardConfig();
          final String primaryId = group.primary?.entityId ?? '';

          // sparkline 节点通过全局 provider 取历史服务（避免逐层传参）。
          JsonCardRenderer.historyServiceProvider ??= () => Injection.get<HistoryService>();
          void dispatchAction(String action, {Completer<bool>? completer}) {
            final HomeBloc bloc = context.read<HomeBloc>();
            final String trimmed = action.trim();
            void reject() {
              if (completer != null && !completer.isCompleted) {
                completer.complete(false);
              }
            }

            // kettle@action：热水瓶专用安全通道，onClick 不带实体 id。
            // 开始加热是 notify 实体 + 8 项实时参数，停止是 button 实体，
            // 这里按 KettleSummary 实时状态选择，行为与旧版 KettleWidget 完全一致；
            // 通用渲染器绝不猜测实体，避免误动作真实设备。
            if (trimmed == 'kettle@action') {
              final KettleSummary? kettle = group.deviceId == null ? null : kettles[group.deviceId!];
              if (kettle == null) return;
              if (kettle.isActive) {
                if (kettle.stopEntityId != null) {
                  bloc.add(PressEntityButton(entityId: kettle.stopEntityId!));
                }
              } else if (kettle.startEntityId != null) {
                bloc.add(PressNotifyAction(entityId: kettle.startEntityId!, message: kettle.startMessage));
              }
              return;
            }
            // wrapper@<封装id>：后台按设备类型配置的语义动作。用当前设备的封装定义
            // 在**本设备实体组**内按 feature 定位实体，翻译成现有 onClick 白名单后
            // 递归走同一套派发/校验，不新造动作通道；翻译不了就拒绝，绝不猜实体。
            if (trimmed.startsWith('wrapper@')) {
              final String wid = trimmed.substring('wrapper@'.length).trim();
              final DeviceWrapper? w = group.deviceId == null
                  ? null
                  : ruleDict.wrapperOf(group.deviceId!, wid);
              if (w == null || w.classType != 'action' || w.feature.isEmpty) {
                reject();
                return;
              }
              final String feature = w.feature.toLowerCase();
              HaEntityStateModel? target;
              for (final HaEntityStateModel e in group.entities) {
                if ((w.domain.isEmpty || e.domain == w.domain)
                    && e.entityId.toLowerCase().endsWith(feature)) {
                  target = e;
                  break;
                }
              }
              target ??= w.domain.isEmpty
                  ? null
                  : group.entities.cast<HaEntityStateModel?>().firstWhere(
                        (HaEntityStateModel? e) =>
                            e != null && e.domain == w.domain && e.entityId.toLowerCase().contains(feature),
                        orElse: () => null);
              target ??= w.domain.isEmpty
                  ? group.entities.cast<HaEntityStateModel?>().firstWhere(
                        (HaEntityStateModel? e) =>
                            e != null && e.entityId.toLowerCase().contains(feature),
                        orElse: () => null)
                  : null;
              if (target == null) {
                reject();
                return;
              }
              final String p = w.param.trim();
              String translated = '';
              if (w.op == 'toggle') {
                translated = 'toggle@${target.entityId}';
              } else if (w.op == 'turn_on' || w.op == 'turn_off') {
                // 定向开关：走 power@ 通道，App 按当前 state 判断是否已到位，
                // 已到位则不重复下发（turn_on 不会把已开的灯关掉）。
                translated = 'power@${target.entityId}:${w.op == 'turn_on' ? 'on' : 'off'}';
              } else if (w.op == 'press' || w.op == 'run') {
                translated = 'press@${target.entityId}';
              } else if (w.op == 'select_option' && p.isNotEmpty) {
                // select 实体切选项（如投影仪 HDMI 1 / 媒体中心）：翻译成卡片已有的
                // selectOption@<实体>:<选项> 通道，bloc 会校验选项必须在 options 里。
                translated = 'selectOption@${target.entityId}:$p';
              } else if (w.op == 'notify' && p.isNotEmpty) {
                // notify 实体（如坚果投影「打开应用」）：参数按 HA 集成约定是 YAML
                // 列表串，填裸值也自动包一层 []，与卡片 notify@ 通道一致。
                final String msg = p.startsWith('[') ? p : '[$p]';
                translated = 'notify@${target.entityId}:$msg';
              } else if (w.op == 'set_temperature' && p.isNotEmpty) {
                // 空调/热水器都是「目标温度 ±」，但底层通道不同：按命中实体自动选，
                // 避免热水器被送到 climateTemp@（只对 climate 生效）而无效。
                translated = target.isWaterHeater
                    ? 'waterHeaterTemp@${target.entityId}:$p'
                    : 'climateTemp@${target.entityId}:$p';
              } else if (w.op == 'set_percentage' && p.isNotEmpty) {
                translated = 'number@${target.entityId}:$p';
              } else if (w.op == 'fan_percentage') {
                // 风扇档位：绝对百分比（33/66/100），与卡片 fan@<id>:<percent> 一致。
                // 参数必须是 0-100 的整数，非法值不下发、不猜。
                final int? percent = int.tryParse(p.trim());
                if (percent != null && percent >= 0 && percent <= 100) {
                  translated = 'fan@${target.entityId}:$percent';
                }
              } else if (w.op == 'light_brightness') {
                // 灯亮度档位：绝对百分比（如一档 15 / 二档 30），与卡片
                // brightness@<id>:<percent> 一致。只对支持调光的 light 实体下发，
                // 非法值/不支持调光的灯不下发、不猜。
                final int? percent = int.tryParse(p.trim());
                if (percent != null && percent >= 0 && percent <= 100
                    && target.supportsBrightness) {
                  translated = 'brightness@${target.entityId}:$percent';
                }
              } else if (w.op == 'fan_oscillate') {
                // 摆风：参数留空=按当前 oscillating 取反；on/off 直接设定，其它值拒绝。
                final String osc = p.toLowerCase();
                if (osc.isEmpty || osc == 'on' || osc == 'off') {
                  translated = osc.isEmpty
                      ? 'fanOscillate@${target.entityId}'
                      : 'fanOscillate@${target.entityId}:$osc';
                }
              }
              if (translated.isEmpty) {
                reject();
                return;
              }
              dispatchAction(translated, completer: completer);
              return;
            }
            // toggle@<entityId>：控制指定实体（多路开关的每路大按钮）。
            if (trimmed.startsWith('toggle@')) {
              final String target = trimmed.substring('toggle@'.length).trim();
              if (target.isNotEmpty) bloc.add(ToggleEntity(entityId: target));
              return;
            }
            // power@<entityId>:on|off：定向开关（封装 turn_on/turn_off 翻译用）。
            // 复用 ToggleEntity 的乐观更新/校验/上报：读当前 state，已到位则不重复
            // 下发（turn_on 不会把已开的灯关掉；turn_off 不会把已关的灯打开）。
            if (trimmed.startsWith('power@')) {
              final String rest = trimmed.substring('power@'.length).trim();
              final int sep = rest.lastIndexOf(':');
              final String target = sep > 0 ? rest.substring(0, sep).trim() : '';
              final bool wantOn = rest.substring(sep + 1).trim().toLowerCase() == 'on';
              final HaEntityStateModel? cur = state.entities[target];
              if (target.isEmpty || sep <= 0) {
                reject();
                return;
              }
              if (cur != null && cur.isOn == wantOn) return; // 已到位，幂等
              bloc.add(ToggleEntity(entityId: target));
              return;
            }
            // press@<entityId>：按指定实体按钮。
            if (trimmed.startsWith('press@')) {
              final String target = trimmed.substring('press@'.length).trim();
              if (target.isNotEmpty) bloc.add(PressEntityButton(entityId: target));
              return;
            }
            // selectOption@<entityId>[:<option>]：把 select 实体切到指定选项；
            // 不带 option 时在 options 里循环到下一项（单个大按钮切换用）。
            // 实体 id 里不会有冒号，按第一个冒号拆分，选项本身可含冒号
            // （如假日模式的 23:00-06:00）。只对 domain=select 下发，
            // 指定选项时必须在 options 列表里，避免误动作；bloc 做校验与乐观更新。
            if (trimmed.startsWith('selectOption@')) {
              final ({String entityId, String? option})? parsed =
                  parseSelectOptionAction(trimmed);
              if (parsed == null) {
                reject();
                return;
              }
              final HaEntityStateModel? selectEntity = state.entities[parsed.entityId];
              if (selectEntity == null ||
                  selectEntity.domain != 'select' ||
                  selectEntity.options.isEmpty) {
                reject();
                return;
              }
              final String option;
              if (parsed.option != null) {
                option = parsed.option!;
                if (!selectEntity.options.contains(option)) {
                  reject();
                  return;
                }
              } else {
                // 不带选项：在 options 里循环到下一项（单个大按钮切换用）。
                final List<String> options = selectEntity.options;
                final int idx = options.indexOf(selectEntity.state);
                option = options[(idx + 1) % options.length];
              }
              bloc.add(SelectEntityOption(
                entityId: parsed.entityId,
                option: option,
              ));
              return;
            }
            // notify@<entityId>:<message>：触发 notify 域动作实体（开始烹饪/加热）。
            // 与 press@ 分开：notify 实体必须按集成约定带 YAML 列表参数，press@ 只认 button。
            // message 在渲染阶段已 resolve，可直接用占位符拼动态参数（如电饭煲 menu_id）。
            if (trimmed.startsWith('notify@')) {
              final ({String entityId, String message})? parsed =
                  parseNotifyAction(trimmed);
              final HaEntityStateModel? notifyEntity = parsed == null
                  ? null
                  : state.entities[parsed.entityId];
              if (parsed == null ||
                  notifyEntity == null ||
                  notifyEntity.domain != 'notify') {
                reject();
                return;
              }
              bloc.add(PressNotifyAction(
                entityId: parsed.entityId,
                message: parsed.message,
              ));
              return;
            }
            // draftOption@<entityId>[:<option>]：只把选项写入本地暂存，不下发 HA。
            // 用于「选模式 → 点开始才真正下发」的两段式交互（如空气炸锅菜谱：
            // select_option 一旦下发设备立即启动，所以选择阶段绝不能碰设备）。
            if (trimmed.startsWith('draftOption@')) {
              final ({String entityId, String? option})? parsed =
                  parseDraftOptionAction(trimmed);
              if (parsed == null) {
                reject();
                return;
              }
              final HaEntityStateModel? selectEntity = state.entities[parsed.entityId];
              if (selectEntity == null || selectEntity.domain != 'select') {
                reject();
                return;
              }
              final String draftStore = CardDraftStore.instance.read(parsed.entityId);
              if (parsed.option != null) {
                // 带选项：直接暂存，不下发。
                if (!selectEntity.options.contains(parsed.option)) {
                  reject();
                  return;
                }
                CardDraftStore.instance.write(parsed.entityId, parsed.option!);
                return;
              }
              // 不带选项：弹底部面板列出真实 options，选中写入暂存。
              // 当前已暂存项打勾，再点一次可清除（恢复「未选」）。
              showModalBottomSheet<String>(
                context: context,
                isScrollControlled: true,
                builder: (BuildContext sheetContext) {
                  final List<String> options = selectEntity.options;
                  return SafeArea(
                    child: ConstrainedBox(
                      constraints: BoxConstraints(
                        maxHeight: MediaQuery.of(sheetContext).size.height * 0.7,
                      ),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Padding(
                            padding: const EdgeInsets.fromLTRB(20, 16, 20, 8),
                            child: Row(
                              children: <Widget>[
                                const Icon(Icons.restaurant_menu_rounded, size: 20),
                                const SizedBox(width: 8),
                                Text(
                                  '选择${selectEntity.displayName}（暂存，点开始才生效）',
                                  style: Theme.of(sheetContext).textTheme.titleMedium
                                      ?.copyWith(fontWeight: FontWeight.w700),
                                ),
                              ],
                            ),
                          ),
                          const Divider(height: 1),
                          Flexible(
                            child: ListView.builder(
                              shrinkWrap: true,
                              itemCount: options.length,
                              itemBuilder: (BuildContext _, int i) {
                                final String option = options[i];
                                final bool selected = option == draftStore;
                                return ListTile(
                                  title: Text(option),
                                  trailing: selected
                                      ? const Icon(Icons.check_rounded, color: Color(0xFFFF8A65))
                                      : null,
                                  onTap: () => Navigator.of(sheetContext).pop(option),
                                );
                              },
                            ),
                          ),
                          if (draftStore.isNotEmpty)
                            ListTile(
                              leading: const Icon(Icons.clear_rounded, color: Color(0xFFF87171)),
                              title: const Text('清除暂存'),
                              onTap: () => Navigator.of(sheetContext).pop(''),
                            ),
                        ],
                      ),
                    ),
                  );
                },
              ).then((String? chosen) {
                if (chosen == null) return; // 取消
                CardDraftStore.instance.write(parsed.entityId, chosen);
              });
              return;
            }
            // draftCycle@<entityId>[:<delta>]：原地循环暂存选项，不下发 HA。
            // 当前值优先取暂存，无暂存时以设备 state 为基准；到两端环绕。
            // 用于卡片内的 −/+ 按钮和「点一下切下一项」的 chip，替代弹层选择。
            if (trimmed.startsWith('draftCycle@')) {
              final ({String entityId, int delta})? parsed =
                  parseDraftCycleAction(trimmed);
              final HaEntityStateModel? selectEntity = parsed == null
                  ? null
                  : state.entities[parsed.entityId];
              if (parsed == null ||
                  selectEntity == null ||
                  selectEntity.domain != 'select' ||
                  selectEntity.options.isEmpty) {
                reject();
                return;
              }
              final List<String> options = selectEntity.options;
              final String stored = CardDraftStore.instance.read(parsed.entityId);
              final String current = stored.isEmpty ? selectEntity.state : stored;
              int index = options.indexOf(current);
              // 当前值不在选项表里：+1 从第一项开始，-1 从最后一项倒回。
              if (index < 0) index = parsed.delta > 0 ? -1 : 0;
              final int next = ((index + parsed.delta) % options.length +
                      options.length) %
                  options.length;
              CardDraftStore.instance.write(parsed.entityId, options[next]);
              return;
            }
            // commitDraft@<entity>[:<entity>...]：点开始烹饪时一次性提交暂存。
            // select 实体：有暂存用暂存，无暂存用设备当前值，依次下发 select.select_option；
            // button 实体：依次 press。只有这一步才真正碰设备。
            if (trimmed.startsWith('commitDraft@')) {
              final List<String>? ids = parseCommitDraftAction(trimmed);
              if (ids == null) {
                reject();
                return;
              }
              final List<String> selectIds = <String>[];
              final List<String> buttonIds = <String>[];
              for (final String id in ids) {
                final HaEntityStateModel? entity = state.entities[id];
                if (entity == null) {
                  reject();
                  return;
                }
                if (entity.domain == 'select') {
                  selectIds.add(id);
                } else if (entity.domain == 'button') {
                  buttonIds.add(id);
                } else {
                  reject();
                  return;
                }
              }
              // 依次下发所有 select：有暂存用暂存，没暂存就用设备当前值，
              // 与卡片上「没选就显示当前值」的语义保持一致。
              for (final String id in selectIds) {
                final HaEntityStateModel entity = state.entities[id]!;
                final String stored = CardDraftStore.instance.read(id);
                final String option = stored.isNotEmpty &&
                        entity.options.contains(stored)
                    ? stored
                    : (entity.options.contains(entity.state) ? entity.state : '');
                if (option.isEmpty) continue;
                bloc.add(SelectEntityOption(entityId: id, option: option));
              }
              for (final String id in buttonIds) {
                bloc.add(PressEntityButton(entityId: id));
              }
              // 提交后清空暂存，避免下次开始误用上一次的菜谱。
              for (final String id in selectIds) {
                CardDraftStore.instance.clear(id);
              }
              return;
            }
            // brightness@<entityId>:<percent>：卡片亮度条松手时下发。
            // 只对明确写了支持调光的实体发指令，避免误伤纯开关灯。
            if (trimmed.startsWith('brightness@')) {
              final String rest = trimmed.substring('brightness@'.length).trim();
              final int sep = rest.lastIndexOf(':');
              if (sep <= 0) {
                reject();
                return;
              }
              final String target = rest.substring(0, sep).trim();
              final int? percent = int.tryParse(rest.substring(sep + 1).trim());
              final HaEntityStateModel? lightEntity = state.entities[target];
              if (target.isEmpty || percent == null || (lightEntity != null && !lightEntity.supportsBrightness)) {
                reject();
                return;
              }
              bloc.add(SetLightBrightness(entityId: target, percent: percent, completer: completer));
              return;
            }
            // fan@<entityId>:<percent>：风扇风速条松手时下发。
            // 与 brightness@ 对称：只对明确写了 fan 实体下发，bloc 内部
            // 还会再校验 isFan 并 clamp 0-100，不会误伤灯/开关。
            if (trimmed.startsWith('fan@')) {
              final String rest = trimmed.substring('fan@'.length).trim();
              final int sep = rest.lastIndexOf(':');
              if (sep <= 0) {
                reject();
                return;
              }
              final String target = rest.substring(0, sep).trim();
              final int? percent = int.tryParse(rest.substring(sep + 1).trim());
              final HaEntityStateModel? fanEntity = state.entities[target];
              if (target.isEmpty || percent == null || (fanEntity != null && !fanEntity.isFan)) {
                reject();
                return;
              }
              bloc.add(SetFanPercentage(entityId: target, percentage: percent, completer: completer));
              return;
            }
            // fanOscillate@<entityId>[:<on|off>]：风扇左右摆风。
            // 不带参数时按当前 oscillating 取反，带参数则直接设定；只对 fan 实体下发。
            if (trimmed.startsWith('fanOscillate@')) {
              final ({String entityId, bool? oscillating})? parsed =
                  parseFanOscillateAction(trimmed);
              if (parsed == null) {
                reject();
                return;
              }
              final HaEntityStateModel? fanEntity = state.entities[parsed.entityId];
              if (fanEntity == null || !fanEntity.isFan) {
                reject();
                return;
              }
              bloc.add(SetFanOscillating(
                entityId: parsed.entityId,
                oscillating: parsed.oscillating ?? !fanEntity.isOscillating,
              ));
              return;
            }
            // fanMode@<entityId>[:<mode>]：风扇预设模式（直吹风 / 睡眠风）。
            // 不带 mode 在 preset_modes 里循环下一个；带 mode 由 bloc 校验。
            if (trimmed.startsWith('fanMode@')) {
              final ({String entityId, String? mode})? parsed =
                  parseFanModeAction(trimmed);
              if (parsed == null) {
                reject();
                return;
              }
              final HaEntityStateModel? fanEntity = state.entities[parsed.entityId];
              if (fanEntity == null ||
                  !fanEntity.isFan ||
                  fanEntity.presetModes.isEmpty) {
                reject();
                return;
              }
              final String mode;
              if (parsed.mode != null) {
                mode = parsed.mode!;
              } else {
                final List<String> modes = fanEntity.presetModes;
                final int idx = modes.indexOf(fanEntity.presetMode ?? '');
                mode = modes[(idx + 1) % modes.length];
              }
              bloc.add(SetFanPresetMode(entityId: parsed.entityId, mode: mode));
              return;
            }
            // climateTemp@<entityId>:<delta>：空调目标温度 ±（delta 如 -0.5 / +0.5）。
            // 只对明确写了 climate 实体下发；bloc 内部会 clamp 到 min/max 并按 step 对齐。
            if (trimmed.startsWith('climateTemp@')) {
              final String rest = trimmed.substring('climateTemp@'.length).trim();
              final int sep = rest.lastIndexOf(':');
              if (sep <= 0) {
                reject();
                return;
              }
              final String target = rest.substring(0, sep).trim();
              final double? delta = double.tryParse(rest.substring(sep + 1).trim());
              final HaEntityStateModel? ac = state.entities[target];
              if (target.isEmpty || delta == null || ac == null || !ac.isClimate) {
                reject();
                return;
              }
              final double base = ac.targetTemperature ?? ac.minTargetTemperature;
              bloc.add(SetClimateTemperature(entityId: target, temperature: base + delta));
              return;
            }
            // waterHeaterTemp@<entityId>:<delta>：热水器目标温度 ±（delta 如 +1 / -1）。
            // 只对明确写了 water_heater 实体下发；bloc 内部按 target_temp_step
            // 对齐并 clamp 到 min_temp/max_temp，不会误伤其它实体。
            if (trimmed.startsWith('waterHeaterTemp@')) {
              final ({String entityId, double delta})? parsed =
                  parseWaterHeaterTempAction(trimmed);
              if (parsed == null) {
                reject();
                return;
              }
              final HaEntityStateModel? heater = state.entities[parsed.entityId];
              if (heater == null || !heater.isWaterHeater) {
                reject();
                return;
              }
              final double base = heater.targetTemperature ?? heater.minTargetTemperature;
              bloc.add(SetWaterHeaterTemperature(
                entityId: parsed.entityId,
                temperature: base + parsed.delta,
              ));
              return;
            }
            // number@<entityId>:<delta>：number 实体数值 ±（如空气炸锅温度/时间）。
            // 只对 number 实体下发；按实体 min/max/step 对齐并钳制，避免设出范围。
            if (trimmed.startsWith('number@')) {
              final ({String entityId, double delta})? parsed =
                  parseNumberAction(trimmed);
              if (parsed == null) {
                reject();
                return;
              }
              final HaEntityStateModel? numEntity = state.entities[parsed.entityId];
              if (numEntity == null || numEntity.domain != 'number') {
                reject();
                return;
              }
              final double current = double.tryParse(numEntity.state) ?? 0;
              final double value = numberStepTarget(
                current: current,
                delta: parsed.delta,
                min: numEntity.attributes['min'],
                max: numEntity.attributes['max'],
                step: numEntity.attributes['step'],
              );
              bloc.add(SetNumberEntityValue(
                entityId: parsed.entityId,
                value: value,
              ));
              return;
            }
            // media@<entityId>:<command>[:<value>]：media_player 电源/播放/音量/静音。
            // 与 toggle@ 分开：media_player 不在 switchableDomains 里，
            // 必须走专用通道下发 HA media_player 域服务（turn_on / volume_set 等）。
            if (trimmed.startsWith('media@')) {
              final ({String entityId, String command, double? value})? parsed =
                  parseMediaAction(trimmed);
              if (parsed == null) {
                reject();
                return;
              }
              // 音量步进：把 volume_step:<delta> 归一成 volume:<delta>，
              // 让 resolveMediaAction 只需处理一种写法（归一化必须在校验前）。
              String command = parsed.command;
              double? value = parsed.value;
              if (command == 'volume_step' && value != null) {
                command = 'volume:${value > 0 ? '+' : ''}$value';
                value = null;
              }
              final HaEntityStateModel? mediaEntity = state.entities[parsed.entityId];
              if (mediaEntity == null ||
                  !mediaEntity.isMediaPlayer ||
                  resolveMediaAction(command, mediaEntity) == null) {
                reject();
                return;
              }
              bloc.add(MediaPlayerCommand(
                entityId: parsed.entityId,
                command: command,
                value: value,
              ));
              return;
            }
            // virtcmd@<machineId>:<cmd>[:<json-args>]：自有设备（TV端）虚拟卡片命令。
            // 虚拟实体不是 HA 设备，不能走 HA WS；服务端按通信账号把 cmd 帧中继给
            // 在线 TV 端。machineId 由占位符 {attr.machine_id} 在渲染期填入，卡片
            // JSON 不写死设备 id。命令名在服务端严格白名单校验。
            if (trimmed.startsWith('virtcmd@')) {
              final String rest = trimmed.substring('virtcmd@'.length).trim();
              final List<String> parts = rest.split(':');
              final String target = parts.isNotEmpty ? parts[0].trim() : '';
              final String cmd = parts.length > 1 ? parts[1].trim() : '';
              if (target.isEmpty || cmd.isEmpty) {
                reject();
                return;
              }
              Map<String, dynamic>? cmdArgs;
              if (parts.length > 2) {
                try {
                  final dynamic decoded = jsonDecode(parts.sublist(2).join(':'));
                  if (decoded is Map) {
                    cmdArgs = Map<String, dynamic>.from(decoded);
                  }
                } catch (_) {
                  reject();
                  return;
                }
              }
              unawaited(
                Injection.get<ServerApiClient>()
                    .sendVirtualCommand(
                      machineId: target,
                      command: cmd,
                      args: cmdArgs,
                    )
                    .then((_) {
                  if (completer != null && !completer.isCompleted) {
                    completer.complete(true);
                  }
                }).catchError((Object _) {
                  if (completer != null && !completer.isCompleted) {
                    completer.complete(false);
                  }
                }),
              );
              return;
            }
            // climateMode@<entityId>：在 hvac_modes（去掉 off）里循环到下一个模式。
            // 关机时点模式会切到列表第一个（如制冷），与米家「点模式即开机」一致。
            if (trimmed.startsWith('climateMode@')) {
              final String target = trimmed.substring('climateMode@'.length).trim();
              final HaEntityStateModel? ac = state.entities[target];
              if (target.isEmpty || ac == null || !ac.isClimate) {
                reject();
                return;
              }
              final List<String> modes = ac.hvacModes.where((String m) => m != 'off').toList();
              if (modes.isEmpty) {
                reject();
                return;
              }
              final int idx = modes.indexOf(ac.hvacMode);
              bloc.add(SetClimateHvacMode(entityId: target, mode: modes[(idx + 1) % modes.length]));
              return;
            }
            // climateFan@<entityId>[:<delta>]：空调风速。
            // 不带 delta：在 fan_modes 里循环下一档（兼容旧「风速」chip）。
            // 带 delta（+1/-1）：按索引步进并钳制在两端，供 −/+ 步进按钮使用——
            // 到「自动」再按 −、到「最大」再按 + 都停在当前档，不回绕。
            // 档位列表始终取实体上报的 fan_modes，不硬编码档位。
            if (trimmed.startsWith('climateFan@')) {
              final String rest = trimmed.substring('climateFan@'.length).trim();
              final int sep = rest.lastIndexOf(':');
              // 实体 id 里不会有冒号；有冒号就按 <实体>:<delta> 解析。
              final String target = sep > 0 ? rest.substring(0, sep).trim() : rest;
              final int? delta = sep > 0 ? int.tryParse(rest.substring(sep + 1).trim()) : null;
              if (sep > 0 && delta == null) {
                reject();
                return;
              }
              final HaEntityStateModel? ac = state.entities[target];
              if (target.isEmpty || ac == null || !ac.isClimate) {
                reject();
                return;
              }
              final String? mode = climateFanStepTarget(
                ac.fanModes,
                ac.fanMode ?? '',
                delta: delta,
              );
              if (mode == null) {
                reject();
                return;
              }
              bloc.add(SetClimateFanMode(entityId: target, mode: mode));
              return;
            }
            final String kind = trimmed.split('(').first.trim();
            switch (kind) {
              case 'toggle':
              case 'turn_on':
              case 'turn_off':
                if (primaryId.isNotEmpty) bloc.add(ToggleEntity(entityId: primaryId));
                break;
              case 'press':
                if (primaryId.isNotEmpty) bloc.add(PressEntityButton(entityId: primaryId));
                break;
              case 'notify':
                if (primaryId.isNotEmpty) {
                  bloc.add(PressNotifyAction(entityId: primaryId, message: trimmed));
                }
                break;
              default:
                // 带参动作（set_temperature / select_option / brightness 等）
                // 走详情页由专用面板处理。
                _openDeviceDetail(context, group);
            }
          }

          // 滑条需要「是否真的下发成功」来回滚乐观预览：断线时 bloc 会
          // 把 completer 置为 false，滑条就不会停在用户拖过的位置。
          Future<bool> dispatchActionWithResult(String action) async {
            final String trimmed = action.trim();
            if (!trimmed.startsWith('brightness@') && !trimmed.startsWith('fan@')) {
              dispatchAction(action);
              return true;
            }
            final Completer<bool> completer = Completer<bool>();
            dispatchAction(action, completer: completer);
            return completer.future;
          }

          return JsonCardRenderer(
            group: group,
            card: cardCfg,
            typeKey: typeKey,
            areaLabel: areaLabel,
            showAreaInTitle: state.selectedAreaId.isEmpty,
            isToggling: primaryId.isNotEmpty && state.togglingIds.contains(primaryId),
            interactionsEnabled: isConnected,
            onAction: dispatchAction,
            onActionResult: dispatchActionWithResult,
            onOpenDetail: () => _openDeviceDetail(context, group),
          );

          // 门锁：上锁状态 + 电池电量 + 电量更新时间（无快捷开关按钮）
          // ignore: dead_code
          final LockSummary? lock = group.deviceId == null ? null : locks[group.deviceId];
          if (lock != null) {
            return LockWidget(
              summary: lock,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 双开开关：两路按键状态
          final MultiSwitchSummary? multiSwitch = group.deviceId == null ? null : multiSwitches[group.deviceId];
          if (multiSwitch != null) {
            return MultiSwitchWidget(
              summary: multiSwitch,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              togglingIds: state.togglingIds,
              onToggleGang: (String entityId) => context.read<HomeBloc>().add(ToggleEntity(entityId: entityId)),
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 智能插座：开关 + 当前功率 + 累计电量
          final SocketSummary? socket = group.deviceId == null ? null : sockets[group.deviceId];
          if (socket != null) {
            final String? powerEntityId = socket.stats.acPowerEntityId ?? socket.stats.currentEntityId;
            return SocketWidget(
              summary: socket,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              isToggling: state.togglingIds.contains(socket.powerEntityId),
              history: historyStore.watch(socket.deviceId, Metric.power),
              historyService: Injection.get<HistoryService>(),
              deviceId: socket.deviceId,
              powerSource: powerEntityId == null ? null : MetricSource(powerEntityId),
              isConnected: isConnected,
              onToggle: () => context.read<HomeBloc>().add(ToggleEntity(entityId: socket.powerEntityId)),
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 油烟机：电源 / 风量 / 灯光 / 延时
          final RangeHoodSummary? hood = group.deviceId == null ? null : hoods[group.deviceId];
          if (hood != null) {
            return RangeHoodWidget(
              summary: hood,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              isToggling: state.togglingIds.contains(hood.powerEntityId),
              onToggle: hood.powerEntityId == null
                  ? () {}
                  : () => context.read<HomeBloc>().add(ToggleEntity(entityId: hood.powerEntityId!)),
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 净水器：TDS / 水温 / 滤芯
          final WaterPurifierSummary? purifier = group.deviceId == null ? null : purifiers[group.deviceId];
          if (purifier != null) {
            return WaterPurifierWidget(
              summary: purifier,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 电饭煲：状态 / 剩余时长 + 开始/停止
          final RiceCookerSummary? riceCooker = group.deviceId == null ? null : riceCookers[group.deviceId];
          if (riceCooker != null) {
            return RiceCookerWidget(
              summary: riceCooker,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              onStart: riceCooker.startEntityId == null
                  ? null
                  : () => context.read<HomeBloc>().add(
                      PressNotifyAction(entityId: riceCooker.startEntityId!, message: riceCooker.startMessage),
                    ),
              onStop: riceCooker.stopEntityId == null
                  ? null
                  : () => context.read<HomeBloc>().add(PressEntityButton(entityId: riceCooker.stopEntityId!)),
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 空气炸锅：模式 / 温度 / 时间 + 开始/停止
          final AirFryerSummary? airFryer = group.deviceId == null ? null : airFryers[group.deviceId];
          if (airFryer != null) {
            return AirFryerWidget(
              summary: airFryer,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              onStart: airFryer.startEntityId == null
                  ? null
                  : () => context.read<HomeBloc>().add(PressEntityButton(entityId: airFryer.startEntityId!)),
              onStop: airFryer.stopEntityId == null
                  ? null
                  : () => context.read<HomeBloc>().add(PressEntityButton(entityId: airFryer.stopEntityId!)),
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 冰箱：三舱温度 + 模式
          final FridgeSummary? fridge = group.deviceId == null ? null : fridges[group.deviceId];
          if (fridge != null) {
            return FridgeWidget(
              summary: fridge,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 风扇：模式 / 档位 / 摆风 + 电源
          final FanSummary? fan = group.deviceId == null ? null : fans[group.deviceId];
          if (fan != null && group.primary?.isFan == true) {
            return FanWidget(
              summary: fan,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              isToggling: state.togglingIds.contains(fan.entity.entityId),
              onToggle: () => context.read<HomeBloc>().add(ToggleEntity(entityId: fan.entity.entityId)),
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 风扇灯组合：同一设备同时有灯 + 风扇
          final HaEntityStateModel? comboPrimary = group.primary;
          if (fan != null && comboPrimary != null && comboPrimary.isLight) {
            final String toggleId = fan.masterSwitchEntityId ?? comboPrimary.entityId;
            final String lightId = comboPrimary.entityId;
            final String fanId = fan.entity.entityId;
            return FanLightWidget(
              light: comboPrimary,
              fan: fan,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              isTogglingMaster: state.togglingIds.contains(toggleId),
              onToggleMaster: () => context.read<HomeBloc>().add(ToggleEntity(entityId: toggleId)),
              isTogglingLight: state.togglingIds.contains(lightId),
              onToggleLight: () => context.read<HomeBloc>().add(ToggleEntity(entityId: lightId)),
              isTogglingFan: state.togglingIds.contains(fanId),
              onToggleFan: () => context.read<HomeBloc>().add(ToggleEntity(entityId: fanId)),
              // 仅当灯真正支持调光时才挂亮度回调，避免向指示灯 / 纯开关灯
              // 误发调光指令。
              onBrightnessChanged: comboPrimary.supportsBrightness
                  ? (int percent) =>
                        context.read<HomeBloc>().add(SetLightBrightness(entityId: lightId, percent: percent))
                  : null,
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 投影仪：开关机 / 当前应用 / 音量和亮度
          final ProjectorSummary? projector = group.deviceId == null ? null : projectors[group.deviceId];
          if (projector != null) {
            final String? powerId = projector.isOn ? projector.powerOffEntityId : projector.powerOnEntityId;
            final bool powerAvailable = projector.isOn ? projector.powerOffAvailable : projector.powerOnAvailable;
            return ProjectorWidget(
              summary: projector,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              isBusy: powerId != null && state.togglingIds.contains(powerId),
              onPower: powerId == null || !powerAvailable
                  ? () {}
                  : () => context.read<HomeBloc>().add(PressEntityButton(entityId: powerId)),
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 电热水瓶：当前水温 + 状态 + 模式 + 开始/停止
          final KettleSummary? kettle = group.deviceId == null ? null : kettles[group.deviceId];
          if (kettle != null) {
            return KettleWidget(
              summary: kettle,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              onStart: kettle.startEntityId == null
                  ? null
                  : () => context.read<HomeBloc>().add(
                      PressNotifyAction(entityId: kettle.startEntityId!, message: kettle.startMessage),
                    ),
              onStop: kettle.stopEntityId == null
                  ? null
                  : () => context.read<HomeBloc>().add(PressEntityButton(entityId: kettle.stopEntityId!)),
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }
          // 热水器：状态 / 当前水温 + 目标温度加减
          final WaterHeaterSummary? waterHeater = group.deviceId == null ? null : waterHeaters[group.deviceId];
          if (waterHeater != null) {
            final String entityId = waterHeater.entity.entityId;
            final String? preheatId = waterHeater.preheatEntityId;
            final double step = waterHeater.targetStep;
            void adjust(int direction) {
              final double base = waterHeater.targetTemperature ?? waterHeater.minTemperature;
              context.read<HomeBloc>().add(
                SetWaterHeaterTemperature(entityId: entityId, temperature: base + direction * step),
              );
            }

            return WaterHeaterWidget(
              entity: waterHeater.entity,
              statusLabel: waterHeater.statusLabel,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              isToggling: state.togglingIds.contains(entityId),
              onToggle: () => context.read<HomeBloc>().add(ToggleEntity(entityId: entityId)),
              onIncrease: () => adjust(1),
              onDecrease: () => adjust(-1),
              preheatAvailable: preheatId != null,
              preheatOn: waterHeater.preheatOn,
              isPreheating: preheatId != null && state.togglingIds.contains(preheatId),
              onPreheatToggle: preheatId == null
                  ? null
                  : () => context.read<HomeBloc>().add(ToggleEntity(entityId: preheatId)),
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 洗衣机：状态 / 剩余时间 / 累计统计 + 真正的电源开关
          final WasherSummary? washer = group.deviceId == null ? null : washers[group.deviceId];
          if (washer != null) {
            final String powerId = washer.powerEntityId ?? group.primary?.entityId ?? group.entities.first.entityId;
            return WasherWidget(
              summary: washer,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
              isToggling: state.togglingIds.contains(powerId),
              onToggle: () => context.read<HomeBloc>().add(ToggleEntity(entityId: powerId)),
              onOpenDetail: () => _openDeviceDetail(context, group),
            );
          }

          // 含空调的设备：直接用温度卡（可进详情控制其余实体）
          final HaEntityStateModel? climate = group.climate;
          if (climate != null) {
            final bool toggling = state.togglingIds.contains(climate.entityId);
            final double step = climate.targetTempStep;
            void adjust(int direction) {
              final double base = climate.targetTemperature ?? climate.minTargetTemperature;
              context.read<HomeBloc>().add(
                SetClimateTemperature(entityId: climate.entityId, temperature: base + direction * step),
              );
            }

            return ClimateWidget(
              entity: climate,
              isToggling: toggling,
              areaLabel: state.areaLabelFor(climate.entityId),
              showAreaInTitle: state.selectedAreaId.isEmpty,
              powerWatts: group.deviceId == null
                  ? null
                  : (state.powerStats[group.deviceId]?.acPowerWatts ?? state.powerStats[group.deviceId]?.currentWatts),
              onToggle: () => context.read<HomeBloc>().add(ToggleEntity(entityId: climate.entityId)),
              onIncrease: () => adjust(1),
              onDecrease: () => adjust(-1),
              onOpenDetail: group.deviceId == null ? null : () => _openDeviceDetail(context, group),
            );
          }

          // 单实体设备：可开关 → 点击即开关；数据 / 动作 / 不可用 → 静态展示
          if (!group.isMerged) {
            final HaEntityStateModel entity = group.primary ?? group.entities.first;
            if (!entity.isSwitchable) {
              return ValueWidget(entity: entity, areaLabel: areaLabel, showAreaInTitle: state.selectedAreaId.isEmpty);
            }
            final bool toggling = state.togglingIds.contains(entity.entityId);
            void onTap() => context.read<HomeBloc>().add(ToggleEntity(entityId: entity.entityId));
            if (entity.domain == 'light') {
              // 仅当灯真正支持调光时挂亮度回调：指示灯 / 纯开关灯不渲染滑条，
              // 也不应收到调光指令。
              final bool dimmable = entity.supportsBrightness;
              return LightWidget(
                entity: entity,
                isToggling: toggling,
                onToggle: onTap,
                areaLabel: areaLabel,
                showAreaInTitle: state.selectedAreaId.isEmpty,
                onBrightnessChanged: dimmable
                    ? (int percent) =>
                          context.read<HomeBloc>().add(SetLightBrightness(entityId: entity.entityId, percent: percent))
                    : null,
              );
            }
            return ButtonWidget(
              entity: entity,
              isToggling: toggling,
              onToggle: onTap,
              areaLabel: areaLabel,
              showAreaInTitle: state.selectedAreaId.isEmpty,
            );
          }

          // 多实体设备：电源键切主实体（若有），点卡片进详情页
          final HaEntityStateModel? primary = group.primary;
          return DeviceWidget(
            group: group,
            isToggling: primary != null && group.isTogglingIn(state.togglingIds),
            areaLabel: areaLabel,
            showAreaInTitle: state.selectedAreaId.isEmpty,
            onTogglePrimary: () {
              if (primary != null) {
                context.read<HomeBloc>().add(ToggleEntity(entityId: primary.entityId));
              }
            },
            onOpenDetail: () => _openDeviceDetail(context, group),
            onBrightnessChanged: primary != null && primary.isLight && primary.supportsBrightness
                ? (int percent) =>
                      context.read<HomeBloc>().add(SetLightBrightness(entityId: primary.entityId, percent: percent))
                : null,
          );
        }

        // 跨格 + 长按编辑态拖拽网格：取代原 150ms ReorderableBuilder。
        // span 来自该设备类型的 card.span（admin 后台可配）；长按 500ms
        // 进入编辑态（卡片抖动浮起）才可拖动，解决误触/拖不到的痛点。
        final DeviceTypeDictionary spanDict = DeviceTypeDictionary.active;
        // 列数/行高由设计画布决定，与屏幕像素无关：整屏缩放交给 UiScaleScope，
        // 这里只保证「横屏 4 列、竖屏 2 列」的内容比例在任何分辨率下不变。
        final Size logicalSize = MediaQuery.sizeOf(context);
        final bool portrait = HomeDesign.isPortrait(logicalSize);
        final int columns = portrait ? HomeDesign.portraitColumns : HomeDesign.landscapeColumns;
        final double cellExtent = portrait ? HomeDesign.portraitCellExtent : HomeDesign.landscapeCellExtent;

        return SpanReorderableGrid<HaDeviceGroup>(
          items: groups,
          keyOf: (HaDeviceGroup g) => g.orderKey,
          spanOf: (HaDeviceGroup g) {
            if (_debugGridPlaceholder) {
              // 占位测试：按序号循环 1x1 / 2x1 / 1x2 / 2x2 验证跨格。
              const List<List<int>> pattern = <List<int>>[
                <int>[1, 1],
                <int>[2, 1],
                <int>[1, 1],
                <int>[1, 2],
                <int>[2, 2],
                <int>[1, 1],
                <int>[1, 1],
                <int>[2, 1],
              ];
              final int i = groups.indexOf(g);
              final List<int> s = pattern[i % pattern.length];
              return CardGridSpan(col: s[0], row: s[1]);
            }
            final String? type = g.deviceId == null ? null : spanDict.classifiedTypeOf(g.deviceId!);
            final CardSpan? span = type == null ? null : spanDict.rule(type)?.card?.span;
            return CardGridSpan(col: span?.col ?? 1, row: span?.row ?? 1);
          },
          crossAxisCount: columns,
          cellExtent: cellExtent,
          mainAxisSpacing: HomeDesign.baseSpacing,
          crossAxisSpacing: HomeDesign.baseSpacing,
          padding: const EdgeInsets.all(HomeDesign.basePadding),
          scrollController: _scrollController,
          itemBuilder: (BuildContext context, int index, HaDeviceGroup group) {
            if (_debugGridPlaceholder) {
              final List<Color> colors = <Color>[
                Colors.teal,
                Colors.orange,
                Colors.purple,
                Colors.blue,
                Colors.red,
                Colors.green,
                Colors.amber,
                Colors.indigo,
              ];
              final Color c = colors[index % colors.length];
              return Container(
                decoration: BoxDecoration(
                  color: c.withValues(alpha: 0.35),
                  borderRadius: BorderRadius.circular(14),
                  border: Border.all(color: c, width: 2),
                ),
                alignment: Alignment.center,
                child: Text(
                  '#$index\n${groups.indexOf(group)} ${group.title.substring(0, group.title.length.clamp(0, 6))}',
                  textAlign: TextAlign.center,
                  style: TextStyle(fontSize: 16, fontWeight: FontWeight.bold, color: c),
                ),
              );
            }
            return KeyedSubtree(key: ValueKey<String>(group.orderKey), child: buildCard(context, index));
          },
          onReorder: (List<int> order) {
            final List<String> keys = order.map((int i) => groups[i].orderKey).toList(growable: false);
            context.read<HomeBloc>().add(ReorderCards(visibleKeys: keys, homeName: state.effectiveHomeName));
          },
        );
      },
    );
  }
}

/// 设备加载失败页：保留错误原因，并提供立即重试入口。
class _HomeLoadError extends StatelessWidget {
  const _HomeLoadError({required this.message, required this.onRetry});

  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(Icons.cloud_off_rounded, size: 48, color: theme.colorScheme.outline),
            const SizedBox(height: 16),
            Text('设备加载失败', style: theme.textTheme.titleMedium),
            const SizedBox(height: 8),
            Text(
              message,
              textAlign: TextAlign.center,
              style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
            ),
            const SizedBox(height: 16),
            FilledButton.tonalIcon(
              key: const Key('home_retry_load'),
              onPressed: onRetry,
              icon: const Icon(Icons.refresh_rounded),
              label: const Text('重试'),
            ),
            const SizedBox(height: 8),
            Text(
              '会自动重试，也可以立即重连',
              style: theme.textTheme.labelSmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
            ),
          ],
        ),
      ),
    );
  }
}
