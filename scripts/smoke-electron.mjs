import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))
const profile = mkdtempSync(join(tmpdir(), 'etty-smoke-'))
try {
  const env = { ...process.env, ETTY_SMOKE_PROFILE: profile, ETTY_SMOKE_ROOT: root }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  const result = spawnSync(require('electron'), [join(root, 'scripts', 'smoke-electron.cjs')], {
    cwd: root, env, stdio: 'inherit', timeout: 45000, killSignal: 'SIGKILL'
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(profile, { recursive: true, force: true })
}
