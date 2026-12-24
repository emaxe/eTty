import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IPC_CHANNELS } from '../../shared/ipc-channels.js'
import { SshSessionRegistry } from '../ssh/ssh-session-registry.js'

test('native POSIX PTY → actual PtyManager IPC preserves split UTF-8 on two owners and round-trip input', async t => {
  if (process.platform === 'win32') return t.skip('POSIX UTF-8 reference; Windows ConPTY requires W4')
  const dir = mkdtempSync(join(tmpdir(), 'etty-r10-utf8-'))
  const { spawn } = createRequire(import.meta.url)('node-pty')
  const native = new Map()
  // Use real native spawn through the CommonJS adapter in Node tests, and
  // observe the data type at the first boundary without modifying its data.
  globalThis.__r10Utf8Spawn = (...args) => {
    const pty = spawn(...args)
    const counts = { strings: 0, other: 0, replacement: 0 }
    native.set(pty.pid, counts)
    pty.onData(data => {
      if (typeof data === 'string') {
        counts.strings++
        if (data.includes('\uFFFD')) counts.replacement++
      } else counts.other++
    })
    return pty
  }
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'node-pty') return {
      shortCircuit: true,
      url: 'data:text/javascript,export const spawn=(...args)=>globalThis.__r10Utf8Spawn(...args)'
    }
    return next(specifier, context)
  } })
  let manager
  t.after(async () => {
    if (manager) await manager.killAll()
    delete globalThis.__r10Utf8Spawn
    rmSync(dir, { recursive: true, force: true })
  })
  let PtyManager
  try { ({ PtyManager } = await import('../pty-manager.js')) } finally { hook.deregister() }
  manager = new PtyManager({ shellPathResolver: {}, sshSessionRegistry: new SshSessionRegistry() })
  const streams = new Map()
  const exited = new Set()
  const expected = ['Привет, ёж', 'Второй: я, щука']
  const source = text => [...Buffer.from(text, 'utf8')].map(b => 'printf "\\' + b.toString(8).padStart(3, '0') + '"; sleep 0.012').join('; ')
  const launch = (name, text) => {
    const script = [
      'stty -echo',
      'printf "R10-READY-' + name + '\\n"',
      'IFS= read -r line',
      'printf "R10-IN-' + name + ':%s\\n" "$line"',
      'printf "R10-OUT-' + name + ':"',
      source(text),
      'printf "\\n"',
      'i=0; while [ "$i" -lt 300 ]; do printf "R10-LONG-' + name + ':%s\\n" "$line"; i=$((i+1)); done'
    ].join('; ')
    return manager.create({
      cols: 80, rows: 24, cwd: dir, tabId: name,
      ssh: { connectionId: 'synthetic', persistence: 'off' },
      // No SSH, real host or agent is launched.
      sshLaunch: { file: '/bin/sh', args: ['-c', script], env: {
        HOME: dir, PATH: '/usr/bin:/bin', TERM: 'xterm-256color', LANG: 'en_US.UTF-8'
      }, tmpDir: null, control: null },
      webContents: {
        isDestroyed: () => false,
        send(channel, payload) {
          if (channel === IPC_CHANNELS.PTY_DATA) {
            assert.equal(typeof payload.data, 'string')
            streams.set(payload.pid, (streams.get(payload.pid) || '') + payload.data)
          }
          if (channel === IPC_CHANNELS.PTY_EXIT) exited.add(payload.pid)
        }
      }
    }).pid
  }
  const pids = [launch('A', expected[0]), launch('B', expected[1])]
  assert.notEqual(pids[0], pids[1])
  const wait = async (predicate, label) => {
    for (let i = 0; i < 200; i++) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.fail(label)
  }
  await wait(() => pids.every((pid, i) => streams.get(pid)?.includes('R10-READY-' + ['A','B'][i])), 'synthetic PTYs ready')
  pids.forEach((pid, i) => manager.write(pid, expected[i] + '\r'))
  await wait(() => pids.every(pid => exited.has(pid)), 'synthetic PTYs exit')
  pids.forEach((pid, i) => {
    const name = ['A','B'][i]
    const other = ['B','A'][i]
    const data = streams.get(pid).replace(/\r\n/g, '\n')
    assert.ok(data.includes('R10-IN-' + name + ':' + expected[i] + '\n'))
    assert.ok(data.includes('R10-OUT-' + name + ':' + expected[i] + '\n'))
    assert.equal(data.split('\n').filter(row => row === 'R10-LONG-' + name + ':' + expected[i]).length, 300)
    assert.ok(!data.includes('R10-LONG-' + other))
    assert.ok(!data.includes('\uFFFD'))
    assert.ok(native.get(pid).strings > 1)
    assert.equal(native.get(pid).other, 0)
    assert.equal(native.get(pid).replacement, 0)
  })
})
