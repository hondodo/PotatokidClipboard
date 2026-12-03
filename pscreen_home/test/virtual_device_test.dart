import 'package:flutter_test/flutter_test.dart';
import 'package:pscreen_home/features/home/domain/models/device_type_dictionary.dart';
import 'package:pscreen_home/features/home/domain/models/virtual_device.dart';

/// 自有设备虚拟实体测试：TV端 / ESP32-S3 / ESP32-C6 不是 HA 设备，
/// 由服务端投影后随类型字典下发，App 解析后注入首页 registry + states。
void main() {
  Map<String, dynamic> rawVirtual({
    required String group,
    required String machineId,
    required String typeKey,
    required String home,
    required String room,
  }) {
    return <String, dynamic>{
      'entityId': 'virtual.${group}_$machineId',
      'deviceId': 'vdev_$machineId',
      'machineId': machineId,
      'group': group,
      'name': '测试设备',
      'typeKey': typeKey,
      'home': home,
      'room': room,
      'state': 'online',
      'attributes': <String, dynamic>{
        'machine_id': machineId,
        'fwTarget': group == 'esp32_s3' ? 'esp32s3' : '',
        'kind': group == 'tv_terminal' ? 'tv' : '',
      },
      'visible': null,
    };
  }

  test('fromApiJson 解析 virtualDevices 且按 group 分类', () {
    final DeviceTypeDictionary dict = DeviceTypeDictionary.fromApiJson(
      <String, dynamic>{
        'virtualDevices': <dynamic>[
          rawVirtual(
            group: 'tv_terminal',
            machineId: 'm1',
            typeKey: 'tv_terminal',
            home: '棠德304',
            room: '客厅',
          ),
          rawVirtual(
            group: 'esp32_s3',
            machineId: 'm2',
            typeKey: 'esp32_s3',
            home: '',
            room: '',
          ),
        ],
        'autoClassification': <String, dynamic>{
          'vdev_m1': 'tv_terminal',
          'vdev_m2': 'esp32_s3',
        },
      },
    );

    expect(dict.virtualDevices.length, 2);
    final VirtualDevice tv = dict.virtualDevices.first;
    expect(tv.group, 'tv_terminal');
    expect(tv.entityId, 'virtual.tv_terminal_m1');
    expect(tv.deviceId, 'vdev_m1');
    expect(tv.home, '棠德304');
    expect(tv.room, '客厅');
    expect(tv.isOnline, isTrue);
    expect(tv.attributes['machine_id'], 'm1');

    // 分类映射命中：走通用卡片渲染。
    expect(dict.classifiedTypeOf('vdev_m1'), 'tv_terminal');
    expect(dict.classifiedTypeOf('vdev_m2'), 'esp32_s3');
  });

  test('解析服务端下发的休眠语义：lastSeen / sleepSec / sleeping', () {
    final DeviceTypeDictionary dict = DeviceTypeDictionary.fromApiJson(
      <String, dynamic>{
        'virtualDevices': <dynamic>[
          <String, dynamic>{
            ...rawVirtual(
              group: 'esp32_c6',
              machineId: 'c6',
              typeKey: 'esp32_c6',
              home: '棠德304',
              room: '客厅',
            ),
            'state': 'unavailable',
            'lastSeen': 1796294540670,
            'sleepSec': 1800,
            'sleeping': true,
            'attributes': <String, dynamic>{
              'lastSeen': 1796294540670,
              'sleepSec': 1800,
              'sleeping': true,
            },
          },
        ],
      },
    );
    final VirtualDevice c6 = dict.virtualDevices.single;
    expect(c6.sleepSec, 1800);
    expect(c6.sleeping, isTrue);
    expect(
      c6.lastSeen?.millisecondsSinceEpoch,
      1796294540670,
      reason: '最后上报时刻要作为卡片休眠宽限的计时起点',
    );
  });

  test('缺省 virtualDevices 时字典保持空列表（兼容旧服务端）', () {
    final DeviceTypeDictionary dict = DeviceTypeDictionary.fromApiJson(
      <String, dynamic>{},
    );
    expect(dict.virtualDevices, isEmpty);
  });

  test('areaName 只由 home/room 构造，设备名的空格不会拆出幽灵家庭', () {
    // 设备名含空格，若拿它兜底，HaArea.homeName 会拆出「棠德」「ESP32-S3」这样的家庭。
    final VirtualDevice unassigned = VirtualDevice(
      entityId: 'virtual.esp32_s3_x',
      deviceId: 'vdev_x',
      machineId: 'x',
      group: 'esp32_s3',
      name: '棠德 ESP32-S3',
      typeKey: 'esp32_s3',
      home: '',
      room: '',
      state: 'online',
    );
    // 无归属：不带空格的占位名 → homeName 为空，不产生家庭标签。
    expect(unassigned.areaName, '未分配设备');
    expect(unassigned.areaName.contains(' '), isFalse);

    final VirtualDevice homeOnly = VirtualDevice(
      entityId: 'virtual.tv_terminal_y',
      deviceId: 'vdev_y',
      machineId: 'y',
      group: 'tv_terminal',
      name: 'ESP32-S3 小屏',
      typeKey: 'tv_terminal',
      home: '棠德304',
      room: '',
      state: 'online',
    );
    // 只有家庭：补占位房间，保证首空格前是真实家庭名「棠德304」。
    expect(homeOnly.areaName, '棠德304 未分配房间');

    final VirtualDevice full = VirtualDevice(
      entityId: 'virtual.tv_terminal_z',
      deviceId: 'vdev_z',
      machineId: 'z',
      group: 'tv_terminal',
      name: '棠德304电视',
      typeKey: 'tv_terminal',
      home: '棠德304',
      room: '客厅',
      state: 'online',
    );
    expect(full.areaName, '棠德304 客厅');
  });

  test('areaId 按归属分组：同归属共享一个 area，不再每台设备一个同名房间', () {
    VirtualDevice make(String id, String home, String room) => VirtualDevice(
          entityId: 'virtual.esp32_s3_$id',
          deviceId: 'vdev_$id',
          machineId: id,
          group: 'esp32_s3',
          name: '设备 $id',
          typeKey: 'esp32_s3',
          home: home,
          room: room,
          state: 'online',
        );
    // 11 台未归属设备 → 同一个 areaId，房间栏只出一个「未分配设备」chip。
    expect(make('a', '', '').areaId, make('b', '', '').areaId);
    expect(make('a', '', '').areaId, 'varea:未分配设备');
    // 同家庭同房间也共享；不同房间 / 不同家庭分开。
    expect(make('c', '棠德304', '客厅').areaId,
        make('d', '棠德304', '客厅').areaId);
    expect(make('c', '棠德304', '客厅').areaId,
        isNot(make('e', '棠德304', '卧室').areaId));
    expect(make('c', '棠德304', '客厅').areaId,
        isNot(make('f', '薯仔4号的家', '客厅').areaId));
  });

  test('小米盒子不会出现在虚拟设备里（只在 HA catalog）', () {
    final DeviceTypeDictionary dict = DeviceTypeDictionary.fromApiJson(
      <String, dynamic>{
        'virtualDevices': <dynamic>[
          rawVirtual(
            group: 'tv_terminal',
            machineId: 'm1',
            typeKey: 'tv_terminal',
            home: '',
            room: '',
          ),
        ],
      },
    );
    expect(
      dict.virtualDevices.any((VirtualDevice v) => v.group == 'tv_box'),
      isFalse,
    );
    expect(dict.virtualDevices.first.group, 'tv_terminal');
  });
}
