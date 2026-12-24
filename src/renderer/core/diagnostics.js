/**
 * Diagnostics — мониторинг производительности renderer-процесса.
 * Логирует DOM nodes, listeners, heap, EventBus state, PTY data throughput.
 * Данные можно просматривать в DevTools Console или сохранять в файл через
 * контекстное меню консоли → «Save as...».
 */

class Diagnostics {
  constructor() {
    this._intervalId = null
    this._lastFrameTime = performance.now()
    this._frameCount = 0
    this._fps = null
    this._lastSampleTime = performance.now()
    this._samples = []
    this._maxSamples = 200
    this._ptyDataCounter = new Map() // pid → UTF-16 code units last interval
    this._xtermStates = new Map()
    this._isRunning = false

    // FPS counter via rAF
    this._rafId = null
    this._measureFPS = this._measureFPS.bind(this)
  }

  start(intervalMs = 5000) {
    if (this._isRunning) return
    this._isRunning = true
    this._lastFrameTime = performance.now()
    this._lastSampleTime = this._lastFrameTime
    this._frameCount = 0
    this._fps = null
    this._intervalId = setInterval(() => this._sample(), intervalMs)
    this._measureFPS()
    console.info('[Diagnostics] Started — interval:', intervalMs, 'ms')
  }

  get isRunning() { return this._isRunning }

  stop() {
    this._isRunning = false
    this._ptyDataCounter.clear()
    this._xtermStates.clear()
    if (this._intervalId) {
      clearInterval(this._intervalId)
      this._intervalId = null
    }
    if (this._rafId) {
      cancelAnimationFrame(this._rafId)
      this._rafId = null
    }
  }

  _measureFPS() {
    if (!this._isRunning) return
    const now = performance.now()
    this._frameCount++
    if (now - this._lastFrameTime >= 1000) {
      this._fps = Math.round(this._frameCount * 1000 / (now - this._lastFrameTime))
      this._frameCount = 0
      this._lastFrameTime = now
    }
    this._rafId = requestAnimationFrame(this._measureFPS)
  }

  _sample() {
    if (!this._isRunning) return
    const now = performance.now()
    const elapsedMs = now - this._lastSampleTime
    this._lastSampleTime = now
    const bytesToMiB = n => Number.isFinite(n) ? Math.round(n / 1048576 * 10) / 10 : null
    const data = {
      t: new Date().toISOString(),
      // DOM
      domNodes: document.querySelectorAll('*').length,
      // Heap (if available)
      heapUsedMB: bytesToMiB(performance.memory?.usedJSHeapSize),
      heapTotalMB: bytesToMiB(performance.memory?.totalJSHeapSize),
      // FPS
      fps: this._fps,
      // EventBus (global)
      eventBus: window.__eventBus ? this._eventBusStats(window.__eventBus) : 'N/A',
      // Store subscribers
      storeSubs: window.__appStore ? window.__appStore._listeners?.size ?? 'N/A' : 'N/A',
      // Tab count
      tabs: window.__tabBar?.tabs?.length ?? 'N/A',
      // Active PTY data throughput
      ptyUnit: 'Ki UTF-16 code units/s',
      ptyThroughput: this._ptyStats(elapsedMs),
      // xterm.js buffer state
      xterm: this._xtermStats(),
    }

    this._samples.push(data)
    if (this._samples.length > this._maxSamples) {
      this._samples.shift()
    }

    // Log only anomalies or every 3rd sample to avoid spam
    const isAnomaly = (data.fps !== null && data.fps < 30) || (data.heapUsedMB !== null && data.heapUsedMB > 300)
    if (isAnomaly || this._samples.length % 3 === 0) {
      console.log(
        `[Diagnostics] DOM=${data.domNodes} Heap=${data.heapUsedMB}MB FPS=${data.fps} ` +
        `EventBus=${JSON.stringify(data.eventBus)} Tabs=${data.tabs} PTY=${JSON.stringify(data.ptyThroughput)} xterm=${JSON.stringify(data.xterm)}`
      )
    }

    // Deep anomaly — force dump (also trigger on very large terminal buffers)
    const xtermBuffers = Object.values(data.xterm || {})
    const hasHugeBuffer = xtermBuffers.some(s => parseInt(s) > 5000)
    if (isAnomaly || hasHugeBuffer) {
      this.dump()
    }
  }

  _eventBusStats(bus) {
    const stats = {}
    for (const [ev, set] of bus._listeners) {
      stats[ev] = set.size
    }
    return stats
  }

  /** Call only after matching a live PTY; data.length is UTF-16 units, not bytes. */
  recordPtyData(pid, codeUnits) {
    if (!this._isRunning) return
    const current = this._ptyDataCounter.get(pid) || 0
    this._ptyDataCounter.set(pid, current + codeUnits)
  }

  /** Track xterm.js buffer state per tab. */
  recordXtermState(pid, bufferLength, cursorY, rendererType = 'canvas') {
    if (!this._isRunning) return
    this._xtermStates.set(pid, { bufferLength, cursorY, rendererType })
  }

  forgetPty(pid) {
    this._ptyDataCounter.delete(pid)
    this._xtermStates.delete(pid)
  }

  _ptyStats(elapsedMs) {
    const result = {}
    for (const [pid, codeUnits] of this._ptyDataCounter) {
      result[pid] = elapsedMs > 0 ? Math.round(codeUnits / 1024 / (elapsedMs / 1000) * 10) / 10 : null
    }
    this._ptyDataCounter.clear()
    return result
  }

  _xtermStats() {
    if (!this._xtermStates) return {}
    const result = {}
    for (const [pid, state] of this._xtermStates) {
      const typeCode = state.rendererType === 'webgl' ? 'W' : (state.rendererType === 'dom' ? 'D' : 'C')
      result[pid] = `${state.bufferLength}L@${state.cursorY}y${typeCode}`
    }
    return result
  }

  /** Print full snapshot to console. */
  destroy() {
    this.stop()
    this._samples = []
    this._ptyDataCounter.clear()
    if (this._xtermStates) this._xtermStates.clear()
  }

  dump() {
    console.group('[Diagnostics] Full Snapshot')
    console.log('Latest sample:', this._samples[this._samples.length - 1])
    console.log('All samples:', this._samples)
    console.log('Memory:', performance.memory)
    console.groupEnd()
  }

  /** Export samples as JSON string for saving to file. */
  exportJSON() {
    return JSON.stringify(this._samples, null, 2)
  }
}

const diagnostics = new Diagnostics()

// Expose globally for console access
window.__diagnostics = diagnostics

export { diagnostics }
