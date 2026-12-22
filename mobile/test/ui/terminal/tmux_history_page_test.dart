import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/domain/tmux_history.dart';
import 'package:mobile/ui/terminal/tmux_history_page.dart';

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
}
