import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:pscreen_home/core/server/server_api.dart';
import 'package:pscreen_home/features/home/data/device_type_store.dart';
import 'package:pscreen_home/features/home/domain/models/device_type_dictionary.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _SequenceClient extends http.BaseClient {
  _SequenceClient(this._bodies);

  final List<String> _bodies;
  int calls = 0;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final int index = calls < _bodies.length ? calls : _bodies.length - 1;
    calls++;
    final List<int> bytes = utf8.encode(_bodies[index]);
    return http.StreamedResponse(
      Stream<List<int>>.value(bytes),
      200,
      headers: <String, String>{'content-type': 'application/json'},
    );
  }
}

const String _okBody =
    '{"code":0,"data":{"types":[{"key":"light","name":"灯"}],'
    '"manualClassification":{"dev1":"light"},"autoClassification":{},"classification":{}}}';
const String _failBody = '{"code":500,"msg":"服务端请求超时"}';

ServerApiClient _client(http.BaseClient httpClient) =>
    ServerApiClient(baseUrl: 'http://8.163.140.176:3000', client: httpClient);

void main() {
  setUp(() async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
  });

  test('启动拉取失败后冷却期内不重复请求，冷却后可重试成功并写缓存', () async {
    final _SequenceClient httpClient = _SequenceClient(<String>[_failBody, _okBody]);
    final DeviceTypeStore store = DeviceTypeStore(_client(httpClient), retryCooldown: Duration.zero);

    expect(await store.refresh(), isFalse);
    expect(store.isLoaded, isFalse);
    expect(httpClient.calls, 1);

    expect(await store.refresh(), isTrue);
    expect(store.isLoaded, isTrue);
    expect(httpClient.calls, 2);
    expect(store.dictionary.classifiedTypeOf('dev1'), 'light');
    expect(DeviceTypeDictionary.active.classifiedTypeOf('dev1'), 'light');

    final SharedPreferences prefs = await SharedPreferences.getInstance();
    expect(prefs.getString('device_types_cache_v1'), contains('manualClassification'));
  });

  test('默认冷却期内失败不会立刻重试，避免心跳风暴', () async {
    final _SequenceClient httpClient = _SequenceClient(<String>[_failBody, _okBody]);
    final DeviceTypeStore store = DeviceTypeStore(_client(httpClient));

    expect(await store.refresh(), isFalse);
    expect(await store.refresh(), isFalse);
    expect(httpClient.calls, 1);
  });

  test('restoreCache 从本地缓存恢复字典，避免退回默认卡', () async {
    final SharedPreferences prefs = await SharedPreferences.getInstance();
    await prefs.setString(
      'device_types_cache_v1',
      jsonEncode(<String, dynamic>{
        'types': <Map<String, dynamic>>[
          <String, dynamic>{'key': 'light', 'name': '灯'},
        ],
        'manualClassification': <String, String>{'dev1': 'light'},
      }),
    );

    final _SequenceClient httpClient = _SequenceClient(<String>[_failBody]);
    final DeviceTypeStore store = DeviceTypeStore(_client(httpClient));
    expect(store.isLoaded, isFalse);

    await store.restoreCache();
    expect(store.isLoaded, isTrue);
    expect(store.dictionary.classifiedTypeOf('dev1'), 'light');
    expect(DeviceTypeDictionary.active.classifiedTypeOf('dev1'), 'light');
  });
}
