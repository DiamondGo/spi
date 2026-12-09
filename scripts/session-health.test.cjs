const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), Module = require('node:module'), ts = require('typescript')
// Production session paths are canonical; macOS /var is an alias of /private/var.
const root = path.resolve(__dirname, '..'), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-health-')))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)
function deferred() { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b }); return {promise,resolve,reject} }
const tick = () => new Promise(resolve => setImmediate(resolve)), instances = []
let failNext = false
class FakePi {
  constructor(id, cwd, file, pi, extension, token) {
    this.id=id; this.cwd=cwd; this.file=file; this.token=token; this.hasExited=false; this.commands=[]
    this.child={stdin:{writable:true,write(){return true}}}; this.state={sessionFile:file,isStreaming:false}; this.fail=failNext; failNext=false
    instances.push(this)
    queueMicrotask(() => { if(this.fail===true){this.exit();return} this.onEvent({type:'extension_ui_request',method:'notify',message:'spi-session-current:'+token+':'+JSON.stringify({cwd:this.cwd,file:this.state.sessionFile,reason:'startup'})});this.onEvent({type:'extension_ui_request',method:'notify',message:'spi-permission-ready:'+token}) })
  }
  async readAtBoundary(type,capture) { return capture(await this.sendCommand(type)) }
  sendCommand(type, fields) {
    this.commands.push(type)
    if (this.hasExited) return Promise.reject(new Error('exited'))
    if (type==='get_state' && this.fail==='late') return Promise.reject(new Error('startup failed before late exit'))
    if (type==='get_state') return this.probe ? this.probe() : Promise.resolve({...this.state})
    if (type==='get_messages' && this.failHistory) return Promise.reject(Error('fixture history publication unavailable'))
    if (type==='get_messages') return Promise.resolve({messages:[{role:'user',content:'saved history'}]})
    if (type==='prompt') { (this.prompts=this.prompts||[]).push(fields); return this.delivery ? this.delivery.promise : Promise.resolve({}) }
    return Promise.resolve({})
  }
  exit() { if(this.hasExited)return; this.hasExited=true; this.onExit(1); this.onDrained?.() }
  close() { this.exit() }
  kill() { if(this.fail!=='late')this.exit() }
  async waitForExit() {}
  async terminate() { if(this.termination) await this.termination.promise; this.exit() }
}
const { PiManager }=load('src/main/pi/piManager.ts', {'./piSession':{PiSession:FakePi}, './extensionUi':load('src/main/pi/extensionUi.ts')})
const { YoloPolicy }=load('src/main/pi/yolo.ts')
const { agentSafetyDecisions }=load('src/main/agents/agentSafety.ts')
const extension=path.join(tmp,'bridge.mjs'), file=path.join(tmp,'saved.jsonl'); fs.writeFileSync(extension,'//fixture'); fs.writeFileSync(path.join(tmp,'piContextProtocol.js'),'// fixture protocol'); fs.writeFileSync(file,'{}\n')
const managers=[]; let count=0
async function setup() {
  const events=[], closed=[], yolo=new YoloPolicy(()=>{})
  const manager=new PiManager('fake',yolo,extension,e=>events.push(e),id=>closed.push(id),()=>true)
  managers.push(manager)
  const {sessionId:id}=await manager.open(tmp,file)
  return {manager,id,pi:instances.at(-1),events,closed,yolo}
}
async function check(name, fn) { await fn(); count++; console.log('PASS',name) }
;(async()=>{ try {
  await check('idle probes are single-flight and never send prompts or fetch entire history',async()=>{
    const {manager,id,pi}=await setup(), gate=deferred(); pi.probe=()=>gate.promise
    const a=manager.checkSession(id),b=manager.checkSession(id); assert.strictEqual(a,b)
    gate.resolve({...pi.state}); assert.equal((await a).status,'healthy')
    assert.equal(pi.commands.filter(x=>x==='get_state').length,2); assert.ok(!pi.commands.includes('prompt')); assert.ok(!pi.commands.includes('get_messages'))
  })
  await check('post-allow cancellation clears only its context fence, preserves prior holds and never misreports a live pending guard',async()=>{
    for(const held of [false,true]){
      const {manager,id,pi,yolo}=await setup(),operationId='00000000-0000-4000-8000-000000000001';pi.state.sessionId='native-cancel'
      if(held)yolo.hold(id)
      const frame=(phase)=>({type:'spi_context_transition',protocol:1,token:pi.token,operationId,method:'newSession',phase,outcome:'cancelled',nativeId:'native-cancel',file,cwd:tmp})
      pi.onEvent(frame('begin'));pi.onEvent({type:'extension_ui_request',id:'private-change',method:'select',title:'spi-session-boundary:'+pi.token+':'+JSON.stringify({operationId,cwd:tmp})})
      await tick();assert.equal(yolo.executionState(id).held,held);assert.equal((await manager.checkSession(id)).status,'healthy');assert.ok(manager.fileOwnership(file).uncertainIds.includes(id))
      pi.onEvent(frame('end'));await tick();await tick()
      assert.equal(manager.fileOwnership(file).uncertainIds.includes(id),false);assert.equal(yolo.executionState(id).held,held);assert.equal((await manager.checkSession(id)).status,'healthy');assert.equal((await manager.open(tmp,file)).sessionId,id)
    }
  })
  await check('explicit check/state/boundary reads repair a cancelled unchanged context after a transient sync failure without retry spin',async()=>{
    for(const failure of ['state','history'])for(const retry of ['check','state','boundary']){
      const {manager,id,pi}=await setup(),op='00000000-0000-4000-8000-000000000009';pi.state.sessionId='native-retry'
      if(failure==='state')pi.probe=()=>Promise.reject(Error('fixture sync unavailable'));else pi.failHistory=true
      const frame=phase=>({type:'spi_context_transition',protocol:1,token:pi.token,operationId:op,method:'newSession',phase,outcome:'cancelled',nativeId:'native-retry',file,cwd:tmp})
      pi.onEvent(frame('begin'));pi.onEvent({type:'extension_ui_request',id:'retry-boundary',method:'select',title:'spi-session-boundary:'+pi.token+':'+JSON.stringify({operationId:op,cwd:tmp})});pi.onEvent(frame('end'))
      await tick();await tick();assert.equal(manager.fileOwners.get(id).boundary,true);const calls=pi.commands.length;await tick();await tick();assert.equal(pi.commands.length,calls,'no automatic failed-read spin')
      pi.probe=undefined;pi.failHistory=false
      if(retry==='check')await manager.checkSession(id);else if(retry==='state')await manager.getState(id);else await manager.readAtBoundary(id,'get_state',s=>s)
      await tick();await tick();assert.equal(manager.fileOwners.get(id).boundary,false,retry+' must trigger publication even when identity did not change');assert.equal((await manager.open(tmp,file)).sessionId,id);assert.equal(pi.commands.filter(t=>t==='prompt').length,0)
    }
  })
  await check('begin-only and ready-before-end never allow recovery or authoritative reads',async()=>{
    const {manager,id,pi}=await setup(),op='00000000-0000-4000-8000-000000000008';pi.onEvent({type:'spi_context_transition',protocol:1,token:pi.token,operationId:op,method:'newSession',phase:'begin'})
    const count=instances.length;await assert.rejects(manager.recoverSession(id),/changing/);assert.equal(instances.length,count);assert.equal(pi.hasExited,false)
    await assert.rejects(manager.getState(id),/ownership changed/);await assert.rejects(manager.readAtBoundary(id,'get_state',x=>x),/ownership changed/)
    pi.onEvent({type:'extension_ui_request',method:'notify',message:'spi-session-current:'+pi.token+':'+JSON.stringify({cwd:tmp,file,reason:'new'})});await tick();await assert.rejects(manager.recoverSession(id),/changing/);assert.equal(manager.fileOwners.get(id).publishedReset,0);assert.ok(manager.fileOwners.get(id).boundary)
  })
  await check('task starts replay ordered owner health without probing or accepting retired/dead writers',async()=>{
    const {manager,id,pi,events}=await setup(),commands=pi.commands.length
    pi.onEvent({type:'agent_start'})
    const first=events.filter(e=>e.event.type==='spi_session_health').at(-1).event.health
    assert.equal(first.status,'healthy');assert.ok(Number.isSafeInteger(first.revision));assert.equal(pi.commands.length,commands)
    pi.onEvent({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'working'}})
    assert.equal(events.filter(e=>e.event.type==='spi_session_health').length,1)
    pi.onEvent({type:'agent_start'})
    const second=events.filter(e=>e.event.type==='spi_session_health').at(-1).event.health
    assert.ok(second.revision>first.revision);assert.equal(pi.commands.length,commands)
    await manager.getState(id)
    assert.equal(pi.commands.length,commands+1)
    assert.ok(events.filter(e=>e.event.type==='spi_session_health').at(-1).event.health.revision>second.revision)
    pi.exit();const n=events.length;pi.onEvent({type:'agent_start'});assert.equal(events.length,n)
    const result=await manager.recoverSession(id),snapshot=events.filter(e=>e.event.type==='spi_session_health').at(-1).event.health
    assert.deepEqual(result.health,snapshot);assert.equal(snapshot.status,'healthy');assert.ok(snapshot.revision>second.revision)
    const after=events.length;pi.onEvent({type:'agent_start'});assert.equal(events.length,after)
  })
  await check('opening/idle/running sessions schedule no health timers or unsolicited probes',async()=>{
    const set=global.setTimeout, clear=global.clearTimeout, timers=new Set()
    global.setTimeout=(...args)=>{const timer=set(...args);timers.add(timer);return timer}
    global.clearTimeout=timer=>{timers.delete(timer);return clear(timer)}
    try {
      const {pi}=await setup();assert.equal(timers.size,0)
      const n=pi.commands.length;pi.state.isStreaming=true;pi.onEvent({type:'agent_start'});await tick()
      assert.equal(timers.size,0);assert.equal(pi.commands.length,n)
    } finally {global.setTimeout=set;global.clearTimeout=clear}
  })
  await check('a user send repairs a missed settlement and wakes the stale busy queue without polling',async()=>{
    const {manager,id,pi,events}=await setup()
    pi.state.isStreaming=true; pi.onEvent({type:'agent_start'})
    pi.state.isStreaming=false // No agent_settled event reached sPi.
    manager.submitMessage(id,{clientId:'waiting',text:'next'}); await tick()
    assert.equal(pi.commands.filter(x=>x==='prompt').length,1)
    const calibrated=events.find(e=>e.event.type==='spi_session_health'&&e.event.state)
    assert.equal(calibrated.event.state.isStreaming,false); assert.equal(calibrated.event.messages[0].content,'saved history')
  })
  await check('timeout pauses outbox, alerts, and a successful probe never auto-resumes it',async()=>{
    const {manager,id,pi}=await setup()
    pi.state.isStreaming=true; pi.onEvent({type:'agent_start'}); manager.submitMessage(id,{clientId:'p',text:'keep'}); await tick()
    pi.probe=()=>Promise.reject(new Error('timeout'))
    assert.equal((await manager.checkSession(id)).status,'unresponsive')
    assert.equal(manager.getPendingMessages(id).paused,true)
    pi.probe=null; pi.state.isStreaming=false
    assert.equal((await manager.checkSession(id)).status,'healthy'); await tick()
    assert.ok(!pi.commands.includes('prompt')); assert.equal(manager.getPendingMessages(id).items[0].text,'keep')
    manager.resumePendingMessages(id); await tick(); assert.equal(pi.commands.filter(x=>x==='prompt').length,1)
  })
  await check('fresh work clears stale transport alerts but never resumes queued work or approval holds',async()=>{
    const {manager,id,pi,events,yolo}=await setup();yolo.setEnabled(id,true)
    pi.state.isStreaming=true;pi.onEvent({type:'agent_start'});manager.submitMessage(id,{clientId:'paused',text:'keep'});await tick()
    pi.probe=()=>Promise.reject(new Error('timeout'));await manager.checkSession(id)
    const n=pi.commands.length
    pi.onEvent({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'working'}})
    assert.equal(events.filter(e=>e.event.type==='spi_session_health').at(-1).event.health.status,'healthy')
    assert.equal(pi.commands.length,n);assert.equal(manager.getPendingMessages(id).paused,true);assert.equal(manager.getPendingMessages(id).items[0].text,'keep')
    assert.equal(agentSafetyDecisions.canAutoAnswerTool(manager.executionContext(id).read,()=>yolo.isEnabled(id)).allowed,false)
  })
  await check('a late probe failure cannot overwrite more recent agent output or pause a live task',async()=>{
    const {manager,id,pi,events,yolo}=await setup();yolo.setEnabled(id,true);pi.onEvent({type:'agent_start'})
    const gate=deferred();pi.probe=()=>gate.promise
    const request=manager.checkSession(id)
    pi.onEvent({type:'tool_execution_update',toolCallId:'tool',partialResult:{content:[]}})
    gate.reject(new Error('old timeout'));assert.equal((await request).status,'healthy')
    assert.ok(!events.some(e=>e.event.health?.status==='unresponsive'));assert.equal(manager.getPendingMessages(id).paused,false);assert.equal(agentSafetyDecisions.canAutoAnswerTool(manager.executionContext(id).read,()=>yolo.isEnabled(id)).allowed,true)
  })
  await check('private notifications are not working-state evidence and late exited events cannot revive a tab',async()=>{
    const {manager,id,pi,events}=await setup();pi.probe=()=>Promise.reject(new Error('timeout'));await manager.checkSession(id)
    pi.onEvent({type:'extension_ui_request',method:'notify',message:'ordinary notification'})
    assert.equal(events.filter(e=>e.event.type==='spi_session_health').at(-1).event.health.status,'unresponsive')
    pi.exit();const n=events.length;pi.onEvent({type:'agent_start'});assert.equal(events.length,n)
    assert.equal((await manager.checkSession(id)).status,'exited')
  })
  await check('stdout activity cannot declare a closed RPC input stream healthy',async()=>{
    const {manager,id,pi,events}=await setup();pi.probe=()=>Promise.reject(new Error('pipe unavailable'));await manager.checkSession(id)
    pi.child.stdin.writable=false
    pi.onEvent({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'old task output'}})
    assert.equal(events.filter(e=>e.event.type==='spi_session_health').at(-1).event.health.status,'unresponsive')
    assert.equal((await manager.checkSession(id)).status,'unresponsive')
  })
  await check('an idle send RPC failure triggers one diagnostic check and preserves the unsent message',async()=>{
    const {manager,id,pi,events}=await setup();pi.probe=()=>Promise.reject(new Error('RPC unavailable'))
    const n=pi.commands.filter(x=>x==='get_state').length
    manager.submitMessage(id,{clientId:'idle-fail',text:'do not lose'});await tick()
    assert.equal(pi.commands.filter(x=>x==='get_state').length,n+2) // Failed normal state query + diagnostic.
    assert.equal(events.at(-1).event.health.status,'unresponsive')
    assert.equal(manager.getPendingMessages(id).paused,true);assert.equal(manager.getPendingMessages(id).items[0].text,'do not lose')
    assert.ok(!pi.commands.includes('prompt'))
  })
  await check('an unconfirmed handoff triggers a diagnostic but never retries a possibly delivered prompt',async()=>{
    const {manager,id,pi,events}=await setup();pi.delivery=deferred()
    manager.submitMessage(id,{clientId:'handoff-fail',text:'only once'});await tick();pi.delivery.reject(new Error('ACK timeout'));await tick()
    assert.equal(pi.commands.filter(x=>x==='prompt').length,1)
    assert.equal(manager.getPendingMessages(id).paused,true);assert.equal(manager.getPendingMessages(id).items[0].status,'failed')
    assert.equal(events.at(-1).event.health.status,'healthy')
  })
  await check('unexpected exit keeps the tab/file/outbox; closing an exited tab still works',async()=>{
    const {manager,id,pi,events,closed}=await setup()
    pi.state.isStreaming=true; pi.onEvent({type:'agent_start'}); manager.submitMessage(id,{clientId:'q',text:'unsent'}); await tick()
    pi.exit(); assert.equal(manager.size,1); assert.equal(closed.length,0)
    assert.equal(events.at(-1).event.health.status,'exited'); assert.equal(manager.getPendingMessages(id).items[0].text,'unsent')
    await manager.close(id); assert.equal(manager.size,0); assert.deepEqual(closed,[id])
  })
  await check('steer injects into the live run instead of waiting in the outbox',async()=>{
    const {manager,id,pi}=await setup()
    pi.state.isStreaming=true; pi.onEvent({type:'agent_start'})
    const receipt=await manager.submitMessage(id,{clientId:'steer-live',text:'cut in',priority:true})
    assert.equal(receipt.id,'steer-live')
    assert.deepEqual(pi.prompts.at(-1),{message:'cut in',streamingBehavior:'steer'})
    assert.equal(manager.getPendingMessages(id).items.length,0)
  })
  await check('steer while idle starts a run directly without touching the outbox',async()=>{
    const {manager,id,pi}=await setup()
    const receipt=await manager.submitMessage(id,{clientId:'steer-idle',text:'start now',priority:true})
    assert.equal(receipt.id,'steer-idle')
    assert.deepEqual(pi.prompts.at(-1),{message:'start now',streamingBehavior:'steer'})
    assert.equal(manager.getPendingMessages(id).items.length,0)
  })
  await check('steer carries images through the native injection',async()=>{
    const {manager,id,pi}=await setup()
    pi.state.isStreaming=true; pi.onEvent({type:'agent_start'})
    await manager.submitMessage(id,{clientId:'steer-img',text:'look',images:[{data:'AQ==',mimeType:'image/png'}],priority:true})
    assert.deepEqual(pi.prompts.at(-1),{message:'look',streamingBehavior:'steer',images:[{type:'image',data:'AQ==',mimeType:'image/png'}]})
  })
  await check('getState reflects the native steering queue from queue_update events',async()=>{
    const {manager,id,pi}=await setup()
    assert.deepEqual((await manager.getState(id)).steering,[])
    pi.onEvent({type:'queue_update',steering:['a','b'],followUp:[]})
    const s1=await manager.getState(id)
    assert.deepEqual(s1.steering,['a','b']); assert.deepEqual(s1.followUp,[])
    pi.onEvent({type:'queue_update',steering:['b'],followUp:['c']})
    const s2=await manager.getState(id)
    assert.deepEqual(s2.steering,['b']); assert.deepEqual(s2.followUp,['c'])
  })
  await check('steer with an in-flight handoff keeps the outbox order instead of racing the drain',async()=>{
    const {manager,id,pi}=await setup(); pi.delivery=deferred()
    manager.submitMessage(id,{clientId:'fu',text:'held'}); await tick()
    assert.equal(manager.getPendingMessages(id).items[0].status,'dispatching')
    const receipt=await manager.submitMessage(id,{clientId:'steer-held',text:'cut in',priority:true})
    const items=manager.getPendingMessages(id).items
    assert.equal(items[1].id,receipt.id)
    assert.deepEqual(items.map(x=>x.text),['held','cut in'])
    assert.equal(items[1].priority,true)
    assert.ok(!pi.prompts.some(p=>p.streamingBehavior==='steer'))
    pi.delivery.resolve({disposition:'started'})
  })
  await check('steer with held outbox work queues at the front without a direct prompt',async()=>{
    const {manager,id,pi}=await setup()
    pi.state.isStreaming=true; pi.onEvent({type:'agent_start'})
    manager.submitMessage(id,{clientId:'fu',text:'held'}); await tick()
    const item=manager.getPendingMessages(id).items[0]
    manager.editPendingMessage(id,item.id,item.revision)
    pi.state.isStreaming=false // The run settled while the item is held for editing.
    const receipt=await manager.submitMessage(id,{clientId:'steer-edit',text:'cut in',priority:true})
    const items=manager.getPendingMessages(id).items
    assert.equal(items[0].id,receipt.id)
    assert.deepEqual(items.map(x=>x.text),['cut in','held'])
    assert.equal(items[0].priority,true)
    assert.ok(!(pi.prompts||[]).some(p=>p.streamingBehavior==='steer'))
  })
  await check('steer fails without queueing when the session is gone',async()=>{
    const {manager,id,pi}=await setup()
    pi.exit()
    await assert.rejects(manager.submitMessage(id,{clientId:'steer-dead',text:'lost',priority:true}))
    assert.equal(manager.getPendingMessages(id).items.length,0)
  })
  await check('recovery is single-flight, waits for old process exit, retains identity and pauses outbox with YOLO off',async()=>{
    const {manager,id,pi,yolo}=await setup(); yolo.setEnabled(id,true)
    pi.state.isStreaming=true; pi.onEvent({type:'agent_start'}); manager.submitMessage(id,{clientId:'q',text:'retain',images:[{data:'YQ==',mimeType:'image/png'}]}); await tick()
    pi.termination=deferred(); const n=instances.length,a=manager.recoverSession(id),b=manager.recoverSession(id)
    assert.strictEqual(a,b); await tick(); assert.equal(instances.length,n)
    pi.termination.resolve(); const recovered=await a,newPi=instances.at(-1)
    assert.equal(newPi.id,id); assert.equal(newPi.file,file); assert.equal(recovered.messages[0].content,'saved history')
    assert.equal(manager.getPendingMessages(id).items[0].text,'retain'); assert.equal(manager.getPendingMessages(id).items[0].images[0].data,'YQ==')
    assert.equal(manager.getPendingMessages(id).paused,true); assert.ok(!newPi.commands.includes('prompt')); assert.equal(yolo.snapshot().sessions[id].enabled,false)
    assert.equal((await manager.open(tmp,file)).sessionId,id)
  })
  await check('unconfirmed delivery remains failed after restart; late old ACK cannot remove it',async()=>{
    const {manager,id,pi}=await setup(); pi.delivery=deferred()
    manager.submitMessage(id,{clientId:'inflight',text:'possibly delivered'}); await tick()
    assert.equal(manager.getPendingMessages(id).items[0].status,'dispatching')
    await manager.recoverSession(id); pi.delivery.resolve({}); await tick()
    assert.equal(manager.getPendingMessages(id).items[0].status,'failed'); assert.equal(manager.getPendingMessages(id).paused,true)
    manager.resumePendingMessages(id); await tick(); assert.ok(!instances.at(-1).commands.includes('prompt'))
  })
  await check('failed restart keeps saved identity and queue for a second recovery attempt',async()=>{
    const {manager,id,pi}=await setup(); pi.exit(); failNext=true
    await assert.rejects(manager.recoverSession(id)); assert.equal(manager.size,1)
    assert.equal((await manager.checkSession(id)).status,'exited')
    assert.equal((await manager.recoverSession(id)).state.sessionFile,file)
  })
  await check('a failed replacement exiting after the recovery rejection remains recoverable; retired events are ignored',async()=>{
    const {manager,id}=await setup(); failNext='late'
    await assert.rejects(manager.recoverSession(id),/startup failed/)
    const failed=instances.at(-1)
    assert.doesNotThrow(()=>failed.onEvent({type:'agent_start'}))
    failed.exit();assert.equal(manager.size,1);assert.equal((await manager.checkSession(id)).status,'exited')
    assert.equal((await manager.recoverSession(id)).state.sessionFile,file)
  })
  await check('missing session files fail closed rather than creating a replacement conversation',async()=>{
    const {manager,id}=await setup(); fs.unlinkSync(file)
    const n=instances.length; await assert.rejects(manager.recoverSession(id),/会话文件/); assert.equal(instances.length,n)
    fs.writeFileSync(file,'{}\n')
  })
  await check('stale health replies cannot overwrite a restarted process or newer streaming events',async()=>{
    const {manager,id,pi,events}=await setup(); const gate=deferred(); pi.probe=()=>gate.promise
    const pending=manager.checkSession(id); await manager.recoverSession(id); const n=events.length
    gate.resolve({sessionFile:'/WRONG',isStreaming:true}); await pending
    assert.equal(events.length,n); assert.equal((await manager.getState(id)).sessionFile,file)
    const fresh=instances.at(-1), next=deferred(); fresh.probe=()=>next.promise
    const check=manager.checkSession(id); fresh.onEvent({type:'agent_start'}); next.resolve({sessionFile:file,isStreaming:false}); await check
    assert.equal(events.at(-1).event.state,undefined)
  })
  await check('prolonged event silence warns but never restarts or aborts a long tool',async()=>{
    const {manager,id,pi}=await setup(); pi.state.isStreaming=true; pi.onEvent({type:'agent_start'})
    const now=Date.now; Date.now=()=>now()+121000
    try { assert.equal((await manager.checkSession(id)).stalled,true); assert.equal(pi.hasExited,false); assert.ok(!pi.commands.includes('abort')) } finally {Date.now=now}
  })
  // Standard recovery UI and replica checks live in agent-gui, agent-store and the real recovery smoke.
  console.log(`RESULT PASS ${count} session health/recovery checks`)
} finally {for(const manager of managers)await manager.closeAll();fs.rmSync(tmp,{recursive:true,force:true})} })().catch(error=>{console.error(error);process.exitCode=1})
