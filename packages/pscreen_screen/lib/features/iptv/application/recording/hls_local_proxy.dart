import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:developer' as developer;
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:dio/dio.dart';
import 'package:pscreen_screen/features/iptv/application/recording/hls_playlist.dart';

/// 一次 playlist 拉取的结果：[text] 是响应体，[realUri] 是 Dio 跟随 302
/// 之后的最终地址。带鉴权跳转的源（如广电源 302 到带 jsbt/jsbk 的地址）
/// 必须以 [realUri] 作 base 拼分片，否则分片会落在跳转前的域名上导致 404。
class _FetchedPlaylist {
  const _FetchedPlaylist(this.text, this.realUri);
  final String text;
  final Uri realUri;
}

/// App 进程内的 HLS 本地代理（纯 Dart，无原生依赖）。
///
/// 定位：**不是**云端 relay 的替代品。relay（`.env` 的 `REPLY_SOURCE`）是特定
/// 链接的必经可达通道，改写仍发生在播放器入口之前、原样保留。本代理只面对
/// 「已经确定下来的最终地址」（relay 地址或原始地址），做一件事：
/// **对上游拉一次，缓存分片，再分发给播放器和录制** —— 把原本的两路外网
/// （播放器一路 + 录制一路）合并成一路，消除录制时的带宽争用卡顿。
///
/// 工作模型：
/// - `bind(finalUrl)` 在播放器 open 前调用，设置上游最终地址并清空缓存；
/// - 播放器 `open(playlistUrl)`（本地地址 http://127.0.0.1:PORT/live.m3u8）；
/// - 录制 controller 的 fetch 也指向本代理；
/// - m3u8 里的分片 URL 被重写成本地 `seg/<md5(归一化后的分片URL)>`，
///   播放器与录制请求同一分片时命中同一缓存条目；
/// - single-flight：同一分片的并发请求合并为一个上游请求；
/// - 缓存按当前 m3u8 窗口修剪，避免无限增长。
///
/// 带鉴权跳转的源（广电源等）：上游 m3u8 会 302 到带 jsbt/jsbk 签名的新地址，
/// 且每次跳转的 IP/签名都不同。代理用 Dio 跟随后的 [Response.realUri] 作 base
/// 拼分片，并把鉴权参数继承到分片 URL；缓存 key/hash 会剔除动态签名参数，
/// 保证同一分片跨签名命中同一条目、本地 URL 不随签名变化。
///
/// 失败降级：任何启动/拉流异常都不向上传播——调用方回退直连原地址，
/// 保证"代理坏了也不影响播放"。
class HlsLocalProxy {
  HlsLocalProxy._();

  static final HlsLocalProxy instance = HlsLocalProxy._();

  /// 诊断日志回调；未设置时回落 dart:developer.log。
  void Function(String message)? onDiagnostic;

  void _diag(String message) {
    final String line = '[HlsProxy] $message';
    final void Function(String message)? sink = onDiagnostic;
    if (sink != null) {
      sink(line);
      return;
    }
    developer.log(line, name: 'HlsProxy');
  }

  HttpServer? _server;
  int _port = 0;

  /// 当前上游最终地址（relay 改写后的地址，或直连的原始地址）。
  String? _upstream;
  Uri? _upstreamUri;

  /// 分片缓存：key = 逻辑 key（剔除动态签名），value = 字节。
  final LinkedHashMap<String, List<int>> _segmentCache =
      LinkedHashMap<String, List<int>>();

  /// hash(逻辑 key) → 上游分片「实际可访问 URL」（含当次签名）的登记。
  /// 每次重写 playlist 都会刷新为最新签名 URL，播放器拿到的本地 hash 不变。
  final Map<String, String> _hashToUrl = <String, String>{};

  /// single-flight：同一逻辑分片的并发拉取合并。
  final Map<String, Future<List<int>>> _inflight =
      <String, Future<List<int>>>{};

  /// 与 [_inflight] 一一对应的取消令牌。切源时取消旧源分片请求，
  /// 否则旧片下载完成后会把字节写进新源缓存并继续抢带宽。
  final Map<String, CancelToken> _segmentCancelTokens = <String, CancelToken>{};

  /// 切源代号：bind / invalidate / stop 时递增。
  ///
  /// 所有跨 await 的异步结果在写回缓存或状态前必须核对代号。否则会出现
  /// 「已 bind 到 B 台，但 A 台的 playlist 请求完成并回写」的竞态——现场
  /// 表现就是切到珠江台后先播了几秒广州新闻（2026-12-03 真机日志）。
  int _generation = 0;

  /// 当前窗口里所有分片的逻辑 key（重写 playlist 时重建），用于修剪缓存。
  Set<String> _activeHashes = <String>{};

  /// 当前窗口分片的播放顺序。播放器只看到已完成分片，并隐藏尾部安全水位。
  List<String> _activeOrderedHashes = <String>[];

  /// 以 2 秒分片计算，隐藏尾部 3 片约等于 6 秒安全距离。
  /// 真实窗口更短时按实际可用数量降级，不会人为等待到 6 秒。
  static const int _playbackSafetySegments = 3;
  static const int _startupMinSegments = 2;
  static const Duration _startupBufferTimeout = Duration(seconds: 8);
  bool _startupReady = false;

  /// playlist 拉取的短 TTL 缓存：播放器与录制在 1 秒内的重复请求只拉一次上游。
  DateTime? _playlistAt;
  String? _playlistText;
  bool _playlistTextSafeForPlayback = false;
  Future<String>? _playlistInflight;
  CancelToken? _playlistCancelToken;
  static const Duration _playlistTtl = Duration(seconds: 1);

  /// 最近一次重写时算出的播放视图参数，只用于诊断日志：
  /// [_lastVisibleCount] 是播放器实际可见片数（体现安全水位），
  /// [_lastCompletedPrefix] 是当前窗口已连续缓存数。
  int _lastVisibleCount = 0;
  int _lastCompletedPrefix = 0;

  /// 分片「内容 MD5」出现次数（纯诊断，切台不清空，便于跨台比对）。
  ///
  /// 电视源里插入广告的常见做法是：分片序号照常递增，但插播的那几片
  /// 来自另一个地址、且每次都是同一段视频。它们的内容 MD5 会重复出现。
  /// 日志里「不同分片位置但内容相同」的行尾会打 <<<REPEAT。
  /// 单纯同片重下（看门狗原地重载会清缓存）只标 redownload，不算广告。
  final Map<String, int> _segmentMd5Counts = <String, int>{};

  /// 每个内容 MD5 首次出现的位置标识（host+path+分片 tag）。
  /// 用它区分「同一片被重新下载」与「同一段视频插到了另一个片位」。
  final Map<String, String> _segmentMd5FirstSite = <String, String>{};

  /// 连续失败熔断：达到阈值后 [isUsable] 转 false，调用方回退直连。
  int _consecutiveFailures = 0;
  static const int _maxFailures = 3;

  /// 窗口预热：每次重写 playlist 后，后台把窗口内尚未缓存的分片提前拉进来，
  /// 让播放器请求时直接命中本地缓存。没有它时，只有录制在顺带预热窗口
  /// （录制 poll 会拉全部落后分片）；不录制时缓存长期只有 4~5 片，播放器
  /// 按需单片回源，偶发网络抖动即表现为 1~2s 卡顿（2026-11-20 实测）。
  ///
  /// 预热失败静默（只记诊断日志），绝不影响播放；与播放器请求共享
  /// single-flight（_inflight），不会重复回源。
  ///
  /// 并发 4：单片 400KB 走公网要 1~2.5s，并发 2 的填充速率仅勉强跟上窗口
  /// 每 2s 进 1 片，一次抖动就欠账，cache 常年停在 5~7 填不满 8（11-20 实测）。
  static const int _warmupMaxConcurrent = 4;
  int _warmupRunning = 0;
  final List<MapEntry<String, String>> _warmupQueue =
      <MapEntry<String, String>>[];
  final Set<String> _warmupQueued = <String>{};

  /// 预热失败次数：同一片最多重试 [_warmupMaxRetries] 次，避免无限打上游；
  /// 滑出窗口后清理。播放器真要这片时仍会走 [_getSegment] 正常回源兜底，
  /// 所以放弃预热不影响播放。
  static const int _warmupMaxRetries = 2;
  final Map<String, int> _warmupFailCount = <String, int>{};

  // 历史背景：这里曾有 _playlistKeepSegments 把 relay 的 8 片窗口再裁到尾部 6 片，
  // 目的是压缩 mpv 重载时"从第一行重播"的回退量、并给录制留锚点。
  //
  // 2026-11-20 实测确认这是周期性卡顿的根因，已移除裁剪、完整透传 relay 窗口：
  // - relay 侧 LIVE_HIDE_TAIL=4 已把播放器放在产出边缘后方约 8s 吸收抖动，
  //   代理再掐头部等于双重压缩：窗口只剩 12s，播放器每隔 4s 贴到尾部等新片浮出，
  //   表现为 1.4~2.8s 周期性卡顿；
  // - A/B 验证：直连（无代理）不卡、保留代理但不裁剪（8片->8片）也不卡；
  // - "mpv 每次 open 都从第一行播"的假设未成立，实测不裁剪也没出现重复播放。
  //
  // 若将来重载回退确实困扰，应只在 reload 那一次给短窗口，不要全局裁剪——
  // singleReload 分支在 live_player_widget.dart 的 _openChannel(isReload) 有标记可复用。

  /// 动态签名参数：每次请求都会变（jsbt=时间戳、jsbk=签名、auth/token 等）。
  /// 这类参数不能进缓存 key，也不能用来生成 hash，否则签名一变缓存就永不命中、
  /// 本地分片 URL 每次都不同 → mpv 误判为全新分片、窗口乱跳、反复重载。
  static const Set<String> _authParamKeys = <String>{
    'jsbt',
    'jsbk',
    'auth',
    'token',
    'sign',
    'signature',
    't',
    'st',
    'ts',
    'time',
    'timestamp',
    'nonce',
    'key',
    'k',
    'e',
    'expires',
  };

  final Dio _dio = Dio(
    BaseOptions(
      connectTimeout: const Duration(seconds: 15),
      receiveTimeout: const Duration(seconds: 60),
      headers: const <String, dynamic>{'accept-encoding': 'identity'},
    ),
  );

  bool get isRunning => _server != null;
  bool get isUsable =>
      isRunning && _upstream != null && _consecutiveFailures < _maxFailures;

  /// 本地播放列表地址（交给播放器 open）。
  String get playlistUrl => 'http://127.0.0.1:$_port/live.m3u8';

  /// 本地分片地址前缀（重写 m3u8 的分片行时使用）。
  String get _segmentBaseUrl => 'http://127.0.0.1:$_port/seg/';

  /// 供排障按钮（广告起止标记）写入日志的当前窗口快照。
  /// 只做只读汇总，不改变缓存或请求状态。
  Map<String, Object?> diagnosticSnapshot() {
    final List<String> hashes = _activeOrderedHashes;
    String tagOf(String hash) {
      final String? url = _hashToUrl[hash];
      return url == null ? '-' : _segTag(Uri.tryParse(url));
    }

    final String md5s = hashes
        .map((String hash) {
          final List<int>? bytes = _segmentCache[hash];
          if (bytes == null) return '-';
          return md5.convert(bytes).toString().substring(0, 8);
        })
        .join(',');
    return <String, Object?>{
      'gen': _generation,
      'window': hashes.length,
      'cached': hashes.where(_segmentCache.containsKey).length,
      'firstTag': hashes.isEmpty ? '-' : tagOf(hashes.first),
      'lastTag': hashes.isEmpty ? '-' : tagOf(hashes.last),
      'md5': md5s.isEmpty ? '-' : md5s,
      'upstream': _upstream ?? '',
    };
  }

  /// 启动进程内 HTTP 服务（幂等）。失败返回 false，调用方应回退直连。
  Future<bool> ensureStarted() async {
    if (_server != null) return true;
    try {
      final HttpServer server = await HttpServer.bind(
        InternetAddress.loopbackIPv4,
        0,
      );
      _server = server;
      _port = server.port;
      server.listen(
        _handleRequest,
        onError: (Object e) => _diag('server error: $e'),
      );
      _diag('started at $playlistUrl');
      return true;
    } catch (e) {
      _diag('start failed: $e');
      return false;
    }
  }

  /// 供播放器入口调用：确保服务已启动并绑定上游最终地址。
  ///
  /// 返回播放器应 open 的地址 —— 代理可用时是本地 `playlistUrl`，
  /// 否则原样返回 [finalUrl]（回退直连，不影响播放）。
  Future<String> prepare(String finalUrl) async {
    final bool ok = await ensureStarted();
    if (!ok) return finalUrl;
    bind(finalUrl);
    return playlistUrl;
  }

  /// 绑定上游最终地址。每次播放器 open 新源时调用，源变化时清空缓存。
  void bind(String finalUrl) {
    final bool changed = _upstream != finalUrl;
    _upstream = finalUrl;
    _upstreamUri = Uri.tryParse(finalUrl);
    _consecutiveFailures = 0;
    _playlistAt = null;
    _playlistText = null;
    _playlistTextSafeForPlayback = false;
    if (changed) {
      // 必须先推进代号再取消请求：在途 job 的 catch 才能据此判定
      // 「这是切源造成的过期请求」而不是真实上游故障。
      _generation++;
      _startupReady = false;
      _segmentCache.clear();
      _hashToUrl.clear();
      _cancelAllRequests();
      _activeHashes = <String>{};
      _activeOrderedHashes = <String>[];
      _clearWarmup();
      _diag('bind upstream=$finalUrl (cache cleared) gen=$_generation');
    }
  }

  /// 清空缓存但保留服务与上游（用于同源 reload）。
  void invalidate() {
    _generation++;
    _startupReady = false;
    _playlistAt = null;
    _playlistText = null;
    _playlistTextSafeForPlayback = false;
    _segmentCache.clear();
    _hashToUrl.clear();
    _cancelAllRequests();
    _activeHashes = <String>{};
    _activeOrderedHashes = <String>[];
    _clearWarmup();
    _diag('invalidate (cache cleared) gen=$_generation');
  }

  /// 取消所有在途上游请求并清掉 single-flight 登记。
  /// 调用前必须先递增 [_generation]。
  void _cancelAllRequests() {
    final CancelToken? playlistToken = _playlistCancelToken;
    if (playlistToken != null && !playlistToken.isCancelled) {
      playlistToken.cancel('source changed');
    }
    _playlistCancelToken = null;
    // 关键：旧 job 仍在 await，若不清空它，新源的 /live.m3u8 请求会
    // 通过 single-flight 直接复用旧 job（这正是切台播错台的入口）。
    _playlistInflight = null;
    for (final CancelToken token in _segmentCancelTokens.values.toList()) {
      if (!token.isCancelled) token.cancel('source changed');
    }
    _segmentCancelTokens.clear();
    _inflight.clear();
  }

  void _clearWarmup() {
    _warmupQueue.clear();
    _warmupQueued.clear();
    _warmupFailCount.clear();
  }

  /// 停止服务（应用退出时调用）。
  Future<void> stop() async {
    final HttpServer? server = _server;
    _server = null;
    _upstream = null;
    _upstreamUri = null;
    _generation++;
    _startupReady = false;
    _segmentCache.clear();
    _hashToUrl.clear();
    _cancelAllRequests();
    _activeHashes = <String>{};
    _activeOrderedHashes = <String>[];
    _clearWarmup();
    _playlistAt = null;
    _playlistText = null;
    _playlistTextSafeForPlayback = false;
    if (server != null) {
      try {
        await server.close(force: true);
      } catch (_) {}
    }
  }

  // ---------------------------------------------------------------------------
  // 录制侧 fetch（注入到 RecordingController）
  // ---------------------------------------------------------------------------

  /// 录制拉 playlist：走代理上游 + 重写。
  /// 代理不可用时回退直连传入的 [url]（改写前原始地址，保持旧行为）。
  Future<String> fetchPlaylistText(Uri url) async {
    final int generation = _generation;
    if (!isUsable) return _defaultText(url);
    try {
      return await _getPlaylistText(safeForPlayback: false);
    } catch (e) {
      if (generation == _generation) _recordFailure();
      _diag('fetchPlaylistText failed: $e');
      return _defaultText(url);
    }
  }

  /// 录制拉分片：传入的是代理重写后的本地 URL，命中缓存直接返回。
  /// 解析不出上游时回退直连传入 URL。
  Future<List<int>> fetchSegmentBytes(Uri url) async {
    final int generation = _generation;
    final String? hash = _localSegmentHash(url);
    final String? upstream = _decodeLocalSegmentUrl(url);
    if (!isUsable || hash == null || upstream == null)
      return _defaultBytes(url);
    try {
      return await _getSegment(hash, upstream, generation: generation);
    } catch (e) {
      if (generation == _generation) _recordFailure();
      _diag('fetchSegmentBytes failed: $e');
      return _defaultBytes(Uri.parse(upstream));
    }
  }

  Future<String> _defaultText(Uri url) async {
    final Response<String> r = await _dio.get<String>(
      url.toString(),
      options: Options(responseType: ResponseType.plain),
    );
    return r.data ?? '';
  }

  /// 拉 playlist 并记住 Dio 跟随 302 后的最终地址。
  /// [Response.realUri] 是重定向后的真实 URI，用它作 base 才能正确拼分片。
  Future<_FetchedPlaylist> _fetchPlaylistWithRealUri(
    Uri url, {
    CancelToken? cancelToken,
  }) async {
    final Response<String> r = await _dio.get<String>(
      url.toString(),
      options: Options(responseType: ResponseType.plain),
      cancelToken: cancelToken,
    );
    return _FetchedPlaylist(r.data ?? '', r.realUri);
  }

  Future<List<int>> _defaultBytes(Uri url, {CancelToken? cancelToken}) async {
    final Response<List<int>> r = await _dio.get<List<int>>(
      url.toString(),
      options: Options(responseType: ResponseType.bytes),
      cancelToken: cancelToken,
    );
    return r.data ?? const <int>[];
  }

  // ---------------------------------------------------------------------------
  // HTTP 请求处理（播放器）
  // ---------------------------------------------------------------------------

  Future<void> _handleRequest(HttpRequest req) async {
    final HttpResponse res = req.response;
    // 请求期间切源会让在途 Dio 请求被取消，这类异常不是上游故障，
    // 绝不能计入熔断——否则一次切台取消 3 个分片就把新源也熔断成 503。
    final int generation = _generation;
    try {
      final String path = req.uri.path;
      if (path == '/live.m3u8') {
        if (!isUsable) {
          res.statusCode = 503;
          await res.close();
          return;
        }
        final String text = await _getPlaylistText(safeForPlayback: true);
        final List<int> bytes = utf8.encode(text);
        res.headers.contentType = ContentType(
          'application',
          'vnd.apple.mpegurl',
          charset: 'utf-8',
        );
        res.headers.add('Cache-Control', 'no-store');
        res.contentLength = bytes.length;
        res.add(bytes);
        await res.close();
        return;
      }
      if (path.startsWith('/seg/')) {
        final String hash = path.substring('/seg/'.length);
        final String? upstream = _hashToUrl[hash];
        if (upstream == null || !isUsable) {
          res.statusCode = 404;
          await res.close();
          return;
        }
        final List<int> bytes = await _getSegment(
          hash,
          upstream,
          generation: generation,
        );
        res.headers.contentType = ContentType('video', 'mp2t');
        res.headers.add('Cache-Control', 'public, max-age=3600');
        res.contentLength = bytes.length;
        res.add(bytes);
        await res.close();
        return;
      }
      res.statusCode = 404;
      await res.close();
    } catch (e) {
      if (generation == _generation) {
        _recordFailure();
        _diag('request ${req.uri} failed: $e');
      } else {
        _diag(
          'stale request ${req.uri} dropped gen=$generation cur=$_generation',
        );
      }
      try {
        res.statusCode = 502;
        await res.close();
      } catch (_) {}
    }
  }

  // ---------------------------------------------------------------------------
  // playlist 拉取与重写
  // ---------------------------------------------------------------------------

  Future<String> _getPlaylistText({
    required bool safeForPlayback,
    int depth = 0,
  }) async {
    final DateTime? at = _playlistAt;
    final String? cached = _playlistText;
    if (cached != null &&
        at != null &&
        DateTime.now().difference(at) < _playlistTtl &&
        (!safeForPlayback || _playlistTextSafeForPlayback)) {
      return cached;
    }
    final Future<String>? flying = _playlistInflight;
    if (flying != null) return flying;

    // 捕获本次代号：await 期间一旦切源，这次的结果（包括异常）全部作废。
    final int generation = _generation;
    final CancelToken token = CancelToken();
    final Future<String> job = _fetchAndRewritePlaylist(
      safeForPlayback: safeForPlayback,
      generation: generation,
      cancelToken: token,
    );
    _playlistInflight = job;
    _playlistCancelToken = token;
    bool stale = false;
    try {
      final String text = await job;
      if (generation != _generation) {
        _diag('discard stale playlist gen=$generation cur=$_generation');
        stale = true;
      } else {
        _playlistText = text;
        _playlistTextSafeForPlayback = safeForPlayback;
        _playlistAt = DateTime.now();
        _consecutiveFailures = 0;
        return text;
      }
    } catch (e) {
      if (generation != _generation) {
        // 切源时 token 被取消，Dio 抛的是取消异常，不是上游真实故障：不熔断。
        _diag('stale playlist request gen=$generation cur=$_generation: $e');
        stale = true;
      } else {
        rethrow;
      }
    } finally {
      // 只能清自己的登记：旧 job 完成时不能抹掉新 job 的 single-flight 引用。
      if (identical(_playlistInflight, job)) _playlistInflight = null;
      if (identical(_playlistCancelToken, token)) _playlistCancelToken = null;
    }
    // 为当前（已切换的）源重新拉一次，绝不把旧台内容交给新台播放器。
    if (stale && depth < 3) {
      return _getPlaylistText(
        safeForPlayback: safeForPlayback,
        depth: depth + 1,
      );
    }
    throw StateError('playlist request superseded repeatedly');
  }

  Future<String> _fetchAndRewritePlaylist({
    required bool safeForPlayback,
    required int generation,
    required CancelToken cancelToken,
  }) async {
    final Uri configured = _upstreamUri!;
    // 用重定向后的真实地址作 base。广电源会 302 到另一 IP + 动态签名，
    // 若用配置地址拼分片会落到错误域名 → 全部 404。
    final _FetchedPlaylist firstFetch = await _fetchPlaylistWithRealUri(
      configured,
      cancelToken: cancelToken,
    );
    // 每个 await 之后都核对代号：切源后的旧结果绝不能落进新源的状态。
    if (generation != _generation) return '';
    final Uri base = firstFetch.realUri;
    if (base != configured) {
      _diag(
        'redirect ${configured.host}${configured.path} -> ${base.host}${base.path}',
      );
    }
    final String original = firstFetch.text;
    final HlsPlaylist first = parsePlaylist(original, base);

    Uri mediaBase = base;
    String mediaText = original;
    if (first.isMaster) {
      // master：展开到选定码率分支（当前口径 = 最低码率，与录制既有逻辑一致）。
      // 分支地址用重定向后的 base resolve；分支本身也可能再 302。
      final Uri variant = first.selectedVariantUrl;
      final _FetchedPlaylist variantFetch = await _fetchPlaylistWithRealUri(
        variant,
        cancelToken: cancelToken,
      );
      if (generation != _generation) return '';
      mediaBase = variantFetch.realUri;
      mediaText = variantFetch.text;
      if (mediaBase != variant) {
        _diag(
          'variant redirect ${variant.host}${variant.path} -> '
          '${mediaBase.host}${mediaBase.path}',
        );
      }
    }

    final HlsPlaylist parsed = parsePlaylist(mediaText, mediaBase);
    if (generation != _generation) return '';
    // 完整透传上游窗口，不再裁头（详见 _playlistKeepSegments 移除说明）。
    // ENDLIST 由 _rewritePlaylist 顺手剔除，直播不能有。
    _rewritePlaylist(mediaText, mediaBase, safeForPlayback: false);
    _pruneCache();
    // 后台预热窗口分片：播放器和录制都还没请求的片提前拉进缓存。
    // 不录制时这是唯一的热源，缺了它缓存长期 4~5 片、播放器按需回源易卡。
    final int queued = _warmupWindow();
    // 首次起播只等待最低可播放缓冲，不强制等待完整 6～8 秒安全距离。
    if (!_startupReady) {
      await _waitForStartupBuffer(generation: generation);
    }
    // 等待期间可能已切台：旧源的起播状态/缓存绝不能留给新源。
    if (generation != _generation) return '';
    final String rewritten = _rewritePlaylist(
      mediaText,
      mediaBase,
      safeForPlayback: safeForPlayback,
    );
    // 日志带上首末片的 f 序号：现场对比相邻两次即可判断窗口是否在前进。
    // warmup=本轮新入队预热数；cache 稳定在窗口大小即说明预热生效。
    // gen=切源代号；vis=播放器实际可见片数；done=当前窗口已连续缓存数；
    // ready=起播闸门是否已开 —— 用于直接验收安全水位与切台是否正确。
    _diag(
      'playlist rewritten: ${parsed.segments.length}片 '
      'seq=${parsed.mediaSequence} '
      'first=${_segTag(parsed.segments.isEmpty ? null : parsed.segments.first)} '
      'last=${_segTag(parsed.segments.isEmpty ? null : parsed.segments.last)} '
      'base=${base.host}${base.path} cache=${_segmentCache.length} warmup=$queued '
      'gen=$generation vis=$_lastVisibleCount done=$_lastCompletedPrefix '
      'ready=$_startupReady',
    );
    return rewritten;
  }

  /// 从分片 URL 里取可辨认的序号：relay 的 `f=segNNNNN.ts` 或路径末段。
  static String _segTag(Uri? u) {
    if (u == null) return '-';
    return u.queryParameters['f'] ?? u.pathSegments.last;
  }

  /// 分片的稳定逻辑身份：剔除动态签名与重定向 IP，保证同一分片每次刷新 hash 不变。
  ///
  /// 央广/广电系源把 wsSession（含微秒时间戳）等签名直接挂在分片行上，若把整行
  /// 原文算 hash，签名一变缓存 key 就变，会出现「cache=5 但 done=0、vis=0、
  /// 播放器拿到空 m3u8 → Failed to recognize file format」的故障。只保留：
  /// - path：含分片文件名（央广 1796333877.ts；relay 的文件名在 f 参数里）；
  /// - 非签名 query：按 key 排序后拼接，签名参数（_authParamKeys 及 ws* 前缀）剔除；
  /// - 不含 host：广电源 302 到不同 IP，host 参与会让 hash 随重定向漂移。
  static String _logicalSegmentKey(String segmentLine, Uri base) {
    final Uri abs = base.resolve(segmentLine);
    final Map<String, String> stable = <String, String>{};
    abs.queryParameters.forEach((String k, String v) {
      final String lower = k.toLowerCase();
      if (_authParamKeys.contains(lower) || lower.startsWith('ws')) return;
      stable[k] = v;
    });
    final List<String> keys = stable.keys.toList()..sort();
    final String query = keys
        .map(
          (String k) =>
              '${Uri.encodeQueryComponent(k)}=${Uri.encodeQueryComponent(stable[k]!)}',
        )
        .join('&');
    return '${abs.path}${query.isEmpty ? '' : '?$query'}';
  }

  /// 把 m3u8 里的分片 URL 重写为本地 seg URL 并登记 hash→上游，其他行原样保留。
  ///
  /// [base] 必须是重定向后的真实地址（见 [_fetchAndRewritePlaylist]）。分片的
  /// 逻辑身份用 [_logicalSegmentKey] 算（剔除动态签名 + 重定向 IP），hash 稳定；
  /// 实际抓取 URL 用 base resolve 后再继承 base 上的鉴权参数，保证能取到字节。
  String _rewritePlaylist(
    String text,
    Uri base, {
    bool safeForPlayback = false,
  }) {
    final StringBuffer out = StringBuffer();
    final Set<String> active = <String>{};
    final List<String> ordered = <String>[];
    final List<List<String>> blocks = <List<String>>[];
    List<String> pending = <String>[];
    final String configured = _upstream ?? '';
    for (final String raw in text.split(RegExp(r'\r?\n'))) {
      final String line = raw.trimRight();
      final String trimmed = line.trim();
      if (trimmed.toUpperCase().startsWith('#EXT-X-ENDLIST')) continue;
      if (trimmed.isEmpty || trimmed.startsWith('#')) {
        pending.add(line);
        continue;
      }
      // 用稳定逻辑身份算 hash：剔除分片行上的动态签名与重定向 IP，
      // 否则央广 wsSession 这类逐刷新的签名会让缓存 key 永不命中。
      final String logical = '$configured|${_logicalSegmentKey(trimmed, base)}';
      final String hash = md5.convert(utf8.encode(logical)).toString();
      final Uri abs = _withAuthQuery(base.resolve(trimmed), base);
      _hashToUrl[hash] = abs.toString();
      active.add(hash);
      ordered.add(hash);
      blocks.add(<String>[...pending, '$_segmentBaseUrl$hash']);
      pending = <String>[];
    }
    if (pending.isNotEmpty) blocks.add(pending);
    _activeHashes = active;
    _activeOrderedHashes = ordered;
    final int completedPrefix = ordered
        .takeWhile(_segmentCache.containsKey)
        .length;
    // 播放侧可见片数：
    // - 上游窗口本身就短（广播源常只有 2 片、每片 1~2 秒）：完整透传。
    //   之前按「完成前缀」裁剪到 1 片，播放器播完当前片就必须重新拉 m3u8、
    //   再等新片下载完成，现场表现是「每打印一行 playlist rewritten 就短停一次」；
    //   把整个短窗口交给播放器，它能在当前片播放期间预取下一片，消除短停顿。
    //   即使新片尚未缓存，播放器请求 /seg/ 时会由 single-flight 同步拉取兜底，
    //   远好过只给 1 片或下发空 m3u8。
    // - 长窗口（relay 12 片）：完成前缀够长时隐藏尾部安全水位，吸收抖动；
    //   整窗换新时保底至少 1 片，绝不下发空 m3u8。
    final int visibleCount;
    if (!safeForPlayback ||
        ordered.isEmpty ||
        ordered.length < _startupMinSegments + _playbackSafetySegments) {
      visibleCount = ordered.length;
    } else {
      final int trimmed =
          completedPrefix >= _startupMinSegments + _playbackSafetySegments &&
                  _startupReady
              ? completedPrefix - _playbackSafetySegments
              : completedPrefix;
      visibleCount = _startupReady && trimmed < 1 ? 1 : trimmed;
    }
    for (int i = 0; i < blocks.length; i++) {
      if (i < visibleCount || i >= ordered.length) {
        for (final String line in blocks[i]) out.writeln(line);
      }
    }
    _lastCompletedPrefix = completedPrefix;
    _lastVisibleCount = safeForPlayback ? visibleCount : ordered.length;
    return out.toString();
  }

  Future<void> _waitForStartupBuffer({required int generation}) async {
    final DateTime deadline = DateTime.now().add(_startupBufferTimeout);
    while (!_startupReady && DateTime.now().isBefore(deadline)) {
      if (generation != _generation) return;
      final int ready = _activeOrderedHashes
          .where(_segmentCache.containsKey)
          .length;
      if (ready >= _startupMinSegments ||
          (_activeOrderedHashes.length == 1 && ready == 1)) {
        _startupReady = true;
        return;
      }
      await Future<void>.delayed(const Duration(milliseconds: 50));
    }
    if (generation != _generation) return;
    // 超时不人为卡死起播；若已有一片就允许起播，异常由播放器看门狗接管。
    _startupReady = _activeOrderedHashes.any(_segmentCache.containsKey);
  }

  /// 把 [base] 上的鉴权类 query（jsbt/jsbk/auth/token…）继承到分片 URL。
  /// 分片自带同名参数时不覆盖（relay 的 t/sid/f 是它自己的，不能被污染）。
  static Uri _withAuthQuery(Uri segment, Uri base) {
    if (base.query.isEmpty) return segment;
    final Map<String, String> existing = segment.queryParameters;
    final Map<String, String> add = <String, String>{};
    base.queryParameters.forEach((String k, String v) {
      if (_authParamKeys.contains(k.toLowerCase()) &&
          !existing.containsKey(k)) {
        add[k] = v;
      }
    });
    if (add.isEmpty) return segment;
    final Map<String, String> merged = <String, String>{...existing, ...add};
    final String query = merged.entries
        .map(
          (MapEntry<String, String> e) =>
              '${Uri.encodeQueryComponent(e.key)}=${Uri.encodeQueryComponent(e.value)}',
        )
        .join('&');
    return segment.replace(query: query);
  }

  // ---------------------------------------------------------------------------
  // 分片缓存
  // ---------------------------------------------------------------------------

  /// 拉分片。[cacheKey] 是稳定 hash（缓存/single-flight 用它），
  /// [fetchUrl] 是当次实际可访问 URL（含最新签名，用它请求上游）。
  /// 两者分离：签名刷新后 fetchUrl 变但 cacheKey 不变，命中同一缓存条目。
  Future<List<int>> _getSegment(
    String cacheKey,
    String fetchUrl, {
    required int generation,
  }) async {
    final List<int>? cached = _segmentCache[cacheKey];
    if (cached != null) return cached;

    final Future<List<int>>? flying = _inflight[cacheKey];
    if (flying != null) return flying;

    final CancelToken token = CancelToken();
    _segmentCancelTokens[cacheKey] = token;
    final Future<List<int>> job = _defaultBytes(
      Uri.parse(fetchUrl),
      cancelToken: token,
    );
    _inflight[cacheKey] = job;
    try {
      final List<int> bytes = await job;
      // 内容指纹诊断：每个真正下载的分片打一行，含内容 MD5、字节数、
      // 完整上游 URL 和同内容出现次数。广告片通常是「序号递增但内容重复」，
      // 只有「不同片位、相同内容」才打 <<<REPEAT；同片重下（看门狗原地重载
      // 清缓存导致）只标 redownload，避免把正常重载误判成广告。
      // 注意只在这里打：命中缓存的分片内容没变，重复打没有意义。
      if (generation == _generation) {
        final String contentMd5 = md5.convert(bytes).toString();
        final int seen = (_segmentMd5Counts[contentMd5] =
            (_segmentMd5Counts[contentMd5] ?? 0) + 1);
        final Uri? segUri = Uri.tryParse(fetchUrl);
        final String tag = _segTag(segUri);
        final String site = segUri == null
            ? tag
            : '${segUri.host}${segUri.path}#$tag';
        final String? firstSite = _segmentMd5FirstSite[contentMd5];
        _segmentMd5FirstSite.putIfAbsent(contentMd5, () => site);
        final bool differentSite = firstSite != null && firstSite != site;
        _diag(
          'seg tag=$tag md5=$contentMd5 bytes=${bytes.length} seen=$seen '
          'gen=$generation url=$fetchUrl'
          '${differentSite ? ' <<<REPEAT 同内容不同片位(疑似广告)' : ''}'
          '${!differentSite && seen >= 2 ? ' (redownload 同片重下)' : ''}',
        );
      }
      // 切台前的旧片即使下载完成也不写新源缓存，更不能清失败计数。
      if (generation != _generation) return bytes;
      _segmentCache[cacheKey] = bytes;
      _consecutiveFailures = 0;
      return bytes;
    } finally {
      if (identical(_inflight[cacheKey], job)) _inflight.remove(cacheKey);
      if (identical(_segmentCancelTokens[cacheKey], token)) {
        _segmentCancelTokens.remove(cacheKey);
      }
    }
  }

  /// 后台预热当前窗口里尚未缓存的分片。
  ///
  /// - 只预热 [_activeHashes]（本窗口的 hash），不碰历史；
  /// - 已缓存或正在拉取（[_inflight]）的跳过 —— [_getSegment] 自身就会比对，
  ///   这里再显式判一次是为了少建 Future；
  /// - 并发上限 [_warmupMaxConcurrent]，避免和播放器/录制抢同一时刻的带宽；
  /// - 完全 fire-and-forget：失败静默、不触发熔断（预热失败不该让播放回退直连），
  ///   播放器真要这片时 [_getSegment] 仍会正常回源兜底。
  /// 返回本轮新入队的预热分片数（用于诊断日志）。
  int _warmupWindow() {
    // 滑出窗口的失败片清掉计数，允许它下次再进窗口时重新尝试。
    _warmupFailCount.removeWhere(
      (String h, int _) => !_activeHashes.contains(h),
    );
    if (!isUsable) return 0;
    final List<MapEntry<String, String>> pending = <MapEntry<String, String>>[];
    for (final String hash in _activeHashes) {
      if (_segmentCache.containsKey(hash) ||
          _inflight.containsKey(hash) ||
          _warmupQueued.contains(hash) ||
          (_warmupFailCount[hash] ?? 0) >= _warmupMaxRetries) {
        continue;
      }
      final String? url = _hashToUrl[hash];
      if (url != null) pending.add(MapEntry<String, String>(hash, url));
    }
    if (pending.isEmpty) return 0;
    // 起播阶段先按窗口顺序填充，保证播放器拿到连续可播放分片；
    // 起播完成后再从尾部优先，维持安全水位。
    if (_startupReady) {
      pending.sort(
        (MapEntry<String, String> a, MapEntry<String, String> b) =>
            _segTag(Uri.parse(b.value)).compareTo(_segTag(Uri.parse(a.value))),
      );
    }
    for (final MapEntry<String, String> e in pending) {
      _warmupQueue.add(e);
      _warmupQueued.add(e.key);
    }
    _pumpWarmup();
    return pending.length;
  }

  /// 按并发上限消费预热队列。
  void _pumpWarmup() {
    while (_warmupRunning < _warmupMaxConcurrent && _warmupQueue.isNotEmpty) {
      final MapEntry<String, String> e = _warmupQueue.removeAt(0);
      _warmupQueued.remove(e.key);
      // 入队到出队间可能已被播放器/录制拉到，复查一次。
      if (_segmentCache.containsKey(e.key) || _inflight.containsKey(e.key))
        continue;
      // 出队时重新取最新签名 URL：排队期间 playlist 可能已刷新多次，
      // 入队时记下的 e.value 签名可能已过期导致 403/404（实测隐患）。
      final String? freshUrl = _hashToUrl[e.key];
      final String fetchUrl = freshUrl ?? e.value;
      final int generation = _generation;
      _warmupRunning++;
      unawaited(
        _getSegment(e.key, fetchUrl, generation: generation)
            .then(
              (Object? _) {},
              onError: (Object error) {
                // 预热失败只记日志，绝不 _recordFailure：不能因预热失败让播放降级。
                // 有界重试：累计到上限才放弃本窗口，避免一次性失败就永久欠缓存，
                // 又不会每次重写都重试同一片打爆上游。
                final int count = (_warmupFailCount[e.key] ?? 0) + 1;
                _warmupFailCount[e.key] = count;
                _diag(
                  'warmup failed($count/${_warmupMaxRetries}) '
                  'seg=${_segTag(Uri.parse(fetchUrl))}: $error',
                );
              },
            )
            .whenComplete(() {
              _warmupRunning--;
              _pumpWarmup();
            }),
      );
    }
  }

  /// 只保留当前窗口内的分片，外加 4 个冗余容忍窗口滑动边界。
  /// 缓存 key 已是逻辑 hash（见 [_rewritePlaylist]），直接用 [_activeHashes] 比对。
  void _pruneCache() {
    if (_segmentCache.isEmpty) return;
    final Set<String> keep = _activeHashes;
    final List<String> stale = _segmentCache.keys
        .where((String k) => !keep.contains(k))
        .toList();
    for (final String k in stale) {
      // 保留最近滑出窗口的 4 条，防止 mpv 回看。
      if (_segmentCache.length - stale.indexOf(k) - 1 < 4) continue;
      _segmentCache.remove(k);
    }
  }

  void _recordFailure() {
    _consecutiveFailures += 1;
    if (_consecutiveFailures == _maxFailures) {
      _diag('consecutive failures=$_consecutiveFailures, degrade to direct');
    }
  }

  // ---------------------------------------------------------------------------
  // 本地 seg URL 编解码
  // ---------------------------------------------------------------------------

  /// 从本地 seg URL 取 hash（`127.0.0.1:port/seg/<hash>`）；非本地返回 null。
  static String? _localSegmentHash(Uri url) {
    final String raw = url.toString();
    if (!raw.contains('127.0.0.1') && !raw.contains('localhost')) return null;
    final String path = url.path;
    if (!path.startsWith('/seg/')) return null;
    final String hash = path.substring('/seg/'.length);
    return hash.isEmpty ? null : hash;
  }

  /// 从本地 seg URL 解析出上游分片地址；非本地 URL 原样返回（直连兜底）。
  String? _decodeLocalSegmentUrl(Uri url) {
    final String? hash = _localSegmentHash(url);
    if (hash != null) return _hashToUrl[hash];
    // 非本地 URL 直接作为上游地址（录制直连兜底）。
    final String raw = url.toString();
    if (raw.contains('127.0.0.1') || raw.contains('localhost')) return null;
    return raw;
  }
}
