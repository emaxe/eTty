import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/domain/tmux_history.dart';
import 'package:mobile/transport/exec_channel.dart';

class _CaptureExec implements RemoteExec {
  List<String>? args;
  ExecResult result = ExecResult(
    exitCode: 0,
    stdout: utf8.encode('Старая строка\nНовая строка\n'),
    stderr: Uint8List(0),
    timedOut: false,
  );

  @override
  Future<ExecResult> exec(
    String script,
    List<String> args, {
    Uint8List? stdin,
    Duration? timeout,
    int? maxBufferBytes,
  }) async {
    expect(script, tmuxCaptureHistoryScript);
    expect(stdin, isNull);
    expect(timeout, isNotNull);
    expect(maxBufferBytes, 512 * 1024);
    this.args = args;
    return result;
  }
}

void main() {
  test('снимок использует точную сессию и сокет профиля', () async {
    final exec = _CaptureExec();
    final service = TmuxHistoryService(exec: exec, socket: 'socket-name');
    expect(await service.capture('project-1'), startsWith('Старая строка'));
    expect(exec.args, ['socket-name', '=project-1:', '2000']);
  });

  test('имя аргумента валидируется до SSH', () async {
    final exec = _CaptureExec();
    final service = TmuxHistoryService(exec: exec, socket: '');
    for (final name in ['name:123', 'name\n', '-name;exit', '']) {
      await expectLater(
        service.capture(name),
        throwsA(isA<TmuxHistoryException>()),
      );
    }
    expect(exec.args, isNull);
  });

  test('таймаут и ошибка SSH не выдаются за пустую историю', () async {
    final exec = _CaptureExec();
    final service = TmuxHistoryService(exec: exec, socket: '');
    for (final timeout in [true, false]) {
      exec.result = ExecResult(
        exitCode: 1,
        stdout: Uint8List(0),
        stderr: utf8.encode('sensitive host info'),
        timedOut: timeout,
      );
      await expectLater(
        service.capture('project'),
        throwsA(
          isA<TmuxHistoryException>().having(
            (e) => e.message,
            'message',
            timeout ? contains('не ответил') : isNot(contains('sensitive')),
          ),
        ),
      );
    }
  });

  test(
    'обрезанный по объёму ответ не показывается как полная история',
    () async {
      final exec = _CaptureExec();
      final service = TmuxHistoryService(exec: exec, socket: '');
      exec.result = ExecResult(
        exitCode: 0,
        stdout: Uint8List(512 * 1024),
        stderr: Uint8List(0),
        timedOut: false,
      );
      await expectLater(
        service.capture('project'),
        throwsA(isA<TmuxHistoryException>()),
      );
    },
  );

  if (Platform.environment['ETTY_TEST_REAL_TMUX'] == '1') {
    test(
      'реальный tmux: старый вывод найден, соседняя сессия не затронута',
      () async {
        final temp = await Directory.systemTemp.createTemp(
          'etty-capture-test-',
        );
        final env = {'TMUX_TMPDIR': temp.path};
        const socket = 'etty-capture';
        Future<ProcessResult> tmux(List<String> args) =>
            Process.run('tmux', ['-L', socket, ...args], environment: env);
        addTearDown(() async {
          await tmux(['kill-server']);
          await temp.delete(recursive: true);
        });

        final session = await tmux([
          '-f',
          '/dev/null',
          'new-session',
          '-d',
          '-s',
          'etty-main',
          '-x',
          '80',
          '-y',
          '5',
          r'printf "old-unique-token\n"; for i in $(seq 1 30); do echo line $i; done; sleep 90',
        ]);
        expect(session.exitCode, 0, reason: '${session.stderr}');
        final other = await tmux([
          'new-session',
          '-d',
          '-s',
          'etty-main-other',
          'printf "wrong-pane-token\n"; sleep 90',
        ]);
        expect(other.exitCode, 0);
        ProcessResult? capture;
        for (var i = 0; i < 20; i++) {
          capture = await Process.run('/bin/sh', [
            '-c',
            tmuxCaptureHistoryScript,
            'etty',
            socket,
            '=etty-main:',
            '2000',
          ], environment: env);
          if ('${capture.stdout}'.contains('line 30')) break;
          await Future<void>.delayed(const Duration(milliseconds: 25));
        }
        expect(capture!.exitCode, 0);
        expect(
          capture.stdout,
          allOf(contains('old-unique-token'), contains('line 30')),
        );
        expect(capture.stdout, isNot(contains('wrong-pane-token')));
        final missing = await Process.run('/bin/sh', [
          '-c',
          tmuxCaptureHistoryScript,
          'etty',
          socket,
          '=etty:',
          '2000',
        ], environment: env);
        expect(missing.exitCode, isNot(0));
        final mode = await tmux([
          'display-message',
          '-p',
          '-t',
          '=etty-main:',
          '#{pane_in_mode}',
        ]);
        expect('${mode.stdout}'.trim(), '0');
      },
    );
  }
}
