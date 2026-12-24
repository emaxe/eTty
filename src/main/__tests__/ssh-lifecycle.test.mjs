import test from 'node:test'
import assert from 'node:assert/strict'
import { SshSessionRegistry } from '../ssh/ssh-session-registry.js'
import { SshStdioChannel } from '../ssh/ssh-stdio-channel.js'
import { SshConnectionMaster } from '../ssh/ssh-connection-master.js'
import { SshConnectionMasterRegistry } from '../ssh/ssh-connection-master-registry.js'
import { remoteConnectionKey } from '../../shared/ssh-agent-connection.js'
import { SSH_SESSION_CONFIG } from '../../shared/ssh-session-config.js'

function fixture() {
  const tabs=new SshSessionRegistry(),masters=new SshConnectionMasterRegistry({sshSessionRegistry:tabs,shellPathResolver:{}})
  const master=new SshConnectionMaster({connectionId:'fixture',sshFile:'not-executed',target:'fixture@invalid.example',port:22})
  let masterCloses=0,tabCloses=0,watcherCloses=0
  master._channel={dispose:()=>{masterCloses++}}
  master._state='ready';masters._masters.set('fixture',master)
  tabs.register(123,{dispose:()=>{tabCloses++}},'fixture')
  tabs.setFsProvider(123,{unwatchAll:()=>{watcherCloses++}})
  return {tabs,masters,master,counts:()=>({masterCloses,tabCloses,watcherCloses})}
}

test('SSH tab release cannot close independently owned panel master, idempotent disposal',()=>{
  const {tabs,masters,master,counts}=fixture()
  tabs.dispose(123);tabs.dispose(123)
  assert.equal(tabs.size,0);assert.equal(master.state,'ready')
  assert.deepEqual(counts(),{masterCloses:0,tabCloses:1,watcherCloses:1})
  masters.disposeAll();masters.disposeAll()
  assert.deepEqual(counts(),{masterCloses:1,tabCloses:1,watcherCloses:1})
})

test('panel master reacquire cancels delayed release, final TTL frees only its resources', t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {tabs,masters,master,counts}=fixture()
  master.acquire();masters.release('fixture')
  t.mock.timers.tick(SSH_SESSION_CONFIG.MASTER_IDLE_DISPOSE_MS-1)
  assert.equal(master.state,'ready')
  master.acquire();t.mock.timers.tick(2)
  assert.equal(master.state,'ready')
  masters.release('fixture');t.mock.timers.tick(SSH_SESSION_CONFIG.MASTER_IDLE_DISPOSE_MS)
  assert.equal(master.state,'idle');assert.equal(tabs.size,1)
  assert.deepEqual(counts(),{masterCloses:1,tabCloses:0,watcherCloses:0})
  masters.disposeAll();tabs.dispose(123)
  assert.deepEqual(counts(),{masterCloses:1,tabCloses:1,watcherCloses:1})
})

test('panel SSH fallback after registry teardown cannot recreate a master', async () => {
  const { tabs, masters } = fixture()
  let resolveExec
  tabs.get(123).channel.exec = () => new Promise(resolve => { resolveExec = resolve })
  masters._ensureMaster = () => { throw Error('late master creation') }
  const pending = masters.exec('fixture', {}, 'synthetic')
  masters.disposeAll()
  resolveExec({ code: 255 })
  assert.deepEqual(await pending, { error: 'shutdown-in-progress' })
  assert.deepEqual(await masters.acquire('fixture', {}), { ok: false, reason: 'shutdown-in-progress' })
})

test('disposing connecting stdio panel master invalidates late ready callback', async t => {
  const { master } = fixture()
  master.dispose()
  let resolveReady
  let disposed = 0
  t.mock.method(SshStdioChannel.prototype, 'waitReady', () => new Promise(resolve => { resolveReady = resolve }))
  t.mock.method(SshStdioChannel.prototype, 'dispose', () => { disposed++ })
  const connecting = master._connectStdio()
  master.dispose()
  const immediateDisposes = disposed
  resolveReady(true)
  const result = await connecting
  assert.equal(immediateDisposes, 1)
  assert.deepEqual(result, { ok: false, reason: 'disposed' })
  assert.equal(master.state, 'idle')
  assert.equal(master._channel, null)
  assert.equal(disposed, 1)
})

test('agent listing rejects stale borrowed channel or saved master after SSH destination edit', async () => {
  const { tabs, masters, master } = fixture()
  const old = { id: 'fixture', host: 'old.invalid', user: 'qa', port: 22 }
  const next = { ...old, host: 'new.invalid' }
  tabs.get(123).agentConnectionKey = remoteConnectionKey(old)
  master.agentConnectionKey = remoteConnectionKey(old)
  let calls = 0
  tabs.get(123).channel.exec = async () => { calls++; return { code: 0 } }
  assert.deepEqual(await masters.exec('fixture', next, 'synthetic', [], { strictAgentRoute: true }), { error: 'connection-changed' })
  assert.equal(calls, 0)
  assert.deepEqual(await masters.exec('fixture', old, 'synthetic', [], { strictAgentRoute: true }), { code: 0 })
  assert.equal(calls, 1)
  tabs.dispose(123)
  assert.deepEqual(await masters.exec('fixture', next, 'synthetic', [], { strictAgentRoute: true }), { error: 'connection-changed' })
  masters.disposeAll()
})
