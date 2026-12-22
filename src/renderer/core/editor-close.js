/**
 * Групповое закрытие документов: снимок версий, одно решение на группу,
 * последовательное сохранение и повторная проверка перед удалением.
 */

export function createCloseSnapshot({
  owner,
  ownerLabel = '',
  filePath,
  tab,
  getText,
  getDoc,
  isOwned,
  isOwnerAlive = () => true,
  isSaving = () => false,
  resourceKey = `${filePath}`
}) {
  return {
    owner,
    ownerLabel,
    filePath,
    tab,
    doc: getDoc(),
    content: getText(),
    modified: !!tab.modified,
    resourceKey,
    isCurrent() {
      return isOwnerAlive()
        && isOwned()
        && !isSaving()
        && getDoc() === this.doc
        && getText() === this.content
    }
  }
}

export class CloseGroupController {
  constructor({ saveTarget, requestDecision, reportError }) {
    this._saveTarget = saveTarget
    this._requestDecision = requestDecision
    this._reportError = reportError
    this._busy = false
  }

  get busy() { return this._busy }

  /**
   * @param {Array} snapshots
   * @param {{ compositionCurrent?: () => boolean }} [opts]
   * @returns {Promise<{ok: boolean, action?: 'none'|'save'|'discard', reason?: string, message?: string}>}
   */
  async prepare(snapshots, opts = {}) {
    if (this._busy) return { ok: false, reason: 'busy' }
    this._busy = true
    try {
      return await this._prepare(snapshots, opts)
    } finally {
      this._busy = false
    }
  }

  async _prepare(snapshots, { compositionCurrent = () => true } = {}) {
    if (!Array.isArray(snapshots) || snapshots.length === 0) return { ok: false, reason: 'empty' }
    const allCurrent = () => snapshots.every(s => s.isCurrent()) && compositionCurrent()
    if (!allCurrent()) return { ok: false, reason: 'stale' }

    const dirty = snapshots.filter(s => s.modified)
    if (dirty.length === 0) return { ok: true, action: 'none' }

    if (typeof this._requestDecision !== 'function') return { ok: false, reason: 'no-dialog' }
    const decision = await this._requestDecision({ snapshots, dirty })
    if (decision === 'cancel' || decision == null) return { ok: false, reason: 'cancel' }

    if (decision === 'discard') {
      if (!allCurrent()) return { ok: false, reason: 'stale' }
      return { ok: true, action: 'discard' }
    }
    if (decision !== 'save') return { ok: false, reason: 'cancel' }

    // Два буфера одного ресурса с разными изменениями не должны молча перезаписывать друг друга.
    const byResource = new Map()
    for (const s of dirty) {
      const list = byResource.get(s.resourceKey) || []
      list.push(s)
      byResource.set(s.resourceKey, list)
    }
    for (const list of byResource.values()) {
      if (list.length < 2) continue
      const texts = new Set(list.map(s => s.content))
      if (texts.size < 2) continue
      const owners = list.map(s => s.ownerLabel || s.filePath).join(', ')
      const message = `Один файл открыт в нескольких буферах с разными изменениями (${owners}). Сохраните их по одному.`
      this._reportError?.(message)
      return { ok: false, reason: 'resource-conflict', message }
    }

    for (const s of dirty) {
      if (!s.isCurrent() || !compositionCurrent()) return { ok: false, reason: 'stale' }
      let saved = false
      try {
        saved = await this._saveTarget(s)
      } catch {
        saved = false
      }
      if (saved !== true) return { ok: false, reason: 'save-failed' }
    }

    // Включая изначально чистые документы: за время сохранения их могли изменить или закрыть.
    if (!allCurrent()) return { ok: false, reason: 'stale' }
    return { ok: true, action: 'save' }
  }
}
