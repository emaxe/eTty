import { lstat, readFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWrite } from './backup/import-journal.js'
import { DraftError } from './draft-protection.js'

export async function safeDirectory(dir, create = false) {
  let info = await lstat(dir).catch(e => { if (e.code === 'ENOENT') return null; throw e })
  if (!info && create) {
    await mkdir(dir, { mode: 0o700, recursive: true })
    info = await lstat(dir)
  }
  if (!info) return false
  if (!info.isDirectory() || info.isSymbolicLink()) throw new DraftError('io')
  return true
}
export const emptyConsent = () => ({ local: false, ssh: false })
export async function readDraftPreferences(dir) {
  if (!await safeDirectory(dir)) return { consent: emptyConsent(), writable: true }
  try {
    const file = join(dir, 'preferences.json')
    const info = await lstat(file)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1024) throw new DraftError('io')
    const value = JSON.parse(await readFile(file, 'utf8'))
    if (value.formatVersion !== 1) return { consent: emptyConsent(), writable: false }
    if (typeof value.local !== 'boolean' || typeof value.ssh !== 'boolean') return { consent: emptyConsent(), writable: true }
    return { consent: { local:value.local, ssh:value.ssh }, writable: true }
  } catch (err) {
    if (err instanceof DraftError) throw err
    return { consent: emptyConsent(), writable: true }
  }
}
export async function changeDraftPreference(dir, kind, enabled) {
  if (!['local','ssh'].includes(kind) || typeof enabled !== 'boolean') throw new DraftError('invalid')
  const { consent, writable } = await readDraftPreferences(dir)
  if (!writable) throw new DraftError('io')
  await safeDirectory(dir, true)
  const updated = { ...consent, [kind]:enabled }
  await atomicWrite(join(dir,'preferences.json'), JSON.stringify({ formatVersion: 1, ...updated }))
  return updated
}
