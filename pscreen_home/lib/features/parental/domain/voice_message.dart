// 语音留言领域模型（家长端 ⇄ ESP 小屏）。
//
// 服务端接口：
// - `GET  /api/admin/voice/devices`                    可管理的 ESP 设备
// - `GET  /api/admin/voice/devices/:id/recordings`     设备本机录音（可试听）
// - `GET  /api/admin/voice/devices/:id/messages`       我发过去、设备是否已听
// - `POST /api/admin/voice/devices/:id/message`        发一条语音留言

/// 一台可收发语音的 ESP 设备。
class VoiceDevice {
  const VoiceDevice({
    required this.id,
    required this.name,
    this.online = false,
    this.lastSeen = 0,
    this.recSec = 30,
    this.unread = 0,
    this.voiceParents = const <String>[],
  });

  final String id;
  final String name;
  final bool online;
  final int lastSeen;

  /// 设备端录音上限（秒）：10 / 20 / 30。
  final int recSec;

  /// 设备收件箱里未播放的留言数（用于设备列表角标）。
  final int unread;

  final List<String> voiceParents;

  factory VoiceDevice.fromJson(Map<String, dynamic> json) => VoiceDevice(
        id: '${json['id'] ?? ''}',
        name: '${json['name'] ?? ''}',
        online: json['online'] == true,
        lastSeen: (json['lastSeen'] as num?)?.toInt() ?? 0,
        recSec: (json['recSec'] as num?)?.toInt() ?? 30,
        unread: (json['unread'] as num?)?.toInt() ?? 0,
        voiceParents: json['voiceParents'] is List
            ? (json['voiceParents'] as List)
                .map((dynamic item) => '${item ?? ''}')
                .where((String item) => item.isNotEmpty)
                .toList(growable: false)
            : const <String>[],
      );
}

/// 设备本机录的一段音频（孩子在 S3 上录的）。
class VoiceRecording {
  const VoiceRecording({
    required this.name,
    this.ts = 0,
    this.ms = 0,
    this.size = 0,
    this.url = '',
  });

  final String name;
  final int ts;
  final int ms;
  final int size;

  /// 相对路径或签名直链；播放前用 [absoluteServerUrl] 补全。
  final String url;

  factory VoiceRecording.fromJson(Map<String, dynamic> json) => VoiceRecording(
        name: '${json['name'] ?? ''}',
        ts: (json['ts'] as num?)?.toInt() ?? 0,
        ms: (json['ms'] as num?)?.toInt() ?? 0,
        size: (json['size'] as num?)?.toInt() ?? 0,
        url: '${json['url'] ?? ''}',
      );
}

/// 我发到设备的一条留言（含设备是否已听）。
class VoiceMessage {
  const VoiceMessage({
    required this.id,
    this.ts = 0,
    this.ms = 0,
    this.size = 0,
    this.read = false,
    this.from = '',
    this.url = '',
  });

  final String id;
  final int ts;
  final int ms;
  final int size;
  final bool read;
  final String from;
  final String url;

  factory VoiceMessage.fromJson(Map<String, dynamic> json) => VoiceMessage(
        id: '${json['id'] ?? ''}',
        ts: (json['ts'] as num?)?.toInt() ?? 0,
        ms: (json['ms'] as num?)?.toInt() ?? 0,
        size: (json['size'] as num?)?.toInt() ?? 0,
        read: json['read'] == true,
        from: '${json['from'] ?? ''}',
        url: '${json['url'] ?? ''}',
      );
}
