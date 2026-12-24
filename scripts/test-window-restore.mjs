import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const control = process.argv.includes('--control')
if (process.platform !== 'win32' && !control) {
  console.log('[R11] SKIP: Windows native test; use --control for non-Windows regression only')
  process.exit(0)
}
assert.ok(!control || process.platform !== 'win32', 'Windows CI must execute acceptance, not control')
const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'etty-window-restore-')))
try {
  const errors = []
  for (const mode of control ? ['normal'] : ['normal', 'maximized']) {
    try {
      const dir = join(sandbox, mode)
      const profile = join(dir, 'profile')
      const home = join(dir, 'home')
      const temp = join(dir, 'temp')
      const session = join(dir, 'session')
      const logs = join(dir, 'logs')
      for (const p of [profile, home, temp, session, logs]) mkdirSync(p, { recursive: true })
      let before
      for (const phase of ['save', 'restore']) {
        const resultFile = join(dir, phase + '.json')
        const env = {
          ...process.env, ETTY_WINDOW_TEST_ROOT: root, ETTY_WINDOW_TEST_PROFILE: profile,
          ETTY_WINDOW_TEST_MODE: mode, ETTY_WINDOW_TEST_PHASE: phase,
          ETTY_WINDOW_TEST_RESULT: resultFile, ETTY_WINDOW_TEST_SESSION: session, ETTY_WINDOW_TEST_LOGS: logs,
          HOME: home, USERPROFILE: home, ZDOTDIR: home, TMPDIR: temp, TEMP: temp, TMP: temp,
          APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
          XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data')
        }
        for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'ETTY_SMOKE_PROFILE', 'ETTY_E2E_PROFILE']) delete env[key]
        console.log('[R11] Launch', mode, phase)
        const child = spawnSync(require('electron'), [join(root, 'scripts', 'test-window-restore.cjs')], {
          cwd: root, env, stdio: 'inherit', shell: false, timeout: 90_000, killSignal: 'SIGKILL'
        })
        if (child.error) throw child.error
        assert.equal(child.signal, null)
        assert.equal(child.status, 0)
        const data = JSON.parse(readFileSync(resultFile, 'utf8'))
        assert.notEqual(data.pid, undefined)
        console.log('[R11] Measurements', JSON.stringify(data))
        if (phase === 'save') {
          before = data
          assert.equal(data.final.maximized, mode === 'maximized')
          assert.notDeepEqual(size(data.final.normal), size(data.initial.bounds), 'Must change actual normal size')
          const tabs = JSON.parse(readFileSync(join(profile, 'tabs-state.json'), 'utf8'))
          assert.equal(tabs.tabs.length, 2)
        } else {
          assert.notEqual(data.pid, before.pid, 'Independent process required')
          assert.equal(data.restorePrompts, 1)
          assert.deepEqual(data.tabIds, before.tabIds)
          if (control) {
            assert.deepEqual(size(data.first.bounds), size(before.initial.bounds))
            assert.deepEqual(size(data.final.bounds), size(before.initial.bounds))
            assert.equal(existsSync(join(profile, 'window-state.json')), false, 'Non-Windows must not persist geometry')
          } else {
            const tolerance = data.display.scaleFactor % 1 ? 1 : 0
            for (const observation of [data.first, data.final]) {
              assert.equal(observation.maximized, mode === 'maximized', 'Wrong window mode')
              assertSize(observation.normal, before.final.normal, tolerance)
              assertSize(observation.bounds, before.final.bounds, tolerance)
            }
            if (mode === 'maximized') {
              assert.equal(data.unmaximized.maximized, false)
              assertSize(data.unmaximized.bounds, before.final.normal, tolerance)
            }
            for (const grid of data.grids) {
              assert.deepEqual(grid.actual, grid.proposed, 'xterm fit mismatch')
              assert.deepEqual(grid.pty, grid.actual, 'PTY size mismatch for current PID ' + grid.pid)
            }
            assert.equal(data.grids.length, 2)
            assert.notEqual(data.grids[0].pid, data.grids[1].pid)
          }
        }
      }
    } catch (error) {
      console.error('[R11] Scenario failed:', mode, error)
      errors.push(error)
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Window restore scenario(s) failed')
  console.log(control ? '[R11] Non-Windows regression passed (not Windows acceptance)' : '[R11] Windows normal and maximized passed')
} finally {
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

function size(bounds) { return [bounds.width, bounds.height] }
function assertSize(actual, expected, tolerance) {
  for (const axis of ['width', 'height']) {
    assert.ok(Math.abs(actual[axis] - expected[axis]) <= tolerance,
      axis + ': got ' + actual[axis] + ', expected ' + expected[axis] + ' +/- ' + tolerance)
  }
}
