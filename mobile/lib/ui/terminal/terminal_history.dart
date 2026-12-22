import 'dart:async';

import 'package:flutter/material.dart';
import 'package:xterm/xterm.dart' as xterm;

const _searchDelay = Duration(milliseconds: 100);
const _edgeTolerance = 1.0;

typedef _Cell = ({xterm.BufferLine line, int x, int end});

/// Search actual rendered cells; control sequences and overwritten text are not
/// part of the searchable data. Soft wraps join, hard newlines do not.
List<(_Cell, _Cell)> _findMatches(
  xterm.Terminal terminal,
  String query,
  bool screenOnly,
) {
  final lines = terminal.buffer.lines;
  final first = screenOnly
      ? (lines.length - terminal.viewHeight).clamp(0, lines.length)
      : 0;
  final pattern = RegExp(
    RegExp.escape(query),
    caseSensitive: false,
    unicode: true,
  );
  final matches = <(_Cell, _Cell)>[];
  final text = StringBuffer();
  final offsets = <_Cell>[];

  void flush() {
    if (offsets.isEmpty) return;
    for (final match in pattern.allMatches(text.toString())) {
      matches.add((offsets[match.start], offsets[match.end - 1]));
    }
    text.clear();
    offsets.clear();
  }

  for (var row = first; row < lines.length; row++) {
    final line = lines[row];
    if (!line.isWrapped) flush();
    final limit = line.getTrimmedLength(line.length).clamp(0, line.length);
    for (var col = 0; col < limit;) {
      final cp = line.getCodePoint(col);
      final width = line.getWidth(col).clamp(1, limit - col);
      text.writeCharCode(cp == 0 ? 32 : cp);
      final cell = (line: line, x: col, end: col + width);
      offsets.add(cell);
      if (cp > 0xffff) offsets.add(cell); // String offsets are UTF-16.
      col += width;
    }
  }
  flush();
  return matches;
}

/// Belongs to one tab. xterm follows live output when at the bottom. While
/// reviewing older output, an anchor keeps the same text at the top even as
/// xterm's circular buffer trims rows.
class TerminalHistoryController extends ChangeNotifier {
  TerminalHistoryController({
    required this.terminal,
    required this.terminalController,
    required this.scrollController,
    required this.viewKey,
    required this.isTmux,
  }) {
    _snapshot();
    terminal.addListener(_queueFrame);
    scrollController.addListener(_onScroll);
  }

  final xterm.Terminal terminal;
  final xterm.TerminalController terminalController;
  final ScrollController scrollController;
  final GlobalKey<xterm.TerminalViewState> viewKey;
  final bool isTmux;

  bool _disposed = false;
  bool _queued = false;
  bool _reviewing = false;
  bool _restoring = false;
  bool _dirty = false;
  bool _unknownUnread = false;
  int _unreadRows = 0;
  bool _isSearchOpen = false;
  String _query = '';
  var _results = <(_Cell, _Cell)>[];
  int _selected = -1;
  late xterm.Buffer _buffer;
  xterm.BufferLine? _tail;
  late int _columns;
  late int _rows;
  xterm.CellAnchor? _top;
  double _topFraction = 0;
  xterm.TerminalHighlight? _highlight;
  Color? _color;
  Timer? _searchTimer;

  bool get isSearchOpen => _isSearchOpen;
  String get query => _query;
  int get matchCount => _results.length;
  int get currentMatch => _selected + 1;
  bool get screenOnly => isTmux || terminal.isUsingAltBuffer;
  bool get showJump => _reviewing && !screenOnly;
  int get unreadRows => _unreadRows;
  bool get unreadUnknown => _unknownUnread;
  bool get searching =>
      _query.isNotEmpty && _selected < 0 && (_searchTimer?.isActive ?? false);

  ScrollPosition? get _position {
    if (!scrollController.hasClients) return null;
    final position = scrollController.position;
    return position.hasContentDimensions ? position : null;
  }

  double get _height => viewKey.currentState?.renderTerminal.lineHeight ?? 0;
  xterm.BufferLine? get _last {
    final lines = terminal.buffer.lines;
    return lines.length == 0 ? null : lines[lines.length - 1];
  }

  void _snapshot() {
    _buffer = terminal.buffer;
    _tail = _last;
    _rows = terminal.viewHeight;
    _columns = terminal.viewWidth;
  }

  /// xterm's resize callback happens before it actually changes the grid.
  void handleViewportResize() => _queueFrame();

  void _queueFrame() {
    if (_queued || _disposed) return;
    _queued = true;
    final binding = WidgetsBinding.instance;
    binding.addPostFrameCallback((_) {
      _queued = false;
      if (!_disposed) _reconcile();
    });
    binding.ensureVisualUpdate();
  }

  void _onScroll() {
    if (_disposed || _restoring) return;
    final position = _position;
    if (position == null) return;
    final next = !screenOnly && position.extentAfter > _edgeTolerance;
    if (_reviewing != next) _dirty = true;
    _reviewing = next;
    if (_reviewing) {
      _rememberTop(position);
    } else {
      _resetReview();
    }
    _queueFrame();
  }

  void _rememberTop(ScrollPosition position) {
    final height = _height;
    final lines = terminal.buffer.lines;
    if (height <= 0 || lines.length == 0) return;
    final row = (position.pixels / height).floor().clamp(0, lines.length - 1);
    _top?.dispose();
    _top = lines[row].createAnchor(0);
    _topFraction = (position.pixels / height - row).clamp(0.0, 1.0);
  }

  void _resetReview() {
    _top?.dispose();
    _top = null;
    _unreadRows = 0;
    _unknownUnread = false;
  }

  void _reconcile() {
    final changedBuffer = !identical(_buffer, terminal.buffer);
    final resized =
        _rows != terminal.viewHeight || _columns != terminal.viewWidth;
    final oldTail = _tail;
    final changedTail = !identical(_last, oldTail);
    if (changedBuffer) {
      _reviewing = false;
      _resetReview();
      _clearHighlight();
      _results = [];
      _selected = -1;
      _dirty = true;
    } else if (_reviewing && !screenOnly) {
      if (!resized &&
          changedTail &&
          oldTail != null &&
          terminal.buffer.scrollBack > 0) {
        if (!oldTail.attached) {
          _unknownUnread = true;
        } else {
          final length = terminal.buffer.lines.length;
          _unreadRows += (length - oldTail.index - 1).clamp(0, length);
        }
        _dirty = true;
      }
      final position = _position;
      if (position != null) {
        final height = _height;
        final anchor = _top;
        if (height > 0 && anchor != null) {
          final pixels = anchor.attached
              ? (anchor.y + _topFraction) * height
              : 0.0;
          final target = pixels.clamp(
            position.minScrollExtent,
            position.maxScrollExtent,
          );
          if ((position.pixels - target).abs() > _edgeTolerance) {
            _restoring = true;
            position.jumpTo(target);
            _restoring = false;
          }
          if (!anchor.attached) _rememberTop(position);
        }
        if (position.extentAfter <= _edgeTolerance) {
          _reviewing = false;
          _resetReview();
          _dirty = true;
        }
      }
    }
    _snapshot();
    if (_isSearchOpen &&
        _query.isNotEmpty &&
        !(_searchTimer?.isActive ?? false)) {
      // Batch bursts without starving the search during continuous output.
      _searchTimer = Timer(_searchDelay, () => _refresh(reveal: false));
    }
    if (_dirty) {
      _dirty = false;
      notifyListeners();
    }
  }

  void toggleSearch() => _isSearchOpen ? closeSearch() : openSearch();

  void openSearch() {
    if (_isSearchOpen) return;
    _isSearchOpen = true;
    notifyListeners();
  }

  void closeSearch() {
    if (!_isSearchOpen) return;
    _isSearchOpen = false;
    _searchTimer?.cancel();
    _query = '';
    _results = [];
    _selected = -1;
    _clearHighlight();
    notifyListeners();
  }

  void setQuery(String value, Color color) {
    _query = value.trim();
    _color = color;
    _searchTimer?.cancel();
    _results = [];
    _selected = -1;
    _clearHighlight();
    if (_query.isNotEmpty) {
      _searchTimer = Timer(_searchDelay, () => _refresh(reveal: true));
    }
    notifyListeners();
  }

  void _refresh({required bool reveal}) {
    if (_disposed || !_isSearchOpen || _query.isEmpty) return;
    final current = _selected < 0 ? null : _results[_selected];
    final next = _findMatches(terminal, _query, screenOnly);
    if (!reveal && next.length == _results.length) {
      var same = true;
      for (var i = 0; i < next.length; i++) {
        if (next[i] != _results[i]) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    _results = next;
    _selected = current == null ? -1 : next.indexOf(current);
    if (_selected < 0 && next.isNotEmpty) _selected = 0;
    _selectCurrent(reveal: reveal);
  }

  void moveMatch(int steps) {
    if (_results.isEmpty) return;
    _selected = (_selected + steps) % _results.length;
    final (begin, end) = _results[_selected];
    if (!begin.line.attached || !end.line.attached) {
      _refresh(reveal: true);
    } else {
      _selectCurrent(reveal: true);
    }
  }

  void _selectCurrent({required bool reveal}) {
    _clearHighlight();
    final color = _color;
    if (_selected >= 0 && color != null) {
      final (begin, end) = _results[_selected];
      if (begin.line.attached && end.line.attached) {
        _highlight = terminalController.highlight(
          p1: begin.line.createAnchor(begin.x),
          p2: end.line.createAnchor(end.end),
          color: color,
        );
        if (reveal) _reveal(begin.line.index, end.line.index);
      }
    }
    notifyListeners();
  }

  void _reveal(int first, int last) {
    final position = _position;
    final height = _height;
    if (position == null || height <= 0) return;
    final y = first * height;
    if (y >= position.pixels &&
        (last + 1) * height <= position.pixels + position.viewportDimension) {
      return;
    }
    final target = (y - position.viewportDimension / 3).clamp(
      position.minScrollExtent,
      position.maxScrollExtent,
    );
    position.jumpTo(target);
  }

  void _clearHighlight() {
    final highlight = _highlight;
    _highlight = null;
    if (highlight == null) return;
    highlight.dispose();
    highlight.p1.dispose();
    highlight.p2.dispose();
  }

  void jumpLive() {
    final position = _position;
    if (position == null || screenOnly) return;
    position.jumpTo(position.maxScrollExtent);
    _reviewing = false;
    _resetReview();
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _searchTimer?.cancel();
    terminal.removeListener(_queueFrame);
    scrollController.removeListener(_onScroll);
    _clearHighlight();
    _resetReview();
    super.dispose();
  }
}

class TerminalHistorySearchBar extends StatelessWidget {
  const TerminalHistorySearchBar({
    super.key,
    required this.controller,
    this.onOpenTmuxHistory,
  });

  final TerminalHistoryController controller;
  final VoidCallback? onOpenTmuxHistory;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) {
        if (!controller.isSearchOpen) return const SizedBox.shrink();
        final theme = Theme.of(context);
        final count = controller.matchCount;
        final label = controller.screenOnly
            ? 'Поиск по экрану'
            : 'Поиск по выводу';
        final status = count > 0
            ? '${controller.currentMatch} из $count'
            : controller.searching
            ? 'Поиск…'
            : controller.query.isNotEmpty
            ? 'Совпадений нет'
            : label;
        return Material(
          color: theme.colorScheme.surfaceContainerHigh,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(12, 2, 4, 4),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: TextFormField(
                        key: const Key('terminal-history-query'),
                        autofocus: true,
                        initialValue: controller.query,
                        maxLines: 1,
                        textInputAction: TextInputAction.search,
                        autocorrect: false,
                        enableSuggestions: false,
                        decoration: InputDecoration(
                          hintText: label,
                          isDense: true,
                          contentPadding: const EdgeInsets.symmetric(
                            vertical: 8,
                            horizontal: 8,
                          ),
                        ),
                        onChanged: (value) => controller.setQuery(
                          value,
                          theme.colorScheme.tertiary.withValues(alpha: 0.55),
                        ),
                        onFieldSubmitted: (_) => controller.moveMatch(1),
                      ),
                    ),
                    IconButton(
                      tooltip: 'Предыдущее совпадение',
                      icon: const Icon(Icons.keyboard_arrow_up),
                      onPressed: count > 0
                          ? () => controller.moveMatch(-1)
                          : null,
                    ),
                    IconButton(
                      tooltip: 'Следующее совпадение',
                      icon: const Icon(Icons.keyboard_arrow_down),
                      onPressed: count > 0
                          ? () => controller.moveMatch(1)
                          : null,
                    ),
                    if (onOpenTmuxHistory != null)
                      IconButton(
                        tooltip: 'Открыть историю tmux',
                        icon: const Icon(Icons.history),
                        onPressed: onOpenTmuxHistory,
                      ),
                    IconButton(
                      tooltip: 'Закрыть поиск',
                      icon: const Icon(Icons.close),
                      onPressed: controller.closeSearch,
                    ),
                  ],
                ),
                Semantics(
                  liveRegion: true,
                  child: Text(
                    '$status${controller.screenOnly ? " • только отображаемый экран" : ""}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodySmall,
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}

class TerminalHistoryLiveButton extends StatelessWidget {
  const TerminalHistoryLiveButton({super.key, required this.controller});
  final TerminalHistoryController controller;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) {
        if (!controller.showJump) return const SizedBox.shrink();
        final unread = switch ((
          controller.unreadUnknown,
          controller.unreadRows,
        )) {
          (true, _) => 'Есть новый вывод',
          (_, > 0) => 'Новых строк: ${controller.unreadRows}',
          _ => null,
        };
        return Tooltip(
          message: unread == null
              ? 'К последнему выводу'
              : 'К последнему выводу. $unread',
          child: FilledButton.tonalIcon(
            key: const Key('terminal-history-live'),
            onPressed: controller.jumpLive,
            icon: const Icon(Icons.vertical_align_bottom),
            label: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                const Text('К последнему выводу'),
                if (unread != null) ...[
                  const SizedBox(width: 6),
                  Semantics(
                    label: unread,
                    child: ExcludeSemantics(
                      child: Text(
                        controller.unreadUnknown
                            ? '•'
                            : '+${controller.unreadRows}',
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
        );
      },
    );
  }
}
