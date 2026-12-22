import { mapAuthTypeToPortable } from '../ssh/ettyx-format.js'

/**
 * Безопасное имя профиля для предупреждения: только подпись или id, без путей,
 * логинов и секретов.
 * @param {object} conn
 * @returns {string}
 */
export function portableProfileName(conn) {
  const label = typeof conn?.label === 'string' ? conn.label.trim() : ''
  return label || String(conn?.id || 'SSH')
}

/**
 * Сообщение о пропущенном ключе — не раскрывает путь, PEM, passphrase или ошибку чтения.
 * @param {object} conn
 * @returns {string}
 */
export function portableKeyWarning(conn) {
  return `Профиль ${portableProfileName(conn)} — ключ не включён. На другом устройстве потребуется указать его вручную`
}

/**
 * Собирает портативные записи из уже прочитанного списка подключений.
 * Выделено из `ssh-store.js`, чтобы тестировать сбор без Electron-рантайма и подменять чтение ключей.
 * @param {object} opts
 * @param {object[]} opts.connections — записи из ssh-connections.json
 * @param {string[]} [opts.ids] — выбранные id; без него экспортируются все
 * @param {boolean} [opts.includePrivateKeys=false]
 * @param {(encoded: string) => string | null} opts.decryptSecret
 * @param {(filePath: string) => Promise<string>} opts.readKeyFile
 * @param {(connId: string, code: string) => void} [opts.logKeyError]
 * @returns {Promise<{ portable: object[], count: number, warnings: string[] }>}
 */
export async function buildPortableConnectionsFromStore({
  connections,
  ids,
  includePrivateKeys = false,
  decryptSecret,
  readKeyFile,
  logKeyError,
}) {
  const selected = Array.isArray(ids) ? connections.filter(c => ids.includes(c.id)) : connections
  const portable = []
  const warnings = []

  for (const conn of selected) {
    const secret = decryptSecret(conn.secret)
    const secrets = {}
    if (conn.authType === 'password') {
      if (secret) secrets.password = secret
    } else if (conn.authType === 'key') {
      if (secret) secrets.passphrase = secret
      if (includePrivateKeys) {
        const warn = () => warnings.push(portableKeyWarning(conn))
        if (!conn.privateKeyPath) {
          warn()
        } else {
          try {
            const pem = await readKeyFile(conn.privateKeyPath)
            if (typeof pem === 'string' && pem.trim().length > 0) {
              secrets.privateKeyPem = pem
            } else {
              warn()
            }
          } catch (e) {
            logKeyError?.(conn.id, e?.code || 'read-error')
            warn()
          }
        }
      }
    }
    portable.push({
      id: conn.id,
      label: conn.label,
      host: conn.host,
      port: conn.port,
      username: conn.user,
      authType: mapAuthTypeToPortable(conn.authType),
      persistence: conn.persistence,
      tmuxSocket: conn.tmuxSocket,
      hooksEnabled: conn.injectShellIntegration !== false,
      secrets,
    })
  }

  return { portable, count: portable.length, warnings }
}
