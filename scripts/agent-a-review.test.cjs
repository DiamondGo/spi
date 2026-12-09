// Review regressions for M3 A. Real manager/API/bootstrap/catalog, synthetic effects; no Pi/models/config.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const root=path.resolve(__dirname,'..'),tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'spi-a-review-')))
const load=require('./fixtures/source-module-loader.cjs').createSourceLoader(root,tmp,module)
const {AgentManager}=load('src/main/agents/agentManager.ts'),{FixtureAgentBackend}=load('scripts/fixtures/fixtureAgentBackend.ts')
const {registerAgentApi}=load('src/main/agents/agentApi.ts'),{ApiRegistry}=load('src/main/api/registry.ts'),{AGENT_CHANNELS}=load('src/shared/agent/api.ts')
const {assertAgentOperation,agentCallerLease}=load('src/main/agents/agentOperationLease.ts')
const {createAgentBootstrap}=load('src/main/config/agentBootstrap.ts'),{createAgentStateStore}=load('src/main/config/agentStateStore.ts')
const {registerAgentWorkspace}=load('src/main/agents/agentWorkspace.ts'),{createAgentCatalogState}=load('src/main/agents/agentCatalogState.ts')
const {agentCommandCompletions,agentCommandName}=load('src/shared/agent/commands.ts')
const local={kind:'local'},ref=locator=>({agentBackendId:'fixture-memory',profileId:'test-profile',locator})
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r});return{promise,resolve}},tick=()=>new Promise(r=>setImmediate(r))
let checks=0,serial=0,completed=false;const managers=[]
process.once('beforeExit',()=>{if(!completed){console.error('FAIL review completion missing');process.exitCode=1}})
const check=async(name,fn)=>{await fn();checks++;console.log('PASS',name)}
async function host(){
 const manager=new AgentManager(),backend=new FixtureAgentBackend(),effects={writes:0},ports={};managers.push(manager)
 for(const key of ['compaction','naming','recovery','commands','history','historyRename','historyDelete'])backend.capabilities.optional[key].level='supported'
 for(const name of ['open','close','closeAndWait','shutdown','checkHealth','recover','legacyPrompt','deliver','stop','cancel','submitMessage','editPendingMessage','updatePendingMessage','finishEditingMessage','cancelPendingMessage','resumePendingMessages','renameSession','deleteHistory','suggestName','compact','answerInteraction','selectModel','setOption','setAutomationEnabled'])ports[name]=(...args)=>{effects.onWrite?.(name);return Promise.resolve(name==='submitMessage'?{id:'accepted'}:undefined)}
 let session
 backend.createBinding=async ctx=>{session=await backend.createSession(ctx);return{session,management:{checkHealth:async()=>({status:'healthy'}),recover:async()=>{throw Error('unused')},rename:async name=>{assertAgentOperation();session.state.displayName=name;session.publishState();effects.onWrite?.('rename')},close:async()=>{await effects.closeGate?.promise;assertAgentOperation();effects.closes=(effects.closes||0)+1;await session.dispose()}}}}
 backend.catalog={list:async()=>[],resolve:async r=>({...r,locator:r.locator.replace('alias','canonical')}),mutate:async(reference,action)=>action({reference,rename:async name=>{session.state.displayName=name;session.publishState()},delete:async()=>{}})}
 manager.registerBackend(backend,ports)
 const id='review-'+ ++serial;await manager.openSession({identity:{sessionId:id,agentBackendId:'fixture-memory',profileId:'test-profile',reference:ref('urn:canonical')},cwd:'/synthetic'})
 const binding=manager.listSessionBindings()[0],target={sessionId:binding.sessionId,generation:binding.generation};await manager.getSessionSnapshot(id)
 return{manager,backend,effects,session,target}
}
function bridge(f){let alive=true;const api=new ApiRegistry(),caller={kind:'local',owner:'local:review',mainFrame:true};const registration=registerAgentApi({api,manager:async()=>f.manager,id:()=> 'review-id',requireLocal(){if(!alive)throw Error('departed')},emitLocal(){}});return{api,caller,registration,depart(){alive=false},call(method,r){return api.invoke(AGENT_CHANNELS[method],caller,r===undefined?[]:[r])}}}
async function state(){const dir=path.join(tmp,'state-'+ ++serial);fs.mkdirSync(dir);const store=createAgentStateStore(dir),bootstrap=createAgentBootstrap(dir,{isPairedHost:()=>true,store});await bootstrap.prepare();return{dir,store,bootstrap}}
;(async()=>{try{
 await check('slash labels drive completion/filter/compact dedup while invocation IDs stay opaque',()=>{
  const commands=[{id:'hash:901',label:'/review',description:'Reviewed command'},{id:'hash:902',label:'/compact'}]
  assert.equal(agentCommandName(commands[0]),'review');assert.deepEqual(agentCommandCompletions(commands,'rev').map(c=>[c.id,c.label]),[['hash:901','/review']])
  assert.equal(agentCommandCompletions(commands,'compact','Compact').length,1)
  assert.equal(agentCommandCompletions([], 'comp', 'Compact')[0].label,'/compact')
 })
 for(const method of ['rename','selectModel','setOption','compact','suggestName','setAutomation','editMessage','updateMessage','finishEditing','cancelMessage','resumeMessages'])await check(method+' successful semantic write followed by caller expiry reports delivery-uncertain',async()=>{
  const f=await host(),b=bridge(f),write=()=>{f.effects.writes++;b.depart()}
  f.effects.onWrite=write
  f.session.operations.models.select=async()=>write();f.session.operations.options.set=async()=>write()
  f.session.operations.compaction={compact:async()=>write()};f.session.operations.naming={suggest:async()=>{write();return 'Title'}}
  const r={rename:{target:f.target,name:'Title'},selectModel:{target:f.target,key:'fast'},setOption:{target:f.target,optionId:'style',value:'brief'},compact:{target:f.target},suggestName:{target:f.target,language:'en'},setAutomation:{target:f.target,enabled:false},editMessage:{target:f.target,messageId:'m',revision:1},updateMessage:{target:f.target,messageId:'m',revision:1,text:'edited',images:[]},finishEditing:{target:f.target,messageId:'m',revision:1},cancelMessage:{target:f.target,messageId:'m',revision:1},resumeMessages:f.target}[method]
  const result=await b.call(method,r);assert.equal(result.error?.code,'delivery-uncertain');assert.equal(f.effects.writes,1);f.effects.onWrite=undefined;b.registration.close()
 })
 await check('caller expiry before actual write still rejects without claiming an effect',async()=>{
  const f=await host(),b=bridge(f),gate=deferred();f.session.operations.models.select=async()=>{await gate.promise;assertAgentOperation();f.effects.writes++}
  const pending=b.call('selectModel',{target:f.target,key:'fast'});await tick();b.depart();gate.resolve();assert.equal((await pending).error.code,'unavailable');assert.equal(f.effects.writes,0);b.registration.close()
 })
 await check('accepted management close completes as host work after caller lease expires',async()=>{
  const f=await host(),b=bridge(f);f.effects.closeGate=deferred();const pending=b.call('close',f.target);await tick();b.depart();f.effects.closeGate.resolve()
  assert.equal((await pending).error.code,'delivery-uncertain');assert.equal(f.effects.closes,1);assert.equal(f.manager.listSessionBindings().length,0);b.registration.close()
 })
 await check('bootstrap pin readiness is passive and equivalent removal uses bootstrap without touching layout or old files',async()=>{
  const f=await host(),s=await state();let changes=0;s.bootstrap.onChanged(()=>changes++)
  const before=fs.readFileSync(s.store.file);for(let i=0;i<5;i++)assert.equal(s.bootstrap.isLocalReady(),false);assert.equal(changes,0);assert.deepEqual(fs.readFileSync(s.store.file),before)
  const begin=s.bootstrap.beginRestore('real-window',local);s.bootstrap.completeRestore('real-window',local,begin.lease)
  s.store.togglePinned(ref('urn:alias'));s.store.saveLayout(local,{sessions:[{agentBackendId:'fixture-memory',profileId:'test-profile',cwd:'/synthetic',reference:ref('urn:alias')}]})
  changes=0;for(let i=0;i<5;i++)assert.equal(s.bootstrap.isLocalReady(),true);assert.equal(changes,0)
  s.bootstrap.view=()=>{throw Error('must not create pseudo-window')};let removals=0;const remove=s.bootstrap.pins.remove;s.bootstrap.pins.remove=refs=>{removals++;return remove(refs)}
  const service=createAgentCatalogState({...s,manager:f.manager,hostEpoch:1,id:()=> 'cleanup',emit(){}})
  assert.deepEqual(await service.togglePin(ref('urn:canonical'),agentCallerLease(()=>{})),[]);assert.equal(removals,1);assert.equal(s.store.read().state.local.layout.sessions.length,1)
  const ready=fs.readFileSync(s.store.file),data=JSON.parse(ready);data.local.pinned=[null];fs.writeFileSync(s.store.file,JSON.stringify(data));const bad=fs.readFileSync(s.store.file)
  assert.throws(()=>s.store.removePinnedReferences([ref('urn:canonical')]),e=>!(e instanceof TypeError));assert.deepEqual(fs.readFileSync(s.store.file),bad)
 })
 await check('durable live and history rename update authoritative state and emit standard catalog metadata to both windows',async()=>{
  const f=await host(),s=await state(),api=new ApiRegistry(),frames=[]
  const begin=s.bootstrap.beginRestore('a',local);s.bootstrap.completeRestore('a',local,begin.lease);s.store.togglePinned(ref('urn:alias'))
  const workspace=registerAgentWorkspace({...s,api,manager:f.manager,hostEpoch:1,id:()=> 'id-'+ ++serial,requireLocal(){},windowHost:()=>local,emitLocal:(caller,channel,payload)=>frames.push({owner:caller.owner,channel,payload}),createTerminals(){throw Error('unused')}})
  const caller=owner=>({kind:'local',owner,mainFrame:true});for(const owner of ['a','b'])assert.equal((await api.invoke(AGENT_CHANNELS.subscribe,caller(owner),[f.target])).ok,true)
  assert.equal((await api.invoke(AGENT_CHANNELS.rename,caller('a'),[{target:f.target,name:'Live title'}])).ok,true)
  assert.equal((await f.manager.getSessionSnapshot(f.target.sessionId)).state.displayName,'Live title')
  assert.deepEqual(frames.filter(f=>f.channel==='agent:catalog-changed').map(f=>[f.owner,f.payload.kind,f.payload.displayName]),[['a','renamed','Live title'],['b','renamed','Live title']])
  frames.length=0;assert.equal((await api.invoke(AGENT_CHANNELS.historyRename,caller('b'),[{reference:ref('urn:canonical'),name:'History title'}])).ok,true)
  assert.equal((await f.manager.getSessionSnapshot(f.target.sessionId)).state.displayName,'History title');assert.equal(frames.filter(f=>f.channel==='agent:catalog-changed').length,2)
  workspace.close()
 })
 completed=true;console.log('RESULT PASS',checks,'A review contract/commands/write-result/pins/catalog checks; synthetic effects, not GUI/Pi acceptance')
}finally{for(const manager of managers)await manager.closeAll().catch(()=>{});fs.rmSync(tmp,{recursive:true,force:true})}})().catch(error=>{console.error(error);process.exitCode=1})
