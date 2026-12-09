const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),Module=require('node:module'),ts=require('typescript')
const root=path.resolve(__dirname,'..'),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'spi-extension-ui-test-'))
const load=require('./fixtures/source-module-loader.cjs').createSourceLoader(root,tmp,module)
const ui=load('src/main/pi/extensionUi.ts'),{YoloPolicy}=load('src/main/pi/yolo.ts')
const instances=[],managers=[];let count=0
class FakePi {
  constructor(id,cwd,file,pi,extension,token){this.id=id;this.cwd=cwd;this.token=token;this.wire=[];this.commands=[];this.child={stdin:{writable:true,write:line=>{this.wire.push(JSON.parse(line));return true}}};instances.push(this);queueMicrotask(()=>this.onEvent({type:'extension_ui_request',method:'notify',message:'spi-permission-ready:'+token}))}
  sendCommand(command){this.commands.push(command);if(command==='get_state')return Promise.resolve({sessionFile:path.join(tmp,this.id+'.jsonl')});if(command==='clear_queue'&&this.clearGate)return this.clearGate;return Promise.resolve({steering:[],followUp:[]})}
  close(){if(!this.exited){this.exited=true;this.child.stdin.writable=false;this.onExit(0);this.onDrained?.()}}
  kill(){this.close()}
  async waitForExit(){}
}
const {PiManager}=load('src/main/pi/piManager.ts',{'./piSession':{PiSession:FakePi},'./extensionUi':ui})
const extension=path.join(tmp,'bridge.mjs');fs.writeFileSync(extension,'// fixture');fs.writeFileSync(path.join(tmp,'piContextProtocol.js'),'// fixture protocol')
async function setup(hasUi=true){const events=[],state={hasUi},p=new YoloPolicy(()=>{}),m=new PiManager('fixture',p,extension,e=>events.push(e),()=>{},()=>state.hasUi);managers.push(m);const a=await m.open(tmp);return{m,p,events,state,id:a.sessionId,pi:instances.at(-1)}}
const options=['Allow','Allow always (this project)','Allow always (global)','Block']
const req=(id='r',patch={})=>({type:'extension_ui_request',method:'select',id,title:'Allow bash? "printf SENSITIVE_COMMAND"',options:[...options],...patch})
function bridge(pi,id='bridge'){pi.onEvent({type:'extension_ui_request',method:'select',id,title:'spi-permission:'+pi.token+':'+JSON.stringify({cwd:tmp,tool:'bash',input:{command:'fixture'}}),options:['allow','deny']})}
const delay=ms=>new Promise(r=>setTimeout(r,ms))
async function check(name,fn){await fn();count++;console.log('PASS',name);for(const m of managers)await m.closeAll()}
;(async()=>{try{
  await check('recognizer accepts only complete compatible tool/select formats, not an Allow button alone',()=>{
    for(const tool of ['bash','read','write','edit','grep','find','ls'])assert.deepEqual(ui.recognizeToolApproval(req('x',{title:'Allow '+tool+'? multiline\nbody'})),{adapter:'permission-modes',tool})
    for(const tool of ['write','edit'])assert.equal(ui.recognizeToolApproval(req('x',{title:'Allow '+tool+' on /fixture path?',options:[...options.slice(0,3),'Allow all (enable bypass)','Block']})).tool,tool)
    for(const patch of [{method:'confirm'},{method:'input'},{method:'editor'},{title:'Delete session?'},{title:'Allow login? account'},{title:'Allow bash?'},{title:'Subagent: Allow bash? command'},{title:'Allow Bash? command'},{options:['Allow','Block']},{options:[...options,'Yes']},{options:[...options].reverse()},{message:'additional confirmation'},{placeholder:''},{prefill:''}])assert.equal(ui.recognizeToolApproval(req('x',patch)),null)
  })
  await check('off adds no sPi approval: a Pi-approved tool passes immediately in either switch state',async()=>{
    const {p,id,pi,events}=await setup();bridge(pi,'off');p.setEnabled(id,true);bridge(pi,'on');assert.deepEqual(pi.wire.map(e=>e.value),['allow','allow']);assert.equal(events.length,0)
  })
  await check('YOLO on auto-replies once and emits metadata-only audit, not a live dialog',async()=>{
    const {p,id,pi,events}=await setup();p.setEnabled(id,true);pi.onEvent(req());assert.deepEqual(pi.wire,[{type:'extension_ui_response',id:'r',value:'Allow'}]);assert.equal(events.length,1);assert.equal(events[0].event.resolution,'auto-allow');assert.ok(!JSON.stringify(events).includes('SENSITIVE_COMMAND'))
  })
  await check('YOLO off leaves Pi approvals manual and does not change Pi session policy',async()=>{
    const {id,pi,events,p}=await setup();pi.onEvent(req());assert.equal(pi.wire.length,0);assert.equal(events[0].event.type,'extension_ui_request');assert.deepEqual(p.snapshot().sessions[id],{enabled:false,ready:true})
  })
  await check('off preserves Pi dialogs without inventing a default timeout',async()=>{
    const {pi}=await setup();const original=global.setTimeout;let timers=0;global.setTimeout=(...args)=>{timers++;return original(...args)};try{pi.onEvent(req('no-pi-timeout'))}finally{global.setTimeout=original}assert.equal(timers,0);assert.equal(pi.wire.length,0)
  })
  await check('enabling YOLO resolves visible compatible prompts only in that session',async()=>{
    const {m,p,id,pi,events}=await setup(),b=await m.open(tmp),other=instances.at(-1);pi.onEvent(req());other.onEvent(req('peer'));p.setEnabled(id,true);assert.equal(pi.wire[0].value,'Allow');assert.equal(other.wire.length,0);assert.equal(events.at(-1).event.resolution,'auto-allow');assert.equal(p.snapshot().sessions[b.sessionId].enabled,false)
  })
  await check('disabling YOLO restores manual replies, while Pi-approved commands still run without another gate',async()=>{
    const {p,id,pi}=await setup();p.setEnabled(id,true);pi.onEvent(req('first'));p.setEnabled(id,false);pi.onEvent(req('second'));assert.equal(pi.wire.length,1);bridge(pi);assert.equal(pi.wire.at(-1).value,'allow')
  })
  await check('no live UI fails closed at the native bridge regardless of YOLO',async()=>{
    const a=await setup(false);a.p.setEnabled(a.id,true);a.pi.onEvent(req());assert.equal(a.pi.wire.length,0);await assert.rejects(a.m.answerExtensionUi(a.id,'r',{value:'Allow'}),/已停止/);bridge(a.pi);assert.equal(a.pi.wire.at(-1).value,'deny')
  })
  await check('auth/deletion/plan/unknown/forwarded and confirm/input/editor requests remain manual',async()=>{
    const {p,id,pi,events}=await setup();p.setEnabled(id,true);let n=0
    for(const patch of [{method:'confirm',title:'Delete all sessions?'},{method:'input',title:'Login OTP'},{method:'editor',title:'Edit plan'},{title:'Execute this plan?',options:['Execute','Cancel']},{title:'Allow unknown? action'},{title:'[Subagent x] Allow bash? command'},{options:['Allow','Block']},{message:'another step'}])pi.onEvent(req('unknown-'+(++n),patch))
    assert.equal(pi.wire.length,0);assert.equal(events.length,n)
  })
  await check('manual Block wins the race with enabling YOLO',async()=>{
    const {m,p,id,pi}=await setup();pi.onEvent(req());await m.answerExtensionUi(id,'r',{value:'Block'});p.setEnabled(id,true);assert.deepEqual(pi.wire,[{type:'extension_ui_response',id:'r',value:'Block'}]);await assert.rejects(m.answerExtensionUi(id,'r',{value:'Allow'}),/已取消/)
  })
  await check('auto reply is single-use and never selects persistent/global/bypass options',async()=>{
    const {m,p,id,pi}=await setup();p.setEnabled(id,true);pi.onEvent(req());pi.onEvent(req());p.setEnabled(id,true);await assert.rejects(m.answerExtensionUi(id,'r',{value:'Allow always (global)'}),/已取消/);assert.equal(pi.wire.length,1);assert.equal(pi.wire[0].value,'Allow')
  })
  await check('manual generic responses retain type/option validation',async()=>{
    const {m,id,pi}=await setup();pi.onEvent(req());await assert.rejects(m.answerExtensionUi(id,'r',{value:'invalid'}),/无效/);await m.answerExtensionUi(id,'r',{value:'Allow'});pi.onEvent(req('confirm',{method:'confirm'}));await assert.rejects(m.answerExtensionUi(id,'confirm',{value:'Allow'}),/无效/);await m.answerExtensionUi(id,'confirm',{confirmed:false});for(const method of ['input','editor']){pi.onEvent(req(method,{method}));await m.answerExtensionUi(id,method,{value:'fixture'})}
  })
  await check('expired/zero-timeout requests cannot be allowed later by YOLO',async()=>{
    const {p,id,pi}=await setup();pi.onEvent(req('expires',{timeout:10}));await delay(25);p.setEnabled(id,true);pi.onEvent(req('zero',{timeout:0}));assert.equal(pi.wire.length,2);assert.ok(pi.wire.every(e=>e.cancelled===true))
  })
  await check('malformed timeout metadata stays manual',async()=>{
    const {p,id,pi}=await setup();p.setEnabled(id,true);for(const timeout of [-1,null,'100'])pi.onEvent(req(String(timeout),{timeout}));assert.equal(pi.wire.length,0)
  })
  await check('Stop clears the queue before cancelling prompts; neither bridge nor auto replies can execute while held',async()=>{
    const {m,p,id,pi}=await setup();pi.onEvent(req());let release;pi.clearGate=new Promise(r=>{release=r});const stopping=m.abort(id);p.setEnabled(id,true);assert.equal(pi.wire.length,0);await assert.rejects(m.answerExtensionUi(id,'r',{value:'Allow'}),/已停止/);release({steering:[],followUp:[]});await stopping;assert.equal(pi.wire[0].cancelled,true);bridge(pi);assert.equal(pi.wire.at(-1).value,'deny');assert.deepEqual(pi.commands.slice(-2),['clear_queue','abort'])
  })
  await check('concurrent Stops keep manual replies suspended until both clears finish',async()=>{
    const {m,id,pi}=await setup();let one,two;pi.clearGate=new Promise(r=>{one=r});const a=m.abort(id);pi.clearGate=new Promise(r=>{two=r});const b=m.abort(id);one({steering:[],followUp:[]});await a;pi.onEvent(req('between',{method:'confirm'}));await assert.rejects(m.answerExtensionUi(id,'between',{confirmed:true}),/已停止/);two({steering:[],followUp:[]});await b;assert.equal(pi.wire.at(-1).cancelled,true)
  })
  await check('manual extension commands work after Stop; automatic replies stay held until next agent start',async()=>{
    const {m,p,id,pi}=await setup();p.setEnabled(id,true);await m.abort(id);pi.onEvent(req('input',{method:'input'}));await m.answerExtensionUi(id,'input',{value:'fixture'});const n=pi.wire.length;pi.onEvent(req('tool'));assert.equal(pi.wire.length,n)
  })
  await check('agent settlement retires stale dialog IDs',async()=>{
    const {m,p,id,pi}=await setup();pi.onEvent(req());pi.onEvent({type:'agent_settled'});p.setEnabled(id,true);await assert.rejects(m.answerExtensionUi(id,'r',{value:'Allow'}),/已取消/);assert.equal(pi.wire[0].cancelled,true)
  })
  await check('closeAll freezes every session before observers can approve another one',async()=>{
    const {m,p,id,pi,state}=await setup(false),b=await m.open(tmp),other=instances.at(-1);p.setEnabled(id,true);p.setEnabled(b.sessionId,true);pi.onEvent(req());other.onEvent(req('peer'));state.hasUi=true;await m.closeAll();assert.ok([...pi.wire,...other.wire].every(e=>e.cancelled===true));assert.equal(m.size,0)
  })
  await check('write failures are never audited as Allow, and Pi cannot forge the internal result event',async()=>{
    const {p,id,pi,events}=await setup();pi.onEvent({type:'spi_extension_ui_result',id:'spoof',resolution:'auto-allow'});assert.equal(events.length,0);p.setEnabled(id,true);pi.child.stdin.writableEnded=true;pi.onEvent(req());assert.equal(events.at(-1).event.resolution,'failed');assert.equal(pi.wire.length,0)
  })
  await check('B.2 native execution/manual/auto paths independently honor every live owner rejection fact',async()=>{
    const patches=[f=>f.m.closing.add(f.id),f=>f.m.deleting.add(f.id),f=>f.m.recovering.set(f.id,Promise.resolve()),
      f=>f.m.health.set(f.id,{status:'unresponsive'}),f=>f.m.health.set(f.id,{status:'exited'}),f=>{f.state.hasUi=false},
      f=>{f.m.hasUi=()=>{throw Error('synthetic UI lookup failure')}},f=>f.p.beginStop(f.id),
      f=>{f.p.execution.sessions.get(f.id).ready=false},f=>{f.m.shuttingDown=true}]
    for(const patch of patches){const f=await setup();f.pi.onEvent(req('manual',{method:'input'}));f.p.setEnabled(f.id,true);patch(f)
      bridge(f.pi);f.pi.onEvent(req('auto'))
      await assert.rejects(f.m.answerExtensionUi(f.id,'manual',{value:'SYNTHETIC_MANUAL'}),/已停止/)
      assert.ok(f.pi.wire.every(value=>!['allow','Allow','SYNTHETIC_MANUAL'].includes(value.value)))
      assert.ok(!f.pi.commands.some(command=>command==='prompt'||command==='compact'))
    }
  })
  await check('old runtime or generation leases cannot answer old dialogs or write into a replacement stream',async()=>{
    for(const kind of ['runtime','generation','exited']){const f=await setup();f.pi.onEvent(req('stale',{method:'input'}));const count=f.pi.wire.length,foreign=[]
      const saved=f.m.sessions.get(f.id)
      if(kind==='runtime')f.m.sessions.set(f.id,{child:{stdin:{writable:true,write:value=>foreign.push(value)}},hasExited:false})
      if(kind==='generation'){f.p.open(f.id);f.p.ready(f.id);f.p.setEnabled(f.id,true)}
      if(kind==='exited')f.pi.hasExited=true
      bridge(f.pi);await assert.rejects(f.m.answerExtensionUi(f.id,'stale',{value:'NEVER_SEND'}),/已停止/)
      assert.equal(f.pi.wire.length,count);assert.equal(foreign.length,0)
      f.pi.hasExited=false;f.m.sessions.set(f.id,saved)
      const serialized=JSON.stringify(f.m.getPendingExtensionUi(f.id));assert.ok(!serialized.includes(f.pi.token));assert.ok(!serialized.includes('generation'));assert.ok(!serialized.includes('runtime'))
    }
  })
  await check('final gate rejection keeps manual/auto inquiries answerable instead of consuming them as failed',async()=>{
    const f=await setup();f.pi.onEvent(req('late-manual',{method:'input'}));let reads=0
    f.m.hasUi=()=>{if(++reads===3)f.m.closing.add(f.id);return true}
    await assert.rejects(f.m.answerExtensionUi(f.id,'late-manual',{value:'NEVER_SEND'}))
    assert.equal(f.pi.wire.length,0);assert.equal(f.m.getPendingExtensionUi(f.id).length,1)
    assert.ok(!f.events.some(event=>event.event.type==='spi_extension_ui_result'&&event.event.id==='late-manual'))
    f.m.closing.delete(f.id);f.m.hasUi=()=>true
    await f.m.answerExtensionUi(f.id,'late-manual',{value:'manual retry'})
    assert.equal(f.pi.wire.at(-1).value,'manual retry');assert.equal(f.m.getPendingExtensionUi(f.id).length,0)
    const g=await setup();g.p.setEnabled(g.id,true);reads=0
    g.m.hasUi=()=>{if(++reads===4)g.p.setEnabled(g.id,false);return true}
    g.pi.onEvent(req('late-auto'));assert.equal(g.pi.wire.length,0);assert.equal(g.p.isEnabled(g.id),false)
    assert.equal(g.m.getPendingExtensionUi(g.id).length,1)
    assert.equal(g.events.at(-1).event.type,'extension_ui_request')
    assert.ok(!g.events.some(event=>event.event.type==='spi_extension_ui_result'&&event.event.id==='late-auto'))
    g.m.hasUi=()=>true;await g.m.answerExtensionUi(g.id,'late-auto',{value:'Block'})
    assert.equal(g.pi.wire.at(-1).value,'Block');assert.equal(g.m.getPendingExtensionUi(g.id).length,0)
  })
  await check('a blocked automatic response keeps the original timeout and eventually cancels Pi once',async()=>{
    const f=await setup();f.p.setEnabled(f.id,true);let reads=0
    f.m.hasUi=()=>{if(++reads===4)f.p.setEnabled(f.id,false);return true}
    f.pi.onEvent(req('blocked-timeout',{timeout:20}));assert.equal(f.m.getPendingExtensionUi(f.id).length,1)
    await delay(40)
    assert.deepEqual(f.pi.wire,[{type:'extension_ui_response',id:'blocked-timeout',cancelled:true}])
    assert.equal(f.m.getPendingExtensionUi(f.id).length,0);assert.equal(f.events.at(-1).event.resolution,'expired')
  })
  await check('cancellation or expiry during response preparation wins without duplicate writes or phantom dialogs',async()=>{
    for(const method of ['manual','auto'])for(const action of ['cancel','expire','forget']){
      const f=await setup();if(method==='auto')f.p.setEnabled(f.id,true)
      const id='preparing-'+method+'-'+action
      if(method==='manual')f.pi.onEvent(req(id,{method:'input',timeout:1000}))
      let reads=0
      f.m.hasUi=()=>{if(++reads===3){if(action==='cancel')f.m.extensionUi.cancel(f.id);else if(action==='forget')f.m.extensionUi.forget(f.id);else f.m.extensionUi.interactions.pending.get(f.id).get(id).deadline=0}return true}
      if(method==='manual')await assert.rejects(f.m.answerExtensionUi(f.id,id,{value:'NEVER_SEND'}))
      else f.pi.onEvent(req(id,{timeout:1000}))
      assert.equal(f.m.getPendingExtensionUi(f.id).length,0)
      if(action==='forget'){assert.equal(f.pi.wire.length,0);assert.ok(!f.events.some(e=>e.event.type==='spi_extension_ui_result'&&e.event.id===id))}
      else {assert.deepEqual(f.pi.wire,[{type:'extension_ui_response',id,cancelled:true}]);assert.equal(f.events.filter(e=>e.event.type==='spi_extension_ui_result'&&e.event.id===id).length,1);assert.equal(f.events.at(-1).event.resolution,action==='expire'?'expired':'cancelled')}
      if(method==='auto')assert.ok(!f.events.some(e=>e.event.type==='extension_ui_request'&&e.event.id===id),'do not resurrect a consumed inquiry')
    }
  })
  await check('response preparation reserves one responder while real/uncertain writes are consumed without retry',async()=>{
    const f=await setup();f.pi.onEvent(req('reserved',{method:'input'}));let reads=0,nested
    f.m.hasUi=()=>{if(++reads===3)nested=f.m.answerExtensionUi(f.id,'reserved',{value:'nested'}).then(()=>false,()=>true);return true}
    await f.m.answerExtensionUi(f.id,'reserved',{value:'outer'});assert.equal(await nested,true)
    assert.deepEqual(f.pi.wire,[{type:'extension_ui_response',id:'reserved',value:'outer'}])
    const g=await setup();g.p.setEnabled(g.id,true)
    g.pi.child.stdin.write=line=>{g.pi.wire.push(JSON.parse(line));throw Error('synthetic uncertain write')}
    g.pi.onEvent(req('uncertain'));assert.equal(g.m.getPendingExtensionUi(g.id).length,0)
    assert.equal(g.events.at(-1).event.resolution,'failed');g.p.setEnabled(g.id,true);g.pi.onEvent(req('uncertain'))
    assert.equal(g.pi.wire.length,1,'an attempted write must never be replayed')
  })
  await check('Stop publishes paused outbox only after native/manual/auto rejection is already frozen',async()=>{
    const f=await setup();f.pi.onEvent(req('pause-manual',{method:'input'}));f.p.setEnabled(f.id,true)
    const publish=f.m.emitEvent;let inspected=false,manual
    f.m.emitEvent=event=>{publish(event);if(!inspected&&event.event.type==='spi_pending_messages'&&event.event.paused){inspected=true;bridge(f.pi);f.pi.onEvent(req('pause-auto'));manual=f.m.answerExtensionUi(f.id,'pause-manual',{value:'NEVER_SEND'}).then(()=>false,()=>true)}}
    await f.m.abort(f.id);assert.equal(inspected,true);assert.equal(await manual,true)
    assert.ok(f.pi.wire.every(value=>!['allow','Allow','NEVER_SEND'].includes(value.value)))
  })
  await check('failed health is stored before queue observers can manually/automatically re-enter',async()=>{
    const f=await setup();f.pi.onEvent(req('health-manual',{method:'input'}));f.p.setEnabled(f.id,true)
    const publish=f.m.emitEvent;let inspected=false,manual
    f.m.emitEvent=event=>{publish(event);if(!inspected&&event.event.type==='spi_pending_messages'&&event.event.paused){inspected=true;assert.equal(f.m.health.get(f.id).status,'unresponsive');bridge(f.pi);f.pi.onEvent(req('health-auto'));manual=f.m.answerExtensionUi(f.id,'health-manual',{value:'NEVER_SEND'}).then(()=>false,()=>true)}}
    f.pi.sendCommand=()=>Promise.reject(Error('synthetic probe failure'))
    assert.equal((await f.m.checkSession(f.id)).status,'unresponsive');assert.equal(inspected,true);assert.equal(await manual,true)
    assert.ok(f.pi.wire.every(value=>!['allow','Allow','NEVER_SEND'].includes(value.value)))
  })
  await check('no legacy permission modes, rules or persisted default are exposed',async()=>{
    const {p,id,pi}=await setup();p.setEnabled(id,true);pi.onEvent(req());assert.deepEqual(Object.keys(p.snapshot()),['sessions']);assert.deepEqual(Object.keys(p.snapshot().sessions[id]).sort(),['enabled','ready'])
  })
  // Standard interaction result rendering is covered by agent-gui and extension-ui-smoke.
  console.log('RESULT PASS',count,'YOLO/extension checks')
}finally{for(const m of managers)await m.closeAll();fs.rmSync(tmp,{recursive:true,force:true})}})().catch(e=>{console.error(e);process.exitCode=1})
