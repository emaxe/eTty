/**
 * Выбор действия по строке «Мои сессии».
 * Существующая вкладка ищется по tabId повторно; отключённая именованная tmux-вкладка
 * переподключается только в resumeOnly-режиме (attach-session -t =name), без new-session.
 */

export function isNamedTmuxTab(tab) {
  return tab?.ssh?.persistence === 'tmux' && !!tab.ssh.sessionName
}

export function resumeSessionRow(row, deps = {}) {
  const { tabs = [], switchTo, connectSshTab, connectSsh, focusTerminal, notify, refreshList } = deps
  if (!row) return { action: 'none' }

  if (row.tabId) {
    const tab = tabs.find(t => t.tabId === row.tabId)
    if (!tab) {
      notify?.('Эта вкладка уже закрыта')
      refreshList?.()
      return { action: 'missing' }
    }
    const index = tabs.indexOf(tab)
    if (tab.ssh && tab.pid == null && isNamedTmuxTab(tab)) {
      // До switchTo: переключение само может запустить lazy-connect.
      tab.ssh.resumeOnly = true
    }
    switchTo?.(index)
    if (tab.ssh && tab.pid == null) {
      if (!tab._sshConnecting) connectSshTab?.(tab)
      return { action: 'switch-connect', tab, resumeOnly: tab.ssh.resumeOnly === true }
    }
    if (focusTerminal) focusTerminal(tab)
    else tab.term?.focus?.()
    return { action: 'switch', tab }
  }

  if (!row.connectionId || !row.sessionName) {
    notify?.('Не удалось определить цель сессии')
    refreshList?.()
    return { action: 'missing' }
  }
  connectSsh?.({
    connectionId: row.connectionId,
    persistence: 'tmux',
    sessionName: row.sessionName,
    resumeOnly: true,
  })
  return { action: 'connect-remote', connectionId: row.connectionId, sessionName: row.sessionName }
}
