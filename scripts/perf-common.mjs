export const SCENARIOS=['startup','idle','terminal','lifecycle','diagnostics','trackpad']
export function parseArgs(args){
  let mode=null, scenarios=null
  for(const a of args){
    if(a==='--quick'||a==='--full'){if(mode)throw Error('choose one mode');mode=a}
    else if(a.startsWith('--scenario=')){if(scenarios)throw Error('duplicate scenario');scenarios=a.slice(11).split(',');if(!scenarios.length||scenarios.some(s=>!SCENARIOS.includes(s))||new Set(scenarios).size!==scenarios.length)throw Error('invalid scenario')}
    else throw Error('unknown option')
  }
  return {full:mode==='--full',scenarios:scenarios||SCENARIOS}
}
export function summarize(values){
  const xs=values.filter(x=>typeof x==='number'&&Number.isFinite(x)).toSorted((a,b)=>a-b),n=xs.length
  return {n,errors:values.length-n,min:n?xs[0]:null,max:n?xs[n-1]:null,median:n?(xs[Math.floor((n-1)/2)]+xs[Math.floor(n/2)])/2:null,p95:n>=20?xs[Math.ceil(.95*n)-1]:null}
}
export const PHASES = ['T1','T2','T3','T4','complete']
export const validatePhases = phases => Array.isArray(phases) && phases.length === PHASES.length && phases.every((value,i)=>value===PHASES[i])
export const classifyRun=({exitCode,signal,timeout,complete,errors=[]})=>exitCode===0&&!signal&&!timeout&&complete&&errors.length===0?'ok':'error'

/** Absolute and relative difference of medians; percentage is undefined at zero. */
export function delta(before, after) {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return { absolute:null, percent:null }
  return {absolute:after-before,percent:before===0?null:(after-before)/before*100}
}
