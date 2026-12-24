import test from 'node:test'
import assert from 'node:assert/strict'
import { readAgentProcesses } from '../agent-process.js'
test('only owned local PTY of the main frame, no raw paths/argv, Windows or SSH guessing',()=>{
 const frame={}, sender={mainFrame:frame}, event={sender,senderFrame:frame}
 let reads=0
 const session={webContents:sender,tabId:'a',pty:{get process(){reads++; return 'codex'}}}
 const manager={getSession:pid=>pid===1?session:null}
 const targets=[{pid:1,tabId:'a'}]
 assert.equal(readAgentProcesses(event,targets,manager,'darwin')[0].command,'codex')
 assert.equal(reads,1)
 assert.deepEqual(readAgentProcesses({...event,senderFrame:{}},targets,manager),[])
 assert.deepEqual(readAgentProcesses(event,[{pid:1,tabId:'b'}],manager),[])
 assert.deepEqual(readAgentProcesses({sender:{mainFrame:frame},senderFrame:frame},targets,manager),[])
 assert.equal(readAgentProcesses(event,targets,manager,'win32')[0].command,null)
 session.isSsh=true;assert.equal(readAgentProcesses(event,targets,manager,'darwin')[0].command,null)
 manager.shuttingDown=true; assert.deepEqual(readAgentProcesses(event,targets,manager),[])
 assert.equal(reads,1)
})

test('absolute executable basename is safe but command line and substring are not',()=>{
 const frame={},sender={mainFrame:frame},event={sender,senderFrame:frame}
 const session={webContents:sender,tabId:'a',pty:{process:'/tmp/synthetic/codex'}}
 const manager={getSession:()=>session},targets=[{pid:1,tabId:'a'}]
 assert.equal(readAgentProcesses(event,targets,manager,'linux')[0].command,'codex')
 session.pty.process='vim codex';assert.equal(readAgentProcesses(event,targets,manager,'linux')[0].command,null)
 session.pty.process='/tmp/codex/other';assert.equal(readAgentProcesses(event,targets,manager,'linux')[0].command,'other')
})
