import { APP_CONFIG } from '../../core/config/app-config.js'

export const PHASE_LABELS = Object.freeze({
  unknown: 'Статус неизвестен', working: 'Работает', approval: 'Требует подтверждения',
  question: 'Ожидает ответа', attention: 'Требуется внимание', auth: 'Требуется вход',
  ready: 'Готов к вводу', done: 'Результат готов', error: 'Ошибка', limit: 'Лимит',
  inactive: 'Неактивен', disconnected: 'Отключён',
})

export const PHASE_SOURCE_LABELS = Object.freeze({
  osc7501: 'OSC 7501',
  title: 'Заголовок',
  none: ''
})

const WAITING = new Set(['approval', 'question', 'attention', 'auth'])

// There are deliberately no production phase rules until the real CLI matrix
// demonstrates a repeatable, version-specific distinction.
export function classifyTitle(_title) { return null }

export function observation({ agentId = null, source = 'none', now, phase = 'unknown', phaseSource = 'none', confidence = 'unknown', phaseObservedAt = null, connected = true, old = null }) {
  const same = old?.agentId === agentId && old?.phase === phase && old?.connected === connected
  return { agentId, source, identityConfidence: agentId ? (source === 'process' ? 'high' : 'medium') : 'unknown', phase, phaseSource, confidence, phaseObservedAt, connected, since: same ? old.since : now, observedAt: now }
}

export function currentObservation(value, now, remote = false) {
  if (!value) return null
  const ttl = remote ? APP_CONFIG.AGENT_REMOTE_TTL_MS : APP_CONFIG.AGENT_LOCAL_TTL_MS
  // OSC 7501 has no heartbeat. Locally a confirmed phase is kept alive by
  // successful process checks (observedAt) while ownership is continuous; a
  // failed check does not extend it. Older title signals still expire by both
  // observation and signal time. Remote self-report expires from its event time.
  const phaseDeadline = value.phaseSource === 'osc7501' ? value.observedAt : value.phaseObservedAt
  const stale = now - value.observedAt >= ttl || (phaseDeadline != null && now - phaseDeadline >= ttl)
  if (!value.connected) return { ...value, phase: 'disconnected', confidence: 'unknown', stale: true }
  return stale ? { ...value, phase: 'unknown', confidence: 'unknown', stale: true } : { ...value, stale: false }
}

export const needsAttention = value => !!value?.connected && !value.stale && value.confidence === 'high' && WAITING.has(value.phase)

export function nextAttention(rows, activeId) {
  const targets = rows.filter(row => row.tabId && row.connected && needsAttention(row.agentState))
  const index = targets.findIndex(row => row.tabId === activeId)
  return targets[(index + 1) % targets.length] || null
}
