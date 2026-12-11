// Prepared v3: real Noise/TCP, production HostService/workspace/API/manager/TerminalManager.
// Synthetic backend + PTY only. No installed Pi/model/provider/real HOME/Dev Tunnels or GUI acceptance.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto')
const {readdir}=fs.promises
const root=path.resolve(__dirname,'..')
if(process.argv[2]!=='--isolated'){
 const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'spi-agent-v3-')))
 try{const env=require('./m3-baseline.cjs').isolatedEnvironment(home);const r=cp.spawnSync(process.execPath,[__filename,'--isolated'],{cwd:root,env,stdio:'inherit',timeout:180000});if(r.error)throw r.error;process.exitCode=r.status===0?0:1}finally{fs.rmSync(home,{recursive:true,force:true})}
}else{
 fs.mkdirSync(path.join(root,'.pi/verification/agent-v3'),{recursive:true})
 const esbuild=require('esbuild'),bundle=path.join(root,'node_modules/.cache/spi-agent-v3/tests.cjs'),reportDir=fs.mkdtempSync(path.join(root,'.pi/verification/agent-v3/'+new Date().toISOString().replace(/[:.]/g,'-')+'-'))
 esbuild.buildSync({stdin:{contents:[...['noise','transport','secure','rpc','pairing','backend','hostService','clientService','agentProtocol','agentPeerOutbox','agentHostProtocol','agentClientProtocol','agentRemoteWorkspace'].map(n=>`export * from './${n}'`),"export * from '../api/registry'","export * from '../agents/agentManager'","export * from '../agents/agentOperationLease'","export * from '../terminalManager'","export { AgentSessionReplica } from '../../shared/agent/synchronization'","export * from '../config/agentBootstrap'","export * from '../config/agentStateStore'","export * from '../config/agentRemoteMetadata'","export * from '../../../scripts/fixtures/fixtureAgentBackend'"].join('\n'),resolveDir:path.join(root,'src/main/remote'),loader:'ts'},bundle:true,platform:'node',format:'cjs',target:'node22',packages:'external',outfile:bundle,logLevel:'error'})
 const R=require(bundle),hash=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'),source=require('./m3-baseline.cjs').sourceManifest(),results=[]
 fs.writeFileSync(path.join(reportDir,'source-manifest.json'),JSON.stringify(source,null,2)+'\n')
 let completed=false,seq=0;const hosts=[]
 process.once('beforeExit',()=>{if(!completed){console.error('FAIL v3 suite missing completion');process.exitCode=1}})
 const delay=ms=>new Promise(r=>setTimeout(r,ms)),tick=()=>delay(30),deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return{promise,resolve,reject}}
 const wait=async(label,test)=>{const end=Date.now()+5000;while(Date.now()<end){const value=test();if(value)return value;await delay(10)}throw Error('timeout: '+label)}
 const check=async(name,fn)=>{await fn();results.push({name,passed:true});console.log('PASS',name)}
 const value=async p=>{const r=await p;assert.equal(r.ok,true,JSON.stringify(r));return r.value},denied=async(p,code)=>{const r=await p;assert.equal(r.ok,false);if(code)assert.equal(r.error.code,code);return r}
 const tool=(id,text='x',status='running')=>({id,messageId:'m',blockId:'b-'+id,name:'fixture',input:{},status,output:[{id:id+'-out',toolCallId:id,kind:'text',text}],fileChanges:[]})
 const progress=(revision,id='a',patch={})=>({agentBackendId:'fixture-memory',profileId:'test-profile',sessionId:'s',generation:1,revision,previousRevision:revision-1,change:{type:'tool',operation:'replace',tool:tool(id,'x'.repeat(revision))},...patch})
 function pty(){let data,exit;const p={pid:2147483000,writes:[],pause(){},resume(){},kill(){},resize(){},write(v){p.writes.push(v)},onData(fn){data=fn;return{dispose(){data=undefined}}},onExit(fn){exit=fn;return{dispose(){exit=undefined}}},data:v=>data?.(v),exit:()=>exit?.({exitCode:0})};return p}
 async function host(deps={}){
  const dir=fs.mkdtempSync(path.join(os.homedir(),'host-')),cwd=path.join(dir,'work');fs.mkdirSync(cwd)
  const api=new R.ApiRegistry(),manager=new R.AgentManager(),backend=new R.FixtureAgentBackend(),control={},ptys=[],identity=R.generateKeyPair(),store=R.createAgentStateStore(dir),bootstrap=R.createAgentBootstrap(dir,{store,isPairedHost:()=>false})
  await bootstrap.prepare();const begin=bootstrap.beginRestore('local:setup',{kind:'local'});assert.equal(begin.status,'granted');bootstrap.completeRestore('local:setup',{kind:'local'},begin.lease)
  const bind=(session,context)=>({session,management:{checkHealth:async()=>({status:'healthy'}),rename:async()=>{},close:()=>session.dispose(),recover:async(next,commit)=>{commit();if(control.recoverGate)await control.recoverGate.promise;if(control.recoverFail)throw Error('PRIVATE_NATIVE');await session.dispose();return bind(await backend.createSession(next),next)}}})
  backend.createBinding=async context=>{if(control.openGate)await control.openGate.promise;const session=await backend.createSession(context),select=session.operations.models.select;session.operations.models.select=async key=>{if(control.selectGate)await control.selectGate.promise;R.assertAgentOperation();control.selectWrites=(control.selectWrites||0)+1;return select(key)};return bind(session,context)}
  const ops=['open','close','closeAndWait','shutdown','checkHealth','recover','legacyPrompt','deliver','stop','cancel','submitMessage','editPendingMessage','updatePendingMessage','finishEditingMessage','cancelPendingMessage','resumePendingMessages','renameSession','deleteHistory','suggestName','compact','answerInteraction','selectModel','setOption','setAutomationEnabled']
  manager.registerBackend(backend,Object.fromEntries(ops.map(k=>[k,()=>{}])))
  const handlerCalls=[],sendCalls=[],originalInvoke=api.invoke.bind(api),originalSend=api.send.bind(api)
  api.invoke=(name,caller,args)=>{handlerCalls.push(name);return originalInvoke(name,caller,args)};api.send=(name,caller,args)=>{sendCalls.push(name);return originalSend(name,caller,args)}
  // The auxiliary readers really touch the filesystem, so a missing directory is a genuine host failure.
  // Registry handlers receive (caller, ...args), exactly as the production Core declares them.
  api.handle('app:home',()=>cwd)
  api.handle('fs:list-dirs',async (_caller,p)=>(await readdir(p,{withFileTypes:true})).filter(e=>e.isDirectory()&&!e.name.startsWith('.')).map(e=>e.name))
  api.handle('fs:list-files',async (_caller,p)=>(await readdir(p,{withFileTypes:true})).filter(e=>!e.name.startsWith('.')).map(e=>({name:e.name,isDir:e.isDirectory()})))
  api.handle('evil:default-remote',()=>{throw Error('PRIVATE_DATA')});api.on('evil:send',()=>sendCalls.push('UNSAFE'))
  let h
  const prepared=R.createAgentRemoteWorkspace({api,manager,bootstrap,store,hostEpoch:123,id:()=> 'host-id-'+ ++seq,windowHost:()=>({kind:'local'}),requireLocal:c=>{assert.equal(c.kind,'local')},emitLocal(){},createTerminals:emit=>new R.TerminalManager(emit,()=>{const p=pty();ptys.push(p);return p})},{dataDir:dir,backend:new R.LoopbackBackend(),identity:()=>identity,hostName:()=> 'Fixture host',...deps,changed(){if(h&&control.trackUi)control.uiChanges.push(h.remote.hasLiveUi(control.trackUi))}})
  await prepared.host.setEnabled(true)
  h={...prepared,dir,cwd,api,manager,backend,control,ptys,identity,handlerCalls,sendCalls,clients:[],async raw(device=R.generateKeyPair(),hello=true,protocol=3){
   let address,opts;if(prepared.host.snapshot().devices.some(d=>d.id===R.keyFingerprint(device.publicKey))){address=h.address;opts={mode:'resume',identity:device,hostKey:identity.publicKey}}
   else{const offer=R.decodePairingCode(prepared.host.createPairingCode().code);address=offer.address;opts={mode:'pair',identity:device,hostKey:identity.publicKey,psk:offer.psk};h.address=address}
   const channel=await R.clientHandshake(await new R.LoopbackTransport().connect(address),opts),peer=new R.RpcPeer(channel),events=[],all=[],c={peer,channel,device,events,all,hello:undefined}
   peer.onEvent((name,data)=>{all.push({name,data});if(name==='ipc.event')events.push(data);if(name==='remote.access'&&c.hello&&data.connectionId===c.hello.connectionId&&data.roleVersion>c.hello.roleVersion)c.hello={...c.hello,...data}})
   c.initialize=async()=>c.hello=await peer.call('remote.hello',{protocol,deviceName:'Fixture device'})
   c.invoke=(name,args=[])=>peer.call('ipc.invoke',{channel:name,args,connectionId:c.hello?.connectionId,roleVersion:c.hello?.roleVersion})
   c.send=(name,args=[])=>peer.emit('ipc.send',{channel:name,args,connectionId:c.hello?.connectionId,roleVersion:c.hello?.roleVersion})
   c.server=()=>[...prepared.host.peers].find(([,i])=>i.caller.deviceId===R.keyFingerprint(device.publicKey)&&(!c.hello||i.caller.connectionId===c.hello.connectionId))?.[0]
   h.clients.push(c);if(hello)await c.initialize();await tick();return c
  },async open(c){return value(c.invoke('agent:open',[{agentBackendId:backend.agentBackendId,profileId:'test-profile',cwd}]))},async stop(){await prepared.close();await manager.closeAll();await Promise.all(h.clients.map(c=>c.peer.close().catch(()=>{})))}}
  hosts.push(h);return h
 }
 ;(async()=>{try{
  await check('every Agent call has an explicit permission; old/native/machine routes and malformed DTOs are denied',()=>{
   assert.equal(Object.keys(R.AGENT_CALL_POLICY).length,38)
   for(const name of ['pi:find','pi:set-path','node:get-path','node:set-path','agent-state:get','session:prompt','terminal:write','evil:default-remote','agent:any-future'])assert.throws(()=>R.decodeAgentCall(name,[]))
   assert.equal(R.decodeAgentCall('agent:check-health',[{sessionId:'s',generation:1}]).permission,'control')
   for(const args of [[{sessionId:'s',generation:0}],[{sessionId:'s',generation:1,owner:'fake'}]])assert.throws(()=>R.decodeAgentCall('agent:snapshot',args))
  })
  await check('one pending slot preserves tool A-B-A order, text/companions and closes flush; unsubscribe discards',async()=>{
   const sent=[],peer={channel:{queuedBytes:0},emit:async(_n,v,guard)=>{if(!guard||guard())sent.push(v)}},box=new R.AgentPeerOutbox(peer,()=>assert.fail('overflow'),60000)
   await box.emit('agent:event',progress(1),()=>true);await box.emit('agent:event',progress(2),()=>true)
   await box.emit('agent:event',progress(3,'b'),()=>true);await box.emit('agent:event',progress(4,'a'),()=>true)
   await box.emit('agent:event',progress(5,'a',{change:{type:'diagnostic',code:'fixture',category:'transport'}}),()=>true)
   assert.deepEqual(sent.map(x=>x.payload.revision),[2,3,4,5]);assert.equal(sent[0].payload.previousRevision,0);assert.equal(sent[0].payload.coalesced,'tool-progress')
   await box.emit('agent:event',progress(6),()=>true);await box.emit('agent:event',progress(7,'a',{synchronization:{status:'ready'}}),()=>true)
   await box.emit('agent:event',progress(8,'a',{change:{type:'lifecycle',lifecycle:'closed'}}),()=>true);assert.deepEqual(sent.slice(-3).map(x=>x.payload.revision),[6,7,8])
   await box.emit('agent:event',progress(9),()=>true);box.discard({sessionId:'s',generation:1});box.flush({sessionId:'s',generation:1});assert.equal(sent.length,7);assert.equal(box.pendingTargets,0);box.close()
  })
  await check('bounded progress slots shed only the slow peer and delayed permissions are rechecked',async()=>{
   let over=0,allowed=true;const sent=[],peer={channel:{queuedBytes:0},emit:async(_n,p,g)=>{if(g())sent.push(p)}},slow=new R.AgentPeerOutbox(peer,()=>over++,60000,200)
   await slow.emit('agent:event',progress(1),()=>true);assert.equal(over,1);assert.equal(slow.pendingBytes,0)
   const fast=new R.AgentPeerOutbox(peer,()=>assert.fail(),60000);await fast.emit('agent:event',progress(2),()=>allowed);allowed=false;fast.flush(progress(2));assert.equal(sent.length,0);fast.close()
  })
  await check('hello gates calls/events; v2 mismatch keeps existing pairing and cannot create interests',async()=>{
   const h=await host(),c=await h.raw(undefined,false);const before=c.server().channel.bytesSent
   for(const name of ['unknown:event','agent:event','terminal:event'])h.remote.broadcast(name,{secret:'NEVER_ON_WIRE'})
   await tick();assert.equal(c.server().channel.bytesSent,before);await denied(c.invoke('agent:list'));assert.equal(h.handlerCalls.length,0)
   await assert.rejects(c.peer.call('remote.hello',{protocol:2}),/incompatible/);assert.equal(h.host.snapshot().devices.length,1);await c.initialize();assert.equal(c.hello.protocol,3);assert.ok(c.hello.connectionId);assert.ok(c.hello.roleVersion)
   await value(c.invoke('agent:list'));await h.stop()
  })
  await check('a new pairing whose client leaves before a successful hello is dropped; an existing pairing survives a refused hello',async()=>{
   const h=await host(),c=await h.raw(undefined,false);assert.equal(h.host.snapshot().devices.length,1)
   await assert.rejects(c.peer.call('remote.hello',{protocol:2}),/incompatible/);await c.peer.close()
   await wait('provisional pairing dropped',()=>h.host.snapshot().devices.length===0)
   const d=await h.raw();await d.peer.close();await tick();assert.equal(h.host.snapshot().devices.length,1)
   const again=await h.raw(d.device,false);await assert.rejects(again.peer.call('remote.hello',{protocol:2}),/incompatible/);await again.peer.close();await tick()
   assert.equal(h.host.snapshot().devices.length,1);await h.stop()
  })
  await check('unknown invoke/send is denied before default-remote registry handlers and auxiliary reads stay host-bound',async()=>{
   const h=await host(),c=await h.raw();await denied(c.invoke('evil:default-remote'));await c.send('evil:send');await tick();assert.equal(h.handlerCalls.length,0);assert.equal(h.sendCalls.length,0)
   // cwd is an empty directory, so read its PARENT: the raw value must be the host's own listing.
   // That directory also holds the new state/pairing documents, so assert membership rather than a fixed list.
   assert.equal(await c.invoke('app:home'),h.cwd)
   const listed=await c.invoke('fs:list-dirs',[h.dir]);assert.ok(listed.includes('work')&&!listed.includes('work/'),'host directories arrive as bare names')
   const files=await c.invoke('fs:list-files',[h.dir]);assert.deepEqual(files.find(item=>item.name==='work'),{name:'work',isDir:true});assert.ok(files.every(item=>typeof item.name==='string'&&typeof item.isDir==='boolean'))
   for(let i=0;i<250;i++)fs.writeFileSync(path.join(h.cwd,'file-'+i+'.txt'),'')
   assert.equal((await c.invoke('fs:list-files',[h.cwd])).length,250,'a large workspace listing is not truncated or refused');await h.stop()
  })
  await check('auxiliary host reads reject on failure instead of resolving a failure envelope a raw-value caller cannot read',async()=>{
   const h=await host(),c=await h.raw()
   // A missing directory must reject: a renderer awaiting string[] would otherwise cache an empty success.
   const missing=path.join(h.dir,'absent');assert.equal(fs.existsSync(missing),false)
   const failure=await c.invoke('fs:list-dirs',[missing]).then(()=>undefined,error=>error)
   assert.ok(failure instanceof Error,'a failed auxiliary read must reject, not resolve');assert.equal(failure.message,'unavailable','no native error body escapes')
   await assert.rejects(c.invoke('fs:list-files',[missing]))
   // A still-usable channel keeps working afterwards, and its raw value is not wrapped in an envelope.
   assert.equal(await c.invoke('app:home'),h.cwd);assert.ok((await c.invoke('fs:list-dirs',[h.dir])).includes('work'))
   // A disconnected peer rejects the same way rather than answering with a stale envelope.
   await c.peer.close('test network drop');await assert.rejects(c.invoke('fs:list-dirs',[h.dir]));await h.stop()
  })
  await check('list establishes known scope, subscribe establishes content; viewers never open history/writers',async()=>{
   const h=await host(),a=await h.raw(),binding=await h.open(a),b=await h.raw();assert.equal(b.hello.access,'read-only')
   await denied(b.invoke('agent:snapshot',[binding]),'invalid-request') // full binding is not an accepted target
   const target={sessionId:binding.sessionId,generation:binding.generation};await denied(b.invoke('agent:snapshot',[target]));await value(b.invoke('agent:list'))
   await value(b.invoke('agent:snapshot',[target]));const writes=h.backend.sessions.length;await denied(b.invoke('agent:open',[{agentBackendId:h.backend.agentBackendId,profileId:'test-profile',cwd:h.cwd}]));assert.equal(h.backend.sessions.length,writes)
   const before=b.server().channel.bytesSent;h.backend.sessions[0].setCompaction({status:'idle'});await tick();assert.equal(b.server().channel.bytesSent,before)
   await value(b.invoke('agent:subscribe',[target]));h.backend.sessions[0].setCompaction({status:'idle'});await wait('viewer delta',()=>b.events.length);await b.send('agent:unsubscribe',[target]);await tick();const bytes=b.server().channel.bytesSent;h.backend.sessions[0].setCompaction({status:'idle'});await tick();assert.equal(b.server().channel.bytesSent,bytes);await h.stop()
  })
  await check('same-device connections have separate interests and only current explicit terminal attachment receives data',async()=>{
   const h=await host(),a=await h.raw(),b=await h.raw(a.device),binding=await h.open(a),target={sessionId:binding.sessionId,generation:binding.generation};assert.notEqual(a.hello.connectionId,b.hello.connectionId)
   await value(b.invoke('agent:list'));await value(a.invoke('agent:subscribe',[target]));await value(b.invoke('agent:subscribe',[target]));await b.send('agent:unsubscribe',[target]);await tick();h.backend.sessions[0].setCompaction({status:'idle'});await wait('a still subscribed',()=>a.events.length);assert.equal(b.events.length,0)
   const info=await value(a.invoke('agent-terminal:open',[{target,cols:80,rows:12}])),snap=await value(a.invoke('agent-terminal:attach',[{target,terminalId:info.terminalId}]));await denied(b.invoke('agent-terminal:get',[{target}]))
   const before=b.server().channel.bytesSent;h.ptys[0].data('private terminal output');await wait('terminal a',()=>a.events.some(e=>e.channel==='terminal:event'));assert.equal(b.server().channel.bytesSent,before)
   await b.send('agent-terminal:write',[{target,terminalId:info.terminalId,attachmentToken:snap.attachmentToken,data:'BAD'}]);await tick();assert.deepEqual(h.ptys[0].writes,[])
   await a.peer.call('remote.bye');await assert.rejects(a.initialize(),/Invalid remote hello/);await wait('b control',()=>b.hello.access==='control');h.ptys[0].data('not attached');await tick();assert.equal(b.events.filter(e=>e.channel==='terminal:event').length,0)
   const next=await value(b.invoke('agent-terminal:attach',[{target,terminalId:info.terminalId}]));assert.notEqual(next.attachmentToken,snap.attachmentToken);await b.send('agent-terminal:write',[{target,terminalId:info.terminalId,attachmentToken:snap.attachmentToken,data:'BAD'}]);await tick();assert.deepEqual(h.ptys[0].writes,[])
   await b.send('agent-terminal:write',[{target,terminalId:info.terminalId,attachmentToken:next.attachmentToken,data:'OK'}]);await wait('new attachment input',()=>h.ptys[0].writes.length);assert.deepEqual(h.ptys[0].writes,['OK']);await h.stop()
  })
  await check('recovery is flush-old then binding barrier once; old target never receives new generation content',async()=>{
   const h=await host(),a=await h.raw(),binding=await h.open(a),target={sessionId:binding.sessionId,generation:binding.generation};await value(a.invoke('agent:subscribe',[target]));h.backend.sessions[0].replaceMessage({id:'m',role:'assistant',complete:false,blocks:[{id:'b-a',messageId:'m',kind:'tool-call',toolCallId:'a',name:'fixture',inputText:'{}',complete:true}]});h.backend.sessions[0].replaceTool(tool('a'))
   const recovered=await value(a.invoke('agent:recover',[target]));await wait('replacement barrier',()=>a.events.some(e=>e.channel==='agent:binding-replaced'))
   const before=a.events.findIndex(e=>e.channel==='agent:binding-replaced');assert.ok(a.events.slice(0,before).some(e=>e.payload.change?.type==='tool'));assert.equal(a.events.filter(e=>e.channel==='agent:binding-replaced').length,1)
   assert.ok(recovered.generation>target.generation);await denied(a.invoke('agent:snapshot',[target]));const bytes=a.server().channel.bytesSent;h.backend.sessions.at(-1).setCompaction({status:'idle'});await tick();assert.equal(a.server().channel.bytesSent,bytes)
   const next={sessionId:recovered.sessionId,generation:recovered.generation};await value(a.invoke('agent:subscribe',[next]));await value(a.invoke('agent:snapshot',[next]));h.backend.sessions.at(-1).setCompaction({status:'idle'});await wait('new generation delta',()=>a.events.some(e=>e.channel==='agent:event'&&e.payload.generation===next.generation));await h.stop()
  })
  await check('real peer alternating tool progress preserves replica revision chain and agrees with authoritative snapshot',async()=>{
   const h=await host(),a=await h.raw(),binding=await h.open(a),target={sessionId:binding.sessionId,generation:binding.generation};await value(a.invoke('agent:subscribe',[target]));const initial=await value(a.invoke('agent:snapshot',[target])),replica=new R.AgentSessionReplica(binding.identity);assert.ok(replica.install(initial,replica.beginSnapshot()))
   a.peer.onEvent((name,data)=>{if(name==='ipc.event'&&data.channel==='agent:event')replica.receive(data.payload)})
   const session=h.backend.sessions[0];session.replaceMessage({id:'m',role:'assistant',complete:false,blocks:['a','b'].map(id=>({id:'b-'+id,messageId:'m',kind:'tool-call',toolCallId:id,name:'fixture',inputText:'{}',complete:true}))})
   session.replaceTool(tool('a','one'));session.replaceTool(tool('a','two'));session.replaceTool(tool('b','other'));session.replaceTool(tool('a','three'));session.setCompaction({status:'idle'})
   await wait('all tool tails',()=>a.events.filter(e=>e.payload.change?.type==='tool').length===3);const events=a.events.filter(e=>e.payload.change?.type==='tool').map(e=>e.payload);assert.deepEqual(events.map(e=>e.change.tool.id),['a','b','a']);assert.equal(events[0].coalesced,'tool-progress')
   const final=await value(a.invoke('agent:snapshot',[target]));await wait('replica boundary',()=>replica.current()?.revision===final.revision);assert.equal(replica.synchronization.status,'ready');assert.deepEqual(replica.current().messages,final.messages);assert.deepEqual(replica.current().tools,final.tools);await h.stop()
  })
  await check('unsubscribe after generation publication discards queued old tail/barrier without touching replacement',async()=>{
   const h=await host(),a=await h.raw(),binding=await h.open(a),target={sessionId:binding.sessionId,generation:binding.generation};await value(a.invoke('agent:subscribe',[target]));await tick()
   const server=a.server(),gate=deferred();server.channel.sendQueue=gate.promise
   h.backend.sessions[0].replaceMessage({id:'m',role:'assistant',complete:false,blocks:[{id:'b-a',messageId:'m',kind:'tool-call',toolCallId:'a',name:'fixture',inputText:'{}',complete:true}]});h.backend.sessions[0].replaceTool(tool('a'))
   const pending=a.invoke('agent:recover',[target]);await wait('replacement published',()=>h.manager.listSessionBindings()[0].generation>target.generation);await a.send('agent:unsubscribe',[target]);await wait('unsubscribe consumed',()=>h.sendCalls.includes('agent:unsubscribe'));gate.resolve();const next=await value(pending);await tick()
   assert.equal(a.events.length,0,'queued old content and barrier must both be revoked');await value(a.invoke('agent:snapshot',[{sessionId:next.sessionId,generation:next.generation}]));await h.stop()
  })
  for(const fail of [false,true])await check('recovery '+(fail?'failure':'success')+' closes old PTY and never rebinds its token or late ACK',async()=>{
   const h=await host(),a=await h.raw(),binding=await h.open(a),target={sessionId:binding.sessionId,generation:binding.generation};await value(a.invoke('agent:subscribe',[target]));const info=await value(a.invoke('agent-terminal:open',[{target,cols:80,rows:12}])),attached=await value(a.invoke('agent-terminal:attach',[{target,terminalId:info.terminalId}]))
   h.control.recoverFail=fail;const result=await a.invoke('agent:recover',[target]);assert.equal(result.ok,!fail);await wait('retired terminal exit',()=>a.events.some(e=>e.channel==='terminal:event'&&e.payload.type==='exit'&&e.payload.reason==='session-recovering'))
   assert.equal(a.events.filter(e=>e.channel==='agent:binding-replaced').length,fail?0:1);await a.send('agent-terminal:write',[{target,terminalId:info.terminalId,attachmentToken:attached.attachmentToken,data:'OLD'}]);await a.send('agent-terminal:ack',[{target,terminalId:info.terminalId,attachmentToken:attached.attachmentToken,seq:1}]);await tick();assert.deepEqual(h.ptys[0].writes,[])
   if(!fail){const next={sessionId:result.value.sessionId,generation:result.value.generation};assert.equal(await value(a.invoke('agent-terminal:get',[{target:next}])),null)}await h.stop()
  })
  await check('accepted host Outbox work survives its original connection but pauses without current qualified UI',async()=>{
   const h=await host(),a=await h.raw(),binding=await h.open(a),b=await h.raw(),target={sessionId:binding.sessionId,generation:binding.generation};await value(a.invoke('agent:subscribe',[target]));await value(b.invoke('agent:list'));await value(b.invoke('agent:subscribe',[target]));let gate=deferred(),delivered=0,checks=0
   const queue=h.manager.createOutbox(h.backend.agentBackendId,{state:async()=>{checks++;await gate.promise;return{busy:false,activeRun:false}},deliver:async(_id,_message,handoff)=>{R.assertAgentOperation();if(!h.remote.hasLiveUi(target))return{status:'not-sent',reason:'admission'};if(!handoff.commit())return{status:'not-sent'};delivered++;return{status:'accepted',disposition:'handled'}},changed(){}});queue.open(target.sessionId)
   let callerLive=true;R.runAgentOperation({assertCurrent(){if(!callerLive)throw Error('original caller gone')}},()=>queue.submit(target.sessionId,{clientId:'queued-a',text:'host-owned'}));await wait('drain entered',()=>checks===1);callerLive=false;h.control.trackUi=target;h.control.uiChanges=[];await a.peer.call('remote.bye');await wait('new control ui',()=>b.hello.access==='control');await tick();assert.ok(h.control.uiChanges.length>0&&h.control.uiChanges.every(Boolean),'FIFO notification must not pause on an artificial same-turn control gap');h.control.trackUi=undefined;gate.resolve();await wait('host delivery independent of old caller',()=>delivered===1)
   gate=deferred();queue.submit(target.sessionId,{clientId:'queued-b',text:'must pause'});await wait('second drain',()=>checks===2);await b.send('agent:unsubscribe',[target]);await tick();gate.resolve();await wait('paused without UI',()=>queue.snapshot(target.sessionId).paused);assert.equal(delivered,1);assert.equal(queue.snapshot(target.sessionId).items.length,1);await h.stop()
  })
  await check('real control loss across awaited model write prevents the native semantic effect',async()=>{
   const h=await host(),a=await h.raw(),binding=await h.open(a),b=await h.raw(),target={sessionId:binding.sessionId,generation:binding.generation};await value(b.invoke('agent:list'));h.control.selectGate=deferred()
   const pending=a.invoke('agent:model-select',[{target,key:'fast'}]);pending.catch(()=>{});await wait('entered model handler',()=>h.handlerCalls.includes('agent:model-select'))
   await a.peer.call('remote.bye');await wait('viewer promoted',()=>b.hello.access==='control');h.control.selectGate.resolve();await tick();assert.equal(h.control.selectWrites||0,0);await a.peer.close();await assert.rejects(pending)
   await value(b.invoke('agent:model-select',[{target,key:'fast'}]));assert.equal(h.control.selectWrites,1);await h.stop()
  })
  await check('sender-head role-version invalidation strips a queued 3MiB read body and marks committed writes uncertain',async()=>{
   const h=await host(),a=await h.raw(),binding=await h.open(a),target={sessionId:binding.sessionId,generation:binding.generation},server=a.server(),info=h.host.peers.get(server)
   h.backend.sessions[0].operations.models.list=async()=>[{key:'large',label:'PRIVATE_RESPONSE_'.repeat(200000)}]
   const gate=deferred(),before=server.channel.bytesSent;server.channel.sendQueue=gate.promise
   const pending=a.invoke('agent:models',[target]);await wait('read prepared',()=>server.channel.queuedBytes>1000000)
   // Controlled host-role epoch invalidation (simulates loss and re-acquisition); not an extra wire control command.
   info.roleVersion+=2;info.protocol.roleChanged();a.hello.roleVersion=info.roleVersion;gate.resolve();await denied(pending,'unavailable');assert.ok(server.channel.bytesSent-before<256,'sensitive queued body must not be encrypted/sent')
   const writeGate=deferred();server.channel.sendQueue=writeGate.promise;const write=a.invoke('agent:model-select',[{target,key:'fast'}]);await wait('native semantic write',()=>h.control.selectWrites===1);await wait('write reply queued',()=>server.channel.queuedBytes>0)
   info.roleVersion+=2;info.protocol.roleChanged();a.hello.roleVersion=info.roleVersion;writeGate.resolve();await denied(write,'delivery-uncertain');assert.equal(h.control.selectWrites,1);await h.stop()
  })
  await check('a refusal naming the blocking session survives the local API and both v3 decoders; malformed names are refused',async()=>{
   const h=await host(),a=await h.raw(),binding=await h.open(a),target={sessionId:binding.sessionId,generation:binding.generation}
   h.backend.sessions[0].operations.models.list=async()=>{throw Object.assign(Error('PRIVATE_NATIVE'),{name:'AgentOperationError',code:'unavailable',blockedBy:'peer-session'})}
   assert.deepEqual(await a.invoke('agent:models',[target]),{ok:false,error:{code:'unavailable',blockedBy:{sessionId:'peer-session'}}})
   const call=R.decodeAgentCall('agent:models',[target])
   for(const error of [{code:'unavailable',blockedBy:{sessionId:''}},{code:'unavailable',blockedBy:'peer'},{code:'unavailable',blockedBy:{sessionId:'x',extra:1}},{code:'unavailable',extra:1}])assert.throws(()=>R.decodeAgentReply(call,{ok:false,error}))
   await h.stop()
  })
  await check('a role change during a multi-frame RPC result completes that reply without tearing down the connection',async()=>{
   const h=await host(),a=await h.raw(),binding=await h.open(a),target={sessionId:binding.sessionId,generation:binding.generation},server=a.server(),info=h.host.peers.get(server)
   h.backend.sessions[0].operations.models.list=async()=>[{key:'large',label:'PRIVATE_RESPONSE_'.repeat(200000)}];let frames=0,changed=false;const original=server.channel.stream.send.bind(server.channel.stream)
   server.channel.stream.send=async frame=>{frames++;await original(frame);if(!changed){changed=true;info.roleVersion+=2;info.protocol.roleChanged()}}
   const models=await value(a.invoke('agent:models',[target]));assert.equal(models[0].key,'large');assert.ok(frames>1);assert.equal(a.peer.closed,false);await h.stop()
  })
  await check('a business lease ending mid-message completes the started message and keeps the connection open',async()=>{
   const h=await host(),a=await h.raw(),server=a.server();let allowed=true,frames=0;const original=server.channel.stream.send.bind(server.channel.stream)
   server.channel.stream.send=async frame=>{frames++;await original(frame);allowed=false}
   await server.emit('large-fixture',{data:'x'.repeat(1024*1024)},()=>allowed);await wait('large message delivered',()=>a.all.some(e=>e.name==='large-fixture'))
   assert.ok(frames>1);assert.equal(a.peer.closed,false)
   const sent=frames;await server.emit('later-fixture',{},()=>allowed);await tick();assert.equal(frames,sent);assert.ok(!a.all.some(e=>e.name==='later-fixture'));await h.stop()
  })
  await check('mid-message revocation closes a real encrypted stream before remaining chunks can leak',async()=>{
   const h=await host(),a=await h.raw(),server=a.server();let frames=0;const original=server.channel.stream.send.bind(server.channel.stream)
   server.channel.stream.send=async frame=>{frames++;await original(frame);if(frames===1)h.host.revoke(R.keyFingerprint(a.device.publicKey))}
   const before=server.channel.bytesSent;await server.emit('large-fixture',{data:'x'.repeat(1024*1024)},()=>true);await wait('partial message closed',()=>a.peer.closed)
   assert.equal(frames,1);assert.ok(server.channel.bytesSent-before<70000);assert.ok(!a.all.some(e=>e.name==='large-fixture'));await h.stop()
  })
  await check('revocation invalidates queued host bytes and all connections of that device immediately',async()=>{
   const h=await host(),a=await h.raw(),b=await h.raw(a.device),binding=await h.open(a),target={sessionId:binding.sessionId,generation:binding.generation};await value(a.invoke('agent:subscribe',[target]));await value(b.invoke('agent:list'));await value(b.invoke('agent:subscribe',[target]));await tick()
   const server=a.server(),gate=deferred(),before=server.channel.bytesSent;server.channel.sendQueue=gate.promise
   h.backend.sessions[0].setCompaction({status:'idle'});const events=a.events.length;h.host.revoke(R.keyFingerprint(a.device.publicKey));gate.resolve();await wait('both revoked',()=>a.peer.closed&&b.peer.closed);assert.ok(server.channel.bytesSent-before<1024,'only the small authenticated revoke notice may be sent');assert.equal(a.events.length,events,'no queued business event can cross revocation');assert.ok(a.all.some(e=>e.name==='remote.revoked'));assert.equal(h.remote.hasLiveUi(target),false);await h.stop()
  })
  await check('one controller with FIFO promotion; same-device duplicates and reconnects never take control; revocation promotes the next',async()=>{
   const h=await host(),a=await h.raw(),b=await h.raw(),c=await h.raw(),open=[{agentBackendId:h.backend.agentBackendId,profileId:'test-profile',cwd:h.cwd}]
   const controllers=()=>[...h.host.peers.keys()].filter(peer=>peer===h.host.controller).length
   assert.deepEqual([a,b,c].map(x=>x.hello.access),['control','read-only','read-only']);assert.equal(controllers(),1)
   const binding=await h.open(a),target={sessionId:binding.sessionId,generation:binding.generation}
   const duplicate=await h.raw(a.device);assert.equal(duplicate.hello.access,'read-only','a second connection with the controller device key is still read-only')
   for(const viewer of [b,c,duplicate]){await value(viewer.invoke('agent:list'));await denied(viewer.invoke('agent:open',open),'unavailable');await denied(viewer.invoke('agent:close',[target]),'unavailable')}
   await a.peer.close();await wait('oldest viewer promoted',()=>b.hello.access==='control')
   assert.equal(c.hello.access,'read-only');assert.equal(duplicate.hello.access,'read-only');assert.equal(controllers(),1);await h.open(b)
   const reconnected=await h.raw(a.device);assert.equal(reconnected.hello.access,'read-only','reconnection must not steal control')
   h.host.revoke(R.keyFingerprint(b.device.publicKey));await wait('revoked controller replaced',()=>c.hello.access==='control')
   assert.equal(duplicate.hello.access,'read-only');assert.equal(reconnected.hello.access,'read-only');assert.equal(controllers(),1);await h.open(c);await h.stop()
  })
  await check('catalog/pins metadata are explicit sanitized read routes; arbitrary/no-ID/uninterested events send zero bytes',async()=>{
   const h=await host(),a=await h.raw(),b=await h.raw(),before=a.server().channel.bytesSent
   for(const [name,payload]of [['unknown:event',{secret:'PRIVATE'}],['pi:event',{sessionId:'fake'}],['sessions:changed',{path:'PRIVATE'}],['agent:event',{}],['terminal:event',{}]])h.remote.broadcast(name,payload)
   await tick();assert.equal(a.server().channel.bytesSent,before)
   h.remote.broadcast('agent:pins-changed',{hostEpoch:123,revision:1,secret:'STRIPPED'});h.remote.broadcast('agent:catalog-changed',{hostEpoch:123,revision:2,kind:'invalidated',agentBackendId:'fixture-memory',path:'STRIPPED'})
   await wait('metadata both peers',()=>a.events.length===2&&b.events.length===2);assert.ok(!JSON.stringify(a.events).includes('STRIPPED'));await h.stop()
  })
  await check('host current UI facts require control plus interest, not paired/viewer counts or original submitter lease',async()=>{
   const h=await host(),a=await h.raw(),binding=await h.open(a),b=await h.raw(),target={sessionId:binding.sessionId,generation:binding.generation};assert.equal(h.remote.hasLiveUi(target),false)
   await value(b.invoke('agent:list'));await value(b.invoke('agent:subscribe',[target]));assert.equal(h.remote.hasLiveUi(target),false);await value(a.invoke('agent:subscribe',[target]));assert.equal(h.remote.hasLiveUi(target),true)
   await a.peer.call('remote.bye');await wait('b promoted',()=>b.hello.access==='control');assert.equal(h.remote.hasLiveUi(target),true);await b.send('agent:unsubscribe',[target]);await tick();assert.equal(h.remote.hasLiveUi(target),false);await h.stop()
  })
  await check('a malformed result after a control request is sent is delivery-uncertain, never replayed',async()=>{
   const hello={protocol:3,hostName:'fixture',access:'control',connectionId:'c',roleVersion:1,hostEpoch:123};let calls=0
   const peer={call:async()=>{calls++;return{ok:true,value:'MALFORMED_SUCCESS'}}};await denied(R.AGENT_CLIENT_PROTOCOL.invoke(peer,'agent:submit',[{target:{sessionId:'s',generation:1},message:{clientId:'one',text:'once'}}],hello),'delivery-uncertain');assert.equal(calls,1)
  })
  await check('prepared v3 client binds the remote host, rejects v2 without removing pairing and never replays writes',async()=>{
   const h=await host(),dir=fs.mkdtempSync(path.join(os.homedir(),'client-')),metadata=R.createAgentRemoteMetadata(dir),state=R.createAgentStateStore(dir),identity=R.generateKeyPair(),client=R.createAgentRemoteClient({dataDir:dir,backend:new R.LoopbackBackend(),identity:()=>identity,deviceName:()=> 'Prepared client',changed(){}},{metadata,state})
   const entry=await client.pair(h.host.createPairingCode().code),connection=await client.connect(entry.id);assert.equal(connection.hostId,entry.id);assert.ok(connection.connectionId&&connection.hostEpoch===123);await value(connection.invoke('agent:list',[]));await denied(connection.invoke('pi:set-path',['NOT_CLIENT_OR_HOST_PATH']),'invalid-request');const pairBytes=fs.readFileSync(path.join(dir,'spi-remote-hosts.json'),'utf8');assert.ok(!pairBytes.includes('layouts'))
   const binding=await value(connection.invoke('agent:open',[{agentBackendId:h.backend.agentBackendId,profileId:'test-profile',cwd:h.cwd}])),target={sessionId:binding.sessionId,generation:binding.generation},gate=deferred();let writes=0
   h.backend.sessions[0].operations.models.select=async()=>{R.assertAgentOperation();writes++;await gate.promise}
   const oldId=connection.connectionId,pending=connection.invoke('agent:model-select',[{target,key:'fast'}]);await wait('accepted write',()=>writes===1);const server=[...h.host.peers.keys()][0];await server.close('test network drop');gate.resolve();await denied(pending,'delivery-uncertain')
   await wait('read-only reconnect path',()=>connection.state==='connected'&&connection.connectionId!==oldId);await tick();assert.equal(writes,1);assert.equal(h.backend.sessions.length,1,'no automatic open on reconnect')
   await client.disconnect(entry.id);assert.equal(fs.readFileSync(path.join(dir,'spi-remote-hosts.json'),'utf8'),pairBytes);await client.closeAll();await h.stop()
   const legacyDir=fs.mkdtempSync(path.join(os.homedir(),'legacy-')),key=R.generateKeyPair(),legacy=new R.RemoteHostService({dataDir:legacyDir,backend:new R.LoopbackBackend(),identity:()=>key,hostName:()=> 'v2',ownerGone(){},changed(){}},{version:2,attach:()=>({hello:()=>({}),invoke:()=>assert.fail('v2 data route must not run'),send:()=>assert.fail('v2 data route must not run'),emit(){},roleChanged(){},close(){}})});await legacy.setEnabled(true)
   try{await assert.rejects(client.pair(legacy.createPairingCode().code),/incompatible/);assert.equal(fs.readFileSync(path.join(dir,'spi-remote-hosts.json'),'utf8'),pairBytes)}finally{await legacy.stop()}
  })
  await check('production host: a silent controller is evicted by keepalive and the viewer is promoted; a hello-less connection is closed; live peers are untouched',async()=>{
   const h=await host({keepalive:{intervalMs:40,timeoutMs:200},helloTimeoutMs:400})
   const a=await h.raw(),b=await h.raw();assert.equal(a.hello.access,'control');assert.equal(b.hello.access,'read-only')
   await delay(500) // 2.5x the silence limit: both answer pings natively and stay connected
   assert.equal(h.host.peers.size,2);assert.equal(a.peer.closed,false);assert.equal(b.peer.closed,false)
   // The controller's machine vanishes: it neither closes nor answers anything again.
   a.peer.write=()=>Promise.resolve()
   await wait('dead controller dropped, viewer promoted',()=>b.hello.access==='control'&&h.host.peers.size===1)
   await a.channel.closed;assert.equal(b.peer.closed,false)
   assert.equal((await value(b.invoke('agent:list',[]))).length,0)
   // Authenticated but never says hello.
   const idle=await h.raw(undefined,false);await idle.channel.closed;await wait('idle connection removed',()=>h.host.peers.size===1)
   await h.stop()
  })
  completed=true;console.log(`RESULT PASS ${results.length} prepared v3 authorization/order/Noise-TCP checks; modelCalls=0; productionCutover=true`)
 }catch(error){console.error(error);process.exitCode=1}finally{
  for(const h of hosts)await h.stop().catch(()=>{})
  const summary={schemaVersion:1,phase:'M3-B-prepared-v3',passed:completed,modelCalls:0,productionCutover:true,m3Ready:false,results,sourceUnchanged:JSON.stringify(source)===JSON.stringify(require('./m3-baseline.cjs').sourceManifest()),bundleSha256:hash(bundle)}
  fs.writeFileSync(path.join(reportDir,'summary.json'),JSON.stringify(summary,null,2)+'\n');console.log('Agent v3 report:',path.relative(root,reportDir))
 }} )()
}
