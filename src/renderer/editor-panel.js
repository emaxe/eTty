import { Icons } from './icons.js'
import { UI_DIMENSIONS } from './core/config/ui-dimensions.js'
import { APP_CONFIG } from './core/config/app-config.js'
import { DraggableTabs } from './components/base/tabs/draggable-tabs.js'
import { EditorState, Compartment, StateField, StateEffect, RangeSetBuilder, Transaction } from '@codemirror/state'
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  gutter,
  GutterMarker
} from '@codemirror/view'
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab
} from '@codemirror/commands'
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search'
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import {
  indentOnInput,
  bracketMatching,
  foldGutter,
  foldKeymap,
  syntaxHighlighting,
  defaultHighlightStyle
} from '@codemirror/language'
// Fallback highlight style used before the real theme is applied
const _fallbackHighlight = syntaxHighlighting(defaultHighlightStyle, { fallback: true })
import { buildEditorTheme } from './editor-theme.js'
import { getLanguageExtension } from './editor-languages.js'
import { fileLinksExtension } from './editor-file-links.js'
import { ContextMenu } from './components/base/context-menu/context-menu.js'
import { Button } from './components/base/button/button.js'
import { Modal, registerModal } from './components/base/modal/modal.js'
import { showToast } from './components/toast/toast.js'
import { DocumentSaveController, buildSaveTarget, resolveOwnerFsContext, contextKey } from './core/editor-save.js'
import { CloseGroupController, createCloseSnapshot } from './core/editor-close.js'

// ── Diff Gutter Extension ────────────────────────────────────────────────────

const setDiffData = StateEffect.define()

const diffDataField = StateField.define({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDiffData)) return effect.value
    }
    return value
  }
})

class DiffGutterMarker extends GutterMarker {
  constructor(type) {
    super()
    this.type = type // 'added' | 'modified' | 'deleted'
  }
  toDOM() {
    const bar = document.createElement('div')
    bar.className = `diff-gutter-bar diff-gutter-${this.type}`
    return bar
  }
}

const diffGutterExtension = [
  diffDataField,
  gutter({
    class: 'cm-diff-gutter',
    markers(view) {
      const data = view.state.field(diffDataField)
      const doc = view.state.doc
      const builder = new RangeSetBuilder()
      for (const { line, type } of data) {
        // A trailing pure deletion (removed lines at EOF) has no surviving
        // line to anchor to — clamp it to the last line instead of dropping it.
        const clamped = type === 'deleted' && line > doc.lines ? doc.lines : line
        if (clamped >= 1 && clamped <= doc.lines) {
          const lineObj = doc.line(clamped)
          builder.add(lineObj.from, lineObj.from, new DiffGutterMarker(type))
        }
      }
      return builder.finish()
    },
    lineMarkerChange: (update) =>
      update.docChanged ||
      update.transactions.some(tr => tr.effects.some(e => e.is(setDiffData))),
  })
]

// ── EditorPanel ──────────────────────────────────────────────────────────────

export class EditorPanel {
  /**
   * @param {object} opts
   * @param {HTMLElement} opts.panelEl       — #editor-panel
   * @param {HTMLElement} opts.resizeHandleEl — #resize-handle-right
   * @param {Function}   opts.onResize       — called when panel shows/hides
   * @param {Function}   [opts.onShow]       — called when panel becomes visible
   * @param {Function}   [opts.onHide]       — called when panel becomes hidden (close button, last tab close)
   * @param {Function}   opts.writeToPty     — (data: string) => void, pure write for text injection
   * @param {Function}   opts.shellCmdToPty  — (data: string) => void, clears line + writes for shell commands
   * @param {Function}   opts.getActiveCwd   — () => string, active terminal cwd
   */
  constructor({ panelEl, resizeHandleEl, eventBus, electronAPI, rawApi, confirmDialog, getActiveCwd, store, paths, drafts }) {
    this._panelEl = panelEl
    this._resizeHandleEl = resizeHandleEl
    this._bus = eventBus
    this._api = electronAPI
    this._rawApi = rawApi || electronAPI
    this._confirmDialog = confirmDialog || null
    this._getActiveCwd = getActiveCwd
    this._store = store
    this._paths = paths
    this._drafts = drafts
    this._draftStatus=document.createElement('button')
    this._draftStatus.type='button'
    this._draftStatus.hidden=true
    this._draftStatus.addEventListener('click',()=>{const active=this._tabs.get(this._activeFilePath);if(active?.modified)this._drafts?.change(active,{immediate:true})})
    this._draftStatus.className='editor-draft-status'
    this._draftStatus.setAttribute('role','status')
    this._draftStatus.title='Состояние защищённой копии / повторить запись'

    this._tabBarEl = panelEl.querySelector('#editor-tab-bar')
    this._bodyEl = panelEl.querySelector('#editor-body')
    this._btnOpenExternal = panelEl.querySelector('#btn-open-external')
    this._btnClose = panelEl.querySelector('#btn-close-editor')
    this._btnSendFloat = panelEl.querySelector('#btn-send-lines-float')
    this._btnSync = panelEl.querySelector('#btn-sync-file')
    this._statusFile = panelEl.querySelector('#editor-status-file')
    this._statusPos = panelEl.querySelector('#editor-status-pos')
    this._statusModified = panelEl.querySelector('#editor-status-modified')
    this._statusModified?.after(this._draftStatus)

    // Map<filePath, { view, element, modified, originalContent, originalMtime, pendingClose }>
    this._tabs = new Map()
    this._activeFilePath = null
    this._ownerTab = null
    this._conflict = null
    this._saveController = new DocumentSaveController({ api: this._rawApi })
    this._closeGroupController = new CloseGroupController({
      saveTarget: (snapshot) => this._saveSnapshot(snapshot),
      requestDecision: (payload) => this._requestGroupCloseDecision(payload),
      reportError: (message) => this._reportSaveError(message),
    })

    this._contextMenu = new ContextMenu()

    this._draggable = new DraggableTabs(this._tabBarEl, {
      onReorder: (fromIndex, toIndex) => this._handleReorder(fromIndex, toIndex)
    })

    // Compartments for hot-swap
    this._themeCompartment = new Compartment()
    this._wrapCompartment = new Compartment()
    this._lockCompartment = new Compartment()
    this._editingLocked = false
    this._currentThemeExts = [_fallbackHighlight]
    this._wordWrap = false

    this._diffUnsubscribe = null

    this._cleanupController = new AbortController()
    this._setupListeners()
    this._setupGitStatusSubscription()
    this._setupFileTreeSubscription()
  }

  _syncStore() {
    this._store.set('editor.files', [...this._tabs.keys()])
    this._store.set('editor.activePath', this._activeFilePath)
  }

  // ── Public API ───────────────────────────────────────────────────────────

  setEditingLocked(locked) {
    const next = !!locked
    if (this._editingLocked === next) return
    this._editingLocked = next
    const ext = next ? EditorView.editable.of(false) : []
    for (const [, tab] of this._tabs) {
      try {
        tab.view.dispatch({ effects: this._lockCompartment.reconfigure(ext) })
      } catch { /* view detached/destroyed */ }
    }
  }

  isEditingLocked() {
    return this._editingLocked
  }

  async openFile(rawPath) {
    if (this._editingLocked) return
    // Канонический вид пути = ключ вкладки: `C:\\a`, `c:/a` и `C:\\a\\.` — один файл
    const filePath = this._paths.current().normalize(rawPath)
    const openingOwner=this._ownerTab, openingTabs=this._tabs
    const contextCurrent=()=>this._ownerTab===openingOwner&&this._tabs===openingTabs&&!this._editingLocked
    // If already open, check sync and switch
    if (this._tabs.has(filePath)) {
      await this._checkAndSyncTab(filePath)
      if(!contextCurrent())return
      this._switchToTab(filePath)
      this.show()
      return
    }

    this.show()
    this._showPlaceholder('Загрузка…')

    const [readResult, statResult] = await Promise.all([
      this._api.fsReadFile(filePath),
      this._api.fsStatFile(filePath)
    ])
    if(!contextCurrent())return
    if (!readResult.success) {
      this._showPlaceholder(`Не удалось открыть файл:\n${readResult.error}`)
      return
    }

    const content = readResult.content
    const langExts = await getLanguageExtension(filePath)
    if(!contextCurrent())return

    let view
    try {
      view = this._createEditorView(filePath, content, langExts)
    } catch (e) {
      console.error('[EditorPanel] createEditorView failed:', e)
      this._showPlaceholder(`Ошибка инициализации редактора:\n${e.message}`)
      return
    }

    const tabEl = this._createTabElement(filePath)

    this._tabs.set(filePath, {
      view,
      element: tabEl,
      modified: false,
      originalContent: view.state.doc.toString(),
      originalMtime: statResult.success ? statResult.mtimeMs : 0,
      pendingClose: false
    })

    this._drafts?.register(this._ownerTab,filePath,this._tabs.get(filePath))
    this._tabBarEl.appendChild(tabEl)
    this._draggable.observeElement(tabEl)
    this._syncStore()
    this._switchToTab(filePath)

    if (this._store?.get('git.isRepo')) {
      this._fetchAndApplyDiff(filePath)
    }
  }

  closeFile(filePath) {
    const tab = this._tabs.get(filePath)
    if (!tab) return

    if (tab.modified) {
      this._confirmClose(filePath)
      return
    }
    this._closeTab(filePath)
  }

  show() {
    if (this.isVisible()) return
    this._panelEl.classList.remove('hidden')
    this._resizeHandleEl.classList.remove('hidden')
    this._bus.emit('editor.resize')
    this._bus.emit('editor.show')
  }

  hide() {
    if (!this.isVisible()) return
    this._panelEl.classList.add('hidden')
    this._resizeHandleEl.classList.add('hidden')
    this._bus.emit('editor.resize')
    this._bus.emit('editor.hide')
  }

  toggle() {
    this.isVisible() ? this.hide() : this.show()
  }

  isVisible() {
    return !this._panelEl.classList.contains('hidden')
  }

  setTheme(editorColors) {
    const newExts = buildEditorTheme(editorColors)
    this._currentThemeExts = newExts
    for (const [, tab] of this._tabs) {
      tab.view.dispatch({
        effects: this._themeCompartment.reconfigure(newExts)
      })
    }
  }

  toggleWordWrap() {
    this._wordWrap = !this._wordWrap
    const ext = this._wordWrap ? EditorView.lineWrapping : []
    for (const [, tab] of this._tabs) {
      tab.view.dispatch({ effects: this._wrapCompartment.reconfigure(ext) })
    }
    return this._wordWrap
  }

  isWordWrapOn() {
    return this._wordWrap
  }

  /** Владелец показанной карты вкладок редактора (активная терминальная вкладка). */
  setOwner(owner) {
    this._ownerTab = owner || null
    if(owner)for(const [path,tab] of this._tabs)this._drafts?.register(owner,path,tab)
  }

  getOwner() {
    return this._ownerTab
  }

  getLiveTabs() {
    return this._tabs
  }

  _isDocumentOwned(owner, filePath, tab) {
    if (!owner || !tab) return false
    if (owner === this._ownerTab) return this._tabs.get(filePath) === tab
    const detached = owner.editorState?._detachedTabs
    return detached instanceof Map && detached.get(filePath) === tab
  }

  _buildSaveTarget(owner, filePath, tab) {
    return buildSaveTarget({
      owner,
      tab,
      filePath,
      getText: () => tab.view.state.doc.toString(),
      getDoc: () => tab.view.state.doc,
      isOwned: () => this._isDocumentOwned(owner, filePath, tab),
      isActive: () => owner === this._ownerTab && this._tabs.get(filePath) === tab,
    })
  }

  async saveActiveFile() {
    const filePath = this._activeFilePath
    const owner = this._ownerTab
    if (!filePath || !owner) return false
    const tab = this._tabs.get(filePath)
    if (!tab) return false
    return this.saveTarget(owner, filePath, tab)
  }

  async saveTarget(owner, filePath, tab, handlers = {}) {
    if (!owner || !tab || !this._isDocumentOwned(owner, filePath, tab)) return false
    const target = this._buildSaveTarget(owner, filePath, tab)
    if (!target.ctx) {
      this._reportSaveError(owner.ssh
        ? 'Нет готового SSH-подключения для сохранения файла. Дождитесь подключения и повторите.'
        : 'Не удалось определить файловую систему для сохранения')
      return false
    }
    return this._saveController.save(target, {
      requestConflict: (info) => this._openSaveConflictDialog(info),
      onError: (message) => this._reportSaveError(message),
      onStateChange: (changedTab) => {this._applyTabModified(changedTab);this._drafts?.saved(changedTab)},
      onSaved: (info) => {
        this._updateSyncButton(false)
        this._bus?.emit('editor.file-saved', { filePath, ctx: info.ctx })
      },
      ...handlers,
    })
  }

  async _saveSnapshot(snapshot) {
    return this.saveTarget(snapshot.owner, snapshot.filePath, snapshot.tab)
  }

  _reportSaveError(message) {
    showToast(message, 'error')
  }

  _applyTabModified(tab) {
    if (!tab?.element) return
    tab.element.classList.toggle('modified', !!tab.modified)
    if (this._tabs.get(this._activeFilePath) === tab && this._statusModified) {
      this._statusModified.textContent = tab.modified ? '●' : ''
    }
  }

  /**
   * Общий снимок живых документов для закрытия (редактор, терминал, окно).
   * @param {Array<{owner:object, filePath:string, tab:object}>} entries
   * @param {{ getOwnerLabel?: (owner:object)=>string, isOwnerAlive?: (owner:object)=>boolean }} [opts]
   */
  createCloseSnapshots(entries, { getOwnerLabel = () => '', isOwnerAlive = () => true } = {}) {
    const snaps = []
    for (const { owner, filePath, tab } of entries) {
      if (!owner || !tab || typeof tab.view?.state?.doc?.toString !== 'function') continue
      snaps.push(createCloseSnapshot({
        owner,
        ownerLabel: getOwnerLabel(owner),
        filePath,
        tab,
        getText: () => tab.view.state.doc.toString(),
        getDoc: () => tab.view.state.doc,
        isOwned: () => this._isDocumentOwned(owner, filePath, tab),
        isOwnerAlive: () => isOwnerAlive(owner),
        isSaving: () => this._saveController.isSaving(tab),
        resourceKey: `${contextKey(resolveOwnerFsContext(owner)) || 'none'}|${filePath}`,
      }))
    }
    return snaps
  }

  async prepareCloseSnapshots(snapshots, opts = {}) {
    return this._closeGroupController.prepare(snapshots, opts)
  }

  /** Закрыть живые вкладки редактора по снимку группы (без await между проверкой и удалением). */
  finalizeCloseSnapshots(snapshots) {
    if (!Array.isArray(snapshots) || snapshots.length === 0) return false
    for (const s of snapshots) {
      const tab = s.tab
      if (this._tabs.get(s.filePath) !== tab) return false
      if (this._saveController.isSaving(tab)) return false
      if (tab.view.state.doc !== s.doc) return false
    }
    const closing = new Set(snapshots.map(s => s.tab))
    let removedActive = false
    for (const s of snapshots) {
      const tab = s.tab
      if (this._tabs.get(s.filePath) !== tab) continue
      this._drafts?.close(tab,true)
      tab.element.remove()
      if (this._bodyEl?.contains(tab.view.dom)) tab.view.dom.remove()
      try { tab.view.destroy() } catch { /* already destroyed */ }
      this._tabs.delete(s.filePath)
      if (this._activeFilePath === s.filePath) {
        removedActive = true
        this._activeFilePath = null
      }
    }
    if (closing.size === 0) return false
    this._syncStore()
    if (removedActive) {
      const remaining = [...this._tabs.keys()]
      if (remaining.length > 0) {
        this._switchToTab(remaining[remaining.length - 1])
      } else {
        this._showPlaceholder('Файл не открыт')
        this._updateStatusBar()
        this._updateSendButton()
        this.hide()
      }
    }
    return true
  }

  /** Удалить буферы и состояние владельца при закрытии его терминальной вкладки. */
  discardOwnerDocuments(owner) {
    if (!owner) return
    if (owner === this._ownerTab) {
      const closingTabs = new Set(this._tabs.values())
      for (const [, tab] of this._tabs) {
        this._drafts?.close(tab,false)
        tab.element?.remove()
        if (this._bodyEl?.contains(tab.view.dom)) tab.view.dom.remove()
        if (!this._saveController.isSaving(tab)) {
          try { tab.view.destroy() } catch { /* destroyed */ }
        }
      }
      this._tabs.clear()
      this._activeFilePath = null
      this._ownerTab = null
      if (this._conflict && (!this._conflict.tab || closingTabs.has(this._conflict.tab))) {
        this._closeConflictOverlay()
      }
      if (this._bodyEl) {
        this._showPlaceholder('Файл не открыт')
        this._updateStatusBar()
        this._updateSendButton()
        this.hide()
      }
      this._syncStore()
      return
    }
    const detached = owner.editorState?._detachedTabs
    if (detached instanceof Map) {
      for (const [, tab] of detached) {
        this._drafts?.close(tab,false)
        if (!this._saveController.isSaving(tab)) {
          try { tab.view.destroy() } catch { /* destroyed */ }
        }
        tab.element?.remove()
      }
      detached.clear()
    }
    if (owner.editorState) owner.editorState = null
  }

  hasModifiedDocumentsForOwner(owner) {
    if (!owner) return false
    if (owner === this._ownerTab) {
      for (const [, tab] of this._tabs) if (tab.modified) return true
      return false
    }
    const detached = owner.editorState?._detachedTabs
    if (detached instanceof Map) {
      for (const [, tab] of detached) if (tab.modified) return true
    }
    return false
  }

  /** Модифицированные документы владельца (для проверки в onPtyExit без диалога). */
  hasLiveDocumentsForOwner(owner) {
    if (!owner) return false
    if (owner === this._ownerTab) return this._tabs.size > 0
    return owner.editorState?._detachedTabs instanceof Map && owner.editorState._detachedTabs.size > 0
  }

  hasUnsavedChanges() {
    for (const [, tab] of this._tabs) {
      if (tab.modified) return true
    }
    return false
  }

  getOpenFiles() {
    return [...this._tabs.keys()]
  }

  /**
   * Suspend editor state — detach all views from DOM, return serialisable snapshot.
   * Call this before switching terminal tabs.
   * @returns {{ files: Array<{ path: string, scrollTop: number, scrollLeft: number }>, activePath: string|null, visible: boolean }}
   */
  suspendState() {
    // Save scroll of the active view
    if (this._activeFilePath) {
      const active = this._tabs.get(this._activeFilePath)
      if (active) {
        const scroller = active.view.scrollDOM
        active.savedScrollTop = scroller.scrollTop
        active.savedScrollLeft = scroller.scrollLeft
        active.scrollSnapshot = active.view.scrollSnapshot()
      }
    }

    const files = []
    for (const [filePath, tab] of this._tabs) {
      files.push({
        path: filePath,
        scrollTop: tab.savedScrollTop ?? tab.view.scrollDOM.scrollTop,
        scrollLeft: tab.savedScrollLeft ?? tab.view.scrollDOM.scrollLeft,
        originalMtime: tab.originalMtime
      })
      // Detach DOM
      if (this._bodyEl.contains(tab.view.dom)) tab.view.dom.remove()
      tab.element.remove()
    }

    const state = {
      files,
      activePath: this._activeFilePath,
      visible: this.isVisible()
    }

    // Clear internal state without destroying views — keep them in a detached map
    const detached = new Map(this._tabs)
    this._tabs = new Map()
    this._activeFilePath = null
    this._tabBarEl.innerHTML = ''
    this._showPlaceholder('Файл не открыт')
    this.hide()

    return { ...state, _detachedTabs: detached }
  }

  /**
   * Restore previously suspended editor state.
   * @param {object|null} state — return value of suspendState(), or null for fresh state
   */
  async restoreState(state) {
    // Clean up any current editor tabs — destroy CodeMirror views to prevent leaks
    for (const [, tab] of this._tabs) {
      this._drafts?.close(tab,false)
      if (this._bodyEl.contains(tab.view.dom)) tab.view.dom.remove()
      tab.element.remove()
      tab.view.destroy()
    }
    this._tabs = new Map()
    this._activeFilePath = null
    this._tabBarEl.innerHTML = ''

    if (!state) {
      this._showPlaceholder('Файл не открыт')
      this.hide()
      return
    }

    // If state has serialised data but no detached views — restore from disk
    if (!state._detachedTabs || state._detachedTabs.size === 0) {
      if (state.files && state.files.length > 0) {
        await this.restoreEditorFromSaved(state)
      } else {
        this._showPlaceholder('Файл не открыт')
        this.hide()
      }
      return
    }

    // Re-attach tabs
    for (const [filePath, tab] of state._detachedTabs) {
      this._tabs.set(filePath, tab)
      this._tabBarEl.appendChild(tab.element)
    }
    // Clear stale references so index.js cleanup doesn't destroy re-attached views
    state._detachedTabs.clear()

    // Switch to previously active tab
    const activePath = state.activePath && this._tabs.has(state.activePath)
      ? state.activePath
      : this._tabs.keys().next().value

    if (activePath) {
      await this._switchToTab(activePath)
    }

    if (state.visible) {
      this.show()
    } else {
      this.hide()
    }
  }

  /**
   * Export editor state for persistence (serialisable, no view references).
   * @returns {{ files: Array<{ path: string, scrollTop: number, scrollLeft: number }>, activePath: string|null, visible: boolean }|null}
   */
  exportEditorState() {
    if (this._tabs.size === 0) return null
    const files = []
    for (const [filePath, tab] of this._tabs) {
      const scroller = tab.view.scrollDOM
      files.push({
        path: filePath,
        scrollTop: tab.savedScrollTop ?? scroller.scrollTop,
        scrollLeft: tab.savedScrollLeft ?? scroller.scrollLeft,
        originalMtime: tab.originalMtime
      })
    }
    return {
      files,
      activePath: this._activeFilePath,
      visible: this.isVisible()
    }
  }

  /**
   * Restore editor state from persistence (re-opens files from disk).
   * @param {{ files: Array<{ path: string, scrollTop: number, scrollLeft: number, originalMtime?: number }>, activePath: string|null, visible: boolean }} state
   */
  async restoreEditorFromSaved(state) {
    if (!state || !state.files || state.files.length === 0) return
    for (const f of state.files) {
      await this.openFile(f.path)
      const tab = this._tabs.get(f.path)
      if (tab) {
        tab.savedScrollTop = f.scrollTop
        tab.savedScrollLeft = f.scrollLeft
      }
    }
    if (state.activePath && this._tabs.has(state.activePath)) {
      this._switchToTab(state.activePath)
    }
    if (state.visible) {
      this.show()
    } else {
      this.hide()
    }
  }

  // ── Private ──────────────────────────────────────────────────────────────

  _createEditorView(filePath, content, langExts) {
    const self = this

    const state = EditorState.create({
      doc: content,
      extensions: [
        // Theme (hot-swappable)
        this._themeCompartment.of(this._currentThemeExts),

        // Word wrap (hot-swappable)
        this._wrapCompartment.of(this._wordWrap ? EditorView.lineWrapping : []),

        // Временная блокировка редактирования на время согласования закрытия
        this._lockCompartment.of(this._editingLocked ? EditorView.editable.of(false) : []),

        // Language (static per file)
        ...langExts,

        // Diff gutter — declared before lineNumbers() so it renders to its
        // left (VS Code convention), not squeezed between numbers and text.
        ...diffGutterExtension,

        // Core extensions
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        drawSelection(),
        dropCursor(),
        bracketMatching(),
        closeBrackets(),
        indentOnInput(),
        foldGutter(),
        history(),
        rectangularSelection(),
        crosshairCursor(),

        // Keymaps
        keymap.of([
          { key: 'Mod-s', run: () => { self.saveActiveFile(); return true } },
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          indentWithTab
        ]),

        // File-link decorations (Ctrl/Cmd+Click to open)
        fileLinksExtension({
          onFileClick: (pathText) => self._handleFileLinkClick(pathText)
        }),

        // Update listener for dirty tracking and status bar
        EditorView.updateListener.of(update => {
          if (update.docChanged) {
            self._onDocChanged(filePath, update.state.doc.toString(), update.view)
          }
          if (update.selectionSet || update.docChanged) {
            self._updateStatusBar()
            self._updateSendButton()
          }
        })
      ]
    })

    return new EditorView({ state })
  }

  _createTabElement(filePath) {
    const name = this._paths.current().basename(filePath)
    const tab = document.createElement('div')
    tab.className = 'editor-tab'
    tab.dataset.path = filePath

    const nameSpan = document.createElement('span')
    nameSpan.className = 'editor-tab-name'
    nameSpan.textContent = name
    nameSpan.title = filePath

    const closeBtn = document.createElement('button')
    closeBtn.className = 'editor-tab-close'
    closeBtn.title = 'Закрыть вкладку'
    closeBtn.innerHTML = Icons.close
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.closeFile(filePath)
    })

    tab.appendChild(nameSpan)
    tab.appendChild(closeBtn)
    tab.addEventListener('click', () => this._switchToTab(filePath))

    // Context menu
    tab.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      this._showTabContextMenu(filePath, e.clientX, e.clientY)
    })

    return tab
  }

  async _switchToTab(filePath) {
    const tab = this._tabs.get(filePath)
    if (!tab) return

    this._hideFloatBtn()

    // Deactivate current — save scroll position before removing DOM
    if (this._activeFilePath && this._activeFilePath !== filePath) {
      const prev = this._tabs.get(this._activeFilePath)
      if (prev) {
        const scroller = prev.view.scrollDOM
        prev.savedScrollTop = scroller.scrollTop
        prev.savedScrollLeft = scroller.scrollLeft
        prev.scrollSnapshot = prev.view.scrollSnapshot()
        prev.element.classList.remove('active')
        prev.view.dom.remove()
      }
    }

    // Remove placeholder if any
    const placeholder = this._bodyEl.querySelector('.editor-placeholder')
    if (placeholder) placeholder.remove()

    // Mount new view
    this._activeFilePath = filePath
    this._syncStore()
    tab.element.classList.add('active')
    tab.element.scrollIntoView({ behavior: 'auto', inline: 'nearest', block: 'nearest' })

    if (!this._bodyEl.contains(tab.view.dom)) {
      this._bodyEl.appendChild(tab.view.dom)
    }

    // Restore scroll position. Prefer the CodeMirror scroll snapshot — it survives
    // the re-measure CM6 does after the view's DOM is re-attached. Fall back to the
    // raw pixel offsets for views that never had a snapshot (e.g. just opened from disk).
    if (tab.scrollSnapshot) {
      tab.view.dispatch({ effects: tab.scrollSnapshot })
    } else if (tab.savedScrollTop != null) {
      const top = tab.savedScrollTop
      const left = tab.savedScrollLeft || 0
      requestAnimationFrame(() => {
        const scroller = tab.view.scrollDOM
        scroller.scrollTop = top
        scroller.scrollLeft = left
      })
    }

    tab.view.focus()
    this._updateStatusBar()
    this._updateSendButton()

    // Check if file on disk changed while tab was inactive
    await this._checkAndSyncTab(filePath)
  }

  _closeTab(filePath) {
    const tab = this._tabs.get(filePath)
    if (!tab) return false
    if (this._saveController.isSaving(tab)) return false

    this._drafts?.close(tab,true)
    // Remove DOM
    tab.element.remove()
    if (this._bodyEl.contains(tab.view.dom)) {
      tab.view.dom.remove()
    }
    tab.view.destroy()
    this._tabs.delete(filePath)
    this._syncStore()

    // Switch to adjacent tab or show empty state
    if (this._activeFilePath === filePath) {
      this._activeFilePath = null
      const remaining = [...this._tabs.keys()]
      if (remaining.length > 0) {
        this._switchToTab(remaining[remaining.length - 1])
      } else {
        this._showPlaceholder('Файл не открыт')
        this._updateStatusBar()
        this._updateSendButton()
        this.hide()
      }
    }
    return true
  }

  _confirmClose(filePath) {
    const tab = this._tabs.get(filePath)
    if (!tab || tab.pendingClose) return

    const owner = this._ownerTab
    tab.pendingClose = true

    // Replace close button with confirm/cancel
    const tabEl = tab.element
    const originalClose = tabEl.querySelector('.editor-tab-close')
    originalClose.style.display = 'none'

    const confirmSpan = document.createElement('span')
    confirmSpan.style.cssText = 'display:flex;gap:2px;align-items:center;'

    const saveBtn = document.createElement('button')
    saveBtn.className = 'editor-tab-close'
    saveBtn.style.opacity = '1'
    saveBtn.title = `Сохранить и закрыть`
    saveBtn.innerHTML = Icons.save

    const discardBtn = document.createElement('button')
    discardBtn.className = 'editor-tab-close'
    discardBtn.style.opacity = '1'
    discardBtn.title = 'Закрыть без сохранения'
    discardBtn.innerHTML = Icons.close

    const cancelBtn = document.createElement('button')
    cancelBtn.className = 'editor-tab-close'
    cancelBtn.style.opacity = '1'
    cancelBtn.title = 'Отмена'
    cancelBtn.innerHTML = Icons.arrowLeft

    let saving = false

    const restore = () => {
      tab.pendingClose = false
      confirmSpan.remove()
      originalClose.style.display = ''
      saveBtn.disabled = false
      discardBtn.disabled = false
      if (this._tabs.get(filePath) === tab) this._focusActiveEditor()
    }

    saveBtn.addEventListener('click', async (e) => {
      e.stopPropagation()
      if (saving) return
      saving = true
      saveBtn.disabled = true
      discardBtn.disabled = true
      const saved = await this.saveTarget(owner, filePath, tab)
      if (saved === true && this._tabs.get(filePath) === tab && tab.modified === false) {
        this._closeTab(filePath)
      } else {
        restore()
      }
    })
    discardBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      if (saving) return
      if (this._saveController.isSaving(tab)) return
      if (this._tabs.get(filePath) !== tab) return
      this._closeTab(filePath)
    })
    cancelBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      if (saving) return
      restore()
    })

    confirmSpan.append(saveBtn, discardBtn, cancelBtn)
    tabEl.appendChild(confirmSpan)
    this._switchToTab(filePath)
  }

  _focusActiveEditor() {
    if (!this._activeFilePath) return
    const tab = this._tabs.get(this._activeFilePath)
    if (!tab?.view) return
    try { tab.view.focus() } catch { /* view may be detached */ }
  }

  _onDocChanged(filePath, newContent, view) {
    const tab = this._tabs.get(filePath)
    if (!tab || (view && tab.view!==view)) return
    const modified = newContent !== tab.originalContent
    if (modified !== tab.modified) {
      this._setModified(filePath, modified)
    }
    this._drafts?.change(tab)
  }

  _setModified(filePath, modified) {
    const tab = this._tabs.get(filePath)
    if (!tab) return
    tab.modified = modified
    tab.element.classList.toggle('modified', modified)
    if (filePath === this._activeFilePath) {
      this._statusModified.textContent = modified ? '●' : ''
    }
  }

  applyRecoveredText(tab,original,mtime,text){
    const normalized=original.replace(/\r\n?/g,'\n')
    tab.originalContent=normalized;tab.originalMtime=mtime;tab.baseUncertain=false;tab.recoveredDraft=true
    if(tab.view.state.doc.toString()!==normalized){
      tab.view.dispatch({changes:{from:0,to:tab.view.state.doc.length,insert:normalized},annotations:Transaction.addToHistory.of(false)})
    }
    tab.view.dispatch({changes:{from:0,to:tab.view.state.doc.length,insert:text}})
  }

  updateDraftStatus(tab=null){
    const active=this._tabs.get(this._activeFilePath)
    if(!tab||tab===active){this._draftStatus.textContent=active?this._drafts?.display(active)||'':'';this._draftStatus.hidden=!this._draftStatus.textContent}
  }

  _updateStatusBar() {
    this.updateDraftStatus()
    const filePath = this._activeFilePath
    if (!filePath) {
      this._statusFile.textContent = ''
      this._statusPos.textContent = ''
      this._statusModified.textContent = ''
      return
    }

    const tab = this._tabs.get(filePath)
    if (!tab) return

    // Relative path from cwd
    const cwd = this._getActiveCwd?.() || ''
    const paths = this._paths.current()
    const displayPath = cwd && paths.isInside(cwd, filePath) && !paths.equals(cwd, filePath)
      ? paths.relative(cwd, filePath)
      : filePath
    this._statusFile.textContent = displayPath

    // Cursor position
    const state = tab.view.state
    const sel = state.selection.main
    const line = state.doc.lineAt(sel.head)
    const col = sel.head - line.from + 1
    this._statusPos.textContent = `Ln ${line.number}, Col ${col}`

    this._statusModified.textContent = tab.modified ? '●' : ''
  }

  _updateSendButton() {
    const filePath = this._activeFilePath
    if (!filePath) { this._hideFloatBtn(); return }
    const tab = this._tabs.get(filePath)
    if (!tab) { this._hideFloatBtn(); return }
    const sel = tab.view.state.selection.main
    if (sel.empty) {
      this._hideFloatBtn()
    } else {
      this._positionFloatBtn(tab.view, sel)
    }
  }

  _positionFloatBtn(view, sel) {
    const btn = this._btnSendFloat
    const coordsFrom = view.coordsAtPos(sel.from, -1)
    const coordsTo = view.coordsAtPos(sel.to, 1)
    if (!coordsFrom || !coordsTo) { this._hideFloatBtn(); return }

    const bodyRect = this._bodyEl.getBoundingClientRect()
    const btnW = UI_DIMENSIONS.FLOAT_BTN.WIDTH
    const btnH = UI_DIMENSIONS.FLOAT_BTN.HEIGHT
    const margin = UI_DIMENSIONS.FLOAT_BTN.MARGIN

    // Horizontally: to the LEFT of the selection start
    let left = coordsFrom.left - bodyRect.left - btnW - margin
    if (left < 4) left = 4

    // Vertically: aligned with the bottom of the last selected line
    let top = coordsTo.bottom - bodyRect.top - btnH / 2 - btnH / 4
    const maxTop = this._bodyEl.clientHeight - btnH - 4
    if (top > maxTop) top = maxTop
    if (top < 0) top = 4

    btn.style.top = top + 'px'
    btn.style.left = left + 'px'
    btn.style.display = 'flex'
  }

  _hideFloatBtn() {
    this._btnSendFloat.style.display = 'none'
  }

  _sendLinesToTerminal() {
    const filePath = this._activeFilePath
    if (!filePath) return
    const tab = this._tabs.get(filePath)
    if (!tab) return

    const state = tab.view.state
    const sel = state.selection.main
    if (sel.empty) return

    const startLine = state.doc.lineAt(sel.from).number
    const endLine = state.doc.lineAt(sel.to).number

    // Relative path from cwd
    const cwd = this._getActiveCwd?.() || ''
    const paths = this._paths.current()
    const displayPath = cwd && paths.isInside(cwd, filePath) && !paths.equals(cwd, filePath)
      ? paths.relative(cwd, filePath)
      : filePath

    const lineRef = startLine === endLine
      ? `${displayPath}:${startLine}`
      : `${displayPath}:${startLine}-${endLine}`

    // Clear selection
    tab.view.dispatch({ selection: { anchor: sel.to } })
    this._hideFloatBtn()

    // Use bracketed paste mode so TUI apps (Copilot, Claude Code, etc.)
    // correctly receive the text as pasted input
    this._bus.emit('editor.sendToTerminal', lineRef)
  }

  _openExternal() {
    const filePath = this._activeFilePath
    if (!filePath) return
    this._api.openExternal(filePath)
  }

  async _handleFileLinkClick(pathText) {
    const paths = this._paths.current()
    let resolved
    if (pathText.startsWith('/') || /^[A-Za-z]:[\\/]/.test(pathText)) {
      resolved = paths.normalize(pathText)
    } else if (pathText.startsWith('./') || pathText.startsWith('../')) {
      const base = this._activeFilePath
        ? paths.dirname(this._activeFilePath)
        : this._getActiveCwd?.() || paths.sep
      resolved = paths.join(base, pathText)
    } else {
      const cwd = this._getActiveCwd?.() || paths.sep
      resolved = paths.join(cwd, pathText)
    }

    // Pre-check: try reading the file before switching tabs
    const result = await this._api.fsReadFile(resolved)
    if (!result.success) {
      this._showLinkError(resolved, result.error)
      return
    }
    this.openFile(resolved)
  }

  _showLinkError(filePath, error) {
    const modal = new Modal({
      title: 'Не удалось открыть файл',
      size: 'sm',
      showClose: false,
      onClose: () => modal.destroy()
    })

    const msg = document.createElement('div')
    msg.className = 'link-error-msg'
    msg.textContent = filePath

    const detail = document.createElement('div')
    detail.className = 'link-error-detail'
    detail.textContent = error

    const ok = new Button({ variant: 'primary', label: 'OK', onClick: () => modal.close('ok') })
    modal.body.append(msg, detail)
    modal.footer.appendChild(ok.element)
    modal.open({ initialFocus: ok.element })
  }

  _showPlaceholder(msg) {
    // Remove any mounted editor view
    if (this._activeFilePath) {
      const tab = this._tabs.get(this._activeFilePath)
      if (tab && this._bodyEl.contains(tab.view.dom)) {
        tab.view.dom.remove()
      }
    }
    let placeholder = this._bodyEl.querySelector('.editor-placeholder')
    if (!placeholder) {
      placeholder = document.createElement('div')
      placeholder.className = 'editor-placeholder'
      this._bodyEl.appendChild(placeholder)
    }
    placeholder.textContent = msg
  }

  // — File sync —

  async _checkAndSyncTab(filePath) {
    if (this._editingLocked) return
    const tab = this._tabs.get(filePath)
    if (!tab || this._saveController.isSaving(tab)) return
    const doc = tab.view.state.doc
    const content = doc.toString()
    const baseMtime = tab.originalMtime || 0

    const stat = await this._api.fsStatFile(filePath)
    if (!tab.view || this._tabs.get(filePath) !== tab) return
    if (this._saveController.isSaving(tab)) return
    if (tab.view.state.doc !== doc || doc.toString() !== content) return
    if (!stat || !stat.success) return

    const isOutdated = stat.mtimeMs > baseMtime
    if (!isOutdated) {
      this._updateSyncButton(false)
      return
    }

    if (!tab.modified) {
      // Clean tab — auto-reload только если за время запроса вкладка не изменилась.
      const read = await this._api.fsReadFile(filePath)
      if (!read?.success) {
        this._updateSyncButton(false)
        return
      }
      this._reloadTabContent(filePath, read.content, stat.mtimeMs, { tab, doc, content, baseMtime })
      this._updateSyncButton(false)
      return
    }

    // Dirty tab — only highlight sync button
    this._updateSyncButton(true)
  }

  _reloadTabContent(filePath, newContent, newMtime, expected = null) {
    const tab = this._tabs.get(filePath)
    if (!tab) return false
    if (this._saveController.isSaving(tab)) return false
    if (expected) {
      if (expected.tab && expected.tab !== tab) return false
      if (expected.doc && tab.view.state.doc !== expected.doc) return false
      if (expected.content != null && tab.view.state.doc.toString() !== expected.content) return false
      if (expected.baseMtime != null && (tab.originalMtime || 0) !== expected.baseMtime) return false
      if (!expected.explicitReload && tab.modified) return false
    }

    // Update metadata BEFORE dispatch so _onDocChanged sees correct originalContent
    tab.originalContent = newContent.replace(/\r\n?/g,'\n')
    tab.originalMtime = newMtime

    const view = tab.view
    const tr = view.state.update({
      changes: {
        from: 0,
        to: view.state.doc.length,
        insert: newContent
      }
    })
    view.dispatch(tr)
    this._drafts?.clear(tab)
    return true
  }

  _updateSyncButton(isOutdated) {
    if (!this._btnSync) return
    this._btnSync.classList.toggle('sync-outdated', !!isOutdated)
  }

  async _onSyncButtonClick() {
    if (this._editingLocked) return
    const filePath = this._activeFilePath
    if (!filePath) return
    const tab = this._tabs.get(filePath)
    if (!tab || this._saveController.isSaving(tab)) return
    const doc = tab.view.state.doc
    const content = doc.toString()
    const baseMtime = tab.originalMtime || 0

    const stat = await this._api.fsStatFile(filePath)
    if (this._tabs.get(filePath) !== tab || !tab.view) return
    if (this._saveController.isSaving(tab)) return
    if (tab.view.state.doc !== doc || doc.toString() !== content) return
    if (!stat || !stat.success) return

    const isOutdated = stat.mtimeMs > baseMtime
    if (!isOutdated) {
      this._updateSyncButton(false)
      return
    }

    if (!tab.modified) {
      const read = await this._api.fsReadFile(filePath)
      if (read?.success) {
        this._reloadTabContent(filePath, read.content, stat.mtimeMs, { tab, doc, content, baseMtime })
      }
      this._updateSyncButton(false)
      return
    }

    this._showConflictDialog(filePath, stat.mtimeMs)
  }

  _showConflictDialog(filePath, newMtime) {
    const state = this._createConflictOverlay()
    const fileName = this._paths.current().basename(filePath)

    const header = document.createElement('div')
    header.className = 'conflict-dialog-header'
    header.textContent = `Файл изменён на диске: ${fileName}`

    const body = document.createElement('div')
    body.className = 'conflict-dialog-body'
    body.textContent = 'Файл был изменён внешним процессом, а в редакторе есть несохранённые изменения. Выберите действие:'

    const actions = document.createElement('div')
    actions.className = 'conflict-dialog-actions'

    const btnKeep = new Button({ variant: 'default', label: 'Оставить мои изменения' }).element
    const btnReload = new Button({ variant: 'danger', label: 'Загрузить с диска' }).element
    const btnDiff = new Button({ variant: 'primary', label: 'Показать diff' }).element

    btnKeep.addEventListener('click', () => this._closeConflictOverlay())
    btnReload.addEventListener('click', async () => {
      if (this._conflict !== state || state.settled) return
      const read = await this._api.fsReadFile(filePath)
      if (this._conflict !== state || state.settled) return
      if (read?.success) {
        this._reloadTabContent(filePath, read.content, newMtime, { tab: state.tab || undefined, explicitReload: true })
      }
      this._closeConflictOverlay()
    })
    btnDiff.addEventListener('click', () => {
      this._showConflictDiff(filePath, newMtime, state)
    })

    const closeBtn = this._createConflictCloseButton(state)
    header.appendChild(closeBtn)
    actions.append(btnKeep, btnReload, btnDiff)
    state.dialog.append(header, body, actions)
    state.tab = this._tabs.get(filePath) || null
    this._registerConflictModal(state, {
      onDismiss: () => this._closeConflictOverlay(),
      initialFocus: btnKeep,
    })
  }

  async _showConflictDiff(filePath, newMtime, state) {
    const tab = this._tabs.get(filePath)
    if (!tab || this._conflict !== state || state.settled) return

    const read = await this._api.fsReadFile(filePath)
    if (this._conflict !== state || state.settled) return
    if (!read?.success) return

    const langExts = await getLanguageExtension(filePath)
    if (this._conflict !== state || state.settled) return

    const { dialog } = state
    dialog.innerHTML = ''
    dialog.classList.add('diff-mode')

    const header = document.createElement('div')
    header.className = 'conflict-dialog-header'
    header.textContent = 'Сравнение версий'
    header.appendChild(this._createConflictCloseButton(state))

    const diffContainer = document.createElement('div')
    diffContainer.className = 'conflict-diff-container'
    const pair = document.createElement('div')
    pair.className = 'conflict-diff-pair'

    const readOnlyExt = EditorView.editable.of(false)
    const themeExt = this._themeCompartment.of(this._currentThemeExts)

    const currentPanel = document.createElement('div')
    currentPanel.className = 'conflict-diff-panel'
    const currentLabel = document.createElement('div')
    currentLabel.className = 'conflict-diff-label'
    currentLabel.textContent = 'Текущая версия (редактор)'
    const currentEditor = new EditorView({
      state: EditorState.create({
        doc: tab.view.state.doc.toString(),
        extensions: [
          themeExt, readOnlyExt,
          lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(),
          drawSelection(), bracketMatching(), foldGutter(),
          ...langExts
        ]
      })
    })
    currentPanel.append(currentLabel, currentEditor.dom)

    const diskPanel = document.createElement('div')
    diskPanel.className = 'conflict-diff-panel'
    const diskLabel = document.createElement('div')
    diskLabel.className = 'conflict-diff-label'
    diskLabel.textContent = 'Версия на диске'
    const diskEditor = new EditorView({
      state: EditorState.create({
        doc: read.content,
        extensions: [
          themeExt, readOnlyExt,
          lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(),
          drawSelection(), bracketMatching(), foldGutter(),
          ...langExts
        ]
      })
    })
    diskPanel.append(diskLabel, diskEditor.dom)

    pair.append(currentPanel, diskPanel)
    diffContainer.appendChild(pair)
    this._syncDiffScroll(currentEditor, diskEditor)
    state.diffEditors.push(currentEditor, diskEditor)

    const actions = document.createElement('div')
    actions.className = 'conflict-dialog-actions'
    const btnKeep = new Button({ variant: 'default', label: 'Оставить мои изменения' }).element
    const btnReload = new Button({ variant: 'danger', label: 'Загрузить с диска' }).element
    btnKeep.addEventListener('click', () => this._closeConflictOverlay())
    btnReload.addEventListener('click', () => {
      if (this._conflict !== state || state.settled) return
      this._reloadTabContent(filePath, read.content, newMtime, { tab, explicitReload: true })
      this._closeConflictOverlay()
    })
    actions.append(btnKeep, btnReload)
    dialog.append(header, diffContainer, actions)
  }

  _showSaveConflictDialog(filePath, diskMtime, pendingContent, meta = {}) {
    return this._openSaveConflictDialog({ filePath, diskMtime, pendingContent, ...meta })
  }

  /** Открыть diff для активного конфликта сохранения (используется и внешними тестами). */
  _openSaveConflictDiff(filePath, diskMtime, pendingContent, target = null) {
    const state = this._conflict
    if (!state) return Promise.resolve()
    return this._showSaveConflictDiff(state, { filePath, diskMtime, pendingContent, target })
  }

  _openSaveConflictDialog({ filePath, diskMtime, pendingContent, target = null }) {
    const state = this._createConflictOverlay()
    const fileName = this._paths.current().basename(filePath)
    const ownerLabel = target?.owner?.ssh?.label

    const header = document.createElement('div')
    header.className = 'conflict-dialog-header'
    header.textContent = `Файл изменён на диске: ${fileName}${ownerLabel ? ` (${ownerLabel})` : ''}`
    header.appendChild(this._createConflictCloseButton(state))

    const body = document.createElement('div')
    body.className = 'conflict-dialog-body'
    body.textContent = 'Файл был изменён внешним процессом после последнего открытия. Сохранить ваши изменения поверх внешних?'

    const actions = document.createElement('div')
    actions.className = 'conflict-dialog-actions'

    const btnOverwrite = new Button({ variant: 'danger', label: 'Перезаписать' }).element
    const btnCancel = new Button({ variant: 'default', label: 'Отменить' }).element
    const btnDiff = new Button({ variant: 'primary', label: 'Показать diff' }).element

    state.tab = target?.tab || null
    state.resolve = null
    const result = new Promise((resolve) => { state.resolve = resolve })
    const cancel = () => this._settleConflict(state, 'cancel')

    btnCancel.addEventListener('click', cancel)
    btnOverwrite.addEventListener('click', () => this._settleConflict(state, 'overwrite'))
    btnDiff.addEventListener('click', () => {
      this._showSaveConflictDiff(state, { filePath, diskMtime, pendingContent, target })
    })

    actions.append(btnCancel, btnOverwrite, btnDiff)
    state.dialog.append(header, body, actions)
    this._registerConflictModal(state, {
      onDismiss: cancel,
      initialFocus: btnCancel,
    })
    return result
  }

  async _showSaveConflictDiff(state, { filePath, pendingContent, target = null }) {
    if (this._conflict !== state || state.settled) return
    let read
    try {
      read = await this._api.fsReadFile(filePath)
    } catch (e) {
      read = { success: false, error: e?.message || String(e) }
    }
    // Поздний ответ после закрытия/замены окна не должен ничего менять.
    if (this._conflict !== state || state.settled) return
    if (!read?.success) {
      this._showConflictInlineError(state, read?.error ? `Не удалось прочитать файл: ${read.error}` : 'Не удалось прочитать файл с диска')
      return
    }

    const langExts = await getLanguageExtension(filePath)
    if (this._conflict !== state || state.settled) return
    if (!read?.success) return

    const { dialog } = state
    dialog.innerHTML = ''
    dialog.classList.add('diff-mode')

    const header = document.createElement('div')
    header.className = 'conflict-dialog-header'
    header.textContent = 'Сравнение: ваши изменения vs версия на диске'
    header.appendChild(this._createConflictCloseButton(state))

    const diffContainer = document.createElement('div')
    diffContainer.className = 'conflict-diff-container'
    const pair = document.createElement('div')
    pair.className = 'conflict-diff-pair'

    const readOnlyExt = EditorView.editable.of(false)
    const themeExt = this._themeCompartment.of(this._currentThemeExts)

    const currentPanel = document.createElement('div')
    currentPanel.className = 'conflict-diff-panel'
    const currentLabel = document.createElement('div')
    currentLabel.className = 'conflict-diff-label'
    currentLabel.textContent = 'Ваши изменения (редактор)'
    const currentEditor = new EditorView({
      state: EditorState.create({
        doc: pendingContent,
        extensions: [
          themeExt, readOnlyExt,
          lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(),
          drawSelection(), bracketMatching(), foldGutter(),
          ...langExts
        ]
      })
    })
    currentPanel.append(currentLabel, currentEditor.dom)

    const diskPanel = document.createElement('div')
    diskPanel.className = 'conflict-diff-panel'
    const diskLabel = document.createElement('div')
    diskLabel.className = 'conflict-diff-label'
    diskLabel.textContent = 'Версия на диске'
    const diskEditor = new EditorView({
      state: EditorState.create({
        doc: read.content,
        extensions: [
          themeExt, readOnlyExt,
          lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(),
          drawSelection(), bracketMatching(), foldGutter(),
          ...langExts
        ]
      })
    })
    diskPanel.append(diskLabel, diskEditor.dom)

    pair.append(currentPanel, diskPanel)
    diffContainer.appendChild(pair)
    this._syncDiffScroll(currentEditor, diskEditor)
    state.diffEditors.push(currentEditor, diskEditor)

    const actions = document.createElement('div')
    actions.className = 'conflict-dialog-actions'
    const btnCancel = new Button({ variant: 'default', label: 'Отменить' }).element
    const btnOverwrite = new Button({ variant: 'danger', label: 'Перезаписать' }).element
    btnCancel.addEventListener('click', () => this._settleConflict(state, 'cancel'))
    btnOverwrite.addEventListener('click', () => this._settleConflict(state, 'overwrite'))

    actions.append(btnCancel, btnOverwrite)
    dialog.append(header, diffContainer, actions)
  }

  _showConflictInlineError(state, message) {
    const existing = state.dialog.querySelector('.conflict-dialog-error')
    if (existing) { existing.textContent = message; return }
    const errorEl = document.createElement('div')
    errorEl.className = 'conflict-dialog-error'
    errorEl.textContent = message
    state.dialog.appendChild(errorEl)
  }

  _createConflictOverlay() {
    this._closeConflictOverlay()
    const overlay = document.createElement('div')
    overlay.className = 'conflict-dialog-overlay'
    const dialog = document.createElement('div')
    dialog.className = 'conflict-dialog'
    overlay.appendChild(dialog)
    document.body.appendChild(overlay)
    const state = {
      overlay,
      dialog,
      release: null,
      onOverlayClick: null,
      diffEditors: [],
      diffScrollCleanups: [],
      settled: false,
      resolve: null,
      tab: null,
    }
    this._conflict = state
    return state
  }

  _createConflictCloseButton(state) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'conflict-dialog-close'
    btn.title = 'Отмена'
    btn.setAttribute('aria-label', 'Отмена')
    btn.textContent = '×'
    btn.addEventListener('click', () => this._dismissConflict(state))
    return btn
  }

  _dismissConflict(state) {
    if (this._conflict !== state || state.settled) return
    this._settleConflict(state, 'cancel')
  }

  _registerConflictModal(state, { onDismiss, initialFocus }) {
    state.onOverlayClick = (e) => {
      if (e.target === state.overlay) onDismiss()
    }
    state.overlay.addEventListener('click', state.onOverlayClick)
    state.release = registerModal(state.overlay, state.dialog, {
      onClose: () => onDismiss(),
      initialFocus,
    })
    if (initialFocus?.focus) {
      try { initialFocus.focus() } catch { /* detached */ }
    }
  }

  _disposeConflictOverlay(state) {
    if (!state) return
    if (state.onOverlayClick) {
      state.overlay.removeEventListener('click', state.onOverlayClick)
      state.onOverlayClick = null
    }
    state.release?.()
    state.release = null
    for (const fn of state.diffScrollCleanups) {
      try { fn() } catch { /* already cleaned */ }
    }
    state.diffScrollCleanups = []
    for (const ed of state.diffEditors) {
      try { ed.destroy() } catch { /* already destroyed */ }
    }
    state.diffEditors = []
    state.overlay.remove()
    if (this._conflict === state) this._conflict = null
  }

  _settleConflict(state, decision) {
    if (!state || this._conflict !== state || state.settled) return
    state.settled = true
    const resolve = state.resolve
    state.resolve = null
    this._disposeConflictOverlay(state)
    if (resolve) resolve(decision === 'overwrite' ? 'overwrite' : 'cancel')
    this._focusActiveEditor()
  }

  _syncDiffScroll(editorA, editorB) {
    const scrollerA = editorA.scrollDOM
    const scrollerB = editorB.scrollDOM
    if (!scrollerA || !scrollerB) return

    let lastSetA = -1
    let lastSetB = -1
    let rafId = null

    const doSync = () => {
      rafId = null

      const posA = scrollerA.scrollTop
      const posB = scrollerB.scrollTop

      const maxA = scrollerA.scrollHeight - scrollerA.clientHeight
      const maxB = scrollerB.scrollHeight - scrollerB.clientHeight
      if (maxA <= 0 || maxB <= 0) return

      const userScrolledA = posA !== lastSetA
      const userScrolledB = posB !== lastSetB
      if (!userScrolledA && !userScrolledB) return

      const ratioA = posA / maxA
      const ratioB = posB / maxB

      if (userScrolledA) {
        const target = Math.round(ratioA * maxB)
        scrollerB.scrollTop = Math.max(0, Math.min(target, maxB))
        lastSetB = scrollerB.scrollTop
      } else {
        const target = Math.round(ratioB * maxA)
        scrollerA.scrollTop = Math.max(0, Math.min(target, maxA))
        lastSetA = scrollerA.scrollTop
      }

      lastSetA = scrollerA.scrollTop
      lastSetB = scrollerB.scrollTop
    }

    const onScroll = () => {
      if (rafId === null) {
        rafId = requestAnimationFrame(doSync)
      }
    }

    scrollerA.addEventListener('scroll', onScroll, { passive: true })
    scrollerB.addEventListener('scroll', onScroll, { passive: true })

    if (this._conflict) {
      this._conflict.diffScrollCleanups.push(
        () => {
          scrollerA.removeEventListener('scroll', onScroll)
          scrollerB.removeEventListener('scroll', onScroll)
          if (rafId !== null) cancelAnimationFrame(rafId)
        }
      )
    }
  }

  _closeConflictOverlay() {
    const state = this._conflict
    if (!state) {
      this._focusActiveEditor()
      return
    }
    if (state.settled) return
    state.settled = true
    const resolve = state.resolve
    state.resolve = null
    this._disposeConflictOverlay(state)
    if (resolve) resolve('cancel')
    this._focusActiveEditor()
  }

  // — Diff gutter —

  /** Путь файла относительно корня git-репозитория в git-формате (всегда с `/`). */
  _gitRelPath(rootPath, filePath) {
    const paths = this._paths.current()
    if (!rootPath || !paths.isInside(rootPath, filePath)) return filePath
    return paths.relative(rootPath, filePath).replace(/\\/g, '/')
  }

  _setupGitStatusSubscription() {
    if (!this._bus) return

    this._diffUnsubscribe = this._bus.on('git.status-updated', ({ rootPath, fileStatuses }) => {
      const filePath = this._activeFilePath
      if (!filePath) return

      const relPath = this._gitRelPath(rootPath, filePath)

      if (fileStatuses[relPath]) {
        this._fetchAndApplyDiff(filePath)
      } else {
        this._clearDiffGutter()
      }
    })
  }

  _setupFileTreeSubscription() {
    if (!this._bus) return

    this._rootChangeUnsub = this._bus.on('filetree.rootChanged', () => {
      this._closeAllTabs()
    })
  }

  async _fetchAndApplyDiff(filePath) {
    if (!filePath) return
    const rootPath = this._store?.get('git.rootPath')
    if (!rootPath) return

    const tab = this._tabs.get(filePath)
    if (!tab?.view) return

    const relPath = this._gitRelPath(rootPath, filePath)

    const diffStr = await this._api.gitGetDiff(rootPath, relPath, { compareTo: 'head' }, this._store?.get('git.ctx') || null)

    // Проверить, что файл всё ещё актуален после async операции
    if (this._activeFilePath !== filePath || !this._tabs.has(filePath)) return

    if (!diffStr || typeof diffStr !== 'string') {
      this._clearDiffGutter()
      return
    }

    const diffData = this._parseDiffForGutter(diffStr)

    const freshTab = this._tabs.get(filePath)
    if (!freshTab?.view) return
    freshTab.view.dispatch({
      effects: setDiffData.of(diffData)
    })
  }

  _parseDiffForGutter(diffStr) {
    const lines = diffStr.split('\n')
    const result = []
    let newLineNum = 0
    const hunkLines = []

    const flushHunk = () => {
      let i = 0
      while (i < hunkLines.length) {
        const line = hunkLines[i]
        if (line.type === 'add') {
          const hasNeighborDel = hunkLines.slice(Math.max(0, i - 2), i + 3).some(l => l.type === 'del')
          result.push({ line: line.lineNum, type: hasNeighborDel ? 'modified' : 'added' })
        } else if (line.type === 'del') {
          // Mark once per contiguous deletion run, anchored on the surviving
          // line right after it. Skip when an adjacent 'add' already covers
          // the spot with a 'modified' marker (replace, not pure deletion).
          const isRunStart = i === 0 || hunkLines[i - 1].type !== 'del'
          const hasNeighborAdd = hunkLines.slice(Math.max(0, i - 2), i + 3).some(l => l.type === 'add')
          if (isRunStart && !hasNeighborAdd) {
            result.push({ line: line.lineNum, type: 'deleted' })
          }
        }
        i++
      }
      hunkLines.length = 0
    }

    for (const line of lines) {
      if (line.startsWith('@@')) {
        flushHunk()
        const match = line.match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/)
        if (match) {
          newLineNum = parseInt(match[1], 10)
        }
        continue
      }
      if (line.startsWith('+++') || line.startsWith('---')) continue
      if (line.startsWith('+')) {
        hunkLines.push({ type: 'add', lineNum: newLineNum })
        newLineNum++
      } else if (line.startsWith('-')) {
        hunkLines.push({ type: 'del', lineNum: newLineNum })
      } else {
        hunkLines.push({ type: 'ctx', lineNum: newLineNum })
        newLineNum++
      }
    }
    flushHunk()

    return result
  }

  _clearDiffGutter() {
    const filePath = this._activeFilePath
    if (!filePath) return
    const tab = this._tabs.get(filePath)
    if (!tab?.view) return
    tab.view.dispatch({ effects: setDiffData.of([]) })
  }

  // — Context menu —

  _showTabContextMenu(filePath, x, y) {
    const keys = [...this._tabs.keys()]
    const index = keys.indexOf(filePath)
    if (index < 0) return
    const total = keys.length

    this._contextMenu.show([
      { label: 'Закрыть все', action: () => this._closeAllTabs() },
      { label: 'Закрыть все кроме этой', action: () => this._closeAllExcept(filePath), disabled: total <= 1 },
      { separator: true },
      { label: 'Закрыть все слева', action: () => this._closeLeftOf(filePath), disabled: index === 0 },
      { label: 'Закрыть все справа', action: () => this._closeRightOf(filePath), disabled: index === total - 1 }
    ], x, y)
  }

  /** Снимок целей группы в текущем порядке; опорный путь должен существовать. */
  _groupPaths(kind, anchorPath) {
    const keys = [...this._tabs.keys()]
    if (keys.length === 0) return { paths: [], expectedKeys: keys }
    if (kind === 'all') return { paths: keys, expectedKeys: keys }
    if (kind === 'except') {
      if (!this._tabs.has(anchorPath)) return { paths: [], expectedKeys: keys }
      return { paths: keys.filter(k => k !== anchorPath), expectedKeys: keys }
    }
    const index = keys.indexOf(anchorPath)
    if (index < 0) return { paths: [], expectedKeys: keys }
    if (kind === 'left') return { paths: keys.slice(0, index), expectedKeys: keys }
    if (kind === 'right') return { paths: keys.slice(index + 1), expectedKeys: keys }
    return { paths: [], expectedKeys: keys }
  }

  async _closeGroup(kind, anchorPath = null) {
    const owner = this._ownerTab
    if (!owner) return false
    const { paths, expectedKeys } = this._groupPaths(kind, anchorPath)
    if (paths.length === 0) return false
    const entries = paths.map(filePath => ({ owner, filePath, tab: this._tabs.get(filePath) })).filter(e => e.tab)
    if (entries.length === 0) return false
    const snapshots = this.createCloseSnapshots(entries, {
      getOwnerLabel: () => this._ownerLabel(owner),
      isOwnerAlive: () => true,
    })
    const compositionCurrent = () => {
      const now = [...this._tabs.keys()]
      return now.length === expectedKeys.length && now.every((key, i) => key === expectedKeys[i])
    }
    const result = await this.prepareCloseSnapshots(snapshots, { compositionCurrent })
    if (!result.ok) return false
    if (!compositionCurrent()) return false
    return this.finalizeCloseSnapshots(snapshots)
  }

  _ownerLabel(owner) {
    if (!owner) return ''
    if (owner.ssh) return owner.ssh.label || owner.folderName || 'SSH'
    return 'Локальный терминал'
  }

  _closeAllTabs() {
    return this._closeGroup('all')
  }

  _closeAllExcept(keepPath) {
    return this._closeGroup('except', keepPath)
  }

  _closeLeftOf(filePath) {
    return this._closeGroup('left', filePath)
  }

  _closeRightOf(filePath) {
    return this._closeGroup('right', filePath)
  }

  async _requestGroupCloseDecision({ dirty, snapshots }) {
    if (!this._confirmDialog) return 'cancel'
    const paths = this._paths.current()
    const counts = new Map()
    for (const s of dirty) {
      const name = paths.basename(s.filePath)
      counts.set(name, (counts.get(name) || 0) + 1)
    }
    const details = dirty.map(s => {
      const name = paths.basename(s.filePath)
      const ownerLabel = s.ownerLabel || this._ownerLabel(s.owner)
      return counts.get(name) > 1
        ? `${name} — ${ownerLabel}: ${s.filePath}`
        : name
    })
    const message = `Есть несохранённые изменения в файлах: ${dirty.length}.`
    const chosen = await this._confirmDialog.openActions({
      title: 'Закрыть изменённые файлы?',
      message,
      details,
      cancelId: 'cancel',
      actions: [
        { id: 'save', label: 'Сохранить все', variant: 'primary' },
        { id: 'discard', label: 'Закрыть без сохранения', variant: 'danger' },
        { id: 'cancel', label: 'Отмена', variant: 'default', cancel: true },
      ],
    })
    return chosen || 'cancel'
  }

  _handleReorder(fromIndex, toIndex) {
    const keys = [...this._tabs.keys()]
    const fromPath = keys[fromIndex]

    keys.splice(fromIndex, 1)
    keys.splice(toIndex, 0, fromPath)

    // Rebuild Map in new order
    const newMap = new Map()
    for (const key of keys) {
      newMap.set(key, this._tabs.get(key))
    }
    this._tabs = newMap
  }

  destroy() {
    if (this._diffUnsubscribe) {
      this._diffUnsubscribe()
      this._diffUnsubscribe = null
    }
    if (this._rootChangeUnsub) {
      this._rootChangeUnsub()
      this._rootChangeUnsub = null
    }

    for (const [, tab] of this._tabs) {
      tab.view.destroy()
      tab.element.remove()
    }
    this._tabs.clear()
    this._activeFilePath = null
    this._ownerTab = null

    this._draggable.destroy()
    this._contextMenu.destroy()
    this._cleanupController?.abort()
    this._cleanupController = null

    if (this._conflict) {
      this._closeConflictOverlay()
    }

    this._panelEl = null
    this._resizeHandleEl = null
    this._tabBarEl = null
    this._bodyEl = null
    this._btnOpenExternal = null
    this._btnClose = null
    this._btnSendFloat = null
    this._btnSync = null
    this._statusFile = null
    this._statusPos = null
    this._statusModified = null
    this._btnWordWrap = null
    this._bus = null
    this._api = null
    this._getActiveCwd = null
    this._store = null
  }

  _setupListeners() {
    const signal = this._cleanupController.signal
    this._btnWordWrap = this._panelEl.querySelector('#btn-word-wrap')
    this._btnWordWrap.addEventListener('click', () => {
      const on = this.toggleWordWrap()
      this._btnWordWrap.classList.toggle('active', on)
    }, { signal })
    this._btnOpenExternal.addEventListener('click', () => this._openExternal(), { signal })
    this._btnClose.addEventListener('click', () => this.hide(), { signal })
    this._btnSendFloat.addEventListener('click', () => this._sendLinesToTerminal(), { signal })
    this._btnSync.addEventListener('click', () => this._onSyncButtonClick(), { signal })
  }
}
