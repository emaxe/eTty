import { DRAFT_ERRORS } from '../shared/draft-config.js'
export class DraftError extends Error {
  constructor(code) { super(DRAFT_ERRORS[code] || DRAFT_ERRORS.io); this.code = code }
}
export function draftFailure(error) {
  const code = error instanceof DraftError ? error.code : 'io'
  return { ok: false, code, error: DRAFT_ERRORS[code] || DRAFT_ERRORS.io }
}
export class DraftProtection {
  constructor({ safeStorage, platform = process.platform }) {
    this.storage = safeStorage
    this.platform = platform
  }
  async available() {
    try {
      if (!await this.storage.isAsyncEncryptionAvailable()) return false
      if (this.platform === 'linux' && !['gnome_libsecret','kwallet','kwallet5','kwallet6'].includes(this.storage.getSelectedStorageBackend())) return false
      return true
    } catch { return false }
  }
  async require() { if (!await this.available()) throw new DraftError('unavailable') }
  async encrypt(value) {
    await this.require()
    try { return await this.storage.encryptStringAsync(value) } catch { throw new DraftError('unavailable') }
  }
  async decrypt(buffer) {
    await this.require()
    try {
      const result = await this.storage.decryptStringAsync(buffer)
      if (typeof result?.result !== 'string') throw new Error()
      return result
    } catch { throw new DraftError('unreadable') }
  }
}
