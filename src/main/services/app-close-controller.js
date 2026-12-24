/**
 * Единая координация закрытия окна и выхода приложения.
 * Состояния: свободно → решение ожидается → разрешено повторное штатное закрытие.
 * Содержимое документов сохраняется renderer-подготовкой до merge/export/saveTabState;
 * teardown (PTY/watchers/masters) выполняется не более одного раза и только после согласия.
 * Каждый запрос подготовки имеет числовой id: отменённый запрос не может позже
 * заблокировать renderer, а release старого запроса не снимает блокировку нового.
 */

const requestIdLiteral = requestId => {
  const id = Number(requestId)
  if (!Number.isInteger(id) || id <= 0) throw new Error('Некорректный идентификатор запроса закрытия')
  return String(id)
}

export const EXPORT_TAB_STATE_EXPRESSION = 'window.__exportTabState ? window.__exportTabState() : []'

export function prepareWindowCloseExpression(requestId) {
  const id = requestIdLiteral(requestId)
  return `window.__prepareWindowClose ? window.__prepareWindowClose(${id}) : null`
}

export function releaseWindowCloseExpression(requestId) {
  if (requestId == null) return 'window.__releaseWindowClose ? window.__releaseWindowClose() : null'
  const id = requestIdLiteral(requestId)
  return `window.__releaseWindowClose ? window.__releaseWindowClose(${id}) : null`
}

export function cancelWindowCloseExpression(requestId) {
  const id = requestIdLiteral(requestId)
  return `window.__cancelWindowClose ? window.__cancelWindowClose(${id}) : null`
}

export class AppCloseController {
  constructor({
    getWindow,
    app,
    dialog,
    log,
    saveState,
    teardown,
  }) {
    this._getWindow = getWindow
    this._app = app
    this._dialog = dialog
    this._log = log
    this._saveState = saveState
    this._teardown = teardown

    this._state = 'idle' // idle | preparing | granted
    this._intent = null
    this._requestSeq = 0
    this._activeRequestId = null
    this._acceptedRendererRequestId = null
    this._finalCloseEvent = null
    this._grantedRequestId = null
    this._allowClose = false
    this._allowQuit = false
    this._stateSaved = false
    this._teardownDone = false
    this._quitInProgress = false
    this._relaunchRequested = false
    this._relaunchScheduled = false
  }

  get state() { return this._state }
  get relaunchRequested() { return this._relaunchRequested }
  get grantedRequestId() { return this._grantedRequestId === this._acceptedRendererRequestId ? this._grantedRequestId : null }
  get activeRequestId() { return this._activeRequestId }

  /** Событие window.on('close'). */
  requestWindowClose(event, windowArg) {
    if (this._allowClose) {
      // Electron's native window close may finish asynchronously. Only an actual
      // veto is a rollback; being alive at the next tick alone is not a veto.
      this._finalCloseEvent=event
      setImmediate(() => {
        const win = windowArg || this._getWindow()
        if(this._allowClose&&win&&!win.isDestroyed?.()&&this._closeWasVetoed(event))this._rollbackGrantedClose(win)
      })
      return false
    }
    event?.preventDefault?.()
    if (this._state === 'preparing') return true
    if (this._state === 'granted') return true
    void this._run('window', windowArg || this._getWindow())
    return true
  }

  /** Событие app.on('before-quit'). */
  requestBeforeQuit(event) {
    if (this._allowQuit) return false
    if (this._quitInProgress) {
      event?.preventDefault?.()
      return true
    }
    if (this._allowClose) return false
    event?.preventDefault?.()
    if (this._state === 'preparing') return true
    if (this._state === 'granted') return true
    void this._run('app', this._getWindow())
    return true
  }

  /** Событие window-all-closed: штатное завершение после закрытых окон. */
  requestQuit() {
    void this._finishQuit()
  }

  async _finishQuit() {
    if (this._quitInProgress) return
    this._quitInProgress = true
    try { await this._teardownOnce() } catch (err) {
      this._log?.error?.('app-close: teardown failed', err?.message)
    }
    this._allowQuit = true
    this._app.quit()
  }

  /** Перезапуск после импорта/отката настроек: намерение идёт через общий путь выхода. */
  requestRelaunch() {
    this._relaunchRequested = true
    if (this._state === 'preparing') return
    if (this._allowQuit || this._allowClose) {
      // Уже согласованный выход запланирует relaunch в _run; повторный quit не нужен.
      return
    }
    this._app.quit()
  }

  async _run(intent, window) {
    if (this._state === 'preparing') return
    this._state = 'preparing'
    this._intent = intent
    const requestId = ++this._requestSeq
    this._activeRequestId = requestId
    this._acceptedRendererRequestId = null
    this._finalCloseEvent = null

    const allowed = await this._requestRendererPermission(window, requestId)
    if (this._activeRequestId !== requestId) {
      if (allowed === true) this._releaseRenderer(window, requestId)
      return
    }
    if (!allowed) {
      this._cancelPreparation(window, { releaseRenderer: false, requestId })
      return
    }

    if (!this._stateSaved) {
      try {
        // Не обращаемся к уничтоженному/упавшему webContents; при недоступном renderer
        // пользователь уже сделал явный выбор «Выйти с потерей изменений».
        const canSave = !!window && !window.isDestroyed?.() && this._isRendererUsable(window)
        if (canSave) await this._saveState?.(window)
        this._stateSaved = true
      } catch (err) {
        this._log?.error?.('app-close: failed to save state', err?.message)
        this._dialog?.showError?.('Закрытие eTty', `Не удалось сохранить состояние вкладок: ${err?.message || err}`)
        this._cancelPreparation(window, { releaseRenderer: true, requestId })
        return
      }
    }

    this._state = 'granted'
    this._allowClose = true
    this._grantedRequestId = requestId

    if (this._relaunchRequested && !this._relaunchScheduled) {
      this._relaunchScheduled = true
      this._app.relaunch()
    }

    if (intent === 'app') {
      await this._finishQuit()
      return
    }

    if (window && !window.isDestroyed?.()) {
      window.close()
      await new Promise(resolve => setImmediate(resolve))
      if(!window.isDestroyed?.()&&(!this._finalCloseEvent||this._closeWasVetoed(this._finalCloseEvent)))this._rollbackGrantedClose(window)
    } else {
      await this._finishQuit()
    }
  }

  _closeWasVetoed(event){return !!(event?.defaultPrevented||event?.prevented)}

  _rollbackGrantedClose(window) {
    if (!this._allowClose) return
    const requestId = this._grantedRequestId
    this._allowClose = false
    this._state = 'idle'
    this._stateSaved = false
    this._quitInProgress = false
    this._allowQuit = false
    this._grantedRequestId = null
    this._finalCloseEvent = null
    if (this._activeRequestId === requestId) this._activeRequestId = null
    this._cancelRenderer(window, requestId)
    this._releaseRenderer(window, requestId)
  }

  _cancelPreparation(window, { releaseRenderer = false, requestId = this._activeRequestId } = {}) {
    if (this._activeRequestId === requestId) this._activeRequestId = null
    this._state = 'idle'
    this._intent = null
    this._allowClose = false
    this._grantedRequestId = null
    if (this._relaunchRequested && !this._relaunchScheduled) this._relaunchRequested = false
    if (requestId != null) {
      // Инвалидируем запрос в renderer (best-effort, не ждём зависший renderer).
      this._cancelRenderer(window, requestId)
      if (releaseRenderer) this._releaseRenderer(window, requestId)
    }
  }

  async _requestRendererPermission(window, requestId) {
    if (!window || window.isDestroyed?.()) {
      // Окна нет — защищать нечего, это не «недоступный renderer».
      return true
    }
    if (!this._isRendererUsable(window)) {
      return this._askUnavailable(window)
    }
    const wc = window.webContents

    let onUnavailable = null
    const unavailable = new Promise(resolve => {
      onUnavailable = () => resolve({ unavailable: true })
      wc.once?.('render-process-gone', onUnavailable)
      wc.once?.('unresponsive', onUnavailable)
    })

    let tracked
    try {
      const promise = wc.executeJavaScript(prepareWindowCloseExpression(requestId))
      tracked = Promise.resolve(promise).then(
        result => ({ result }),
        error => ({ error }),
      )
    } catch (error) {
      tracked = Promise.resolve({ error })
    }

    // Поздний ответ отменённого/заменённого запроса может успеть заблокировать renderer
    // уже после отмены в main — снимаем блокировку именно этого requestId.
    tracked.then((outcome) => {
      if (outcome?.result === true && this._activeRequestId !== requestId) {
        this._releaseRenderer(window, requestId)
      }
    }).catch(() => {})

    try {
      const outcome = await Promise.race([tracked, unavailable])
      if (outcome?.unavailable) return this._askUnavailable(window)
      if (outcome?.error) {
        const err = outcome.error
        this._log?.error?.('app-close: renderer preparation failed', err?.message)
        if (this._isUnavailable(window)) return this._askUnavailable(window)
        this._dialog?.showError?.('Закрытие eTty', `Не удалось подготовить закрытие: ${err?.message || err}`)
        return false
      }
      if (this._activeRequestId !== requestId) {
        if (outcome?.result === true) this._releaseRenderer(window, requestId)
        return false
      }
      if(outcome?.result===true)this._acceptedRendererRequestId=requestId
      return outcome?.result === true
    } finally {
      if (onUnavailable) {
        wc.removeListener?.('render-process-gone', onUnavailable)
        wc.removeListener?.('unresponsive', onUnavailable)
      }
    }
  }

  _isRendererUsable(window) {
    if (!window) return false
    const wc = window.webContents
    return !!wc && !wc.isDestroyed?.() && !wc.isCrashed?.() && !wc.isLoading?.()
  }

  _isUnavailable(window) {
    if (!window || window.isDestroyed?.()) return false
    return !this._isRendererUsable(window)
  }

  _askUnavailable(window) {
    const discard = this._dialog?.chooseQuitWithoutSaving?.(window)
    return discard === true
  }

  _sendRendererScript(window, expression) {
    if (!window || window.isDestroyed?.()) return
    const wc = window.webContents
    if (!wc || wc.isDestroyed?.() || wc.isCrashed?.()) return
    try {
      const result = wc.executeJavaScript(expression)
      result?.catch?.(() => {})
    } catch {
      // renderer мог уже завершиться — блокировка снимется вместе с ним
    }
  }

  _releaseRenderer(window, requestId) {
    this._sendRendererScript(window, releaseWindowCloseExpression(requestId))
  }

  _cancelRenderer(window, requestId) {
    if (requestId == null) return
    this._sendRendererScript(window, cancelWindowCloseExpression(requestId))
  }

  _teardownOnce() {
    if (this._teardownDone) return
    this._teardownDone = true
    return this._teardown?.()
  }
}
