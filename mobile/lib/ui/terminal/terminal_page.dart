import 'dart:async';
import 'dart:convert';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:xterm/xterm.dart' as xterm;

import 'package:mobile/app/providers/connection_providers.dart';
import 'package:mobile/app/providers/floating_button_providers.dart';
import 'package:mobile/app/providers/host_keys_provider.dart';
import 'package:mobile/app/providers/quick_actions_providers.dart';
import 'package:mobile/app/providers/quick_commands_providers.dart';
import 'package:mobile/app/ssh_connector.dart';
import 'package:mobile/app/theme/etty_colors.dart';
import 'package:mobile/app/theme/etty_theme.dart';
import 'package:mobile/data/connection_store.dart';
import 'package:mobile/core/config/quick_actions_config.dart';
import 'package:mobile/domain/attachment_upload.dart';
import 'package:mobile/domain/floating_button.dart';
import 'package:mobile/domain/lifecycle_controller.dart';
import 'package:mobile/domain/quick_commands.dart';
import 'package:mobile/domain/tab_controller.dart' as domain;
import 'package:mobile/platform/foreground_service.dart';
import 'package:mobile/platform/system_clipboard.dart';
import 'package:mobile/domain/tmux_history.dart';
import 'package:mobile/domain/tmux_sessions.dart';
import 'package:mobile/transport/exec_channel.dart';
import 'package:mobile/transport/ssh_connection.dart';
import 'package:mobile/ui/connections/tmux_sessions_sheet.dart';
import 'package:mobile/ui/files/remote_file_tree_screen.dart';
import 'package:mobile/ui/terminal/clipboard_actions.dart';
import 'package:mobile/ui/terminal/terminal_draft.dart';
import 'package:mobile/ui/terminal/terminal_history.dart';
import 'package:mobile/ui/terminal/tmux_history_page.dart';
import 'package:mobile/ui/terminal/floating_quick_button.dart';
import 'package:mobile/ui/terminal/terminal_tools_bar.dart';
import 'package:mobile/ui/terminal/input_handler.dart';
import 'package:mobile/ui/terminal/key_bar.dart';
import 'package:mobile/ui/terminal/quick_action_runner.dart';
import 'package:mobile/ui/terminal/quick_actions_panel.dart';
import 'package:mobile/ui/terminal/terminal_gestures.dart';
import 'package:mobile/ui/terminal/tab_strip.dart';

/// Полный clear экрана/scrollback локального `xterm.Terminal` — CSI `\x1b[H\x1b[2J\x1b[3J`
/// (home + clear screen + clear scrollback). Чисто локальная операция отображения, ничего не
/// отправляет на сервер — в отличие от [domain.TabController.write]. Используется перед реаттачем
/// tmux-вкладки (см. [LifecycleController]), чтобы избежать дублирования/сдвига содержимого:
/// опора на историю tmux (`history-limit`), не на локальный буфер xterm.
const String _clearBufferSeq = '\x1b[H\x1b[2J\x1b[3J';

/// Вставка, даже одиночного символа, не должна превращаться в Ctrl/Alt-команду.
class _MobileTerminal extends xterm.Terminal {
  _MobileTerminal() : super(maxLines: 5000);

  bool sendingPaste = false;

  @override
  void paste(String text) {
    sendingPaste = true;
    try {
      super.paste(text);
    } finally {
      sendingPaste = false;
    }
  }
}

/// Одна вкладка терминала — `TabController` (домен, жизненный цикл SSH-канала) + `xterm.Terminal`
/// (модель отображения) + подписки, связывающие их в обе стороны. Живёт, пока вкладка открыта;
/// [dispose] закрывает канал вкладки, но НЕ трогает общее [SshConnection] (у него могут быть
/// другие вкладки).
///
/// Реализует [LifecycleTab] — адаптер для [LifecycleController] (задача #28): переводит
/// detach/reattach/ресинк, о которых знает только domain-слой, в конкретные действия над
/// `TabController` и `xterm.Terminal`.
class _TerminalTab implements LifecycleTab {
  _TerminalTab({required this.controller}) : terminal = _MobileTerminal() {
    // sticky.intercept() — единственный путь применить залипающий Ctrl/Alt (REQ-16) к вводу с
    // софт-клавиатуры, см. докстринг StickyModifierController.
    terminal.onOutput = (data) => controller.write(
      Uint8List.fromList(
        utf8.encode(terminal.sendingPaste ? data : sticky.intercept(data)),
      ),
    );
    terminal.onResize = (cols, rows, pixelWidth, pixelHeight) {
      controller.resize(cols, rows);
      history.handleViewportResize();
    };
    _outputSub = controller.output
        .cast<List<int>>()
        .transform(const Utf8Decoder(allowMalformed: true))
        .listen(terminal.write);
    _statusSub = controller.status.listen(
      (e) => statusNotifier.value = e.status,
    );
  }

  final domain.TabController controller;
  final _MobileTerminal terminal;
  final StickyModifierController sticky = StickyModifierController();
  final ScrollController scrollController = ScrollController();
  final xterm.TerminalController terminalController =
      xterm.TerminalController();
  final GlobalKey<xterm.TerminalViewState> viewKey =
      GlobalKey<xterm.TerminalViewState>();
  final ValueNotifier<domain.TabConnectionStatus> statusNotifier =
      ValueNotifier(domain.TabConnectionStatus.connecting);

  final TextEditingController draft = TextEditingController();
  late final TerminalHistoryController history = TerminalHistoryController(
    terminal: terminal,
    terminalController: terminalController,
    scrollController: scrollController,
    viewKey: viewKey,
    isTmux: isTmux,
  );

  StreamSubscription<String>? _outputSub;
  StreamSubscription<domain.TabStatusEvent>? _statusSub;

  String get title => controller.sessionName ?? 'ssh';

  /// REQ-14: мост скролла в `WHEEL_SCROLL_*_SEQ` активен только в tmux-режиме — в обычном SSH
  /// scrollback живёт локально в `xterm.Terminal` и листается [TerminalGestureLayer]-ом.
  @override
  bool get isTmux => controller.persistence == 'tmux';

  /// Прямая инъекция байт в канал (кнопки [KeyBar] — Esc/стрелки/Ctrl+C и т.п.) — минует
  /// `terminal.onOutput`/[sticky], это не «напечатанный пользователем текст».
  void sendRaw(String data) =>
      controller.write(Uint8List.fromList(utf8.encode(data)));

  @override
  String? get sessionName => controller.sessionName;

  @override
  Future<void> detach() => controller.close();

  @override
  Future<void> reattach() => controller.connect();

  @override
  void clearLocalBuffer() => terminal.write(_clearBufferSeq);

  @override
  void applyResyncedState({String? path, bool? busy}) {
    if (path != null) controller.onCwdChange?.call(path);
    if (busy == true) controller.onBusyChange?.call(true);
  }

  void dispose() {
    _outputSub?.cancel();
    _statusSub?.cancel();
    controller.dispose();
    statusNotifier.dispose();
    draft.dispose();
    history.dispose();
    sticky.dispose();
    scrollController.dispose();
    terminalController.dispose();
  }
}

/// Экран терминала (задача #22): устанавливает [SshConnection] для [profile], держит несколько
/// вкладок (REQ-9, каждая — свой `ShellSession` через `TabController`, задача #19), рендерит их
/// через `xterm.TerminalView`. Resize под клавиатуру — не отдельный код: `TerminalView.autoResize`
/// (дефолт) сам вызывает `terminal.onResize` при изменении доступного размера, а `Scaffold` по
/// умолчанию ужимает body под системную клавиатуру (REQ-17).
class TerminalPage extends ConsumerStatefulWidget {
  const TerminalPage({
    super.key,
    required this.profile,
    required this.onBack,
    this.initialSessionName,
  });

  final ConnectionProfile profile;

  /// Имя tmux-сессии для первой автосозданной вкладки (выбор сессии в списке подключений,
  /// REQ-6). `null` — автоимя, как при обычном открытии профиля.
  final String? initialSessionName;
  final VoidCallback onBack;

  @override
  ConsumerState<TerminalPage> createState() => _TerminalPageState();
}

class _TerminalPageState extends ConsumerState<TerminalPage>
    with WidgetsBindingObserver {
  SshConnection? _connection;
  Object? _connectError;
  bool _connecting = true;
  final List<_TerminalTab> _tabs = [];
  int _activeIndex = 0;

  /// Создаётся вместе с [_connection] (задача #28) — оркестрирует detach/reattach всех вкладок
  /// страницы при уходе приложения в фон/возврате (REQ-11), драйвится из
  /// [didChangeAppLifecycleState].
  LifecycleController? _lifecycleController;

  /// Android foreground service (REQ-19, задача #29) — держит процесс живым, пока эта страница
  /// (и её [_connection]) существует; на iOS/остальных платформах no-op (см. докстринг
  /// [ForegroundService]). Стартует сразу при установлении соединения, а не только на
  /// `paused` — без задержки, без гонки с переходом ОС в фон.
  final ForegroundService _foregroundService = ForegroundService();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_connect());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _lifecycleController?.dispose();
    unawaited(_foregroundService.stop());
    for (final tab in _tabs) {
      tab.dispose();
    }
    _connection?.close();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    switch (state) {
      case AppLifecycleState.paused:
        _lifecycleController?.onPaused();
      case AppLifecycleState.resumed:
        _lifecycleController?.onResumed();
      case AppLifecycleState.inactive:
      case AppLifecycleState.hidden:
      case AppLifecycleState.detached:
        break;
    }
  }

  Future<void> _connect() async {
    setState(() {
      _connecting = true;
      _connectError = null;
    });
    try {
      final secrets = await ref.read(
        connectionSecretsProvider(widget.profile.id).future,
      );
      final knownHosts = await ref.read(knownHostsStoreProvider.future);
      if (!mounted) return;
      final connection = await connectForProfile(
        context: context,
        profile: widget.profile,
        secrets: secrets,
        knownHosts: knownHosts,
      );
      if (!mounted) {
        connection.close();
        return;
      }
      setState(() {
        _connection = connection;
        _connecting = false;
      });
      _lifecycleController = LifecycleController(
        exec: ExecChannel(clientSource: connection),
        socketName: widget.profile.tmuxSocket,
      );
      unawaited(_foregroundService.start());
      _addTab(sessionName: widget.initialSessionName);
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _connectError = error;
        _connecting = false;
      });
    }
  }

  /// Добавляет вкладку. [sessionName] — явное имя tmux-сессии (иначе свободное автоимя из
  /// `takenSessionNames`); [startDir] — стартовая папка новой tmux-сессии.
  void _addTab({
    String? sessionName,
    String? startDir,
    Iterable<String> serverSessionNames = const [],
  }) {
    final connection = _connection;
    if (connection == null) return;
    final takenSessionNames = [
      ..._tabs.map((t) => t.controller.sessionName).whereType<String>(),
      ...serverSessionNames,
    ];
    final controller = domain.TabController(
      clientSource: connection,
      connectionId: widget.profile.id,
      cols: 80,
      rows: 24,
      persistence: widget.profile.persistence,
      hooksEnabled: widget.profile.hooksEnabled,
      socketName: widget.profile.tmuxSocket,
      takenSessionNames: takenSessionNames,
      sessionName: sessionName,
      startDir: startDir,
      // OSC 52 из TUI-приложения (tmux copy-mode, vim и т.п.) → системный буфер обмена.
      onClipboardWrite: writeSystemClipboard,
    );
    final tab = _TerminalTab(controller: controller);
    _lifecycleController?.register(tab);
    setState(() {
      _tabs.add(tab);
      _activeIndex = _tabs.length - 1;
    });
    unawaited(controller.connect());
  }

  /// Открывает tmux-сессию [name]: если вкладка с ней уже есть — переключается на неё (дубль
  /// отцепил бы собственную вкладку через `-D`), иначе создаёт новую (REQ-7).
  void _openSession(String name) {
    final index = _tabs.indexWhere((t) => t.controller.sessionName == name);
    if (index >= 0) {
      setState(() => _activeIndex = index);
      return;
    }
    _addTab(sessionName: name);
  }

  /// Панель сессий на ОБЩЕМ [_connection] (REQ-5): закрытие панели подключение не закрывает.
  Future<void> _openSessions() {
    return showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (sheetContext) => TmuxSessionsSheet(
        title: widget.profile.label,
        createService: () async => TmuxSessionsHandle(
          service: TmuxSessionsService(
            exec: ExecChannel(clientSource: _connection!),
            socket: widget.profile.tmuxSocket,
          ),
          close: () async {},
        ),
        onSelect: (name) {
          Navigator.of(sheetContext).pop();
          _openSession(name);
        },
      ),
    );
  }

  Future<void> _openTmuxHistory(_TerminalTab tab) async {
    final connection = _connection;
    final session = tab.sessionName;
    if (connection == null ||
        session == null ||
        tab.statusNotifier.value != domain.TabConnectionStatus.connected) {
      showTerminalMessage(
        context,
        'Переподключитесь, чтобы открыть историю tmux',
      );
      return;
    }
    final service = TmuxHistoryService(
      exec: ExecChannel(clientSource: connection),
      socket: widget.profile.tmuxSocket,
    );
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => TmuxHistoryPage(load: () => service.capture(session)),
      ),
    );
  }

  Future<void> _openFiles() async {
    final path = await Navigator.of(context).push<String>(
      MaterialPageRoute(
        builder: (_) => RemoteFileTreeScreen(profile: widget.profile),
      ),
    );
    if (path == null || path.isEmpty || !mounted) return;
    // `-c` действует только на НОВУЮ сессию, а tmux-сессии персистентны: автоимя, свободное лишь
    // среди локальных вкладок, может совпасть с живой серверной (от прошлого запуска/другого
    // клиента) — тогда `new-session -A` присоединится к ней и проигнорирует папку. Поэтому
    // занятые на сервере имена учитываем; не вышло получить список — остаёмся на локальных.
    final serverNames = await _serverSessionNames();
    if (!mounted) return;
    _addTab(startDir: path, serverSessionNames: serverNames);
  }

  /// «📎 Файл» из колеса быстрых действий: выбрать фото/файл → залить на сервер в
  /// `$TMPDIR/etty-paste/` → вставить путь в активный терминал (как вставка картинки на десктопе).
  Future<void> _attachFile() async {
    final connection = _connection;
    if (connection == null || _tabs.isEmpty) return;
    final tab = _tabs[_activeIndex];
    final messenger = ScaffoldMessenger.of(context);
    final kind = await showModalBottomSheet<FileType>(
      context: context,
      builder: (context) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              leading: const Icon(Icons.image_outlined),
              title: const Text('Фото'),
              onTap: () => Navigator.pop(context, FileType.image),
            ),
            ListTile(
              leading: const Icon(Icons.insert_drive_file_outlined),
              title: const Text('Файл'),
              onTap: () => Navigator.pop(context, FileType.any),
            ),
          ],
        ),
      ),
    );
    if (kind == null || !mounted) return;
    try {
      final file = await FilePicker.pickFile(type: kind);
      if (file == null) return;
      final bytes = await file.readAsBytes();
      messenger.showSnackBar(const SnackBar(content: Text('Загрузка файла…')));
      final path = await uploadAttachment(
        ExecChannel(clientSource: connection),
        file.name,
        bytes,
      );
      messenger.hideCurrentSnackBar();
      // `paste` сам оборачивает в bracketed paste, если приложение это включило.
      tab.terminal.paste(path);
    } on AttachmentUploadException catch (e) {
      messenger.hideCurrentSnackBar();
      messenger.showSnackBar(SnackBar(content: Text(e.message)));
    } catch (e) {
      messenger.hideCurrentSnackBar();
      messenger.showSnackBar(
        SnackBar(content: Text('Не удалось загрузить файл: $e')),
      );
    }
  }

  Future<List<String>> _serverSessionNames() async {
    final connection = _connection;
    if (connection == null) return const [];
    final service = TmuxSessionsService(
      exec: ExecChannel(clientSource: connection),
      socket: widget.profile.tmuxSocket,
    );
    try {
      return (await service.list()).map((s) => s.name).toList();
    } catch (_) {
      return const [];
    } finally {
      service.dispose();
    }
  }

  void _closeTab(int index) {
    final tab = _tabs[index];
    _lifecycleController?.unregister(tab);
    tab.viewKey.currentState?.closeKeyboard();
    tab.dispose();
    setState(() {
      _tabs.removeAt(index);
      if (index < _activeIndex) _activeIndex--;
      if (_activeIndex >= _tabs.length) {
        _activeIndex = _tabs.length - 1;
      }
      if (_activeIndex < 0) {
        _activeIndex = 0;
      }
    });
  }

  /// Кнопка нужна, потому что в TUI с мышью тап по терминалу клавиатуру не открывает.
  void _toggleKeyboard() {
    final view = _tabs[_activeIndex].viewKey.currentState;
    if (view == null) return;
    if (view.hasInputConnection) {
      view.closeKeyboard();
    } else {
      view.requestKeyboard();
    }
  }

  void _handleBack() {
    if (_tabs.isNotEmpty && _tabs[_activeIndex].history.isSearchOpen) {
      _tabs[_activeIndex].history.closeSearch();
      return;
    }
    widget.onBack();
  }

  String _describeError(Object error) {
    if (error is SshConnectException) return error.message;
    return error.toString();
  }

  @override
  Widget build(BuildContext context) {
    if (_connecting) {
      return Scaffold(
        appBar: AppBar(
          title: Text(widget.profile.label, overflow: TextOverflow.ellipsis),
          leading: BackButton(onPressed: _handleBack),
        ),
        body: const Center(child: CircularProgressIndicator()),
      );
    }

    if (_connectError != null) {
      return Scaffold(
        appBar: AppBar(
          title: Text(widget.profile.label, overflow: TextOverflow.ellipsis),
          leading: BackButton(onPressed: _handleBack),
        ),
        body: Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  'Не удалось подключиться:\n${_describeError(_connectError!)}',
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 16),
                FilledButton(
                  onPressed: _connect,
                  child: const Text('Повторить'),
                ),
              ],
            ),
          ),
        ),
      );
    }

    final brightness = Theme.of(context).brightness;
    final palette = brightness == Brightness.dark
        ? EttyPalette.dark
        : EttyPalette.light;
    final terminalTheme = EttyTheme.terminalTheme(palette);
    final quickActions =
        ref.watch(quickActionsProvider).value ??
        QuickActionsConfig.defaultActions;
    final commandGroups =
        ref.watch(quickCommandsProvider).value ?? QuickCommandsDefaults.groups;
    final floating =
        ref.watch(floatingButtonProvider).value ??
        const FloatingButtonSettings();

    return Scaffold(
      appBar: AppBar(
        title: Text(widget.profile.label, overflow: TextOverflow.ellipsis),
        leading: BackButton(onPressed: _handleBack),
        actions: [
          if (widget.profile.persistence == 'tmux' && _connection != null)
            IconButton(
              key: const Key('open-tmux-sessions'),
              icon: const Icon(Icons.view_list_outlined),
              tooltip: 'Сессии',
              onPressed: _openSessions,
            ),
          if (_tabs.isNotEmpty)
            IconButton(
              key: const Key('toggle-keyboard'),
              icon: const Icon(Icons.keyboard_outlined),
              tooltip: 'Клавиатура',
              onPressed: _toggleKeyboard,
            ),
          IconButton(
            icon: const Icon(Icons.folder_outlined),
            tooltip: 'Файлы',
            onPressed: _openFiles,
          ),
        ],
      ),
      body: Column(
        children: [
          TabStrip(
            items: [
              for (final tab in _tabs)
                TabStripItem(
                  title: tab.title,
                  status: tab.statusNotifier.value,
                ),
            ],
            activeIndex: _activeIndex,
            onSelect: (i) => setState(() => _activeIndex = i),
            onClose: _closeTab,
            onAdd: _addTab,
          ),
          Expanded(
            child: _tabs.isEmpty
                ? Center(
                    child: FilledButton(
                      onPressed: _addTab,
                      child: const Text('Новая вкладка'),
                    ),
                  )
                : IndexedStack(
                    index: _activeIndex,
                    children: [
                      for (final (i, tab) in _tabs.indexed)
                        _TerminalTabView(
                          // Ключ — сама вкладка: при закрытии соседней состояние (открытая панель)
                          // не должно «переехать» на чужой терминал.
                          key: ObjectKey(tab),
                          tab: tab,
                          theme: terminalTheme,
                          brightness: brightness,
                          quickActions: quickActions,
                          commandGroups: QuickCommandsDefaults.withClipboard(
                            commandGroups,
                          ),
                          onAttach: _attachFile,
                          floating: floating,
                          onFloatingChanged: (next) => ref
                              .read(floatingButtonProvider.notifier)
                              .save(next),
                          isActive: i == _activeIndex,
                          onOpenTmuxHistory: tab.isTmux
                              ? () => _openTmuxHistory(tab)
                              : null,
                        ),
                    ],
                  ),
          ),
        ],
      ),
    );
  }
}

/// Тело одной вкладки: `xterm.TerminalView` + оверлей статуса поверх него, когда канал не в
/// состоянии `connected` (подключается/детач/перехвачена/ошибка — REQ-12), плюс плавающая кнопка
/// быстрых действий и её панель (REQ-1…REQ-22).
class _TerminalTabView extends StatefulWidget {
  const _TerminalTabView({
    super.key,
    required this.tab,
    required this.theme,
    required this.brightness,
    required this.quickActions,
    required this.commandGroups,
    required this.onAttach,
    required this.floating,
    required this.onFloatingChanged,
    required this.isActive,
    this.onOpenTmuxHistory,
  });

  final _TerminalTab tab;
  final xterm.TerminalTheme theme;
  final Brightness brightness;
  final List<QuickAction> quickActions;
  final List<QuickCommandGroup> commandGroups;
  final Future<void> Function() onAttach;
  final FloatingButtonSettings floating;
  final void Function(FloatingButtonSettings settings) onFloatingChanged;

  /// Вкладка видима: панель у невидимой вкладки закрывается (REQ-20).
  final bool isActive;
  final VoidCallback? onOpenTmuxHistory;

  @override
  State<_TerminalTabView> createState() => _TerminalTabViewState();
}

class _TerminalTabViewState extends State<_TerminalTabView> {
  bool _panelOpen = false;
  TerminalScrollMode _scrollMode = TerminalScrollMode.automatic;
  bool get _canPaste =>
      mounted &&
      widget.isActive &&
      widget.tab.controller.hasWritableSession &&
      widget.tab.statusNotifier.value == domain.TabConnectionStatus.connected;

  @override
  void initState() {
    super.initState();
    widget.tab.statusNotifier.addListener(_onStatusChanged);
  }

  @override
  void didUpdateWidget(_TerminalTabView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.tab != widget.tab) {
      oldWidget.tab.statusNotifier.removeListener(_onStatusChanged);
      widget.tab.statusNotifier.addListener(_onStatusChanged);
      _panelOpen = false;
    }
    if (!widget.isActive) {
      _panelOpen = false;
      if (oldWidget.isActive) widget.tab.viewKey.currentState?.closeKeyboard();
    }
  }

  @override
  void dispose() {
    widget.tab.statusNotifier.removeListener(_onStatusChanged);
    super.dispose();
  }

  /// Канал ушёл из `connected` — панель закрываем: иначе после переподключения она всплывёт сама,
  /// хотя пользователь её не открывал (REQ-18).
  void _onStatusChanged() {
    if (!_panelOpen) return;
    if (widget.tab.statusNotifier.value ==
        domain.TabConnectionStatus.connected) {
      return;
    }
    setState(() => _panelOpen = false);
  }

  void _openPanel() {
    HapticFeedback.mediumImpact();
    setState(() => _panelOpen = true);
  }

  void _closePanel() {
    if (!_panelOpen) return;
    setState(() => _panelOpen = false);
  }

  /// Тап кнопки/элемент панели — то же исполнение, что у колеса: `runQuickAction` держит одну
  /// трактовку видов действий для всех трёх входов.
  void _runFloating(QuickAction action) {
    HapticFeedback.lightImpact();
    unawaited(
      runQuickAction(
        context,
        action,
        terminal: widget.tab.terminal,
        controller: widget.tab.terminalController,
        write: widget.tab.sendRaw,
        onAttach: widget.onAttach,
        canPaste: () => _canPaste,
      ),
    );
  }

  void _openDraft() {
    final tab = widget.tab;
    _closePanel();
    tab.viewKey.currentState?.closeKeyboard();
    unawaited(
      showTerminalDraft(
        context,
        draft: tab.draft,
        isDraftAvailable: () => mounted,
        terminal: tab.terminal,
        canInsert: () =>
            _canPaste &&
            identical(tab, widget.tab) &&
            (WidgetsBinding.instance.lifecycleState == null ||
                WidgetsBinding.instance.lifecycleState ==
                    AppLifecycleState.resumed),
      ),
    );
  }

  void _toggleSearch() {
    _closePanel();
    widget.tab.viewKey.currentState?.closeKeyboard();
    widget.tab.history.toggleSearch();
  }

  @override
  Widget build(BuildContext context) {
    // Панель модификаторов (REQ-16) видна, только пока открыта софт-клавиатура — так же, как
    // сама клавиатура, она не нужна, пока пользователь не набирает текст.
    final keyboardVisible = MediaQuery.viewInsetsOf(context).bottom > 0;
    final history = widget.tab.history;
    return ListenableBuilder(
      listenable: history,
      builder: (_, child) => PopScope(
        canPop: !widget.isActive || (!_panelOpen && !history.isSearchOpen),
        onPopInvokedWithResult: (didPop, _) {
          if (didPop || !widget.isActive) return;
          if (_panelOpen) {
            _closePanel();
          } else if (history.isSearchOpen) {
            history.closeSearch();
          }
        },
        child: child!,
      ),
      child: Column(
        children: [
          ExcludeFocus(
            excluding: !widget.isActive,
            child: TerminalHistorySearchBar(
              controller: history,
              onOpenTmuxHistory: widget.onOpenTmuxHistory,
            ),
          ),
          Expanded(
            child: ListenableBuilder(
              listenable: history,
              builder: (context, _) => _terminalStack(
                context,
                reviewingOutput: history.isSearchOpen,
              ),
            ),
          ),
          ValueListenableBuilder<domain.TabConnectionStatus>(
            valueListenable: widget.tab.statusNotifier,
            builder: (context, status, _) => SafeArea(
              top: false,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  TerminalToolsBar(
                    controller: widget.tab.terminalController,
                    onSearch: _toggleSearch,
                    onDraft: _openDraft,
                    draft: widget.tab.draft,
                    mode: _scrollMode,
                    onModeChanged: (mode) => setState(() => _scrollMode = mode),
                    onPaste: status == domain.TabConnectionStatus.connected
                        ? () => pasteFromClipboard(
                            context,
                            terminal: widget.tab.terminal,
                            canPaste: () => _canPaste,
                          )
                        : null,
                    onCopy: () => copySelectionToClipboard(
                      context,
                      terminal: widget.tab.terminal,
                      controller: widget.tab.terminalController,
                    ),
                  ),
                  if (keyboardVisible &&
                      widget.isActive &&
                      status == domain.TabConnectionStatus.connected)
                    ListenableBuilder(
                      listenable: history,
                      builder: (_, _) => history.isSearchOpen
                          ? const SizedBox.shrink()
                          : KeyBar(
                              sticky: widget.tab.sticky,
                              onSend: widget.tab.sendRaw,
                            ),
                    ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _terminalStack(BuildContext context, {required bool reviewingOutput}) {
    // `fit: expand` обязателен: в `connected` оверлей — непозиционированный `SizedBox.shrink()`, и
    // без него loose-`Stack` внутри `Column` схлопывается до нулевой ширины → xterm считает 1
    // колонку и шлёт серверу PTY-размер 1 колонка (текст «по символу на строку»).
    return Stack(
      fit: StackFit.expand,
      children: [
        Positioned.fill(
          child: ExcludeFocus(
            excluding: !widget.isActive || reviewingOutput,
            child: xterm.TerminalView(
              widget.tab.terminal,
              key: widget.tab.viewKey,
              controller: widget.tab.terminalController,
              theme: widget.theme,
              autofocus: false,
              autoResize: widget.isActive,
              // `visiblePassword`: Gboard не держит слово в composing — символы уходят на сервер сразу,
              // курсор двигается при наборе (как в Termux/ConnectBot).
              keyboardType: TextInputType.visiblePassword,
              deleteDetection: true,
              keyboardAppearance: widget.brightness,
              scrollController: widget.tab.scrollController,
            ),
          ),
        ),
        // Все касания принимает наш слой: встроенные жесты TerminalView конфликтуют друг с другом.
        Positioned.fill(
          child: TerminalGestureLayer(
            terminal: widget.tab.terminal,
            viewKey: widget.tab.viewKey,
            controller: widget.tab.terminalController,
            scrollController: widget.tab.scrollController,
            isTmux: widget.tab.isTmux,
            write: widget.tab.sendRaw,
            writeBytes: widget.tab.controller.write,
            quickActions: widget.quickActions,
            commandGroups: widget.commandGroups,
            onAttach: widget.onAttach,
            panelOpen: _panelOpen,
            reviewingOutput: reviewingOutput,
            scrollMode: _scrollMode,
            canPaste: () => _canPaste,
          ),
        ),
        if (widget.isActive)
          Positioned(
            bottom: 8,
            left: 8,
            child: TerminalHistoryLiveButton(controller: widget.tab.history),
          ),
        // Плавающая кнопка и панель — только при живом канале: при `detached`/`error` слать некуда,
        // а при `connecting` их закрывает оверлей статуса (REQ-18). Оверлей статуса остаётся
        // верхним слоем, поэтому его `onReconnect` всегда доступен.
        ValueListenableBuilder<domain.TabConnectionStatus>(
          valueListenable: widget.tab.statusNotifier,
          builder: (context, status, _) {
            if (!widget.floating.enabled ||
                reviewingOutput ||
                status != domain.TabConnectionStatus.connected) {
              return const SizedBox.shrink();
            }
            return Positioned.fill(
              child: Stack(
                children: [
                  Positioned.fill(
                    child: FloatingQuickButton(
                      settings: widget.floating,
                      onTap: () => _runFloating(widget.floating.tapAction),
                      onDoubleTap: () =>
                          _runFloating(widget.floating.doubleTapAction),
                      onLongPress: _openPanel,
                      onMoved: (x, y) => widget.onFloatingChanged(
                        widget.floating.copyWith(positionX: x, positionY: y),
                      ),
                    ),
                  ),
                  if (_panelOpen)
                    Positioned.fill(
                      child: QuickActionsPanel(
                        actions: widget.floating.actions,
                        onAction: _runFloating,
                        onClose: _closePanel,
                      ),
                    ),
                ],
              ),
            );
          },
        ),
        ValueListenableBuilder<domain.TabConnectionStatus>(
          valueListenable: widget.tab.statusNotifier,
          builder: (context, status, _) {
            if (status == domain.TabConnectionStatus.connected) {
              return const SizedBox.shrink();
            }
            return _StatusOverlay(
              status: status,
              onReconnect: widget.tab.controller.connect,
            );
          },
        ),
      ],
    );
  }
}

class _StatusOverlay extends StatelessWidget {
  const _StatusOverlay({required this.status, required this.onReconnect});

  final domain.TabConnectionStatus status;
  final VoidCallback onReconnect;

  @override
  Widget build(BuildContext context) {
    switch (status) {
      case domain.TabConnectionStatus.connecting:
        return const ColoredBox(
          color: Colors.black45,
          child: Center(child: CircularProgressIndicator()),
        );
      case domain.TabConnectionStatus.detached:
        return const SizedBox.shrink();
      case domain.TabConnectionStatus.intercepted:
        return _banner(context, 'Сессию перехватил другой клиент', 'Вернуть');
      case domain.TabConnectionStatus.error:
        return _banner(context, 'Соединение разорвано', 'Переподключиться');
      case domain.TabConnectionStatus.connected:
        return const SizedBox.shrink();
    }
  }

  Widget _banner(BuildContext context, String message, String actionLabel) {
    return ColoredBox(
      color: Colors.black54,
      child: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(message, style: const TextStyle(color: Colors.white)),
            const SizedBox(height: 12),
            FilledButton(onPressed: onReconnect, child: Text(actionLabel)),
          ],
        ),
      ),
    );
  }
}
