import 'dart:convert';

import 'package:mobile/core/config/ssh_session_config.dart';
import 'package:mobile/transport/exec_channel.dart';

const tmuxHistoryLines = 2000;
const _maxSnapshotBytes = 512 * 1024;

/// Read-only, no alternate-screen bypass, copy-mode, buffer creation or attach.
/// The exact session name targets its current active pane, not a matching prefix.
const tmuxCaptureHistoryScript = '''
socket=\$1
target=\$2
limit=\$3
if [ -n "\$socket" ]; then
  exec tmux -L "\$socket" capture-pane -p -J -S "-\$limit" -t "\$target"
fi
exec tmux capture-pane -p -J -S "-\$limit" -t "\$target"
''';

class TmuxHistoryException implements Exception {
  const TmuxHistoryException(this.message);

  final String message;
}

class TmuxHistoryService {
  const TmuxHistoryService({required this.exec, required this.socket});

  final RemoteExec exec;
  final String socket;

  Future<String> capture(String name) async {
    final match = SshSessionConfig.sessionNameRe.matchAsPrefix(name);
    if (match == null || match.end != name.length) {
      throw const TmuxHistoryException('Не удалось определить сессию tmux');
    }
    final result = await exec.exec(
      tmuxCaptureHistoryScript,
      [socket, '=$name:', '$tmuxHistoryLines'],
      timeout: const Duration(
        milliseconds: SshSessionConfig.sessionsOpTimeoutMs,
      ),
      maxBufferBytes: _maxSnapshotBytes,
    );
    if (result.timedOut) {
      throw const TmuxHistoryException('tmux не ответил. Попробуйте ещё раз.');
    }
    if (!result.succeeded) {
      throw const TmuxHistoryException(
        'Не удалось прочитать историю. Проверьте, что сессия всё ещё открыта.',
      );
    }
    if (result.stdout.length >= _maxSnapshotBytes) {
      throw const TmuxHistoryException(
        'Снимок слишком большой. Попробуйте поиск по экрану терминала.',
      );
    }
    return utf8.decode(result.stdout, allowMalformed: true);
  }
}
