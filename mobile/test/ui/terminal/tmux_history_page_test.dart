import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/domain/tmux_history.dart';
import 'package:mobile/transport/exec_channel.dart';
import 'package:mobile/ui/terminal/tmux_history_page.dart';

class _ScriptedExec implements RemoteExec {
  _ScriptedExec(this.next);

  final Future<ExecResult> Function() next;

  @override
  Future<ExecResult> exec(
    String script,
    List<String> args, {
    Uint8List? stdin,
    Duration? timeout,
    int? maxBufferBytes,
  }) => next();
}

ExecResult _okSnapshot(String text) => ExecResult(
  exitCode: 0,
  stdout: Uint8List.fromList(utf8.encode(text)),
  stderr: Uint8List(0),
  timedOut: false,
);

void main() {
  const query = Key('tmux-history-query');

  testWidgets(
    'поиск показывает только строки со совпадением без учёта регистра',
    (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          home: TmuxHistoryPage(
            load: () async => 'Первая\nЕщё Alpha test\nalpha beta\n',
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.textContaining('Снимок активной панели'), findsOneWidget);
      await tester.enterText(find.byKey(query), 'ALPHA');
      await tester.pumpAndSettle();
      expect(find.text('Строк с совпадениями: 2'), findsOneWidget);
      expect(
        find.textContaining('Alpha test', findRichText: true),
        findsOneWidget,
      );
      expect(find.textContaining('Первая', findRichText: true), findsNothing);
      await tester.enterText(find.byKey(query), '[literally]');
      await tester.pumpAndSettle();
      expect(find.text('Совпадений нет'), findsOneWidget);
    },
  );

  testWidgets('обновление запускается вручную и сохраняет запрос', (
    tester,
  ) async {
    var calls = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: TmuxHistoryPage(
          load: () async {
            calls++;
            return calls == 1 ? 'first\n' : 'first\nfirst again\n';
          },
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(query), 'first');
    await tester.pumpAndSettle();
    expect(calls, 1);
    await tester.tap(find.byTooltip('Обновить снимок'));
    await tester.pumpAndSettle();
    expect(calls, 2);
    expect(find.text('Строк с совпадениями: 2'), findsOneWidget);
  });

  testWidgets('показывает сбой чтения и позволяет обновить', (tester) async {
    var calls = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: TmuxHistoryPage(
          load: () async {
            if (++calls == 1) {
              throw const TmuxHistoryException('Сеанс недоступен');
            }
            return 'reconnected\n';
          },
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Сеанс недоступен'), findsOneWidget);
    await tester.tap(find.byTooltip('Обновить снимок'));
    await tester.pumpAndSettle();
    expect(
      find.textContaining('reconnected', findRichText: true),
      findsOneWidget,
    );
  });

  testWidgets(
    'уход в фон закрывает снимок, незавершённый запрос не роняет экран',
    (tester) async {
      final response = Completer<String>();
      await tester.pumpWidget(
        MaterialApp(
          home: Builder(
            builder: (context) => Scaffold(
              body: TextButton(
                onPressed: () => Navigator.of(context).push<void>(
                  MaterialPageRoute(
                    builder: (_) =>
                        TmuxHistoryPage(load: () => response.future),
                  ),
                ),
                child: const Text('open snapshot'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open snapshot'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 350));
      expect(find.text('История tmux'), findsOneWidget);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      await tester.pump();
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(find.text('История tmux'), findsNothing);
      response.complete('late response');
      await tester.pump();
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'M4: таймаут показывает ошибку, повтор по кнопке загружает историю',
    (tester) async {
      var calls = 0;
      final exec = _ScriptedExec(() {
        calls++;
        if (calls == 1) {
          return Future.value(
            ExecResult(
              stdout: Uint8List(0),
              stderr: Uint8List(0),
              timedOut: true,
            ),
          );
        }
        return Future.value(_okSnapshot('первая строка\nвторая строка\n'));
      });
      final service = TmuxHistoryService(exec: exec, socket: 'etty');
      await tester.pumpWidget(
        MaterialApp(
          home: TmuxHistoryPage(load: () => service.capture('project-1')),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Читаю снимок…'), findsNothing);
      expect(find.text('tmux не ответил. Попробуйте ещё раз.'), findsOneWidget);
      final refresh = tester.widget<IconButton>(
        find.ancestor(
          of: find.byIcon(Icons.refresh),
          matching: find.byType(IconButton),
        ),
      );
      expect(refresh.onPressed, isNotNull);

      await tester.tap(find.byTooltip('Обновить снимок'));
      await tester.pumpAndSettle();

      expect(calls, 2);
      expect(find.text('Читаю снимок…'), findsNothing);
      expect(find.text('tmux не ответил. Попробуйте ещё раз.'), findsNothing);
      expect(find.textContaining('Снимок активной панели'), findsOneWidget);
      expect(
        find.textContaining('первая строка', findRichText: true),
        findsOneWidget,
      );
      expect(
        find.textContaining('вторая строка', findRichText: true),
        findsOneWidget,
      );
    },
  );

  testWidgets(
    'M4: уход со страницы до завершения повтора не вызывает ошибок',
    (tester) async {
      final pending = Completer<ExecResult>();
      var calls = 0;
      final exec = _ScriptedExec(() {
        calls++;
        if (calls == 1) {
          return Future.value(
            ExecResult(
              stdout: Uint8List(0),
              stderr: Uint8List(0),
              timedOut: true,
            ),
          );
        }
        return pending.future;
      });
      final service = TmuxHistoryService(exec: exec, socket: 'etty');
      await tester.pumpWidget(
        MaterialApp(
          home: Builder(
            builder: (context) => Scaffold(
              body: TextButton(
                onPressed: () => Navigator.of(context).push<void>(
                  MaterialPageRoute(
                    builder: (_) =>
                        TmuxHistoryPage(load: () => service.capture('project-1')),
                  ),
                ),
                child: const Text('open snapshot'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open snapshot'));
      await tester.pumpAndSettle();
      expect(find.text('tmux не ответил. Попробуйте ещё раз.'), findsOneWidget);

      await tester.tap(find.byTooltip('Обновить снимок'));
      await tester.pump();
      expect(find.text('Читаю снимок…'), findsOneWidget);

      Navigator.of(tester.element(find.byType(TmuxHistoryPage))).pop();
      await tester.pumpAndSettle();
      expect(find.byType(TmuxHistoryPage), findsNothing);

      pending.complete(_okSnapshot('поздний снимок\n'));
      await tester.pump();
      expect(tester.takeException(), isNull);
    },
  );
}
