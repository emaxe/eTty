import { DRAFT_CONFIG as C } from '../../shared/draft-config.js'

const RETRYABLE = new Set(['busy', 'io', 'unavailable'])
const failed = (item, code = 'io') => ({ id: item.id, ok: false, code })

/**
 * Every result is associated with the exact input ID. A rejected IPC chunk must
 * not stop later chunks, and an ambiguous response must not look like success.
 * Retry transient failures once, preserving the original revision and consent.
 */
export async function runDraftBatches(items, invoke, onResult = () => {}) {
  const results = []
  async function run(batch) {
    try {
      const response = await invoke(batch)
      if (!response?.ok || !Array.isArray(response.results)) {
        return batch.map(item => failed(item, response?.code || 'io'))
      }
      const byId = new Map(response.results.map(result => [result.id, result]))
      return batch.map(item => {
        const result = byId.get(item.id)
        return typeof result?.ok === 'boolean' ? result : failed(item)
      })
    } catch {
      return batch.map(item => failed(item))
    }
  }

  for (let offset = 0; offset < items.length; offset += C.maxBatch) {
    const batch = items.slice(offset, offset + C.maxBatch)
    const first = await run(batch)
    const retry = batch.filter((item, i) => !first[i].ok && RETRYABLE.has(first[i].code))
    const retried = new Map()
    if (retry.length) {
      for (const result of await run(retry)) retried.set(result.id, result)
    }
    for (const result of first) {
      const final = retried.get(result.id) ?? result
      results.push(final)
      onResult(final)
    }
  }
  return { ok: results.every(result => result.ok), results }
}

export function acknowledgeDraftWarnings(api, items) {
  return runDraftBatches(items.map(({ id, revision }) => ({ id, revision })), batch => api.draftWarning(batch))
}

export async function removeDraftCopies(api, items, onRemoved = () => {}) {
  const pairs = items.map(({ id, revision }) => ({ id, revision, unreadable: revision === null }))
  const result = await runDraftBatches(pairs, batch => api.draftRemove(batch), entry => {
    if (entry.ok) onRemoved(entry.id)
  })
  // A lost reply can be followed by a stale result on retry. Only an actual
  // absence in a fresh metadata list proves the requested record is gone.
  if (!result.ok && typeof api.draftList === 'function') {
    const current = await api.draftList().catch(() => null)
    if (current?.ok && Array.isArray(current.items)) {
      const present = new Set(current.items.map(item => item.id))
      for (const entry of result.results) {
        if (!entry.ok && !present.has(entry.id)) {
          entry.ok = true
          delete entry.code
          onRemoved(entry.id)
        }
      }
    }
    result.ok = result.results.every(entry => entry.ok)
  }
  return result
}

/**
 * Unlike independent removals, a window close is a transaction. It becomes
 * eligible for cleanup only when the main process confirms the entire list.
 */
export async function stageDraftClose(api, requestId, items, isCurrent = () => true) {
  const total = items.length
  for (let offset = 0; offset < Math.max(1, total); offset += C.maxBatch) {
    if (!isCurrent()) return { ok: false, code: 'stale' }
    const batch = items.slice(offset, offset + C.maxBatch)
    let result
    try {
      result = await api.draftStageClose({ requestId, items: batch, offset, total })
    } catch {
      return { ok: false, code: 'io' }
    }
    const final = offset + batch.length === total
    if (!result?.ok) return result ?? { ok: false, code: 'io' }
    if (result.complete !== final || !isCurrent()) return { ok: false, code: 'stale' }
  }
  return { ok: true }
}
