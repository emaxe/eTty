import 'dart:async';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:xterm/xterm.dart' as xterm;

import 'package:mobile/core/config/quick_actions_config.dart';
import 'package:mobile/core/config/terminal_gesture_config.dart';
import 'package:mobile/domain/quick_commands.dart';
import 'package:mobile/ui/terminal/clipboard_actions.dart';
import 'package:mobile/ui/terminal/quick_action_runner.dart';
import 'package:mobile/ui/terminal/quick_action_wheel.dart';
import 'package:mobile/ui/terminal/scroll_bridge.dart';
import 'package:mobile/ui/terminal/terminal_wheel_report.dart';

typedef GestureTimerFactory = Timer Function(Duration d, void Function() cb);

enum _Phase {
  idle,
  pending,
  scrolling,
  longPress,
  twoFinger,
  threeFinger,
  ignored,
}

/// Чистая логика разбора касаний терминала (без виджетов) — отделяет тап, скролл одним пальцем,
/// long-press и свайп двумя пальцами. Встроенные жесты `xterm.TerminalView` (Scrollable,
/// InfiniteScrollView, drag-выделение) конфликтуют друг с другом, поэтому слой поверх него
/// принимает все касания сам и сообщает о намерении через колбэки.
///
/// Свайп двумя пальцами — один на жест: после первого срабатывания остальное движение до отпускания
/// всех пальцев игнорируется ("один свайп = одна стрелка").
///
/// Короткий тап тремя пальцами без движения открывает колесо быстрых действий ([onThreeFingerTap]
/// с центром пальцев). Четвёртый палец или cancel отменяют жест.
class TerminalGestureInterpreter {
  TerminalGestureInterpreter({
    this.onTap,
    this.onScroll,
    this.onLongPressStart,
    this.onLongPressMove,
    this.onLongPressEnd,
    this.onSwipe,
    this.onThreeFingerTap,
    this.onTwoFingerDoubleTap,
    GestureTimerFactory? timerFactory,
    Duration Function()? clock,
  }) : _timerFactory = timerFactory ?? Timer.new,
       _clock = clock ?? _stopwatchClock();

  final void Function(Offset position)? onTap;

  /// [deltaY] > 0 — палец движется вниз (смотрим более старый вывод).
  final void Function(double deltaY, Offset position)? onScroll;
  final void Function(Offset position)? onLongPressStart;
  final void Function(Offset position)? onLongPressMove;
  final void Function(Offset position)? onLongPressEnd;

  /// Направление движения пальцев.
  final void Function(AxisDirection direction)? onSwipe;

  /// Короткий тап тремя пальцами — центр пальцев.
  final void Function(Offset centroid)? onThreeFingerTap;

  /// Два быстрых тапа двумя пальцами подряд (в одном месте) — центр второго тапа.
  final void Function(Offset centroid)? onTwoFingerDoubleTap;

  final GestureTimerFactory _timerFactory;
  final Duration Function() _clock;

  static Duration Function() _stopwatchClock() {
    final sw = Stopwatch()..start();
    return () => sw.elapsed;
  }

  final Map<int, Offset> _pointers = {};
  _Phase _phase = _Phase.idle;
  Offset _startPos = Offset.zero;
  Offset _lastPos = Offset.zero;
  Offset _swipeStartCentroid = Offset.zero;
  bool _swipeFired = false;
  Duration _twoDownAt = Duration.zero;
  Duration _threeDownAt = Duration.zero;
  Offset _threeStartCentroid = Offset.zero;
  Offset _threeLastCentroid = Offset.zero;
  bool _twoFingerMoved = false;
  bool _threeFingerMoved = false;
  Duration? _lastTapAt;
  Offset _lastTapPos = Offset.zero;
  Timer? _longPressTimer;

  void pointerDown(int id, Offset position) {
    _pointers[id] = position;
    switch (_pointers.length) {
      case 1:
        _phase = _Phase.pending;
        _startPos = position;
        _lastPos = position;
        _longPressTimer?.cancel();
        _longPressTimer = _timerFactory(
          const Duration(milliseconds: TerminalGestureConfig.longPressMs),
          _onLongPressTimer,
        );
      case 2:
        _cancelTimer();
        if (_phase == _Phase.longPress) onLongPressEnd?.call(_lastPos);
        _phase = _Phase.twoFinger;
        _swipeFired = false;
        _swipeStartCentroid = _centroid();
        _twoDownAt = _clock();
        _twoFingerMoved = false;
      case 3:
        // Два пальца, к которым прижался третий, — уже не двухпальцевый тап.
        _lastTapAt = null;
        if (_phase == _Phase.twoFinger && !_swipeFired && !_twoFingerMoved) {
          _phase = _Phase.threeFinger;
          _threeDownAt = _clock();
          _threeStartCentroid = _centroid();
          _threeLastCentroid = _threeStartCentroid;
          _threeFingerMoved = false;
        } else {
          _phase = _Phase.ignored;
        }
      default:
        _phase = _Phase.ignored;
    }
  }

  void pointerMove(int id, Offset position) {
    if (!_pointers.containsKey(id)) return;
    _pointers[id] = position;
    switch (_phase) {
      case _Phase.pending:
        if ((position - _startPos).distance > TerminalGestureConfig.tapSlopPx) {
          _cancelTimer();
          _phase = _Phase.scrolling;
          onScroll?.call(position.dy - _startPos.dy, position);
          _lastPos = position;
        }
      case _Phase.scrolling:
        onScroll?.call(position.dy - _lastPos.dy, position);
        _lastPos = position;
      case _Phase.longPress:
        _lastPos = position;
        onLongPressMove?.call(position);
      case _Phase.twoFinger:
        if (_swipeFired) return;
        final delta = _centroid() - _swipeStartCentroid;
        if (delta.distance > TerminalGestureConfig.tapSlopPx) {
          _twoFingerMoved = true;
        }
        if (delta.distance < TerminalGestureConfig.swipeThresholdPx) return;
        _swipeFired = true;
        if (delta.dx.abs() >= delta.dy.abs()) {
          onSwipe?.call(
            delta.dx < 0 ? AxisDirection.left : AxisDirection.right,
          );
        } else {
          onSwipe?.call(delta.dy < 0 ? AxisDirection.up : AxisDirection.down);
        }
      case _Phase.threeFinger:
        _threeLastCentroid = _centroid();
        if ((_threeLastCentroid - _threeStartCentroid).distance >
            TerminalGestureConfig.tapSlopPx) {
          _threeFingerMoved = true;
        }
      case _Phase.idle:
      case _Phase.ignored:
        break;
    }
  }

  void pointerUp(int id, Offset position) {
    if (!_pointers.containsKey(id)) return;
    _pointers[id] = position;
    if (_phase == _Phase.pending && _pointers.length == 1) {
      _cancelTimer();
      onTap?.call(position);
    } else if (_phase == _Phase.longPress) {
      onLongPressEnd?.call(position);
    } else if (_phase == _Phase.twoFinger && _pointers.length == 2) {
      _maybeTwoFingerTap();
    } else if (_phase == _Phase.threeFinger && _pointers.length == 3) {
      _maybeThreeFingerTap();
    }
    _cancelTimer();
    _release(id);
  }

  void pointerCancel(int id) {
    if (!_pointers.containsKey(id)) return;
    if (_phase == _Phase.longPress) onLongPressEnd?.call(_lastPos);
    _cancelTimer();
    _release(id);
  }

  void dispose() => _cancelTimer();

  void _release(int id) {
    _pointers.remove(id);
    if (_pointers.isEmpty) {
      _phase = _Phase.idle;
    } else {
      // Остался палец после жеста из нескольких (или после скролла) — центроид скачет, поэтому до
      // полного отпускания ничего не делаем.
      _phase = _Phase.ignored;
    }
  }

  void _onLongPressTimer() {
    _longPressTimer = null;
    if (_phase != _Phase.pending) return;
    _phase = _Phase.longPress;
    onLongPressStart?.call(_startPos);
  }

  /// Короткий двухпальцевый тап без движения; два таких подряд рядом друг с другом — двойной тап.
  void _maybeTwoFingerTap() {
    final now = _clock();
    if (_swipeFired ||
        _twoFingerMoved ||
        (now - _twoDownAt).inMilliseconds >
            TerminalGestureConfig.twoFingerTapMaxMs) {
      _lastTapAt = null;
      return;
    }
    final pos = _centroid();
    final prev = _lastTapAt;
    if (prev != null &&
        (now - prev).inMilliseconds <=
            TerminalGestureConfig.doubleTapWindowMs &&
        (pos - _lastTapPos).distance <= TerminalGestureConfig.doubleTapSlopPx) {
      _lastTapAt = null;
      onTwoFingerDoubleTap?.call(pos);
    } else {
      _lastTapAt = now;
      _lastTapPos = pos;
    }
  }

  /// Тап тремя пальцами: все три коснулись и один отпущен быстро и без движения. Центр берём по
  /// последним позициям до отрыва — после отпускания пальца он прыгает.
  void _maybeThreeFingerTap() {
    if (_threeFingerMoved ||
        (_clock() - _threeDownAt).inMilliseconds >
            TerminalGestureConfig.threeFingerTapMaxMs) {
      return;
    }
    onThreeFingerTap?.call(_threeLastCentroid);
  }

  void _cancelTimer() {
    _longPressTimer?.cancel();
    _longPressTimer = null;
  }

  Offset _centroid() {
    var sum = Offset.zero;
    for (final p in _pointers.values) {
      sum += p;
    }
    return sum / _pointers.length.toDouble();
  }
}

/// Способ прокрутки выбирается отдельно для каждой открытой вкладки.
enum TerminalScrollMode { automatic, history, wheel, pages, arrows }

enum _ScrollTarget { local, tmux, wheel, pages, arrows }

/// Короткий тап остаётся кликом TUI, удержание выделяет текст локально.
/// Вертикальный свайп направляется в выбранный режим прокрутки.
class TerminalGestureLayer extends StatefulWidget {
  const TerminalGestureLayer({
    super.key,
    required this.terminal,
    required this.viewKey,
    required this.controller,
    required this.scrollController,
    required this.isTmux,
    required this.write,
    required this.writeBytes,
    this.quickActions = QuickActionsConfig.defaultActions,
    this.commandGroups = const [],
    this.onAttach,
    this.panelOpen = false,
    this.reviewingOutput = false,
    this.scrollMode = TerminalScrollMode.automatic,
    this.canPaste,
  });

  final xterm.Terminal terminal;
  final GlobalKey<xterm.TerminalViewState> viewKey;
  final xterm.TerminalController controller;
  final ScrollController scrollController;

  /// tmux-вкладка: локальный scrollback пуст, историю держит сервер.
  final bool isTmux;

  /// Прямая запись в SSH-канал (tmux-мост колеса).
  final void Function(String data) write;

  /// Протокол мыши X10 использует сырые байты, а не UTF-8.
  final void Function(Uint8List data) writeBytes;

  /// Действия колеса быстрых действий (тап тремя пальцами), по часовой с 12 часов.
  final List<QuickAction> quickActions;

  /// Группы пользовательских команд второго колеса (двойной тап двумя пальцами).
  final List<QuickCommandGroup> commandGroups;

  /// Действие «📎 Файл» колеса: выбрать файл на телефоне и загрузить на сервер.
  final Future<void> Function()? onAttach;

  /// Открыта панель плавающей кнопки. Колесо при этом закрывается (REQ-19): два меню поверх
  /// терминала одновременно — это не «больше возможностей», а нечитаемый экран.
  final bool panelOpen;

  /// Поиск принимает клавиатуру сам; жесты терминала читают вывод, не шлют PTY-ввод.
  final bool reviewingOutput;
  final TerminalScrollMode scrollMode;
  final bool Function()? canPaste;

  @override
  State<TerminalGestureLayer> createState() => _TerminalGestureLayerState();
}

class _TerminalGestureLayerState extends State<TerminalGestureLayer> {
  late final TerminalGestureInterpreter _interpreter;
  late final ScrollDeltaAccumulator _tmuxScroll;
  double _scrollPx = 0;
  _ScrollTarget? _scrollTarget;
  bool _wheelUnavailableShown = false;
  Offset _longPressOrigin = Offset.zero;

  /// Последняя сработавшая стрелка свайпа и счётчик — для визуальной подсказки (вспышка в центре).
  AxisDirection? _flashDirection;
  int _flashSeq = 0;

  /// Центр открытого колеса в координатах слоя (уже сдвинутый внутрь границ) и подсвеченный сектор.
  Offset? _wheelCenter;
  int? _wheelHighlight;

  /// Колесо осталось открытым после отпускания в центре: ждёт тапа по сектору или закрытия.
  bool _wheelPinned = false;

  /// Открыто колесо пользовательских команд (двойной тап), а не быстрых действий.
  bool _commandsWheel = false;

  /// Открытая группа в колесе команд; `null` — показан уровень групп.
  int? _commandGroup;

  xterm.TerminalViewState? get _view => widget.viewKey.currentState;

  @override
  void initState() {
    super.initState();
    _tmuxScroll = ScrollDeltaAccumulator(write: (s) => widget.write(s));
    _interpreter = TerminalGestureInterpreter(
      onTap: _onTap,
      onScroll: _onScroll,
      onLongPressStart: _onLongPressStart,
      onLongPressMove: _onLongPressMove,
      onSwipe: _onSwipe,
      onThreeFingerTap: _onThreeFingerTap,
      onTwoFingerDoubleTap: _onTwoFingerDoubleTap,
    );
  }

  @override
  void didUpdateWidget(TerminalGestureLayer oldWidget) {
    super.didUpdateWidget(oldWidget);
    // Панель открыли — закреплённое колесо закрываем без setState: перестройка уже идёт, а
    // повторный setState в didUpdateWidget — лишний кадр.
    if ((widget.panelOpen && !oldWidget.panelOpen) || widget.reviewingOutput) {
      _clearWheelState();
    }
    if (widget.scrollMode != oldWidget.scrollMode ||
        widget.isTmux != oldWidget.isTmux) {
      _scrollTarget = null;
      _scrollPx = 0;
      _tmuxScroll.reset();
      _wheelUnavailableShown = false;
    }
  }

  @override
  void dispose() {
    _interpreter.dispose();
    super.dispose();
  }

  /// Координаты слоя совпадают с координатами `TerminalView` (оба `Positioned.fill`), но
  /// `RenderTerminal` лежит внутри padding/viewport — переводим через глобальные.
  Offset _local(Offset layerPosition) {
    final view = _view;
    final box = context.findRenderObject() as RenderBox?;
    if (view == null || box == null) return layerPosition;
    return view.renderTerminal.globalToLocal(box.localToGlobal(layerPosition));
  }

  xterm.CellOffset _viewportCell(Offset layerPosition) {
    final cell = _view!.renderTerminal.getCellOffset(_local(layerPosition));
    final t = widget.terminal;
    // `getCellOffset` возвращает строку буфера (с scrollback), протоколу мыши нужна строка экрана.
    final scrollback = t.buffer.lines.length - t.viewHeight;
    final row = (cell.y - scrollback).clamp(0, t.viewHeight - 1);
    return xterm.CellOffset(cell.x, row);
  }

  bool get _mouseMode => widget.terminal.mouseMode != xterm.MouseMode.none;

  void _onTap(Offset position) {
    if (widget.controller.selection != null) {
      widget.controller.clearSelection();
      return;
    }
    if (widget.reviewingOutput) return;
    final scroll = widget.scrollController;
    final atLiveScreen = !scroll.hasClients || scroll.position.extentAfter < 1;
    if (_view != null && _mouseMode && atLiveScreen) {
      final cell = _viewportCell(position);
      final t = widget.terminal;
      if (t.mouseInput(
        xterm.TerminalMouseButton.left,
        xterm.TerminalMouseButtonState.down,
        cell,
      )) {
        t.mouseInput(
          xterm.TerminalMouseButton.left,
          xterm.TerminalMouseButtonState.up,
          cell,
        );
        return;
      }
    }
    _view?.requestKeyboard();
  }

  void _onLongPressStart(Offset p) {
    _longPressOrigin = p;
    _view?.renderTerminal.selectWord(_local(p));
    HapticFeedback.selectionClick();
  }

  void _onLongPressMove(Offset p) {
    _view?.renderTerminal.selectWord(_local(_longPressOrigin), _local(p));
  }

  _ScrollTarget get _historyTarget =>
      widget.isTmux ? _ScrollTarget.tmux : _ScrollTarget.local;

  _ScrollTarget get _automaticTarget {
    final t = widget.terminal;
    if (t.isUsingAltBuffer && t.altBufferMouseScrollMode) {
      return _ScrollTarget.arrows;
    }
    // tmux владеет историей панели и сам выбирает PgUp/PgDn для alternate screen.
    if (widget.isTmux) return _ScrollTarget.tmux;
    if (t.mouseMode.reportScroll) return _ScrollTarget.wheel;
    return t.isUsingAltBuffer ? _ScrollTarget.pages : _ScrollTarget.local;
  }

  /// [deltaY] > 0 — контент тянут вниз (к старому выводу).
  void _onScroll(double deltaY, Offset position) {
    final view = _view;
    if (view == null || deltaY == 0) return;
    final t = widget.terminal;
    final lineHeight = view.renderTerminal.lineHeight;
    if (lineHeight <= 0 || t.viewHeight <= 0) return;
    if (widget.scrollMode == TerminalScrollMode.wheel &&
        !t.mouseMode.reportScroll) {
      if (!_wheelUnavailableShown) {
        _wheelUnavailableShown = true;
        _snack('TUI не принимает колесо. Попробуйте PgUp/PgDn или стрелки.');
      }
      return;
    }
    final target = widget.reviewingOutput
        ? _ScrollTarget.local
        : switch (widget.scrollMode) {
            TerminalScrollMode.automatic => _automaticTarget,
            TerminalScrollMode.history => _historyTarget,
            TerminalScrollMode.wheel => _ScrollTarget.wheel,
            TerminalScrollMode.pages => _ScrollTarget.pages,
            TerminalScrollMode.arrows => _ScrollTarget.arrows,
          };
    if (_scrollTarget != target) {
      _scrollTarget = target;
      _scrollPx = 0;
      _tmuxScroll.reset();
    }
    if (target == _ScrollTarget.tmux) {
      _tmuxScroll.addDelta(-deltaY);
      return;
    }
    if (target == _ScrollTarget.local) {
      if (widget.scrollController.hasClients) {
        final scroll = widget.scrollController.position;
        if (!scroll.hasContentDimensions) return;
        final next = (scroll.pixels - deltaY).clamp(
          scroll.minScrollExtent,
          scroll.maxScrollExtent,
        );
        if (next != scroll.pixels) scroll.jumpTo(next);
      }
      return;
    }
    if (_scrollPx.sign != deltaY.sign) _scrollPx = 0;
    _scrollPx += deltaY;
    final stepPx = target == _ScrollTarget.pages
        ? lineHeight * TerminalGestureConfig.altBufferPageLines
        : lineHeight;
    while (_scrollPx.abs() >= stepPx) {
      final up = _scrollPx > 0;
      _scrollPx -= up ? stepPx : -stepPx;
      switch (target) {
        case _ScrollTarget.wheel:
          widget.writeBytes(
            encodeTerminalWheel(
              up: up,
              cell: _viewportCell(position),
              mode: t.mouseReportMode,
            ),
          );
        case _ScrollTarget.pages:
          t.keyInput(
            up ? xterm.TerminalKey.pageUp : xterm.TerminalKey.pageDown,
          );
        case _ScrollTarget.arrows:
          t.keyInput(
            up ? xterm.TerminalKey.arrowUp : xterm.TerminalKey.arrowDown,
          );
        case _ScrollTarget.local:
        case _ScrollTarget.tmux:
          break;
      }
    }
  }

  void _onSwipe(AxisDirection direction) {
    if (widget.reviewingOutput) return;
    setState(() {
      _flashDirection = direction;
      _flashSeq++;
    });
    widget.terminal.keyInput(switch (direction) {
      AxisDirection.up => xterm.TerminalKey.arrowUp,
      AxisDirection.down => xterm.TerminalKey.arrowDown,
      AxisDirection.left => xterm.TerminalKey.arrowLeft,
      AxisDirection.right => xterm.TerminalKey.arrowRight,
    });
  }

  Offset _clampWheelCenter(Offset p) {
    const m = QuickActionsConfig.radiusPx + QuickActionsConfig.edgeMarginPx;
    final size = (context.findRenderObject() as RenderBox?)?.size;
    if (size == null) return p;
    double clamp(double v, double max) =>
        max < 2 * m ? max / 2 : v.clamp(m, max - m);
    return Offset(clamp(p.dx, size.width), clamp(p.dy, size.height));
  }

  /// Подписи секторов открытого колеса (быстрые действия / группы / команды группы).
  List<String> get _wheelLabels {
    if (!_commandsWheel) {
      return [for (final a in widget.quickActions) a.label];
    }
    final group = _commandGroup;
    if (group == null) {
      return [for (final g in widget.commandGroups) g.label];
    }
    return [for (final c in widget.commandGroups[group].commands) c.label];
  }

  int? _sectorAt(Offset p, {double? radius}) {
    final d = p - _wheelCenter!;
    final count = _wheelLabels.length;
    if (count == 0) return null;
    return quickActionSectorAt(
      d.dx,
      d.dy,
      count: count,
      deadZone: QuickActionsConfig.deadZonePx,
      radius: radius,
    );
  }

  void _onThreeFingerTap(Offset p) {
    if (widget.reviewingOutput) return;
    if (widget.quickActions.isEmpty) {
      _snack('Нет быстрых действий — добавьте их в настройках');
      return;
    }
    if (widget.controller.selection != null) widget.controller.clearSelection();
    HapticFeedback.mediumImpact();
    setState(() {
      _wheelCenter = _clampWheelCenter(p);
      _wheelHighlight = null;
      _wheelPinned = true;
      _commandsWheel = false;
      _commandGroup = null;
    });
  }

  void _onPinnedWheelTap(Offset p) {
    final sector = _sectorAt(p, radius: QuickActionsConfig.radiusPx);
    if (_commandsWheel) {
      _onCommandsWheelTap(p, sector);
      return;
    }
    _closeWheel();
    if (sector != null) _runQuickAction(sector);
  }

  void _onCommandsWheelTap(Offset p, int? sector) {
    if (sector == null) {
      final inCenter =
          (p - _wheelCenter!).distance < QuickActionsConfig.deadZonePx;
      if (inCenter &&
          _commandGroup != null &&
          widget.commandGroups.length > 1) {
        HapticFeedback.selectionClick();
        setState(() => _commandGroup = null);
      } else {
        _closeWheel();
      }
      return;
    }
    final group = _commandGroup;
    if (group == null) {
      _enterGroup(sector);
      return;
    }
    HapticFeedback.lightImpact();
    final command = widget.commandGroups[group].commands[sector];
    _closeWheel();
    switch (command.kind) {
      case QuickCommandKind.text:
        widget.terminal.paste(command.text);
      case QuickCommandKind.paste:
        unawaited(
          pasteFromClipboard(
            context,
            terminal: widget.terminal,
            canPaste: widget.canPaste,
          ),
        );
      case QuickCommandKind.copy:
        unawaited(
          copySelectionToClipboard(
            context,
            terminal: widget.terminal,
            controller: widget.controller,
          ),
        );
    }
  }

  void _enterGroup(int index) {
    if (widget.commandGroups[index].commands.isEmpty) {
      _snack(
        'Группа «${widget.commandGroups[index].label}» пуста — добавьте команды в настройках',
      );
      return;
    }
    HapticFeedback.selectionClick();
    setState(() => _commandGroup = index);
  }

  void _onTwoFingerDoubleTap(Offset p) {
    if (widget.reviewingOutput) return;
    final groups = widget.commandGroups
        .where((g) => g.commands.isNotEmpty)
        .toList();
    if (groups.isEmpty) {
      _snack('Нет быстрых команд — добавьте их в настройках');
      return;
    }
    // Выделение НЕ сбрасываем (в отличие от колеса быстрых действий): «Буфер» → «Копировать»
    // должен увидеть выделение, сделанное long-press до открытия колеса.
    HapticFeedback.mediumImpact();
    setState(() {
      _wheelCenter = _clampWheelCenter(p);
      _wheelHighlight = null;
      _wheelPinned = true;
      _commandsWheel = true;
      // Одна группа — сразу её команды, без лишнего шага.
      _commandGroup = widget.commandGroups.length == 1 ? 0 : null;
    });
  }

  void _snack(String text) => showTerminalMessage(context, text);

  void _runQuickAction(int index) {
    final action = widget.quickActions[index];
    HapticFeedback.lightImpact();
    unawaited(
      runQuickAction(
        context,
        action,
        terminal: widget.terminal,
        controller: widget.controller,
        write: widget.write,
        onAttach: widget.onAttach,
        canPaste: widget.canPaste,
      ),
    );
  }

  void _closeWheel() {
    if (!mounted) return;
    setState(_clearWheelState);
  }

  void _clearWheelState() {
    _wheelCenter = null;
    _wheelHighlight = null;
    _wheelPinned = false;
    _commandsWheel = false;
    _commandGroup = null;
  }

  void _onSignal(PointerSignalEvent event) {
    if (event is! PointerScrollEvent) return;
    // Колесо: dy > 0 — вниз (новый вывод), у пальца знак обратный.
    _onScroll(-event.scrollDelta.dy, event.localPosition);
  }

  @override
  Widget build(BuildContext context) {
    return Listener(
      behavior: HitTestBehavior.opaque,
      onPointerDown: (e) {
        if (!_wheelPinned) _interpreter.pointerDown(e.pointer, e.localPosition);
      },
      onPointerMove: (e) =>
          _interpreter.pointerMove(e.pointer, e.localPosition),
      onPointerUp: (e) => _interpreter.pointerUp(e.pointer, e.localPosition),
      onPointerCancel: (e) => _interpreter.pointerCancel(e.pointer),
      onPointerSignal: _onSignal,
      child: Stack(
        fit: StackFit.expand,
        children: [
          if (_flashDirection != null)
            IgnorePointer(
              child: _SwipeArrowFlash(
                key: ValueKey(_flashSeq),
                direction: _flashDirection!,
              ),
            ),
          if (_wheelCenter != null)
            QuickActionWheel(
              center: _wheelCenter!,
              labels: _wheelLabels,
              centerLabel:
                  _commandsWheel &&
                      _commandGroup != null &&
                      widget.commandGroups.length > 1
                  ? '←'
                  : '✕',
              highlighted: _wheelHighlight,
            ),
          if (_wheelPinned)
            Positioned.fill(
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTapUp: (d) => _onPinnedWheelTap(d.localPosition),
              ),
            ),
        ],
      ),
    );
  }
}

/// Вспышка стрелки в центре терминала: подтверждает, какая стрелка ушла по свайпу двумя пальцами.
class _SwipeArrowFlash extends StatelessWidget {
  const _SwipeArrowFlash({super.key, required this.direction});

  final AxisDirection direction;

  static const double _size = 72;
  static const double _travel = 24;

  @override
  Widget build(BuildContext context) {
    final icon = switch (direction) {
      AxisDirection.up => Icons.arrow_upward,
      AxisDirection.down => Icons.arrow_downward,
      AxisDirection.left => Icons.arrow_back,
      AxisDirection.right => Icons.arrow_forward,
    };
    final shift = switch (direction) {
      AxisDirection.up => const Offset(0, -1),
      AxisDirection.down => const Offset(0, 1),
      AxisDirection.left => const Offset(-1, 0),
      AxisDirection.right => const Offset(1, 0),
    };
    return TweenAnimationBuilder<double>(
      tween: Tween(begin: 0, end: 1),
      duration: const Duration(milliseconds: 450),
      builder: (context, t, _) => Center(
        child: Transform.translate(
          offset: shift * (_travel * t),
          child: Opacity(
            opacity: (1 - t).clamp(0.0, 1.0) * 0.85,
            child: Container(
              width: _size,
              height: _size,
              decoration: const BoxDecoration(
                color: Colors.black54,
                shape: BoxShape.circle,
              ),
              child: Icon(icon, color: Colors.white, size: 40),
            ),
          ),
        ),
      ),
    );
  }
}
