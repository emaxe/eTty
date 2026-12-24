import test from 'node:test'
import assert from 'node:assert/strict'
import { parseArgs, summarize, classifyRun, delta, validatePhases } from '../../../scripts/perf-common.mjs'
import probe from '../../../scripts/perf-probe.cjs'

test('arguments and bounded modes', () => {
  assert.equal(parseArgs([]).full, false)
  assert.deepEqual(parseArgs(['--full', '--scenario=trackpad']).scenarios, ['trackpad'])
  for (const xs of [['--full','--quick'], ['--scenario='], ['--scenario=idle,idle'], ['--bad']]) assert.throws(() => parseArgs(xs))
})
test('finite samples, median, nearest rank and absent data', () => {
  assert.deepEqual(summarize([4,2,null,NaN]), {n:2,errors:2,min:2,max:4,median:3,p95:null})
  assert.equal(summarize(Array.from({length:20},(_,i)=>i+1)).p95,19)
  assert.equal(summarize([]).median,null)
})
test('exit status cannot mask incomplete phase, signal, timeout or failure', () => {
  const ok={exitCode:0,signal:null,timeout:false,complete:true}
  assert.equal(classifyRun(ok),'ok')
  for(const bad of [{exitCode:1},{signal:'SIGABRT'},{timeout:true},{complete:false},{errors:['invalid-marker']}])assert.equal(classifyRun({...ok,...bad}),'error')
})
test('marker distinguishes echo, foreign pid, chunk boundaries and duplicates', () => {
  const {markerProbe}=probe
  assert.throws(()=>markerProbe(1,'R09-OK','echo R09-OK'))
  const p=markerProbe(1,'R09-OK','printf R09- OK')
  assert.equal(p.accept(1,'printf R09- OK'),false)
  assert.equal(p.accept(2,'R09-OK'),false)
  assert.equal(p.accept(1,'R09-'),false)
  assert.equal(p.accept(1,'OK'),true)
  assert.equal(p.duplicate,false)
  p.accept(1,'R09-OK');assert.equal(p.duplicate,true)
})

test('zero or missing baseline cannot invent a percent change',()=>{
  assert.deepEqual(delta(0,2),{absolute:2,percent:null})
  assert.deepEqual(delta(null,2),{absolute:null,percent:null})
  assert.deepEqual(delta(10,5),{absolute:-5,percent:-50})
})

test('phase sequence rejects missing, duplicate, reordered and premature complete',()=>{
  assert.equal(validatePhases(['T1','T2','T3','T4','complete']),true)
  for(const phases of [['T1','T2','complete'],['T1','T2','T2','T4','complete'],['T1','T3','T2','T4','complete'],['complete']])assert.equal(validatePhases(phases),false)
})
