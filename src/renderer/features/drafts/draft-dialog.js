import { Modal, hasOpenModal } from '../../components/base/modal/modal.js'
import { Button } from '../../components/base/button/button.js'
import { showToast } from '../../components/toast/toast.js'
import { DRAFT_CONFIG as C, DRAFT_ERRORS } from '../../../shared/draft-config.js'
import { acknowledgeDraftWarnings, removeDraftCopies } from '../../core/draft-batches.js'

const el = (tag, text, cls) => {
  const node = document.createElement(tag)
  if (text != null) node.textContent = text
  if (cls) node.className = cls
  return node
}
const btn = (label, onClick, variant = 'default') => new Button({ label, onClick, variant }).element
const label = item => item.resource
  ? item.resource.path + ' · ' + (item.resource.kind === 'local' ? 'Локальный'
    : item.resource.user + '@' + item.resource.host + ':' + item.resource.port)
  : 'Недоступная запись ' + item.id.slice(0, 8)
const date = n => new Date(n).toLocaleString()
const warningText = warnings => 'Истекает срок ' + warnings.length + ' черновиков. Удаление не ранее ' +
  date(Math.max(Date.now() + C.graceMs, warnings.reduce((min, item) => Math.min(min, item.expiresAt), Infinity))) + '.'

export class DraftDialog {
  constructor({ api, drafts, prepare, apply }) {
    this.api = api
    this.drafts = drafts
    this.prepare = prepare
    this.apply = apply
    this.modal = null
    this.notice = null
    this.seq = 0
    this.items = []
    this.selected = null
    this.preview = null
    this.polling = false
    this.offered = false
    this.batch = []
    this.retryTimer = null
    this.warningRetryTimers = new Set()
    this.destroyed = false
    this.focus = () => {
      if (this.polling) this.retry()
      else void this.poll()
    }
    window.addEventListener('focus', this.focus)
    document.addEventListener('visibilitychange', this.focus)
    this.timer = setInterval(this.focus, C.pollMs)
  }

  retry() {
    if (this.retryTimer !== null || this.destroyed) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.poll()
    }, C.debounceMs)
  }

  async acknowledgeWarnings(warnings, node, isCurrent) {
    // A summary must actually have been painted while the window is visible.
    // Once shown, acknowledging all its exact revisions is safe even if the
    // user dismisses the summary while the sequential IPC chunks are in flight.
    if (!node?.isConnected || document.visibilityState !== 'visible' || !isCurrent() || this.destroyed) {
      this.retry()
      return
    }
    const result = await acknowledgeDraftWarnings(this.api, warnings)
    if (result.ok || this.destroyed) return
    const pending = new Set(result.results.filter(item => !item.ok && ['busy', 'io', 'unavailable'].includes(item.code)).map(item => item.id))
    if (!pending.size) return
    if (!node.isConnected || !isCurrent()) {
      this.retry()
      return
    }
    // Retry only failed revisions, including when a warning is shown in an
    // already-open modal (the ordinary polling loop deliberately skips modals).
    const timer = setTimeout(() => {
      this.warningRetryTimers.delete(timer)
      const remaining = warnings.filter(item => pending.has(item.id))
      void this.acknowledgeWarnings(remaining, node, isCurrent)
    }, C.pollMs)
    this.warningRetryTimers.add(timer)
  }

  clearWarningRetries() {
    for (const timer of this.warningRetryTimers) clearTimeout(timer)
    this.warningRetryTimers.clear()
  }

  async poll() {
    if (this.polling || this.destroyed) return
    if (document.visibilityState !== 'visible' || hasOpenModal() || this.modal) {
      this.retry()
      return
    }
    this.polling = true
    try {
      const result = await this.api.draftList()
      if (!result.ok || this.destroyed) return
      const old = this.items
      this.items = result.items
      const currentIds = new Set(this.items.map(item => item.id))
      for (const item of old) {
        if (!currentIds.has(item.id)) this.drafts.invalidate(item.id)
      }
      const warnings = this.items.filter(x => x.warningDue)
      const previous = this.items.filter(x => !this.drafts.has(x.id))
      if (document.visibilityState !== 'visible' || hasOpenModal() || this.modal) {
        if (warnings.length || (!this.offered && previous.length)) this.retry()
        return
      }
      if (warnings.length) {
        this.showNotice(warningText(warnings), warnings)
        const notice = this.notice
        requestAnimationFrame(() => {
          void this.acknowledgeWarnings(warnings, notice, () => this.notice === notice)
        })
      } else if (!this.offered && previous.length) {
        this.offered = true
        this.showNotice('Доступны черновики: ' + previous.length, [])
      }
    } catch { /* The next polling cycle can recover. */ }
    finally { this.polling = false }
  }

  showNotice(text, warnings) {
    this.notice?.remove()
    this.clearWarningRetries()
    const notice = el('div', null, 'draft-notice')
    notice.setAttribute('role', 'status')
    notice.append(
      el('div', text),
      btn('Посмотреть', () => {
        notice.remove()
        this.notice = null
        void this.open()
      }),
      btn('Позже', () => {
        notice.remove()
        this.notice = null
      }),
    )
    if (warnings.length) {
      notice.append(btn('Удалить…', () => {
        notice.remove()
        this.notice = null
        void this.confirmRemove(warnings)
      }, 'danger'))
    }
    document.body.append(notice)
    this.notice = notice
  }

  async fetch() {
    const result = await this.api.draftList()
    if (!result.ok) throw new Error(result.error || 'Не удалось открыть список')
    this.items = result.items
    return this.items
  }

  async open() {
    if (this.modal || this.destroyed) return
    this.notice?.remove()
    this.notice = null
    this.offered = true
    const modal = new Modal({ title: 'Восстановление черновиков', size: 'xl', onClose: () => this.close() })
    this.modal = modal
    modal.body.textContent = 'Загрузка…'
    modal.open()
    try {
      await this.fetch()
      if (this.modal === modal) this.renderList()
    } catch {
      if (this.modal === modal) modal.body.textContent = 'Не удалось прочитать черновики'
    }
  }

  close() {
    this.seq++
    this.preview = null
    this.selected = null
    this.batch = []
    this.clearWarningRetries()
    const modal = this.modal
    this.modal = null
    modal?.destroy()
  }

  renderList() {
    const modal = this.modal
    if (!modal) return
    this.clearWarningRetries()
    modal.body.replaceChildren()
    modal.footer.replaceChildren()
    modal.footer.hidden = false
    this.preview = null
    this.selected = null
    this.batch = []
    const list = el('div', null, 'draft-list')
    const selected = new Map()
    if (!this.items.length) list.textContent = 'Нет сохранённых черновиков'
    const warnings = this.items.filter(x => x.warningDue)
    if (warnings.length) {
      const warning = el('p', warningText(warnings))
      warning.setAttribute('role', 'alert')
      modal.body.append(warning)
      requestAnimationFrame(() => {
        void this.acknowledgeWarnings(warnings, warning, () => this.modal === modal)
      })
    }
    for (const item of this.items) {
      const row = el('div', null, 'draft-row')
      const box = el('input')
      box.type = 'checkbox'
      box.setAttribute('aria-label', 'Выбрать ' + label(item))
      box.addEventListener('change', () => box.checked ? selected.set(item.id, item) : selected.delete(item.id))
      const caption = label(item) +
        (item.savedAt ? ' · ' + date(item.savedAt) + ' · срок ' + date(item.expiresAt) : '') +
        (item.error ? ' · ' + (DRAFT_ERRORS[item.error] || item.error) : '') +
        (this.drafts.has(item.id) ? ' · открыт' : '')
      row.append(box, btn(caption, () => void this.select(item)))
      list.append(row)
    }
    modal.body.append(list)
    modal.footer.append(
      btn('Восстановить выбранные', () => {
        this.batch = [...selected.values()]
        if (this.batch.length) void this.select(this.batch.shift())
      }),
      btn('Удалить выбранные', () => void this.confirmRemove([...selected.values()]), 'danger'),
      btn('Обновить', async () => {
        await this.fetch()
        this.renderList()
      }),
      btn('Позже', () => this.close()),
    )
  }

  async select(item) {
    const seq = ++this.seq
    const modal = this.modal
    if (!modal) return
    this.selected = item
    this.preview = null
    modal.body.textContent = 'Загрузка…'
    modal.footer.replaceChildren(btn('Назад', () => {
      this.seq++
      this.renderList()
    }))
    let result
    try { result = await this.api.draftOpen({ id: item.id, revision: item.revision }) } catch {}
    if (this.modal !== modal || seq !== this.seq) return
    if (!result?.ok) {
      modal.body.textContent = 'Недоступно: ' + (result?.error || DRAFT_ERRORS.unreadable)
      modal.footer.append(btn('Удалить…', () => this.confirmRemove([item]), 'danger'))
      return
    }
    this.preview = result.entry
    const title = el('p', label(item) + ' · ' + date(item.savedAt))
    const preview = el('textarea', null, 'draft-preview')
    preview.readOnly = true
    preview.value = result.entry.text
    preview.setAttribute('aria-label', 'Текст черновика')
    modal.body.replaceChildren(title, preview)
    modal.footer.append(
      btn('Скопировать текст', () => this.copy(result.entry)),
      btn('Сравнить / восстановить', () => void this.compare(result.entry)),
      btn('Удалить…', () => this.confirmRemove([item]), 'danger'),
    )
    if (this.batch.length) modal.footer.append(btn('Пропустить / следующий', () => void this.select(this.batch.shift())))
  }

  copy(entry) {
    const modal = new Modal({ title: 'Скопировать черновик', onClose: () => modal.destroy() })
    modal.body.textContent = 'Системный буфер обмена может синхронизироваться с другими устройствами.'
    modal.footer.append(btn('Отмена', () => modal.close()), btn('Скопировать', async () => {
      try {
        await navigator.clipboard.writeText(entry.text)
        showToast('Текст скопирован', 'success')
      } catch { showToast('Не удалось скопировать', 'error') }
      modal.close()
    }, 'primary'))
    modal.open()
  }

  async compare(entry) {
    const modal = this.modal
    const seq = ++this.seq
    if (!modal) return
    const result = await this.prepare(entry)
    if (this.modal !== modal || seq !== this.seq) return
    if (!result.ok) {
      showToast(result.error, 'error')
      return
    }
    if (result.choices) {
      const select = el('select')
      select.setAttribute('aria-label', 'Выберите терминал')
      for (const c of result.choices) {
        const option = el('option', c.label)
        option.value = c.id
        select.append(option)
      }
      const choice = new Modal({ title: 'Выберите вкладку', onClose: () => choice.destroy() })
      choice.body.append(select)
      choice.footer.append(btn('Продолжить', () => {
        const id = select.value
        choice.close()
        void this.compareTarget(entry, id)
      }))
      choice.open()
      return
    }
    this.renderCompare(entry, result)
  }

  async compareTarget(entry, id) {
    const seq = ++this.seq
    const modal = this.modal
    const result = await this.prepare(entry, id)
    if (seq !== this.seq || !modal || this.modal !== modal) return
    if (!result.ok) {
      showToast(result.error, 'error')
      return
    }
    this.renderCompare(entry, result)
  }

  renderCompare(entry, result) {
    const modal = this.modal
    if (!modal) return
    const note = el('p', result.matches ? 'Изменения уже есть в файле.'
      : result.dirty ? 'В текущей вкладке есть несохранённые изменения. Сначала решите их судьбу.'
        : result.sameBase ? 'Оригинал совпадает с базовой версией.'
          : 'Оригинал изменён или база неизвестна. Проверьте сравнение.')
    const pair = el('div', null, 'conflict-diff-pair')
    for (const [name, text] of [[result.dirty ? 'Текущий буфер' : 'Текущий файл', result.text],
      ['Черновик · ' + date(entry.savedAt), entry.text]]) {
      const panel = el('div', null, 'conflict-diff-panel')
      const area = el('textarea', null, 'draft-preview')
      area.value = text
      area.readOnly = true
      area.setAttribute('aria-label', name)
      panel.append(el('div', name, 'conflict-diff-label'), area)
      pair.append(panel)
    }
    modal.body.replaceChildren(note, pair)
    modal.footer.replaceChildren(btn('Назад', () => this.select(entry)), btn('Скопировать текст', () => this.copy(entry)))
    if (result.matches) {
      modal.footer.append(btn('Удалить уже сохранённую копию', () => this.confirmRemove([entry]), 'danger'))
    } else if (!result.dirty) {
      modal.footer.append(btn('Применить в редакторе', async () => {
        const token = ++this.seq
        const applied = await this.apply(entry, result, () => this.seq === token && this.modal === modal)
        if (this.seq !== token || this.modal !== modal) return
        if (applied.ok) {
          showToast('Черновик восстановлен в редакторе. Оригинал не изменён.', 'success')
          if (this.batch.length) void this.select(this.batch.shift())
          else this.close()
        } else showToast(applied.error, 'error')
      }, 'primary'))
    }
  }

  async confirmRemove(items) {
    if (!items.length) return
    const confirm = new Modal({ title: 'Удаление черновиков', onClose: () => confirm.destroy() })
    confirm.body.textContent = 'Удалить ' + items.length +
      ' копий? Оригинальные файлы и открытые буферы не изменятся. Удаление нельзя отменить.'
    let removing = false
    const cancel = btn('Отмена', () => confirm.close())
    const remove = btn('Удалить', async () => {
      if (removing) return
      removing = true
      remove.disabled = true
      cancel.disabled = true
      const result = await removeDraftCopies(this.api, items, id => this.drafts.invalidate(id))
      if (!result.ok) {
        const failed = result.results.filter(item => !item.ok).length
        showToast('Не удалено копий: ' + failed + '. Повторите удаление оставшихся.', 'error')
      }
      confirm.close()
      if (this.modal) {
        const removed = new Set(result.results.filter(item => item.ok).map(item => item.id))
        this.items = this.items.filter(item => !removed.has(item.id))
        try { await this.fetch() } catch { showToast('Не удалось обновить список. Повторите обновление.', 'error') }
        this.renderList()
      }
    }, 'danger')
    confirm.footer.append(cancel, remove)
    confirm.open()
  }

  destroy() {
    this.destroyed = true
    this.close()
    this.notice?.remove()
    this.notice = null
    clearInterval(this.timer)
    clearTimeout(this.retryTimer)
    window.removeEventListener('focus', this.focus)
    document.removeEventListener('visibilitychange', this.focus)
  }
}
