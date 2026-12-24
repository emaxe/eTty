import { resolveAgentIdByProcess } from '../../../shared/agent-command-match.js'
import { observation, currentObservation, needsAttention, PHASE_LABELS, PHASE_SOURCE_LABELS } from './agent-state.js'
import { SSH_SESSION_CONFIG } from '../../../shared/ssh-session-config.js'

const clean = value => String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim()
const basename = value => clean(value).split(/[\\/]/).filter(Boolean).at(-1) || ''
const keyed = (id, name) => JSON.stringify([id, name])
const time = value => Number.isFinite(value) && value > 0 && value < 8.64e15 ? value : null

export function buildSessionRows({ tabs, active, connections, discovered, agentLabels, observed = {}, now = Date.now(), gitSummary = null }) {
  const hosts = new Map(connections.map(c => [c.id, c]))
  const agentLabel = id => id && Object.hasOwn(agentLabels, id) ? agentLabels[id] : ''
  const candidates = Object.keys(agentLabels).map(id => ({ id, bases: [id] }))
  const duplicates = new Map()
  const rows = []
  for (const tab of tabs) {
    const ssh = tab.ssh
    const tmux = ssh?.persistence === 'tmux' && ssh.sessionName
    const path = ssh ? tab.remoteCwd : tab.rootPath
    const value = observed[tab.tabId]
    const agentState = value?.agentId || value?.source === 'shell' ? value : null
    const agent = agentLabel(agentState?.agentId)
    const confirmedShell = agentState?.source === 'shell' && !agentState.stale
    const row = {
      id: 'tab:' + tab.tabId, tabId: tab.tabId, active: tab === active,
      title: clean(tmux || tab.folderName || basename(path)) || 'Терминал',
      project: basename(path) || (ssh ? 'Проект не сообщён' : '—'), path: clean(path),
      machine: ssh ? clean(hosts.get(ssh.connectionId)?.label || ssh.label) || 'SSH' : 'Этот компьютер',
      kind: tmux ? 'tmux' : ssh ? 'SSH' : 'Локально',
      state: tab.pid == null ? 'Не подключено' : confirmedShell ? 'Оболочка' : tab.isBusy ? (tab._busyOptimistic ? 'Состояние не подтверждено' : 'В работе') : 'Вкладка открыта',
      agent: agent || '', agentState, generation: observed[tab.tabId]?.generation, connected: tab.pid != null,
      selectedAgent: confirmedShell ? '' : agentLabel(tab.activeAgentId), gitSummary: tab === active ? gitSummary : null,
      activityAt: time(tab.lastOutputAt), activityLabel: 'Вывод терминала',
    }
    if (tmux) {
      const key = keyed(ssh.connectionId, tmux)
      const duplicate = duplicates.get(key)
      // Prefer a live or active tab rather than displaying a dormant duplicate.
      if (duplicate) {
        if (row.connected && duplicate.connected) {
          // Distinct existing local clients are individually navigable.
          if (row.active) duplicates.set(key,row)
          rows.push(row)
          continue
        }
        if (!row.active && (duplicate.active || tab.pid == null || duplicate.state !== 'Не подключено')) continue
        rows.splice(rows.indexOf(duplicate), 1)
      }
      duplicates.set(key, row)
    }
    rows.push(row)
  }
  for (const [hostId, sessions] of discovered) {
    const host = hosts.get(hostId)
    if (!host) continue
    for (const remote of sessions) {
      const name = remote.name
      const key = keyed(hostId, name)
      const knownAgent = resolveAgentIdByProcess({ command: remote.currentCommand }, candidates)
      const remoteState = knownAgent ? currentObservation(observation({
        agentId: knownAgent, source: 'tmux', now: remote.agentMetadata?.observedAt ?? remote.observedAt ?? now,
      }), now, true) : null
      if (duplicates.has(key)) {
        const row = duplicates.get(key)
        if (!row.connected && remoteState && !remoteState.stale) {
          row.agent = agentLabel(knownAgent)
          row.agentState = remoteState
        }
        if (time(remote.activityAt) > row.activityAt) { row.activityAt = time(remote.activityAt); row.activityLabel = 'Активность tmux' }
        continue
      }
      if (!SSH_SESSION_CONFIG.SESSION_NAME_RE.test(name || '')) continue
      const row = {
        id: 'remote:' + key, connectionId: hostId, sessionName: name,
        title: name, machine: clean(host.label) || 'SSH', kind: 'tmux',
        project: 'Проект не сообщён', path: '', agent: agentLabel(knownAgent),
        agentState: remoteState, connected: false, gitSummary: null,
        state: remote.attached > 0 ? 'Есть подключённый клиент' : 'Готова к подключению',
        activityAt: time(remote.activityAt), activityLabel: 'Активность tmux',
      }
      duplicates.set(key, row)
      rows.push(row)
    }
  }
  const priorities = { attention:0, working:1, ready:2, other:3 }
  return rows.sort((a, b) => priorities[sessionGroup(a)] - priorities[sessionGroup(b)] || (needsAttention(a.agentState) && needsAttention(b.agentState) ? a.agentState.since - b.agentState.since : 0) || Number(!!b.active) - Number(!!a.active) || (b.activityAt || 0) - (a.activityAt || 0) || a.title.localeCompare(b.title, 'ru'))
}

export function filterSessionRows(rows, query) {
  const words = query.toLocaleLowerCase('ru').trim().split(/\s+/).filter(Boolean)
  return rows.filter(row => {
    const text = [
      row.title, row.machine, row.path, row.project, row.agent, row.selectedAgent,
      row.kind, row.state, PHASE_LABELS[row.agentState?.phase],
      PHASE_SOURCE_LABELS[row.agentState?.phaseSource],
      row.agentState?.source === 'osc7501' || row.agentState?.confidence === 'medium' ? 'со слов CLI' : '',
      row.agentState?.stale ? 'Устарело' : ''
    ].join(' ').toLocaleLowerCase('ru')
    return words.every(word => text.includes(word))
  })
}

export function sessionGroup(row) {
  if (needsAttention(row.agentState)) return 'attention'
  if (!row.agentState?.stale && row.agentState?.phase === 'working') return 'working'
  // done belongs to the finished/ready group with its own phase label.
  if (!row.agentState?.stale && (row.agentState?.phase === 'ready' || row.agentState?.phase === 'done')) return 'ready'
  return 'other'
}
