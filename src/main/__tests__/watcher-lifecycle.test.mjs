import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { FileManager } from '../file-manager.js'

function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'etty-r09-watch-'))
  const manager=new FileManager(),received=[]
  const wc={isDestroyed:()=>false,send:(channel,payload)=>received.push({channel,payload})}
  t.after(()=>{manager.unwatchAll();rmSync(dir,{recursive:true,force:true})})
  return {dir,manager,received,wc}
}
test('late close of old watcher does not untrack a reopened directory', async t=>{
  const {dir,manager,wc}=setup(t)
  assert.equal(manager.watchDir(dir,wc,true),dir)
  const old=manager._watchers.get(dir),closed=once(old,'close')
  manager.unwatchDir(dir)
  manager.watchDir(dir,wc,true)
  const replacement=manager._watchers.get(dir)
  t.after(()=>replacement.close())
  await closed
  assert.notEqual(replacement,old)
  assert.equal(manager.getWatcherCount(),1)
  assert.equal(manager._watchers.get(dir),replacement)
  assert.equal(manager.getRootWatcherPath(),dir)
  manager.unwatchAll();assert.equal(manager.getWatcherCount(),0)
})
test('closing watcher cancels pending debounced notification', {timeout:4000}, async t=>{
  const {dir,manager,wc,received}=setup(t)
  manager.watchDir(dir,wc,true)
  const old=manager._watchers.get(dir)
  old.ref() // test waits for one real FS event, production retains nonpersistent watcher
  const changed=once(old,'change',{signal:AbortSignal.timeout(1500)})
  writeFileSync(join(dir,'fixture.txt'),'synthetic')
  await changed
  manager.unwatchDir(dir)
  await pause(650)
  assert.equal(received.length,0)
})
