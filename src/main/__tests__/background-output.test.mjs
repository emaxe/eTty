import test from 'node:test'
import assert from 'node:assert/strict'
import { enqueueBackgroundData, flushScheduledOutput } from '../../renderer/core/background-output.js'

const queue = () => ({_pendingData:[],_pendingDataSize:0,_oscMaybeLost:false})
const limit=1024*1024

test('background queue keeps exact UTF-16 limit and truncates at +1, then accepts marker',()=>{
  const t=queue()
  enqueueBackgroundData(t,'a'.repeat(limit-1));enqueueBackgroundData(t,'b')
  assert.equal(t._pendingDataSize,limit);assert.equal(t._oscMaybeLost,false)
  enqueueBackgroundData(t,'c')
  assert.deepEqual(t._pendingData,['…[truncated]\n']);assert.equal(t._oscMaybeLost,true)
  enqueueBackgroundData(t,'R09-test')
  assert.deepEqual(t._pendingData,['…[truncated]\n','R09-test'])
})

test('Unicode accounting is code units not UTF-8 bytes; astral characters count as two',()=>{
  const t=queue();enqueueBackgroundData(t,'Ж'.repeat(limit-2));enqueueBackgroundData(t,'🙂')
  assert.equal(t._pendingDataSize,limit);assert.equal(t._oscMaybeLost,false)
  enqueueBackgroundData(t,'Ж');assert.equal(t._oscMaybeLost,true)
})


test('scheduled frame is cancelled and parsed exactly once before background queue', ()=>{
  const writes=[],cancelled=[]
  const t={_writeRaf:17,_writeBuffer:['first','-frame'],_pendingData:['second'],term:{write:s=>writes.push(s)}}
  const cancel=id=>cancelled.push(id)
  assert.equal(flushScheduledOutput(t,cancel),true)
  t.term.write(t._pendingData.join(''))
  assert.equal(flushScheduledOutput(t,cancel),false)
  assert.deepEqual(cancelled,[17])
  assert.deepEqual(writes,['first-frame','second'])
  assert.equal(t._writeRaf,null);assert.equal(t._writeBuffer,null)
})
