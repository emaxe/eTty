import 'package:flutter/material.dart';
import 'package:xterm/xterm.dart' as xterm;

import 'package:mobile/platform/system_clipboard.dart';

/// Сообщение пользователю из виджет-слоя терминала. `ScaffoldMessenger` может быть недоступен
/// (виджет вне `Scaffold`, юнит-тест) — тогда сообщение просто не показывается.
void showTerminalMessage(BuildContext context, String text) =>
    ScaffoldMessenger.maybeOf(context)
      ?..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(text)));

/// ESC, C0/C1 и DEL могут менять режим терминала вместо вставки текста.
bool containsUnsafeTerminalInput(String text) => text.codeUnits.any(
  (c) => (c < 32 && c != 9 && c != 10 && c != 13) || (c >= 127 && c <= 159),
);

/// «📋 Вставить»: текст из системного буфера → канал через `terminal.paste` (bracketed paste,
/// если приложение его включило). Пустой/недоступный буфер — сообщение, в канал ничего.
///
/// Вынесено из `TerminalGestureLayer`, потому что то же действие нужно панели плавающей кнопки и
/// её тапам: расхождение в поведении (снимать ли выделение, что писать при пустом буфере) было бы
/// багом, а не фичей.
Future<void> pasteFromClipboard(
  BuildContext context, {
  required xterm.Terminal terminal,
  bool Function()? canPaste,
}) async {
  final text = await readSystemClipboard();
  if (!context.mounted || canPaste?.call() == false) return;
  if (text == null || text.isEmpty) {
    showTerminalMessage(context, 'Буфер обмена пуст');
    return;
  }
  // Не отправляем ESC, Ctrl+C, C1 и другие управляющие коды из буфера.
  if (containsUnsafeTerminalInput(text)) {
    showTerminalMessage(
      context,
      'В буфере есть управляющие символы. Вставка отменена.',
    );
    return;
  }
  if (!terminal.bracketedPasteMode &&
      (text.contains('\n') || text.contains('\r'))) {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Вставить несколько строк?'),
        content: const Text(
          'Терминал может сразу выполнить команды, после которых есть перенос строки.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('Отмена'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('Вставить'),
          ),
        ],
      ),
    );
    if (confirmed != true || !context.mounted || canPaste?.call() == false) {
      return;
    }
  }
  terminal.paste(text);
}

/// «⧉ Копировать»: выделение xterm → системный буфер. Без выделения — сообщение, буфер не трогаем.
/// Выделение снимается только после успешной записи: при отказе платформы оно остаётся, чтобы
/// пользователь мог повторить, а вместо ложного «Скопировано» показывается ошибка.
Future<void> copySelectionToClipboard(
  BuildContext context, {
  required xterm.Terminal terminal,
  required xterm.TerminalController controller,
}) async {
  final selection = controller.selection;
  final text = selection == null ? '' : terminal.buffer.getText(selection);
  if (text.isEmpty) {
    showTerminalMessage(
      context,
      'Удерживайте палец на тексте и протяните, чтобы выделить',
    );
    return;
  }
  final written = await writeSystemClipboard(text);
  if (!context.mounted) return;
  if (!written) {
    showTerminalMessage(context, 'Не удалось записать в буфер обмена');
    return;
  }
  final current = controller.selection;
  if (current != null && terminal.buffer.getText(current) == text) {
    controller.clearSelection();
  }
  showTerminalMessage(context, 'Скопировано');
}
