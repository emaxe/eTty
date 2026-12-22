import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const builder = require.resolve('electron-builder/cli.js')
const [platform, ...options] = process.argv.slice(2)
const host = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform]
if (host !== platform) throw new Error(`Build ${platform} packages on a ${platform} host (current: ${host})`)
const wants = options.filter(arg => ['--x64', '--arm64'].includes(arg)).map(arg => arg.slice(2))
const architectures = wants.length ? [...new Set(wants)] : platform === 'mac' ? ['x64', 'arm64'] : ['x64']
const extra = options.filter(arg => !['--x64', '--arm64'].includes(arg))
const run = (script, args = []) => execFileSync(process.execPath, [script, ...args], { cwd: root, stdio: 'inherit' })
const rebuild = arch => run(join(root, 'scripts/rebuild-electron.mjs'), [arch])
if (platform === 'mac') run(join(root, 'scripts/build-native.mjs'), ['--universal', '--strict'])

let last
try {
  for (const arch of architectures) {
    last = arch
    rebuild(arch)
    // electron-builder does not expose forceABI, so prebuild explicitly for each
    // target and prevent a second rebuild from consulting the registry.
    run(builder, ['--' + platform, '--' + arch, '--config.npmRebuild=false', ...extra])
  }
} finally {
  if (last && last !== process.arch) rebuild(process.arch)
}
