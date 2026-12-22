import { DRAFT_CONFIG as C, DRAFT_ERRORS } from '../../shared/draft-config.js'

const digest = async value => {
  const bytes = new TextEncoder().encode(value.replace(/\r\n?/g, '\n'))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
}
export const draftDigest = digest
const kindOf = owner => owner?.ssh ? 'ssh' : 'local'
const context = (owner, path) => ({ kind: kindOf(owner), pid: owner?.pid, path })

export class EditorDrafts {
  constructor({ api, now = Date.now, setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => clearTimeout(id), onStatus = () => {} }) {
    this.api = api
    this.now = now
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.onStatus = onStatus
    this.states = new Map()
    this.consent = { local: false, ssh: false }
    this.available = null
  }

  async refresh() {
    const result = await this.api.draftStatus()
    if (result.ok) this.setConsent(result.consent, result.available)
    return result
  }

  setConsent(consent, available = this.available) {
    const old = this.consent
    this.consent = consent
    this.available = available
    for (const s of this.states.values()) {
      if (!this.consent[s.kind]) {
        this.cancel(s)
        s.deadline = null
        s.pending = false
        s.status = ''
        this.onStatus(s.tab)
      } else if (!old[s.kind] || s.status === 'error') {
        if (!s.documentId || s.tab.modified) void this.bind(s)
        if (s.tab.modified) this.change(s.tab)
      }
    }
  }

  register(owner, path, tab) {
    if (!owner || !tab) return
    let s = this.states.get(tab)
    if (!s) {
      s = {
        owner, path, tab, kind: kindOf(owner), documentId: null, id: null,
        revision: 0, generation: 0, timer: null, deadline: null, pending: false,
        flight: null, bindFlight: null, removing: null, status: '', error: null,
        clean: false, closed: false,
      }
      this.states.set(tab, s)
    }
    // Bind at open while the SSH session is still live, but do not allocate
    // a fresh draft merely because a clean, already verified editor is focused.
    if (this.consent[s.kind] && (!s.documentId || tab.modified)) void this.bind(s)
    return s
  }

  async bind(s) {
    if (s.id || !this.consent[s.kind] || s.closed) return s.id
    if (!s.bindFlight) {
      s.bindFlight = (async () => {
        // The main-issued document token survives save/delete of any individual
        // draft revision. No renderer-supplied SSH identity is trusted on renewal.
        const request = s.documentId ? { documentId: s.documentId } : context(s.owner, s.path)
        const result = await this.api.draftBind(request)
        if (result.ok) {
          s.id = result.id
          s.documentId = result.documentId ?? s.documentId
          s.resource = result.resource
          return s.id
        }
        s.error = result.code
        s.status = 'error'
        this.onStatus(s.tab)
        return null
      })().catch(() => {
        s.error = 'io'
        s.status = 'error'
        this.onStatus(s.tab)
        return null
      }).finally(() => { s.bindFlight = null })
    }
    return s.bindFlight
  }

  cancel(s) {
    if (s.timer !== null) this.clearTimer(s.timer)
    s.timer = null
  }

  display(tab) {
    const s = this.states.get(tab)
    if (!s || (!this.consent[s.kind] && !s.id)) return ''
    if (s.status === 'pending') return 'Черновик: ожидает записи'
    if (s.status === 'saved') return 'Черновик сохранён в ' + new Date(s.savedAt).toLocaleTimeString()
    if (s.status === 'error') {
      const savedAt = s.savedAt ? ' · ' + new Date(s.savedAt).toLocaleTimeString() : ''
      return 'Черновик не обновлён: ' + (DRAFT_ERRORS[s.error] || DRAFT_ERRORS.io) + savedAt
    }
    return ''
  }

  change(tab, { immediate = false } = {}) {
    const s = this.states.get(tab)
    if (!s || s.closed || s.applying) return
    const dirty = tab.modified || tab.baseUncertain
    if (!dirty) {
      this.clear(tab)
      return
    }
    if (!this.consent[s.kind]) return
    s.generation++
    s.clean = false
    s.pending = true
    s.status = 'pending'
    s.deadline ??= this.now() + C.maxWaitMs
    this.cancel(s)
    this.onStatus(tab)
    if (!s.flight) this.schedule(s, immediate)
  }

  schedule(s, immediate = false) {
    this.cancel(s)
    const delay = immediate ? 0 : Math.max(0, Math.min(C.debounceMs, (s.deadline ?? this.now()) - this.now()))
    s.timer = this.setTimer(() => {
      s.timer = null
      void this.flush(s)
    }, delay)
  }

  flush(s) {
    if (s.flight) return s.flight
    if (s.closed || !s.pending || !this.consent[s.kind]) return Promise.resolve()
    this.cancel(s)
    s.pending = false
    s.deadline = null
    const generation = s.generation
    // Snapshot the text and base before the first await.
    const text = s.tab.view.state.doc.toString()
    const base = s.tab.originalContent
    const baseMtime = s.tab.originalMtime || null
    const baseUncertain = s.tab.baseUncertain
    s.flight = (async () => {
      // Do not accidentally write a new snapshot through an ID whose old
      // ciphertext is being removed after save. Renew through its document token.
      if (s.removing) await s.removing
      if (s.clean || s.closed || !this.consent[s.kind]) return
      if (!await this.bind(s)) return
      if (s.clean || s.closed || !this.consent[s.kind]) return
      const baseDigest = baseUncertain || typeof base !== 'string' ? null : await digest(base)
      if (s.clean || s.closed || !this.consent[s.kind]) return
      if (new TextEncoder().encode(text).byteLength > C.maxTextBytes) {
        s.status = 'error'
        s.error = 'too-large'
        return
      }
      let result
      try {
        result = await this.api.draftPut({ id: s.id, revision: s.revision, text, baseDigest, baseMtime })
      } catch {
        // Lost IPC acknowledgment: only acknowledge an identical confirmed snapshot.
        const list = await this.api.draftList().catch(() => null)
        const meta = list?.items?.find(x => x.id === s.id)
        const actual = meta?.revision
          ? await this.api.draftOpen({ id: s.id, revision: meta.revision }).catch(() => null)
          : null
        if (actual?.ok && actual.entry.text === text && actual.entry.baseDigest === baseDigest &&
            actual.entry.baseMtime === baseMtime) result = actual
        else throw new Error('draft-ack-lost')
      }
      if (result.ok) {
        s.revision = result.entry.revision
        s.savedAt = result.entry.savedAt
        if (s.generation === generation && !s.clean) {
          s.status = 'saved'
          s.error = null
        }
      } else {
        s.status = 'error'
        s.error = result.code
        if (result.code === 'stale') {
          s.id = null
          s.revision = 0
        }
      }
    })().catch(() => {
      s.status = 'error'
      s.error = 'io'
    }).finally(() => {
      s.flight = null
      this.onStatus(s.tab)
      if (s.clean) void this.remove(s)
      else if (s.pending && !s.closed && this.consent[s.kind]) this.schedule(s)
    })
    return s.flight
  }

  clear(tab) {
    const s = this.states.get(tab)
    if (!s) return
    s.generation++
    s.clean = true
    s.pending = false
    s.deadline = null
    this.cancel(s)
    s.status = ''
    this.onStatus(tab)
    if (!s.flight) void this.remove(s)
  }

  async remove(s) {
    if (s.removing) return s.removing
    s.removing = (async () => {
      if (s.bindFlight) await s.bindFlight
      if (!s.clean || !s.id) return
      const id = s.id
      const revision = s.revision
      // Clear the record ID, not the verified lifetime document capability.
      s.id = null
      s.revision = 0
      s.savedAt = null
      const result = await this.api.draftRemove([{ id, revision, owned: true }])
      const one = result.results?.[0]
      if (!one?.ok && one?.code !== 'stale') {
        s.error = one?.code || result.code || 'io'
        s.status = 'error'
        this.onStatus(s.tab)
      }
    })().catch(() => {
      s.status = 'error'
      s.error = 'io'
      this.onStatus(s.tab)
    }).finally(() => {
      s.removing = null
      if (s.closed) this.states.delete(s.tab)
    })
    return s.removing
  }

  async releaseDocument(s) {
    // A close racing a bind must also revoke the token returned by that bind.
    if (s.bindFlight) await s.bindFlight
    if (s.flight) await s.flight
    if (s.removing) await s.removing
    const documentId = s.documentId
    s.documentId = null
    try {
      if (documentId) await this.api.draftRelease?.({ documentId })
      if (!s.clean && s.id) await this.api.draftRelease?.({ id: s.id })
    } catch { /* main also revokes all capabilities on renderer destruction */ }
  }

  close(tab, discard = false) {
    const s = this.states.get(tab)
    if (!s || s.closed) return
    if (discard || (!tab.modified && !tab.baseUncertain)) this.clear(tab)
    s.closed = true
    this.cancel(s)
    if (!s.clean) this.states.delete(tab)
    else if (!s.flight) void this.remove(s)
    void this.releaseDocument(s)
  }

  disconnect(owner) {
    for (const s of this.states.values()) {
      if (s.owner === owner && s.tab.modified && this.consent[s.kind]) this.change(s.tab, { immediate: true })
    }
  }

  saved(tab) {
    if (tab.baseUncertain) return
    if (tab.modified) this.change(tab, { immediate: true })
    else this.clear(tab)
  }

  async settle(tabs) {
    const result = []
    for (const tab of tabs) {
      const s = this.states.get(tab)
      if (!s) continue
      this.cancel(s)
      s.pending = false
      if (s.flight) await s.flight
      if (s.removing) await s.removing
      if (s.bindFlight) await s.bindFlight
      if (s.id && s.revision > 0) result.push({ id: s.id, revision: s.revision })
    }
    return result
  }

  resume() {
    for (const s of this.states.values()) {
      if (!s.closed && s.tab.modified && this.consent[s.kind]) this.change(s.tab)
    }
  }

  has(id) {
    return [...this.states.values()].some(s => s.id === id && !s.closed)
  }

  async adopt(owner, path, tab, entry) {
    if ([...this.states.values()].some(s => s.tab !== tab && s.id === entry.id && !s.closed)) return false
    const s = this.register(owner, path, tab)
    if (s.id && s.revision > 0 && s.id !== entry.id) return false
    this.cancel(s)
    if (s.bindFlight) await s.bindFlight
    if (s.flight) await s.flight
    if (s.removing) await s.removing
    const result = await this.api.draftClaim({
      ...context(owner, path), id: entry.id, revision: entry.revision, documentId: s.documentId,
    })
    if (!result.ok) return false
    if (s.id && s.id !== entry.id && s.revision === 0) {
      await this.api.draftRemove([{ id: s.id, revision: 0, owned: true }])
    }
    s.id = entry.id
    s.documentId = result.documentId ?? s.documentId
    s.revision = entry.revision
    s.resource = entry.resource
    s.savedAt = entry.savedAt
    s.status = 'saved'
    s.clean = false
    s.pending = false
    s.applying = true
    return true
  }

  cancelAdopt(tab, entry) {
    const s = this.states.get(tab)
    if (s?.id === entry.id) {
      s.id = null
      s.revision = 0
      s.savedAt = null
      s.status = ''
      s.applying = false
      s.pending = false
      void this.api.draftRelease({ id: entry.id }).catch(() => {})
      this.onStatus(tab)
    }
  }

  adopted(tab) {
    const s = this.states.get(tab)
    if (s) s.applying = false
    this.onStatus(tab)
  }

  invalidate(id) {
    for (const s of this.states.values()) {
      if (s.id !== id) continue
      s.id = null
      s.revision = 0
      s.status = 'error'
      s.error = 'stale'
      this.onStatus(s.tab)
    }
  }

  destroy() {
    for (const s of this.states.values()) {
      this.cancel(s)
      s.closed = true
      void this.releaseDocument(s)
    }
    this.states.clear()
  }
}
