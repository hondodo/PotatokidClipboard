import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:media_kit/media_kit.dart';
import 'package:path_provider/path_provider.dart';
import 'package:pscreen_home/features/parental/data/parental_admin_api.dart';
import 'package:pscreen_home/features/parental/domain/voice_message.dart';
import 'package:record/record.dart';

/// 家长端「语音留言」：列出被勾选为语音家长的 ESP，按住说话发给设备，
/// 也能试听设备本机录音、看我发过去的留言是否已被孩子收听。
///
/// 轮询只在前台进行（5 秒一次）：不用 FCM / APNs，页面不可见时停止请求。
class VoiceMessagePage extends StatefulWidget {
  const VoiceMessagePage({super.key, this.api});

  final ParentalAdminApi? api;

  @override
  State<VoiceMessagePage> createState() => _VoiceMessagePageState();
}

class _VoiceMessagePageState extends State<VoiceMessagePage> with WidgetsBindingObserver {
  static const Duration _pollInterval = Duration(seconds: 5);

  ParentalAdminApi get _api => widget.api ?? const ParentalAdminApi();

  List<VoiceDevice> _devices = const <VoiceDevice>[];
  bool _loading = true;
  String? _error;
  Timer? _poll;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_refresh());
    _startPolling();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _poll?.cancel();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _startPolling();
      unawaited(_refresh(silent: true));
    } else {
      _poll?.cancel();
      _poll = null;
    }
  }

  void _startPolling() {
    _poll?.cancel();
    _poll = Timer.periodic(_pollInterval, (_) => unawaited(_refresh(silent: true)));
  }

  Future<void> _refresh({bool silent = false}) async {
    if (silent && _loading) return;
    if (!silent) setState(() => _loading = true);
    try {
      final List<VoiceDevice> devices = await _api.fetchVoiceDevices();
      if (!mounted) return;
      setState(() {
        _devices = devices;
        _loading = false;
        _error = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        if (!silent) _error = '加载失败：$error';
      });
    }
  }

  void _openDevice(VoiceDevice device) {
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => VoiceDevicePage(api: _api, device: device),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('语音留言'),
        actions: <Widget>[
          IconButton(
            tooltip: '刷新',
            icon: const Icon(Icons.refresh),
            onPressed: () => unawaited(_refresh()),
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: () => _refresh(),
        child: _buildBody(),
      ),
    );
  }

  Widget _buildBody() {
    if (_loading && _devices.isEmpty) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_error != null && _devices.isEmpty) {
      return ListView(
        children: <Widget>[
          const SizedBox(height: 120),
          Center(child: Text(_error!, textAlign: TextAlign.center)),
        ],
      );
    }
    if (_devices.isEmpty) {
      return ListView(
        children: const <Widget>[
          SizedBox(height: 120),
          Icon(Icons.mic_none_outlined, size: 44, color: Colors.grey),
          SizedBox(height: 12),
          Center(child: Text('还没有可收发语音的小屏设备')),
          SizedBox(height: 6),
          Center(
            child: Text(
              '请在管理后台「ESP 设备」里，把本账号勾选为语音家长',
              style: TextStyle(color: Colors.grey, fontSize: 12),
            ),
          ),
        ],
      );
    }
    return ListView.separated(
      itemCount: _devices.length,
      separatorBuilder: (_, _) => const Divider(height: 1),
      itemBuilder: (BuildContext context, int index) {
        final VoiceDevice device = _devices[index];
        return ListTile(
          leading: CircleAvatar(
            backgroundColor: device.online ? Colors.green.shade50 : Colors.grey.shade200,
            child: Icon(Icons.speaker_phone_outlined, color: device.online ? Colors.green : Colors.grey),
          ),
          title: Row(
            children: <Widget>[
              Flexible(child: Text(device.name, maxLines: 1, overflow: TextOverflow.ellipsis)),
              if (device.unread > 0) ...<Widget>[
                const SizedBox(width: 8),
                _Badge(text: device.unread > 9 ? '9+' : '${device.unread}'),
              ],
            ],
          ),
          subtitle: Text(device.online ? '在线 · 录音上限 ${device.recSec} 秒' : '离线'),
          trailing: const Icon(Icons.chevron_right),
          onTap: () => _openDevice(device),
        );
      },
    );
  }
}

class _Badge extends StatelessWidget {
  const _Badge({required this.text});

  final String text;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
      decoration: BoxDecoration(
        color: Theme.of(context).colorScheme.error,
        borderRadius: BorderRadius.circular(10),
      ),
      child: Text(
        text,
        style: TextStyle(color: Theme.of(context).colorScheme.onError, fontSize: 11, height: 1.4),
      ),
    );
  }
}

/// 单台设备的语音页：按住说话 + 设备录音列表 + 我的留言（已听 / 未听）。
class VoiceDevicePage extends StatefulWidget {
  const VoiceDevicePage({super.key, required this.api, required this.device});

  final ParentalAdminApi api;
  final VoiceDevice device;

  @override
  State<VoiceDevicePage> createState() => _VoiceDevicePageState();
}

class _VoiceDevicePageState extends State<VoiceDevicePage> with WidgetsBindingObserver {
  static const Duration _pollInterval = Duration(seconds: 5);

  final AudioRecorder _recorder = AudioRecorder();
  final Player _player = Player();

  List<VoiceRecording> _recordings = const <VoiceRecording>[];
  List<VoiceMessage> _messages = const <VoiceMessage>[];
  bool _loading = true;
  String? _error;

  Timer? _poll;
  Timer? _recordTicker;
  bool _recording = false;
  bool _sending = false;
  int _recordSeconds = 0;
  String? _playingUrl;
  StreamSubscription<bool>? _playingSub;
  // 松开后不直接发送，先试听确认：保留临时文件，等用户点「发送」才上传。
  String? _pendingPath;
  bool _previewing = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _playingSub = _player.stream.completed.listen((bool done) {
      if (done && mounted) setState(() => _playingUrl = null);
    });
    unawaited(_refresh());
    _startPolling();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _poll?.cancel();
    _recordTicker?.cancel();
    // 离开页面时丢弃未确认的录音，避免临时文件残留。
    if (_pendingPath != null) {
      try {
        File(_pendingPath!).deleteSync();
      } catch (_) {
        // 临时文件删不掉不影响退出。
      }
    }
    unawaited(_recorder.dispose());
    _playingSub?.cancel();
    unawaited(_player.dispose());
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _startPolling();
      unawaited(_refresh(silent: true));
    } else {
      _poll?.cancel();
      _poll = null;
      // 切到后台就停录，避免录进环境音又发出去。
      if (_recording) unawaited(_cancelRecording());
    }
  }

  void _startPolling() {
    _poll?.cancel();
    _poll = Timer.periodic(_pollInterval, (_) {
      if (!_recording && !_sending) unawaited(_refresh(silent: true));
    });
  }

  Future<void> _refresh({bool silent = false}) async {
    if (!silent) setState(() => _loading = true);
    try {
      final List<VoiceRecording> recordings =
          await widget.api.fetchVoiceRecordings(widget.device.id);
      final List<VoiceMessage> messages =
          await widget.api.fetchVoiceMessages(widget.device.id);
      if (!mounted) return;
      setState(() {
        _recordings = recordings;
        _messages = messages;
        _loading = false;
        _error = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        if (!silent) _error = '加载失败：$error';
      });
    }
  }

  Future<void> _startRecording() async {
    if (_recording || _sending) return;
    try {
      if (!await _recorder.hasPermission()) {
        _toast('需要麦克风权限才能发送语音');
        return;
      }
      final Directory dir = await getTemporaryDirectory();
      final String path = '${dir.path}/voice_${DateTime.now().millisecondsSinceEpoch}.wav';
      await _recorder.start(
        RecordConfig(
          encoder: AudioEncoder.wav,
          sampleRate: 16000,
          numChannels: 1,
          bitRate: 256000,
        ),
        path: path,
      );
      if (!mounted) return;
      setState(() {
        _recording = true;
        _recordSeconds = 0;
      });
      _recordTicker?.cancel();
      _recordTicker = Timer.periodic(const Duration(seconds: 1), (Timer timer) {
        if (!mounted) return;
        setState(() => _recordSeconds++);
        // 到设备上限自动停并进入试听确认，避免录出设备端放不下的长文件。
        if (_recordSeconds >= widget.device.recSec) {
          unawaited(_stopAndPreview());
        }
      });
    } catch (error) {
      _toast('无法开始录音：$error');
      if (mounted) setState(() => _recording = false);
    }
  }

  /// 松开（或到上限）后：停录 → 立刻试听 → 停在「待确认」，不自动发送。
  Future<void> _stopAndPreview() async {
    if (!_recording) return;
    _recordTicker?.cancel();
    _recordTicker = null;
    String? path;
    try {
      path = await _recorder.stop();
    } catch (_) {
      path = null;
    }
    if (!mounted) return;
    if (path == null || path.isEmpty) {
      setState(() => _recording = false);
      _toast('录音失败，请重试');
      return;
    }
    final File file = File(path);
    if (!await file.exists() || await file.length() < 200) {
      try { await file.delete(); } catch (_) {}
      if (!mounted) return;
      setState(() => _recording = false);
      _toast('录音太短，请按住多说几秒');
      return;
    }
    if (!mounted) {
      try { await file.delete(); } catch (_) {}
      return;
    }
    setState(() {
      _recording = false;
      _recordSeconds = 0;
      _pendingPath = path;
      _previewing = true;
    });
    // 自动试听一遍（本地文件直接 Media(path)），听见内容再决定发不发。
    try {
      await _player.open(Media(path), play: true);
    } catch (_) {
      // 试听失败不影响确认流程，用户仍可选择发送或重录。
    }
    if (mounted) setState(() => _previewing = false);
  }

  /// 点「发送」才真正上传；成功后删临时文件并刷新列表。
  Future<void> _confirmSend() async {
    final String? path = _pendingPath;
    if (path == null || _sending) return;
    setState(() => _sending = true);
    try {
      final File file = File(path);
      final List<int> bytes = await file.readAsBytes();
      await widget.api.sendVoiceMessage(widget.device.id, bytes);
      try { await file.delete(); } catch (_) {}
      if (!mounted) return;
      setState(() {
        _sending = false;
        _pendingPath = null;
      });
      _toast('已发送');
      unawaited(_refresh(silent: true));
    } catch (error) {
      if (!mounted) return;
      setState(() => _sending = false);
      _toast('发送失败：$error');
    }
  }

  /// 丢弃待确认录音（重录/取消共用）：停试听、删临时文件、回到空闲。
  Future<void> _discardPending({bool rerecord = false}) async {
    final String? path = _pendingPath;
    try { await _player.stop(); } catch (_) {}
    if (path != null) {
      try { await File(path).delete(); } catch (_) {}
    }
    if (!mounted) return;
    setState(() {
      _pendingPath = null;
      _previewing = false;
      _playingUrl = null;
    });
    if (rerecord) _toast('已丢弃，请重新按住说话');
  }

  /// 点「重录」：丢弃当前临时文件，回到按住说话状态。
  Future<void> _rerecord() => _discardPending(rerecord: true);

  Future<void> _cancelRecording() async {
    _recordTicker?.cancel();
    _recordTicker = null;
    try {
      final String? path = await _recorder.stop();
      if (path != null) {
        try {
          await File(path).delete();
        } catch (_) {
          // 临时文件删不掉不影响取消。
        }
      }
    } catch (_) {
      // 没在录也允许重复调用。
    }
    if (mounted) {
      setState(() {
        _recording = false;
        _recordSeconds = 0;
      });
    }
  }

  Future<void> _play(String rawUrl) async {
    final String url = ParentalAdminApi.absoluteServerUrl(rawUrl);
    if (url.isEmpty) return;
    try {
      if (_playingUrl == url) {
        await _player.pause();
        if (mounted) setState(() => _playingUrl = null);
        return;
      }
      await _player.open(Media(url));
      if (mounted) setState(() => _playingUrl = url);
    } catch (error) {
      _toast('无法播放：$error');
    }
  }

  void _toast(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message), duration: const Duration(seconds: 2)),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.device.name),
        actions: <Widget>[
          IconButton(
            tooltip: '刷新',
            icon: const Icon(Icons.refresh),
            onPressed: () => unawaited(_refresh()),
          ),
        ],
      ),
      body: Column(
        children: <Widget>[
          _buildRecordPad(),
          if (_sending) const LinearProgressIndicator(),
          Expanded(child: _buildLists()),
        ],
      ),
    );
  }

  Widget _buildRecordPad() {
    final bool active = _recording;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 10),
      color: active ? Colors.red.shade50 : Theme.of(context).colorScheme.surfaceContainerHighest,
      child: Column(
        children: <Widget>[
          GestureDetector(
            onLongPressStart: (_) => unawaited(_startRecording()),
            onLongPressEnd: (_) => unawaited(_stopAndPreview()),
            onLongPressCancel: () => unawaited(_cancelRecording()),
            child: Container(
              width: 96,
              height: 96,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: active ? Colors.red : Theme.of(context).colorScheme.primary,
                boxShadow: <BoxShadow>[
                  BoxShadow(
                    color: (active ? Colors.red : Theme.of(context).colorScheme.primary)
                        .withValues(alpha: 0.25),
                    blurRadius: 12,
                    spreadRadius: 4,
                  ),
                ],
              ),
              child: Icon(active ? Icons.mic : Icons.mic_none, color: Colors.white, size: 40),
            ),
          ),
          const SizedBox(height: 8),
          Text(
            active
                ? '正在录音 ${_recordSeconds}s / ${widget.device.recSec}s，松开试听'
                : (_previewing ? '试听中…' : (_sending ? '正在发送…' : '按住说话')),
            style: TextStyle(
              color: active ? Colors.red : null,
              fontWeight: active ? FontWeight.w600 : null,
            ),
          ),
          // 待确认条：松开后先试听，确认满意才发送；不确定就重录或取消。
          if (_pendingPath != null && !active)
            Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: <Widget>[
                  Text(_previewing ? '正在试听…' : '试听完毕，确认发送？',
                      style: const TextStyle(fontSize: 12)),
                  const SizedBox(width: 8),
                  ElevatedButton.icon(
                    onPressed: _sending ? null : () => unawaited(_confirmSend()),
                    icon: const Icon(Icons.send, size: 16),
                    label: const Text('发送'),
                  ),
                  const SizedBox(width: 8),
                  TextButton(
                    onPressed: _sending ? null : () => unawaited(_rerecord()),
                    child: const Text('重录'),
                  ),
                  TextButton(
                    onPressed: _sending ? null : () => unawaited(_discardPending()),
                    child: const Text('取消'),
                  ),
                ],
              ),
            ),
          if (!widget.device.online)
            const Text('设备当前离线，留言会在设备上线后同步', style: TextStyle(fontSize: 12, color: Colors.grey)),
        ],
      ),
    );
  }

  Widget _buildLists() {
    if (_loading) return const Center(child: CircularProgressIndicator());
    if (_error != null) {
      return ListView(
        children: <Widget>[
          const SizedBox(height: 60),
          Center(child: Text(_error!, textAlign: TextAlign.center)),
        ],
      );
    }
    return RefreshIndicator(
      onRefresh: () => _refresh(),
      child: ListView(
        children: <Widget>[
          _sectionTitle('孩子的录音（${_recordings.length}）'),
          if (_recordings.isEmpty)
            const _EmptyHint('孩子还没在小屏上录过音')
          else
            ..._recordings.map(_recordingTile),
          const Divider(height: 24),
          _sectionTitle('我发过的留言（${_messages.length}）'),
          if (_messages.isEmpty)
            const _EmptyHint('还没发过语音留言')
          else
            ..._messages.map(_messageTile),
          const SizedBox(height: 24),
        ],
      ),
    );
  }

  Widget _sectionTitle(String text) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 4),
      child: Text(text, style: const TextStyle(fontWeight: FontWeight.w600)),
    );
  }

  Widget _recordingTile(VoiceRecording item) {
    final String url = ParentalAdminApi.absoluteServerUrl(item.url);
    final bool playing = _playingUrl == url;
    return ListTile(
      dense: true,
      leading: IconButton(
        tooltip: playing ? '暂停' : '播放',
        icon: Icon(playing ? Icons.pause_circle : Icons.play_circle_outline),
        onPressed: () => unawaited(_play(item.url)),
      ),
      title: Text(_formatTime(item.ts)),
      subtitle: Text('时长 ${_formatDuration(item.ms)}'),
    );
  }

  Widget _messageTile(VoiceMessage item) {
    final String url = ParentalAdminApi.absoluteServerUrl(item.url);
    final bool playing = _playingUrl == url;
    return ListTile(
      dense: true,
      leading: IconButton(
        tooltip: playing ? '暂停' : '播放',
        icon: Icon(playing ? Icons.pause_circle : Icons.play_circle_outline),
        onPressed: () => unawaited(_play(item.url)),
      ),
      title: Text(_formatTime(item.ts)),
      subtitle: Text('时长 ${_formatDuration(item.ms)}'),
      trailing: Text(
        item.read ? '已听' : '未听',
        style: TextStyle(
          fontSize: 12,
          color: item.read ? Colors.grey : Theme.of(context).colorScheme.error,
        ),
      ),
    );
  }
}

class _EmptyHint extends StatelessWidget {
  const _EmptyHint(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
      child: Text(text, style: const TextStyle(color: Colors.grey, fontSize: 13)),
    );
  }
}

String _formatDuration(int ms) {
  final int seconds = (ms / 1000).round();
  if (seconds < 60) return '$seconds 秒';
  return '${seconds ~/ 60} 分 ${seconds % 60} 秒';
}

String _formatTime(int ts) {
  if (ts <= 0) return '—';
  final DateTime time = DateTime.fromMillisecondsSinceEpoch(ts);
  String two(int v) => v.toString().padLeft(2, '0');
  return '${two(time.month)}-${two(time.day)} ${two(time.hour)}:${two(time.minute)}';
}
