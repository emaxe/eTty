// Fixed synthetic output only, never executes input as a command.
const mode=process.argv[2], bytes=Number(process.argv[3]||0), tag=process.argv[4]||'FIX'
if(!/^[A-Z0-9]+$/.test(tag)||!Number.isSafeInteger(bytes)||bytes<0||bytes>2100000)process.exit(2)
const payload=Array.from({length:Math.ceil(bytes/64)},(_,i)=>String(i).padStart(5,'0')+' '+('x'.repeat(57))+'\n').join('').slice(0,bytes)
const write=()=>process.stdout.write(payload)
if(mode==='block'){write();process.stdout.write('\nR09-'+tag+'-DONE\n')}
else if(mode==='stream'){const t=setInterval(write,100);setTimeout(()=>{clearInterval(t);process.stdout.write('\nR09-'+tag+'-DONE\n')},4000)}
else process.exit(2)
