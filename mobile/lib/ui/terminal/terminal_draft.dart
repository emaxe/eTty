import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/ui/terminal/clipboard_actions.dart';
import 'package:xterm/xterm.dart' as xterm;

/// Edits text without focus or keystrokes reaching the PTY. The caller owns a
/// separate [draft] for each tab and checks that its session is still writable.
Future<void> showTerminalDraft(
  BuildContext context, {
  required TextEditingController draft,
  required xterm.Terminal terminal,
  required bool Function() canInsert,
  bool Function()? isDraftAvailable,
}) {
  final initialText = draft.text;
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    showDragHandle: true,
    constraints: const BoxConstraints(maxWidth: 640),
    builder: (_) => _TerminalDraftSheet(
      draft: draft,
      initialText: initialText,
      isDraftAvailable: isDraftAvailable,
      terminal: terminal,
      canInsert: canInsert,
    ),
  );
}

class _TerminalDraftSheet extends StatefulWidget {
  const _TerminalDraftSheet({
    required this.draft,
    required this.initialText,
    required this.isDraftAvailable,
    required this.terminal,
    required this.canInsert,
  });

  final TextEditingController draft;
  final String initialText;
  final bool Function()? isDraftAvailable;
  final xterm.Terminal terminal;
  final bool Function() canInsert;

  @override
  State<_TerminalDraftSheet> createState() => _TerminalDraftSheetState();
}

class _TerminalDraftSheetState extends State<_TerminalDraftSheet>
    with WidgetsBindingObserver {
  late final _editor = TextEditingController(text: widget.initialText);
  bool get _draftAvailable => widget.isDraftAvailable?.call() ?? true;
  String? _error;
  bool _inserting = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.hidden ||
        state == AppLifecycleState.paused) {
      _deferDismiss();
    }
  }

  // Keep the editor from sitting above a biometric lock on the shared
  // Navigator. Remove only this route, without leaving content in a transition.
  void _deferDismiss() {
    scheduleMicrotask(() {
      if (!mounted) return;
      final route = ModalRoute.of(context);
      if (route != null && route.isActive) route.navigator?.removeRoute(route);
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _editor.dispose();
    super.dispose();
  }

  void _edit(String value) {
    if (!_draftAvailable) {
      _deferDismiss();
      return;
    }
    widget.draft.text = value;
    setState(() => _error = null);
  }

  void _insert() {
    if (_inserting || ModalRoute.of(context)?.isCurrent != true) return;
    if (!_draftAvailable) {
      _deferDismiss();
      return;
    }
    final text = _editor.text;
    if (text.trim().isEmpty) return;
    if (!widget.canInsert() || widget.terminal.onOutput == null) {
      setState(() {
        _error =
            'Вкладка недоступна. Закройте редактор и проверьте соединение.';
      });
      return;
    }
    if (containsUnsafeTerminalInput(text)) {
      setState(() {
        _error = 'В тексте есть управляющие символы. Удалите их и повторите.';
      });
      return;
    }
    if (!widget.terminal.bracketedPasteMode &&
        (text.contains('\n') || text.contains('\r') || text.contains('\t'))) {
      setState(() {
        _error =
            'Программа не поддерживает безопасную вставку строк и табуляций. '
            'Откройте ввод в нужном приложении или вставляйте по одной строке.';
      });
      return;
    }
    // No Enter, trimming, newline conversion, or extra key commands.
    _inserting = true;
    try {
      widget.terminal.paste(text);
    } on Object {
      setState(() {
        _inserting = false;
        _error =
            'Не удалось вставить текст. Проверьте терминал перед повтором.';
      });
      return;
    }
    if (_draftAvailable) widget.draft.clear();
    Navigator.pop(context);
  }

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      top: false,
      child: Padding(
        padding: EdgeInsets.only(
          bottom: MediaQuery.viewInsetsOf(context).bottom,
        ),
        child: LayoutBuilder(
          builder: (context, constraints) {
            final compact = constraints.maxHeight < 390;
            return SingleChildScrollView(
              padding: EdgeInsets.fromLTRB(16, 0, 16, compact ? 8 : 16),
              keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.manual,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          'Черновик',
                          style: Theme.of(context).textTheme.titleLarge,
                        ),
                      ),
                      IconButton(
                        tooltip: 'Закрыть черновик',
                        onPressed: () => Navigator.pop(context),
                        icon: const Icon(Icons.close),
                      ),
                    ],
                  ),
                  if (!compact) ...[
                    const Text(
                      'Текст останется в этой вкладке, пока она открыта.',
                    ),
                    const SizedBox(height: 12),
                  ],
                  TextField(
                    key: const Key('terminal-draft-field'),
                    controller: _editor,
                    autofocus: true,
                    minLines: compact ? 1 : 4,
                    maxLines: compact ? 3 : 10,
                    keyboardType: TextInputType.multiline,
                    textInputAction: TextInputAction.newline,
                    textCapitalization: TextCapitalization.none,
                    autocorrect: false,
                    smartDashesType: SmartDashesType.disabled,
                    smartQuotesType: SmartQuotesType.disabled,
                    onChanged: _edit,
                    decoration: InputDecoration(
                      labelText: 'Текст запроса',
                      alignLabelWithHint: true,
                      border: const OutlineInputBorder(),
                      errorText: _error,
                      errorMaxLines: 6,
                    ),
                  ),
                  const SizedBox(height: 8),
                  FilledButton.icon(
                    key: const Key('terminal-draft-insert'),
                    onPressed: _editor.text.trim().isEmpty ? null : _insert,
                    icon: const Icon(Icons.input_outlined),
                    label: const Text('Вставить в терминал'),
                  ),
                  if (!compact)
                    Text(
                      'Не отправляет запрос за вас.',
                      textAlign: TextAlign.center,
                      style: Theme.of(context).textTheme.bodySmall,
                    ),
                ],
              ),
            );
          },
        ),
      ),
    );
  }
}
