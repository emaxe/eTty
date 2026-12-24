import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppCloseController } from '../services/app-close-controller.js'
import { registerPtyHandlers } from '../ipc-handlers/pty-handlers.js'
import { SshControlChannel } from '../ssh/ssh-control-channel.js'
import { SshStdioChannel } from '../ssh/ssh-stdio-channel.js'
import { IPC_CHANNELS } from '../../shared/ipc-channels.js'
import { SshSessionRegistry } from '../ssh/ssh-session-registry.js'
import log from 'electron-log'

// Test real PtyManager dispatch without spawning a real SSH command. Same PID
// models an old kernel exit that arrives after a new session was registered.
const hook = registerHooks({resolve(specifier,context,next){
  if(specifier==='node-pty')return {shortCircuit:true,url:'data:text/javascript,export const spawn=(...args)=>globalThis.__r09FakePtySpawn(...args)'}
  return next(specifier,context)
}})
const {PtyManager} = await import('../pty-manager.js')
hook.deregister()
function fakePty(pid){
  let data,exit
  return {pid,kills:0,writes:[],onData:fn=>{data=fn},onExit:fn=>{exit=fn},kill(){this.kills++},write(d){this.writes.push(d)},resize(){},emitData:d=>data(d),emitExit:(...args)=>exit(...(args.length?args:[{exitCode:0,signal:0}]))}
}
function context(t){
  const dir=mkdtempSync(join(tmpdir(),'etty-r09-unit-'))
  t.after(()=>{rmSync(dir,{recursive:true,force:true});delete globalThis.__r09FakePtySpawn})
  const ptys=[],events=[],registry=new SshSessionRegistry(),closed=[]
  globalThis.__r09FakePtySpawn=()=>{const p=fakePty(111);ptys.push(p);return p}
  const manager=new PtyManager({shellPathResolver:{},sshSessionRegistry:registry})
  const create=()=>{const r=manager.create({cwd:dir,cols:80,rows:24,webContents:{isDestroyed:()=>false,send:(c,p)=>events.push({c,p})},tabId:'fixture',ssh:{connectionId:'synthetic'},sshLaunch:{file:'synthetic',args:[],env:{},tmpDir:null,control:null}}); const channel={dispose:()=>closed.push(ptys.length)}; registry.register(r.pid,channel,'synthetic');return r.pid}
  return {manager,create,ptys,registry,events,closed,dir}
}
test('old PTY output and exit cannot delete or notify a reused PID', async t=>{
  const {manager,create,ptys,registry,events,closed}=context(t)
  const pid=create(),old=ptys[0];manager.kill(pid);create()
  old.emitData('synthetic stale');old.emitExit()
  assert.equal(manager.sessions.get(pid)?.pty,ptys[1])
  assert.equal(registry.size,1)
  assert.equal(events.length,0)
  assert.equal(closed.length,1)
  ptys[1].emitData('synthetic final');ptys[1].emitExit()
  assert.equal(manager.sessions.size,0);assert.equal(registry.size,0)
  assert.equal(events.length,2)
})
test('SSH exit logging never records PTY output or tail fragments, including split/truncated reports', t => {
  const calls = []
  t.mock.method(log, 'warn', (...args) => { calls.push(args) })
  const { manager, create, ptys } = context(t)
  const pid = create()
  const marker = 'SECRET_SSH_EXIT_MARKER_7501'
  ptys[0].emitData('\x1b]7501;state=blocked:app=codex:msg=' + marker.slice(0, 10))
  ptys[0].emitData(marker.slice(10) + '\x07')
  ptys[0].emitExit({ exitCode: 1, signal: 0 })
  create()
  ptys[1].emitData('\x1b]7501;state=blocked:msg=' + marker)
  ptys[1].emitExit({ exitCode: 1, signal: 0 })
  assert.equal(calls.length, 2)
  for (const args of calls) {
    assert.equal(JSON.stringify(args).includes(marker), false)
    assert.equal(JSON.stringify(args).includes('state=blocked'), false)
    const fields = args.find(a => a && typeof a === 'object')
    assert.equal('tail' in fields, false)
    assert.equal(fields.exitCode, 1)
    assert.equal(fields.signal, 0)
    assert.equal(Number.isFinite(fields.lifetimeMs), true)
    assert.equal(fields.pid, pid)
    assert.equal('sessionName' in fields, true)
    assert.equal('persistence' in fields, true)
  }
})

test('failed PTY spawn releases owned temporary launch directory',t=>{
  const {manager,dir}=context(t), temp=mkdtempSync(join(dir,'launch-'))
  globalThis.__r09FakePtySpawn=()=>{throw Error('synthetic spawn failure')}
  assert.throws(()=>manager.create({cwd:dir,webContents:{},sshLaunch:{file:'synthetic',args:[],env:{},tmpDir:temp,control:null}}))
  assert.equal(existsSync(temp),false)
  assert.equal(manager.sessions.size,0)
})

test('killAll waits for both previously killed and active native PTY exit callbacks', async t => {
  const {manager,create,ptys}=context(t)
  const pid=create();manager.kill(pid);create()
  const drain=manager.killAll();let done=false
  Promise.resolve(drain).then(()=>{done=true})
  await Promise.resolve()
  assert.equal(done,false)
  ptys[1].emitExit()
  await Promise.resolve()
  assert.equal(done,false)
  ptys[0].emitExit()
  await drain
  assert.equal(done,true)
  assert.equal(manager.sessions.size,0)
})

test('unreported native exit has bounded drain and no extra signal', async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {manager,create,ptys}=context(t)
  create()
  const done=manager.killAll()
  let settled=false;done.then(()=>{settled=true})
  await Promise.resolve();assert.equal(settled,false)
  t.mock.timers.tick(2000);await done
  assert.equal(ptys[0].kills,1)
  assert.equal(manager.sessions.size,0)
  // If callback eventually arrives, bookkeeping is released.
  ptys[0].emitExit();assert.equal(manager._pendingExits.size,0)
})

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

test('PTY creation after irreversible shutdown releases prepared SSH directories without spawning', async t => {
  t.mock.method(SshControlChannel.prototype, 'waitReady', async () => false)
  t.mock.method(SshControlChannel.prototype, 'dispose', function () {
    if (this._controlDir) rmSync(this._controlDir, { recursive: true, force: true })
  })
  t.mock.method(SshStdioChannel.prototype, 'waitReady', async () => false)
  t.mock.method(SshStdioChannel.prototype, 'dispose', () => {})
  const { manager, create, ptys, registry, dir } = context(t)
  create()
  const drain = manager.killAll()
  const tmpDir = mkdtempSync(join(dir, 'askpass-'))
  const controlDir = mkdtempSync(join(dir, 'control-'))
  const attempt = () => manager.create({
    cwd: dir, webContents: { isDestroyed: () => true }, sshLaunch: {
      file: 'synthetic', args: [], env: {}, tmpDir,
      control: { dir: controlDir, target: 'fixture@invalid.example', path: join(controlDir, 'socket'), port: 22 }
    }
  })
  const results = []
  try { attempt(); results.push('spawned') } catch (error) { results.push(error.message) }
  ptys[0].emitExit()
  // Ensure baseline failure cannot leave fake callbacks or directories behind.
  for (const pty of ptys.slice(1)) pty.emitExit()
  await drain
  assert.deepEqual(results, ['shutdown-in-progress'])
  assert.equal(ptys.length, 1)
  assert.equal(existsSync(tmpDir), false)
  assert.equal(existsSync(controlDir), false)
  assert.equal(manager.sessions.size, 0)
  assert.equal(manager._pendingExits.size, 0)
  assert.equal(registry.size, 0)
})

function registerHandlers(manager, registry, overrides = {}) {
  const handlers = new Map()
  registerPtyHandlers({ handle: (name, fn) => handlers.set(name, fn), on() {} }, {
    ptyManager: manager, sshSessionRegistry: registry,
    sshStore: { getConnectionForLaunch: async () => null },
    historyManager: {},
    shellPathResolver: { resolve: async () => {}, getResolvedPath: () => '' },
    ...overrides
  })
  return handlers
}

test('SSH IPC preparation resolving during native drain cannot spawn or register PTY', async t => {
  t.mock.method(SshControlChannel.prototype, 'waitReady', async () => false)
  t.mock.method(SshControlChannel.prototype, 'dispose', function () {
    if (this._controlDir) rmSync(this._controlDir, { recursive: true, force: true })
  })
  t.mock.method(SshStdioChannel.prototype, 'waitReady', async () => false)
  t.mock.method(SshStdioChannel.prototype, 'dispose', () => {})
  const { manager, create, ptys, registry, dir } = context(t)
  create()
  const preparation = deferred()
  const handlers = registerHandlers(manager, registry, {
    sshStore: { getConnectionForLaunch: () => preparation.promise },
  })
  const pending = handlers.get(IPC_CHANNELS.PTY_CREATE)({
    sender: { isDestroyed: () => true }
  }, { tabId: 'late', cwd: dir, ssh: { connectionId: 'synthetic' } })
  const drain = manager.killAll()
  preparation.resolve({ id: 'synthetic', host: 'invalid.example', user: 'fixture',
    authType: 'agent', injectShellIntegration: false, persistence: 'off' })
  const result = await pending
  const lateState = { sessions: manager.sessions.size, pending: manager._pendingExits.size, ptys: ptys.length, registry: registry.size }
  // Real SSH readiness on a fake process must never run in this test: mock waitReady
  // below in the baseline harness, and explicitly emit exit before checking.
  ptys[0].emitExit()
  for (const pty of ptys.slice(1)) pty.emitExit()
  await drain
  assert.deepEqual(result, { error: 'shutdown-in-progress' })
  assert.deepEqual(lateState, { sessions: 0, pending: 1, ptys: 1, registry: 0 })
})

test('repeat shutdown shares one drain and blocks local creation even after it completes', async t => {
  const { manager, create, ptys } = context(t)
  create()
  const first = manager.killAll()
  assert.equal(manager.killAll(), first)
  ptys[0].emitExit()
  await first
  assert.equal(manager.killAll(), first)
  assert.throws(() => manager.create({}), /shutdown-in-progress/)
  assert.equal(ptys.length, 1)
  assert.equal(ptys[0].kills, 1)
  assert.equal(manager._pendingExits.size, 0)
})

test('cancelled before-quit does not seal PTY creation gate', async t => {
  const { manager, create, ptys } = context(t)
  const win = { isDestroyed: () => false, webContents: {
    isDestroyed: () => false, isCrashed: () => false, isLoading: () => false,
    executeJavaScript: async () => false
  } }
  const controller = new AppCloseController({
    getWindow: () => win, app: { quit: () => assert.fail('cancelled quit') },
    teardown: () => manager.killAll()
  })
  controller.requestBeforeQuit({ preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(controller.state, 'idle')
  assert.equal(manager.shuttingDown, false)
  create()
  assert.equal(ptys.length, 1)
  manager.kill(111)
  ptys[0].emitExit()
})

test('local PTY IPC resolving PATH during shutdown returns error before history setup', async t => {
  const { manager, create, ptys, registry } = context(t)
  create()
  const pathReady = deferred()
  manager.resolveLocalShell = () => ({ file: 'synthetic', kind: 'zsh', historyKind: 'zsh' })
  const handlers = registerHandlers(manager, registry, {
    shellPathResolver: { resolve: () => pathReady.promise },
    historyManager: { ensureHistoryDir: () => assert.fail('late history setup') }
  })
  const pending = handlers.get(IPC_CHANNELS.PTY_CREATE)({ sender: {} }, { tabId: 'late-local' })
  const drain = manager.killAll()
  pathReady.resolve()
  assert.deepEqual(await pending, { error: 'shutdown-in-progress' })
  ptys[0].emitExit()
  await drain
  assert.equal(ptys.length, 1)
})

test('PTY_KILL awaiting history merge remains visible to shutdown and cannot kill twice', async t => {
  const { manager, create, ptys, registry, dir } = context(t)
  const pid = create()
  const session = manager.getSession(pid)
  session.historyFile = join(dir, 'history')
  session.tmpDir = mkdtempSync(join(dir, 'owned-'))
  const merging = deferred()
  const handlers = registerHandlers(manager, registry, {
    historyManager: { mergeTabToGlobal: () => merging.promise }
  })
  const close = handlers.get(IPC_CHANNELS.PTY_KILL)({}, pid)
  const drain = manager.killAll()
  const kills = ptys[0].kills
  ptys[0].emitExit()
  merging.resolve()
  await Promise.all([close, drain])
  assert.equal(kills, 1)
  assert.equal(ptys[0].kills, 1)
  assert.equal(existsSync(session.tmpDir), false)
  assert.equal(registry.size, 0)
  assert.equal(manager._pendingExits.size, 0)
})

function oscContext(t, { now = () => clock.value, ssh = { connectionId: 'synthetic', persistence: 'off' } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'etty-r036-pty-'))
  const clock = { value: 100 }
  t.after(() => { rmSync(dir, { recursive: true, force: true }); delete globalThis.__r09FakePtySpawn })
  const ptys = [], events = [], registry = new SshSessionRegistry(), order = []
  let nextPid = 500
  globalThis.__r09FakePtySpawn = () => {
    const p = fakePty(nextPid++)
    const originalWrite = p.write.bind(p)
    p.write = data => { order.push({ type: 'write', pid: p.pid, data }); originalWrite(data) }
    ptys.push(p)
    return p
  }
  const manager = new PtyManager({
    shellPathResolver: { getResolvedPath: () => '/bin', getDefaultShell: () => '/bin/sh' },
    sshSessionRegistry: registry, now: () => clock.value
  })
  const create = ({ local = false, ssh: sshOptions, pid } = {}) => {
    const webContents = {
      destroyed: false,
      isDestroyed() { return this.destroyed },
      send: (channel, payload) => { events.push({ channel, payload }); order.push({ type: 'send', channel, payload }) }
    }
    if (pid != null) nextPid = pid
    const result = manager.create({
      cwd: dir, cols: 80, rows: 24, tabId: 'fixture', webContents,
      ...(local ? { shellInfo: { file: 'synthetic', kind: 'zsh', historyKind: null } }
        : { ssh: sshOptions ?? ssh, sshLaunch: { file: 'synthetic', args: [], env: {}, tmpDir: null, control: null } })
    })
    const pty = ptys.at(-1)
    return { pid: result.pid, pty, webContents }
  }
  return { manager, create, ptys, events, registry, dir, clock, order }
}

const PROBE = '\x1b]7501;?\x1b\\'
const REPLY = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\'

test('OSC 7501 probe replies once to its own live PTY before DA1 data flush; halves and sessions stay isolated', async t => {
  const { create, ptys, events, order } = oscContext(t)
  const a = create({ local: true })
  const b = create({ local: true })
  // A request before any renderer attach and split across chunks.
  a.pty.emitData('\x1b]7501')
  a.pty.emitData(';?')
  assert.equal(a.pty.writes.length, 0)
  b.pty.emitData('\x1b\\')
  assert.equal(b.pty.writes.length, 0)
  a.pty.emitData('\x1b\\')
  assert.deepEqual(a.pty.writes, [REPLY])
  assert.deepEqual(b.pty.writes, [])
  // Probe + DA1 in one chunk: reply written before the corresponding PTY_DATA send.
  a.pty.emitData(PROBE + '\x1b[c')
  assert.equal(a.pty.writes.length, 2)
  await new Promise(r => setTimeout(r, 20))
  const data = events.find(e => e.channel === IPC_CHANNELS.PTY_DATA && e.payload.pid === a.pid)
  assert.ok(data)
  assert.equal(data.payload.data.includes(PROBE), true)
  const writeIndex = order.findIndex(e => e.type === 'write' && e.pid === a.pid)
  const sendIndex = order.findIndex(e => e.type === 'send' && e.payload.pid === a.pid)
  assert.equal(writeIndex < sendIndex, true)
  // Echoed reply and ordinary report do not produce another write.
  a.pty.emitData(REPLY)
  a.pty.emitData('\x1b]7501;state=blocked:app=codex:kind=question\x07')
  assert.equal(a.pty.writes.length, 2)
  assert.deepEqual(b.pty.writes, [])
  assert.equal(ptys.length, 2)
})

test('OSC 7501 sliding-window limited to four replies per second per PTY and resumes after pause', t => {
  const { create, clock } = oscContext(t)
  const a = create({ local: true })
  const b = create({ local: true })
  for (let i = 0; i < 6; i++) a.pty.emitData(PROBE)
  assert.equal(a.pty.writes.length, 4)
  b.pty.emitData(PROBE)
  assert.equal(b.pty.writes.length, 1)
  clock.value += 999
  a.pty.emitData(PROBE)
  assert.equal(a.pty.writes.length, 4)
  clock.value += 1
  a.pty.emitData(PROBE)
  assert.equal(a.pty.writes.length, 5)
  // Bounded time list: still at most four within any sliding second.
  for (let i = 0; i < 10; i++) { clock.value += 200; a.pty.emitData(PROBE) }
  assert.ok(a.pty.writes.length > 5)
})

test('OSC 7501 write error, destroyed window, kill/shutdown and old PID reuse never interrupt or reply', async t => {
  const { manager, create, events } = oscContext(t)
  const a = create({ local: true })
  a.pty.write = () => { throw new Error('synthetic write failure') }
  assert.doesNotThrow(() => a.pty.emitData(PROBE))
  await new Promise(r => setTimeout(r, 20))
  assert.equal(events.some(e => e.channel === IPC_CHANNELS.PTY_DATA && e.payload.data === PROBE), true)
  // Original stream continues after a failed reply.
  a.pty.emitData(PROBE)
  // Destroyed window: no reply.
  const b = create({ local: true })
  b.webContents.destroyed = true
  b.pty.emitData(PROBE)
  assert.equal(b.pty.writes.length, 0)
  // kill/release resets parser and blocks late old callbacks.
  const c = create({ local: true, pid: 700 })
  c.pty.emitData('\x1b]7501;?')
  manager.kill(700)
  c.pty.emitData('\x1b\\')
  assert.equal(c.pty.writes.length, 0)
  const d = create({ local: true, pid: 700 })
  c.pty.emitData(PROBE)
  assert.equal(c.pty.writes.length, 0)
  assert.equal(d.pty.writes.length, 0)
  d.pty.emitData(PROBE)
  assert.deepEqual(d.pty.writes, [REPLY])
  // killAll blocks replies and late native output.
  d.pty.emitData('\x1b]7501;?')
  const drain = manager.killAll()
  d.pty.emitData('\x1b\\')
  for (const s of [a, b, c, d]) s.pty.emitExit()
  await drain
  assert.equal(d.pty.writes.length, 1)
  d.pty.emitData(PROBE)
  assert.equal(d.pty.writes.length, 1)
})

test('OSC 7501 replies only for local and effective SSH off; tmux/unknown refuses; handler passes resolved persistence', async t => {
  const tmux = { connectionId: 'synthetic', persistence: 'tmux' }
  const off = { connectionId: 'synthetic', persistence: 'off' }
  const unknown = { connectionId: 'synthetic' }
  for (const [label, sshOptions, allow] of [['local', null, true], ['off', off, true], ['tmux', tmux, false], ['unknown', unknown, false]]) {
    const ctx = oscContext(t)
    const session = ctx.create(label === 'local' ? { local: true } : { ssh: sshOptions })
    session.pty.emitData(PROBE)
    assert.equal(session.pty.writes.length, allow ? 1 : 0, label)
    if (allow) assert.deepEqual(session.pty.writes, [REPLY])
  }
  // Handler resolves connection fallback tmux and explicit off over tmux.
  const connection = { id: 'synthetic', host: 'invalid.example', user: 'fixture', authType: 'agent', injectShellIntegration: false, persistence: 'tmux' }
  for (const [sshOption, expected] of [[{ connectionId: 'synthetic', sessionName: 'desk' }, 'tmux'], [{ connectionId: 'synthetic', persistence: 'off' }, 'off']]) {
    const captured = []
    const result = await registerHandlers({ create: opts => { captured.push(opts); return { pid: 999 } }, getSession: () => null, shuttingDown: false }, new SshSessionRegistry(), {
      sshStore: { getConnectionForLaunch: async () => connection },
      shellPathResolver: { resolve: async () => {}, getResolvedPath: () => '' }
    }).get(IPC_CHANNELS.PTY_CREATE)({ sender: { isDestroyed: () => true } }, { tabId: 't', ssh: sshOption })
    assert.equal(result.pid, 999)
    await new Promise(r => setTimeout(r, 10))
    assert.equal(captured.length, 1, JSON.stringify({ result, captured, sshOption }))
    assert.equal(captured[0].ssh.persistence, expected)
    assert.equal(connection.persistence, 'tmux')
  }
})
