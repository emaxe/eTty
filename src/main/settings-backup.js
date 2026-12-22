// Backup preview, transactional import and one-step rollback for app settings.
import { join } from 'path'
import { readFile, mkdir } from 'fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { createImportJournal } from './backup/import-journal.js'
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
import { applyThemePlan, isSafeThemeId, planThemeImport, verifyThemePlan } from './backup/theme-import.js'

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
  let connectionWarnings = []
  if (includeConnections) {
    const built = await buildPortableConnections({ includePrivateKeys })
    connections = built.portable
    connectionWarnings = built.warnings || []
  }

  return {
    payload: buildBackupPayload({ config, themes, connections }),
    themesCount: themes.length,
    connectionsCount: connections?.length || 0,
    warnings: [...(configWarnings || []), ...themeWarnings, ...connectionWarnings],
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
  const seen = new Set()
  for (const theme of entries || []) {
    const errors = validateTheme(theme, String(theme?.id || ''))
    if (errors.length || !isSafeThemeId(theme.id)) {
      warnings.push('Пропущена некорректная тема: ' + String(theme?.name || theme?.id || 'без имени'))
      continue
    }
    if (seen.has(theme.id)) {
      throw new Error(`Тема с id «${theme.id}» встречается в файле несколько раз — импорт остановлен`)
    }
    seen.add(theme.id)
    valid.set(theme.id, theme)
  }
  return valid
}

export async function prepareBackupFile({ path, passphrase = '' }) {
  const payload = parseBackup(await readFile(path, 'utf8'), passphrase)
  const warnings = []
  const config = mergeConfigWithDefaults(payload.config, warnings)
  const themes = collectThemes(payload.themes, warnings)
  const themePlan = themes.size ? await planThemeImport({ themes, themesDir: THEMES_DIR() }) : null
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
    themes: {
      add: themePlan ? themePlan.placements.filter(item => !item.existing).length : 0,
      total: themePlan ? themePlan.placements.length : 0,
    },
    ssh: { add: records.filter(r => !ids.has(r.id)).length, total: records.length },
    keys: records.filter(r => r.authType === 'privateKey' && !!r.secrets?.privateKeyPem).length,
    warnings: warnings.filter(warning => !warning.startsWith('Missing field')),
  }
  return { plan: { config, themes, records, warnings: summary.warnings, themePlan }, summary }
}

export async function applyBackupPlan({ config, themes, records, warnings, themePlan }, deps = {}) {
  return getJournal().run(records.length > 0, async (last, tx) => {
    if (themes?.size) {
      await verifyThemePlan({ themes, themesDir: THEMES_DIR(), expected: themePlan, deps })
    }
    await writeConfigFile(config)
    let themeCount = 0
    if (themes?.size) {
      await mkdir(THEMES_DIR(), { recursive: true })
      themeCount = await applyThemePlan({
        themes,
        themesDir: THEMES_DIR(),
        expected: themePlan,
        deps,
        tx,
      })
    }
    const merged = records.length ? await mergePortableConnections(records) : { imported: 0, warnings: [] }
    log.info('settings-backup: import applied')
    return { themes: themeCount, connections: merged.imported, warnings: [...warnings, ...merged.warnings] }
  }, { incremental: ['themes'] })
}
