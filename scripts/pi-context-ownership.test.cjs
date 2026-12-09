// Formal core/services + actual Pi + real controlling-v3. Only Electron boundary is simulated.
// new/switch/fork are real SDK operations; all transcript entries are synthetic, modelCalls MUST be 0.
// The remote peer is the production fixed-v3 client, never an adapter that turns standard DTOs back into Pi DTOs.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http')
const {spawnSync}=require('node:child_process'),{EventEmitter}=require('node:events'),{pathToFileURL}=require('node:url'),{createHash,randomUUID}=require('node:crypto')
const root=path.resolve(__dirname,'..'),hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')
if(process.argv[2]!=='--isolated'){
 const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'spi-context-owner-')))
 try{
  const env={HOME:home,USERPROFILE:home,PI_CODING_AGENT_DIR:path.join(home,'agent'),XDG_CONFIG_HOME:path.join(home,'config'),XDG_DATA_HOME:path.join(home,'data'),XDG_CACHE_HOME:path.join(home,'cache'),APPDATA:path.join(home,'appdata'),LOCALAPPDATA:path.join(home,'localappdata'),TMPDIR:home,TMP:home,TEMP:home,PI_OFFLINE:'1',PI_SKIP_VERSION_CHECK:'1',CI:'1'}
  for(const name of ['PATH','Path','SystemRoot','WINDIR','COMSPEC','ComSpec','PATHEXT','LANG','LC_ALL','SHELL'])if(process.env[name]!==undefined)env[name]=process.env[name]
  const pi=process.env.SPI_TEST_PI_PATH||require('node:child_process').execFileSync(process.platform==='win32'?'where':'which',['pi'],{encoding:'utf8'}).trim().split(/\r?\n/)[0]
  const run=spawnSync(process.execPath,[__filename,'--isolated',home,pi],{cwd:root,env,stdio:'inherit',timeout:120000});if(run.error)throw run.error;process.exitCode=run.status===0?0:1
 }finally{fs.rmSync(home,{recursive:true,force:true})}
}else{
 const home=process.argv[3],pi=process.argv[4],workspace=path.join(home,'workspace'),profile=path.join(home,'profile'),report=path.join(root,'.pi/verification/pi-context-ownership',new Date().toISOString().replace(/[:.]/g,'-'))
 const requestFile=path.join(home,'operation.json'),observedFile=path.join(home,'observed.json'),releaseFile=path.join(home,'release'),seedFile=path.join(home,'seed.json'),guardSeen=path.join(home,'guard.json'),guardRelease=path.join(home,'guard-release'),backgroundDone=path.join(home,'background-done.json'),peerDone=path.join(home,'peer-done.json'),windows=[],handlers=new Map(),sends=new Map(),results=[]
 let core,client,server,backend,services,releaseManagedTermination,modelCalls=0,complete=false
 process.once('beforeExit',()=>{if(!complete){console.error('FAIL context ownership completion marker missing');process.exitCode=1}})
 const wait=ms=>new Promise(r=>setTimeout(r,ms)),until=async(fn,label)=>{const end=Date.now()+15000;while(Date.now()<end){if(await fn())return;await wait(10)}throw Error('Timeout: '+label)}
 const ok=async promise=>{const r=await promise;assert.equal(r.ok,true,JSON.stringify(r));return r.value}
 // v3 never rejects a decoded call: an unknown/retired channel resolves to a controlled failure code.
 // Assert the code instead of a thrown message, so a silent success cannot pass as a refusal.
 const denied=async(promise,code)=>{const r=await promise;assert.equal(r.ok,false,JSON.stringify(r));assert.equal(r.error.code,code)}
 const pass=name=>{results.push(name);console.log('PASS',name)}
 class Window extends EventEmitter{
  constructor(options){super();this.options=options;this.dead=false;this.events=[];this.webContents=new EventEmitter();Object.assign(this.webContents,{id:windows.length+1,mainFrame:{},isDestroyed:()=>this.dead,isCrashed:()=>false,getOSProcessId:()=>101,send:(channel,payload)=>this.events.push({channel,payload})});windows.push(this)}
  static getFocusedWindow(){return windows[0]}static fromWebContents(w){return windows.find(x=>x.webContents===w)}isDestroyed(){return this.dead}isMinimized(){return false}isFullScreen(){return false}isMaximized(){return false}getNormalBounds(){return{x:0,y:0,width:1000,height:800}}maximize(){}restore(){}show(){}focus(){}setBackgroundColor(){}setTitleBarOverlay(){}loadFile(){}loadURL(){}close(){if(!this.dead){this.dead=true;this.emit('closed')}}destroy(){this.close()}
 }
 ;(async()=>{try{
  for(const dir of [workspace,profile,process.env.PI_CODING_AGENT_DIR,report])fs.mkdirSync(dir,{recursive:true})
  server=http.createServer((req,res)=>{modelCalls++;req.resume();res.writeHead(500);res.end('OWNERSHIP TEST MUST NOT CALL A MODEL')});await new Promise(r=>server.listen(0,'127.0.0.1',r))
  const extension=path.join(home,'ownership.mjs'),wrapper=path.join(home,'pi'),lateGuard=path.join(home,'settings-guard.mjs'),fault=path.join(home,'teardown-fault.mjs')
  fs.writeFileSync(extension,`import fs from 'node:fs';
const requestFile=${JSON.stringify(requestFile)},observedFile=${JSON.stringify(observedFile)},releaseFile=${JSON.stringify(releaseFile)},seedFile=${JSON.stringify(seedFile)};
function read(){return fs.existsSync(requestFile)?JSON.parse(fs.readFileSync(requestFile,'utf8')):null}
function messages(sm,text){const now=Date.now();sm.appendMessage({role:'user',content:[{type:'text',text}],timestamp:now});sm.appendMessage({role:'assistant',content:[{type:'text',text}],api:'openai-completions',provider:'ownership-test',model:'fixture',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:now+1})}
export default function(pi){
 pi.registerProvider('ownership-test',{api:'openai-completions',baseUrl:'http://127.0.0.1:${server.address().port}/v1',apiKey:'unused-loopback',models:[{id:'fixture',name:'Ownership fixture',reasoning:false,input:['text'],contextWindow:32768,maxTokens:1024,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
 pi.on('session_start',async(event,ctx)=>{const r=read();if(!r?.hold||event.reason==='startup')return;fs.writeFileSync(observedFile,JSON.stringify({mode:r.mode,file:ctx.sessionManager.getSessionFile(),cwd:ctx.cwd,reason:event.reason}));while(!fs.existsSync(releaseFile))await new Promise(resolve=>setTimeout(resolve,10))});
 pi.registerCommand('m2-seed',{handler:async(_a,ctx)=>{await ctx.newSession({setup:sm=>{messages(sm,'M2_SEED_PRIVATE');fs.writeFileSync(seedFile,JSON.stringify({file:sm.getSessionFile()}))}})}});
 async function act(mode,ctx,r){const options=r.nestedConflict?{withSession:async next=>{const result=await next.switchSession(r.peerTarget);fs.writeFileSync(${JSON.stringify(peerDone)},JSON.stringify(result));while(!fs.existsSync(${JSON.stringify(guardRelease)}))await new Promise(resolve=>setTimeout(resolve,10))}}:{};if(mode==='new')return ctx.newSession({...options,setup:sm=>messages(sm,r.marker||'M2_BACKGROUND_PRIVATE')});if(mode==='switch')return ctx.switchSession(r.target,options);const entry=ctx.sessionManager.getBranch().find(e=>e.type==='message'&&e.message.role==='user');if(!entry)throw Error('Missing fork seed');return ctx.fork(entry.id,{position:'at',...options})}
 for(const mode of ['new','switch','fork'])pi.registerCommand('m2-'+mode,{handler:async(_a,ctx)=>{await act(mode,ctx,read())}});
 pi.registerCommand('m2-background',{handler:async(_a,ctx)=>{const r=read();setTimeout(()=>{act(r.mode,ctx,r).then(result=>fs.writeFileSync(${JSON.stringify(backgroundDone)},JSON.stringify(result)),()=>fs.writeFileSync(${JSON.stringify(backgroundDone)},JSON.stringify({failed:true})))},25)}});
 pi.registerCommand('m2-concurrent',{handler:async(_a,ctx)=>{const r=read(),first=act(r.mode,ctx,r);while(!fs.existsSync(${JSON.stringify(guardSeen)}))await new Promise(resolve=>setTimeout(resolve,10));const result=await ctx.switchSession(r.peerTarget);fs.writeFileSync(${JSON.stringify(peerDone)},JSON.stringify(result));await first}});
 pi.registerCommand('m2-noop',{handler:async()=>{}});
}`)
  // Real default order: CLI extensions (including sPi) precede settings extensions.
  fs.writeFileSync(lateGuard,`import fs from 'node:fs';export default function(pi){const before=async(_e,ctx)=>{const r=fs.existsSync(${JSON.stringify(requestFile)})?JSON.parse(fs.readFileSync(${JSON.stringify(requestFile)},'utf8')):{};fs.writeFileSync(${JSON.stringify(guardSeen)},JSON.stringify({file:ctx.sessionManager.getSessionFile(),operationId:globalThis[Symbol.for('spi.pi-context-protocol.v1')]?.current(),preloadLeaked:process.env.NODE_OPTIONS?.includes('piContextProtocol.js')||false}));if(r.holdGuard)while(!fs.existsSync(${JSON.stringify(guardRelease)}))await new Promise(resolve=>setTimeout(resolve,10));if(r.cancel)return{cancel:true}};pi.on('session_before_switch',before);pi.on('session_before_fork',before);pi.on('session_start',async(event,ctx)=>{const r=fs.existsSync(${JSON.stringify(requestFile)})?JSON.parse(fs.readFileSync(${JSON.stringify(requestFile)},'utf8')):{};if(!r.holdLateStart||event.reason==='startup')return;fs.writeFileSync(${JSON.stringify(observedFile)},JSON.stringify({file:ctx.sessionManager.getSessionFile(),phase:'settings-after-ready'}));while(!fs.existsSync(${JSON.stringify(releaseFile)}))await new Promise(resolve=>setTimeout(resolve,10))})}`)
  // TEST ONLY: throw from the actual runtime teardown after all before handlers allowed.
  // This separate preload is never a production artifact or backend activation path.
  fs.writeFileSync(fault,`import fs from 'node:fs';import{registerHooks}from'node:module';globalThis[Symbol.for('spi-test-teardown')]=()=>{if(fs.existsSync(${JSON.stringify(requestFile)})&&JSON.parse(fs.readFileSync(${JSON.stringify(requestFile)},'utf8')).failTeardown)throw Error('SYNTHETIC_TEARDOWN_FAILURE')};registerHooks({load(url,ctx,next){const r=next(url,ctx);if(r.format!=='module'||!r.source)return r;const s=String(r.source),m=/(?:class\\s+(AgentSessionRuntime\\w*)\\b|(?:var|let|const)\\s+(AgentSessionRuntime\\w*)\\s*=\\s*class\\b)/.exec(s);if(!m||!s.includes('teardownCurrent'))return r;return{...r,source:s+'\\n;{const p='+(m[1]||m[2])+'.prototype,o=p.teardownCurrent;p.teardownCurrent=async function(...args){globalThis[Symbol.for("spi-test-teardown")]();return o.apply(this,args)}}\\n'}}})`)
  const quote=value=>"'"+value.replaceAll("'","'\\''")+"'"
  fs.writeFileSync(wrapper,'#!/bin/sh\nexport NODE_OPTIONS="$NODE_OPTIONS --import='+pathToFileURL(fault).href+'"\nexec '+quote(pi)+' --extension '+quote(extension)+' --provider ownership-test --model fixture "$@"\n',{mode:0o700})
  fs.writeFileSync(path.join(profile,'spi-config.json'),JSON.stringify({piPath:wrapper,nodePath:process.execPath}));fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR,'settings.json'),JSON.stringify({compaction:{enabled:false},extensions:[lateGuard]}))
  const out=path.join(root,'out/main'),main=fs.readFileSync(path.join(out,'index.js'),'utf8'),serviceImport=/import\(["'](\.\/chunks\/applicationServices-[^"']+\.js)["']\)/.exec(main)?.[1];assert.ok(serviceImport)
  const {createApplicationCore}=await import(pathToFileURL(path.join(out,'applicationCore.js')).href),{createApplicationServices}=await import(pathToFileURL(path.resolve(out,serviceImport)).href)
  const app=new EventEmitter();Object.assign(app,{isPackaged:false,getVersion:()=>'0.0.0-test',quit(){},relaunch(){}})
  core=createApplicationCore({paths:{userData:profile,home,dataHome:path.join(home,'data'),mainDirectory:out,resourcesDirectory:path.join(home,'resources')},environment:{platform:process.platform,arch:process.arch,execPath:process.execPath,argv:['ownership-test'],cwd:workspace,hostName:'ownership-test',remoteTestMode:'loopback'},onProcessExit:()=>()=>{},
   electron:{app,BrowserWindow:Window,nativeTheme:{},safeStorage:{},screen:{getAllDisplays:()=>[{workArea:{x:0,y:0,width:1200,height:900}}]},shell:{trashItem:async file=>{fs.rmSync(file)}},dialog:{showMessageBox:async()=>({response:1}),showOpenDialog:async()=>({canceled:true,filePaths:[]})},ipcMain:{handle:(ch,fn)=>handlers.set(ch,fn),removeHandler:ch=>handlers.delete(ch),on:(ch,fn)=>sends.set(ch,fn),removeListener:ch=>sends.delete(ch)}},
   createServices:p=>{services=createApplicationServices(p);return{...services,PiAgentBackend:class extends services.PiAgentBackend{constructor(options){super(options);backend=this}}}}})
  core.start();const caller={sender:windows[0].webContents,senderFrame:windows[0].webContents.mainFrame},local=(channel,...args)=>handlers.get(channel)(caller,...args)
  await local('remote:host-enable',true);const offer=await local('remote:pairing-code'),clientDir=path.join(home,'client');fs.mkdirSync(clientDir)
  const key=services.loadOrCreateIdentity(path.join(clientDir,'identity.json'),services.electronSecretStorage({},process.platform,true))
  // Production composition only: createAgentRemoteClient pins v3 and the new persistence factories.
  client=services.createAgentRemoteClient({dataDir:clientDir,backend:new services.LoopbackBackend(),identity:()=>key,deviceName:()=>'actual-v3-controller',changed(){}},{metadata:services.createAgentRemoteMetadata(clientDir),state:services.createAgentStateStore(clientDir)})
  const paired=await client.pair(offer.code),connection=await client.connect(paired.id);assert.equal(connection.access,'control')
  assert.ok(connection.hostEpoch!==undefined&&connection.connectionId!==undefined,'v3 hello must publish connection identity and hostEpoch')
  // Formal initialization runs through the standard state bridge, never a legacy config write.
  const stateOk=async(channel,...args)=>{const result=await handlers.get(channel)(caller,...args);assert.equal(result.ok,true,channel+': '+JSON.stringify(result));return result.value}
  const bootstrapped=await stateOk('agent-state:get');assert.equal(bootstrapped.phase,'initialized',JSON.stringify(bootstrapped))
  const restore=await stateOk('agent-state:restore-begin');assert.ok(restore.status==='ready'||restore.status==='granted',JSON.stringify(restore))
  if(restore.status==='granted'){
   for(const item of restore.items){await stateOk('agent-state:restore-claim',{lease:restore.lease,itemId:item.itemId});await stateOk('agent-state:restore-report',{lease:restore.lease,itemId:item.itemId,outcome:{status:'unavailable',code:'unavailable'}})}
   assert.equal((await stateOk('agent-state:restore-complete',{lease:restore.lease})).status,'ready')
  }
  for(const channel of ['layout:load','layout:save','pins:get','pins:toggle'])assert.equal(handlers.has(channel),false,channel+' must remain unregistered')
  function writeHistory(file,text){const now=new Date().toISOString();fs.writeFileSync(file,[{type:'session',version:3,id:randomUUID(),cwd:workspace,timestamp:now},{type:'message',id:'user-entry',parentId:null,timestamp:now,message:{role:'user',content:[{type:'text',text}],timestamp:Date.now()}},{type:'message',id:'assistant-entry',parentId:'user-entry',timestamp:now,message:{role:'assistant',content:[{type:'text',text}],api:'openai-completions',provider:'ownership-test',model:'fixture',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()+1}}].map(JSON.stringify).join('\n')+'\n')}
  for(const kind of ['standard','native'])for(const mode of ['new','switch','fork']){
   for(const file of [requestFile,observedFile,releaseFile,seedFile,guardSeen,guardRelease,backgroundDone,peerDone])fs.rmSync(file,{force:true})
   const binding=kind==='standard'?await ok(local('agent:open',{agentBackendId:'pi',profileId:'default',cwd:workspace})):await backend.writes.open(workspace)
   const id=binding.sessionId,target={sessionId:id,generation:binding.generation}
   if(kind==='standard'){await ok(local('agent:subscribe',target));await ok(local('agent:snapshot',target))}
   const invoke=async name=>{
    if(kind==='native')return backend.writes.legacyPrompt(id,'/'+name,'normal')
    const commands=await ok(local('agent:commands',target)),command=commands.find(item=>item.label==='/'+name);assert.ok(command,name)
    return ok(local('agent:command-invoke',{target,commandId:command.id,argumentsText:''}))
   }
   await invoke('m2-seed');assert.ok(fs.existsSync(seedFile));const seed=JSON.parse(fs.readFileSync(seedFile)),directory=path.dirname(seed.file)
   await until(()=>!backend.native.fileOwnership(seed.file).uncertainIds.includes(id),'seed automatic ownership calibration')
   const publicFile=path.join(directory,'public-'+randomUUID()+'.jsonl'),switchFile=path.join(directory,'switch-'+randomUUID()+'.jsonl')
   writeHistory(publicFile,'M2_LEGACY_PUBLIC');writeHistory(switchFile,'M2_CURRENT_PRIVATE_'+mode)
   // A genuine v3 positive case: the remote device opens-or-attaches through a standard reference.
   // The legacy kind keeps its owner on the LOCAL native port: v3 has no session:open route at all.
   const other=kind==='standard'?await ok(connection.invoke('agent:open',[{agentBackendId:'pi',profileId:'default',cwd:workspace,reference:{agentBackendId:'pi',profileId:'default',locator:publicFile}}])):await backend.writes.open(workspace,publicFile)
   assert.ok(other.sessionId)
   const otherTarget=kind==='standard'?{sessionId:other.sessionId,generation:other.generation}:undefined
   if(kind==='standard'){await ok(connection.invoke('agent:subscribe',[otherTarget]));assert.ok(JSON.stringify(await ok(connection.invoke('agent:snapshot',[otherTarget]))).includes('M2_LEGACY_PUBLIC'))}
   else assert.ok(JSON.stringify(await backend.native.getMessages(other.sessionId)).includes('M2_LEGACY_PUBLIC'))
   const queue=backend.manager.getOutbox('pi');queue.block(id);const item=queue.submit(id,{clientId:'preserve-'+mode,text:'do not replay across context',images:[{mimeType:'image/png',data:'AQID'}]});const pending=queue.snapshot(id).items.find(entry=>entry.id===item.id);queue.edit(id,item.id,pending.revision)
   fs.writeFileSync(requestFile,JSON.stringify({mode,hold:true,target:switchFile,marker:'M2_CURRENT_PRIVATE_'+mode}))
   const operation=invoke('m2-'+mode);let opError;operation.catch(error=>{opError=error})
   await until(()=>fs.existsSync(observedFile)||opError,'SDK replacement held before private ready');if(opError)throw opError
   const actual=JSON.parse(fs.readFileSync(observedFile));assert.ok(fs.existsSync(actual.file));assert.notEqual(actual.file,seed.file)
   async function checkWindow(phase){
    const count=backend.native.size
    if(kind==='standard'){
     // v3 catalog reads return standard references, never legacy {path} rows. While the native fence is open
     // the private replacement is unproven and stays hidden; once it settles it is ordinary readable history.
     const visible=phase!=='during',rows=await ok(connection.invoke('agent:history-list',[{cwd:workspace}])),recent=await ok(connection.invoke('agent:history-list',[{limit:1000}]))
     assert.equal(rows.some(row=>row.reference.locator===actual.file),visible,phase+' directory visibility')
     assert.equal(recent.some(row=>row.reference.locator===actual.file),visible,phase+' recent visibility')
     assert.ok(rows.some(row=>row.reference.locator===publicFile),phase+' other known Legacy owner must stay usable')
     // Retired legacy pins: the standard port owns pins, and the old RPC is no longer a v3 route.
     await denied(connection.invoke('pins:get',[]),'invalid-request')
     const pinned=await ok(local('agent:pin-toggle',{agentBackendId:'pi',profileId:'default',locator:actual.file}))
     assert.ok(pinned.some(pin=>pin.locator===actual.file),phase+' standard pin must be recorded')
     assert.ok((await ok(connection.invoke('agent:pins',[]))).some(pin=>pin.locator===actual.file),phase+' host pins must be readable by v3')
     assert.equal((await ok(local('agent:pin-toggle',{agentBackendId:'pi',profileId:'default',locator:actual.file}))).some(pin=>pin.locator===actual.file),false,phase+' standard pin must be removable')
     // Every old native/session route stays closed in v3, including path-shaped arguments.
     for(const address of [actual.file,pathToFileURL(actual.file).href])await denied(connection.invoke('session:open',[{cwd:workspace,sessionPath:address}]),'invalid-request')
     for(const channel of ['sessions:rename','sessions:delete','sessions:scan','sessions:scan-recent','session:get-messages'])await denied(connection.invoke(channel,[{path:actual.file},'not applied']),'invalid-request')
     // A saved reference is the only v3 way to address the private replacement. While the native fence is
     // still open the host must fail closed instead of attaching; once it settles it attaches the same writer.
     const attached=await connection.invoke('agent:open',[{agentBackendId:'pi',profileId:'default',cwd:workspace,reference:{agentBackendId:'pi',profileId:'default',locator:actual.file}}])
     if(phase==='during'){assert.equal(attached.ok,false,JSON.stringify(attached));assert.ok(['unavailable','conflict'].includes(attached.error.code),JSON.stringify(attached))}
     else assert.equal(attached.value.sessionId,id,phase+' v3 reference open created another writer')
    }
    let opened
    try{opened=await backend.writes.open(workspace,actual.file);assert.equal(opened.sessionId,id,phase+' local open created another writer')}
    catch(error){assert.match(error.message,/changing|ownership|changed|progress|belongs|confirmed/i)}
    assert.equal(backend.native.size,count,phase+' additional runtime was created')
    const queued=queue.snapshot(id).items.find(entry=>entry.id===item.id);assert.ok(queued);assert.equal(queued.status,'editing');assert.equal(queued.images[0].data,'AQID');assert.equal(queue.snapshot(id).paused,true)
    assert.equal(modelCalls,0);pass(kind+' '+mode+' '+phase+': no duplicate local writer'+(kind==='standard'?', no controlling-v3 metadata/open/mutation leak':''))
   }
   await checkWindow('during');fs.writeFileSync(releaseFile,'release owned fixture');await operation
   await checkWindow('after-handled')
   await until(()=>backend.native.sessionFile(id)===actual.file&&!backend.native.fileOwnership(actual.file).uncertainIds.includes(id),'host automatic file calibration without client snapshot')
   if(kind==='standard'){
    const bindings=await ok(local('agent:list')),current=bindings.find(item=>item.sessionId===id);assert.equal(current.identity.reference.locator,actual.file)
    const snapshot=await ok(local('agent:snapshot',target));assert.equal(snapshot.identity.reference.locator,actual.file);assert.equal(snapshot.synchronization.status,'ready');assert.ok(snapshot.messages.length>0)
    assert.ok(windows[0].events.some(event=>event.channel==='agent:event'&&event.payload.sessionId===id&&event.payload.change.type==='snapshot'&&event.payload.change.snapshot.identity.reference?.locator===actual.file),'atomic context snapshot missing')
   }
   const reused=await backend.writes.open(workspace,actual.file);assert.equal(reused.sessionId,id)
   fs.writeFileSync(requestFile,JSON.stringify({mode:'switch',hold:false,target:publicFile}))
   await invoke('m2-switch')
   await until(()=>!backend.native.fileOwnership(actual.file).uncertainIds.includes(id),'conflicting switch denial is calibrated')
   assert.equal(backend.native.sessionFile(id),actual.file);assert.equal(backend.native.size,2)
   // The other owner stays readable through whichever port its kind actually has in v3.
   assert.ok(JSON.stringify(kind==='standard'?await ok(connection.invoke('agent:snapshot',[otherTarget])):await backend.native.getMessages(other.sessionId)).includes('M2_LEGACY_PUBLIC'))
   async function usable(label,expectedFile=actual.file){
    await until(()=>!backend.native.fileOwnership(expectedFile).uncertainIds.includes(id),label+' terminal-driven calibration')
    assert.equal(backend.native.sessionFile(id),expectedFile);assert.equal((await backend.writes.open(workspace,expectedFile)).sessionId,id)
    assert.equal((await backend.writes.checkHealth(id)).status,'healthy');await invoke('m2-noop')
    const queued=queue.snapshot(id).items.find(entry=>entry.id===item.id);assert.equal(queued.images[0].data,'AQID');assert.equal(queued.status,'editing');assert.equal(queue.snapshot(id).paused,true)
    if(kind==='standard'){const snapshot=await ok(local('agent:snapshot',target));assert.equal(snapshot.synchronization.status,'ready');await ok(local('agent:submit',{target,message:{clientId:'after-'+label,text:'/m2-noop'}}))}
    assert.equal(modelCalls,0)
    // After the fences end, the standard history must still be readable through the standard read port.
    if(kind==='standard')assert.ok((await ok(connection.invoke('agent:history-list',[{cwd:workspace}]))).some(row=>row.reference.locator===expectedFile),label+' history must stay readable after its fences')
   }
   fs.rmSync(guardSeen,{force:true});fs.writeFileSync(requestFile,JSON.stringify({mode,target:switchFile,cancel:true}))
   await invoke('m2-'+mode);assert.ok(fs.existsSync(guardSeen),'settings guard must run AFTER sPi allowed')
   assert.ok(JSON.parse(fs.readFileSync(guardSeen)).operationId);assert.equal(JSON.parse(fs.readFileSync(guardSeen)).preloadLeaked,false)
   await usable('late-cancel')
   pass(kind+' '+mode+': CLI-before-settings cancellation clears its fence without closing; reads/submission/health remain usable')
   fs.writeFileSync(requestFile,JSON.stringify({mode,target:switchFile,failTeardown:true}))
   await invoke('m2-'+mode);await usable('teardown-failure')
   pass(kind+' '+mode+': real runtime teardown exception emits terminal and preserves usable original context')
   for(const cancel of [true,false]){
    fs.rmSync(guardSeen,{force:true});fs.rmSync(guardRelease,{force:true});fs.rmSync(backgroundDone,{force:true})
    fs.writeFileSync(requestFile,JSON.stringify({mode,target:switchFile,holdGuard:true,cancel,marker:'M2_BACKGROUND_PRIVATE'}))
    await invoke('m2-background') // ACK precedes this timer-triggered operation and its later guard.
    await until(()=>fs.existsSync(guardSeen),'background guard after host command ACK')
    assert.equal(backend.native.sessionFile(id),actual.file)
    for(let n=0;n<3;n++){
     assert.equal((await backend.writes.checkHealth(id)).status,'healthy','live pending guard is not an unresponsive RPC')
     await assert.rejects(backend.writes.open(workspace,actual.file),/changing|ownership|confirmed/)
     if(kind==='standard'){await denied(connection.invoke('session:open',[{cwd:workspace,sessionPath:actual.file}]),'invalid-request');assert.equal((await ok(connection.invoke('agent:history-list',[{cwd:workspace}]))).some(row=>row.reference.locator===switchFile),false)}
     await wait(60)
    }
    assert.equal(fs.existsSync(backgroundDone),false,'old state/ACK/timer must not infer completion')
    fs.writeFileSync(guardRelease,'release');await until(()=>fs.existsSync(backgroundDone),'genuine background terminal')
    if(cancel){assert.equal(JSON.parse(fs.readFileSync(backgroundDone)).cancelled,true);await usable('background-cancel')}
    else{assert.equal(JSON.parse(fs.readFileSync(backgroundDone)).cancelled,false);await until(()=>!backend.native.fileOwnership(backend.native.sessionFile(id)).uncertainIds.includes(id),'background success automatic context publication');if(mode==='switch')assert.equal(backend.native.sessionFile(id),switchFile);else assert.notEqual(backend.native.sessionFile(id),actual.file);await usable('background-success',backend.native.sessionFile(id))}
    pass(kind+' '+mode+': delayed background '+(cancel?'cancel':'success')+' uses real terminal, not ACK/old-state timeout')
   }
   const native=backend.native
   async function assertFenced(label){
    const epoch=native.fileOwners.get(id),runtime=backend.native.backendRuntime(id),published=epoch.publishedReset
    assert.ok(epoch.transitions.size>0,label+' has live native operation');assert.equal(epoch.boundary,true)
    await assert.rejects(backend.native.getState(id),/ownership|changing/)
    await assert.rejects(backend.writes.recover(id),/ownership|changing/);assert.equal(backend.native.backendRuntime(id),runtime);assert.equal(runtime.hasExited,false)
    assert.equal((await backend.writes.checkHealth(id)).status,'healthy');await wait(60);assert.equal(epoch.publishedReset,published);assert.equal(epoch.boundary,true);assert.ok(epoch.transitions.size>0)
    if(kind==='standard'){assert.equal((await local('agent:snapshot',target)).ok,false);assert.equal((await ok(connection.invoke('agent:history-list',[{cwd:workspace}]))).some(row=>row.reference.locator===backend.native.sessionFile(id)),false)}
   }
   for(const phase of ['late-start','concurrent','nested']){
    for(const f of [observedFile,releaseFile,guardSeen,guardRelease,peerDone])fs.rmSync(f,{force:true})
    const previous=backend.native.sessionFile(id),epoch=native.fileOwners.get(id),published=epoch.publishedReset
    fs.writeFileSync(requestFile,JSON.stringify({mode,target:previous,peerTarget:publicFile,holdLateStart:phase==='late-start',holdGuard:phase==='concurrent',nestedConflict:phase==='nested'}))
    const pending=invoke(phase==='concurrent'?'m2-concurrent':'m2-'+mode);let failure;pending.catch(e=>{failure=e})
    await until(()=>failure||fs.existsSync(phase==='late-start'?observedFile:peerDone),phase+' native window');if(failure)throw failure
    if(phase==='late-start'){assert.equal(JSON.parse(fs.readFileSync(observedFile)).phase,'settings-after-ready');assert.ok(epoch.reset>published);assert.equal(epoch.publishedReset,published)}
    else{assert.equal(JSON.parse(fs.readFileSync(peerDone)).cancelled,true);assert.equal(epoch.transitions.size,1);assert.equal(epoch.switching,true);if(mode==='switch')assert.equal(epoch.target,previous);assert.equal(native.fileOwners.competing('not-owner',publicFile),other.sessionId,'rejected peer must not steal a claim')}
    await assertFenced(phase)
    fs.writeFileSync(releaseFile,'release');fs.writeFileSync(guardRelease,'release');await pending
    await until(()=>!backend.native.fileOwnership(backend.native.sessionFile(id)).uncertainIds.includes(id),phase+' final terminal calibration')
    await usable(phase,backend.native.sessionFile(id));pass(kind+' '+mode+' '+phase+': active transition cannot observe/publish/recover or lose its outer claim')
   }
   assert.ok((await ok(connection.invoke('agent:history-list',[{cwd:workspace}]))).some(row=>row.reference.locator===seed.file),'completed fences must not permanently hide closed historical files')
   if(kind==='standard'){await ok(connection.invoke('agent:close',[otherTarget]));await ok(local('agent:close',target))}
   else{await backend.writes.close(other.sessionId);await backend.writes.close(id)}
   await until(()=>backend.native.size===0,'all actual writers closed and drained')
   fs.rmSync(requestFile,{force:true})
  }
  // M3 A public-management successor checks, in addition to the original 54 native fence cases.
  for(const file of [requestFile,observedFile,releaseFile,seedFile,guardSeen,guardRelease,backgroundDone,peerDone])fs.rmSync(file,{force:true})
  const managed=await ok(local('agent:open',{agentBackendId:'pi',profileId:'default',cwd:workspace})),managedTarget={sessionId:managed.sessionId,generation:managed.generation}
  await ok(local('agent:subscribe',managedTarget));await ok(local('agent:snapshot',managedTarget))
  const originalRuntime=backend.native.backendRuntime(managed.sessionId),unsaved=backend.native.sessionFile(managed.sessionId)
  if(unsaved)fs.rmSync(unsaved,{force:true}) // Owned sandbox only: exercise the missing-history admission, never user history.
  await ok(local('agent:automation',{target:managedTarget,enabled:true}))
  const rejected=await local('agent:recover',managedTarget);assert.equal(rejected.ok,false)
  assert.equal(backend.manager.sessionMode(managedTarget),'active');assert.equal(backend.native.backendRuntime(managed.sessionId),originalRuntime);assert.equal(originalRuntime.hasExited,false)
  await ok(local('agent:automation',{target:managedTarget,enabled:false}));await ok(local('agent:snapshot',managedTarget))
  pass('standard public recovery admission: missing history leaves the live owner controllable, no replacement or false failed mode')
  const commands=await ok(local('agent:commands',managedTarget)),seedCommand=commands.find(command=>command.label==='/m2-seed');assert.ok(seedCommand)
  await ok(local('agent:command-invoke',{target:managedTarget,commandId:seedCommand.id,argumentsText:''}))
  await until(()=>fs.existsSync(seedFile)&&!backend.native.fileOwnership(backend.native.sessionFile(managed.sessionId)).uncertainIds.includes(managed.sessionId),'public recovery seeded native owner')
  await ok(local('agent:rename',{target:managedTarget,name:'M3 live reviewed title'}))
  assert.equal(backend.manager.currentSessionSnapshot(managed.sessionId).state.displayName,'M3 live reviewed title','live rename must publish active state without relying on native unsolicited events')
  const currentReference=backend.manager.sessionBinding(managedTarget).identity.reference;assert.ok(currentReference)
  await backend.catalog.rename(currentReference,'M3 history reviewed title')
  assert.equal(backend.manager.currentSessionSnapshot(managed.sessionId).state.displayName,'M3 history reviewed title','history rename must refresh live projection too')
  // Delay only the host-owned termination boundary, not SDK code or the selected install.
  let releaseTermination,terminationEntered=false
  const releaseTerminationPromise=new Promise(resolve=>{releaseTermination=resolve;releaseManagedTermination=resolve})
  const terminateOriginal=originalRuntime.terminate.bind(originalRuntime)
  originalRuntime.terminate=async()=>{terminationEntered=true;await releaseTerminationPromise;return terminateOriginal()}
  const departed=local('agent:recover',managedTarget);await until(()=>terminationEntered,'public recovery entered termination')
  windows[0].close();app.emit('activate')
  const secondWindow=windows.at(-1);assert.notEqual(secondWindow,windows[0]);assert.equal(secondWindow.dead,false)
  const secondCaller={sender:secondWindow.webContents,senderFrame:secondWindow.webContents.mainFrame},localB=(channel,...args)=>handlers.get(channel)(secondCaller,...args)
  const joined=localB('agent:recover',managedTarget);releaseTermination()
  const next=await ok(joined),nextTarget={sessionId:next.sessionId,generation:next.generation}
  const departedResult=await departed;assert.equal(departedResult.ok,false);assert.equal(departedResult.error.code,'delivery-uncertain')
  assert.ok(next.generation>managed.generation);assert.equal(next.sessionId,managed.sessionId);assert.equal(originalRuntime.hasExited,true);assert.notEqual(backend.native.backendRuntime(next.sessionId),originalRuntime);assert.equal(backend.native.size,1)
  const replacement=await ok(localB('agent:snapshot',nextTarget));assert.ok(JSON.stringify(replacement.messages).includes('M2_SEED_PRIVATE'));assert.equal(replacement.automation.enabled,false);assert.equal(replacement.queue.paused,true)
  const health=await ok(localB('agent:check-health',nextTarget));assert.equal(health.mode,'active');assert.equal(health.transport.status,'healthy')
  assert.equal((await localB('agent:cancel',managedTarget)).error.code,'conflict');await denied(connection.invoke('session:get-state',[next.sessionId]),'invalid-request')
  // The remote connection never observed this replacement, so its old generation stays scoped out and the
  // new one is only reachable after an explicit list. Neither may be answered from a stale native ID.
  assert.equal((await connection.invoke('agent:snapshot',[nextTarget])).ok,false,'a generation the peer never learned must not be readable')
  const refreshed=await ok(connection.invoke('agent:list',[])),refreshedBinding=refreshed.find(binding=>binding.sessionId===managed.sessionId)
  assert.ok(refreshedBinding&&refreshedBinding.generation===next.generation,'v3 list must publish the replacement generation')
  assert.equal((await ok(connection.invoke('agent:snapshot',[nextTarget]))).identity.reference!==undefined,true,'v3 must read the replacement binding through its own target')
  await ok(localB('agent:close',nextTarget));await until(()=>backend.native.size===0,'public replacement closed and drained')
  pass('standard public recover/health/close with caller handoff: one actual replacement, new generation/history, YOLO off/queue paused and old/v2 targets rejected')
  assert.equal(modelCalls,0)
  const productionFiles=fs.readdirSync(path.join(outPath(),'main'),{recursive:true}).filter(file=>file.endsWith('.js')).map(file=>({file:'main/'+file,sha256:hash(path.join(outPath(),'main',file))}))
  fs.writeFileSync(path.join(report,'summary.json'),JSON.stringify({passed:true,nativeLauncher:pi,nativeVersion:spawnSync(pi,['--version'],{encoding:'utf8'}).stdout.trim(),modelCalls,results,productionFiles,scope:'actual production core/Pi/Noise-v3 with boundary-only Electron; standard+legacy new/switch/fork during/handled, standard reference open/pins/history-list over v3, retired legacy pins/layout writes refused, CLI-before-settings cancel, test-only teardown fault, delayed background cancel/success; not GUI/package/model quality acceptance'},null,2)+'\n')
  complete=true;console.log('Ownership matrix report:',path.relative(root,report));console.log('RESULT PASS',results.length,'actual Pi context/file-ownership checks; modelCalls=0')
 }finally{
  releaseManagedTermination?.();fs.writeFileSync(releaseFile,'release');fs.writeFileSync(guardRelease,'release');await client?.closeAll();await core?.dispose();if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
 }})().catch(error=>{console.error(error);fs.writeFileSync(path.join(report,'failure.json'),JSON.stringify({passed:false,results,modelCalls,error:'context-ownership-test-failed'},null,2));process.exitCode=1})
 function outPath(){return path.join(root,'out')}
}
