const MAX_PENDING_CODE_UNITS = 1024 * 1024

/** Enqueue background PTY output, preserving existing truncation semantics. */
export function enqueueBackgroundData(tab, data) {
  tab._pendingData.push(data)
  tab._pendingDataSize += data.length
  if (tab._pendingDataSize > MAX_PENDING_CODE_UNITS) {
    tab._pendingData.splice(0, tab._pendingData.length - 1)
    tab._pendingData[0] = '…[truncated]\n'
    tab._pendingDataSize = tab._pendingData[0].length
    // OSC 133 etc. may have been dropped; the busy indicator can be reset.
    tab._oscMaybeLost = true
  }
}

/** The previously active frame precedes all subsequently queued background data. */
export function flushScheduledOutput(tab, cancel = id => globalThis.cancelAnimationFrame(id)) {
  if (tab._writeRaf == null) return false
  cancel(tab._writeRaf)
  const data = tab._writeBuffer?.join('') || ''
  tab._writeRaf = null
  tab._writeBuffer = null
  if (data) tab.term.write(data)
  return true
}
