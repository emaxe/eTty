import { Button } from '../../components/base/button/button.js'
import { Modal } from '../../components/base/modal/modal.js'
import { APP_CONFIG } from '../../core/config/app-config.js'
import { filterSessionRows } from './session-rows.js'

const formatTime = new Intl.DateTimeFormat('ru', { dateStyle: 'short', timeStyle: 'short' })
const SSH_ERRORS = {
  'auth-required': 'Открой SSH-вкладку для входа, затем повтори поиск.',
  'host-key': 'Подтверди ключ хоста в обычной SSH-вкладке, затем повтори поиск.',
  'no-tmux': 'На сервере нет tmux.',
  'connection-not-found': 'Подключение больше не существует.',
  unreachable: 'Не получилось связаться с сервером.',
  timeout: 'Сервер не ответил вовремя.'
}

function make(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

export class SessionsDialog {
  constructor({ api, eventBus, getRows, getConnections }) {
    this._api = api
    this._bus = eventBus
    this._getRows = getRows
    this._getConnections = getConnections
    this._timer = null
    this._run = 0
    this._discovered = new Map()
    this._modal = new Modal({ title: 'Мои сессии', size: 'xl', className: 'sessions-dialog', onClose: () => this._closed() })
    this._search = make('input', 'settings-input sessions-search')
    this._search.type = 'search'
    this._search.placeholder = 'Проект, сервер или агент'
    this._search.setAttribute('aria-label', 'Найти сессию')
    this._hosts = make('select', 'settings-input')
    this._hosts.setAttribute('aria-label', 'Сервер SSH')
    this._remote = new Button({ variant: 'default', label: 'Найти сессии tmux', onClick: () => this._fetch() })
    const tools = make('div', 'sessions-tools')
    tools.append(this._search, this._hosts, this._remote.element)
    this._status = make('p', 'sessions-hint')
    this._status.setAttribute('role', 'status')
    this._list = make('ul', 'sessions-list')
    this._modal.body.append(tools, this._status, this._list)
    this._search.addEventListener('input', () => this._render(true))
    this._offOpen = eventBus.on('sessions.open', () => this.open())
    this._offRefresh = eventBus.on('sessions.refresh', () => {
      if (!this._modal.isOpen) return
      if (this._hosts.value) this._fetch()
      else this._render(true)
    })
  }

  open() {
    if (this._modal.isOpen) return
    this._signature = ''
    this._hosts.disabled = false
    this._hosts.replaceChildren(new Option('Выбрать сервер SSH', ''))
    for (const host of this._getConnections()) this._hosts.append(new Option(host.label || 'SSH', host.id))
    this._status.textContent = this._hosts.options.length > 1
      ? 'Открытые вкладки видны сразу. Для списка удалённых сессий выбери сервер.'
      : 'Здесь открытые вкладки. Для удалённых сессий сначала добавь подключение SSH.'
    this._remote.element.disabled = this._hosts.options.length < 2
    this._render(true)
    this._modal.open({ initialFocus: this._search })
    this._timer = setInterval(() => this._render(), APP_CONFIG.SESSIONS_PANEL_REFRESH_MS)
  }

  _closed() {
    clearInterval(this._timer)
    this._timer = null
    this._discovered.clear()
    this._run++
  }

  async _fetch() {
    const id = this._hosts.value
    if (!id) { this._status.textContent = 'Сначала выбери сервер SSH.'; this._hosts.focus(); return }
    const run = ++this._run
    this._remote.element.disabled = true
    this._hosts.disabled = true
    this._status.textContent = 'Получаю список сессий с сервера…'
    try {
      const result = await this._api.sshSessionsList(id, true)
      if (this._run !== run || !this._modal.isOpen) return
      if (!result?.success) {
        this._discovered.delete(id)
        this._status.textContent = SSH_ERRORS[result?.reason] || 'Не удалось прочитать список сессий.'
      } else {
        this._discovered.set(id, result.sessions || [])
        this._status.textContent = result.sessions?.length ? 'Список tmux обновлён.' : 'На этом сервере сессий tmux нет.'
      }
    } catch {
      if (this._run !== run || !this._modal.isOpen) return
      this._discovered.delete(id)
      this._status.textContent = 'Не удалось прочитать список сессий.'
    } finally {
      if (this._run === run && this._modal.isOpen) {
        this._remote.element.disabled = false
        this._hosts.disabled = false
        this._render(true)
        if (document.activeElement === document.body) this._remote.element.focus({ preventScroll: true })
      }
    }
  }

  _render(force = false) {
    const rows = filterSessionRows(this._getRows(this._discovered), this._search.value)
    // Dates are shown at minute precision. Ignore newer PTY bytes within the same minute.
    const signature = JSON.stringify(rows.map(r => ({ ...r, activityAt: r.activityAt && formatTime.format(r.activityAt) })))
    if (!force && this._signature === signature) return
    this._signature = signature
    const focused = this._list.contains(document.activeElement) ? document.activeElement.dataset.sessionId : null
    this._list.replaceChildren()
    if (!rows.length) this._list.append(make('li', 'sessions-hint', 'Нет сессий по этому запросу.'))
    for (const row of rows) {
      const li = make('li', 'session-row')
      const info = make('div', 'session-row-info')
      const name = make('strong', 'session-row-name', row.title)
      const where = make('p','session-row-sub', [row.machine, row.kind, row.project].join(' · '))
      if (row.path) where.title = row.path
      const details = [row.active ? 'Активная вкладка' : row.state, row.agent ? 'Агент: ' + row.agent : 'Агент не определён']
      if (row.activityAt) details.push(row.activityLabel + ': ' + formatTime.format(row.activityAt))
      info.append(name,where,make('p','session-row-sub', details.join(' · ')))
      const go = new Button({ variant: row.active ? 'default' : 'primary', label: row.tabId ? 'Перейти' : 'Подключиться', onClick: () => {
        this._modal.close()
        this._bus.emit('sessions.resume', row)
      } })
      go.element.dataset.sessionId = row.id
      go.element.setAttribute('aria-label', (row.tabId ? 'Перейти: ' : 'Подключиться: ') + row.title)
      li.append(info, go.element)
      this._list.append(li)
      if (row.id === focused) go.element.focus({ preventScroll: true })
    }
    if (focused && !rows.some(r => r.id === focused)) this._search.focus({ preventScroll: true })
  }

  destroy() {
    this._offOpen?.()
    this._offRefresh?.()
    this._closed()
    this._modal.destroy()
  }
}
