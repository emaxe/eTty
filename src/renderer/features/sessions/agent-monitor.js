import { remoteConnectionKey } from '../../../shared/ssh-agent-connection.js'
import { SSH_SESSION_CONFIG } from '../../../shared/ssh-session-config.js'
import { APP_CONFIG } from '../../core/config/app-config.js'
import { resolveAgentIdByProcess } from '../../../shared/agent-command-match.js'
import { AgentOscParser } from '../../../shared/agent-osc.js'
import { classifyTitle, observation, currentObservation } from './agent-state.js'

const isShell = command => /^-?(zsh|bash|sh|fish|csh|tcsh|dash|ksh)$/.test(command || '')
const validMetadata = (metadata, sessionName, command) =>
  !!metadata && !!sessionName && metadata.name === sessionName && metadata.command === command &&
  /^\$\d+$/.test(metadata.sessionId) && /^@\d+$/.test(metadata.windowId) &&
  /^%\d+$/.test(metadata.paneId) && Number.isSafeInteger(metadata.createdAt) &&
  Number.isFinite(metadata.observedAt)

export class AgentMonitor {
  constructor({ api, bus, store, candidates, clock = Date.now, classify = classifyTitle }) {
    Object.assign(this, { api, bus, store, candidates, clock, classify })
    this.records = new Map()
    this.pending = new Set()
    this.history = []
    this.sequence = 0
    this.remoteSequence = 0
    this.lastProbe = -Infinity
    this.inFlight = false
    this.closed = false
    this.timer = null
    this.expiry = null
  }

  _resolveApp(value) {
    for (const candidate of this.candidates()) {
      if (!candidate) continue
      if (candidate.id === value || (Array.isArray(candidate.bases) && candidate.bases.includes(value))) return candidate.id
    }
    return null
  }

  _current(record) {
    return !this.closed && this.records.get(record.tab) === record && record.tab.pid === record.pid
  }

  _isTmux(record) {
    return !!record.tab.ssh && record.tab.ssh.persistence === 'tmux'
  }

  _isDirectSsh(record) {
    return !!record.tab.ssh && !this._isTmux(record)
  }

  _clearOsc(record) {
    record.oscSignal = null
    record.oscConfirmed = false
  }

  // Confirmed local signals expire with process ownership (observedAt); a fresh
  // pending signal has its own event deadline and must not die with an older
  // process observation. Remote direct SSH always expires from the report time.
  _oscDeadline(record) {
    const signal = record.oscSignal
    if (!signal) return null
    if (this._isDirectSsh(record)) return signal.at + APP_CONFIG.AGENT_REMOTE_TTL_MS
    if (this._isTmux(record)) return null
    if (record.oscConfirmed) {
      return (record.value?.observedAt ?? record.attachedAt) + APP_CONFIG.AGENT_LOCAL_TTL_MS
    }
    return signal.at + APP_CONFIG.AGENT_LOCAL_TTL_MS
  }

  _expireOsc(record, now) {
    if (!record.oscSignal) return false
    const deadline = this._oscDeadline(record)
    if (deadline == null || now < deadline) return false
    this._clearOsc(record)
    record.revision++
    return true
  }

  attach(tab, connection = null, connectionKey = remoteConnectionKey(connection), ownerOrder = null) {
    this.remove(tab, false)
    if (tab.pid == null || this.closed) return
    const record = {
      tab, pid: tab.pid, generation: ++this.sequence, revision: 0, value: null,
      attachedAt: this.clock(), connectionKey, ownerOrder,
      connectionId: tab.ssh?.connectionId, sessionName: tab.ssh?.sessionName,
      socketName: connection?.tmuxSocket ?? SSH_SESSION_CONFIG.DEFAULT_SOCKET,
      remoteRequest: null, remoteAt: -Infinity, remoteOrder: null,
      oscSignal: null, oscConfirmed: false, parser: null
    }
    record.parser = new AgentOscParser({
      titleLimit: APP_CONFIG.AGENT_TITLE_LIMIT,
      resolveApp: value => this._resolveApp(value),
      onOsc: frame => this._onOsc(record, frame)
    })
    this.records.set(tab, record)
    this.request(tab)
    this.publish()
  }

  _onOsc(record, frame) {
    if (!this._current(record)) return
    if (frame.type === 'title') return this._onTitle(record, frame.body)
    if (frame.type === 'boundary') return this.boundary(record.tab, frame.busy)
    if (frame.type === 'ris') return this._resetRecord(record)
    if (frame.type === 'report') {
      if (this._isTmux(record)) return // managed tmux never uses OSC 7501 for name or phase
      if (this._isDirectSsh(record)) return this._onRemoteReport(record, frame)
      return this._onLocalReport(record, frame)
    }
  }

  _onTitle(record, title) {
    if (!this._current(record)) return
    // Keep only a classified signal, never the raw title.
    const signal = this.classify(title)
    const hadSignal = !!record.titleSignal
    record.titleSignal = signal
      ? { agentId: signal.agentId, phase: signal.phase, confidence: signal.confidence, at: this.clock() }
      : null
    if (signal || hadSignal) {
      record.revision++ // a probe already in flight predates this signal
      if (record.value?.agentId) this.update(record, record.value.agentId, record.value.source, true, record.value.observedAt, false)
    }
    this.request(record.tab)
  }

  _onLocalReport(record, frame) {
    const now = this.clock()
    const previous = record.value
    // Expire a stale previous signal before comparing repeats: after the TTL an
    // identical report is a fresh pending signal that needs a new process check.
    const expiredOsc = this._expireOsc(record, now)
    if (frame.phase === 'clear') {
      const hadSignal = !!(record.oscSignal || record.titleSignal)
      this._clearOsc(record)
      record.titleSignal = null
      if (hadSignal) record.revision++
      this._recomputeLocal(record, now, false)
      return
    }
    if (frame.foreign) {
      // Foreign/missing app: drop prior phase, never assign another identity.
      const hadSignal = !!record.oscSignal
      this._clearOsc(record)
      if (hadSignal) record.revision++
      this._recomputeLocal(record, now, true)
      return
    }
    const signal = { phase: frame.phase, appId: frame.appId, at: now, state: frame.state }
    const same = record.oscSignal && record.oscSignal.appId === signal.appId &&
      record.oscSignal.phase === signal.phase && record.oscSignal.state === signal.state
    if (same) {
      record.oscSignal.at = now
      if (previous?.source === 'process' && previous.agentId === frame.appId &&
          now - previous.observedAt < APP_CONFIG.AGENT_LOCAL_TTL_MS) {
        this.update(record, previous.agentId, previous.source, true, previous.observedAt, true, now)
      } else this.request(record.tab)
      return
    }
    if (previous?.source === 'process' && previous.agentId && previous.agentId !== frame.appId) {
      // Keep the new valid signal pending until the batched process check sees
      // the new agent; only the old displayed phase is removed.
      record.oscSignal = signal
      record.oscConfirmed = false
      record.revision++
      this.update(record, previous.agentId, previous.source, true, previous.observedAt, false, now)
      this.request(record.tab)
      return
    }
    record.oscSignal = signal
    record.oscConfirmed = false
    record.revision++
    if (previous?.source === 'process' && previous.agentId === frame.appId &&
        now - previous.observedAt < APP_CONFIG.AGENT_LOCAL_TTL_MS) {
      this.update(record, previous.agentId, previous.source, true, previous.observedAt, true, now)
    } else {
      // No fresh matching process observation yet: ask the standard batched
      // probe and do not show a confirmed state before the match.
      if (expiredOsc && previous) {
        this.update(record, previous.agentId, previous.source, true, previous.observedAt, false, now)
      }
      this.request(record.tab)
    }
  }

  _onRemoteReport(record, frame) {
    if (record.tab.ssh?.connectionId !== record.connectionId) return
    const now = this.clock()
    if (frame.phase === 'clear' || frame.foreign) {
      const had = !!(record.oscSignal || record.value?.agentId)
      this._clearOsc(record)
      record.titleSignal = null
      if (!had) return
      record.revision++
      this.update(record, null, 'none', true, now, false, now)
      return
    }
    const signal = { phase: frame.phase, appId: frame.appId, at: now, state: frame.state }
    const same = record.oscSignal && record.oscSignal.appId === signal.appId &&
      record.oscSignal.phase === signal.phase && record.oscSignal.state === signal.state
    if (same) {
      record.oscSignal.at = now
      this.update(record, frame.appId, 'osc7501', true, now, true, now)
      return
    }
    record.oscSignal = signal
    record.revision++
    this.update(record, frame.appId, 'osc7501', true, now, true, now)
  }

  _recomputeLocal(record, now, allowPhase) {
    const previous = record.value
    if (previous && (previous.agentId || previous.source === 'shell' || previous.source === 'none')) {
      this.update(record, previous.agentId, previous.source, true, previous.observedAt, allowPhase, now)
    } else this.publish()
  }

  _resetRecord(record) {
    const had = !!(record.oscSignal || record.titleSignal)
    this._clearOsc(record)
    record.titleSignal = null
    record.revision++
    if (this._isDirectSsh(record)) {
      const now = this.clock()
      if (record.value?.agentId) {
        record.revision++
        this.update(record, null, 'none', true, now, false, now)
      } else if (had) this.publish()
      return
    }
    this._recomputeLocal(record, this.clock(), false)
    this.request(record.tab)
  }

  remove(tab, publish = true) {
    const record = this.records.get(tab)
    if (!record) return
    record.parser.reset()
    this.pending.delete(record)
    this.records.delete(tab)
    if (record.value?.agentId) {
      this.history.push({ at: this.clock(), agentId: record.value.agentId, phase: 'disconnected', source: 'lifecycle',
        phaseSource: 'none', confidence: 'unknown', tabId: tab.tabId, generation: record.generation })
      if (this.history.length > APP_CONFIG.AGENT_HISTORY_LIMIT) this.history.shift()
    }
    if (!this.pending.size) { clearTimeout(this.timer); this.timer = null }
    if (publish) this.publish()
  }

  data(tab, data) {
    const record = this.records.get(tab)
    if (record?.pid === tab.pid) record.parser.feed(data)
  }

  boundary(tab, busy) {
    const record = this.records.get(tab)
    if (!record) return
    record.revision++
    record.titleSignal = null
    this._clearOsc(record)
    if (!busy) {
      record.remoteAt = this.clock()
      record.shellBoundaryAt = record.remoteAt
      this.update(record, null, 'shell')
    } else if (record.value?.phase !== 'unknown' && record.value?.agentId) {
      this.update(record, record.value.agentId, record.value.source, true, record.value.observedAt, false)
    }
    this.request(tab)
  }

  // The token captures only live owners at dispatch. A reply cannot be applied
  // to a tab attached later (even if the operating system reuses its PID).
  beginRemoteRefresh(connection) {
    const key = remoteConnectionKey(connection)
    const request = { id: ++this.remoteSequence, key, at: this.clock(), owners: [] }
    if (!key || this.closed) return request
    for (const record of this.records.values()) {
      if (record.connectionKey !== key || !this.isRemoteOwner(record)) continue
      record.remoteRequest = request.id
      request.owners.push({ record, revision: record.revision })
    }
    return request
  }

  isRemoteOwner(record) {
    const { tab } = record
    return this.records.get(tab) === record && tab.pid === record.pid &&
      !!record.sessionName && tab.ssh?.persistence === 'tmux' && tab.ssh.connectionId === record.connectionId &&
      tab.ssh.sessionName === record.sessionName
  }

  applyRemoteRefresh(request, connection, sessions) {
    if (this.closed || !request?.key || request.key !== remoteConnectionKey(connection)) return
    let changed = false
    for (const { record, revision } of request.owners) {
      if (!this.isRemoteOwner(record) || record.remoteRequest !== request.id || record.revision !== revision) continue
      const rows = sessions.filter(s => s.name === record.sessionName)
      if (rows.length !== 1) continue
      const row = rows[0]
      const metadata = row.agentMetadata
      // A partial/legacy list has no verified active-pane identity. Do not
      // promote it over a live observation or pretend a missing row is a shell.
      if (!validMetadata(metadata, record.sessionName, row.currentCommand) ||
          metadata.createdAt !== row.createdAt || metadata.observedAt < request.at ||
          !this.isNewRemote(record, metadata.observedAt, metadata.order, true)) continue
      record.remoteRequest = null
      changed = this.acceptRemote(record, row.currentCommand, '', metadata, metadata.observedAt, metadata.order) || changed
    }
    if (changed) this.publish()
  }

  isNewRemote(record, at, order, allowEqualTime = false, exactOwner = false) {
    if ((!exactOwner && at < record.attachedAt) || at < record.remoteAt || at <= (record.shellBoundaryAt ?? -Infinity)) return false
    if (Number.isSafeInteger(order) && record.remoteOrder != null) return order > record.remoteOrder
    return allowEqualTime || at > record.remoteAt
  }

  acceptRemote(record, command, args, metadata, observedAt, order) {
    if (record.remoteInvalidated) return false
    const previous = record.remotePane
    if (metadata && previous && (metadata.sessionId !== previous.sessionId || metadata.createdAt !== previous.createdAt)) {
      // Same name, different tmux session: an existing client is not proof of
      // attachment to the replacement. Reconnect explicitly before identifying it.
      record.remoteInvalidated = true
      record.titleSignal = null
      this._clearOsc(record)
      this.update(record, null, 'none', false, observedAt, false)
      record.generation = ++this.sequence
      record.remoteAt = observedAt
      record.remoteOrder = Number.isSafeInteger(order) ? order : record.remoteOrder
      return true
    }
    if (metadata && previous && (metadata.windowId !== previous.windowId || metadata.paneId !== previous.paneId)) {
      record.titleSignal = null
      this._clearOsc(record)
      record.parser.reset()
      record.generation = ++this.sequence
      // A different pane starts a new observation, even for the same CLI.
      record.value = null
    }
    if (metadata) record.remotePane = metadata
    record.remoteAt = observedAt
    record.remoteOrder = Number.isSafeInteger(order) ? order : record.remoteOrder
    const agent = isShell(command) ? null : resolveAgentIdByProcess({ command, args }, this.candidates())
    this.update(record, agent, isShell(command) ? 'shell' : 'tmux', false, observedAt, false)
    return true
  }

  isCurrentRemoteEvent(tab, info) {
    const record = this.records.get(tab)
    return !!record && this.isRemoteOwner(record) && info.ownerOrder === record.ownerOrder &&
      info.connectionId === record.connectionId && info.connectionKey === record.connectionKey &&
      info.sessionName === record.sessionName && info.socketName === record.socketName &&
      Number.isFinite(info.observedAt) && Number.isSafeInteger(info.order) &&
      info.order > record.ownerOrder && this.isNewRemote(record, info.observedAt, info.order, false, true)
  }

  remote(tab, command, args, info = {}) {
    if (!command || !this.isCurrentRemoteEvent(tab, info)) return false
    const record = this.records.get(tab)
    const metadata = validMetadata(info.agentMetadata, record.sessionName, command) ? info.agentMetadata : null
    // A resync without the active-pane identity is not an R03 observation.
    // The existing cwd/busy integration still receives its legacy state.
    if (!metadata) return false
    const changed = this.acceptRemote(record, command, args, metadata, info.observedAt, info.order)
    if (changed) this.publish()
    return changed && !record.remoteInvalidated
  }

  renameRemote(tab, from, to) {
    const record = this.records.get(tab)
    if (!record || record.pid !== tab.pid || record.sessionName !== from || tab.ssh?.sessionName !== to) return
    record.sessionName = to
    record.remoteRequest = null
    record.revision++
    if (record.remotePane) record.remotePane = { ...record.remotePane, name: to }
    this.publish()
  }

  request(tab) {
    const record = this.records.get(tab)
    if (this.closed || !record || record.tab.ssh || record.pid !== tab.pid) return
    this.pending.add(record)
    this.schedule()
  }

  schedule() {
    if (this.closed || this.inFlight || this.timer !== null || !this.pending.size) return
    const delay = Math.max(0, APP_CONFIG.AGENT_PROCESS_INTERVAL_MS - (this.clock() - this.lastProbe))
    this.timer = setTimeout(() => { this.timer = null; void this.probe() }, delay)
  }

  async probe() {
    if (this.closed || this.inFlight || !this.pending.size) return
    const batch = [...this.pending].slice(0, 64).map(record => ({ record, revision: record.revision }))
    for (const { record } of batch) this.pending.delete(record)
    this.inFlight = true
    this.lastProbe = this.clock()
    try {
      const rows = await this.api.ptyAgentProcesses(batch.map(({ record }) => ({ pid: record.pid, tabId: record.tab.tabId })))
      if (this.closed) return
      for (const { record, revision } of batch) {
        if (this.records.get(record.tab) !== record || record.tab.pid !== record.pid || record.revision !== revision) continue
        const row = Array.isArray(rows) && rows.find(r => r.pid === record.pid && r.tabId === record.tab.tabId)
        const agent = row ? resolveAgentIdByProcess({ command: row.command || '' }, this.candidates()) : null
        this.update(record, agent, row?.command ? 'process' : 'none', false, undefined, true, null, true)
      }
      this.publish()
    } catch {
      // Failure cannot imply successful completion or extend OSC freshness.
    } finally {
      this.inFlight = false
      this.schedule()
    }
  }

  update(record, agentId, source, publish = true, observedAt = this.clock(), allowPhase = true, historyAt = null, fromProbe = false) {
    const previous = record.value
    const now = this.clock()
    // Check signal continuity before a late probe can replace observedAt.
    this._expireOsc(record, now)
    if (previous?.agentId && previous.agentId !== agentId) {
      record.titleSignal = null
      if (record.oscSignal && record.oscSignal.appId !== agentId) this._clearOsc(record)
    }
    if (source === 'process') {
      if (fromProbe && record.oscSignal && agentId !== record.oscSignal.appId) this._clearOsc(record)
    } else if ((source === 'none' || source === 'shell') && !this._isDirectSsh(record)) {
      if (record.oscSignal) this._clearOsc(record)
    }
    const signal = record.oscSignal
    let phase = 'unknown'
    let phaseSource = 'none'
    let confidence = 'unknown'
    let phaseObservedAt = null
    let eventAt = historyAt ?? observedAt
    if (source === 'osc7501' && signal && signal.appId === agentId) {
      phase = signal.phase
      phaseSource = 'osc7501'
      confidence = 'medium'
      phaseObservedAt = signal.at
      eventAt = signal.at
      record.oscConfirmed = true
    } else if (source === 'process' && agentId) {
      const freshProcess = now - observedAt < APP_CONFIG.AGENT_LOCAL_TTL_MS
      if (signal && signal.appId === agentId && freshProcess) {
        phase = signal.phase
        phaseSource = 'osc7501'
        confidence = 'high'
        phaseObservedAt = signal.at
        eventAt = signal.at
        record.oscConfirmed = true
      } else if (allowPhase && freshProcess) {
        const titleSignal = record.titleSignal
        const verified = titleSignal && titleSignal.agentId === agentId && titleSignal.confidence === 'high' &&
          now - titleSignal.at < APP_CONFIG.AGENT_LOCAL_TTL_MS
        if (verified) {
          phase = titleSignal.phase
          phaseSource = 'title'
          confidence = 'high'
          phaseObservedAt = titleSignal.at
          eventAt = titleSignal.at
        }
      }
    } else if (source === 'shell') {
      phase = 'inactive'
    }
    record.value = observation({
      agentId, source, now, old: previous, phase, phaseSource, confidence, phaseObservedAt
    })
    record.value.observedAt = observedAt
    const current = record.value
    if ((agentId || previous?.agentId) &&
        (previous?.agentId !== agentId || previous.source !== source || previous.phase !== current.phase)) {
      this.history.push({
        at: eventAt,
        agentId: agentId || previous.agentId,
        phase: agentId ? current.phase : source === 'shell' ? 'inactive' : 'unknown',
        source,
        phaseSource,
        confidence: current.confidence,
        tabId: record.tab.tabId,
        generation: record.generation
      })
      if (this.history.length > APP_CONFIG.AGENT_HISTORY_LIMIT) this.history.shift()
    }
    if (publish) this.publish()
  }

  _deadline(record) {
    const ttl = record.tab.ssh ? APP_CONFIG.AGENT_REMOTE_TTL_MS : APP_CONFIG.AGENT_LOCAL_TTL_MS
    if (record.oscSignal) return this._oscDeadline(record)
    const value = record.value
    if (!value) return null
    const base = value.phaseSource === 'osc7501'
      ? value.observedAt
      : Math.min(value.observedAt, value.phaseObservedAt ?? Infinity)
    return Number.isFinite(base) ? base + ttl : null
  }

  _prune(now) {
    for (const record of this.records.values()) {
      if (!record.oscSignal) continue
      if (this._isTmux(record)) { this._clearOsc(record); continue }
      const direct = this._isDirectSsh(record)
      const deadline = this._oscDeadline(record)
      if (deadline == null || now < deadline) continue
      const previous = record.value
      this._clearOsc(record)
      record.revision++
      if (direct) {
        if (previous?.agentId) this.update(record, null, 'none', false, deadline, false, deadline)
        else if (previous) this.update(record, previous.agentId, previous.source, false, previous.observedAt, false, deadline)
      } else if (previous) {
        this.update(record, previous.agentId, previous.source, false, previous.observedAt, false, deadline)
      }
    }
  }

  snapshot() {
    const now = this.clock()
    this._prune(now)
    return Object.fromEntries([...this.records.values()].filter(r => r.tab.pid === r.pid).map(r => [
      r.tab.tabId, { ...currentObservation(r.value, now, !!r.tab.ssh), generation: r.generation }
    ]))
  }

  publish() {
    if (this.closed) return
    clearTimeout(this.expiry)
    this.expiry = null
    const snapshot = this.snapshot()
    this.store.set('agents.observed', snapshot)
    this.bus.emit('agents.observed', snapshot)
    const now = this.clock()
    const times = [...this.records.values()].map(r => this._deadline(r))
      .filter(t => Number.isFinite(t) && t > now)
    if (times.length) this.expiry = setTimeout(() => this.publish(), Math.max(1, Math.min(...times) - now))
  }

  refresh(tabs) { for (const tab of tabs) this.request(tab) }
  clearHistory() { this.history.length = 0; this.bus.emit('agents.history-changed') }
  destroy() {
    this.closed = true
    clearTimeout(this.timer)
    clearTimeout(this.expiry)
    this.pending.clear()
    for (const r of this.records.values()) r.parser.reset()
    this.records.clear()
    this.history.length = 0
  }
}
