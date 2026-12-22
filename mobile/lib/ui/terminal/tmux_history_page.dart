import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/domain/tmux_history.dart';

/// Снимок истории не привязывается к живому терминалу: просмотр и поиск
/// не меняют удалённый экран, размер панели или состояние copy-mode.
class TmuxHistoryPage extends StatefulWidget {
  const TmuxHistoryPage({super.key, required this.load});

  final Future<String> Function() load;

  @override
  State<TmuxHistoryPage> createState() => _TmuxHistoryPageState();
}

class _TmuxHistoryPageState extends State<TmuxHistoryPage>
    with WidgetsBindingObserver {
  List<String> _lines = const [];
  String _query = '';
  String? _error;
  bool _loading = true;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_load());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // Снимок не должен оставаться поверх экрана биометрической блокировки.
    if (state != AppLifecycleState.hidden &&
        state != AppLifecycleState.paused) {
      return;
    }
    scheduleMicrotask(() {
      if (!mounted) return;
      final route = ModalRoute.of(context);
      if (route != null && route.isActive) route.navigator?.removeRoute(route);
    });
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final value = await widget.load();
      if (!mounted) return;
      setState(() {
        _lines = value.trimRight().split('\n');
        if (_lines.length == 1 && _lines.single.isEmpty) _lines = const [];
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e is TmuxHistoryException
            ? e.message
            : 'Не удалось прочитать историю';
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final query = _query;
    final pattern = query.isEmpty
        ? null
        : RegExp(RegExp.escape(query), caseSensitive: false, unicode: true);
    final matches = [
      for (final (i, line) in _lines.indexed)
        if (pattern == null || pattern.hasMatch(line)) (i + 1, line),
    ];
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(
        title: const Text('История tmux'),
        actions: [
          IconButton(
            icon: const Icon(Icons.refresh),
            tooltip: 'Обновить снимок',
            onPressed: _loading ? null : _load,
          ),
        ],
      ),
      body: SafeArea(
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 4, 12, 6),
              child: TextField(
                key: const Key('tmux-history-query'),
                onChanged: (value) => setState(() => _query = value),
                textInputAction: TextInputAction.search,
                decoration: const InputDecoration(
                  isDense: true,
                  labelText: 'Найти в истории',
                  prefixIcon: Icon(Icons.search),
                ),
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
              child: Text(
                _loading
                    ? 'Читаю снимок…'
                    : (matches.length == _lines.length && query.isEmpty
                          ? 'Снимок активной панели · до $tmuxHistoryLines строк истории'
                          : 'Строк с совпадениями: ${matches.length}'),
                style: theme.textTheme.bodySmall,
              ),
            ),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _error != null
                  ? Center(
                      child: Padding(
                        padding: const EdgeInsets.all(16),
                        child: Text(_error!, textAlign: TextAlign.center),
                      ),
                    )
                  : matches.isEmpty
                  ? Center(
                      child: Text(
                        query.isEmpty
                            ? 'В панели пока нет вывода'
                            : 'Совпадений нет',
                      ),
                    )
                  : SelectionArea(
                      child: ListView.builder(
                        key: ValueKey(query.isEmpty),
                        reverse: query.isEmpty,
                        keyboardDismissBehavior:
                            ScrollViewKeyboardDismissBehavior.onDrag,
                        padding: const EdgeInsets.fromLTRB(12, 8, 12, 12),
                        itemCount: matches.length,
                        itemBuilder: (_, index) {
                          final (line, text) =
                              matches[query.isEmpty
                                  ? matches.length - index - 1
                                  : index];
                          return Padding(
                            padding: const EdgeInsets.symmetric(vertical: 4),
                            child: Text.rich(
                              TextSpan(
                                children: [
                                  TextSpan(
                                    text: '$line  ',
                                    style: TextStyle(
                                      color: theme.colorScheme.onSurfaceVariant,
                                    ),
                                  ),
                                  ..._highlight(text, pattern, theme),
                                ],
                              ),
                              style: const TextStyle(fontFamily: 'monospace'),
                            ),
                          );
                        },
                      ),
                    ),
            ),
          ],
        ),
      ),
    );
  }

  Iterable<TextSpan> _highlight(
    String text,
    RegExp? pattern,
    ThemeData theme,
  ) sync* {
    if (pattern == null) {
      yield TextSpan(text: text);
      return;
    }
    var end = 0;
    for (final match in pattern.allMatches(text)) {
      yield TextSpan(text: text.substring(end, match.start));
      yield TextSpan(
        text: match.group(0),
        style: TextStyle(
          backgroundColor: theme.colorScheme.primaryContainer,
          color: theme.colorScheme.onPrimaryContainer,
        ),
      );
      end = match.end;
    }
    yield TextSpan(text: text.substring(end));
  }
}
