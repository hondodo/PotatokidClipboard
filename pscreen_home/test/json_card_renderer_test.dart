import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pscreen_home/app/config/ha_config.dart';
import 'package:pscreen_home/features/home/domain/models/card_layout.dart';
import 'package:pscreen_home/features/home/domain/models/device_type_dictionary.dart';
import 'package:pscreen_home/features/home/domain/models/ha_device_group.dart';
import 'package:pscreen_home/features/home/domain/models/ha_entity_state_model.dart';
import 'package:pscreen_home/features/home/domain/models/metric.dart';
import 'package:pscreen_home/features/home/application/metric_history.dart';
import 'package:pscreen_home/features/home/presentation/components/cached_card_icon.dart';
import 'package:pscreen_home/features/home/presentation/components/gradient_slider.dart';
import 'package:pscreen_home/features/home/presentation/components/json_card_renderer.dart';

HaEntityStateModel _entity(String id, String state, {String name = ''}) =>
    HaEntityStateModel(
      entityId: id,
      state: state,
      attributes: <String, dynamic>{'friendly_name': name.isEmpty ? id : name},
    );

void main() {
  testWidgets('JsonCardRenderer 渲染通用默认布局不抛异常', (WidgetTester tester) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_socket',
      title: '客厅插座',
      entities: <HaEntityStateModel>[
        _entity('switch.socket_on', 'on', name: '插座'),
        _entity('sensor.power', '65', name: '功率'),
      ],
    );
    const DeviceCardConfig card = DeviceCardConfig(
      label: '开关状态',
      mainFmt: '{v}',
      subTpl: '{state}',
      icon: '⏻',
      color: '#4dd4ac',
      buttons: <DeviceCardButton>[
        DeviceCardButton(label: '开关', action: 'toggle'),
      ],
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 300,
            height: 188,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'socket',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    // 渲染成功 = 没抛异常；验证标题出现。
    expect(find.textContaining('客厅插座'), findsWidgets);
  });

  testWidgets('JsonCardRenderer 渲染 multi_switch 每路大按钮不抛异常', (
    WidgetTester tester,
  ) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_sw',
      title: '小米双开',
      entities: <HaEntityStateModel>[
        _entity('switch.a_on_p_2_1', 'on', name: '左键'),
        _entity('switch.a_on_p_3_1', 'off', name: '右键'),
      ],
    );
    const DeviceCardConfig card = DeviceCardConfig(
      label: '已开启路数',
      mainFmt: '{v}',
      subTpl: '{state}',
      icon: '▦',
      color: '#a3a3a3',
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 400,
            height: 260,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'multi_switch',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    // 每路一个大按钮：label 显示的应该是实体名（左键/右键），不是"已开启路数 2/4"。
    expect(find.textContaining('左键'), findsWidgets);
    expect(find.textContaining('右键'), findsWidgets);
  });

  testWidgets('JsonCardRenderer 渲染服务端自定义 layout(含sparkline)不抛异常', (
    WidgetTester tester,
  ) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_socket',
      title: '客厅插座',
      entities: <HaEntityStateModel>[
        _entity('switch.socket_on', 'on', name: '插座'),
      ],
    );
    final CardLayoutNode layout = CardLayoutNode.fromJson(<String, dynamic>{
      'type': 'column',
      'gap': 8,
      'children': <dynamic>[
        <String, dynamic>{'type': 'text', 'value': '{title}', 'size': 14},
        <String, dynamic>{
          'type': 'text',
          'value': '{main}',
          'size': 24,
          'color': '{color}',
        },
        <String, dynamic>{
          'type': 'sparkline',
          'metric': 'power',
          'height': 60,
          'showLabels': true,
        },
      ],
    });
    final DeviceCardConfig card = DeviceCardConfig(
      label: '功率',
      mainFmt: '{v}W',
      subTpl: '{state}',
      color: '#4dd4ac',
      layout: layout,
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 400,
            height: 260,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'socket',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('客厅插座'), findsWidgets);
  });

  testWidgets('JsonCardRenderer 渲染 row 内未标记 expand 的 column 不抛无限宽度异常', (
    WidgetTester tester,
  ) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_light',
      title: '客厅 大灯',
      entities: <HaEntityStateModel>[
        _entity('light.living', 'off', name: '大灯'),
      ],
    );
    // 后台下发的布局：row 里套 column，但 column 没有写 expand。
    // Row 会给非 flex 子节点无界宽度，column 默认 stretch 会把无界宽度
    // 传给 Text，曾导致 "BoxConstraints forces an infinite width"。
    final CardLayoutNode layout = CardLayoutNode.fromJson(<String, dynamic>{
      'type': 'column',
      'gap': 8,
      'children': <dynamic>[
        <String, dynamic>{
          'type': 'row',
          'gap': 10,
          'crossAlign': 'center',
          'children': <dynamic>[
            <String, dynamic>{'type': 'icon', 'value': '✦', 'size': 24},
            <String, dynamic>{
              'type': 'column',
              'gap': 2,
              'children': <dynamic>[
                <String, dynamic>{
                  'type': 'text',
                  'value': '{title}',
                  'size': 14,
                  'weight': 600,
                  'maxLines': 1,
                },
                <String, dynamic>{'type': 'divider', 'thickness': 2, 'gap': 2},
                <String, dynamic>{
                  'type': 'text',
                  'value': '{sub}',
                  'size': 12,
                  'color': '{color}',
                  'maxLines': 1,
                },
              ],
            },
          ],
        },
      ],
    });
    final DeviceCardConfig card = DeviceCardConfig(
      label: '开关状态',
      mainFmt: '{v}',
      subTpl: '{state}',
      icon: '✦',
      color: '#4dd4ac',
      layout: layout,
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 300,
            height: 188,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'light',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('客厅 大灯'), findsWidgets);
  });

  test('CardEvalContext.parseValueMap 解析 ESP 风格替换表', () {
    final Map<String, String>? map = CardEvalContext.parseValueMap(
      'on=着灯,off=关闭；open=开，close=关\nanother=\'带引号值\'',
    );
    expect(map, isNotNull);
    expect(map!['on'], '着灯');
    expect(map['off'], '关闭');
    expect(map['open'], '开');
    expect(map['close'], '关');
    expect(map['another'], '带引号值');
    expect(CardEvalContext.parseValueMap(''), isNull);
  });

  test('resolve 应用值替换但不影响条件判断', () {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_light',
      title: '客厅 大灯',
      entities: <HaEntityStateModel>[
        _entity('light.living', 'off', name: '大灯'),
      ],
    );
    const DeviceCardConfig card = DeviceCardConfig(subTpl: '{state}');
    final CardEvalContext ctx = CardEvalContext(group: group, card: card);
    final Map<String, String> map = <String, String>{'on': '着灯', 'off': '关闭'};

    // 文本求值：off -> 关闭；其他占位符（亮度=0）不被误替换。
    expect(ctx.resolve('{state}', map), '关闭');
    expect(ctx.resolve('{state} · 亮度{brightnessPercent}%', map), '关闭 · 亮度0%');
    // 条件判断不传 map，始终基于原始值。
    expect(ctx.resolve('{state}'), 'off');
    expect(ctx.evalCondition('{state} = off'), isTrue);
    expect(ctx.evalCondition('{state} = 关闭'), isFalse);
  });

  testWidgets('JsonCardRenderer 圆形按钮 + 可交互亮度条渲染并派发亮度动作', (
    WidgetTester tester,
  ) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_light',
      title: '客厅 大灯',
      entities: <HaEntityStateModel>[
        HaEntityStateModel(
          entityId: 'light.living',
          state: 'on',
          attributes: <String, dynamic>{
            'friendly_name': '大灯',
            'brightness': 64, // 25%
            'supported_color_modes': <String>['brightness'],
          },
        ),
      ],
    );
    final CardLayoutNode layout = CardLayoutNode.fromJson(<String, dynamic>{
      'type': 'column',
      'gap': 8,
      'children': <dynamic>[
        <String, dynamic>{
          'type': 'text',
          'value': '{state} · 亮度{brightnessPercent}%',
          'map': 'on=着灯,off=关闭',
        },
        <String, dynamic>{
          'type': 'button',
          'round': true,
          'value': 'power_settings_new',
          'onClick': 'toggle@{primary.entityId}',
        },
        <String, dynamic>{
          'type': 'progress',
          'interactive': true,
          'value': '{brightnessPercent}',
          'onClick': 'brightness', // 自动选组内支持调光的灯
          'height': 12,
        },
      ],
    });
    final DeviceCardConfig card = DeviceCardConfig(
      label: '灯光状态',
      mainFmt: '{v}',
      subTpl: '{state}',
      icon: '✦',
      color: '#ff6a3a',
      layout: layout,
    );
    final List<String> actions = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 320,
            height: 220,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'light',
              onOpenDetail: () {},
              onAction: actions.add,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    // 值替换生效：on -> 着灯。
    expect(find.textContaining('着灯 · 亮度25%'), findsOneWidget);
    // 圆形电源键点击派发 toggle@。
    await tester.tap(find.byType(FilledButton));
    await tester.pumpAndSettle();
    expect(actions, contains('toggle@light.living'));

    // 点亮度条中部：GradientSlider 松手派发 brightness@实体:百分比。
    final GradientSlider slider = tester.widget<GradientSlider>(
      find.byType(GradientSlider),
    );
    slider.onChangeEnd?.call(60);
    expect(
      actions.any((String a) => a.startsWith('brightness@light.living:')),
      isTrue,
    );
  });

  testWidgets('风扇风速条 onClick fan@{id:后缀} 拼出 fan@实体:百分比', (
    WidgetTester tester,
  ) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_fanlight',
      title: '风扇灯',
      entities: <HaEntityStateModel>[
        _entity('fan.xiaomi_cn_991270332_cfan01_s_4_fan', 'on', name: '风扇'),
      ],
    );
    final CardLayoutNode layout = CardLayoutNode.fromJson(<String, dynamic>{
      'type': 'column',
      'children': <dynamic>[
        <String, dynamic>{
          'type': 'progress',
          'interactive': true,
          'value': '{a:_s_4_fan.percentage}',
          'onClick': 'fan@{id:_s_4_fan}',
          'height': 12,
        },
      ],
    });
    final DeviceCardConfig card = DeviceCardConfig(
      label: '风扇状态',
      mainFmt: '{v}',
      subTpl: '{state}',
      icon: '风',
      color: '#4dd0c4',
      layout: layout,
    );
    final List<String> actions = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 320,
            height: 120,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'fan_light',
              onOpenDetail: () {},
              onAction: actions.add,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final GradientSlider slider = tester.widget<GradientSlider>(
      find.byType(GradientSlider),
    );
    slider.onChangeEnd?.call(66);
    expect(actions, contains('fan@fan.xiaomi_cn_991270332_cfan01_s_4_fan:66'));
  });

  testWidgets('风速条走 onActionResult 回传下发结果，不重复调用 onAction', (
    WidgetTester tester,
  ) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_fanlight_result',
      title: '风扇灯',
      entities: <HaEntityStateModel>[
        _entity('fan.xxx_s_4_fan', 'on', name: '风扇'),
      ],
    );
    final DeviceCardConfig card = DeviceCardConfig(
      layout: CardLayoutNode.fromJson(<String, dynamic>{
        'type': 'progress',
        'interactive': true,
        'value': '{a:_s_4_fan.percentage}',
        'onClick': 'fan@{id:_s_4_fan}',
      }),
    );
    final List<String> results = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 320,
            height: 120,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'fan_light',
              onOpenDetail: () {},
              onAction: (String _) => fail('有 onActionResult 时不应重复下发'),
              onActionResult: (String action) async {
                results.add(action);
                return false;
              },
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final GradientSlider slider = tester.widget<GradientSlider>(
      find.byType(GradientSlider),
    );
    expect(await slider.onChangeEndAsync!.call(66), isFalse);
    expect(results, contains('fan@fan.xxx_s_4_fan:66'));
  });

  testWidgets('多路开关双开布局：状态左键开右键关，按钮显示要执行的动作', (
    WidgetTester tester,
  ) async {
    const String leftId =
        'switch.zimi_cn_1065542586_dhkg02_on_p_2_1';
    const String rightId =
        'switch.zimi_cn_1065542586_dhkg02_on_p_3_1';
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: '49e727feb2ed312cfd8426d73bb79a1a',
      title: '小米米家智能开关（双开单控）',
      entities: <HaEntityStateModel>[
        _entity(leftId, 'on', name: '客厅灯 左键'),
        _entity(rightId, 'off', name: '右键'),
      ],
    );
    final DeviceCardConfig card = DeviceCardConfig(
      color: '#64B5F6',
      layout: CardLayoutNode.fromJson(<String, dynamic>{
        'type': 'column',
        'gap': 8,
        'children': <dynamic>[
          <String, dynamic>{
            'type': 'row',
            'gap': 6,
            'children': <dynamic>[
              <String, dynamic>{
                'type': 'text',
                'value': '左键{s:_p_2_1}',
                'map': 'on=开,off=关',
                'visibleWhen': '{id:_p_2_1}',
              },
              <String, dynamic>{
                'type': 'text',
                'value': '右键{s:_p_3_1}',
                'map': 'on=开,off=关',
                'visibleWhen': '{id:_p_3_1}',
              },
              <String, dynamic>{
                'type': 'text',
                'value': '3路{s:_p_4_1}',
                'map': 'on=开,off=关',
                'visibleWhen': '{id:_p_4_1}',
              },
            ],
          },
          <String, dynamic>{
            'type': 'row',
            'gap': 8,
            'children': <dynamic>[
              <String, dynamic>{
                'type': 'chip',
                'label': '{s:_p_2_1}',
                'map': 'on=关闭,off=开启',
                'onClick': 'toggle@{id:_p_2_1}',
                'expand': true,
              },
              <String, dynamic>{
                'type': 'chip',
                'label': '{s:_p_3_1}',
                'map': 'on=关闭,off=开启',
                'onClick': 'toggle@{id:_p_3_1}',
                'expand': true,
              },
            ],
          },
        ],
      }),
    );
    final List<String> actions = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 320,
            height: 150,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'multi_switch',
              onOpenDetail: () {},
              onAction: actions.add,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('左键开'), findsOneWidget);
    expect(find.text('右键关'), findsOneWidget);
    expect(find.textContaining('3路'), findsNothing);
    expect(find.widgetWithText(OutlinedButton, '关闭'), findsOneWidget);
    expect(find.widgetWithText(OutlinedButton, '开启'), findsOneWidget);

    await tester.tap(find.widgetWithText(OutlinedButton, '关闭'));
    await tester.pumpAndSettle();
    expect(actions, contains('toggle@$leftId'));
  });

  testWidgets('离线设备亮度条仍常显（offline=true），不隐藏不禁用显示', (WidgetTester tester) async {
    // 离线实体：state=unavailable → group.isUnavailable=true → progress offline
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_light_offline',
      title: '客厅 大灯',
      entities: <HaEntityStateModel>[
        HaEntityStateModel(
          entityId: 'light.living',
          state: 'unavailable',
          attributes: <String, dynamic>{
            'friendly_name': '大灯',
            'brightness': 64,
            'supported_color_modes': <String>['brightness'],
          },
        ),
      ],
    );
    final CardLayoutNode layout = CardLayoutNode.fromJson(<String, dynamic>{
      'type': 'column',
      'children': <dynamic>[
        <String, dynamic>{
          'type': 'progress',
          'interactive': true,
          'value': '{brightnessPercent}',
          'onClick': 'brightness',
          'height': 12,
        },
      ],
    });
    final DeviceCardConfig card = DeviceCardConfig(
      label: '灯光状态',
      mainFmt: '{v}',
      subTpl: '{state}',
      icon: '☀',
      color: '#facc15',
      layout: layout,
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 320,
            height: 120,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'light',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    // 无论在线离线，GradientSlider 都必须渲染出来（常显）
    expect(find.byType(GradientSlider), findsOneWidget);
    final GradientSlider slider = tester.widget<GradientSlider>(
      find.byType(GradientSlider),
    );
    expect(slider.offline, isTrue, reason: '离线设备应使用暗灰配色');
  });

  testWidgets('progress 的 trackColor/thumbColor 可配置（在线与离线都透传）', (WidgetTester tester) async {
    // 在线设备 + 配置槽色/拇指色，验证参数被透传给 GradientSlider
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_light_slider_color',
      title: '客厅 大灯',
      entities: <HaEntityStateModel>[_entity('light.living', 'on', name: '大灯')],
    );
    final CardLayoutNode layout = CardLayoutNode.fromJson(<String, dynamic>{
      'type': 'progress',
      'interactive': true,
      'value': '64',
      'onClick': 'brightness',
      'height': 12,
      'trackColor': '#112233',
      'thumbColor': '#FF00FF',
    });
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 320,
            height: 80,
            child: JsonCardRenderer(
              group: group,
              card: DeviceCardConfig(label: '灯光', color: '#facc15', layout: layout),
              typeKey: 'light',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final GradientSlider slider = tester.widget<GradientSlider>(find.byType(GradientSlider));
    expect(slider.trackColor, const Color(0xFF112233), reason: '在线槽色应取配置的 trackColor');
    expect(slider.offlineTrackColor, const Color(0xFF112233), reason: '离线槽色同样应取配置的 trackColor');
    expect(slider.thumbColor, const Color(0xFFFF00FF), reason: '拇指（白条）色应取配置的 thumbColor');
  });

  testWidgets('不可用时图标/文字用 unavailableColor，未配置回退主题禁用色', (WidgetTester tester) async {
    final HaDeviceGroup offlineGroup = HaDeviceGroup(
      deviceId: 'dev_router_offline',
      title: '书房 路由器',
      entities: <HaEntityStateModel>[
        HaEntityStateModel(
          entityId: 'device_tracker.router',
          state: 'unavailable',
          attributes: <String, dynamic>{'friendly_name': '路由器'},
        ),
      ],
    );
    const Color custom = Color(0xFF00BFFF);
    final CardLayoutNode layout = CardLayoutNode.fromJson(<String, dynamic>{
      'type': 'column',
      'children': <dynamic>[
        <String, dynamic>{
          'type': 'icon',
          'value': 'router',
          'size': 24,
          'unavailableColor': '#00BFFF',
          'color': '#FF0000', // 在线色，离线时不应生效
          'box': <String, dynamic>{
            'size': 46,
            'radius': 12,
            'bg': '{color}26',
            'color': '{color}',
          },
        },
        <String, dynamic>{
          'type': 'text',
          'value': '路由器',
          'unavailableColor': '#00BFFF',
          'color': '#FF0000',
          'size': 26,
        },
      ],
    });
    final DeviceCardConfig card = DeviceCardConfig(
      label: '路由器',
      color: '#4dd4ac',
      layout: layout,
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 320,
            height: 200,
            child: JsonCardRenderer(
              group: offlineGroup,
              card: card,
              typeKey: 'router',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 图标前景色：离线应取 unavailableColor，而非在线 color(#FF0000) 或主题灰。
    final Icon icon = tester.widget<Icon>(find.byType(Icon).first);
    expect(icon.color, custom,
        reason: '离线图标应使用 unavailableColor #00BFFF，而非在线色或主题禁用色');
    // 文字前景色同理（卡片标题也会含房间名，这里按含"路由器"字样的 Text 取）。
    final Iterable<Text> texts = tester.widgetList<Text>(find.byType(Text));
    final Text txt = texts.firstWhere((Text t) => (t.data ?? '').contains('路由器'));
    expect(txt.style?.color, custom,
        reason: '离线文字应使用 unavailableColor #00BFFF');
  });

  testWidgets('离线时 color 不顶替禁用色：未配 unavailableColor 一律回退主题禁用色', (WidgetTester tester) async {
    final HaDeviceGroup offlineGroup = HaDeviceGroup(
      deviceId: 'dev_router_offline2',
      title: '书房 路由器',
      entities: <HaEntityStateModel>[
        HaEntityStateModel(
          entityId: 'device_tracker.router',
          state: 'unavailable',
          attributes: <String, dynamic>{'friendly_name': '路由器'},
        ),
      ],
    );
    final CardLayoutNode layout = CardLayoutNode.fromJson(<String, dynamic>{
      'type': 'row',
      'children': <dynamic>[
        <String, dynamic>{
          'type': 'icon', 'value': 'router', 'size': 24, 'color': '#FF0000',
        },
        <String, dynamic>{
          'type': 'icon', 'value': 'router', 'size': 24,
        },
      ],
    });
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 240,
            height: 120,
            child: JsonCardRenderer(
              group: offlineGroup,
              card: DeviceCardConfig(label: '路由器', color: '#4dd4ac', layout: layout),
              typeKey: 'router',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final BuildContext ctx = tester.element(find.byType(JsonCardRenderer));
    final Color outline = Theme.of(ctx).colorScheme.outline;
    final Icon withColor = tester.widget<Icon>(find.byType(Icon).at(0));
    final Icon noColor = tester.widget<Icon>(find.byType(Icon).at(1));
    expect(withColor.color, outline,
        reason: '离线时 color(#FF0000) 不得顶替禁用色：未配 unavailableColor 就用主题禁用色');
    expect(noColor.color, outline,
        reason: 'unavailableColor 和 color 都未配时回退主题禁用色');
  });

  testWidgets('单字符符号图标用 Text 渲染，不再回退成圆圈', (WidgetTester tester) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_light_icon',
      title: '客厅 大灯',
      entities: <HaEntityStateModel>[_entity('light.living', 'on', name: '大灯')],
    );
    final CardLayoutNode layout = CardLayoutNode.fromJson(<String, dynamic>{
      'type': 'column',
      'children': <dynamic>[
        <String, dynamic>{
          'type': 'icon',
          'value': '{icon}',
          'size': 26,
          'box': <String, dynamic>{'size': 48, 'color': '#facc15'},
        },
      ],
    });
    final DeviceCardConfig card = DeviceCardConfig(
      label: '灯光状态',
      mainFmt: '{v}',
      subTpl: '{state}',
      icon: '☀',
      color: '#facc15',
      layout: layout,
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 320,
            height: 120,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'light',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('☀'), findsOneWidget, reason: '符号图标应直接绘制字符');
    expect(find.byIcon(Icons.circle), findsNothing, reason: '不应再回退成实心圆');
  });

  test('图片图标路径解析：相对路径按 serverBaseUrl 拼接，符号不误判', () {
    final String oldBase = HaConfig.envServerBaseUrl;
    HaConfig.envServerBaseUrl = 'http://localhost:3000/';
    try {
      expect(
        CachedCardIcon.resolveUrl('/api/files/f_123/avatar'),
        'http://localhost:3000/api/files/f_123/avatar',
      );
      expect(
        CachedCardIcon.resolveUrl('https://cdn.example.com/icon.webp'),
        'https://cdn.example.com/icon.webp',
      );
      expect(CachedCardIcon.resolveUrl('☀'), isNull);
      expect(CachedCardIcon.resolveUrl('lightbulb'), isNull);
    } finally {
      HaConfig.envServerBaseUrl = oldBase;
    }
  });

  test('CardEvalContext 按实体 id 后缀取值 + room 占位符', () {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_kettle',
      title: '米家智能电热水瓶 5L',
      entities: <HaEntityStateModel>[
        _entity('switch.kettle_auto_keep_warm_p_2_7', 'on', name: '保温'),
        _entity('sensor.kettle_status_p_2_1', '保温中…', name: '工作状态'),
        _entity('select.kettle_mode_p_2_3', '自来水', name: '模式'),
        _entity('number.kettle_target_temperature_p_2_5', '100', name: '设定温度'),
      ],
    );
    const DeviceCardConfig card = DeviceCardConfig(
      label: '当前温度',
      mainFmt: '{v}°C',
      subTpl: '{s1} · {s2}',
      icon: 'water_drop',
      color: '#2dd4bf',
      mainEntity: '_temperature_p_2_6',
    );
    final CardEvalContext ctx = CardEvalContext(
      group: group,
      card: card,
      areaLabel: '客厅',
    );
    expect(
      ctx.resolve('{room} · {s:_status_p_2_1} · {s:_mode_p_2_3}'),
      '客厅 · 保温中… · 自来水',
    );
    expect(
      ctx.resolve('toggle@{id:_auto_keep_warm_p_2_7}'),
      'toggle@switch.kettle_auto_keep_warm_p_2_7',
    );
    expect(ctx.resolve('目标 {s:_target_temperature_p_2_5}°C'), '目标 100°C');
  });

  test('占位符内联映射与亮度百分比：一行里不同实体各用各的 on/off 文案', () {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_aroma',
      title: '米家智能香氛机 氛围灯',
      entities: <HaEntityStateModel>[
        _entity('switch.xw002_on_p_2_2', 'on', name: '香薰机开关'),
        _entity('light.xw002_s_3_ambient_light', 'on', name: '氛围灯'),
        _entity('sensor.xw002_battery_level_p_5_1', '25', name: '电量'),
      ],
    );
    // 氛围灯带 brightness 属性（HA 0-255）。
    final List<HaEntityStateModel> ents = List<HaEntityStateModel>.from(group.entities);
    ents[1] = HaEntityStateModel(
      entityId: 'light.xw002_s_3_ambient_light',
      state: 'on',
      attributes: <String, dynamic>{'brightness': 82},
    );
    final HaDeviceGroup withBright = HaDeviceGroup(
      deviceId: group.deviceId, title: group.title, entities: ents,
    );
    const DeviceCardConfig card = DeviceCardConfig(label: '香氛机');
    final CardEvalContext ctx = CardEvalContext(group: withBright, card: card);

    // 同一行：开关用「已开机/待机中」，氛围灯用「已开启/已关闭」，亮度 82→32%。
    expect(
      ctx.resolve(
        '{s:_on_p_2_2|on=已开机,off=待机中} · 氛围灯'
        '{s:_s_3_ambient_light|on=已开启,off=已关闭}'
        '({s:_s_3_ambient_light.brightness|pct}%) · 电量 {s:_battery_level_p_5_1}%',
      ),
      '已开机 · 氛围灯已开启(32%) · 电量 25%',
    );
    // s: 前缀点号读属性（不写 pct 则给原始 0-255）。
    expect(ctx.resolve('{s:_s_3_ambient_light.brightness}'), '82');
    // 电量本身已是百分数，直接显示、不要套 pct。
    expect(ctx.resolve('{s:_battery_level_p_5_1}%'), '25%');

    // 亮度段只在氛围灯 on 时显示：用 state 内联映射输出左右括号，off 时给空串。
    const tpl = '{s:_on_p_2_2|on=已开机,off=待机中} · 氛围灯'
      '{s:_s_3_ambient_light|on=已开启,off=已关闭}'
      '{s:_s_3_ambient_light|on=(,off=}'
      '{s:_s_3_ambient_light.brightness|pct}'
      '{s:_s_3_ambient_light|on=%),off=} · 电量 {s:_battery_level_p_5_1}%';
    expect(ctx.resolve(tpl), '已开机 · 氛围灯已开启(32%) · 电量 25%');

    // 关灯：brightness 属性不存在，整段括号+数值消失。
    final HaDeviceGroup off = HaDeviceGroup(
      deviceId: group.deviceId, title: group.title,
      entities: <HaEntityStateModel>[
        _entity('switch.xw002_on_p_2_2', 'off', name: '香薰机开关'),
        _entity('light.xw002_s_3_ambient_light', 'off', name: '氛围灯'),
        _entity('sensor.xw002_battery_level_p_5_1', '25', name: '电量'),
      ],
    );
    final CardEvalContext offCtx = CardEvalContext(group: off, card: card);
    expect(offCtx.resolve(tpl), '待机中 · 氛围灯已关闭 · 电量 25%');
  });

  test('占位符 date 规则：ISO 时间按 DateFormat pattern/locale 格式化', () {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_ws',
      title: '双键无线开关',
      entities: <HaEntityStateModel>[
        _entity(
          'event.yeelink_cn_blt_3_1i1e48ak4co00_contrl_click_e_3_1012',
          '2026-11-23T15:11:06.640',
          name: '单击',
        ),
      ],
    );
    const DeviceCardConfig card = DeviceCardConfig(label: '双键');
    final CardEvalContext ctx = CardEvalContext(group: group, card: card);
    final String token = '{s:click_e_3_1012';

    // 简写名（同 DateFormat.yMd('zh')）/ Hms。
    expect(ctx.resolve('$token|date:yMd}'), '2026/11/23');
    expect(ctx.resolve('$token|date:yMEd}'), '2026/11/23周一');
    expect(ctx.resolve('$token|date:Hms}'), '15:11:06');
    // 自定义 pattern（冒号后即 pattern，locale 默认 zh）。
    expect(ctx.resolve('$token|date:yyyy-MM-dd HH:mm}'), '2026-11-23 15:11');
    // locale 前缀：zh / en_US。
    expect(ctx.resolve('$token|date:zh:yMd}'), '2026/11/23');
    expect(ctx.resolve('$token|date:en_US:yMd}'), '11/23/2026');
    // 非时间值（off/unknown）原样返回，便于再用映射转占位符。
    final HaDeviceGroup unknown = HaDeviceGroup(
      deviceId: 'dev_ws',
      title: '单键无线开关',
      entities: <HaEntityStateModel>[
        _entity('event.lumi_cn_blt_3_mcn001_click_e_3_1012', 'unknown', name: '单击'),
      ],
    );
    final CardEvalContext unknownCtx = CardEvalContext(group: unknown, card: card);
    expect(
      unknownCtx.resolve('{s:click_e_3_1012|date:yMd,unknown=—}'),
      '—',
    );
  });

  test('占位符 date 规则：带 +00:00 的 ISO 时间按本地时区显示', () {
    const String raw = '2026-11-24T12:09:10.156+00:00';
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_ws2',
      title: '双键无线开关',
      entities: <HaEntityStateModel>[
        _entity('event.wireless_click_e_3_1012', raw, name: '单击'),
      ],
    );
    const DeviceCardConfig card = DeviceCardConfig(label: '双键');
    final CardEvalContext ctx = CardEvalContext(group: group, card: card);

    final DateTime local = DateTime.parse(raw).toLocal();
    String two(int n) => n.toString().padLeft(2, '0');
    final String expected = '${local.year}-${two(local.month)}-${two(local.day)} '
        '${two(local.hour)}:${two(local.minute)}';
    final String resolved = ctx.resolve('{s:wireless_click_e_3_1012|date:yyyy-MM-dd HH:mm}');
    expect(resolved, expected);
    if (local.timeZoneOffset != Duration.zero) {
      expect(resolved, isNot('2026-11-24 12:09'));
    }
  });

  test('占位符 maxWith + ago：取接入/断开中较晚的时间并显示相对时间', () {
    final DateTime now = DateTime.now().toUtc();
    // 接入更早、断开更晚 → 副标题应显示断开时间。
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_router',
      title: 'Potatokid',
      entities: <HaEntityStateModel>[
        _entity(
          'event.xiaomi_cn_rd08_device_connect_e_2_1',
          now.subtract(const Duration(minutes: 52, seconds: 5)).toIso8601String(),
          name: '路由器 设备接入',
        ),
        _entity(
          'event.xiaomi_cn_rd08_device_disconnect_e_2_2',
          now.subtract(const Duration(minutes: 10, seconds: 5)).toIso8601String(),
          name: '路由器 设备断开',
        ),
      ],
    );
    const DeviceCardConfig card = DeviceCardConfig(label: '运行状态');
    final CardEvalContext ctx = CardEvalContext(group: group, card: card);
    expect(
      ctx.resolve(
        '{s:_device_connect_e_2_1|maxWith=s:_device_disconnect_e_2_2,ago}',
      ),
      '10分钟前',
    );

    // 两台路由器中不支持的那台报 unknown → 映射成 —，不裸显 unknown。
    final HaDeviceGroup unknown = HaDeviceGroup(
      deviceId: 'dev_router_rd03',
      title: 'Potatokid',
      entities: <HaEntityStateModel>[
        _entity('event.xiaomi_cn_rd03_device_connect_e_2_1', 'unknown'),
        _entity('event.xiaomi_cn_rd03_device_disconnect_e_2_2', 'unknown'),
      ],
    );
    expect(
      CardEvalContext(group: unknown, card: card).resolve(
        '{s:_device_connect_e_2_1|maxWith=s:_device_disconnect_e_2_2,ago,unknown=—}',
      ),
      '—',
    );
  });

  test('占位符 when=：另一实体状态命中时覆盖文案（香薰机充电中）', () {
    const DeviceCardConfig card = DeviceCardConfig(label: '当前值');
    final HaDeviceGroup charging = HaDeviceGroup(
      deviceId: 'dev_aroma',
      title: '米家智能香氛机',
      entities: <HaEntityStateModel>[
        _entity('switch.xiaomi_cn_xw002_on_p_2_2', 'on'),
        _entity('sensor.xiaomi_cn_xw002_charging_state_p_5_2', 'Charging'),
        _entity('sensor.xiaomi_cn_xw002_battery_level_p_5_1', '45'),
      ],
    );
    final CardEvalContext ctx = CardEvalContext(group: charging, card: card);
    // 副标题：开机文案在充电时被覆盖为「充电中」。
    expect(
      ctx.resolve('{s:_on_p_2_2|on=已开机,off=待机中,when=s:_charging_state_p_5_2:Charging=充电中}'),
      '充电中',
    );
    // 大字行：电量标签按充电状态切换。
    expect(
      ctx.resolve('{s:_charging_state_p_5_2|Charging=充电中,Not Charging=电量,Not Chargeable=电量} {s:_battery_level_p_5_1}%'),
      '充电中 45%',
    );

    // 未在充电：保留开机文案，电量标签显示「电量」。
    final HaDeviceGroup idle = HaDeviceGroup(
      deviceId: 'dev_aroma_idle',
      title: '米家智能香氛机',
      entities: <HaEntityStateModel>[
        _entity('switch.xiaomi_cn_xw002_on_p_2_2', 'on'),
        _entity('sensor.xiaomi_cn_xw002_charging_state_p_5_2', 'Not Charging'),
        _entity('sensor.xiaomi_cn_xw002_battery_level_p_5_1', '45'),
      ],
    );
    final CardEvalContext idleCtx = CardEvalContext(group: idle, card: card);
    expect(
      idleCtx.resolve('{s:_on_p_2_2|on=已开机,off=待机中,when=s:_charging_state_p_5_2:Charging=充电中}'),
      '已开机',
    );
    expect(
      idleCtx.resolve('{s:_charging_state_p_5_2|Charging=充电中,Not Charging=电量,Not Chargeable=电量} {s:_battery_level_p_5_1}%'),
      '电量 45%',
    );
  });

  testWidgets('热水瓶走后台 JSON 布局：fill 上下分布 + 大号 chip + kettle@action 回调', (
    WidgetTester tester,
  ) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_kettle',
      title: '米家智能电热水瓶 5L',
      entities: <HaEntityStateModel>[
        _entity('sensor.kettle_temperature_p_2_6', '55', name: '温度'),
        _entity('sensor.kettle_status_p_2_1', '待机中…', name: '工作状态'),
        _entity('select.kettle_mode_p_2_3', '自来水', name: '模式'),
        _entity('number.kettle_target_temperature_p_2_5', '100', name: '设定温度'),
      ],
    );
    const DeviceCardConfig card = DeviceCardConfig(
      label: '当前温度',
      mainFmt: '{v}°C',
      subTpl: '{s1} · {s2}',
      icon: 'water_drop',
      color: '#2dd4bf',
      mainEntity: '_temperature_p_2_6',
      layout: CardLayoutNode(
        type: 'column',
        fill: true,
        mainAlign: 'spaceBetween',
        padding: <double>[12, 10],
        children: <CardLayoutNode>[
          CardLayoutNode(type: 'text', value: '{title}', size: 15),
          CardLayoutNode(
            type: 'row',
            mainAlign: 'spaceBetween',
            crossAlign: 'end',
            children: <CardLayoutNode>[
              CardLayoutNode(
                type: 'text',
                value: '{main}',
                size: 38,
                weight: 700,
              ),
              CardLayoutNode(
                type: 'chip',
                label: '{s:_status_p_2_1}',
                onClick: 'kettle@action',
                size: 15,
                height: 42,
                map: '待机中…=加热,烧水中…=停止加热',
              ),
            ],
          ),
        ],
      ),
    );
    final List<String> actions = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 320,
            height: 188,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'kettle',
              areaLabel: '客厅',
              onAction: actions.add,
              onOpenDetail: () {},
            ),
          ),
        ),
      ),
    );

    // map 值替换 + kettle 专用动作通道由后台 JSON 驱动。
    expect(find.text('加热'), findsOneWidget);
    expect(find.text('55°C'), findsOneWidget);
    final SizedBox chipBox = tester.widget<SizedBox>(
      find.ancestor(of: find.text('加热'), matching: find.byType(SizedBox)).first,
    );
    expect(chipBox.height, 42);
    final Text chipText = tester.widget<Text>(find.text('加热'));
    expect(chipText.style?.fontSize, 15);

    await tester.tap(find.text('加热'));
    await tester.pump();
    expect(actions, <String>['kettle@action']);
  });

  testWidgets('普通插座布局：状态行 + 大圆按钮 + expand 功率曲线撑满不溢出', (
    WidgetTester tester,
  ) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_socket',
      title: '客厅插座',
      entities: <HaEntityStateModel>[
        _entity('switch.cuco_v3_on_p_2_1', 'on', name: '插座'),
        _entity('sensor.cuco_v3_electric_power_p_11_2', '24', name: '功率'),
      ],
    );
    final CardLayoutNode layout = CardLayoutNode.fromJson(<String, dynamic>{
      'type': 'column',
      'fill': true,
      'gap': 8,
      'padding': <dynamic>[12, 10],
      'children': <dynamic>[
        <String, dynamic>{
          'type': 'row',
          'gap': 10,
          'crossAlign': 'center',
          'children': <dynamic>[
            <String, dynamic>{
              'type': 'icon',
              'value': '⏻',
              'size': 24,
              'box': <String, dynamic>{
                'size': 46,
                'radius': 12,
                'bg': '#4dd4ac26',
                'color': '#4dd4ac',
              },
            },
            <String, dynamic>{
              'type': 'column',
              'expand': true,
              'gap': 2,
              'children': <dynamic>[
                <String, dynamic>{
                  'type': 'text',
                  'value': '{title}',
                  'size': 14,
                  'weight': 600,
                  'maxLines': 1,
                },
                <String, dynamic>{
                  'type': 'text',
                  'value': '{s:_on_p_2_1}',
                  'map': 'on=开启,off=关闭',
                  'size': 12,
                  'color': '#4dd4ac',
                  'maxLines': 1,
                },
              ],
            },
            <String, dynamic>{
              'type': 'button',
              'round': true,
              'value': 'power_settings_new',
              'size': 52,
              'color': '#4dd4ac',
              'onClick': 'toggle@{id:_on_p_2_1}',
            },
          ],
        },
        <String, dynamic>{
          'type': 'sparkline',
          'metric': 'power',
          'expand': true,
          'color': '#4dd4ac',
          'showLabels': false,
        },
      ],
    });
    final DeviceCardConfig card = DeviceCardConfig(
      label: '开关状态',
      color: '#4dd4ac',
      layout: layout,
    );
    final List<String> actions = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 300,
            height: 188,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'socket',
              onOpenDetail: () {},
              onAction: actions.add,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 状态行 map：on→开启；圆按钮与 expand sparkline 都渲染、不溢出。
    expect(find.text('开启'), findsOneWidget);
    expect(tester.takeException(), isNull);

    await tester.tap(find.byType(FilledButton));
    await tester.pump();
    expect(actions, <String>['toggle@switch.cuco_v3_on_p_2_1']);
  });

  testWidgets('插座圆按钮按状态互斥显隐：开=红橙，关=绿', (WidgetTester tester) async {
    // 两个圆按钮放在 gap=0 的子行里，用 visibleWhen 按 state 互斥：
    // on 时只渲染红橙按钮，off 时只渲染绿按钮，位置不变。
    CardLayoutNode slot() => CardLayoutNode.fromJson(<String, dynamic>{
          'type': 'row',
          'gap': 0,
          'crossAlign': 'center',
          'children': <dynamic>[
            <String, dynamic>{
              'type': 'button',
              'round': true,
              'value': 'power_settings_new',
              'size': 52,
              'color': '#FF7043',
              'onClick': 'toggle@{id:_on_p_2_1}',
              'visibleWhen': '{s:_on_p_2_1}=on',
            },
            <String, dynamic>{
              'type': 'button',
              'round': true,
              'value': 'power_settings_new',
              'size': 52,
              'color': '#4dd4ac',
              'onClick': 'toggle@{id:_on_p_2_1}',
              'visibleWhen': '{s:_on_p_2_1}=off',
            },
          ],
        });
    final DeviceCardConfig card = DeviceCardConfig(
      label: '开关状态',
      color: '#4dd4ac',
      layout: slot(),
    );

    Future<void> pumpWithState(String state) async {
      final HaDeviceGroup group = HaDeviceGroup(
        deviceId: 'dev_socket',
        title: '客厅插座',
        entities: <HaEntityStateModel>[
          _entity('switch.cuco_v3_on_p_2_1', state, name: '插座'),
        ],
      );
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 120,
              height: 80,
              child: JsonCardRenderer(
                group: group,
                card: card,
                typeKey: 'socket',
                onOpenDetail: () {},
                onAction: (_) {},
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
    }

    // 开：只剩一个按钮（红橙），另一个被 visibleWhen 隐掉。
    await pumpWithState('on');
    expect(find.byType(FilledButton), findsOneWidget);
    Color onColor() => tester.widget<FilledButton>(find.byType(FilledButton))
            .style!
            .foregroundColor!
            .resolve(<WidgetState>{})!;
    expect(onColor(), const Color(0xFFFF7043));

    // 关：同样只剩一个按钮（绿）。
    await pumpWithState('off');
    expect(find.byType(FilledButton), findsOneWidget);
    expect(onColor(), const Color(0xFF4DD4AC));
    expect(tester.takeException(), isNull);
  });

  test('parseReplaceMap 解析子串替换表（含引号包裹与全角等号）', () {
    final Map<String, String>? r = CardEvalContext.parseReplaceMap(
      '小米米家智能开关（双开单控）=\'含,逗号\'；A＝B\n空=',
    );
    expect(r, isNotNull);
    expect(r!['小米米家智能开关（双开单控）'], '含,逗号');
    expect(r['A'], 'B');
    expect(r['空'], '');
    expect(CardEvalContext.parseReplaceMap(''), isNull);
  });

  test('replace 子串替换：删前缀 / 替换任意字符 / 与 map 组合 / 不影响条件', () {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_switch',
      title: '客厅 双开',
      entities: <HaEntityStateModel>[
        _entity(
          'switch.zimi_on_p_2_1',
          'off',
          name: '小米米家智能开关（双开单控）  客厅灯 左键',
        ),
      ],
    );
    const DeviceCardConfig card = DeviceCardConfig(subTpl: '{state}');
    final CardEvalContext ctx = CardEvalContext(group: group, card: card);
    final Map<String, String> friendly = CardEvalContext.parseReplaceMap(
      '小米米家智能开关（双开单控）=',
    )!;
    final Map<String, String> both = CardEvalContext.parseReplaceMap(
      '小米米家智能开关（双开单控）=/任意/',
    )!;
    final Map<String, String> stateMap = <String, String>{'on': '开', 'off': '关'};

    // 删子串：去掉冗长设备型号前缀，保留 "  客厅灯 左键"
    expect(
      ctx.resolve('{a:_p_2_1.friendly_name}', null, friendly),
      '  客厅灯 左键',
    );
    // 替换成任意字符（含符号）
    expect(
      ctx.resolve('{a:_p_2_1.friendly_name}', null, both),
      '/任意/  客厅灯 左键',
    );
    // 子串替换 + 整值 map 组合：先删前缀再状态 on/off→开/关
    expect(
      ctx.resolve(
        '{a:_p_2_1.friendly_name}:{s:_p_2_1}',
        stateMap,
        friendly,
      ),
      '  客厅灯 左键:关',
    );
    // 条件判断不传 replace/map，仍基于原始 state
    expect(ctx.evalCondition('{s:_p_2_1} = off'), isTrue);
    expect(ctx.resolve('{s:_p_2_1}'), 'off');
  });

  test('指标曲线查询 key 与采样器写入 key 一致', () {
    // 回归：采样器按裸 deviceId 写入，orderKey 带 device: 前缀，
    // 之前曲线用 orderKey 查，永远拿到空列表（只剩空网格）。
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_socket_781',
      title: '厨房插座',
      entities: <HaEntityStateModel>[
        _entity('switch.cuco_v3_on_p_2_1', 'on'),
      ],
    );
    expect(group.orderKey, 'device:dev_socket_781');
    expect(group.metricDeviceId, 'dev_socket_781');

    final MetricHistoryStore store = MetricHistoryStore();
    store.record(group.metricDeviceId, Metric.power, 24);
    expect(store.watch(group.metricDeviceId, Metric.power).value, hasLength(1));
    expect(store.watch(group.orderKey, Metric.power).value, isEmpty);
  });

  testWidgets('repeat/source=apps 按 HA 应用列表动态生成 chip', (WidgetTester tester) async {
    const String appsRaw = '{"apps":[{"name":"薯仔看电视","pkg":"screen.potatokid.tools"},'
        '{"name":"文件管理","pkg":"com.jmgo.browser"}]}';
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_proj',
      title: '坚果投影仪',
      entities: <HaEntityStateModel>[
        _entity('sensor.jmgo_cn_2160534254_kd11_applist_p_8_2', appsRaw, name: '应用列表'),
        _entity('notify.jmgo_cn_2160534254_kd11_openapp_a_8_1', 'unknown', name: '打开应用'),
      ],
    );
    final DeviceCardConfig card = DeviceCardConfig(
      label: '应用',
      color: '#8E9BFF',
      layout: CardLayoutNode.fromJson(<String, dynamic>{
        'type': 'repeat',
        'source': 'apps',
        'item': 'app',
        'columns': 2,
        'template': <String, dynamic>{
          'type': 'chip',
          'label': '{app.name}',
          'onClick': 'notify@{id:_openapp_a_8_1}:[{app.pkg}]',
        },
      }),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 400,
            height: 200,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'projector',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('薯仔看电视'), findsOneWidget);
    expect(find.text('文件管理'), findsOneWidget);
  });

  testWidgets('repeat/source=apps 的 exclude 隐藏应用、include 只显示指定应用', (WidgetTester tester) async {
    const String appsRaw = '{"apps":[{"name":"薯仔看电视","pkg":"screen.potatokid.tools"},'
        '{"name":"文件管理","pkg":"com.jmgo.browser"}]}';
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_proj',
      title: '坚果投影仪',
      entities: <HaEntityStateModel>[
        _entity('sensor.jmgo_cn_2160534254_kd11_applist_p_8_2', appsRaw, name: '应用列表'),
        _entity('notify.jmgo_cn_2160534254_kd11_openapp_a_8_1', 'unknown', name: '打开应用'),
      ],
    );
    Future<void> pumpWith(Map<String, dynamic> repeat) async {
      final DeviceCardConfig card = DeviceCardConfig(
        label: '应用',
        layout: CardLayoutNode.fromJson(repeat),
      );
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 400,
              height: 200,
              child: JsonCardRenderer(
                group: group,
                card: card,
                typeKey: 'projector',
                onOpenDetail: () {},
                onAction: (_) {},
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
    }
    final Map<String, dynamic> base = <String, dynamic>{
      'type': 'repeat',
      'source': 'apps',
      'item': 'app',
      'autoWidth': true,
      'template': <String, dynamic>{
        'type': 'chip',
        'label': '{app.name}',
        'onClick': 'notify@{id:_openapp_a_8_1}:[{app.pkg}]',
      },
    };
    // exclude=包名：文件管理被隐藏，不留空格子。
    await pumpWith(<String, dynamic>{...base, 'exclude': 'com.jmgo.browser'});
    expect(find.text('薯仔看电视'), findsOneWidget);
    expect(find.text('文件管理'), findsNothing);
    // include=名称：只显示命中的应用。
    await pumpWith(<String, dynamic>{...base, 'include': '文件管理'});
    expect(find.text('薯仔看电视'), findsNothing);
    expect(find.text('文件管理'), findsOneWidget);
  });

  // ---- 条件属性（colorMap/labelMap/iconMap）与 stack 叠放 ----
  Future<void> pumpLayout(
    WidgetTester tester,
    String switchState,
    Map<String, dynamic> layoutJson,
  ) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_x',
      title: '测试设备',
      entities: <HaEntityStateModel>[
        _entity('switch.x_on_p_2_1', switchState, name: '开关'),
      ],
    );
    final DeviceCardConfig card = DeviceCardConfig(
      label: '开关',
      color: '#4dd4ac',
      layout: CardLayoutNode.fromJson(layoutJson),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 200,
            height: 120,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'switch',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('colorMap 让同一个按钮按状态变色（开红橙/关绿）', (WidgetTester tester) async {
    final Map<String, dynamic> layout = <String, dynamic>{
      'type': 'row',
      'children': <dynamic>[
        <String, dynamic>{
          'type': 'button',
          'round': true,
          'value': 'power_settings_new',
          'size': 52,
          'color': '{s:_on_p_2_1}',
          'colorMap': 'on=#FF7043,off=#4dd4ac',
          'onClick': 'toggle@{id:_on_p_2_1}',
        },
      ],
    };
    Color btnColor() => tester.widget<FilledButton>(find.byType(FilledButton))
            .style!.foregroundColor!.resolve(<WidgetState>{})!;

    await pumpLayout(tester, 'on', layout);
    expect(find.byType(FilledButton), findsOneWidget);
    expect(btnColor(), const Color(0xFFFF7043));

    await pumpLayout(tester, 'off', layout);
    expect(btnColor(), const Color(0xFF4DD4AC));
  });

  testWidgets('labelMap/iconMap 按状态改文案与图标', (WidgetTester tester) async {
    final Map<String, dynamic> layout = <String, dynamic>{
      'type': 'column',
      'children': <dynamic>[
        <String, dynamic>{
          'type': 'button',
          'label': '{s:_on_p_2_1}',
          'labelMap': 'on=关闭,off=开启',
          'icon': '{s:_on_p_2_1}',
          'iconMap': 'on=power_off,off=power_on',
          'color': '#4dd4ac',
          'onClick': 'toggle@{id:_on_p_2_1}',
        },
      ],
    };
    await pumpLayout(tester, 'on', layout);
    expect(find.text('关闭'), findsOneWidget);
    expect(find.text('开启'), findsNothing);

    await pumpLayout(tester, 'off', layout);
    expect(find.text('开启'), findsOneWidget);
    expect(find.text('关闭'), findsNothing);
  });

  testWidgets('iconMap 阈值映射电量到 battery 图标（不再回退默认设备图标）', (WidgetTester tester) async {
    // 覆现：iconMap 写出 battery_6_bar 等名字，若不在白名单会回退成 Icons.devices_other。
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_battery',
      title: '电量传感器',
      entities: <HaEntityStateModel>[
        _entity('sensor.x_battery_level_p_2_1003', '85', name: '电量'),
      ],
    );
    final DeviceCardConfig card = DeviceCardConfig(
      label: '电量',
      color: '#4dd4ac',
      layout: CardLayoutNode.fromJson(<String, dynamic>{
        'type': 'icon',
        'value': '{s:battery_level_p_2_1003}',
        'iconMap': '>=95=battery_full,>=75=battery_6_bar,>=50=battery_4_bar,default=battery_alert',
        'size': 26,
      }),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 160,
            height: 100,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'sensor',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    final Icon icon = tester.widget<Icon>(find.byType(Icon).first);
    expect(icon.icon, Icons.battery_6_bar,
        reason: '85% 应命中 >=75 -> battery_6_bar，而非回退成 devices_other');
  });

  testWidgets('colorMap 在 color 留空时取 value 映射渐变色（电量图标）', (WidgetTester tester) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_battery_clr',
      title: '电量传感器',
      entities: <HaEntityStateModel>[
        _entity('sensor.x_battery_level_p_2_1003', '85', name: '电量'),
      ],
    );
    final DeviceCardConfig card = DeviceCardConfig(
      label: '电量',
      color: '#4dd4ac',
      layout: CardLayoutNode.fromJson(<String, dynamic>{
        'type': 'icon',
        'value': '{s:battery_level_p_2_1003}',
        'iconMap': '>=95=battery_full,>=75=battery_6_bar,default=battery_alert',
        // 没有 color 字段：colorMap 应自动取 value（85）映射到 >=75 的颜色。
        'colorMap': '>=95=#00FEFC,>=75=#00BFFF,default=#E30B5C',
        'size': 26,
      }),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 160,
            height: 100,
            child: JsonCardRenderer(
              group: group, card: card, typeKey: 'sensor',
              onOpenDetail: () {}, onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final Icon icon = tester.widget<Icon>(find.byType(Icon).first);
    expect(icon.icon, Icons.battery_6_bar);
    expect(icon.color, const Color(0xFF00BFFF),
        reason: '85% 命中 >=75 -> #00BFFF，color 留空时 colorMap 应取 value');
  });

  testWidgets('白名单外的任意 Material 图标名可由全量表动态构造', (WidgetTester tester) async {
    // wifi / add 不在 _materialIcons 白名单，但应能从 codepoint 表构造，
    // 不再回退成 Icons.devices_other。
    for (final MapEntry<String, IconData> case_ in <MapEntry<String, IconData>>[
      MapEntry<String, IconData>('wifi', Icons.wifi),
      MapEntry<String, IconData>('add', Icons.add),
      MapEntry<String, IconData>('battery_charging_full', Icons.battery_charging_full),
    ]) {
      final HaDeviceGroup group = HaDeviceGroup(
        deviceId: 'dev_icon',
        title: '图标',
        entities: <HaEntityStateModel>[_entity('sensor.x', '1', name: 'x')],
      );
      final DeviceCardConfig card = DeviceCardConfig(
        label: '图标',
        color: '#4dd4ac',
        layout: CardLayoutNode.fromJson(<String, dynamic>{
          'type': 'icon',
          'value': case_.key,
          'size': 24,
        }),
      );
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 120,
              height: 80,
              child: JsonCardRenderer(
                group: group, card: card, typeKey: 'sensor',
                onOpenDetail: () {}, onAction: (_) {},
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      final Icon icon = tester.widget<Icon>(find.byType(Icon).first);
      expect(icon.icon!.codePoint, case_.value.codePoint,
          reason: '${case_.key} 应动态构造同名图标，而非回退成 devices_other');
    }
  });

  testWidgets('stack 叠放：背景与前景同槽渲染不溢出', (WidgetTester tester) async {
    final Map<String, dynamic> layout = <String, dynamic>{
      'type': 'stack',
      'children': <dynamic>[
        <String, dynamic>{
          'type': 'text',
          'value': '背景',
          'size': 20,
          'color': '#336699',
          'stackAlign': 'center',
        },
        <String, dynamic>{
          'type': 'text',
          'value': '角标',
          'size': 10,
          'color': '#FF7043',
          'stackAlign': 'topRight',
        },
      ],
    };
    await pumpLayout(tester, 'on', layout);
    expect(find.text('背景'), findsOneWidget);
    expect(find.text('角标'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('enabledWhen 关机时按钮显示但禁用（不可点），开机时可点', (WidgetTester tester) async {
    final Map<String, dynamic> layout = <String, dynamic>{
      'type': 'column',
      'children': <dynamic>[
        <String, dynamic>{
          'type': 'chip',
          'label': '快速出香',
          'color': '{s:_on_p_2_1}',
          'colorMap': 'on=#fb923c,off=#2e6e64',
          'enabledWhen': '{s:_on_p_2_1}=on',
          'onClick': 'press@{id:_on_p_2_1}',
        },
      ],
    };
    // 关机：节点仍在，但 OutlinedButton.onPressed == null（禁用）。
    await pumpLayout(tester, 'off', layout);
    expect(find.text('快速出香'), findsOneWidget);
    OutlinedButton offBtn = tester.widget<OutlinedButton>(
      find.widgetWithText(OutlinedButton, '快速出香'));
    expect(offBtn.onPressed, isNull);
    // 禁用态文字沿用 color 配置的暗色（#2e6e64），不被 Flutter 系统默认灰覆盖。
    final Color? disabledFg = offBtn.style?.foregroundColor
        ?.resolve(<WidgetState>{WidgetState.disabled});
    expect(disabledFg, const Color(0xFF2E6E64));
    // 开机：同位置按钮可点。
    await pumpLayout(tester, 'on', layout);
    expect(find.text('快速出香'), findsOneWidget);
    OutlinedButton onBtn = tester.widget<OutlinedButton>(
      find.widgetWithText(OutlinedButton, '快速出香'));
    expect(onBtn.onPressed, isNotNull);
    expect(tester.takeException(), isNull);
  });

  test('DeviceCardConfig 解析后台下发的 bg / disabledBg', () {
    final DeviceCardConfig card = DeviceCardConfig.fromJson(<String, dynamic>{
      'bg': '#232830',
      'disabledBg': '#171a1f',
    });
    expect(card.bg, '#232830');
    expect(card.disabledBg, '#171a1f');
    expect(DeviceCardConfig.fromJson(<String, dynamic>{}).bg, '');
  });

  testWidgets('卡片背景可被 card.bg 覆盖，文本换行自动放开 maxLines', (WidgetTester tester) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_bg',
      title: '背景测试',
      entities: <HaEntityStateModel>[
        _entity('switch.bg_on_p_2_1', 'on', name: '开关'),
      ],
    );
    final DeviceCardConfig card = DeviceCardConfig(
      bg: '#232830',
      layout: CardLayoutNode.fromJson(<String, dynamic>{
        'type': 'column',
        'children': <dynamic>[
          <String, dynamic>{'type': 'text', 'value': '第一行\n第二行'},
        ],
      }),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 200,
            height: 120,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'switch',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final Card rendered = tester.widget<Card>(find.byType(Card).first);
    expect(rendered.color, const Color(0xFF232830));
    final Text multiline = tester.widget<Text>(find.text('第一行\n第二行'));
    expect(multiline.maxLines, 2);
    expect(tester.takeException(), isNull);
  });

  testWidgets('空调 1×2 交互卡：电源/温湿度/目标温度/模式/三个快捷开关正确渲染', (
    WidgetTester tester,
  ) async {
    final HaEntityStateModel ac = HaEntityStateModel(
      entityId: 'climate.xiaomi_cn_735376016_m9',
      state: 'off',
      attributes: <String, dynamic>{
        'friendly_name': '小米空调巨省电 1.5匹  空调',
        'current_temperature': 22.0,
        'current_humidity': 42,
        'temperature': 26.5,
        'fan_mode': '二档',
        'hvac_modes': <String>['cool', 'dry', 'fan_only', 'heat', 'off'],
        'fan_modes': <String>['自动', '一档', '二档', 'Max档'],
      },
    );
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_ac',
      title: '卧室 小米空调巨省电',
      entities: <HaEntityStateModel>[
        ac,
        _entity('switch.xiaomi_cn_735376016_m9_eco_p_2_7', 'off', name: 'ECO节能模式'),
        _entity('switch.xiaomi_cn_735376016_m9_sleep_mode_p_2_11', 'off', name: '标准睡眠'),
        _entity('switch.xiaomi_cn_735376016_m9_un_straight_blowing_p_2_15', 'off', name: '防直吹'),
      ],
    );
    // 用服务端默认布局（与 deviceTypes.js CARD_LAYOUTS.climate 一致）。
    final CardLayoutNode layout = CardLayoutNode.fromJson(
      _acLayoutJson(),
    );
    final DeviceCardConfig card = DeviceCardConfig(
      label: '当前室温', mainAttr: 'current_temperature', mainFmt: '{v}°C',
      subTpl: '{s1} · 目标 {s2}°C', icon: '❄', color: '#2f9cff',
      layout: layout,
    );
    final List<String> actions = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 780,
            height: 200,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'climate',
              onOpenDetail: () {},
              onAction: actions.add,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    // 主实体是 climate，{attr.*} 与 {state} 都应取到它的属性而非下游 switch。
    expect(find.textContaining('22'), findsWidgets); // 当前温度
    expect(find.text('26.5°C'), findsOneWidget); // 目标温度，不再是 on°C
    expect(find.text('已关闭 · 湿度 42%'), findsOneWidget);
    expect(find.text('风速'), findsOneWidget); // 风速 ± 步进区标题
    expect(find.text('二档'), findsNWidgets(2)); // 步进区当前档 + 底部风速 chip
    expect(find.text('节能'), findsOneWidget);
    expect(find.text('睡眠'), findsOneWidget);
    expect(find.text('防直吹'), findsOneWidget);
    // 关机时温度 ± / 风速 ± / 模式 / 风速 chip 都不可点；只有电源键可点。
    await tester.tap(find.text('+').last); // 风速 +
    await tester.pump();
    expect(actions, isEmpty);
    await tester.tap(find.text('已关闭')); // 底部模式 chip（关机时显示「已关闭」）
    await tester.pump();
    expect(actions, isEmpty);
    expect(find.byIcon(Icons.power_settings_new), findsOneWidget);
    await tester.tap(find.byIcon(Icons.power_settings_new));
    await tester.pump();
    expect(actions, <String>['toggle@climate.xiaomi_cn_735376016_m9']);
    expect(tester.takeException(), isNull);
  });

  testWidgets('空调开机时风速 ± 按 fan_modes 索引下发档位，关机时禁用', (
    WidgetTester tester,
  ) async {
    final HaEntityStateModel ac = HaEntityStateModel(
      entityId: 'climate.bedroom',
      state: 'cool',
      attributes: <String, dynamic>{
        'friendly_name': '卧室空调',
        'current_temperature': 24.0,
        'current_humidity': 50,
        'temperature': 26.0,
        'fan_mode': '二档',
        'hvac_modes': <String>['cool', 'dry', 'fan_only', 'heat', 'off'],
        'fan_modes': <String>['自动', '一档', '二档', '三档', 'Max档'],
      },
    );
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_ac_on',
      title: '卧室空调',
      entities: <HaEntityStateModel>[ac],
    );
    final DeviceCardConfig card = DeviceCardConfig(
      label: '当前室温', mainAttr: 'current_temperature', mainFmt: '{v}°C',
      icon: '❄', color: '#2f9cff', layout: CardLayoutNode.fromJson(_acLayoutJson()),
    );
    final List<String> actions = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 780,
            height: 200,
            child: JsonCardRenderer(
              group: group, card: card, typeKey: 'climate',
              onOpenDetail: () {}, onAction: actions.add,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    // 两个「−」：目标温度与风速；第 2 个是风速减档。
    expect(find.text('−'), findsNWidgets(2));
    await tester.tap(find.text('−').last);
    await tester.pump();
    expect(actions, contains('climateFan@climate.bedroom:-1'));
    await tester.tap(find.text('+').last);
    await tester.pump();
    expect(actions, contains('climateFan@climate.bedroom:+1'));
    expect(tester.takeException(), isNull);
  });

  testWidgets('Row 内显式 crossAlign 的 column 按内容宽度排布，不被平均分配导致按钮重叠', (
    WidgetTester tester,
  ) async {
    // 复现：旧逻辑给 Row 内所有 column 包 Flexible(loose)，Flutter 按 flex=1
    // 把行宽平均分配；内容较宽的「− 26.5°C +」列溢出到相邻列，温度 +
    // 与风速 − 重叠并触发 RenderFlex overflow 条纹提示。
    final Map<String, dynamic> layout = <String, dynamic>{
      'type': 'column',
      'children': <Map<String, dynamic>>[
        <String, dynamic>{
          'type': 'row', 'gap': 4, 'crossAlign': 'center', 'mainAlign': 'start',
          'children': <Map<String, dynamic>>[
            <String, dynamic>{
              'type': 'column', 'gap': 1, 'crossAlign': 'start',
              'children': <Map<String, dynamic>>[
                <String, dynamic>{'type': 'text', 'value': 'A', 'size': 14, 'maxLines': 1},
              ],
            },
            <String, dynamic>{
              'type': 'column', 'gap': 1, 'crossAlign': 'center',
              'children': <Map<String, dynamic>>[
                <String, dynamic>{'type': 'text', 'value': '目标', 'size': 11, 'maxLines': 1},
                <String, dynamic>{
                  'type': 'row', 'gap': 4, 'crossAlign': 'center',
                  'children': <Map<String, dynamic>>[
                    <String, dynamic>{'type': 'chip', 'label': '−', 'size': 16, 'height': 34},
                    <String, dynamic>{'type': 'text', 'value': '26.5°C', 'size': 20, 'weight': 700, 'maxLines': 1},
                    <String, dynamic>{'type': 'chip', 'label': '+', 'size': 16, 'height': 34},
                  ],
                },
              ],
            },
            <String, dynamic>{
              'type': 'column', 'gap': 1, 'crossAlign': 'center',
              'children': <Map<String, dynamic>>[
                <String, dynamic>{'type': 'text', 'value': '风速', 'size': 11, 'maxLines': 1},
                <String, dynamic>{
                  'type': 'row', 'gap': 4, 'crossAlign': 'center',
                  'children': <Map<String, dynamic>>[
                    <String, dynamic>{'type': 'chip', 'label': '−', 'size': 16, 'height': 34},
                    <String, dynamic>{'type': 'text', 'value': '一档', 'size': 15, 'maxLines': 1},
                    <String, dynamic>{'type': 'chip', 'label': '+', 'size': 16, 'height': 34},
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_ac_align',
      title: '测试空调',
      entities: <HaEntityStateModel>[_entity('climate.bedroom', 'cool')],
    );
    final DeviceCardConfig card = DeviceCardConfig(
      label: '空调',
      icon: '❄',
      color: '#2f9cff',
      layout: CardLayoutNode.fromJson(layout),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 520,
            height: 120,
            child: JsonCardRenderer(
              group: group, card: card, typeKey: 'climate',
              onOpenDetail: () {}, onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    // 温度 + 必须完整落在风速 − 的左侧，不能重叠。
    expect(tester.getRect(find.text('+').first).right,
        lessThan(tester.getRect(find.text('−').last).left));
  });

  testWidgets('bgMap 按数值阈值给节点着色，spacer/sizedBox 正常占位不溢出', (
    WidgetTester tester,
  ) async {
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_threshold',
      title: '阈值测试',
      entities: <HaEntityStateModel>[
        _entity('sensor.temp_p_2_1', '32', name: '温度'),
      ],
    );
    final DeviceCardConfig card = DeviceCardConfig(
      layout: CardLayoutNode.fromJson(<String, dynamic>{
        'type': 'column',
        'children': <dynamic>[
          <String, dynamic>{
            'type': 'row',
            'bg': '{s:temp_p_2_1}',
            'bgMap': '>=30=#FF5252,default=#4CAF50',
            'bgRadius': 8,
            'crossAlign': 'center',
            'children': <dynamic>[
              <String, dynamic>{'type': 'text', 'value': '{s:temp_p_2_1|>=30=高温,default=常温}°C', 'size': 14},
              <String, dynamic>{'type': 'spacer', 'flex': 2},
              <String, dynamic>{'type': 'sizedBox', 'width': 10, 'height': 4},
              <String, dynamic>{'type': 'text', 'value': '尾', 'size': 12},
            ],
          },
        ],
      }),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 320,
            height: 120,
            child: JsonCardRenderer(
              group: group,
              card: card,
              typeKey: 'sensor',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('高温°C'), findsOneWidget);
    expect(find.text('尾'), findsOneWidget);
    // 阈值命中 >=30 → 红色背景；default 不应覆盖已命中的规则。
    final DecoratedBox decorated = tester.widget<DecoratedBox>(
      find.byWidgetPredicate((Widget w) => w is DecoratedBox && w.decoration is BoxDecoration &&
          (w.decoration as BoxDecoration).color == const Color(0xFFFF5252)),
    );
    expect((decorated.decoration as BoxDecoration).borderRadius, BorderRadius.circular(8));
    expect(tester.takeException(), isNull);
  });

  testWidgets('bg + padding 写同一节点：背景铺满含 padding 区，内容按 padding 缩进', (
    WidgetTester tester,
  ) async {
    // 覆现用户场景：单个 column 同时写 bg/bgMap + padding，
    // 不再套两层。要求背景覆盖整个节点（含 padding），文本只占内容区。
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_pad_bg',
      title: '电量',
      entities: <HaEntityStateModel>[
        _entity('sensor.x_battery_level_p_2_1003', '85', name: '电量'),
      ],
    );
    final DeviceCardConfig card = DeviceCardConfig(
      color: '#4dd4ac',
      layout: CardLayoutNode.fromJson(<String, dynamic>{
        'type': 'column',
        'bg': '{s:battery_level_p_2_1003}',
        'bgMap': '>=75=#00BFFF,default=#E30B5C',
        'bgRadius': 12,
        'padding': <double>[20, 15],
        'children': <dynamic>[
          <String, dynamic>{'type': 'text', 'value': '内容', 'size': 14},
        ],
      }),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 200,
            height: 100,
            child: JsonCardRenderer(
              group: group, card: card, typeKey: 'sensor',
              onOpenDetail: () {}, onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    final DecoratedBox decorated = tester.widget<DecoratedBox>(
      find.byWidgetPredicate((Widget w) => w is DecoratedBox && w.decoration is BoxDecoration &&
          (w.decoration as BoxDecoration).color == const Color(0xFF00BFFF)),
    );
    final Finder bgFinder = find.byWidget(decorated);
    final Rect bgRect = tester.getRect(bgFinder);
    final Rect textRect = tester.getRect(find.text('内容'));
    // 文本内容相对背景左/上各缩进 padding（20/15），背景本身铺满卡片宽度。
    expect(textRect.left - bgRect.left, 20, reason: '内容左边距应等于 padding[0]');
    expect(textRect.top - bgRect.top, 15, reason: '内容上边距应等于 padding[1]');
    expect(bgRect.width, 200, reason: '背景应铺满卡片宽度，不被 padding 缩小');
    expect(tester.takeException(), isNull);
  });

  testWidgets('休眠设备宽限期内视觉不灰，超时判离线变灰且按钮仍不可点', (
    WidgetTester tester,
  ) async {
    final HaEntityStateModel sleeping = HaEntityStateModel(
      entityId: 'sensor.lock_door_state_p_3_1',
      state: 'unavailable',
      attributes: const <String, dynamic>{'friendly_name': '门锁 门状态'},
      lastKnownState: '已上锁',
      lastKnownAt: DateTime.now(),
    );
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_lock',
      title: '门锁',
      entities: <HaEntityStateModel>[sleeping],
    );
    final List<String> fired = <String>[];
    final DeviceCardConfig card = DeviceCardConfig(
      color: '#7DD3FC',
      sleepGraceSeconds: 3600,
      layout: CardLayoutNode.fromJson(<String, dynamic>{
        'type': 'column',
        'children': <dynamic>[
          <String, dynamic>{
            'type': 'text', 'value': '{last:door_state_p_3_1}',
            'size': 21, 'color': '#E8F4FF',
          },
          <String, dynamic>{
            'type': 'chip', 'label': '上锁', 'onClick': 'toggle@{id:lock_x}',
          },
        ],
      }),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 300,
            height: 188,
            child: JsonCardRenderer(
              group: group, card: card, typeKey: 'sensor',
              onOpenDetail: () {}, onAction: fired.add,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    // 视觉按可用态：文字颜色是配置的 #E8F4FF，而不是主题禁用灰 outline。
    final Text text = tester.widget<Text>(find.text('已上锁'));
    expect(text.style?.color, const Color(0xFFE8F4FF));
    // 交互仍按真实可用性：点 chip 不下发动作。
    await tester.tap(find.text('上锁'));
    await tester.pumpAndSettle();
    expect(fired, isEmpty);
  });

  testWidgets('休眠超时判离线：视觉走灰态、{presence} 显示离线', (
    WidgetTester tester,
  ) async {
    final HaEntityStateModel stale = HaEntityStateModel(
      entityId: 'sensor.lock_door_state_p_3_2',
      state: 'unavailable',
      attributes: const <String, dynamic>{'friendly_name': '门锁'},
      lastKnownState: '已上锁',
      lastKnownAt: DateTime.now().subtract(const Duration(hours: 3)),
    );
    final HaDeviceGroup group = HaDeviceGroup(
      deviceId: 'dev_lock_2',
      title: '门锁',
      entities: <HaEntityStateModel>[stale],
    );
    final DeviceCardConfig card = DeviceCardConfig(
      color: '#7DD3FC',
      sleepGraceSeconds: 60,
      layout: CardLayoutNode.fromJson(<String, dynamic>{
        'type': 'column',
        'children': <dynamic>[
          <String, dynamic>{
            'type': 'text',
            'value': '{presence}',
            'size': 21,
            'color': '#E8F4FF',
          },
        ],
      }),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 300,
            height: 188,
            child: JsonCardRenderer(
              group: group, card: card, typeKey: 'sensor',
              onOpenDetail: () {}, onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    // 离线文案生效（presence 占位符 + offline 规则均可）。
    expect(find.text('离线'), findsOneWidget);
    // 视觉走灰态：文字回退主题 outline，而不是配置色 #E8F4FF。
    final Text text = tester.widget<Text>(find.text('离线'));
    expect(text.style?.color, isNot(const Color(0xFFE8F4FF)));
    expect(tester.takeException(), isNull);
  });
  _hiddenNodeTests();
  _waterLeakTests();
  _doorLockBgTests();
}

/// 门锁背景：原有门状态映射保留，when 比较运算符叠加低电量警告色。
void _doorLockBgTests() {
  const String bgSpec =
      '{last:door_state_p_3_1021|门未关(门超时未关)=#3A1616,门未关（门超时未关）=#3A1616,门未关（门超时未关）_2=#3A1616,门虚掩=#3A2A12,default=#132436,'
      'when=last:battery_level_p_4_1003:<=25=#3A1616,when=last:battery_level_p_10_1:<=25=#3A1616}';
  CardEvalContext ctxFor(String door, String lockBat, String peepBat) => CardEvalContext(
        group: HaDeviceGroup(
          deviceId: 'dev_lock',
          title: '门锁',
          entities: <HaEntityStateModel>[
            _entity('sensor.loock_door_state_p_3_1021', door),
            _entity('sensor.loock_battery_level_p_4_1003', lockBat),
            _entity('sensor.loock_battery_level_p_10_1', peepBat),
          ],
        ),
        card: const DeviceCardConfig(label: 'A', mainFmt: '{v}', subTpl: '{state}', color: '#38BDF8'),
      );

  test('门锁背景：门状态映射保留（已上锁=蓝、门未关=红）', () {
    expect(ctxFor('已上锁', '100', '100').resolve(bgSpec), '#132436');
    expect(ctxFor('门未关(门超时未关)', '100', '100').resolve(bgSpec), '#3A1616');
    expect(ctxFor('门虚掩', '100', '100').resolve(bgSpec), '#3A2A12');
  });

  test('门锁背景：低电量时 when 比较运算符叠加警告色', () {
    expect(ctxFor('已上锁', '24', '100').resolve(bgSpec), '#3A1616',
        reason: '门锁电池24<=25 应覆盖为警告色');
    expect(ctxFor('已上锁', '100', '24').resolve(bgSpec), '#3A1616',
        reason: '猫眼电池24<=25 应覆盖为警告色');
    expect(ctxFor('已上锁', '26', '26').resolve(bgSpec), '#132436',
        reason: '电量26>25 保持默认蓝色');
    expect(ctxFor('门未关(门超时未关)', '24', '100').resolve(bgSpec), '#3A1616');
  });
}

/// 与 deviceTypes.js CARD_LAYOUTS.climate 对齐的布局 JSON（测试用）。
Map<String, dynamic> _acLayoutJson() => <String, dynamic>{
  'type': 'column',
  'fill': true,
  'gap': 8,
  'padding': <double>[12, 10],
  'children': <Map<String, dynamic>>[
    <String, dynamic>{
      'type': 'row', 'gap': 10, 'crossAlign': 'center',
      'children': <Map<String, dynamic>>[
        <String, dynamic>{
          'type': 'icon', 'value': '{icon}', 'size': 24,
          'box': <String, dynamic>{'size': 42, 'radius': 12, 'bg': '{color}26', 'color': '{color}'},
        },
        <String, dynamic>{
          'type': 'column', 'expand': true, 'gap': 2,
          'children': <Map<String, dynamic>>[
            <String, dynamic>{'type': 'text', 'value': '{title}', 'size': 14, 'weight': 700, 'maxLines': 1},
            <String, dynamic>{'type': 'text', 'value': '{state|cool=制冷,dry=除湿,fan_only=送风,heat=制热,off=已关闭,auto=自动} · 湿度 {attr.current_humidity}%', 'size': 12, 'color': '{color}', 'maxLines': 1},
          ],
        },
        <String, dynamic>{
          'type': 'chip', 'round': true, 'icon': 'power_settings_new', 'size': 40,
          'style': '{state|off=normal,on=active}', 'color': '{color}',
          'onClick': 'toggle@{primary.entityId}',
        },
      ],
    },
    <String, dynamic>{
      'type': 'row', 'gap': 8, 'crossAlign': 'center', 'mainAlign': 'spaceBetween',
      'children': <Map<String, dynamic>>[
        <String, dynamic>{
          'type': 'column', 'gap': 1, 'crossAlign': 'start',
          'children': <Map<String, dynamic>>[
            <String, dynamic>{'type': 'text', 'value': '当前温度', 'size': 11, 'color': 'outline', 'maxLines': 1},
            <String, dynamic>{'type': 'text', 'value': '{attr.current_temperature}°C', 'size': 28, 'weight': 700, 'color': '{color}', 'maxLines': 1},
          ],
        },
        <String, dynamic>{
          'type': 'column', 'gap': 1, 'crossAlign': 'center',
          'children': <Map<String, dynamic>>[
            <String, dynamic>{'type': 'text', 'value': '目标温度', 'size': 11, 'color': 'outline', 'maxLines': 1},
            <String, dynamic>{
              'type': 'row', 'gap': 4, 'crossAlign': 'center',
              'children': <Map<String, dynamic>>[
                <String, dynamic>{'type': 'chip', 'label': '−', 'size': 16, 'height': 34, 'enabledWhen': '{state}!=off', 'onClick': 'climateTemp@{primary.entityId}:-0.5'},
                <String, dynamic>{'type': 'text', 'value': '{attr.temperature}°C', 'size': 20, 'weight': 700, 'color': '{color}', 'maxLines': 1},
                <String, dynamic>{'type': 'chip', 'label': '+', 'size': 16, 'height': 34, 'enabledWhen': '{state}!=off', 'onClick': 'climateTemp@{primary.entityId}:+0.5'},
              ],
            },
          ],
        },
        <String, dynamic>{
          'type': 'column', 'gap': 1, 'crossAlign': 'center',
          'children': <Map<String, dynamic>>[
            <String, dynamic>{'type': 'text', 'value': '风速', 'size': 11, 'color': '#EF8CD1', 'maxLines': 1},
            <String, dynamic>{
              'type': 'row', 'gap': 4, 'crossAlign': 'center',
              'children': <Map<String, dynamic>>[
                <String, dynamic>{'type': 'chip', 'label': '−', 'size': 16, 'height': 34, 'enabledWhen': '{state}!=off', 'onClick': 'climateFan@{primary.entityId}:-1'},
                <String, dynamic>{'type': 'text', 'value': '{attr.fan_mode}', 'size': 15, 'weight': 700, 'color': '#EF8CD1', 'maxLines': 1},
                <String, dynamic>{'type': 'chip', 'label': '+', 'size': 16, 'height': 34, 'enabledWhen': '{state}!=off', 'onClick': 'climateFan@{primary.entityId}:+1'},
              ],
            },
          ],
        },
      ],
    },
    <String, dynamic>{
      'type': 'wrap', 'gap': 6,
      'children': <Map<String, dynamic>>[
        <String, dynamic>{'type': 'chip', 'label': '{state|cool=制冷,dry=除湿,fan_only=送风,heat=制热,off=已关闭,auto=自动}', 'size': 12, 'height': 28, 'color': '{color}', 'enabledWhen': '{state}!=off', 'onClick': 'climateMode@{primary.entityId}'},
        <String, dynamic>{'type': 'chip', 'label': '{attr.fan_mode}', 'size': 12, 'height': 28, 'color': '{color}', 'enabledWhen': '{state}!=off', 'onClick': 'climateFan@{primary.entityId}'},
        <String, dynamic>{'type': 'chip', 'label': '{s:_eco_p_2_7|on=✓ 节能,off=节能}', 'size': 12, 'height': 28, 'color': '{s:_eco_p_2_7|on=#2f9cff,off=outline}', 'enabledWhen': '{state}!=off', 'onClick': 'toggle@{id:_eco_p_2_7}'},
        <String, dynamic>{'type': 'chip', 'label': '{s:_sleep_mode_p_2_11|on=✓ 睡眠,off=睡眠}', 'size': 12, 'height': 28, 'color': '{s:_sleep_mode_p_2_11|on=#2f9cff,off=outline}', 'enabledWhen': '{state}!=off', 'onClick': 'toggle@{id:_sleep_mode_p_2_11}'},
        <String, dynamic>{'type': 'chip', 'label': '{s:_un_straight_blowing_p_2_15|on=✓ 防直吹,off=防直吹}', 'size': 12, 'height': 28, 'color': '{s:_un_straight_blowing_p_2_15|on=#2f9cff,off=outline}', 'enabledWhen': '{state}!=off', 'onClick': 'toggle@{id:_un_straight_blowing_p_2_15}'},
      ],
    },
  ],
};

// ---- 隐藏节点不占位：wrap 与 _spaced(row/column) 都要在生成 children 前过滤 ----

HaDeviceGroup _hiddenNodeGroup() => HaDeviceGroup(
      deviceId: 'dev_hidden_node',
      title: '隐藏节点测试',
      entities: <HaEntityStateModel>[
        _entity('switch.demo', 'off', name: '演示开关'),
      ],
    );

DeviceCardConfig _hiddenNodeCard(CardLayoutNode layout) => DeviceCardConfig(
      label: 'A', mainFmt: '{v}', subTpl: '{state}', color: '#4dd4ac', layout: layout,
    );

// visibleWhen 用 {state}=on；group 里实体 state=off，故这 2 个 chip 条件不成立。
List<dynamic> _hiddenNodeChildren() => <dynamic>[
      <String, dynamic>{'type': 'chip', 'label': 'A可见', 'size': 14, 'height': 40},
      <String, dynamic>{'type': 'chip', 'label': 'B隐藏', 'size': 14, 'height': 40, 'visibleWhen': '{state}=on'},
      <String, dynamic>{'type': 'chip', 'label': 'C隐藏', 'size': 14, 'height': 40, 'visibleWhen': '{state}=on'},
    ];

void _hiddenNodeTests() {
  testWidgets('wrap 隐藏节点不占位：3 个 chip 隐藏 2 个，Wrap.children 只剩 1 个', (WidgetTester tester) async {
    final CardLayoutNode layout = CardLayoutNode.fromJson(<String, dynamic>{
      'type': 'wrap', 'gap': 12, 'children': _hiddenNodeChildren(),
    });
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 300,
            height: 188,
            child: JsonCardRenderer(
              group: _hiddenNodeGroup(), card: _hiddenNodeCard(layout), typeKey: 'test',
              onOpenDetail: () {}, onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final Wrap wrap = tester.widget<Wrap>(find.byType(Wrap).first);
    expect(wrap.children.length, 1, reason: '隐藏的 chip 不应作为子节点参与 spacing 排版');
    expect(find.text('A可见'), findsOneWidget);
    expect(find.text('B隐藏'), findsNothing);
    expect(find.text('C隐藏'), findsNothing);
  });

  testWidgets('row 隐藏节点不占位：3 个 chip 隐藏 2 个，Flex.children 只剩 1 个（无 gap）', (WidgetTester tester) async {
    final CardLayoutNode layout = CardLayoutNode.fromJson(<String, dynamic>{
      'type': 'row', 'gap': 12, 'children': _hiddenNodeChildren(),
    });
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 300,
            height: 188,
            child: JsonCardRenderer(
              group: _hiddenNodeGroup(), card: _hiddenNodeCard(layout), typeKey: 'test',
              onOpenDetail: () {}, onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final Flex flex = tester.widget<Flex>(
      find.byWidgetPredicate((Widget w) => w is Flex && w.direction == Axis.horizontal).first,
    );
    expect(flex.children.length, 1, reason: '隐藏 chip 及其前后的 gap 都不应生成');
    expect(find.text('A可见'), findsOneWidget);
    expect(find.text('B隐藏'), findsNothing);
  });
}

/// 水浸卫士：电量/工作正常大字 + 浸没告警，全部取自功能后缀，不硬编码设备 ID。
void _waterLeakTests() {
  HaDeviceGroup waterLeakGroup({String submersion = 'off', String battery = '100'}) =>
      HaDeviceGroup(
        deviceId: 'dev_water_leak',
        title: '小米水浸卫士2',
        entities: <HaEntityStateModel>[
          _entity('binary_sensor.x_submersion_state_p_2_1006', submersion, name: '浸没状态'),
          _entity('binary_sensor.x_submersion_state_top_p_2_1123', 'off', name: '淋水状态'),
          _entity('sensor.x_status_p_2_1004', '设备通讯正常', name: '工作状态'),
          _entity('sensor.x_battery_level_p_3_1003', battery, name: '电池电量'),
        ],
      );

  CardLayoutNode waterLeakLayout() => CardLayoutNode.fromJson(<String, dynamic>{
        'type': 'column',
        'gap': 8,
        'children': <dynamic>[
          <String, dynamic>{
            'type': 'row',
            'children': <dynamic>[
              <String, dynamic>{
                'type': 'text',
                'value': '{s:_submersion_state_p_2_1006|on=浸水告警,off=浸没正常}',
                'colorMap': '浸水告警=#FF7043,浸没正常=#34D399,default=#A78BFA',
              },
            ],
          },
          <String, dynamic>{
            'type': 'text',
            'value': '{s:_battery_level_p_3_1003}%',
            'size': 34,
            'color': '{s:_battery_level_p_3_1003|>=50=#34D399,>=20=#FBBF24,default=#FF7043}',
          },
          <String, dynamic>{
            'type': 'text',
            'value': '{s:_status_p_2_1004|设备通讯正常=正常,unknown=异常,unavailable=离线,default=异常}',
            'size': 30,
            'colorMap': '正常=#34D399,异常=#FF7043,离线=#A78BFA,default=#A78BFA',
          },
        ],
      });

  Future<void> pumpLeak(WidgetTester tester, {String submersion = 'off', String battery = '100'}) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 300,
            height: 200,
            child: JsonCardRenderer(
              group: waterLeakGroup(submersion: submersion, battery: battery),
              card: DeviceCardConfig(label: 'A', mainFmt: '{v}', subTpl: '{state}', color: '#38BDF8', layout: waterLeakLayout()),
              typeKey: 'water_leak',
              onOpenDetail: () {},
              onAction: (_) {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('水浸卫士：电量与工作正常显示大字，未浸水时状态为浸没正常', (WidgetTester tester) async {
    await pumpLeak(tester);
    expect(find.text('100%'), findsOneWidget);
    expect(find.text('正常'), findsOneWidget);
    expect(find.text('浸没正常'), findsOneWidget);
    final Text battery = tester.widget<Text>(find.text('100%'));
    expect(battery.style?.color, const Color(0xFF34D399), reason: '电量100应按>=50映射绿色');
  });

  testWidgets('水浸卫士：浸水告警时状态切换为浸水告警且变红，低电量变橙', (WidgetTester tester) async {
    await pumpLeak(tester, submersion: 'on', battery: '30');
    expect(find.text('浸水告警'), findsOneWidget);
    expect(find.text('30%'), findsOneWidget);
    final Text alarm = tester.widget<Text>(find.text('浸水告警'));
    expect(alarm.style?.color, const Color(0xFFFF7043));
    final Text battery = tester.widget<Text>(find.text('30%'));
    expect(battery.style?.color, const Color(0xFFFBBF24), reason: '电量30应按>=20映射橙色');
  });

  test('水浸/淋水任一告警时卡片背景 resolve 为警告色（OR 逻辑）', () {
    const String bgSpec = '{s:_submersion_state_p_2_1006|off=#00000000,on=#FF704326,when=s:_submersion_state_top_p_2_1123:on=#FF704326}';
    CardEvalContext bgCtx({required String submersion, required String topLeak}) => CardEvalContext(
          group: HaDeviceGroup(
            deviceId: 'dev_water_leak',
            title: '小米水浸卫士2',
            entities: <HaEntityStateModel>[
              _entity('binary_sensor.x_submersion_state_p_2_1006', submersion),
              _entity('binary_sensor.x_submersion_state_top_p_2_1123', topLeak),
            ],
          ),
          card: const DeviceCardConfig(label: 'A', mainFmt: '{v}', subTpl: '{state}', color: '#38BDF8'),
        );
    expect(bgCtx(submersion: 'off', topLeak: 'off').resolve(bgSpec), '#00000000');
    expect(bgCtx(submersion: 'on', topLeak: 'off').resolve(bgSpec), '#FF704326');
    expect(bgCtx(submersion: 'off', topLeak: 'on').resolve(bgSpec), '#FF704326',
        reason: '淋水 on 也要让卡片背景偏警告色');
    expect(bgCtx(submersion: 'on', topLeak: 'on').resolve(bgSpec), '#FF704326');
  });
}
