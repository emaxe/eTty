// Backup preview, transactional import and one-step rollback for app settings.
import { join } from 'path'
import { readFile, mkdir, readdir } from 'fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { atomicWrite, createImportJournal } from './backup/import-journal.js'
import log from 'electron-log'
import { CONFIG_DIR, loadConfig, writeConfigFile } from './config-loader.js'
import { THEMES_DIR, readUserThemes, validateTheme } from './theme-loader.js'
import { buildPortableConnections, mergePortableConnections } from './ssh-store.js'
import { mergeConfigWithDefaults } from './config-schema.js'
import {
  buildBackupPayload,
  serializeBackup,
  inspectBackup,
  parseBackup,
} from './backup/backup-format.js'

const THEME_ID_RE = /^[A-Za-z0-9._-]+$/

let journal
const getJournal = () => journal ??= createImportJournal(CONFIG_DIR())
export const recoverBackupImport = () => getJournal().recover()
export const lastBackupImport = () => getJournal().last()
export const undoBackupImport = () => getJournal().undo()

/**
 * @param {{ includeConnections?: boolean, includePrivateKeys?: boolean }} [opts]
 * @returns {Promise<{ payload: object, themesCount: number, connectionsCount: number, warnings: string[] }>}
 */
export async function createBackup({ includeConnections = false, includePrivateKeys = false } = {}) {
  const { config, warnings: configWarnings } = await loadConfig()
  const { themes, warnings: themeWarnings } = await readUserThemes()

  let connections = null
  if (includeConnections) {
    const built = await buildPortableConnections({ includePrivateKeys })
    connections = built.portable
  }

  return {
    payload: buildBackupPayload({ config, themes, connections }),
    themesCount: themes.length,
    connectionsCount: connections?.length || 0,
    warnings: [...(configWarnings || []), ...themeWarnings],
  }
}

/** @param {object} payload @param {string} [passphrase] @returns {string} */
export function serializeBackupFile(payload, passphrase = '') {
  return serializeBackup(payload, passphrase)
}

/** @param {string} contents @returns {{ encrypted: boolean }} */
export function inspectBackupFile(contents) {
  return inspectBackup(contents)
}

function collectThemes(entries, warnings) {
  const valid = new Map()
  for (const theme of entries || []) {
    const errors = validateTheme(theme, String(theme?.id || ''))
    if (errors.length || !THEME_ID_RE.test(theme.id)) {
      warnings.push('Пропущена некорректная тема: ' + String(theme?.name || theme?.id || 'без имени'))
      continue
    }
    valid.set(theme.id, theme)
  }
  return valid
}

export async function prepareBackupFile({ path, passphrase = '' }) {
  const payload = parseBackup(await readFile(path, 'utf8'), passphrase)
  const warnings = []
  const config = mergeConfigWithDefaults(payload.config, warnings)
  const themes = collectThemes(payload.themes, warnings)
  const existingThemes = await readThemeFileNames()
  const readJson = async path => {
    try { return JSON.parse(await readFile(path, 'utf8')) } catch (e) {
      if (e.code === 'ENOENT' || e instanceof SyntaxError) return {}
      throw e
    }
  }
  const previous = await readJson(join(CONFIG_DIR(), 'config.json'))
  const records = [...new Map((payload.connections || []).map(record => [record.id, record])).values()]
  const existingConnections = records.length ? (await readJson(join(CONFIG_DIR(), 'ssh-connections.json')))?.connections : null
  const ids = new Set((Array.isArray(existingConnections) ? existingConnections : []).map(r => r?.id))
  const summary = {
    sections: Object.keys(config).filter(key => key !== 'version' && !isDeepStrictEqual(config[key], previous?.[key])),
    themes: { add: [...themes.keys()].filter(key => !existingThemes.has(key)).length, total: themes.size },
    ssh: { add: records.filter(r => !ids.has(r.id)).length, total: records.length },
    keys: records.filter(r => r.authType === 'privateKey' && !!r.secrets?.privateKeyPem).length,
    warnings: warnings.filter(warning => !warning.startsWith('Missing field')),
  }
  return { plan: { config, themes, records, warnings: summary.warnings }, summary }
}

export async function applyBackupPlan({ config, themes, records, warnings }) {
  return getJournal().run(records.length > 0, async () => {
    await writeConfigFile(config)
    if (themes.size) await mkdir(THEMES_DIR(), { recursive: true })
    const existing = await readThemeFileNames()
    for (const theme of themes.values()) {
      const fileName = existing.get(theme.id) || theme.id + '.json'
      await atomicWrite(join(THEMES_DIR(), fileName), JSON.stringify(theme, null, 2))
    }
    const merged = records.length ? await mergePortableConnections(records) : { imported: 0, warnings: [] }
    log.info('settings-backup: import applied')
    return { themes: themes.size, connections: merged.imported, warnings: [...warnings, ...merged.warnings] }
  })
}

/**
 * Карта `id → имя файла` существующих тем: импорт перезаписывает файл темы с тем же id, даже если
 * он назван иначе (иначе рядом появился бы дубль id).
 * @returns {Promise<Map<string, string>>}
 */
async function readThemeFileNames() {
  const byId = new Map()
  let entries
  try {
    entries = await readdir(THEMES_DIR())
  } catch (e) {
    if (e.code === 'ENOENT') return byId
    throw e
  }
  for (const fileName of entries.filter(f => f.endsWith('.json'))) {
    try {
      const parsed = JSON.parse(await readFile(join(THEMES_DIR(), fileName), 'utf-8'))
      if (typeof parsed?.id === 'string' && parsed.id) byId.set(parsed.id, fileName)
    } catch {
      // битый файл не участвует в upsert — его пропустит и loadThemes
    }
  }
  return byId
}
