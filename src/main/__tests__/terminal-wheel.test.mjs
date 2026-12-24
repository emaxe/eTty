import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { TerminalWheelHandler } from '../../renderer/features/terminal/terminal-wheel-handler.js'
import { TERMINAL_CONFIG } from '../../renderer/core/config/terminal-config.js'
import { SSH_SESSION_CONFIG } from '../../shared/ssh-session-config.js'
import { buildRemoteInitCommand, buildRemoteAttachCommand } from '../ssh/remote-shell-hooks.js'

const up = SSH_SESSION_CONFIG.WHEEL_SCROLL_UP_SEQ
const down = SSH_SESSION_CONFIG.WHEEL_SCROLL_DOWN_SEQ
const tick = TERMINAL_CONFIG.WHEEL_PX_PER_TICK
const line = TERMINAL_CONFIG.WHEEL_PX_PER_LINE
const wheel = (deltaY, deltaMode = 0) => ({ deltaY, deltaMode })

function makeTerm() {
  return {
    modes: { mouseTrackingMode: 'none' },
    element: { clientHeight: tick * 5 },
    callback: null,
    attachCustomWheelEventHandler(fn) { this.callback = fn },
    send(event) { return this.callback?.(event) }
  }
}
function fixture(isTmux = true) {
  const calls = []
  const term = makeTerm()
  const handler = new TerminalWheelHandler({ write: (...args) => calls.push(args) })
  handler.attach(term, 42, { isTmux })
  return { handler, term, calls }
}

test('outside tmux or while TUI captures mouse, xterm owns the wheel', () => {
  const local = fixture(false)
  assert.equal(local.term.send(wheel(tick * 10)), true)
  assert.deepEqual(local.calls, [])
  const remote = fixture()
  remote.term.modes.mouseTrackingMode = 'any'
  assert.equal(remote.term.send(wheel(-tick * 10)), true)
  assert.deepEqual(remote.calls, [])
})

test('exact complete sequences, directions, fractional accumulation and cancellation', () => {
  const f = fixture()
  assert.equal(f.term.send(wheel(-(tick - 0.5))), false)
  assert.deepEqual(f.calls, [])
  assert.equal(f.term.send(wheel(-0.5)), false)
  assert.deepEqual(f.calls, [[42, up]])
  f.term.send(wheel(tick * 2 + 0.5))
  f.term.send(wheel(-0.5))
  f.term.send(wheel(-tick))
  assert.deepEqual(f.calls, [[42, up], [42, down], [42, down], [42, up]])
  assert.equal(up, '\x1b[1;8A')
  assert.equal(down, '\x1b[1;8B')
})

test('line and page delta modes use configured units', () => {
  const f = fixture()
  f.term.send(wheel(tick / line, 1))
  f.term.send(wheel(-1, 2))
  assert.deepEqual(f.calls, [[42, down], ...Array.from({ length: 5 }, () => [42, up])])
})

test('new PID forgets previous fractional delta; old listener cannot target new PID', () => {
  const f = fixture()
  f.term.send(wheel(tick - 1))
  const old = f.term.callback
  const second = makeTerm()
  f.handler.attach(second, 43, { isTmux: true })
  assert.equal(f.term.callback, null)
  assert.equal(old(wheel(tick)), true)
  second.send(wheel(1))
  assert.deepEqual(f.calls, [])
  second.send(wheel(tick - 1))
  assert.deepEqual(f.calls, [[43, down]])
  const current = second.callback
  f.handler.detach()
  assert.equal(second.callback, null)
  assert.equal(current(wheel(tick)), true)
  assert.deepEqual(f.calls, [[43, down]])
})

test('disconnected placeholder has no writable PID', () => {
  const calls = []
  const term = makeTerm()
  const handler = new TerminalWheelHandler({ write: (...args) => calls.push(args) })
  handler.attach(term, null, { isTmux: true })
  assert.equal(term.send(wheel(tick)), true)
  assert.deepEqual(calls, [])
})

test('generated tmux bindings and independent resume preserve existing protocol', () => {
  const command = buildRemoteInitCommand({ persistence: 'tmux', sessionName: 'test', socketName: 'r10-test', hooks: false })
  assert.match(command, /bind-key -n C-M-S-Up/)
  assert.match(command, /bind-key -n C-M-S-Down/)
  assert.match(command, /copy-mode -e ; send-keys -X -N 3 scroll-up/)
  assert.match(command, /send-keys -X -N 3 scroll-down/)
  assert.match(command, /source-file/)
  const resume = buildRemoteAttachCommand({ sessionName: 'test', socketName: 'r10-test' })
  assert.doesNotMatch(resume, /source-file|new-session/)
  assert.match(resume, /attach-session -t =test/)
})

test('actual isolated tmux accepts the generated wheel keys, scrolls and preserves pending input', async t => {
  if (process.platform === 'win32' || spawnSync('tmux', ['-V']).status !== 0) return t.skip('local POSIX tmux unavailable')
  const dir = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'etty-r10-wheel-'))
  const socket = 'etty-r10-' + randomUUID()
  const env = { ...process.env, HOME: dir, SHELL: '/bin/bash', TERM: 'xterm-256color', TMUX_TMPDIR: dir }
  delete env.TMUX
  const tm = (...args) => execFileSync('tmux', ['-L', socket, ...args], { cwd: dir, env, encoding: 'utf8' })
  let client
  t.after(() => {
    try { tm('kill-server') } catch {}
    try { client?.kill() } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  const command = buildRemoteInitCommand({ persistence: 'tmux', sessionName: 'qa', socketName: socket, hooks: false })
  // Execute only the generator's static printf, not its remote startup script.
  const start = command.indexOf('printf "%s\\n" "set -g allow-passthrough on"')
  const end = command.indexOf(' > "$c/tmux.conf.$$"', start)
  assert.ok(start >= 0 && end > start)
  const config = join(dir, 'tmux.conf')
  writeFileSync(config, execFileSync('/bin/sh', ['-c', command.slice(start, end)], { cwd: dir, env }))
  tm('-f', config, 'new-session', '-d', '-s', 'qa', '-x', '80', '-y', '24',
    'for i in {1..300}; do echo "R10 synthetic history $i"; done; exec /bin/bash --noprofile --norc -i')
  const keys = tm('list-keys', '-T', 'root')
  assert.match(keys, /C-M-S-Up/)
  assert.match(keys, /C-M-S-Down/)
  const { spawn } = createRequire(import.meta.url)('node-pty')
  client = spawn('tmux', ['-L', socket, 'attach-session', '-t', '=qa'], { cwd: dir, env, cols: 80, rows: 24 })
  let output = ''
  client.onData(data => { output = (output + data).slice(-32_000) })
  const wait = async (fn, label) => {
    for (let n = 0; n < 75; n++) {
      if (fn()) return
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    assert.fail(label)
  }
  await wait(() => Number(tm('display-message','-p','-t','qa','#{session_attached}').trim()) === 1, 'client attached')
  await wait(() => Number(tm('display-message','-p','-t','qa','#{history_size}').trim()) > 100, 'history filled')
  client.write("printf '%s%s\\n' R10- WHEEL-OK")
  await new Promise(resolve => setTimeout(resolve, 80))
  client.write(up)
  const mode = () => tm('display-message','-p','-t','qa','#{pane_in_mode}:#{scroll_position}').trim()
  await wait(() => /^1:[1-9]/.test(mode()), 'up enters and scrolls copy-mode')
  client.write(down)
  await wait(() => /^0:/.test(mode()), 'down returns to shell')
  client.write('\r')
  await wait(() => /R10-WHEEL-OK\r?\n/.test(output), 'pending command was not polluted')
})
