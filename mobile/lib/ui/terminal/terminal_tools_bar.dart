import 'package:flutter/material.dart';
import 'package:xterm/xterm.dart' as xterm;

import 'package:mobile/ui/terminal/terminal_gestures.dart';

extension _ScrollLabels on TerminalScrollMode {
  String get label => switch (this) {
    TerminalScrollMode.automatic => 'Авто',
    TerminalScrollMode.history => 'История',
    TerminalScrollMode.wheel => 'Колесо TUI',
    TerminalScrollMode.pages => 'PgUp/PgDn',
    TerminalScrollMode.arrows => 'Стрелки',
  };

  String get description => switch (this) {
    TerminalScrollMode.automatic => 'Обычная история или режим приложения',
    TerminalScrollMode.history => 'История терминала или tmux',
    TerminalScrollMode.wheel => 'Для приложений с поддержкой мыши',
    TerminalScrollMode.pages => 'Листать экран страницами',
    TerminalScrollMode.arrows => 'Для TUI, где листают стрелками',
  };
}

/// Доступна над клавиатурой и без неё; высота не меняется при выборе текста.
class TerminalToolsBar extends StatefulWidget {
  const TerminalToolsBar({
    super.key,
    required this.controller,
    required this.mode,
    required this.onModeChanged,
    required this.onPaste,
    required this.onCopy,
    this.onSearch,
    this.onDraft,
    this.draft,
  });

  final xterm.TerminalController controller;
  final TerminalScrollMode mode;
  final ValueChanged<TerminalScrollMode> onModeChanged;
  final Future<void> Function()? onPaste;
  final Future<void> Function() onCopy;
  final VoidCallback? onSearch;
  final VoidCallback? onDraft;
  final TextEditingController? draft;

  @override
  State<TerminalToolsBar> createState() => _TerminalToolsBarState();
}

class _TerminalToolsBarState extends State<TerminalToolsBar> {
  bool _pasting = false;

  Future<void> _paste() async {
    final paste = widget.onPaste;
    if (_pasting || paste == null) return;
    setState(() => _pasting = true);
    try {
      await paste();
    } finally {
      if (mounted) setState(() => _pasting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Material(
      color: scheme.surfaceContainerHigh,
      child: ListenableBuilder(
        listenable: Listenable.merge([widget.controller, widget.draft]),
        builder: (context, _) {
          final selected = widget.controller.selection != null;
          return SizedBox(
            height: kMinInteractiveDimension,
            child: Row(
              children: [
                IconButton(
                  key: const Key('terminal-paste'),
                  icon: const Icon(Icons.content_paste_outlined),
                  tooltip: 'Вставить из буфера',
                  onPressed: _pasting || widget.onPaste == null ? null : _paste,
                ),
                IconButton(
                  key: const Key('terminal-copy'),
                  icon: const Icon(Icons.content_copy_outlined),
                  tooltip: selected
                      ? 'Копировать выделение'
                      : 'Удерживайте текст для выделения',
                  color: selected ? scheme.primary : scheme.onSurfaceVariant,
                  onPressed: widget.onCopy,
                ),
                if (selected)
                  IconButton(
                    icon: const Icon(Icons.close),
                    tooltip: 'Снять выделение',
                    onPressed: widget.controller.clearSelection,
                  ),
                if (widget.onSearch != null)
                  IconButton(
                    key: const Key('terminal-search'),
                    icon: const Icon(Icons.search),
                    tooltip: 'Поиск по выводу',
                    onPressed: widget.onSearch,
                  ),
                if (widget.onDraft != null)
                  IconButton(
                    key: const Key('terminal-draft'),
                    icon: Badge(
                      isLabelVisible: widget.draft?.text.isNotEmpty ?? false,
                      child: const Icon(Icons.edit_note),
                    ),
                    tooltip: 'Черновик запроса',
                    onPressed: widget.onDraft,
                  ),
                Expanded(
                  child: LayoutBuilder(
                    builder: (context, size) => Align(
                      alignment: Alignment.centerRight,
                      child: _scrollMenu(compact: size.maxWidth < 132),
                    ),
                  ),
                ),
              ],
            ),
          );
        },
      ),
    );
  }

  Widget _scrollMenu({required bool compact}) {
    final mode = widget.mode;
    return PopupMenuButton<TerminalScrollMode>(
      key: const Key('terminal-scroll-mode'),
      initialValue: mode,
      tooltip: 'Прокрутка: ${mode.label}',
      icon: compact ? const Icon(Icons.swap_vert) : null,
      onSelected: widget.onModeChanged,
      itemBuilder: (context) => [
        for (final entry in TerminalScrollMode.values)
          PopupMenuItem(
            value: entry,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(entry.label),
                Text(
                  entry.description,
                  style: Theme.of(context).textTheme.bodySmall,
                ),
              ],
            ),
          ),
      ],
      child: compact
          ? null
          : Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8),
              child: SizedBox(
                height: kMinInteractiveDimension,
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    const Icon(Icons.swap_vert, size: 20),
                    const SizedBox(width: 4),
                    Flexible(
                      child: Text(
                        mode == TerminalScrollMode.automatic
                            ? 'Прокрутка: Авто'
                            : mode.label,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const Icon(Icons.arrow_drop_down, size: 20),
                  ],
                ),
              ),
            ),
    );
  }
}
