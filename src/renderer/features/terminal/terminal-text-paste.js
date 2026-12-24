/**
 * Explicit text paste for a live Windows terminal. A clipboard read belongs
 * to the gesture's exact tab, process and focus lifetime, not the next tab.
 */
export class TerminalTextPaste {
  constructor({ getActiveTab, readText, notify }) {
    Object.assign(this, { _getActiveTab: getActiveTab, _readText: readText, _notify: notify })
    this._binding = null
    this._pending = null
  }

  attach(tab) {
    this.detach()
    const { term, pid } = tab
    const element = term.element
    if (!element || pid == null) return
    const doc = element.ownerDocument
    const binding = { tab, term, pid, element, doc, view: doc.defaultView }
    binding.onFocusOut = event => {
      if (!event.relatedTarget || !element.contains(event.relatedTarget)) this.invalidate()
    }
    binding.onWindowBlur = () => this.invalidate()
    binding.onContextMenu = event => this._handleContextMenu(binding, event)
    this._binding = binding
    element.addEventListener('focusout', binding.onFocusOut)
    // xterm's own contextmenu handler can select a word; check before it runs.
    element.addEventListener('contextmenu', binding.onContextMenu, true)
    binding.view?.addEventListener('blur', binding.onWindowBlur)
  }

  invalidate() {
    this._pending = null
  }

  detach() {
    this.invalidate()
    const binding = this._binding
    if (!binding) return
    binding.element.removeEventListener('focusout', binding.onFocusOut)
    binding.element.removeEventListener('contextmenu', binding.onContextMenu, true)
    binding.view?.removeEventListener('blur', binding.onWindowBlur)
    this._binding = null
  }

  destroy() { this.detach() }

  _current(binding) {
    return this._binding === binding && this._getActiveTab() === binding.tab &&
      binding.tab.term === binding.term && binding.tab.pid === binding.pid
  }

  _focused(binding) {
    return binding.doc.hasFocus() && binding.element.contains(binding.doc.activeElement)
  }

  _handleContextMenu(binding, event) {
    if (
      event.defaultPrevented || event.button !== 2 ||
      (event.pointerType && event.pointerType !== 'mouse') ||
      event.ctrlKey || event.shiftKey || event.altKey || event.metaKey ||
      event.getModifierState?.('AltGraph') || !this._current(binding) ||
      !binding.doc.hasFocus() || binding.term.hasSelection() ||
      binding.term.modes?.mouseTrackingMode !== 'none'
    ) return

    // The click itself is a gesture on this active terminal, not a global menu.
    binding.term.focus()
    if (!this._current(binding) || !this._focused(binding)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    void this.paste()
  }

  async paste() {
    const binding = this._binding
    if (!binding || !this._current(binding) || !this._focused(binding) || this._pending) return
    const request = {}
    this._pending = request
    const stillCurrent = () => this._pending === request && this._current(binding) && this._focused(binding)
    try {
      const text = await this._readText()
      if (stillCurrent() && typeof text === 'string' && text.length) binding.term.paste(text)
    } catch {
      if (stillCurrent()) this._notify?.('Не удалось вставить текст из буфера обмена.', 'error')
    } finally {
      if (this._pending === request) this._pending = null
    }
  }
}
