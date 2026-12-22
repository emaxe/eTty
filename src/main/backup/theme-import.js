import { createHash } from 'node:crypto'
import { basename, dirname, resolve } from 'node:path'
import { lstat, readFile, readdir, readlink, writeFile } from 'node:fs/promises'
import { atomicWrite } from './import-journal.js'

export const THEME_ID_RE = /^[A-Za-z0-9._-]+$/

/** @param {unknown} id */
export function isSafeThemeId(id) {
  return typeof id === 'string' && THEME_ID_RE.test(id)
}

function themeDisplayName(theme, id) {
  const name = typeof theme?.name === 'string' ? theme.name.trim() : ''
  return name || id || 'без имени'
}

/**
 * Проверяет, что имя файла — прямой потомок каталога тем (без выхода через `..`/разделители).
 * @param {string} themesDir
 * @param {string} fileName
 * @returns {string}
 */
export function resolveThemeTarget(themesDir, fileName) {
  if (typeof fileName !== 'string' || !fileName || fileName === '.' || fileName === '..' ||
    basename(fileName) !== fileName) {
    throw new Error('Недопустимое имя файла темы')
  }
  const root = resolve(themesDir)
  const target = resolve(root, fileName)
  if (dirname(target) !== root || basename(target) !== fileName) {
    throw new Error('Файл темы выходит за пределы каталога тем')
  }
  return target
}

function hashText(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Снимок каталога тем: все имена заняты (включая битый JSON, подкаталоги и ссылки),
 * карта id → обычные `.json`-файлы и манифест для проверки свежести плана.
 * @param {{ themesDir: string, deps?: object }} opts
 */
export async function scanThemeDirectory({ themesDir, deps = {} }) {
  const readdirImpl = deps.readdir || readdir
  const lstatImpl = deps.lstat || lstat
  const readFileImpl = deps.readFile || readFile
  const readlinkImpl = deps.readlink || readlink

  let names
  try {
    names = await readdirImpl(themesDir)
  } catch (e) {
    if (e.code === 'ENOENT') names = []
    else throw e
  }

  names = [...new Set(names)].sort()
  const occupied = new Map()
  const byId = new Map()
  const manifest = []

  for (const name of names) {
    occupied.set(String(name).toLowerCase(), name)
    const full = resolveThemeTarget(themesDir, name)
    const info = await lstatImpl(full)
    if (info.isSymbolicLink()) {
      let link = ''
      try { link = await readlinkImpl(full) } catch {}
      manifest.push(JSON.stringify([name, 'symlink', link]))
      continue
    }
    if (info.isDirectory()) {
      manifest.push(JSON.stringify([name, 'dir']))
      continue
    }
    if (!info.isFile()) {
      manifest.push(JSON.stringify([name, 'other']))
      continue
    }

    let content
    try {
      content = await readFileImpl(full, 'utf-8')
    } catch (e) {
      manifest.push(JSON.stringify([name, 'file', 'unreadable', e.code || 'error']))
      continue
    }
    manifest.push(JSON.stringify([name, 'file', hashText(content)]))
    if (!name.endsWith('.json')) continue
    let parsed
    try {
      parsed = JSON.parse(content)
    } catch {
      continue
    }
    if (typeof parsed?.id !== 'string' || !parsed.id) continue
    const files = byId.get(parsed.id) || []
    files.push(name)
    byId.set(parsed.id, files)
  }

  return { occupied, byId, manifest: manifest.join('\n') }
}

function pickFreeThemeFileName(id, occupiedLower) {
  const base = `${id}.json`
  if (!occupiedLower.has(base.toLowerCase())) return base
  for (let index = 2; ; index++) {
    const candidate = `${id}-${index}.json`
    if (!occupiedLower.has(candidate.toLowerCase())) return candidate
  }
}

/**
 * Планирует файлы для импорта тем: обновляет только однозначно сопоставленный обычный файл
 * с тем же id, новым id выбирает свободное имя с суффиксом -2, -3… и резервирует его в партии.
 * @param {{ themes: Map<string, object>|object[], themesDir: string, deps?: object }} opts
 */
export async function planThemeImport({ themes, themesDir, deps = {} }) {
  const entries = themes instanceof Map
    ? [...themes.entries()]
    : Array.isArray(themes)
      ? themes.map(theme => [theme?.id, theme])
      : Array.from(themes?.entries?.() || [])

  const seen = new Set()
  for (const [id, theme] of entries) {
    if (!isSafeThemeId(id)) {
      throw new Error(`Некорректный id темы: ${themeDisplayName(theme, id)}`)
    }
    if (seen.has(id)) {
      throw new Error(`Тема «${themeDisplayName(theme, id)}» с id «${id}» встречается в файле несколько раз — импорт остановлен`)
    }
    seen.add(id)
  }

  const scan = await scanThemeDirectory({ themesDir, deps })
  const occupiedLower = new Set(scan.occupied.keys())
  const placements = []

  for (const [id, theme] of entries) {
    const matches = scan.byId.get(id) || []
    if (matches.length > 1) {
      throw new Error(`Тема «${themeDisplayName(theme, id)}» не обновлена: в папке тем несколько файлов с id «${id}»`)
    }
    if (matches.length === 1) {
      const fileName = matches[0]
      const target = resolveThemeTarget(themesDir, fileName)
      placements.push({ id, theme, fileName, path: target, existing: true })
    } else {
      const fileName = pickFreeThemeFileName(id, occupiedLower)
      occupiedLower.add(fileName.toLowerCase())
      const target = resolveThemeTarget(themesDir, fileName)
      placements.push({ id, theme, fileName, path: target, existing: false })
    }
  }

  return { themesDir: resolve(themesDir), manifest: scan.manifest, placements }
}

/** @param {object} plan */
export function themePlanSignature(plan) {
  return JSON.stringify({
    manifest: plan?.manifest ?? null,
    placements: (plan?.placements || []).map(item => ({
      id: item.id,
      fileName: item.fileName,
      existing: item.existing,
    })),
  })
}

/**
 * Повторно сканирует каталог и проверяет, что план актуален и существующие файлы всё ещё
 * принадлежат своим id. Ничего не пишет.
 * @param {{ themes: Map<string, object>, themesDir: string, expected?: object, deps?: object }} opts
 */
export async function verifyThemePlan({ themes, themesDir, expected, deps = {} }) {
  const fresh = await planThemeImport({ themes, themesDir, deps })
  if (expected && themePlanSignature(expected) !== themePlanSignature(fresh)) {
    throw new Error('Папка тем изменилась после предпросмотра. Выбери файл заново и повтори импорт.')
  }

  const lstatImpl = deps.lstat || lstat
  const readFileImpl = deps.readFile || readFile

  for (const placement of fresh.placements) {
    if (!placement.existing) continue
    const target = resolveThemeTarget(themesDir, placement.fileName)
    const info = await lstatImpl(target)
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`Файл темы «${placement.fileName}» больше не обычный файл — импорт остановлен`)
    }
    let owner
    try {
      owner = JSON.parse(await readFileImpl(target, 'utf-8'))?.id
    } catch {
      throw new Error(`Не удалось подтвердить владельца файла темы «${placement.fileName}» — импорт остановлен`)
    }
    if (owner !== placement.id) {
      throw new Error(`Файл темы «${placement.fileName}» принадлежит другому id — импорт остановлен`)
    }
  }

  return fresh
}

/**
 * Выполняет запись тем внутри уже открытой транзакции журнала. Сначала повторно сканирует
 * каталог и сверяет план с предпросмотром, затем проверяет владельца существующих файлов.
 * Журнал публикует новые файлы через link без перезаписи, существующие обновляет atomicWrite.
 * @param {{ themes: Map<string, object>, themesDir: string, expected?: object, deps?: object, tx?: object }} opts
 * @returns {Promise<number>}
 */
export async function applyThemePlan({ themes, themesDir, expected, deps = {}, tx = null }) {
  const fresh = await verifyThemePlan({ themes, themesDir, expected, deps })
  const writeFileImpl = deps.writeFile || writeFile
  const atomicWriteImpl = deps.atomicWrite || atomicWrite

  for (const placement of fresh.placements) {
    const target = resolveThemeTarget(themesDir, placement.fileName)
    const data = JSON.stringify(placement.theme, null, 2)
    if (placement.existing) {
      await tx?.touch(target, { existed: true, content: data })
      await atomicWriteImpl(target, data)
    } else {
      try {
        if (tx) await tx.create(target, data, deps.link)
        else await writeFileImpl(target, data, { encoding: 'utf-8', mode: 0o600, flag: 'wx' })
      } catch (e) {
        if (e.code === 'EEXIST') {
          throw new Error(`Файл темы «${placement.fileName}» уже существует — импорт остановлен`)
        }
        throw e
      }
    }
  }

  return fresh.placements.length
}
