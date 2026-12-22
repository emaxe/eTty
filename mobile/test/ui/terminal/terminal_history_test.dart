import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/ui/terminal/terminal_history.dart';
import 'package:xterm/xterm.dart' as xterm;

class _Fixture {
  _Fixture({bool isTmux = false, int maxLines = 100})
    : terminal = xterm.Terminal(maxLines: maxLines) {
    history = TerminalHistoryController(
      terminal: terminal,
      terminalController: selection,
      scrollController: scroll,
      viewKey: view,
      isTmux: isTmux,
    );
    terminal.onResize = (_, _, _, _) => history.handleViewportResize();
  }

  final xterm.Terminal terminal;
  final selection = xterm.TerminalController();
  final scroll = ScrollController();
  final view = GlobalKey<xterm.TerminalViewState>();
  late final TerminalHistoryController history;

  Future<void> mount(WidgetTester tester) async {
    tester.view.physicalSize = const Size(320, 560);
    tester.view.devicePixelRatio = 1;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      history.dispose();
      selection.dispose();
      scroll.dispose();
    });
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Column(
            children: [
              TerminalHistorySearchBar(controller: history),
              Expanded(
                child: Stack(
                  fit: StackFit.expand,
                  children: [
                    xterm.TerminalView(
                      terminal,
                      key: view,
                      controller: selection,
                      scrollController: scroll,
                    ),
                    Positioned(
                      right: 4,
                      bottom: 4,
                      child: TerminalHistoryLiveButton(controller: history),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  void append(int first, int end) {
    terminal.write(
      List.generate(end - first, (i) => 'row ${i + first}\r\n').join(),
    );
  }

  Future<void> query(WidgetTester tester, String query) async {
    history.openSearch();
    await tester.pump();
    await tester.enterText(
      find.byKey(const Key('terminal-history-query')),
      query,
    );
    await tester.pump(const Duration(milliseconds: 150));
    await tester.pumpAndSettle();
  }

  int get top =>
      (scroll.offset / view.currentState!.renderTerminal.lineHeight).floor();
}

void main() {
  testWidgets('поиск листает реальные совпадения и не меняет выделение', (
    tester,
  ) async {
    final f = _Fixture();
    await f.mount(tester);
    f.terminal.write('needle first\r\n');
    f.append(0, 62);
    f.terminal.write('NEEDLE second\r\n');
    await tester.pumpAndSettle();

    await f.query(tester, 'needle');
    expect(find.text('1 из 2'), findsOneWidget);
    expect(f.scroll.offset, lessThan(f.scroll.position.maxScrollExtent));
    expect(f.selection.highlights, hasLength(1));
    expect(
      f.terminal.buffer.getText(f.selection.highlights.single.range!),
      'needle',
    );
    expect(f.selection.selection, isNull);

    await tester.tap(find.byTooltip('Следующее совпадение'));
    await tester.pumpAndSettle();
    expect(find.text('2 из 2'), findsOneWidget);
    expect(
      f.terminal.buffer.getText(f.selection.highlights.single.range!),
      'NEEDLE',
    );

    await tester.tap(find.byTooltip('Закрыть поиск'));
    await tester.pumpAndSettle();
    expect(f.selection.highlights, isEmpty);
  });

  testWidgets(
    'старый вывод остаётся на месте, новые строки не считаются по чанкам',
    (tester) async {
      final f = _Fixture();
      await f.mount(tester);
      f.append(0, 60);
      await tester.pumpAndSettle();
      f.scroll.jumpTo(20);
      await tester.pumpAndSettle();
      final initial = f.scroll.offset;
      expect(find.text('К последнему выводу'), findsOneWidget);

      f.terminal.write('partial');
      await tester.pumpAndSettle();
      expect(f.history.unreadRows, 0);
      f.terminal.write('\r\nnew one\r\nnew two\r\n');
      await tester.pumpAndSettle();
      expect(f.scroll.offset, initial);
      expect(find.text('+3'), findsOneWidget);

      await tester.tap(find.byKey(const Key('terminal-history-live')));
      await tester.pumpAndSettle();
      expect(f.scroll.offset, f.scroll.position.maxScrollExtent);
      expect(f.history.unreadRows, 0);
      expect(find.byKey(const Key('terminal-history-live')), findsNothing);
      f.append(70, 72);
      await tester.pumpAndSettle();
      expect(f.scroll.offset, f.scroll.position.maxScrollExtent);
    },
  );

  testWidgets('циклическое отсечение строк не сдвигает сохранившийся текст', (
    tester,
  ) async {
    final f = _Fixture(maxLines: 64);
    await f.mount(tester);
    f.append(0, 90);
    await tester.pumpAndSettle();
    final height = f.view.currentState!.renderTerminal.lineHeight;
    f.scroll.jumpTo(height * 10 + 1);
    await tester.pumpAndSettle();
    final row = f.terminal.buffer.lines[f.top];
    final before = f.scroll.offset;
    f.append(91, 95);
    await tester.pumpAndSettle();
    expect(f.terminal.buffer.lines[f.top], same(row));
    expect(f.scroll.offset, closeTo(before - 4 * height, 0.01));
    expect(f.history.unreadRows, 4);
  });

  testWidgets('новые совпадения не сбрасывают позицию поиска и прокрутки', (
    tester,
  ) async {
    final f = _Fixture();
    await f.mount(tester);
    f.terminal.write('ready\r\n');
    f.append(0, 52);
    await tester.pumpAndSettle();
    await f.query(tester, 'ready');
    final initial = f.scroll.offset;
    f.terminal.write('ready\r\nready\r\n');
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 150));
    await tester.pumpAndSettle();
    expect(find.text('1 из 3'), findsOneWidget);
    expect(f.scroll.offset, initial);
    expect(f.history.unreadRows, 2);
  });

  testWidgets('tmux: поиск только по текущему экрану', (tester) async {
    final f = _Fixture(isTmux: true);
    await f.mount(tester);
    f.terminal.write('visible old match\r\n');
    f.append(0, 70);
    f.terminal.write('visible current match\r\n');
    await tester.pumpAndSettle();
    await f.query(tester, 'visible');
    expect(find.text('1 из 1 • только отображаемый экран'), findsOneWidget);
    expect(f.history.showJump, isFalse);
  });

  testWidgets('alternate screen: поиск не читает обычный буфер', (
    tester,
  ) async {
    final f = _Fixture();
    await f.mount(tester);
    f.terminal.write('plain old phrase\r\n');
    f.terminal.write('\x1b[?1049hTUI phrase');
    await tester.pumpAndSettle();
    await f.query(tester, 'phrase');
    expect(find.text('1 из 1 • только отображаемый экран'), findsOneWidget);
    f.terminal.write('\x1b[?1049l');
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 150));
    await tester.pumpAndSettle();
    expect(find.text('1 из 1'), findsOneWidget);
  });

  testWidgets('мягкий перенос и широкие символы сохраняют координаты', (
    tester,
  ) async {
    final f = _Fixture();
    await f.mount(tester);
    final cols = f.terminal.viewWidth;
    f.terminal.write('${List.filled(cols - 1, "x").join()}aБ界\r\n');
    await tester.pumpAndSettle();
    await f.query(tester, 'aб界');
    expect(find.text('1 из 1'), findsOneWidget);
    final range = f.selection.highlights.single.range!;
    expect(range.begin.y, lessThan(range.end.y));
    expect(f.terminal.buffer.getText(range), 'aБ界');
  });
}
