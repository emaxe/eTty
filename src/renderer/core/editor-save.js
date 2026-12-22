/**
 * Сохранение документа редактора с явным FS-контекстом владельца.
 * Не зависит от DOM/CodeMirror — EditorPanel передаёт сюда снимок цели, а тесты
 * проверяют ту же логику без Electron.
 */

export function resolveOwnerFsContext(owner) {
  if (!owner) return null
  if (!owner.ssh) return { kind: 'local' }
  if (owner._sshFsAvailable === true && owner.pid != null) {
    return { kind: 'ssh', sessionId: owner.pid }
  }
  return null
}

export function contextKey(ctx) {
  if (!ctx) return null
  if (ctx.kind === 'local') return 'local'
  if (ctx.kind === 'ssh' && ctx.sessionId != null) return `ssh:${ctx.sessionId}`
  return null
}

export function sameContext(a, b) {
  const ka = contextKey(a)
  return ka !== null && ka === contextKey(b)
}

/**
 * Синхронно фиксирует текстовую версию, doc и контекст до первого await.
 * @param {object} opts
 */
export function buildSaveTarget({ owner, tab, filePath, getText, getDoc, isOwned, isActive = () => false, resolveContext = resolveOwnerFsContext }) {
  return {
    owner,
    tab,
    filePath,
    ctx: resolveContext(owner),
    getText,
    getDoc,
    isOwned,
    isActive,
    isContextValid() {
      return sameContext(resolveContext(owner), this.ctx)
    },
    isValid() {
      return this.isOwned() && this.isContextValid()
    }
  }
}

export class DocumentSaveController {
  constructor({ api }) {
    this._api = api
    this._locks = new WeakSet()
  }

  isSaving(tab) {
    return !!tab && this._locks.has(tab)
  }

  /**
   * @param {ReturnType<typeof buildSaveTarget>} target
   * @param {object} [handlers]
   * @param {(info: object) => Promise<'overwrite'|'cancel'>} [handlers.requestConflict]
   * @param {(message: string, detail?: object) => void} [handlers.onError]
   * @param {(tab: object, info: object) => void} [handlers.onStateChange]
   * @param {(info: object) => void} [handlers.onSaved]
   * @returns {Promise<boolean>} true — записана нужная версия и текущий документ чист
   */
  async save(target, handlers = {}) {
    if (!target || !target.tab || !target.ctx) {
      handlers.onError?.('Нет готового подключения файловой системы для сохранения', { code: 'ctx-unavailable' })
      return false
    }
    const tab = target.tab
    if (this._locks.has(tab)) return false
    if (!target.isValid()) {
      handlers.onError?.('Файл больше недоступен для сохранения', { code: 'target-invalid' })
      return false
    }

    // Снимок до первого await: дальнейшие проверки идут относительно именно этой версии.
    const content = target.getText()
    const doc = target.getDoc()
    const originalMtime = tab.originalMtime || 0
    const baseUncertain = tab.baseUncertain === true
    const recoveredDraft = tab.recoveredDraft === true
    const baseContent = tab.originalContent
    const ctx = target.ctx
    const sameSnapshot = () => target.isValid() && target.getDoc() === doc && target.getText() === content

    this._locks.add(tab)
    try {
      let stat
      try {
        stat = await this._api.fsStatFile(target.filePath, ctx)
      } catch (e) {
        if (target.isValid()) handlers.onError?.('Не удалось проверить файл перед сохранением', { error: e?.message })
        return false
      }
      if (!target.isValid()) return false
      if (!stat || stat.success === false) {
        handlers.onError?.(stat?.error ? `Не удалось проверить файл перед сохранением: ${stat.error}` : 'Не удалось проверить файл перед сохранением', { code: 'stat-failed' })
        return false
      }
      // Правка во время stat — не записываем устаревший снимок.
      if (!sameSnapshot()) return false

      const diskMtime = stat.mtimeMs
      let diskContent=null
      if(recoveredDraft){
        let read
        try{read=await this._api.fsReadFile(target.filePath,ctx)}catch{}
        if(!read?.success||typeof read.content!=='string'||!sameSnapshot())return false
        diskContent=read.content
      }
      if (baseUncertain || Number(diskMtime) !== Number(originalMtime) || recoveredDraft&&diskContent.replace(/\r\n?/g,'\n')!==baseContent) {
        const approved = await this._resolveConflict(target, { content, doc, shownMtime: diskMtime, diskContent, recoveredDraft, ctx, handlers })
        if (!approved) return false
      }

      if (!sameSnapshot()) return false

      let writeResult
      try {
        writeResult = await this._api.fsWriteFile(target.filePath, content, ctx)
      } catch (e) {
        if (target.isValid()) handlers.onError?.(`Не удалось сохранить файл: ${e?.message || e}`, { error: e?.message })
        return false
      }
      if (!writeResult || writeResult.success === false) {
        if (target.isValid()) handlers.onError?.(writeResult?.error ? `Не удалось сохранить файл: ${writeResult.error}` : 'Не удалось сохранить файл', { code: 'write-failed' })
        return false
      }

      // Запись могла пройти, даже если владелец/вкладка уже отсоединены. Если сама вкладка
      // больше не принадлежит владельцу — не трогаем ни её, ни UI.
      if (!target.isOwned()) return false

      let postStat = null
      let postOk = false
      if (target.isValid()) {
        try {
          postStat = await this._api.fsStatFile(target.filePath, ctx)
          postOk = !!(postStat && postStat.success !== false)
        } catch {
          postOk = false
        }
      }

      if (!target.isOwned()) return false

      if (!postOk || !target.isContextValid()) {
        tab.originalContent = content
        tab.originalMtime = null
        tab.baseUncertain = true
        tab.modified = target.getText() !== content
        handlers.onStateChange?.(tab, { writtenContent: content, clean: !tab.modified, baseUncertain: true })
        handlers.onError?.('Файл записан, не удалось проверить состояние. Проверьте файл на диске перед повторным сохранением', { code: 'post-stat-failed', written: true })
        return false
      }

      tab.originalContent = content
      tab.originalMtime = postStat.mtimeMs
      tab.baseUncertain = false
      const currentText = target.getText()
      const clean = currentText === content
      tab.modified = !clean
      handlers.onStateChange?.(tab, { writtenContent: content, clean, baseUncertain: false })
      if (clean && target.isValid()) {
        tab.recoveredDraft=false
        handlers.onSaved?.({ filePath: target.filePath, owner: target.owner, ctx })
        return true
      }
      return false
    } finally {
      this._locks.delete(tab)
    }
  }

  async _resolveConflict(target, { content, doc, shownMtime, diskContent=null, recoveredDraft=false, ctx, handlers }) {
    let mtime = shownMtime
    for (;;) {
      if (!target.isValid() || target.getDoc() !== doc || target.getText() !== content) return false
      if (typeof handlers.requestConflict !== 'function') return false
      const decision = await handlers.requestConflict({
        filePath: target.filePath,
        diskMtime: mtime,
        pendingContent: content,
        ctx,
        target,
      })
      if (decision !== 'overwrite') return false
      if (!target.isValid() || target.getDoc() !== doc || target.getText() !== content) return false

      let check
      try {
        check = await this._api.fsStatFile(target.filePath, ctx)
      } catch (e) {
        if (target.isValid()) handlers.onError?.(`Не удалось проверить файл: ${e?.message || e}`, { error: e?.message })
        return false
      }
      if (!target.isValid() || target.getDoc() !== doc || target.getText() !== content) return false
      if (!check || check.success === false) {
        handlers.onError?.(check?.error ? `Не удалось проверить файл: ${check.error}` : 'Не удалось проверить файл', { code: 'conflict-stat-failed' })
        return false
      }
      let changed=false
      if(recoveredDraft){
        let read
        try{read=await this._api.fsReadFile(target.filePath,ctx)}catch{}
        if(!read?.success||typeof read.content!=='string'||!target.isValid()||target.getDoc()!==doc||target.getText()!==content)return false
        changed=read.content!==diskContent;diskContent=read.content
      }
      if (Number(check.mtimeMs) === Number(mtime)&&!changed) return true
      // Диск снова изменился — показываем актуальную версию и запрашиваем новое решение.
      mtime = check.mtimeMs
    }
  }
}
