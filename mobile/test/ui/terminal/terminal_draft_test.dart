import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/ui/terminal/terminal_draft.dart';
import 'package:xterm/xterm.dart' as xterm;

void main() {
  const fieldKey = Key('terminal-draft-field');
  const insertKey = Key('terminal-draft-insert');
  final field = find.byKey(fieldKey);
  final insert = find.byKey(insertKey);
  late List<String> sent;
  late List<String> otherSent;
  late xterm.Terminal terminal;
  late xterm.Terminal otherTerminal;
  late TextEditingController draft;
  late TextEditingController otherDraft;
  late bool writable;
  late bool ownerAvailable;

  setUp(() {
    sent = [];
    otherSent = [];
    terminal = xterm.Terminal()..onOutput = sent.add;
    otherTerminal = xterm.Terminal()..onOutput = otherSent.add;
    draft = TextEditingController();
    otherDraft = TextEditingController();
    writable = true;
    ownerAvailable = true;
  });

  tearDown(() {
    draft.dispose();
    otherDraft.dispose();
  });

  Future<void> build(WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => Column(
              children: [
                TextButton(
                  onPressed: () => showTerminalDraft(
                    context,
                    draft: draft,
                    terminal: terminal,
                    canInsert: () => writable,
                    isDraftAvailable: () => ownerAvailable,
                  ),
                  child: const Text('First tab'),
                ),
                TextButton(
                  onPressed: () => showTerminalDraft(
                    context,
                    draft: otherDraft,
                    terminal: otherTerminal,
                    canInsert: () => true,
                  ),
                  child: const Text('Second tab'),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Future<void> open(WidgetTester tester, [String tab = 'First tab']) async {
    await tester.tap(find.text(tab));
    await tester.pumpAndSettle();
  }

  Future<void> pressInsert(WidgetTester tester) async {
    await tester.pumpAndSettle();
    await tester.ensureVisible(insert);
    await tester.pumpAndSettle();
    await tester.tap(insert);
    await tester.pumpAndSettle();
  }

  testWidgets('editor changes stay in their tab and close does not send', (
    tester,
  ) async {
    await build(tester);
    await open(tester);
    await tester.enterText(field, 'Первая строка\nВторая строка');
    await tester.testTextInput.receiveAction(TextInputAction.newline);
    await tester.pump();
    expect(sent, isEmpty);
    await tester.tap(find.byTooltip('Закрыть черновик'));
    await tester.pumpAndSettle();
    expect(draft.text, 'Первая строка\nВторая строка');

    await open(tester, 'Second tab');
    expect(tester.widget<TextField>(field).controller?.text, isEmpty);
    await tester.enterText(field, 'Позже');
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(otherDraft.text, 'Позже');
    expect(otherSent, isEmpty);

    await open(tester);
    expect(
      tester.widget<TextField>(field).controller?.text,
      'Первая строка\nВторая строка',
    );
    expect(sent, isEmpty);
  });

  testWidgets('explicit one-line insert keeps spaces and adds no Enter', (
    tester,
  ) async {
    await build(tester);
    await open(tester);
    expect(tester.widget<FilledButton>(insert).onPressed, isNull);
    await tester.enterText(field, '  тест 🙂  ');
    await pressInsert(tester);
    expect(sent, ['  тест 🙂  ']);
    expect(otherSent, isEmpty);
    expect(draft.text, isEmpty);
    expect(field, findsNothing);
  });

  testWidgets('multiline bracketed insert sends one payload with no suffix', (
    tester,
  ) async {
    terminal.write('\x1b[?2004h');
    await build(tester);
    await open(tester);
    await tester.enterText(field, 'первая\n\tвторая\n');
    await pressInsert(tester);
    expect(sent, ['\x1b[200~первая\n\tвторая\n\x1b[201~']);
    expect(draft.text, isEmpty);
  });

  for (final text in ['line\nline', 'line\rline', 'line\tline']) {
    testWidgets('no bracketed mode: reject ${text.codeUnitAt(4)}', (
      tester,
    ) async {
      await build(tester);
      await open(tester);
      await tester.enterText(field, text);
      await pressInsert(tester);
      expect(sent, isEmpty);
      expect(draft.text, text);
      expect(find.textContaining('не поддерживает'), findsOneWidget);
    });
  }

  testWidgets('block control bytes even in bracketed mode', (tester) async {
    terminal.write('\x1b[?2004h');
    await build(tester);
    await open(tester);
    const text = 'paste\x1b[201~\n';
    await tester.enterText(field, text);
    await pressInsert(tester);
    expect(sent, isEmpty);
    expect(draft.text, text);
    expect(find.textContaining('управляющие символы'), findsOneWidget);
  });

  testWidgets('disconnected or inactive tab keeps draft for retry', (
    tester,
  ) async {
    await build(tester);
    await open(tester);
    await tester.enterText(field, 'Не потерять');
    writable = false;
    await pressInsert(tester);
    expect(sent, isEmpty);
    expect(draft.text, 'Не потерять');
    expect(find.textContaining('Вкладка недоступна'), findsOneWidget);

    writable = true;
    await pressInsert(tester);
    expect(sent, ['Не потерять']);
    expect(draft.text, isEmpty);
  });

  testWidgets('a synchronous write failure never discards the draft', (
    tester,
  ) async {
    terminal.onOutput = (_) => throw StateError('fixture: channel closed');
    await build(tester);
    await open(tester);
    await tester.enterText(field, 'Оставить черновик');
    await pressInsert(tester);
    expect(draft.text, 'Оставить черновик');
    expect(find.textContaining('Не удалось вставить'), findsOneWidget);
  });

  testWidgets('app hides the draft on background and preserves its text', (
    tester,
  ) async {
    await build(tester);
    await open(tester);
    await tester.enterText(field, 'Не показывать на блокировке');
    final binding = tester.binding;
    addTearDown(
      () => binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed),
    );
    // Inactive alone is used for brief system prompts.
    binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    await tester.pumpAndSettle();
    expect(field, findsOneWidget);
    binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    await tester.pump();
    binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpAndSettle();
    expect(field, findsNothing);
    expect(draft.text, 'Не показывать на блокировке');
    expect(sent, isEmpty);
    await open(tester);
    expect(tester.widget<TextField>(field).controller?.text, draft.text);
  });

  testWidgets('a vanished draft owner is never written to', (tester) async {
    await build(tester);
    await open(tester);
    await tester.enterText(field, 'Остаться в исходной вкладке');
    ownerAvailable = false;
    await tester.enterText(field, 'Не записывать после удаления владельца');
    await tester.pumpAndSettle();
    expect(draft.text, 'Остаться в исходной вкладке');
    expect(field, findsNothing);
    expect(sent, isEmpty);
  });

  testWidgets('landscape with IME has reachable editor and action', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(640, 340);
    tester.view.viewInsets = const FakeViewPadding(bottom: 200);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    addTearDown(tester.view.resetViewInsets);
    await build(tester);
    await open(tester);
    await tester.enterText(field, 'Узкий экран');
    await pressInsert(tester);
    expect(sent, ['Узкий экран']);
    expect(tester.takeException(), isNull);
  });
}
