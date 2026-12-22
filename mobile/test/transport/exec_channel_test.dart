import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dartssh2/dartssh2.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/transport/exec_channel.dart';
import 'package:mobile/transport/ssh_connection.dart';
import 'package:mockito/annotations.dart';
import 'package:mockito/mockito.dart';

import 'exec_channel_test.mocks.dart';

// dart run build_runner build --delete-conflicting-outputs (после правки этого файла)
// генерирует exec_channel_test.mocks.dart — не редактировать вручную, не коммитить в lib/.
@GenerateNiceMocks([MockSpec<SSHClient>(), MockSpec<SSHSession>()])
class _FakeClientSource implements SshClientSource {
  _FakeClientSource(this.client);

  @override
  final SSHClient client;
}

Uint8List _bytes(String s) => Uint8List.fromList(utf8.encode(s));

void main() {
  group('Semaphore', () {
    test('не более max одновременно выполняющихся задач', () async {
      final semaphore = Semaphore(2);
      var active = 0;
      var maxObservedActive = 0;

      Future<void> task() async {
        await semaphore.run(() async {
          active++;
          maxObservedActive = active > maxObservedActive ? active : maxObservedActive;
          await Future<void>.delayed(const Duration(milliseconds: 30));
          active--;
        });
      }

      await Future.wait([task(), task(), task(), task(), task()]);

      expect(maxObservedActive, lessThanOrEqualTo(2));
    });

    test('FIFO: задачи выполняются в порядке постановки в очередь', () async {
      final semaphore = Semaphore(1);
      final order = <int>[];

      Future<void> task(int id) => semaphore.run(() async {
        order.add(id);
        await Future<void>.delayed(const Duration(milliseconds: 5));
      });

      final futures = [for (var i = 0; i < 5; i++) task(i)];
      // Небольшая пауза, чтобы все вызовы run() успели встать в очередь ДО завершения первой
      // задачи (иначе порядок постановки в очередь не гарантирован таймингом теста).
      await Future.wait(futures);

      expect(order, [0, 1, 2, 3, 4]);
    });

    test('updateLimit(): увеличение лимита сразу пробуждает ожидающих', () async {
      final semaphore = Semaphore(1);
      final started = <int>[];
      final blockers = <Completer<void>>[];

      Future<void> task(int id) => semaphore.run(() async {
        started.add(id);
        final c = Completer<void>();
        blockers.add(c);
        await c.future;
      });

      final f1 = task(0);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      final f2 = task(1); // ждёт в очереди — лимит 1, задача 0 ещё активна
      await Future<void>.delayed(const Duration(milliseconds: 10));

      expect(started, [0]);

      semaphore.updateLimit(2);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(started, [0, 1]);

      blockers[0].complete();
      blockers[1].complete();
      await Future.wait([f1, f2]);
    });
  });

  group('ExecChannel.exec()', () {
    late MockSSHClient client;
    late MockSSHSession session;
    late ExecChannel channel;

    setUp(() {
      client = MockSSHClient();
      session = MockSSHSession();
      channel = ExecChannel(clientSource: _FakeClientSource(client));
    });

    // В реальном dartssh2 `SSHSession.done` — это `_channel.done`, которое завершается ПОСЛЕ
    // того, как по каналу пришли все данные stdout/stderr (порядок SSH-сообщений: данные →
    // exit-status → channel-close). Наивный `Future.value()` в моке этот инвариант не
    // воспроизводит и создаёт гонку с ещё не доставленными чанками — поэтому здесь `done`
    // явно завязан на исчерпание потоков (broadcast, чтобы у стрима было два слушателя: сам
    // ExecChannel и это ожидание).
    void wireSession({Stream<Uint8List>? stdout, Stream<Uint8List>? stderr, int? exitCode}) {
      final stdoutStream = (stdout ?? const Stream<Uint8List>.empty()).asBroadcastStream();
      final stderrStream = (stderr ?? const Stream<Uint8List>.empty()).asBroadcastStream();
      when(client.execute(any)).thenAnswer((_) async => session);
      when(session.stdout).thenAnswer((_) => stdoutStream);
      when(session.stderr).thenAnswer((_) => stderrStream);
      when(session.stdin).thenReturn(StreamController<Uint8List>().sink);
      when(session.exitCode).thenReturn(exitCode);
      when(session.exitSignal).thenReturn(null);
      when(session.done)
          .thenAnswer((_) => Future.wait([stdoutStream.drain<void>(), stderrStream.drain<void>()]));
    }

    test('собирает stdout/stderr и возвращает exitCode', () async {
      wireSession(
        stdout: Stream.fromIterable([_bytes('hello '), _bytes('world')]),
        stderr: Stream.fromIterable([_bytes('warn')]),
        exitCode: 0,
      );

      final result = await channel.exec('echo hi', ['a', 'b']);

      expect(utf8.decode(result.stdout), 'hello world');
      expect(utf8.decode(result.stderr), 'warn');
      expect(result.exitCode, 0);
      expect(result.succeeded, isTrue);
      expect(result.timedOut, isFalse);
      expect(result.error, isNull);
    });

    test('квотирует script/args в единую команду для execute()', () async {
      wireSession(exitCode: 0);

      await channel.exec('echo "\$1"', ["it's a test"]);

      final captured = verify(client.execute(captureAny)).captured.single as String;
      expect(captured, "'/bin/sh' '-c' 'echo \"\$1\"' 'etty' 'it'\\''s a test'");
    });

    test('ненулевой exitCode — не succeeded, но и не error', () async {
      wireSession(exitCode: 13);

      final result = await channel.exec('exit 13', []);

      expect(result.exitCode, 13);
      expect(result.error, isNull);
      expect(result.succeeded, isFalse);
    });

    test('maxBuffer: данные сверх лимита отбрасываются, но не ломают выполнение', () async {
      wireSession(
        stdout: Stream.fromIterable([_bytes('a' * 10), _bytes('b' * 10), _bytes('c' * 10)]),
        exitCode: 0,
      );

      final result = await channel.exec('big-output', [], maxBufferBytes: 15);

      expect(
        result.stdout.length,
        lessThanOrEqualTo(15 + 9),
        reason: 'может захватить один чанк целиком до проверки, но не больше одного лишнего чанка',
      );
      expect(result.error, isNull);
    });

    test('таймаут: session.close() вызывается, timedOut=true', () async {
      // done зависит от close() — как в реальном SSHSession (close() → канал закрывается →
      // _channel.done завершается). Без этой связи тест не сможет отличить «done завис
      // навсегда» от «ExecChannel правильно среагировал на таймаут».
      final closeCompleter = Completer<void>();
      when(client.execute(any)).thenAnswer((_) async => session);
      when(session.stdout).thenAnswer((_) => const Stream<Uint8List>.empty());
      when(session.stderr).thenAnswer((_) => const Stream<Uint8List>.empty());
      when(session.stdin).thenReturn(StreamController<Uint8List>().sink);
      when(session.exitCode).thenReturn(null);
      when(session.exitSignal).thenReturn(null);
      when(session.done).thenAnswer((_) => closeCompleter.future);
      when(session.close()).thenAnswer((_) {
        if (!closeCompleter.isCompleted) closeCompleter.complete();
      });

      final result = await channel.exec('sleep 100', [], timeout: const Duration(milliseconds: 20));

      expect(result.timedOut, isTrue);
      verify(session.close()).called(1);
    });

    test('M1: таймаут открытия освобождает слот, поздний канал закрывается один раз', () async {
      final limitedChannel = ExecChannel(clientSource: _FakeClientSource(client), maxConcurrent: 1);
      final open = Completer<SSHSession>();
      final lateSession = MockSSHSession();
      final secondSession = MockSSHSession();
      var calls = 0;
      when(client.execute(any)).thenAnswer((_) {
        calls++;
        return calls == 1 ? open.future : Future.value(secondSession);
      });
      when(secondSession.stdout).thenAnswer((_) => const Stream<Uint8List>.empty());
      when(secondSession.stderr).thenAnswer((_) => const Stream<Uint8List>.empty());
      when(secondSession.stdin).thenReturn(StreamController<Uint8List>().sink);
      when(secondSession.exitCode).thenReturn(0);
      when(secondSession.exitSignal).thenReturn(null);
      when(secondSession.done).thenAnswer((_) async {});

      final first = await limitedChannel
          .exec('hang-open', [], timeout: const Duration(milliseconds: 30))
          .timeout(const Duration(seconds: 2));
      expect(first.timedOut, isTrue);
      expect(first.error, isNull);

      final second = await limitedChannel
          .exec('next', [], timeout: const Duration(seconds: 2))
          .timeout(const Duration(seconds: 2));
      expect(second.timedOut, isFalse);
      expect(second.error, isNull);
      expect(second.exitCode, 0);

      open.complete(lateSession);
      await Future<void>.delayed(Duration.zero);
      verify(lateSession.close()).called(1);
      verifyNever(lateSession.stdin);
      verifyNever(lateSession.stdout);
      verifyNever(lateSession.stderr);
      verifyNever(lateSession.done);
      verifyNever(client.close());
    });

    test('M1: поздняя ошибка открытия после таймаута поглощается', () async {
      final open = Completer<SSHSession>();
      when(client.execute(any)).thenAnswer((_) => open.future);
      final result = await channel
          .exec('hang', [], timeout: const Duration(milliseconds: 20))
          .timeout(const Duration(seconds: 2));
      expect(result.timedOut, isTrue);
      open.completeError(StateError('late failure'));
      await Future<void>.delayed(const Duration(milliseconds: 20));
    });

    test('M2: общий бюджет открытия и завершения, зависший done не держит канал', () async {
      final limitedChannel = ExecChannel(clientSource: _FakeClientSource(client), maxConcurrent: 1);
      const timeout = Duration(milliseconds: 800);
      final done = Completer<void>();
      var closeCalls = 0;
      var stdoutCancelled = 0;
      var stderrCancelled = 0;
      final stdoutController = StreamController<Uint8List>(onCancel: () {
        stdoutCancelled++;
      });
      final stderrController = StreamController<Uint8List>(onCancel: () {
        stderrCancelled++;
      });
      final stdinController = StreamController<Uint8List>();
      addTearDown(() async {
        await stdoutController.close();
        await stderrController.close();
        if (!stdinController.isClosed) await stdinController.close();
      });
      when(client.execute(any)).thenAnswer((_) async {
        await Future<void>.delayed(const Duration(milliseconds: 400));
        return session;
      });
      when(session.stdout).thenAnswer((_) => stdoutController.stream);
      when(session.stderr).thenAnswer((_) => stderrController.stream);
      when(session.stdin).thenReturn(stdinController.sink);
      when(session.exitCode).thenReturn(null);
      when(session.exitSignal).thenReturn(null);
      when(session.done).thenAnswer((_) => done.future);
      when(session.close()).thenAnswer((_) {
        closeCalls++;
      });

      final stopwatch = Stopwatch()..start();
      final result = await limitedChannel
          .exec('slow', [], timeout: timeout)
          .timeout(const Duration(seconds: 3));
      stopwatch.stop();

      expect(result.timedOut, isTrue);
      expect(closeCalls, 1);
      expect(stdoutCancelled, 1);
      expect(stderrCancelled, 1);
      expect(
        stopwatch.elapsed,
        lessThan(const Duration(milliseconds: 1000)),
        reason: 'открытие и завершение делят один общий бюджет',
      );
    });

    test('исключение записи stdin закрывает канал, отменяет подписки и таймер', () async {
      var stdoutCancelled = 0;
      var stderrCancelled = 0;
      final watchedStdout = StreamController<Uint8List>(onCancel: () {
        stdoutCancelled++;
      });
      final watchedStderr = StreamController<Uint8List>(onCancel: () {
        stderrCancelled++;
      });
      final closedStdin = StreamController<Uint8List>();
      closedStdin.stream.listen((_) {});
      await closedStdin.close();
      addTearDown(() async {
        await watchedStdout.close();
        await watchedStderr.close();
      });
      when(client.execute(any)).thenAnswer((_) async => session);
      when(session.stdout).thenAnswer((_) => watchedStdout.stream);
      when(session.stderr).thenAnswer((_) => watchedStderr.stream);
      when(session.stdin).thenReturn(closedStdin.sink);
      when(session.exitCode).thenReturn(null);
      when(session.exitSignal).thenReturn(null);
      var closeCalls = 0;
      when(session.close()).thenAnswer((_) {
        closeCalls++;
      });

      final result = await channel
          .exec(
            'cat',
            [],
            stdin: _bytes('payload'),
            timeout: const Duration(milliseconds: 50),
          )
          .timeout(const Duration(seconds: 2));

      expect(result.timedOut, isFalse);
      expect(result.error, isNotNull);
      expect(closeCalls, 1);
      expect(stdoutCancelled, 1);
      expect(stderrCancelled, 1);
      await Future<void>.delayed(const Duration(milliseconds: 120));
      expect(closeCalls, 1);
    });

    test('завершение до таймаута не считается таймаутом и отменяет таймер', () async {
      wireSession(exitCode: 0);
      final result = await channel.exec(
        'quick',
        [],
        timeout: const Duration(milliseconds: 80),
      );
      expect(result.timedOut, isFalse);
      expect(result.exitCode, 0);
      await Future<void>.delayed(const Duration(milliseconds: 120));
      verifyNever(session.close());
    });

    test('client.execute() бросает — возвращается error, не исключение', () async {
      when(client.execute(any)).thenThrow(Exception('channel open failed'));

      final result = await channel.exec('script', []);

      expect(result.error, isNotNull);
      expect(result.succeeded, isFalse);
    });

    test('stdin передаётся и закрывается', () async {
      final sinkController = StreamController<Uint8List>();
      final written = <int>[];
      sinkController.stream.listen(written.addAll);

      when(client.execute(any)).thenAnswer((_) async => session);
      when(session.stdout).thenAnswer((_) => const Stream<Uint8List>.empty());
      when(session.stderr).thenAnswer((_) => const Stream<Uint8List>.empty());
      when(session.stdin).thenReturn(sinkController.sink);
      when(session.exitCode).thenReturn(0);
      when(session.exitSignal).thenReturn(null);
      when(session.done).thenAnswer((_) async {
        await sinkController.close();
      });

      await channel.exec('cat', [], stdin: _bytes('payload'));

      expect(utf8.decode(written), 'payload');
    });

    test('не более maxConcurrent одновременных exec() на одном канале', () async {
      final limitedChannel = ExecChannel(clientSource: _FakeClientSource(client), maxConcurrent: 2);
      var active = 0;
      var maxActive = 0;
      final gate = Completer<void>();

      when(client.execute(any)).thenAnswer((_) async {
        active++;
        maxActive = active > maxActive ? active : maxActive;
        await gate.future;
        active--;
        return session;
      });
      when(session.stdout).thenAnswer((_) => const Stream<Uint8List>.empty());
      when(session.stderr).thenAnswer((_) => const Stream<Uint8List>.empty());
      when(session.stdin).thenReturn(StreamController<Uint8List>().sink);
      when(session.exitCode).thenReturn(0);
      when(session.exitSignal).thenReturn(null);
      when(session.done).thenAnswer((_) async {});

      final futures = [for (var i = 0; i < 5; i++) limitedChannel.exec('cmd$i', [])];
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(maxActive, lessThanOrEqualTo(2));
      gate.complete();
      await Future.wait(futures);
    });
  });
}
