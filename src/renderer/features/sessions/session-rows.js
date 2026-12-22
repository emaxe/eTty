import { resolveAgentIdByProcess } from '../../../shared/agent-command-match.js'
import { SSH_SESSION_CONFIG } from '../../../shared/ssh-session-config.js'

const clean = value => String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim()
const basename = value => clean(value).split(/[\\/]/).filter(Boolean).at(-1) || ''
const keyed = (id, name) => JSON.stringify([id, name])
const time = value => Number.isFinite(value) && value > 0 && value < 8.64e15 ? value : null

export function buildSessionRows({ tabs, active, connections, discovered, agentLabels }) {
  const hosts = new Map(connections.map(c => [c.id, c]))
  const agentLabel = id => id && Object.hasOwn(agentLabels, id) ? agentLabels[id] : ''
  const candidates = Object.keys(agentLabels).map(id => ({ id, bases: [id] }))
  const duplicates = new Map()
  const rows = []
  for (const tab of tabs) {
    const ssh = tab.ssh
    const tmux = ssh?.persistence === 'tmux' && ssh.sessionName
    const path = ssh ? tab.remoteCwd : tab.rootPath
    const agent = tab.pid != null && tab.isBusy && !tab._busyOptimistic && agentLabel(tab.activeAgentId)
    const row = {
      id: 'tab:' + tab.tabId, tabId: tab.tabId, active: tab === active,
      title: clean(tmux || tab.folderName || basename(path)) || 'Терминал',
      project: basename(path) || (ssh ? 'Проект не сообщён' : '—'), path: clean(path),
      machine: ssh ? clean(hosts.get(ssh.connectionId)?.label || ssh.label) || 'SSH' : 'Этот компьютер',
      kind: tmux ? 'tmux' : ssh ? 'SSH' : 'Локально',
      state: tab.pid == null ? 'Не подключено' : tab.isBusy ? (tab._busyOptimistic ? 'Состояние не подтверждено' : 'В работе') : 'Вкладка открыта',
      agent: agent || '',
      activityAt: time(tab.lastOutputAt), activityLabel: 'Вывод терминала',
    }
    if (tmux) {
      const key = keyed(ssh.connectionId, tmux)
      const duplicate = duplicates.get(key)
      // Prefer a live or active tab rather than displaying a dormant duplicate.
      if (duplicate) {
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
      if (duplicates.has(key)) {
        const row = duplicates.get(key)
        if (agentLabel(knownAgent)) row.agent = agentLabel(knownAgent)
        if (time(remote.activityAt) > row.activityAt) { row.activityAt = time(remote.activityAt); row.activityLabel = 'Активность tmux' }
        continue
      }
      if (!SSH_SESSION_CONFIG.SESSION_NAME_RE.test(name || '')) continue
      const row = {
        id: 'remote:' + key, connectionId: hostId, sessionName: name,
        title: name, machine: clean(host.label) || 'SSH', kind: 'tmux',
        project: 'Проект не сообщён', path: '', agent: agentLabel(knownAgent),
        state: remote.attached > 0 ? 'Есть подключённый клиент' : 'Готова к подключению',
        activityAt: time(remote.activityAt), activityLabel: 'Активность tmux',
      }
      duplicates.set(key, row)
      rows.push(row)
    }
  }
  return rows.sort((a, b) => Number(!!b.active) - Number(!!a.active) || (b.activityAt || 0) - (a.activityAt || 0) || a.title.localeCompare(b.title, 'ru'))
}

export function filterSessionRows(rows, query) {
  const words = query.toLocaleLowerCase('ru').trim().split(/\s+/).filter(Boolean)
  return rows.filter(row => {
    const text = [row.title, row.machine, row.path, row.project, row.agent, row.kind, row.state].join(' ').toLocaleLowerCase('ru')
    return words.every(word => text.includes(word))
  })
}
