/**
 * Идентификация запросов подготовки выхода и владение блокировкой renderer.
 * Отменённый или заменённый запрос не может выдать блокировку позже, а release
 * от старого запроса не снимает блокировку нового.
 */
export class WindowCloseGate {
  constructor() {
    this._seq = 0
    this._currentId = null
    this._preparingId = null
    this._lockedBy = null
    this._canceled = new Set()
  }

  get locked() { return this._lockedBy !== null }
  get preparing() { return this._preparingId !== null }
  get lockedBy() { return this._lockedBy }

  normalize(requestId) {
    const numeric = Number(requestId)
    if (Number.isInteger(numeric) && numeric > 0) return numeric
    this._seq += 1
    return this._seq
  }

  begin(requestId) {
    const id = this.normalize(requestId)
    if (this._lockedBy !== null) return null
    if (this._preparingId !== null) {
      if (this._preparingId === id) return null
      this._canceled.add(this._preparingId)
    }
    this._canceled.delete(id)
    this._currentId = id
    this._preparingId = id
    return id
  }

  isCurrent(id) {
    return this._currentId === id && !this._canceled.has(id)
  }

  finishPreparing(id) {
    if (this._preparingId === id) this._preparingId = null
  }

  cancel(id) {
    const numeric = Number(id)
    if (!Number.isInteger(numeric)) return false
    this._canceled.add(numeric)
    if (this._currentId === numeric) this._currentId = null
    if (this._preparingId === numeric) this._preparingId = null
    if (this._lockedBy === numeric) {
      this._lockedBy = null
      return true
    }
    return false
  }

  grantLock(id) {
    const numeric = Number(id)
    if (!Number.isInteger(numeric) || !this.isCurrent(numeric) || this._lockedBy !== null) return false
    this._lockedBy = numeric
    if (this._preparingId === numeric) this._preparingId = null
    return true
  }

  releaseLock(id) {
    if (id == null) {
      if (this._lockedBy === null) return false
      this._lockedBy = null
      return true
    }
    const numeric = Number(id)
    if (this._lockedBy !== numeric) return false
    this._lockedBy = null
    return true
  }
}
