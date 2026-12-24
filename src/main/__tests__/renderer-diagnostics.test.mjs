import test from 'node:test'
import assert from 'node:assert/strict'

// The actual renderer module; no Electron or native Keychain.
const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
Object.defineProperty(globalThis, 'window', {value:{}, configurable:true})
const {diagnostics:d} = await import('../../renderer/core/diagnostics.js')
if(original)Object.defineProperty(globalThis,'window',original);else delete globalThis.window

test('disabled diagnostics does not retain records for 1000 completed processes', () => {
  d.destroy()
  try {
    for(let pid=1;pid<=1000;pid++) {
      d.recordPtyData(pid,17)
      d.recordXtermState(pid,10,2,'canvas')
    }
    assert.equal(d._ptyDataCounter.size,0)
    assert.equal(d._xtermStates?.size||0,0)
  } finally { d.destroy() }
})

test('start stop and restart release counters, timers and completed pid', () => {
  const globals={window:{},document:{querySelectorAll:()=>[]},requestAnimationFrame:()=>17,cancelAnimationFrame:()=>{},setInterval:()=>19,clearInterval:()=>{}}
  const prior={}
  for(const [k,v] of Object.entries(globals)){prior[k]=Object.getOwnPropertyDescriptor(globalThis,k);Object.defineProperty(globalThis,k,{value:v,configurable:true,writable:true})}
  try {
    d.destroy();d.start();d.start()
    assert.equal(d._intervalId,19)
    d.recordPtyData(100,32);d.recordXtermState(100,10,1,'dom')
    assert.equal(d._ptyDataCounter.size,1);assert.equal(d._xtermStates.size,1)
    d.forgetPty(100)
    assert.equal(d._ptyDataCounter.size,0);assert.equal(d._xtermStates.size,0)
    d.recordPtyData(100,2048);assert.equal(d._ptyStats(2000)[100],1)
    d.recordPtyData(100,16);assert.equal(d._ptyStats(0)[100],null)
    d.recordXtermState(100,10,1,'canvas')
    d.stop();d.stop();assert.equal(d._intervalId,null);assert.equal(d._rafId,null)
    assert.equal(d._ptyDataCounter.size,0);assert.equal(d._xtermStates.size,0)
    d.start();d._sample();const sample=JSON.parse(d.exportJSON()).at(-1)
    assert.equal(sample.heapUsedMB,null);assert.equal(sample.heapTotalMB,null)
    assert.equal(sample.ptyUnit,'Ki UTF-16 code units/s')
  }finally{
    d.destroy()
    for(const [k,v] of Object.entries(prior)){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k]}
  }
})
