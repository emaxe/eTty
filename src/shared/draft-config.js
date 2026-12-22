export const DRAFT_CONFIG = Object.freeze({
  maxTextBytes: 2 * 1024 * 1024,
  maxProfileBytes: 50 * 1024 * 1024,
  maxRecordBytes: 16 * 1024 * 1024,
  debounceMs: 1000,
  maxWaitMs: 5000,
  warningMs: 27 * 86400000,
  retentionMs: 30 * 86400000,
  graceMs: 86400000,
  pollMs: 60000,
  maxPath: 16384,
  maxBatch: 200,
})
export const DRAFT_ERRORS = Object.freeze({
  disabled: 'Защита черновиков выключена',
  unavailable: 'Защищённое хранилище ОС недоступно',
  'too-large': 'Документ превышает 2 МиБ',
  quota: 'Лимит черновиков профиля исчерпан',
  stale: 'Версия черновика изменилась',
  unreadable: 'Черновик невозможно прочитать',
  io: 'Операция с черновиком не выполнена',
  busy: 'Хранилище занято',
  invalid: 'Некорректный запрос черновика',
})
