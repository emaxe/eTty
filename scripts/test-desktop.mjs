import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const directory = join(root, 'src', 'main', '__tests__')
const timeout = 120_000

try {
  const files = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => entry.name)
    .sort()
  if (files.length === 0) throw new Error('No desktop test files found')

  const failed = []
  for (const name of files) {
    const path = join('src', 'main', '__tests__', name)
    console.log('\n[desktop test]', path)
    const result = spawnSync(process.execPath, [path], {
      cwd: root,
      stdio: 'inherit',
      shell: false,
      timeout,
      killSignal: 'SIGKILL'
    })
    if (result.error || result.signal || result.status !== 0) {
      failed.push(path)
      console.error('[desktop test] Failed:', result.error?.message || result.signal || result.status)
    }
  }
  console.log(`\n[desktop test] ${files.length} files; ${files.length - failed.length} successful, ${failed.length} failed.`)
  if (failed.length) {
    console.error(failed.join('\n'))
    process.exitCode = 1
  }
} catch (error) {
  console.error('[desktop test]', error.message)
  process.exitCode = 1
}
