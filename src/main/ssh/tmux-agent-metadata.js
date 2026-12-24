import { TMUX_LIST_SESSIONS_SCRIPT, TMUX_SESSION_STATE_SCRIPT } from './remote-scripts.js'
import { parseTmuxSessions, parseTmuxSessionState } from './remote-parse.js'

// Separate desktop-only protocol: identity fields have a strict alphabet;
// titles are encoded as hex, never evaluated or passed as a shell command.
export const TMUX_AGENT_METADATA_SCRIPT = `
s=$1
tm() { if [ -n "$s" ]; then tmux -L "$s" "$@"; else tmux "$@"; fi; }
export LC_ALL=C.UTF-8
targets=$(tm list-panes -a -F '#{session_id} #{window_id} #{pane_id} #{window_active} #{pane_active} #{pane_dead}' 2>/dev/null | head -n 128) || exit 1
printf '%s\\n' "$targets" | while read -r sid wid pane wa pa dead; do
  [ "$wa:$pa:$dead" = '1:1:0' ] || continue
  target="$sid:$wid.$pane"
  case "$sid" in \\$[0-9]*) ;; *) continue;; esac
  case "$wid" in @[0-9]*) ;; *) continue;; esac
  case "$pane" in %[0-9]*) ;; *) continue;; esac
  before=$(tm display-message -p -t "$target" '#{session_id} #{window_id} #{pane_id} #{window_active} #{pane_active} #{pane_dead} #{session_created} #{session_name} #{pane_current_command}' 2>/dev/null) || continue
  [ -n "$before" ] || continue
  hex=$(tm display-message -p -t "$target" '#{pane_title}' 2>/dev/null | head -c 4097 | od -An -v -tx1 | tr -d ' \\n') || continue
  after=$(tm display-message -p -t "$target" '#{session_id} #{window_id} #{pane_id} #{window_active} #{pane_active} #{pane_dead} #{session_created} #{session_name} #{pane_current_command}' 2>/dev/null) || continue
  [ "$before" = "$after" ] || continue
  printf '%s %s\\n' "$before" "$hex"
done
`

function parseIdentity(line) {
  const m = /^(\$\d+) (@\d+) (%\d+) 1 1 0 (\d+) ([a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}) (-?[a-zA-Z0-9_.+-]{1,80})$/.exec(line)
  if (!m) return null
  const createdAt = Number(m[4]) * 1000
  if (!Number.isSafeInteger(createdAt)) return null
  return { sessionId: m[1], windowId: m[2], paneId: m[3], createdAt, name: m[5], command: m[6] }
}

export function parseAgentMetadata(stdout) {
  if (!stdout || stdout.length > 1100000) return []
  const lines = stdout.toString('utf8').split('\n')
  if (lines.at(-1) !== '') return [] // truncated batch
  const rows = []
  for (const line of lines.slice(0, 128)) {
    const last = line.lastIndexOf(' ')
    if (last < 0) continue
    // Title is optional evidence, not a condition for process identity. Hex
    // framing prevents text from becoming a new record, even when the title
    // is long, invalid UTF-8, or contains control characters.
    const hex = line.slice(last + 1)
    if (hex.length > 8194 || hex.length % 2 || !/^[0-9a-f]*$/.test(hex)) continue
    const identity = parseIdentity(line.slice(0, last))
    if (identity) rows.push(identity)
  }
  return rows
}

export function mergeAgentMetadata(sessions, metadata, observedAt) {
  return sessions.map(session => {
    const candidates = metadata.filter(m => m.name === session.name && m.createdAt === session.createdAt && m.command === session.currentCommand)
    return { ...session, agentMetadata: candidates.length === 1 ? {...candidates[0], observedAt} : null }
  })
}

// A single explicitly requested SSH operation, no follow-up master acquisition.
// The separator starts with NUL and ends with NUL, impossible as a tmux name.
const separator = '\0R03_AGENT_METADATA\0\n'
export const TMUX_AGENT_LIST_SCRIPT = TMUX_LIST_SESSIONS_SCRIPT +
  "; printf '\\000R03_AGENT_METADATA\\000\\n'; (" + TMUX_AGENT_METADATA_SCRIPT + ") || :"

export function hasAgentListBase(stdout) {
  return !!stdout && Buffer.from(stdout).includes(Buffer.from(separator))
}

export function parseAgentList(stdout, now, baseOnly = false) {
  const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '')
  const split = bytes.lastIndexOf(Buffer.from(separator))
  if (split < 0) return parseTmuxSessions(bytes).map(s=>({...s,observedAt:now}))
  const sessions = parseTmuxSessions(bytes.subarray(0,split))
  return mergeAgentMetadata(sessions,baseOnly?[]:parseAgentMetadata(bytes.subarray(split+Buffer.byteLength(separator))),now).map(s=>({...s,observedAt:now}))
}

let observationSequence = 0
export function beginTmuxObservation() {
  return { observedAt: Date.now(), order: ++observationSequence }
}

// Wrap the existing desktop resync without changing the shared script/fixtures.
// Verify the active pane before and after the existing process read. No title
// or new argv data is needed to bind this provisional observation to a pane.
const identityFormat = '#{session_id} #{window_id} #{pane_id} #{window_active} #{pane_active} #{pane_dead} #{session_created} #{session_name} #{pane_current_command}'
const stateSeparator = '\0R03_AGENT_STATE\0\n'
export const TMUX_AGENT_STATE_SCRIPT = `
tm() { if [ -n "$1" ]; then tmux -L "$1" display-message -p -t "$2" '${identityFormat}'; else tmux display-message -p -t "$2" '${identityFormat}'; fi; }
before=$(tm "$1" "$2" 2>/dev/null)
pane=$(printf '%s\\n' "$before" | awk '{print $3}')
case "$pane" in %*[!0-9]|%|*[^0-9%]*) pane=;; esac
# Read the exact pane already observed, never a second name-based lookup.
(set -- "$1" "${'$'}{pane:-$2}"; ${TMUX_SESSION_STATE_SCRIPT}) || exit $?
after=$(tm "$1" "$2" 2>/dev/null)
printf '\\000R03_AGENT_STATE\\000\\n'
if [ -n "$before" ] && [ "$before" = "$after" ]; then printf '%s\\n' "$before"; fi
`

export function parseAgentState(stdout, observation) {
  const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '')
  const split = bytes.lastIndexOf(Buffer.from(stateSeparator))
  const state = parseTmuxSessionState(bytes.subarray(0, split < 0 ? bytes.length : split).toString('utf8'))
  if (!state) return null
  const metadataText = split < 0 ? '' : bytes.subarray(split + Buffer.byteLength(stateSeparator)).toString('utf8')
  const lines = metadataText.split('\n')
  const metadata = lines.length === 2 && !lines[1] ? parseIdentity(lines[0]) : null
  const agentMetadata = metadata?.command === state.currentCommand ? { ...metadata, ...observation } : null
  return { ...state, ...observation, agentMetadata }
}
