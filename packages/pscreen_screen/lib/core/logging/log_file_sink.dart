import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';

/// 日志级别。落盘格式中的第二列。
enum LogLevel {
  debug('debug'),
  info('info'),
  warning('warning'),
  error('error');

  const LogLevel(this.label);
  final String label;
}

/// 一条待写日志。[tag] 通常是 `[LivePlayerWidget]` 这类模块前缀，
/// 由 [LogFileSink.write] 从消息里剥离出来，避免落盘后出现重复方括号。
class _LogRecord {
  _LogRecord(
    this.time,
    this.level,
    this.tag,
    this.message,
    this.error,
    this.stackTrace,
  );

  final DateTime time;
  final LogLevel level;
  final String tag;
  final String message;
  final Object? error;
  final StackTrace? stackTrace;
}

/// 持久化日志落盘器（全局单例）。
///
/// 设计要点：
/// - **启动早期路径未确认**：[write] 先落入内存环形缓冲（上限 200 条），
///   [configure] 拿到目录后按序冲刷到文件。因此任何阶段的日志都不会丢。
/// - **每次启动新开一份**：[configure] 总是新建 session 文件，不续写旧文件。
/// - **轮转**：当前文件超过 5MB 就新建；目录内日志超过 5 份删最旧一份。
/// - **空间检查**：创建/轮转前探测可用空间（原生 freeBytes 或写探针），
///   空间不足时降级为内存缓冲，绝不因日志写失败影响业务。
/// - **格式**：`[2026-12-03 14:21:26.123][info][HlsProxy] 内容`
/// - **绝不抛异常**：所有 IO 与解析失败都被吞掉或降级，日志是旁路功能。
class LogFileSink {
  LogFileSink._();

  static final LogFileSink instance = LogFileSink._();

  /// 每份日志上限 5MB。
  static const int maxBytesPerFile = 5 * 1024 * 1024;

  /// 目录内最多保留 5 份。
  static const int maxFiles = 5;

  /// 路径未就绪时内存缓冲上限。
  static const int maxMemoryBuffer = 200;

  /// 低于该可用空间就停止落盘（给系统留余量）。
  static const int minFreeBytes = 2 * 1024 * 1024;

  /// 文件名前缀。
  static const String filePrefix = 'pscreen_';

  /// session 序号：同一秒内多次 configure 也要用不同文件名，避免覆盖。
  static int _sessionCounter = 0;

  /// 路径未就绪时的内存环形缓冲。
  final Queue<_LogRecord> _buffer = Queue<_LogRecord>();

  Directory? _dir;
  File? _currentFile;
  int _currentBytes = 0;
  int _sessionSeq = 0;
  String _sessionStamp = '';

  /// 串行写队列：所有落盘操作排队，避免并发写同一文件导致字节数错乱。
  Future<void> _chain = Future<void>.value();
  Future<void> get idle => _chain;

  /// 原生可用空间提供者（由 LogBootstrap 注入 MethodChannel 查询）。
  /// 返回 -1 表示未知，按「空间充足」处理；未设置时走写探针兜底。
  Future<int> Function()? freeBytesProvider;

  /// 是否已配置且可写文件。写入前判断，避免每次都探测磁盘。
  bool _ready = false;

  /// 最近一次空间检查是否判定为空间不足。
  bool _spaceLow = false;
  bool get isSpaceLow => _spaceLow;

  /// 当前落盘目录（未 configure 前为 null），供日志打包上传使用。
  Directory? get directory => _dir;

  /// 把尚未落盘的内存缓冲导出为文本（不消费缓冲，避免影响后续冲刷）。
  String dumpBuffered() => _buffer.map(_format).join();

  /// 配置日志目录：总是在启动时新开一份 session 文件。
  ///
  /// [dir] 由调用方用 path_provider 取到后传入；未调用前 [write] 只进内存缓冲。
  /// 幂等性：重复调用会重新建 session，仅用于测试/显式重置。
  Future<void> configure(Directory dir) async {
    try {
      await dir.create(recursive: true);
      _dir = dir;
      _sessionStamp = '${_stamp(DateTime.now())}-$_sessionCounter';
      _sessionCounter++;
      _sessionSeq = 0;
      _spaceLow = false;
      await _enqueue(() async {
        if (!await _hasSpace()) return;
        await _openNewFile();
        await _flushBuffer();
        _ready = true;
      });
    } catch (e) {
      // 目录都建不出来：保持内存模式，业务不受影响。
      _ready = false;
    }
  }

  /// 写一条日志。任何情况下都不抛异常。
  void write(
    LogLevel level,
    String message, {
    Object? error,
    StackTrace? stackTrace,
  }) {
    final _LogRecord record = _LogRecord(
      DateTime.now(),
      level,
      _extractTag(message),
      _stripTag(message),
      error,
      stackTrace,
    );
    if (!_ready) {
      _buffer.add(record);
      while (_buffer.length > maxMemoryBuffer) {
        _buffer.removeFirst();
      }
      return;
    }
    _enqueue(() => _writeRecord(record));
  }

  /// 记录 Flutter 框架/引擎/zone 抛出的错误，带堆栈。
  void writeError(
    Object error,
    StackTrace? stackTrace, {
    String tag = 'flutter',
  }) {
    write(
      LogLevel.error,
      '[$tag] 未捕获异常: $error',
      error: error,
      stackTrace: stackTrace,
    );
  }

  /// 落盘并等待写完（测试与退出前用）。
  Future<void> flush() => _chain;

  /// 释放资源：仅清空写队列状态，不删除文件。
  Future<void> reset() async {
    await _chain;
    _buffer.clear();
    _dir = null;
    _currentFile = null;
    _currentBytes = 0;
    _ready = false;
    _spaceLow = false;
  }

  // ---------------------------------------------------------------------------
  // 内部
  // ---------------------------------------------------------------------------

  /// 把任务串到写队列末尾；任务异常不影响队列继续。
  Future<void> _enqueue(Future<void> Function() task) {
    final Future<void> next = _chain
        .then((_) => task())
        .catchError((Object _) {});
    _chain = next;
    return next;
  }

  Future<void> _writeRecord(_LogRecord record) async {
    if (_currentFile == null || _spaceLow) {
      // 写到一半发现空间不足：退回内存。
      _buffer.add(record);
      if (_buffer.length > maxMemoryBuffer) _buffer.removeFirst();
      return;
    }
    final String line = _format(record);
    final int bytes = utf8.encode(line).length;
    try {
      if (_currentBytes + bytes > maxBytesPerFile) {
        await _rotate();
      }
      if (_currentFile == null || _spaceLow) {
        _buffer.add(record);
        if (_buffer.length > maxMemoryBuffer) _buffer.removeFirst();
        return;
      }
      await _currentFile!.writeAsString(
        line,
        mode: FileMode.append,
        flush: false,
      );
      _currentBytes += bytes;
    } catch (e) {
      // 写入失败（磁盘满 / 文件被删）：关闭文件、降级内存，不让业务感知。
      _ready = false;
      _spaceLow = true;
      _buffer.add(record);
      if (_buffer.length > maxMemoryBuffer) _buffer.removeFirst();
    }
  }

  Future<void> _flushBuffer() async {
    while (_buffer.isNotEmpty) {
      final _LogRecord record = _buffer.removeFirst();
      await _writeRecord(record);
    }
  }

  /// 轮转：新建下一份，再按数量删除最旧的。
  Future<void> _rotate() async {
    if (!await _hasSpace()) return;
    await _openNewFile();
    await _pruneFiles();
  }

  Future<void> _openNewFile() async {
    final Directory dir = _dir!;
    final String name =
        '$filePrefix$_sessionStamp-${_sessionSeq.toString().padLeft(3, '0')}.log';
    _sessionSeq++;
    final File file = File('${dir.path}${Platform.pathSeparator}$name');
    await file.writeAsString('', mode: FileMode.write);
    _currentFile = file;
    _currentBytes = 0;
  }

  /// 只清理本 sink 产出的日志（按前缀 + .log），按修改时间从旧到新删。
  Future<void> _pruneFiles() async {
    final Directory dir = _dir!;
    final List<File> logs = dir.listSync().whereType<File>().where((File f) {
      final String name = _fileName(f);
      return name.startsWith(filePrefix) && name.endsWith('.log');
    }).toList();
    if (logs.length <= maxFiles) return;
    logs.sort((File a, File b) {
      try {
        return a.statSync().modified.compareTo(b.statSync().modified);
      } catch (_) {
        return _fileName(a).compareTo(_fileName(b));
      }
    });
    for (final File file in logs.take(logs.length - maxFiles)) {
      try {
        await file.delete();
      } catch (_) {}
    }
  }

  /// 空间检查：优先用注入的原生 freeBytes，否则写小探针文件验证可写。
  Future<bool> _hasSpace() async {
    final Future<int> Function()? provider = freeBytesProvider;
    if (provider != null) {
      try {
        final int free = await provider();
        if (free >= 0 && free < minFreeBytes) {
          _markSpaceLow();
          return false;
        }
      } catch (_) {
        // 查询失败按未知处理，走探针。
      }
    }
    final Directory dir = _dir!;
    final File probe = File(
      '${dir.path}${Platform.pathSeparator}.log_space_probe',
    );
    try {
      await probe.writeAsBytes(<int>[0, 0, 0, 0, 0, 0, 0, 0], flush: true);
    } catch (e) {
      if (_isNoSpace(e)) {
        _markSpaceLow();
        return false;
      }
      // 其它错误（如权限）也按不可用处理，避免反复失败刷屏。
      _ready = false;
      return false;
    } finally {
      try {
        if (await probe.exists()) await probe.delete();
      } catch (_) {}
    }
    return true;
  }

  void _markSpaceLow() {
    if (_spaceLow) return;
    _spaceLow = true;
    _ready = false;
    // 用 error 级写进内存缓冲，便于排查为什么日志没落盘。
    _buffer.add(
      _LogRecord(
        DateTime.now(),
        LogLevel.error,
        'LogFileSink',
        '磁盘可用空间不足 ${minFreeBytes ~/ 1024}KB，日志降级为内存缓冲',
        null,
        null,
      ),
    );
    while (_buffer.length > maxMemoryBuffer) {
      _buffer.removeFirst();
    }
  }

  bool _isNoSpace(Object e) {
    final String text = e.toString().toLowerCase();
    return text.contains('no space left') ||
        text.contains('enospc') ||
        text.contains('errno = 28') ||
        text.contains('os error: 28');
  }

  String _fileName(File file) {
    final String path = file.path;
    final int slash = path.lastIndexOf(Platform.pathSeparator);
    return slash < 0 ? path : path.substring(slash + 1);
  }

  /// 剥离开头的 `[Tag]`，仅用于落盘格式；原消息在 debugPrint 里仍完整保留。
  static final RegExp _tagPattern = RegExp(r'^\[([^\]]{1,80})\]\s*');

  static String _extractTag(String message) {
    final RegExpMatch? match = _tagPattern.firstMatch(message);
    return match == null ? 'app' : match.group(1)!;
  }

  static String _stripTag(String message) {
    final RegExpMatch? match = _tagPattern.firstMatch(message);
    return match == null ? message : message.substring(match.end);
  }

  /// `[2026-12-03 14:21:26.123][info][HlsProxy] 内容`
  static String _format(_LogRecord record) {
    final StringBuffer out = StringBuffer()
      ..write('[')
      ..write(_formatTime(record.time))
      ..write('][')
      ..write(record.level.label)
      ..write('][')
      ..write(record.tag)
      ..write('] ')
      ..write(record.message);
    if (record.error != null) {
      out.write(' | ${record.error}');
    }
    if (record.stackTrace != null) {
      out.write('\n${record.stackTrace}');
    }
    out.writeln();
    return out.toString();
  }

  static String _formatTime(DateTime t) {
    String two(int v) => v.toString().padLeft(2, '0');
    return '${t.year}-${two(t.month)}-${two(t.day)} '
        '${two(t.hour)}:${two(t.minute)}:${two(t.second)}.'
        '${t.millisecond.toString().padLeft(3, '0')}';
  }

  static String _stamp(DateTime t) {
    String two(int v) => v.toString().padLeft(2, '0');
    return '${t.year}${two(t.month)}${two(t.day)}_'
        '${two(t.hour)}${two(t.minute)}${two(t.second)}';
  }
}
