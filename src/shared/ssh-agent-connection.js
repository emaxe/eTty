import { SSH_SESSION_CONFIG } from './ssh-session-config.js'

// A connection id can survive edits to the host or the proxy route. Use the
// exact destination of the launched client, not the current display label.
export const remoteConnectionKey = connection => connection && JSON.stringify([
  connection.id, connection.host, Number(connection.port || 22), connection.user,
  connection.tmuxSocket ?? SSH_SESSION_CONFIG.DEFAULT_SOCKET, connection.extraArgs || ''
])
