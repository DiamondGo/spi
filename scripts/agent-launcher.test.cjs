// M3 preparation: dynamic production adapter/API with a synthetic runtime; no installed Pi or model.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process'),{EventEmitter}=require('node:events')
const root=path.resolve(__dirname,'..')
if(process.argv[2]!=='--isolated'){
 const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'spi-launcher-preparation-')))
 try{const env=require('./m3-baseline.cjs').isolatedEnvironment(home),r=spawnSync(process.execPath,[__filename,'--isolated'],{cwd:root,env,stdio:'inherit',timeout:60000});assert.ifError(r.error);process.exitCode=r.status===0?0:1}finally{fs.rmSync(home,{recursive:true,force:true})}
}else{
 const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'spi-dynamic-launcher-'))),F=require('./fixtures/pi-agent-events.cjs'),instances=[],managers=[]
 let assertLease=()=>{},checks=0,completed=false
 process.once('beforeExit',()=>{if(!completed){console.error('FAIL dynamic launcher completion missing');process.exitCode=1}})
 const check=async(name,fn)=>{await fn();checks++;console.log('PASS',name)}
 class Runtime{
  constructor(id,cwd,file,piPath,extension,token,nodePath){Object.assign(this,{id,cwd,piPath,nodePath,extension,token,hasExited:false});this.child={stdin:{writable:true,write(){return true}}};this.state={isStreaming:false,isCompacting:false,model:{id:'synthetic',provider:'synthetic',input:['text']},thinkingLevel:'off',...(file?{sessionFile:file}:{})};instances.push(this);queueMicrotask(()=>{this.onEvent({type:'extension_ui_request',method:'notify',message:'spi-session-current:'+token+':'+JSON.stringify({cwd,reason:'startup',...(file?{file}:{})})});this.onEvent(F.privateNotifications(token)[0])})}
  async sendCommand(type){assertLease();if(type==='get_state')return structuredClone(this.state);if(type==='get_messages')return{messages:[]};if(type==='get_available_models')return{models:[this.state.model]};if(type==='get_available_thinking_levels')return{levels:['off']};if(type==='get_commands')return{commands:[]};return{}}
  async readAtBoundary(type,capture){return capture(await this.sendCommand(type))}
  close(){this.exit()}kill(){this.exit()}exit(){if(this.hasExited)return;this.hasExited=true;this.onExit?.(0);this.onDrained?.()}
  async terminate(){this.exit()}async waitForExit(){}
 }
 const mocks={'./piSession':{PiSession:Runtime}},load=require('./fixtures/source-module-loader.cjs').createSourceLoader(root,tmp,module)
 const {AgentManager}=load('src/main/agents/agentManager.ts',mocks),{PiAgentBackend}=load('src/main/agents/backends/pi/piAgentBackend.ts',mocks)
 const {registerAgentApi}=load('src/main/agents/agentApi.ts',mocks),{ApiRegistry}=load('src/main/api/registry.ts',mocks),{AGENT_CHANNELS}=load('src/shared/agent/api.ts',mocks)
 assertLease=load('src/main/agents/agentOperationLease.ts',mocks).assertAgentOperation
 const extension=path.join(tmp,'permission.mjs');fs.writeFileSync(extension,'// synthetic');fs.writeFileSync(path.join(tmp,'piContextProtocol.js'),'// synthetic')
 const {createPiDiscoveryCache}=load('src/main/agents/backends/pi/discoveryCache.ts',mocks)
 let cachePaths=0
 const files=()=>{const a=path.join(tmp,'cache-'+ ++cachePaths+'-a'),b=path.join(tmp,'cache-'+cachePaths+'-b');fs.writeFileSync(a,'synthetic');fs.writeFileSync(b,'synthetic');return{a,b}}
 const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r});return{promise,resolve}},tick=()=>new Promise(r=>setImmediate(r))
 const key=()=>({revision:0,manualPiPath:null,nodePath:null})
 ;(async()=>{try{
  await check('discovery cache construction is passive; repeated sequential restores reuse one existing path',async()=>{
   const {a}=files();let discoveries=0,reads=0;const selection=key(),cache=createPiDiscoveryCache(async()=>{discoveries++;return a},()=>{reads++;return selection})
   assert.equal(discoveries,0);assert.equal(reads,0)
   for(let i=0;i<20;i++)assert.equal(await cache.find(),a)
   assert.equal(discoveries,1);console.log('METRIC Pi discovery cache',JSON.stringify({sequentialResolves:20,discoveries}))
  })
  await check('concurrent cold discovery is single-flight and then reusable',async()=>{
   const {a}=files(),gate=deferred();let discoveries=0;const cache=createPiDiscoveryCache(()=>{discoveries++;return gate.promise},key)
   const one=cache.find(),two=cache.find();assert.strictEqual(one,two);await tick();assert.equal(discoveries,1);gate.resolve(a);assert.deepEqual(await Promise.all([one,two]),[a,a]);assert.equal(await cache.find(),a);assert.equal(discoveries,1)
  })
  await check('revision and either manual path field invalidate cached discovery including A-B-A',async()=>{
   const {a,b}=files();let discoveries=0,candidate=a;const selection=key(),cache=createPiDiscoveryCache(async()=>{discoveries++;return candidate},()=>selection)
   assert.equal(await cache.find(),a)
   selection.revision++;cache.invalidate();candidate=b;assert.equal(await cache.find(),b)
   selection.revision++;cache.invalidate();candidate=a;assert.equal(await cache.find(),a)
   selection.manualPiPath=b;candidate=b;assert.equal(await cache.find(),b)
   selection.nodePath=process.execPath;candidate=a;assert.equal(await cache.find(),a)
   assert.equal(discoveries,5)
  })
  await check('a vanished cached launcher rediscovers once and caches the replacement',async()=>{
   const {a,b}=files();let discoveries=0;const cache=createPiDiscoveryCache(async()=>++discoveries===1?a:b,key)
   assert.equal(await cache.find(),a);fs.unlinkSync(a)
   const one=cache.find(),two=cache.find();assert.strictEqual(one,two);assert.deepEqual(await Promise.all([one,two]),[b,b]);assert.equal(await cache.find(),b);assert.equal(discoveries,2)
  })
  await check('a previously missing manual launcher takes precedence when it appears without a setting edit',async()=>{
   const {a,b}=files();fs.unlinkSync(b);let discoveries=0;const selection={...key(),manualPiPath:b},cache=createPiDiscoveryCache(async()=>{discoveries++;return fs.existsSync(b)?b:a},()=>selection)
   assert.equal(await cache.find(),a);assert.equal(await cache.find(),a);assert.equal(discoveries,1)
   fs.writeFileSync(b,'synthetic manual launcher');assert.equal(await cache.find(),b);assert.equal(await cache.find(),b);assert.equal(discoveries,2)
  })
  await check('null results and errors are not cached so later installation or repair is discoverable',async()=>{
   const {a}=files();let discoveries=0;const cache=createPiDiscoveryCache(async()=>{discoveries++;if(discoveries===1)return null;if(discoveries===2)throw Error('synthetic lookup failure');return a},key)
   assert.equal(await cache.find(),null);await assert.rejects(cache.find(),/synthetic/);assert.equal(await cache.find(),a);assert.equal(await cache.find(),a);assert.equal(discoveries,3)
  })
  for(const changeKey of [false,true])await check('old discovery cannot publish over or clear newer flight (revision change='+changeKey+')',async()=>{
   const {a,b}=files(),old=deferred(),fresh=deferred(),selection=key();let discoveries=0
   const cache=createPiDiscoveryCache(()=>++discoveries===1?old.promise:fresh.promise,()=>selection),first=cache.find();await tick()
   if(changeKey)selection.revision++;cache.invalidate();const second=cache.find();await tick();assert.equal(discoveries,2)
   old.resolve(a);assert.equal(await first,null);assert.strictEqual(cache.find(),second)
   fresh.resolve(b);assert.equal(await second,b);assert.equal(await cache.find(),b);assert.equal(discoveries,2)
  })
  await check('invalidated lookup not yet started never launches a shell and caches are instance-owned',async()=>{
   const {a,b}=files();let discoveries=0;const one=createPiDiscoveryCache(async()=>{discoveries++;return a},key),two=createPiDiscoveryCache(async()=>{discoveries++;return b},key)
   const abandoned=one.find();one.invalidate();assert.equal(await abandoned,null);assert.equal(discoveries,0)
   assert.equal(await one.find(),a);assert.equal(await two.find(),b);assert.equal(await one.find(),a);assert.equal(discoveries,2)
  })
  await check('no Pi registers the production backend and reports unavailable; configuration later works without reconstructing manager',async()=>{
   const manager=new AgentManager();managers.push(manager);let selected=null,revision=0,lookups=0
   const backend=new PiAgentBackend({manager,piPath:'',resolveLauncher:async()=>{lookups++;if(!selected)throw Error('missing synthetic launcher');const captured={...selected},version=revision;return{...captured,validate(){if(version!==revision)throw Error('selection changed')}}},extensionPath:extension,nodePath:()=>null,hasUi:()=>true,onNativeEvent(){},onNativeClosed:id=>manager.closedSession(id)})
   assert.equal(lookups,0);assert.equal(manager.hasBackend('pi'),true);assert.equal(manager.ownedSessionCount,0)
   const registry=new ApiRegistry(),bridge=registerAgentApi({api:registry,manager:async()=>manager,id:()=> 'runtime-'+instances.length,requireLocal(){},emitLocal(){}}),caller={kind:'local',owner:'synthetic-window',mainFrame:true}
   const status=await registry.invoke(AGENT_CHANNELS.backends,caller,[]);assert.equal(status.ok,true);assert.equal(status.value[0].availability.status,'unavailable');assert.equal(instances.length,0)
   const a=path.join(tmp,'runtime-a'),b=path.join(tmp,'runtime-b');fs.writeFileSync(a,'synthetic');fs.writeFileSync(b,'synthetic')
   selected={piPath:a,nodePath:null};revision++
   const first=await registry.invoke(AGENT_CHANNELS.open,caller,[{agentBackendId:'pi',profileId:'default',cwd:tmp}]);assert.equal(first.ok,true);assert.equal(instances[0].piPath,a);assert.equal(instances[0].nodePath,null)
   selected={piPath:b,nodePath:process.execPath};revision++
   assert.equal((await registry.invoke(AGENT_CHANNELS.backends,caller,[])).value[0].availability.status,'available')
   const second=await registry.invoke(AGENT_CHANNELS.open,caller,[{agentBackendId:'pi',profileId:'default',cwd:tmp}]);assert.equal(second.ok,true)
   assert.equal(instances.length,2);assert.equal(instances[0].piPath,a);assert.equal(instances[0].hasExited,false);assert.equal(instances[1].piPath,b);assert.equal(instances[1].nodePath,process.execPath);assert.equal(manager.ownedSessionCount,2)
   const queue=manager.getOutbox('pi');queue.pause(first.value.sessionId);await backend.writes.submitMessage(first.value.sessionId,{clientId:'held',text:'synthetic pending'});assert.equal(manager.pendingMessageCount,1)
   selected={piPath:b,nodePath:path.join(tmp,'missing-node')};revision++
   assert.equal((await backend.detect()).status,'unavailable')
   const rejected=await registry.invoke(AGENT_CHANNELS.open,caller,[{agentBackendId:'pi',profileId:'default',cwd:tmp}]);assert.equal(rejected.ok,false);assert.equal(instances.length,2)
   instances[0].exit();assert.equal(backend.native.listSessions().length,1);assert.equal(manager.ownedSessionCount,2,'retained exited Legacy/standard owners still count')
   bridge.close();await manager.closeAll();assert.equal(instances[0].hasExited,true);assert.equal(instances[1].hasExited,true)
  })
  await check('a stale selection validation refuses before spawning and leaves no queue/owner',async()=>{
   const manager=new AgentManager();managers.push(manager);const before=instances.length
   const backend=new PiAgentBackend({manager,piPath:'',resolveLauncher:async()=>({piPath:process.execPath,nodePath:null,validate(){throw Error('synthetic stale selection')}}),extensionPath:extension,nodePath:()=>null,hasUi:()=>true,onNativeEvent(){},onNativeClosed:id=>manager.closedSession(id)})
   await assert.rejects(backend.writes.open(tmp));assert.equal(instances.length,before);assert.equal(manager.ownedSessionCount,0);assert.equal(manager.pendingMessageCount,0)
  })
  await check('actual runtime transport checks invocation lease before bytes and does not poison a valid later command',async()=>{
   let child,writes=0,creationEvent
   const runtimeMocks={child_process:{spawn(){queueMicrotask(()=>creationEvent?.());child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin=new EventEmitter();child.stdin.writable=true;child.stdin.write=line=>{writes++;const request=JSON.parse(line);queueMicrotask(()=>child.stdout.emit('data',Buffer.from(JSON.stringify({type:'response',id:request.id,command:request.type,success:true,data:{}})+'\n')));return true};child.kill=()=>true;return child}},'./invocation':{piInvocation:(command,args,env)=>({command,args,env})}}
   const {PiRuntime}=load('src/main/agents/backends/pi/runtime.ts',runtimeMocks),{runAgentOperation,agentCallerLease}=load('src/main/agents/agentOperationLease.ts',runtimeMocks)
   let creatorValid=true
   const runtime=runAgentOperation(agentCallerLease(()=>{if(!creatorValid)throw Error('creator ended')}),()=>new PiRuntime('transport',tmp,undefined,'synthetic-command',extension,'synthetic-token'));let valid=false
   creatorValid=false
   const background= new Promise((resolve,reject)=>{creationEvent=()=>runtime.sendCommand('get_state').then(resolve,reject)})
   await background; assert.equal(writes,1,'long-lived child work must not retain creator lease'); writes=0
   valid=true
   await assert.rejects(runAgentOperation(agentCallerLease(()=>{if(!valid)throw Error('gone')}),async()=>{valid=false;return runtime.sendCommand('get_state')}),error=>error.code==='unavailable')
   assert.equal(writes,0);valid=true
   await runAgentOperation(agentCallerLease(()=>{if(!valid)throw Error('gone')}),()=>runtime.sendCommand('get_state'));assert.equal(writes,1)
   await runtime.sendCommand('get_state');assert.equal(writes,2)
   child.emit('exit',0,null);child.stdout.emit('end');child.stderr.emit('end');child.emit('close',0,null)
  })
  completed=true;console.log('RESULT PASS',checks,'dynamic launcher/API/transport preparation checks; synthetic runtime, zero Pi/model calls')
 }finally{for(const m of managers)await m.closeAll().catch(()=>{});fs.rmSync(tmp,{recursive:true,force:true})}})().catch(error=>{console.error(error);process.exitCode=1})
}
