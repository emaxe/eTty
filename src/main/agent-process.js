// Only already owned local PTYs, never a process scan or argv capture.
export function readAgentProcesses(event, targets, manager, platform = process.platform) {
  if (!event.senderFrame || event.senderFrame !== event.sender?.mainFrame ||
      event.sender.isDestroyed?.() || manager.shuttingDown ||
      !Array.isArray(targets) || targets.length > 64) return []
  return targets.flatMap(target => {
    if (!Number.isSafeInteger(target?.pid) || target.pid <= 0 || typeof target.tabId !== 'string') return []
    const session = manager.getSession(target.pid)
    if (!session || session.webContents !== event.sender || session.tabId !== target.tabId) return []
    let command = null
    if (!session.isSsh && platform !== 'win32') {
      try {
        const value = session.pty.process
        // Linux node-pty returns argv[0] only; normalize an absolute executable
        // path to its exact basename. Never match substrings or return the path.
        if (typeof value === 'string' && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value)) {
          const name = value.startsWith('/') ? value.split('/').at(-1) : value
          if (/^-?[a-zA-Z0-9_.+-]{1,80}$/.test(name)) command = name
        }
      } catch { /* descriptor has gone away */ }
    }
    return [{ pid: target.pid, tabId: target.tabId, command }]
  })
}
