import { spawnSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, link, readFile, readdir, rm, writeFile, mkdir, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: 'electron:mock', shortCircuit: true }
    if (specifier === 'electron-log') return { url: 'electron-log:mock', shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'electron:mock') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const app = { getPath: () => globalThis.__ettyUserData }
          export const safeStorage = {
            isEncryptionAvailable: () => true,
            encryptString: (plain) => Buffer.from('enc:' + plain, 'utf8'),
            decryptString: (buf) => {
              const text = buf.toString('utf8')
              if (!text.startsWith('enc:')) throw new Error('bad secret')
              return text.slice(4)
            }
          }
          export const dialog = {
            showErrorBox() {},
            showSaveDialog: (...args) => globalThis.__ettyDialogSave ? globalThis.__ettyDialogSave(...args) : { canceled: true },
            showOpenDialog: (...args) => globalThis.__ettyDialogOpen ? globalThis.__ettyDialogOpen(...args) : { canceled: true, filePaths: [] }
          }
          export class BrowserWindow {
            static fromWebContents() { return null }
          }
        `,
      }
    }
    if (url === 'electron-log:mock') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `const noop = () => {}
          export default { info: noop, warn: noop, error: noop, debug: noop }
        `,
      }
    }
    return nextLoad(url, context)
  },
})

const root = await mkdtemp(join(tmpdir(), 'etty-risk-backup-'))
globalThis.__ettyUserData = root

after(async () => {
  delete globalThis.__ettyUserData
  delete globalThis.__ettyDialogSave
  delete globalThis.__ettyDialogOpen
  await rm(root, { recursive: true, force: true })
})

const { CONFIG_VERSION, getConfigDefaults } = await import('../config-schema.js')
const {
  buildBackupPayload,
  serializeBackup,
  parseBackup,
} = await import('../backup/backup-format.js')
const { decryptEttyx } = await import('../ssh/ettyx-format.js')
const { buildPortableConnectionsFromStore } = await import('../backup/portable-connections.js')
const { planThemeImport } = await import('../backup/theme-import.js')
const { atomicWrite, createImportJournal } = await import('../backup/import-journal.js')
const sshStore = await import('../ssh-store.js')
const settingsBackup = await import('../settings-backup.js')
const themeLoader = await import('../theme-loader.js')
const { registerSettingsHandlers } = await import('../ipc-handlers/settings-handlers.js')
const { registerSshHandlers } = await import('../ipc-handlers/ssh-handlers.js')
const { IPC_CHANNELS } = await import('../../shared/ipc-channels.js')
const { SettingsPage } = await import('../../renderer/settings-page.js')
const { SshPanel } = await import('../../renderer/features/ssh/ssh-panel.js')

const userDir = () => join(root, 'eTty')
const themesDir = () => join(userDir(), 'themes')

async function resetProfile() {
  await rm(userDir(), { recursive: true, force: true })
  await mkdir(userDir(), { recursive: true })
}

beforeEach(resetProfile)

function makeTheme(id, name = id) {
  return {
    id,
    name,
    ui: { bg: '#000', surface: '#111', border: '#222', muted: '#333', text: '#eee', subtext: '#ddd', accent: '#00f', green: '#0f0', red: '#f00', hover: '#333' },
    terminal: {
      background: '#000', foreground: '#eee', cursor: '#eee', selectionBackground: '#333',
      black: '#000', red: '#f00', green: '#0f0', yellow: '#ff0', blue: '#00f', magenta: '#f0f', cyan: '#0ff', white: '#fff',
      brightBlack: '#333', brightRed: '#f00', brightGreen: '#0f0', brightYellow: '#ff0',
      brightBlue: '#00f', brightMagenta: '#f0f', brightCyan: '#0ff', brightWhite: '#fff',
    },
    editor: {
      bg: '#000', text: '#eee', gutterBg: '#111', lineNumber: '#333', activeLine: '#222', selection: '#333', cursor: '#eee',
      keyword: '#00f', string: '#0f0', number: '#ff0', comment: '#333', function: '#0ff', type: '#f0f',
      variable: '#eee', operator: '#eee', property: '#eee', tag: '#f00', attribute: '#ff0', bracket: '#ddd',
    },
  }
}

function sampleConfig() {
  const config = getConfigDefaults()
  config.appearance.theme = 'etty-dark'
  config.appearance.themeMode = 'auto'
  return config
}

function encodeSecret(plain) {
  return Buffer.from('enc:' + plain, 'utf8').toString('base64')
}

async function writeStore(connections) {
  await writeFile(join(userDir(), 'ssh-connections.json'), JSON.stringify({ version: 1, connections }, null, 2))
}

function keyProfile(id, label, privateKeyPath, extra = {}) {
  return {
    id,
    label,
    host: 'secret-host.internal',
    port: 22,
    user: 'login-user-secret',
    authType: 'key',
    privateKeyPath,
    extraArgs: '',
    injectShellIntegration: true,
    persistence: 'off',
    tmuxSocket: 'etty',
    secret: null,
    ...extra,
  }
}

async function writeBackupFile(themes, connections = undefined, config = sampleConfig()) {
  const payload = buildBackupPayload({ config, themes, connections })
  const path = join(root, `backup-${Math.random().toString(36).slice(2)}.ettybackup`)
  await writeFile(path, serializeBackup(payload))
  return path
}

function captureHandlers(register, deps) {
  const handlers = new Map()
  register({
    handle: (channel, fn) => handlers.set(channel, fn),
    on: () => {},
  }, deps)
  return handlers
}

// ——— B1: сбор предупреждений, секреты, обратное чтение ———

test('B1: warnings only for selected missing/empty key profiles, no secret leak, both formats round-trip', async () => {
  await resetProfile()
  const keysDir = join(root, 'keys-b1')
  await mkdir(keysDir, { recursive: true })
  const validPath = join(keysDir, 'valid-secret.pem')
  const emptyPath = join(keysDir, 'empty-secret.pem')
  const missingPath = join(keysDir, 'missing-secret.pem')
  const excludedPath = join(keysDir, 'excluded-secret.pem')
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nTEST_PEM_SECRET_123\n-----END OPENSSH PRIVATE KEY-----'
  await writeFile(validPath, pem)
  await writeFile(emptyPath, '')

  const passwordSecret = 'PASSWORD_SECRET_9'
  const passphraseSecret = 'PASSPHRASE_SECRET_7'
  await writeStore([
    keyProfile('staging-id', 'staging', validPath, { secret: encodeSecret(passphraseSecret) }),
    keyProfile('missing-id', 'missing-key', missingPath),
    keyProfile('empty-id', 'empty-key', emptyPath),
    {
      id: 'password-id',
      label: 'password-profile',
      host: 'secret-host.internal',
      port: 22,
      user: 'login-user-secret',
      authType: 'password',
      privateKeyPath: '',
      extraArgs: '',
      injectShellIntegration: true,
      persistence: 'off',
      tmuxSocket: 'etty',
      secret: encodeSecret(passwordSecret),
    },
    keyProfile('excluded-id', 'excluded-key', excludedPath),
  ])

  const selected = await sshStore.buildPortableConnections({
    ids: ['staging-id', 'missing-id', 'empty-id', 'password-id'],
    includePrivateKeys: true,
  })
  assert.equal(selected.count, 4, 'connectionsCount включает неполные профили')
  assert.equal(selected.portable.length, 4)
  assert.equal(selected.warnings.length, 2, 'предупреждения только для выбранных key-профилей с проблемой')
  assert.ok(selected.warnings.some(w => w.includes('Профиль missing-key — ключ не включён')))
  assert.ok(selected.warnings.some(w => w.includes('Профиль empty-key — ключ не включён')))
  assert.ok(!selected.warnings.some(w => w.includes('staging')))
  assert.ok(!selected.warnings.some(w => w.includes('password-profile')))
  assert.ok(!selected.warnings.some(w => w.includes('excluded-key')))

  const byId = new Map(selected.portable.map(item => [item.id, item]))
  assert.equal(byId.get('staging-id').secrets.privateKeyPem, pem)
  assert.equal(byId.get('staging-id').secrets.passphrase, passphraseSecret)
  assert.equal('privateKeyPem' in byId.get('missing-id').secrets, false)
  assert.equal('privateKeyPem' in byId.get('empty-id').secrets, false, 'пустой PEM не добавляется')
  assert.equal(byId.get('password-id').secrets.password, passwordSecret)
  assert.equal(byId.get('missing-id').authType, 'privateKey')
  assert.equal(byId.get('missing-id').label, 'missing-key')

  const allSelected = await sshStore.buildPortableConnections({ includePrivateKeys: true })
  assert.equal(allSelected.count, 5)
  assert.equal(allSelected.warnings.length, 3, 'без ids проверяются все key-профили')
  assert.ok(allSelected.warnings.some(w => w.includes('excluded-key')))

  const withoutKeys = await sshStore.buildPortableConnections({ includePrivateKeys: false })
  assert.equal(withoutKeys.warnings.length, 0, 'сознательный экспорт без ключей не даёт предупреждений')
  assert.equal(withoutKeys.count, 5)
  assert.ok(withoutKeys.portable.every(item => !('privateKeyPem' in item.secrets)))

  const publicWarnings = JSON.stringify(selected.warnings)
  for (const secret of [validPath, emptyPath, missingPath, excludedPath, pem, passphraseSecret, passwordSecret, 'login-user-secret', 'secret-host.internal']) {
    assert.ok(!publicWarnings.includes(secret), `предупреждения не содержат секрет/путь: ${secret.slice(0, 20)}`)
  }

  // .ettyx: warnings рядом с данными, штатный парсер читает обратно
  const ettyx = await sshStore.exportConnectionsPayload({
    ids: ['staging-id', 'missing-id', 'empty-id', 'password-id'],
    passphrase: 'export-pass-123',
    includePrivateKeys: true,
  })
  assert.equal(ettyx.success, true)
  assert.equal(ettyx.count, 4)
  assert.equal(ettyx.warnings.length, 2)
  assert.ok(!JSON.stringify(ettyx).includes(passphraseSecret))
  const ettyxPlain = decryptEttyx(ettyx.fileContents, 'export-pass-123')
  assert.equal(ettyxPlain.connections.length, 4)
  const ettyxById = new Map(ettyxPlain.connections.map(item => [item.id, item]))
  assert.equal(ettyxById.get('staging-id').secrets.privateKeyPem, pem)
  assert.equal('privateKeyPem' in ettyxById.get('missing-id').secrets, false)
  assert.equal(ettyxById.get('password-id').secrets.password, passwordSecret)

  // .ettybackup: объединение config/themes/connection warnings, штатный parseBackup
  await writeFile(join(userDir(), 'config.json'), JSON.stringify(sampleConfig(), null, 2))
  await mkdir(themesDir(), { recursive: true })
  await writeFile(join(themesDir(), 'broken.json'), '{ not json')
  const backup = await settingsBackup.createBackup({ includeConnections: true, includePrivateKeys: true })
  assert.equal(backup.connectionsCount, 5)
  assert.equal(backup.payload.connections.length, 5)
  assert.ok(backup.warnings.some(w => w.includes('broken.json')), 'предупреждения тем объединены')
  assert.ok(backup.warnings.some(w => w.includes('Профиль missing-key')))
  assert.ok(backup.warnings.some(w => w.includes('Профиль excluded-key')))
  const backupContents = settingsBackup.serializeBackupFile(backup.payload, 'export-pass-123')
  const parsedBackup = parseBackup(backupContents, 'export-pass-123')
  assert.equal(parsedBackup.connections.length, 5)
  const parsedById = new Map(parsedBackup.connections.map(item => [item.id, item]))
  assert.equal(parsedById.get('staging-id').secrets.privateKeyPem, pem)
  assert.equal('privateKeyPem' in parsedById.get('missing-id').secrets, false)
  assert.equal(parsedBackup.config.version, CONFIG_VERSION)
})

test('B1: fake readFile EACCES produces warning without path, exception or secrets in logs', async () => {
  const path = join(root, 'keys-eacces', 'forbidden-secret.pem')
  const logs = []
  const result = await buildPortableConnectionsFromStore({
    connections: [keyProfile('eacces-id', 'staging', path, { secret: encodeSecret('PASSPHRASE_SECRET_7') })],
    includePrivateKeys: true,
    decryptSecret: encoded => encoded ? Buffer.from(encoded, 'base64').toString('utf8').slice(4) : null,
    readKeyFile: async () => {
      const error = new Error('EACCES: permission denied, open ' + path)
      error.code = 'EACCES'
      throw error
    },
    logKeyError: (id, code) => logs.push([id, code]),
  })
  assert.equal(result.warnings.length, 1)
  assert.ok(result.warnings[0].includes('Профиль staging — ключ не включён'))
  assert.equal('privateKeyPem' in result.portable[0].secrets, false)
  const visible = JSON.stringify({ warnings: result.warnings, logs })
  assert.ok(!visible.includes('forbidden-secret.pem'))
  assert.ok(!visible.includes('EACCES: permission denied'))
  assert.ok(!visible.includes('PASSPHRASE_SECRET_7'))
  assert.deepEqual(logs, [['eacces-id', 'EACCES']])
})

test('B1: fatal storage read error is not turned into a successful export', async () => {
  await resetProfile()
  await mkdir(join(userDir(), 'ssh-connections.json'), { recursive: true })
  await assert.rejects(() => sshStore.buildPortableConnections({ includePrivateKeys: true }))
  const result = await sshStore.exportConnectionsPayload({ passphrase: 'export-pass-123', includePrivateKeys: true })
  assert.equal(result.success, false)
  assert.equal('fileContents' in result, false)
  assert.ok(!String(result.error).includes(root))
  await assert.rejects(() => settingsBackup.createBackup({ includeConnections: true }))
})

// ——— B2/B3: handlers and renderer warning UI ———

test('11a/B2/B3: IPC handlers return warnings only after write, never the .ettyx payload, preserve cancel/error', async () => {
  await resetProfile()
  await writeFile(join(userDir(), 'config.json'), JSON.stringify(sampleConfig(), null, 2))
  const missingPath = join(root, 'keys-handlers', 'missing.pem')
  await writeStore([keyProfile('missing-id', 'staging', missingPath)])

  // Settings backup handler
  const settingsHandlers = captureHandlers(registerSettingsHandlers, {
    loadSettings: async () => ({}),
    saveSettings: async () => ({ success: true }),
    settingsBackup,
  })
  const settingsExport = settingsHandlers.get(IPC_CHANNELS.SETTINGS_BACKUP_EXPORT)
  const backupPath = join(root, 'handler-backup.ettybackup')
  globalThis.__ettyDialogSave = async () => ({ canceled: false, filePath: backupPath })
  const backupResult = await settingsExport({ sender: {} }, {
    includeConnections: true,
    includePrivateKeys: true,
    passphrase: 'passphrase-123',
  })
  assert.equal(backupResult.success, true)
  assert.equal(backupResult.warnings.length, 1)
  assert.ok(!('payload' in backupResult))
  const parsed = parseBackup(await readFile(backupPath, 'utf8'), 'passphrase-123')
  assert.equal(parsed.connections.length, 1)

  const canceledPath = join(root, 'handler-canceled.ettybackup')
  globalThis.__ettyDialogSave = async () => ({ canceled: true })
  const canceledResult = await settingsExport({ sender: {} }, { includeConnections: false, passphrase: '' })
  assert.deepEqual(canceledResult, { success: false, canceled: true })
  await assert.rejects(readFile(canceledPath, 'utf8'), { code: 'ENOENT' })

  globalThis.__ettyDialogSave = async () => ({ canceled: false, filePath: join(root, 'missing-dir', 'x.ettybackup') })
  const failedResult = await settingsExport({ sender: {} }, { includeConnections: false, passphrase: '' })
  assert.equal(failedResult.success, false)
  assert.equal(failedResult.canceled, undefined)

  // SSH .ettyx handler
  const sshHandlers = captureHandlers(registerSshHandlers, {
    sshStore,
    sshSessionRegistry: { get: () => null },
    sshConnectionMasters: {},
  })
  const sshExport = sshHandlers.get(IPC_CHANNELS.SSH_EXPORT_CONNECTIONS)
  const ettyxPath = join(root, 'handler-connections.ettyx')
  globalThis.__ettyDialogSave = async () => ({ canceled: false, filePath: ettyxPath })
  const ettyxResult = await sshExport({ sender: {} }, {
    passphrase: 'passphrase-123',
    includePrivateKeys: true,
  })
  assert.equal(ettyxResult.success, true)
  assert.equal(ettyxResult.count, 1)
  assert.equal(ettyxResult.warnings.length, 1)
  assert.ok(!('fileContents' in ettyxResult))
  assert.ok(!('payload' in ettyxResult))
  const decrypted = decryptEttyx(await readFile(ettyxPath, 'utf8'), 'passphrase-123')
  assert.equal(decrypted.connections.length, 1)
  assert.equal('privateKeyPem' in decrypted.connections[0].secrets, false)

  globalThis.__ettyDialogSave = async () => ({ canceled: true })
  assert.deepEqual(await sshExport({ sender: {} }, { passphrase: 'passphrase-123' }), { success: false, canceled: true })

  globalThis.__ettyDialogSave = async () => ({ canceled: false, filePath: join(root, 'missing-dir', 'x.ettyx') })
  const ettyxError = await sshExport({ sender: {} }, { passphrase: 'passphrase-123' })
  assert.equal(ettyxError.success, false)
  assert.equal(ettyxError.canceled, undefined)
})

test('B2/B3: export UI shows persistent warning dialog with scrollable text list and missing field as empty', async () => {
  const page = Object.create(SettingsPage.prototype)
  page._backupBusy = false
  page._config = { agents: { proxy: '' } }
  page._flushSettings = async () => {}
  page._backupDialog = { openExport: async () => ({ includeConnections: true, includePrivateKeys: true, passphrase: 'passphrase-123' }) }
  let captured = null
  page._showExportWarnings = (warnings, details) => { captured = { warnings, details } }
  page._api = {
    settingsBackupExport: async () => ({
      success: true,
      themesCount: 1,
      connectionsCount: 1,
      warnings: ['Профиль <img src=x onerror=alert(1)> — ключ не включён. На другом устройстве потребуется указать его вручную', 'Тема «x» требует внимания'],
    }),
  }
  await page._exportBackup()
  assert.equal(captured.warnings.length, 2)
  assert.ok(captured.warnings[0].includes('<img src=x'))
  assert.equal(page._backupBusy, false)

  // Непустые предупреждения рендерятся только через textContent, со скроллом и кнопкой действия
  await withFakeDom(async doc => {
    page._exportWarningsModal = null
    page._showExportWarnings = SettingsPage.prototype._showExportWarnings
    page._showExportWarnings(captured.warnings, captured.details)
    const elements = collectElements(doc.body)
    const title = elements.find(el => el.classList.contains('modal__title'))
    assert.equal(title.textContent, 'Файл сохранён с предупреждениями')
    const list = elements.find(el => el.classList.contains('settings-backup-warnings'))
    assert.equal(list.style.overflowY, 'auto')
    assert.equal(list.children.length, 2)
    assert.equal(list.children[0].textContent, captured.warnings[0], 'HTML в имени профиля остаётся текстом')
    assert.equal(list.children[0].innerHTML, '')
    const okSpan = elements.find(el => el.classList.contains('btn__label') && el.textContent === 'Понятно')
    assert.ok(okSpan, 'есть действие пользователя')
    assert.ok(page._exportWarningsModal)
    clickButton(okSpan.parentNode)
    assert.equal(page._exportWarningsModal, null)
  })

  // Отсутствие поля warnings = пустой массив, показывается обычный успех
  await withFakeDom(async doc => {
    captured = null
    page._showExportWarnings = (warnings) => { captured = warnings }
    page._api.settingsBackupExport = async () => ({ success: true, themesCount: 2, connectionsCount: 0 })
    await page._exportBackup()
    assert.equal(captured, null)
    const toast = collectElements(doc.body).find(el => el.classList.contains('app-toast'))
    assert.ok(toast.textContent.includes('Настройки экспортированы'))
  })

  // Отмена и ошибка записи не показывают успех/предупреждения
  let warningsShown = false
  page._showExportWarnings = () => { warningsShown = true }
  page._api.settingsBackupExport = async () => ({ success: false, canceled: true })
  await page._exportBackup()
  assert.equal(warningsShown, false)
  await withFakeDom(async doc => {
    page._api.settingsBackupExport = async () => ({ success: false, error: 'disk full' })
    await page._exportBackup()
    assert.equal(warningsShown, false)
    const toast = collectElements(doc.body).find(el => el.classList.contains('app-toast'))
    assert.ok(toast.textContent.includes('disk full'))
  })
})

test('B2/B3: SSH panel warnings dialog, no-profile export does not call API, cancel/error no success', async () => {
  const panel = Object.create(SshPanel.prototype)
  panel._connections = [{
    id: 'c1',
    label: '<b>staging</b>',
    host: 'example.com',
    port: 22,
    user: 'deploy',
    authType: 'key',
    privateKeyPath: '/missing/key',
  }]
  panel._ettyxDialog = { openExport: async () => ({ passphrase: 'passphrase-123', includePrivateKeys: true }) }
  const toasts = []
  panel._showToast = (message, type = 'error') => toasts.push({ message, type })
  let warningCall = null
  panel._showExportWarnings = (count, warnings) => { warningCall = { count, warnings } }
  panel._api = {
    sshExportConnections: async () => ({
      success: true,
      count: 1,
      warnings: ['Профиль <b>staging</b> — ключ не включён. На другом устройстве потребуется указать его вручную'],
    }),
  }
  await panel._exportConnections()
  assert.equal(warningCall.count, 1)
  assert.equal(warningCall.warnings.length, 1)
  assert.equal(toasts.length, 0, 'вместо обычного успеха показывается предупреждение')

  // Реальная отрисовка диалога: HTML-имя профиля — текст, список прокручивается
  await withFakeDom(async doc => {
    panel._exportWarningModal = null
    panel._showExportWarnings = SshPanel.prototype._showExportWarnings
    panel._showExportWarnings(warningCall.count, warningCall.warnings)
    const elements = collectElements(doc.body)
    const title = elements.find(el => el.classList.contains('modal__title'))
    assert.equal(title.textContent, 'Файл сохранён с предупреждениями')
    const list = elements.find(el => el.classList.contains('settings-backup-warnings'))
    assert.equal(list.style.overflowY, 'auto')
    assert.equal(list.children[0].textContent, warningCall.warnings[0])
    assert.equal(list.children[0].innerHTML, '')
    const okSpan = elements.find(el => el.classList.contains('btn__label') && el.textContent === 'Понятно')
    assert.ok(okSpan)
    clickButton(okSpan.parentNode)
    assert.equal(panel._exportWarningModal, null)
  })

  // Полный успех без поля warnings — обычное уведомление
  warningCall = null
  toasts.length = 0
  panel._showExportWarnings = (count, warnings) => { warningCall = { count, warnings } }
  panel._api.sshExportConnections = async () => ({ success: true, count: 1 })
  await panel._exportConnections()
  assert.equal(warningCall, null)
  assert.equal(toasts[0].type, 'success')
  assert.ok(toasts[0].message.includes('Экспортировано 1'))

  // Отмена и ошибка не показывают успех
  toasts.length = 0
  panel._api.sshExportConnections = async () => ({ success: false, canceled: true })
  await panel._exportConnections()
  assert.equal(toasts.length, 0)
  panel._api.sshExportConnections = async () => ({ success: false, error: 'disk full' })
  await panel._exportConnections()
  assert.equal(toasts.length, 1)
  assert.equal(toasts[0].type, 'error')

  // Без профилей не обращается к API (и не читает ключи)
  let called = false
  panel._connections = []
  panel._api.sshExportConnections = async () => { called = true; return { success: true, count: 0 } }
  await panel._exportConnections()
  assert.equal(called, false)
})

// ——— B4-B6: коллизии имён файлов тем ———

test('B4: new theme with occupied id-independent filename gets suffix; re-import updates it, no third copy', async () => {
  await mkdir(themesDir(), { recursive: true })
  const originalBytes = Buffer.from(JSON.stringify(makeTheme('my-ocean', 'Existing Ocean'), null, 2))
  await writeFile(join(themesDir(), 'ocean.json'), originalBytes)

  const firstBackup = await writeBackupFile([makeTheme('ocean', 'New Ocean')])
  const first = await settingsBackup.prepareBackupFile({ path: firstBackup })
  assert.equal(first.summary.themes.add, 1)
  assert.equal(first.plan.themePlan.placements[0].fileName, 'ocean-2.json')
  await settingsBackup.applyBackupPlan(first.plan)

  assert.deepEqual(await readFile(join(themesDir(), 'ocean.json')), originalBytes, 'исходный файл не изменён')
  const loaded = await themeLoader.loadThemes()
  assert.equal(loaded.themes.get('my-ocean').name, 'Existing Ocean')
  assert.equal(loaded.themes.get('ocean').name, 'New Ocean')
  assert.equal((await readdir(themesDir())).filter(name => name.startsWith('ocean') && name.endsWith('.json')).length, 2)

  const secondBackup = await writeBackupFile([makeTheme('ocean', 'Updated Ocean')])
  const second = await settingsBackup.prepareBackupFile({ path: secondBackup })
  assert.equal(second.summary.themes.add, 0, 'повторный импорт — обновление, не добавление')
  await settingsBackup.applyBackupPlan(second.plan)

  assert.deepEqual(await readFile(join(themesDir(), 'ocean.json')), originalBytes)
  assert.equal(JSON.parse(await readFile(join(themesDir(), 'ocean-2.json'), 'utf8')).name, 'Updated Ocean')
  await assert.rejects(readFile(join(themesDir(), 'ocean-3.json'), 'utf8'), { code: 'ENOENT' })
  const reloaded = await themeLoader.loadThemes()
  assert.equal(reloaded.themes.get('ocean').name, 'Updated Ocean')
  assert.equal(reloaded.themes.get('my-ocean').name, 'Existing Ocean')
})

test('B5: occupied names with case-insensitive collision and broken JSON; both orders unique and original bytes intact', async () => {
  const originals = {
    'ocean.json': '{ broken json',
    'ocean-2.json': JSON.stringify({ id: '', name: 'broken-but-json' }),
    'OCEAN-3.JSON': JSON.stringify(makeTheme('other-theme', 'Other')),
  }
  const backupThemes = [makeTheme('ocean', 'First'), makeTheme('ocean-4', 'Second')]

  for (const order of [backupThemes, [...backupThemes].reverse()]) {
    await resetProfile()
    await mkdir(themesDir(), { recursive: true })
    for (const [name, content] of Object.entries(originals)) {
      await writeFile(join(themesDir(), name), content)
    }
    const backup = await writeBackupFile(order)
    const prepared = await settingsBackup.prepareBackupFile({ path: backup })
    await settingsBackup.applyBackupPlan(prepared.plan)

    for (const [name, content] of Object.entries(originals)) {
      assert.equal(await readFile(join(themesDir(), name), 'utf8'), content, `исходный ${name} не изменён`)
    }
    const names = await readdir(themesDir())
    const added = names.filter(name => !(name in originals))
    assert.equal(added.length, 2, 'добавлены ровно две темы')
    assert.equal(new Set(added.map(name => name.toLowerCase())).size, 2, 'имена уникальны без учёта регистра')
    const loaded = await themeLoader.loadThemes()
    assert.equal(loaded.themes.get('ocean').name, 'First')
    assert.equal(loaded.themes.get('ocean-4').name, 'Second')
  }
})

test('B6: write failure after first theme and normal undo restore original composition', async () => {
  // Искусственная ошибка после первой записи темы — журнал откатывает всё
  const initialConfig = JSON.stringify(sampleConfig(), null, 2)
  await writeFile(join(userDir(), 'config.json'), initialConfig)
  await mkdir(themesDir(), { recursive: true })
  const baseBytes = Buffer.from(JSON.stringify(makeTheme('base', 'Base'), null, 2))
  await writeFile(join(themesDir(), 'base.json'), baseBytes)

  const failingBackup = await writeBackupFile([makeTheme('base', 'Base changed'), makeTheme('alpha', 'Alpha')])
  const failingPlan = await settingsBackup.prepareBackupFile({ path: failingBackup })
  let writes = 0
  const deps = {
    atomicWrite: async (file, data) => {
      writes += 1
      if (writes > 1) throw new Error('disk error after first write')
      return atomicWrite(file, data)
    },
    link: async (staged, file) => {
      writes += 1
      if (writes > 1) throw new Error('disk error after first write')
      return link(staged, file)
    },
  }
  await assert.rejects(() => settingsBackup.applyBackupPlan(failingPlan.plan, deps), /disk error after first write/)
  assert.equal(await readFile(join(userDir(), 'config.json'), 'utf8'), initialConfig, 'конфиг восстановлен')
  assert.deepEqual(await readFile(join(themesDir(), 'base.json')), baseBytes, 'прежняя тема не уничтожена')
  await assert.rejects(readFile(join(themesDir(), 'alpha.json'), 'utf8'), { code: 'ENOENT' })

  // Штатный откат успешного импорта возвращает исходный состав
  await resetProfile()
  await writeFile(join(userDir(), 'config.json'), initialConfig)
  await mkdir(themesDir(), { recursive: true })
  await writeFile(join(themesDir(), 'base.json'), baseBytes)
  const successBackup = await writeBackupFile([makeTheme('base', 'Base changed'), makeTheme('alpha', 'Alpha')])
  const successPlan = await settingsBackup.prepareBackupFile({ path: successBackup })
  await settingsBackup.applyBackupPlan(successPlan.plan)
  assert.equal(JSON.parse(await readFile(join(themesDir(), 'alpha.json'), 'utf8')).name, 'Alpha')
  assert.equal(JSON.parse(await readFile(join(themesDir(), 'base.json'), 'utf8')).name, 'Base changed')
  await settingsBackup.undoBackupImport()
  assert.equal(await readFile(join(userDir(), 'config.json'), 'utf8'), initialConfig)
  assert.deepEqual(await readFile(join(themesDir(), 'base.json')), baseBytes)
  await assert.rejects(readFile(join(themesDir(), 'alpha.json'), 'utf8'), { code: 'ENOENT' })
})

test('B6: occupied filename appearing between preview and apply aborts stale plan without writes', async () => {
  const initialConfig = JSON.stringify(sampleConfig(), null, 2)
  await writeFile(join(userDir(), 'config.json'), initialConfig)
  await mkdir(themesDir(), { recursive: true })
  const backup = await writeBackupFile([makeTheme('ocean', 'Incoming')])
  const prepared = await settingsBackup.prepareBackupFile({ path: backup })
  assert.equal(prepared.plan.themePlan.placements[0].fileName, 'ocean.json')

  const externalBytes = JSON.stringify(makeTheme('external', 'External'))
  await writeFile(join(themesDir(), 'ocean.json'), externalBytes)
  await assert.rejects(() => settingsBackup.applyBackupPlan(prepared.plan), /изменилась после предпросмотра/)

  assert.equal(await readFile(join(themesDir(), 'ocean.json'), 'utf8'), externalBytes, 'внешний файл не перезаписан')
  assert.equal(await readFile(join(userDir(), 'config.json'), 'utf8'), initialConfig, 'конфиг откатан')
  await assert.rejects(readFile(join(themesDir(), 'ocean-2.json'), 'utf8'), { code: 'ENOENT' })
})

test('theme import treats symlinks/subdirs as occupied without following them and does not hide list errors', async () => {
  await mkdir(themesDir(), { recursive: true })
  const externalPath = join(root, 'external-theme.json')
  const externalBytes = JSON.stringify(makeTheme('linked', 'External'), null, 2)
  await writeFile(externalPath, externalBytes)
  await symlink(externalPath, join(themesDir(), 'linked.json'))
  await mkdir(join(themesDir(), 'sub.json'))

  const plan = await planThemeImport({ themes: new Map([['linked', makeTheme('linked', 'Incoming')]]), themesDir: themesDir() })
  assert.equal(plan.placements[0].existing, false, 'ссылка не обновляется и не считается владельцем')
  assert.equal(plan.placements[0].fileName, 'linked-2.json')
  assert.equal(await readFile(externalPath, 'utf8'), externalBytes)

  const missingDirPlan = await planThemeImport({
    themes: new Map([['fresh', makeTheme('fresh', 'Fresh')]]),
    themesDir: join(root, 'no-such-themes-dir'),
  })
  assert.equal(missingDirPlan.placements[0].fileName, 'fresh.json')

  await assert.rejects(() => planThemeImport({
    themes: new Map([['x', makeTheme('x')]]),
    themesDir: themesDir(),
    deps: {
      readdir: async () => {
        const error = new Error('EACCES')
        error.code = 'EACCES'
        throw error
      },
    },
  }), { code: 'EACCES' })
})

test('B6 regression: rollback preserves a third-party theme created before exclusive link', async () => {
  await resetProfile()
  const initialConfig = JSON.stringify(sampleConfig(), null, 2)
  await writeFile(join(userDir(), 'config.json'), initialConfig)
  await mkdir(themesDir(), { recursive: true })
  const baseBytes = Buffer.from(JSON.stringify(makeTheme('base', 'Base'), null, 2))
  await writeFile(join(themesDir(), 'base.json'), baseBytes)

  const backup = await writeBackupFile([makeTheme('ocean', 'Incoming Ocean')])
  const prepared = await settingsBackup.prepareBackupFile({ path: backup })
  assert.equal(prepared.plan.themePlan.placements[0].fileName, 'ocean.json')

  const thirdParty = JSON.stringify(makeTheme('other-ocean', 'Third Party Ocean'), null, 2)
  let injected = false
  const deps = {
    link: async (staged, file) => {
      if (!injected) {
        injected = true
        await writeFile(join(themesDir(), 'ocean.json'), thirdParty)
      }
      return link(staged, file)
    },
  }
  await assert.rejects(() => settingsBackup.applyBackupPlan(prepared.plan, deps), /уже существует/)

  assert.equal(await readFile(join(themesDir(), 'ocean.json'), 'utf8'), thirdParty, 'сторонняя тема не удалена откатом')
  assert.deepEqual(await readFile(join(themesDir(), 'base.json')), baseBytes, 'исходная тема сохранена')
  await assert.rejects(readFile(join(themesDir(), 'ocean-2.json'), 'utf8'), { code: 'ENOENT' })
  assert.equal(await readFile(join(userDir(), 'config.json'), 'utf8'), initialConfig, 'конфиг откатан')
})

test('B6: failed exclusive creation preserves an identical third-party file', async () => {
  const backup = await writeBackupFile([makeTheme('ocean', 'Incoming Ocean')])
  const prepared = await settingsBackup.prepareBackupFile({ path: backup })
  const target = join(themesDir(), 'ocean.json')
  let external
  await assert.rejects(settingsBackup.applyBackupPlan(prepared.plan, {
    async link(staged, file) {
      external = await readFile(staged, 'utf8')
      await writeFile(file, external, { flag: 'wx' })
      return link(staged, file)
    },
  }), /уже существует/)
  assert.equal(await readFile(target, 'utf8'), external)
})

test('B6: crash after publication removes only the file actually created by the journal', async () => {
  await mkdir(themesDir())
  const imported = join(themesDir(), 'imported.json')
  const external = join(themesDir(), 'external.json')
  // Останавливаем процесс до фиксации транзакции и без штатного rollback.
  const journalUrl = new URL('../backup/import-journal.js', import.meta.url)
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createImportJournal } from '${journalUrl.href}'
    import { writeFile } from 'node:fs/promises'
    const [dir, imported, external] = process.argv.slice(1)
    await createImportJournal(dir).run(false, async (_, tx) => {
      await tx.create(imported, '{}')
      await tx.create(external, '{}', async (_, target) => {
        await writeFile(target, '{}', { flag: 'wx' })
        process.exit(42)
      })
    }, { incremental: ['themes'] })
  `, userDir(), imported, external], { encoding: 'utf8' })
  assert.equal(child.status, 42, child.stderr)
  assert.equal(await readFile(imported, 'utf8'), '{}')
  await createImportJournal(userDir()).recover()
  await assert.rejects(readFile(imported), { code: 'ENOENT' })
  assert.equal(await readFile(external, 'utf8'), '{}')
})

test('B6 regression: undo restores only imported theme changes and keeps third-party files', async () => {
  await resetProfile()
  const initialConfig = JSON.stringify(sampleConfig(), null, 2)
  await writeFile(join(userDir(), 'config.json'), initialConfig)
  await mkdir(themesDir(), { recursive: true })
  const baseBytes = Buffer.from(JSON.stringify(makeTheme('base', 'Base'), null, 2))
  await writeFile(join(themesDir(), 'base.json'), baseBytes)

  const backup = await writeBackupFile([makeTheme('base', 'Base changed'), makeTheme('alpha', 'Alpha')])
  const prepared = await settingsBackup.prepareBackupFile({ path: backup })
  await settingsBackup.applyBackupPlan(prepared.plan)
  assert.equal(JSON.parse(await readFile(join(themesDir(), 'alpha.json'), 'utf8')).name, 'Alpha')

  const thirdParty = JSON.stringify(makeTheme('external', 'External'), null, 2)
  await writeFile(join(themesDir(), 'external.json'), thirdParty)
  await settingsBackup.undoBackupImport()

  assert.deepEqual(await readFile(join(themesDir(), 'base.json')), baseBytes, 'изменённая импортом тема восстановлена')
  await assert.rejects(readFile(join(themesDir(), 'alpha.json'), 'utf8'), { code: 'ENOENT' }, 'добавленная импортом тема удалена')
  assert.equal(await readFile(join(themesDir(), 'external.json'), 'utf8'), thirdParty, 'сторонняя тема пережила откат')
  assert.equal(await readFile(join(userDir(), 'config.json'), 'utf8'), initialConfig)
})

test('theme import rejects duplicate source ids and ambiguous existing owners clearly', async () => {
  await mkdir(themesDir(), { recursive: true })
  const duplicateBackup = await writeBackupFile([makeTheme('ocean', 'One'), makeTheme('ocean', 'Two')])
  await assert.rejects(() => settingsBackup.prepareBackupFile({ path: duplicateBackup }), /несколько раз/)

  const ambiguousExisting = [
    makeTheme('same-id', 'Old One'),
    makeTheme('same-id', 'Old Two'),
  ]
  await writeFile(join(themesDir(), 'one.json'), JSON.stringify(ambiguousExisting[0], null, 2))
  await writeFile(join(themesDir(), 'two.json'), JSON.stringify(ambiguousExisting[1], null, 2))
  const ambiguousBackup = await writeBackupFile([makeTheme('same-id', 'Incoming')])
  await assert.rejects(() => settingsBackup.prepareBackupFile({ path: ambiguousBackup }), /несколько файлов/)
  assert.equal(JSON.parse(await readFile(join(themesDir(), 'one.json'), 'utf8')).name, 'Old One')
  assert.equal(JSON.parse(await readFile(join(themesDir(), 'two.json'), 'utf8')).name, 'Old Two')
})

// ——— Минимальный DOM для проверки UI-диалогов ———

class FakeClassList {
  constructor() {
    this.set = new Set()
  }
  add(...names) { for (const name of names) this.set.add(name) }
  remove(...names) { for (const name of names) this.set.delete(name) }
  toggle(name, force) {
    const next = force === undefined ? !this.set.has(name) : !!force
    if (next) this.set.add(name)
    else this.set.delete(name)
    return next
  }
  contains(name) { return this.set.has(name) }
}

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase()
    this.children = []
    this.parentNode = null
    this.style = {}
    this.attributes = new Map()
    this.listeners = new Map()
    this.classList = new FakeClassList()
    this._className = ''
    this.textContent = ''
    this.innerHTML = ''
    this.hidden = false
    this.disabled = false
    this.offsetParent = null
    this.id = ''
  }
  get className() { return this._className }
  set className(value) {
    this._className = String(value ?? '')
    this.classList.set = new Set(this._className.split(/\s+/).filter(Boolean))
  }
  get childElementCount() { return this.children.length }
  setAttribute(name, value) {
    this.attributes.set(name, String(value))
    if (name === 'id') this.id = String(value)
    if (name === 'class') this.className = value
  }
  getAttribute(name) { return this.attributes.get(name) ?? null }
  hasAttribute(name) { return this.attributes.has(name) }
  removeAttribute(name) { this.attributes.delete(name) }
  appendChild(child) {
    if (child.parentNode) child.remove()
    this.children.push(child)
    child.parentNode = this
    return child
  }
  append(...nodes) {
    for (const node of nodes) {
      if (typeof node === 'string') {
        const text = new FakeElement('span')
        text.textContent = node
        this.appendChild(text)
      } else {
        this.appendChild(node)
      }
    }
  }
  remove() {
    if (!this.parentNode) return
    const index = this.parentNode.children.indexOf(this)
    if (index >= 0) this.parentNode.children.splice(index, 1)
    this.parentNode = null
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) || []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type)
    if (!list) return
    const index = list.indexOf(fn)
    if (index >= 0) list.splice(index, 1)
  }
  dispatchEvent(event) {
    for (const fn of [...(this.listeners.get(event.type) || [])]) fn.call(this, event)
    return true
  }
  focus() {}
  contains(node) {
    if (node === this) return true
    return this.children.some(child => child.contains(node))
  }
  querySelectorAll() { return [] }
  querySelector() { return null }
}

class FakeDocument {
  constructor() {
    this.body = new FakeElement('body')
    this.activeElement = null
    this.listeners = new Map()
  }
  createElement(tag) { return new FakeElement(tag) }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) || []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type)
    if (!list) return
    const index = list.indexOf(fn)
    if (index >= 0) list.splice(index, 1)
  }
  contains(node) { return this.body.contains(node) }
}

function collectElements(rootElement, out = []) {
  for (const child of rootElement.children || []) {
    out.push(child)
    collectElements(child, out)
  }
  return out
}

function clickButton(button) {
  button.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} })
}

let fakeDocument = null

async function withFakeDom(fn) {
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const originalRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  fakeDocument ??= new FakeDocument()
  fakeDocument.body.children = fakeDocument.body.children.filter(el => el.classList.contains('app-toast'))
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: fakeDocument })
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, writable: true, value: cb => cb() })
  globalThis.setTimeout = () => 0
  globalThis.clearTimeout = () => {}
  try {
    return await fn(fakeDocument)
  } finally {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument)
    else delete globalThis.document
    if (originalRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', originalRaf)
    else delete globalThis.requestAnimationFrame
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  }
}

test('R02 backup/import/undo excludes personal draft consent and ciphertext', async () => {
  const dir=join(userDir(),'drafts')
  await mkdir(join(dir,'records'),{recursive:true})
  const prefs=JSON.stringify({formatVersion:1,local:false,ssh:true})
  await writeFile(join(dir,'preferences.json'),prefs)
  await writeFile(join(dir,'records','synthetic.draft'),'encrypted-test-marker')
  const before=await settingsBackup.createBackup()
  assert.equal(JSON.stringify(before.payload).includes('encrypted-test-marker'),false)
  assert.equal('drafts' in before.payload.config,false)
  const config=sampleConfig();config.drafts={local:true,ssh:true}
  const path=await writeBackupFile([],undefined,config)
  const plan=await settingsBackup.prepareBackupFile({path})
  assert.equal('drafts' in plan.plan.config,false)
  await settingsBackup.applyBackupPlan(plan.plan)
  assert.equal(await readFile(join(dir,'preferences.json'),'utf8'),prefs)
  await settingsBackup.undoBackupImport()
  assert.equal(await readFile(join(dir,'preferences.json'),'utf8'),prefs)
  assert.equal(await readFile(join(dir,'records','synthetic.draft'),'utf8'),'encrypted-test-marker')
})
