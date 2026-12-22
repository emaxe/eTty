import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { rebuild } from '@electron/rebuild'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))
const arch = process.argv[2] ?? process.arch
if (!['x64', 'arm64'].includes(arch)) throw new Error('Unsupported Electron architecture: ' + arch)
const installed = require('electron/package.json').version
const electron = require('electron')
// The published node-abi registry can temporarily lag a stable Electron
// release. The runtime supplies the exact ABI, which is architecture-neutral.
const runtime = JSON.parse(execFileSync(electron, ['-p', 'JSON.stringify(process.versions)'], {
  encoding: 'utf8',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  timeout: 20000,
}).trim())
const forceABI = Number(runtime.modules)
if (runtime.electron !== installed || !Number.isInteger(forceABI) || forceABI < 1) {
  throw new Error('Installed Electron runtime does not match package: ' + JSON.stringify({
    installed, actual: runtime.electron, modules: runtime.modules,
  }))
}
console.log(`[native] node-pty: Electron ${installed}, ABI ${forceABI}, ${process.platform}-${arch}`)
await rebuild({ buildPath: root, electronVersion: installed, arch, forceABI, onlyModules: ['node-pty'] })
