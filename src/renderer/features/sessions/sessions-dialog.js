import { Button } from '../../components/base/button/button.js'
import { Modal } from '../../components/base/modal/modal.js'
import { APP_CONFIG } from '../../core/config/app-config.js'
import { remoteConnectionKey } from '../../../shared/ssh-agent-connection.js'
import { PHASE_LABELS, PHASE_SOURCE_LABELS } from './agent-state.js'
import { filterSessionRows, sessionGroup } from './session-rows.js'

const formatTime = new Intl.DateTimeFormat('ru', { dateStyle: 'short', timeStyle: 'short' })
const SSH_ERRORS = {
  'auth-required': 'Открой SSH-вкладку для входа, затем повтори поиск.',
  'host-key': 'Подтверди ключ хоста в обычной SSH-вкладке, затем повтори поиск.',
  'no-tmux': 'На сервере нет tmux.',
  'connection-not-found': 'Подключение больше не существует.',
  unreachable: 'Не получилось связаться с сервером.',
  timeout: 'Сервер не ответил вовремя.',
  'connection-changed': 'Параметры SSH изменились. Переподключись, затем обнови список.'
}

function make(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

export class SessionsDialog {
  constructor({ api, eventBus, getRows, getConnections, refreshAgents = () => {}, beginRemoteRefresh = () => null, applyRemoteRefresh = () => {}, getHistory = () => [], clearHistory = () => {} }) {
    this._api = api
    this._bus = eventBus
    this._getRows = getRows
    this._getConnections = getConnections
    this._refreshAgents = refreshAgents
    this._beginRemoteRefresh = beginRemoteRefresh
    this._applyRemoteRefresh = applyRemoteRefresh
    this._getHistory = getHistory
    this._filter = 'all'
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
    this._filters = make('div', 'sessions-filters')
    this._buttons = new Map()
    for (const [id, label] of [['all','Все'],['agents','Агенты'],['attention','Внимание'],['working','Работают'],['ready','Готовы'],['other','Остальные']]) {
      const button = new Button({ variant:'default', label, onClick:()=>{this._filter=id;this._render(true)} })
      this._buttons.set(id, {button,label})
      this._filters.append(button.element)
    }
    this._history = make('details','sessions-history')
    const summary = make('summary',null,'История наблюдений')
    summary.tabIndex = 0
    this._historyList = make('ul','sessions-history-list')
    const clear = new Button({variant:'default',label:'Очистить историю',onClick:()=>{clearHistory();this._renderHistory()}})
    this._history.append(summary,clear.element,this._historyList)
    this._modal.body.append(tools, this._status, this._filters, this._list, this._history)
    this._offObserved = eventBus.on('agents.observed',()=>{if(this._modal.isOpen)this._render()})
    this._offHistory = eventBus.on('agents.history-changed',()=>{if(this._modal.isOpen)this._renderHistory()})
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
    this._filter = 'all'
    this._refreshAgents()
    this._render(true)
    this._modal.open({ initialFocus: this._search })
    this._timer = setInterval(() => { this._refreshAgents(); this._render() }, APP_CONFIG.SESSIONS_PANEL_REFRESH_MS)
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
    const connection = this._getConnections().find(c => c.id === id)
    if (!connection) return
    const key = remoteConnectionKey(connection)
    const request = this._beginRemoteRefresh(connection)
    const run = ++this._run
    this._discovered.delete(id)
    this._render(true)
    this._remote.element.disabled = true
    this._hosts.disabled = true
    this._status.textContent = 'Получаю список сессий с сервера…'
    try {
      const result = await this._api.sshSessionsList(id, true, true)
      const current = this._getConnections().find(c => c.id === id)
      if (this._run !== run || !this._modal.isOpen || remoteConnectionKey(current) !== key) return
      if (!result?.success || result.connectionKey !== key) {
        this._discovered.delete(id)
        this._status.textContent = SSH_ERRORS[result?.reason || (result?.success ? 'connection-changed' : '')] || 'Не удалось прочитать список сессий.'
      } else {
        const sessions = (result.sessions || []).map(s => ({ ...s, observedAt: s.observedAt ?? Date.now() }))
        this._discovered.set(id, sessions)
        this._applyRemoteRefresh(request, current, sessions)
        this._status.textContent = sessions.length
          ? sessions.some(s => !s.agentMetadata) ? 'Список tmux обновлён. Для части сессий метаданные панели недоступны.' : 'Список tmux обновлён.'
          : 'На этом сервере сессий tmux нет.'
      }
    } catch {
      if (this._run !== run || !this._modal.isOpen || !this._getConnections().some(c=>c.id===id)) return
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
    const all = filterSessionRows(this._getRows(this._discovered), this._search.value)
    const counts = {all:all.length,agents:all.filter(row=>!!row.agent).length,attention:0,working:0,ready:0,other:0}
    for (const row of all) counts[sessionGroup(row)]++
    for (const [id,{button,label}] of this._buttons) {
      button.element.textContent = label + ' ' + counts[id]
      button.element.setAttribute('aria-pressed', String(this._filter === id))
    }
    this._renderHistory()
    const rows = all.filter(row=>this._filter==='all'||(this._filter==='agents'?!!row.agent:sessionGroup(row)===this._filter))
    // Dates are shown at minute precision. Ignore newer PTY bytes within the same minute.
    const signature = JSON.stringify(rows.map(r => ({ ...r, activityAt: r.activityAt && formatTime.format(r.activityAt), agentState:r.agentState?{...r.agentState,observedAt:formatTime.format(r.agentState.observedAt)}:null })))
    if (!force && this._signature === signature) {
      for (const item of this._list.querySelectorAll('[data-observation-id]')) {
        const row=rows.find(r=>r.id===item.dataset.observationId)
        if (row?.agentState) item.textContent=this._age(row.agentState)
      }
      return
    }
    this._signature = signature
    const scrollTop = this._modal.body.scrollTop
    const focused = this._list.contains(document.activeElement) ? document.activeElement.dataset.sessionId : null
    this._list.replaceChildren()
    if (!rows.length) this._list.append(make('li', 'sessions-hint', 'Нет сессий по этому запросу.'))
    let group = null
    const labels={attention:'Требуют внимания',working:'Работают',ready:'Готовы',other:'Другие сессии'}
    for (const row of rows) {
      const next = sessionGroup(row)
      if (group !== next) {
        this._list.append(make('li','sessions-group-heading',labels[next]))
        group = next
      }
      const li = make('li', 'session-row')
      const info = make('div', 'session-row-info')
      const name = make('strong', 'session-row-name', row.title)
      const where = make('p','session-row-sub', [row.machine, row.kind, row.project].join(' · '))
      if (row.path) where.title = row.path
      const details = [row.active ? 'Активная вкладка' : row.state,
        row.agent ? 'Агент: ' + row.agent : row.selectedAgent ? 'Выбран ' + row.selectedAgent + ' · запуск не подтверждён' : 'Агент не определён']
      if (row.agentState) {
        const observed = row.agentState
        details.push(observed.stale ? 'Последние сведения устарели' : PHASE_LABELS[observed.phase])
        const phaseSourceLabel = PHASE_SOURCE_LABELS[observed.phaseSource]
        if (phaseSourceLabel) details.push(phaseSourceLabel)
        const selfReported = observed.source === 'osc7501' || observed.confidence === 'medium'
        if (selfReported) details.push('со слов CLI')
        const sourceLabel = observed.source === 'tmux' ? 'Процесс панели tmux'
          : observed.source === 'shell' ? 'Оболочка'
          : observed.source === 'osc7501' ? 'Со слов CLI'
          : observed.source === 'none' ? 'Нет подтверждённого процесса'
          : 'Foreground-процесс'
        details.push(sourceLabel + ': ' + formatTime.format(observed.observedAt))
        if (observed.agentId) {
          const identityConfidence = observed.identityConfidence === 'high' ? 'высокая уверенность'
            : observed.source === 'osc7501' ? 'со слов CLI' : 'по снимку'
          details.push('Идентичность: ' + identityConfidence)
          const phaseConfidence = observed.confidence === 'high' ? 'высокая'
            : observed.confidence === 'medium' ? 'средняя' : 'неизвестна'
          details.push('Уверенность фазы: ' + phaseConfidence)
        } else if (observed.phase === 'unknown') details.push('фаза не подтверждена')
      }
      const git = row.gitSummary
      const gitText = git ? ('Рабочее дерево: ' + git.branch + ' · ' + git.files + ' файлов' +
        (git.additions == null ? '' : ' · +' + git.additions) + (git.deletions == null ? '' : ' / −' + git.deletions)) : 'Git: нет данных'
      if (row.activityAt) details.push(row.activityLabel + ': ' + formatTime.format(row.activityAt))
      info.append(name,where,make('p','session-row-sub', details.join(' · ')),make('p','session-row-sub', gitText))
      if (row.agentState) {
        const age = make('p','session-row-sub',this._age(row.agentState))
        age.dataset.observationId=row.id
        info.append(age)
      }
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
    this._modal.body.scrollTop = scrollTop
  }

  _age(value) {
    const hasPhaseAge = value.phaseObservedAt != null
    const base = hasPhaseAge ? value.phaseObservedAt : value.observedAt
    const seconds=Math.max(0,Math.floor((Date.now()-base)/1000))
    const age=seconds<60?seconds+' с назад':Math.floor(seconds/60)+' мин назад'
    return (hasPhaseAge ? 'Фаза: ' : 'Наблюдение: ')+age
  }

  _renderHistory() {
    const entries = this._getHistory()
    const available = this._getRows(this._discovered)
    const targets = new Map(available.map(r=>[r.tabId,r]))
    const signature = JSON.stringify(entries.map(e=>[e,targets.get(e.tabId)?.generation]))
    if (signature === this._historySignature) return
    this._historySignature = signature
    this._historyList.replaceChildren()
    if (!entries.length) this._historyList.append(make('li','sessions-hint','Нет наблюдений за эту работу приложения.'))
    for (const entry of [...entries].reverse()) {
      const item=make('li','session-history-item')
      let historyText=formatTime.format(entry.at)+' · '+entry.agentId+' · '+PHASE_LABELS[entry.phase]
      if (entry.phaseSource === 'osc7501') historyText += ' · OSC 7501'
      if (entry.confidence === 'medium') historyText += ' · со слов CLI'
      item.append(make('span','session-row-sub',historyText))
      const target=targets.get(entry.tabId)
      const go=new Button({variant:'default',label:'Перейти',onClick:()=>{
        const current=this._getRows(this._discovered).find(r=>r.tabId===entry.tabId&&r.connected&&r.generation===entry.generation)
        if (!current) return
        this._modal.close();this._bus.emit('sessions.resume',current)
      }})
      go.element.disabled=!(target?.connected&&target.generation===entry.generation)
      item.append(go.element)
      this._historyList.append(item)
    }
  }

  destroy() {
    this._offObserved?.()
    this._offHistory?.()
    this._offOpen?.()
    this._offRefresh?.()
    this._closed()
    this._modal.destroy()
  }
}
