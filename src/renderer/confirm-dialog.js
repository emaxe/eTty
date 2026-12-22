import { Modal } from './components/base/modal/modal.js'
import { Button } from './components/base/button/button.js'

/**
 * ConfirmDialog — переиспользуемый промис-диалог подтверждения на базе Modal.
 *
 * Использование:
 *   const confirmed = await confirmDialog.open({
 *     title: 'Закрыть вкладку?',
 *     message: 'В этой вкладке выполняется активный процесс. Закрыть вкладку?',
 *   })
 *
 * Одновременно поддерживается только одно открытое окно: повторный вызов `open()`
 * пока диалог уже открыт возвращает `false` без наложения окон.
 */
export class ConfirmDialog {
  constructor() {
    this._resolve = null
    this._buttons = []

    this._modal = new Modal({
      size: 'sm',
      showClose: false,
      className: 'confirm-dialog',
      onClose: () => this._settle(this._cancelValue)
    })

    this._messageEl = document.createElement('p')
    this._messageEl.className = 'confirm-dialog__message'
    this._detailsEl = document.createElement('ul')
    this._detailsEl.className = 'confirm-dialog__details'
    this._modal.body.append(this._messageEl, this._detailsEl)
  }

  /**
   * Открывает диалог и возвращает Promise<boolean> — true при подтверждении,
   * false при отмене (кнопка, Escape, клик по фону).
   * @param {Object} opts
   * @param {string} opts.title
   * @param {string} opts.message
   * @param {string} [opts.confirmText='Закрыть']
   * @param {string} [opts.cancelText='Отмена']
   * @returns {Promise<boolean>}
   */
  open({ title, message, confirmText = 'Закрыть', cancelText = 'Отмена' }) {
    if (this._modal.isOpen) return Promise.resolve(false)

    this._cancelValue = false
    this._messageEl.textContent = message
    this._detailsEl.textContent = ''
    this._detailsEl.hidden = true

    const cancelBtn = new Button({ variant: 'default', label: cancelText, onClick: () => this._modal.close('cancel') })
    const confirmBtn = new Button({ variant: 'danger', label: confirmText, onClick: () => this._confirm(true) })
    this._setButtons([cancelBtn, confirmBtn])

    return new Promise((resolve) => {
      this._resolve = resolve
      this._modal.setTitle(title)
      // Безопасный дефолт фокуса — на кнопке отмены (деструктивное действие не по умолчанию)
      this._modal.open({ initialFocus: cancelBtn.element })
    })
  }

  /**
   * Диалог с произвольным набором действий. Возвращает id выбранного действия;
   * закрытие крестиком/Escape/фоном возвращает cancelId. Фокус по умолчанию — cancelId.
   * @param {Object} opts
   * @param {string} opts.title
   * @param {string} opts.message
   * @param {string[]} [opts.details]
   * @param {Array<{id:string,label:string,variant?:string,cancel?:boolean}>} opts.actions
   * @param {string} [opts.cancelId='cancel']
   * @returns {Promise<string|null>}
   */
  openActions({ title, message, details = [], actions = [], cancelId = 'cancel' }) {
    if (this._modal.isOpen) return Promise.resolve(null)

    this._cancelValue = cancelId
    this._messageEl.textContent = message
    this._detailsEl.textContent = ''
    this._detailsEl.hidden = details.length === 0
    for (const line of details) {
      const li = document.createElement('li')
      li.textContent = line
      this._detailsEl.appendChild(li)
    }

    const buttons = actions.map(action => new Button({
      variant: action.variant || 'default',
      label: action.label,
      onClick: () => this._settle(action.id, true),
    }))
    this._setButtons(buttons)

    const cancelAction = actions.find(a => a.cancel) || actions.find(a => a.id === cancelId)
    const focusBtn = cancelAction
      ? buttons[actions.indexOf(cancelAction)]
      : buttons[0]

    return new Promise((resolve) => {
      this._resolve = resolve
      this._modal.setTitle(title)
      this._modal.open({ initialFocus: focusBtn?.element || null })
    })
  }

  isVisible() {
    return this._modal.isOpen
  }

  _setButtons(buttons) {
    for (const b of this._buttons) b.destroy()
    this._buttons = buttons
    this._modal.footer.textContent = ''
    for (const b of buttons) this._modal.footer.appendChild(b.element)
  }

  _confirm(result) {
    this._settle(result, true)
  }

  _settle(result, close = false) {
    const resolve = this._resolve
    this._resolve = null
    if (close) this._modal.close('action')
    resolve?.(result)
  }

  destroy() {
    this._modal.destroy()
    this._settle(this._cancelValue)
    for (const b of this._buttons) b.destroy()
    this._buttons = []
  }
}
