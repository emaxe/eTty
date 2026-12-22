import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/ui/terminal/clipboard_actions.dart';
import 'package:mobile/ui/terminal/terminal_gestures.dart';
import 'package:mobile/ui/terminal/terminal_tools_bar.dart';
import 'package:xterm/xterm.dart' as xterm;

void main() {
  late List<String> output;
  late List<String> clipboardWrites;
  late xterm.Terminal terminal;
  late xterm.TerminalController controller;
  late ScrollController scroll;
  late GlobalKey<xterm.TerminalViewState> viewKey;
  late bool canPaste;
  String? clipboard;
  Completer<Map<String, String>>? delayedRead;

  final pasteButton = find.byKey(const Key('terminal-paste'));
  final copyButton = find.byKey(const Key('terminal-copy'));
  final scrollButton = find.byKey(const Key('terminal-scroll-mode'));

  setUp(() {
    output = [];
    clipboardWrites = [];
    terminal = xterm.Terminal()..onOutput = output.add;
    controller = xterm.TerminalController();
    scroll = ScrollController();
    viewKey = GlobalKey<xterm.TerminalViewState>();
    clipboard = null;
    delayedRead = null;
    canPaste = true;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, (call) async {
          if (call.method == 'Clipboard.getData') {
            if (delayedRead != null) return delayedRead!.future;
            return clipboard == null ? null : {'text': clipboard};
          }
          if (call.method == 'Clipboard.setData') {
            clipboardWrites.add((call.arguments as Map)['text'] as String);
          }
          return null;
        });
  });

  tearDown(() {
    controller.dispose();
    scroll.dispose();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, null);
  });

  Future<void> pump(WidgetTester tester, {bool connected = true}) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(320, 640);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    var mode = TerminalScrollMode.automatic;
    await tester.pumpWidget(
      MaterialApp(
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context)
              .copyWith(textScaler: TextScaler.linear(1.35)),
          child: child!,
        ),
        home: Scaffold(
          body: StatefulBuilder(
            builder: (context, setState) => Column(
              children: [
                Expanded(
                  child: Stack(
                    fit: StackFit.expand,
                    children: [
                      xterm.TerminalView(
                        terminal,
                        key: viewKey,
                        controller: controller,
                        scrollController: scroll,
                      ),
                      TerminalGestureLayer(
                        terminal: terminal,
                        viewKey: viewKey,
                        controller: controller,
                        scrollController: scroll,
                        isTmux: true,
                        write: output.add,
                        writeBytes: (bytes) =>
                            output.add(String.fromCharCodes(bytes)),
                        scrollMode: mode,
                      ),
                    ],
                  ),
                ),
                TerminalToolsBar(
                  controller: controller,
                  mode: mode,
                  onModeChanged: (value) => setState(() => mode = value),
                  onPaste: connected
                      ? () => pasteFromClipboard(
                          context,
                          terminal: terminal,
                          canPaste: () => canPaste,
                        )
                      : null,
                  onCopy: () => copySelectionToClipboard(
                    context,
                    terminal: terminal,
                    controller: controller,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.pump();
  }

  testWidgets('поиск, черновик и режим прокрутки доступны на узком экране', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(280, 600);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final draft = TextEditingController(text: 'Черновик вкладки A');
    addTearDown(draft.dispose);
    var openedSearch = 0;
    var openedDraft = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: TerminalToolsBar(
            controller: controller,
            mode: TerminalScrollMode.automatic,
            onModeChanged: (_) {},
            onPaste: () async {},
            onCopy: () async {},
            onSearch: () => openedSearch++,
            onDraft: () => openedDraft++,
            draft: draft,
          ),
        ),
      ),
    );
    await tester.tap(find.byKey(const Key('terminal-search')));
    await tester.tap(find.byKey(const Key('terminal-draft')));
    expect(openedSearch, 1);
    expect(openedDraft, 1);
    await tester.tap(scrollButton);
    await tester.pumpAndSettle();
    expect(find.text('PgUp/PgDn'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('вставка без клавиатуры не дописывает Enter', (tester) async {
    clipboard = 'Привет 🌿';
    await pump(tester);
    expect(viewKey.currentState!.hasInputConnection, isFalse);
    await tester.tap(pasteButton);
    await tester.pumpAndSettle();
    expect(output, ['Привет 🌿']);
    expect(viewKey.currentState!.hasInputConnection, isFalse);
  });

  testWidgets(
    'вставка отключена без соединения; подсказка копирования доступна',
    (tester) async {
      await pump(tester, connected: false);
      expect(tester.widget<IconButton>(pasteButton).onPressed, isNull);
      await tester.tap(copyButton);
      await tester.pumpAndSettle();
      expect(find.textContaining('Удерживайте палец'), findsOneWidget);
      expect(output, isEmpty);
      expect(clipboardWrites, isEmpty);
    },
  );

  testWidgets('опасный многострочный текст можно отменить; буфер не меняется', (
    tester,
  ) async {
    clipboard = 'one\ntwo\n';
    await pump(tester);
    await tester.tap(pasteButton);
    await tester.pumpAndSettle();
    expect(output, isEmpty);
    await tester.tap(find.text('Отмена'));
    await tester.pumpAndSettle();
    expect(output, isEmpty);
    expect(clipboardWrites, isEmpty);
  });

  testWidgets('вставка прерывается при смене вкладки во время чтения', (
    tester,
  ) async {
    final pending = delayedRead = Completer<Map<String, String>>();
    await pump(tester);
    await tester.tap(pasteButton);
    await tester.pump();
    canPaste = false;
    pending.complete({'text': 'old tab'});
    await tester.pumpAndSettle();
    expect(output, isEmpty);
  });

  testWidgets('выделение и копирование в TUI с мышью на узком экране', (
    tester,
  ) async {
    await pump(tester);
    terminal.write('\x1b[?1049h\x1b[?1000h\x1b[?1006halpha beta');
    await tester.pump();
    await tester.longPressAt(const Offset(12, 8));
    await tester.pumpAndSettle();
    expect(find.byTooltip('Снять выделение'), findsOneWidget);
    await tester.tap(copyButton);
    await tester.pumpAndSettle();
    expect(clipboardWrites, ['alpha']);
    expect(controller.selection, isNull);
    expect(output, isEmpty);
    expect(tester.takeException(), isNull);
  });

  testWidgets('руками выбрать PgUp/PgDn и прокрутить TUI через tmux', (
    tester,
  ) async {
    await pump(tester);
    terminal.write('\x1b[?1000h');
    await tester.tap(scrollButton);
    await tester.pumpAndSettle();
    await tester.tap(find.text('PgUp/PgDn'));
    await tester.pumpAndSettle();
    await tester.dragFrom(const Offset(140, 330), const Offset(0, 200));
    expect(output.toSet(), {'\x1b[5~'});
    expect(tester.takeException(), isNull);
  });

  testWidgets('управляющие символы не отправляются даже в bracketed paste', (
    tester,
  ) async {
    clipboard = 'test\x1b[201~\r';
    await pump(tester);
    terminal.write('\x1b[?2004h');
    await tester.tap(pasteButton);
    await tester.pumpAndSettle();
    expect(find.textContaining('управляющие символы'), findsOneWidget);
    expect(output, isEmpty);
  });
}
