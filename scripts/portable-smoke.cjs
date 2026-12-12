// Native probe + isolated packaged GUI, optionally with real Pi and a loopback-only model.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict'),{spawn,execFileSync}=require('node:child_process')
const http=require('node:http')
const binary=process.argv[2]||process.env.SPI_SMOKE_EXECUTABLE
if(!binary)throw Error('Usage: node scripts/portable-smoke.cjs /path/to/native/spi')
const loopback=process.argv.includes('--loopback-model')
const prompt='SPI_PACKAGED_MODEL_PROMPT', answer='SPI_PACKAGED_MODEL_REPLY', modelId='packaged-loopback'
if(loopback&&!process.env.SPI_TEST_PI_PATH)throw Error('Packaged loopback requires an explicit real Pi launcher')
const exe=path.resolve(binary),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'spi-portable-smoke-'))
const profile=path.join(tmp,'profile'),agent=path.join(tmp,'agent'),workspace=path.join(tmp,'workspace with spaces')
for(const d of [profile,agent,workspace])fs.mkdirSync(d)
const env={...process.env,HOME:tmp,USERPROFILE:tmp,XDG_CONFIG_HOME:path.join(tmp,'config'),XDG_DATA_HOME:path.join(tmp,'data'),XDG_CACHE_HOME:path.join(tmp,'cache'),PI_CODING_AGENT_DIR:agent,PI_OFFLINE:'1',PI_SKIP_VERSION_CHECK:'1',HISTFILE:path.join(tmp,'history'),SPI_TEST_LIFECYCLE:'1'};delete env.ELECTRON_RUN_AS_NODE
// A packaged build must ignore the dev-only relay override.
if(process.env.SPI_ASSERT_REMOTE_ACCESS==='1')env.SPI_TEST_REMOTE='loopback'
if(process.env.SPI_TEST_PI_PATH){
  fs.writeFileSync(path.join(profile,'spi-config.json'),JSON.stringify({piPath:process.env.SPI_TEST_PI_PATH,nodePath:process.execPath}))
  const fixture=path.join(agent,'packaged-context.mjs')
  fs.writeFileSync(fixture,`export default function(pi){pi.registerCommand('packaged-context-new',{handler:async(_a,ctx)=>{await ctx.newSession({setup:async sm=>{const now=Date.now();sm.appendMessage({role:'user',content:'PACKAGED_CONTEXT_SYNTHETIC',timestamp:now});sm.appendMessage({role:'assistant',content:[{type:'text',text:'PACKAGED_CONTEXT_SYNTHETIC'}],api:'openai-completions',provider:'fixture',model:'fixture',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:now+1})}})}})}`)
  fs.writeFileSync(path.join(agent,'settings.json'),JSON.stringify({extensions:[fixture],compaction:{enabled:false}}))
}
const probe=path.join(tmp,'native.cjs'),resources=process.platform==='darwin'?path.resolve(exe,'../../Resources'):path.join(path.dirname(exe),'resources')
fs.writeFileSync(probe,`const {createRequire}=require('node:module');const pty=createRequire(${JSON.stringify(path.join(resources,'app.asar/package.json'))})('node-pty');let output='';const p=pty.spawn(process.platform==='win32'?(process.env.ComSpec||'cmd.exe'):'/bin/sh',process.platform==='win32'?['/d','/c','echo SPI_NATIVE_OK']:['-c','printf SPI_NATIVE_OK'],{cwd:${JSON.stringify(workspace)},env:process.env,cols:80,rows:24});const timeout=setTimeout(()=>{p.kill();process.exitCode=1},10000);p.onData(d=>output+=d);p.onExit(e=>{clearTimeout(timeout);if(e.exitCode!==0||!output.includes('SPI_NATIVE_OK'))process.exitCode=1;else console.log('PASS packaged native PTY')});`)
function child(command,args,childEnv){const c=spawn(command,args,{env:childEnv,stdio:['ignore','pipe','pipe']});c.started=start(c.pid);c.log='';c.done=false;for(const s of[c.stdout,c.stderr])s.on('data',d=>{c.log=(c.log+d).slice(-200000)});c.once('exit',()=>c.done=true);c.once('error',e=>{c.done=true;c.log+=e.message});return c}
async function wait(fn,label,timeout=30000){const until=Date.now()+timeout;while(Date.now()<until){const r=await fn();if(r)return r;await new Promise(r=>setTimeout(r,100))}throw Error('Timed out: '+label)}
async function exit(c){await wait(()=>c.done,'owned child exit');assert.equal(c.exitCode,0,c.log)}
let app,ws,modelServer,modelCalls=0,validModelCalls=0
async function configureLoopback(){
  modelServer=http.createServer(async(req,res)=>{
    modelCalls++
    const fragments=[]
    try{
      for await(const fragment of req)fragments.push(fragment)
      const body=JSON.parse(Buffer.concat(fragments))
      const last=body.messages?.at(-1)
      assert.equal(req.method,'POST');assert.equal(req.url,'/v1/chat/completions')
      assert.equal(body.model,modelId);assert.equal(last?.role,'user');assert.ok(JSON.stringify(last.content).includes(prompt))
      validModelCalls++
      res.writeHead(200,{'Content-Type':'text/event-stream'})
      for(const [delta,finish_reason] of [[{role:'assistant',content:answer},null],[{},'stop']]){
        res.write('data: '+JSON.stringify({id:'packaged-response',object:'chat.completion.chunk',created:1,model:modelId,choices:[{index:0,delta,finish_reason}]})+'\n\n')
      }
      res.end('data: [DONE]\n\n')
    }catch{res.writeHead(400);res.end('{}')}
  })
  await new Promise((resolve,reject)=>{modelServer.once('error',reject);modelServer.listen(0,'127.0.0.1',resolve)})
  const provider={api:'openai-completions',baseUrl:`http://127.0.0.1:${modelServer.address().port}/v1`,apiKey:'local-fixture',models:[{id:modelId,name:'Packaged loopback',reasoning:false,input:['text'],contextWindow:32768,maxTokens:1024,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]}
  const extension=path.join(agent,'packaged-loopback.mjs'),settingsPath=path.join(agent,'settings.json')
  fs.writeFileSync(extension,`export default function(pi){pi.registerProvider(${JSON.stringify(modelId)},${JSON.stringify(provider)})}`)
  const settings=JSON.parse(fs.readFileSync(settingsPath))
  fs.writeFileSync(settingsPath,JSON.stringify({...settings,extensions:[...settings.extensions,extension],defaultProvider:modelId,defaultModel:modelId,enabledModels:[`${modelId}/${modelId}`]}))
}
function start(pid){try{if(process.platform==='darwin')return execFileSync('/bin/ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8'}).trim()||null;const s=fs.readFileSync('/proc/'+pid+'/stat','utf8');return s.slice(s.lastIndexOf(')')+2).split(' ')[19]}catch{return null}}
function descendants(pid){try{
  if(process.platform==='darwin'){
    const rows=execFileSync('/bin/ps',['-axo','pid=,ppid='],{encoding:'utf8'}).trim().split('\n').map(line=>line.trim().split(/\s+/).map(Number))
    const collect=parent=>rows.filter(row=>row[1]===parent).flatMap(row=>[row[0],...collect(row[0])]);return collect(pid)
  }
  return fs.readFileSync('/proc/'+pid+'/task/'+pid+'/children','utf8').trim().split(/\s+/).filter(Boolean).flatMap(p=>[+p,...descendants(+p)])
}catch{return[]}}
;(async()=>{
  if(loopback)await configureLoopback()
  const native=child(exe,[probe],{...env,ELECTRON_RUN_AS_NODE:'1'});try{await exit(native);console.log('PASS packaged native PTY')}finally{if(!native.done)native.kill('SIGKILL')}
  if(process.platform==='linux'&&process.env.SPI_TEST_VIRTUAL_DISPLAY!=='1')throw Error('Use scripts/with-display.cjs for isolated GUI tests')
  const headless=process.platform==='linux'?['--ozone-platform=x11','--disable-gpu']:[]
  const args=[...headless,'--user-data-dir='+profile,'--remote-debugging-port=0']
  console.log('CHECK launching isolated packaged GUI')
  app=child(exe,args,env)
  const endpoint=await wait(()=>{if(app.done)throw Error(app.log);return app.log.match(/DevTools listening on (ws:\/\/\S+)/)?.[1]},'GUI endpoint')
  console.log('CHECK packaged GUI debugger endpoint ready')
  const page=await wait(async()=>{try{const pages=await(await fetch('http://'+new URL(endpoint).host+'/json/list',{signal:AbortSignal.timeout(3000)})).json();return pages.find(p=>p.type==='page'&&p.webSocketDebuggerUrl)}catch{return false}},'GUI debugger page')
  console.log('CHECK packaged GUI debugger page ready')
  ws=new WebSocket(page.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Packaged GUI debugger WebSocket connection timed out')),15000)
    ws.onopen=()=>{clearTimeout(timer);resolve()};ws.onerror=()=>{clearTimeout(timer);reject(Error('Packaged GUI debugger WebSocket connection failed'))}
  })
  console.log('CHECK packaged GUI debugger attached')
  let seq=0;const pending=new Map()
  ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id){const p=pending.get(m.id);if(!p)return;pending.delete(m.id);m.error?p.reject(Error(m.error.message)):p.resolve(m.result)}}
  const send=(method,params)=>new Promise((resolve,reject)=>{const id=++seq,t=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout'))},15000);pending.set(id,{resolve:v=>{clearTimeout(t);resolve(v)},reject:e=>{clearTimeout(t);reject(e)}});ws.send(JSON.stringify({id,method,params}))})
  const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails){fs.writeFileSync(path.join(tmp,'renderer-exception.json'),JSON.stringify(r.exceptionDetails,null,2));throw Error('Renderer evaluation failed; see isolated renderer-exception.json')};return r.result.value}
  await wait(()=>evaluate('!!document.querySelector(".titlebar")'),'real packaged UI')
  console.log('PASS isolated packaged GUI')
  if(process.env.SPI_ASSERT_APP_ICON==='1'){
    const png=fs.readFileSync(path.join(resources,'icon.png')),reference=path.join(__dirname,'../build/icons/icon.png')
    assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a')
    assert.equal(png.readUInt32BE(16),512);assert.equal(png.readUInt32BE(20),512)
    if(fs.existsSync(reference))assert.deepEqual(png,fs.readFileSync(reference))
    assert.ok(await evaluate('!!document.querySelector(\'link[rel="icon"][type="image/svg+xml"]\')'))
    if(process.platform==='linux'){
      let nativeIcon=''
      try{await wait(()=>{
        try{
          const options={env,encoding:'utf8',maxBuffer:16*1024*1024,stdio:['ignore','pipe','pipe']}
          const tree=execFileSync('xwininfo',['-root','-tree'],options)
          nativeIcon='Owned browser PID: '+app.pid+'\n'+tree+'\n'
          for(const match of tree.matchAll(/^\s*(0x[0-9a-f]+)\s/gm)){
            const properties=execFileSync('xprop',['-id',match[1],'-f','_NET_WM_ICON','32c','_NET_WM_PID','_NET_WM_ICON'],options)
            nativeIcon+=properties.slice(0,400)+'\n'
            if(!properties.includes('= '+app.pid+'\n'))continue
            // The packaged PNG matches the generated artwork above; verify its native 512px representation.
            if(/_NET_WM_ICON\(CARDINAL\) = 512, 512,/.test(properties))return true
          }
          return false
        }catch(error){nativeIcon=String(error.stderr||error.message);return false}
      },'custom native window icon')}
      finally{fs.writeFileSync(path.join(tmp,'native-icon-query.txt'),nativeIcon.slice(0,2000))}
    }
    console.log('PASS packaged icon and SVG favicon'+(process.platform==='linux'?' and native window icon':''))
  }
  if(process.platform==='linux'&&process.env.SPI_ASSERT_RENDERER_SANDBOX==='1'){
    const sandboxed=descendants(app.pid).some(pid=>{
      try{
        if(!fs.readFileSync('/proc/'+pid+'/cmdline','utf8').includes('--type=renderer'))return false
        const status=fs.readFileSync('/proc/'+pid+'/status','utf8')
        return /^NoNewPrivs:\s+1$/m.test(status)&&/^Seccomp:\s+2$/m.test(status)
      }catch{return false}
    })
    assert.ok(sandboxed,'Chromium renderer must retain its own seccomp sandbox')
    console.log('PASS Chromium renderer seccomp sandbox is active')
  }
  if(process.env.SPI_ASSERT_REMOTE_ACCESS==='1'){
    const remote=await evaluate('window.spi.getRemoteStatus()')
    assert.equal(remote.relay,'devtunnels','packaged builds ignore SPI_TEST_REMOTE')
    assert.equal(remote.host.enabled,false);assert.equal(remote.host.state,'off');assert.deepEqual(remote.hosts,[])
    assert.ok(!fs.existsSync(path.join(profile,'spi-remote-identity.json')),'no remote identity is created before remote access is used')
    console.log('PASS packaged remote access loads the Dev Tunnels relay, starts off and ignores the test relay override')
  }
  if(process.env.SPI_TEST_PI_PATH){
    const permission=path.join(resources,'spi-permission-extension.mjs'),protocol=path.join(resources,'spi-pi-context-protocol.mjs');assert.ok(fs.existsSync(permission));assert.ok(fs.existsSync(protocol))
    const target=await evaluate(`(async()=>{const api=window.spi.agent,r=await api.open({agentBackendId:'pi',profileId:'default',cwd:${JSON.stringify(workspace)}});if(!r.ok)throw Error(r.error.code);window.packagedTarget={sessionId:r.value.sessionId,generation:r.value.generation};window.packagedEvents=[];window.packagedOff=api.onEvent(e=>window.packagedEvents.push(e));const s=await api.subscribe(window.packagedTarget);if(!s.ok)throw Error(s.error.code);return window.packagedTarget})()`)
    const command=await evaluate(`window.spi.agent.commands(window.packagedTarget).then(r=>{if(!r.ok)throw Error(r.error.code);return r.value.find(c=>c.label==='/packaged-context-new')})`);assert.ok(command)
    const receipt=await evaluate(`window.spi.agent.invokeCommand({target:window.packagedTarget,commandId:${JSON.stringify(command.id)},argumentsText:''})`);assert.equal(receipt.ok,true)
    await wait(()=>evaluate(`window.packagedEvents.some(e=>e.change.type==='snapshot'&&e.change.snapshot.identity.reference&&e.change.snapshot.messages.some(m=>m.blocks.some(b=>b.kind==='text'&&b.text.includes('PACKAGED_CONTEXT_SYNTHETIC'))))`),'packaged external protocol automatic context publication')
    const snapshot=await evaluate(`window.spi.agent.snapshot(window.packagedTarget)`);assert.equal(snapshot.ok,true);assert.equal(snapshot.value.synchronization.status,'ready')
    assert.equal(modelCalls,0)
    console.log('PASS actual packaged Core/preload + external .mjs resources starts real Pi and publishes native context replacement without a model task')
    if(loopback){
      const submitted=await evaluate(`window.spi.agent.submit({target:window.packagedTarget,message:{clientId:'packaged-loopback-1',text:${JSON.stringify(prompt)}}})`)
      assert.equal(submitted.ok,true,JSON.stringify(submitted))
      await wait(()=>evaluate(`window.spi.agent.snapshot(window.packagedTarget).then(r=>r.ok&&r.value.messages.some(m=>m.role==='assistant'&&m.blocks.some(b=>b.kind==='text'&&b.text===${JSON.stringify(answer)})))`),'packaged real Pi loopback response')
      assert.equal(modelCalls,1);assert.equal(validModelCalls,1)
      console.log('PASS installed packaged Core/preload completes exactly one real Pi loopback model request')
    }
    const closed=await evaluate(`window.spi.agent.close(window.packagedTarget).then(r=>{window.packagedOff();return r})`);assert.equal(closed.ok,true)
    fs.writeFileSync(path.join(tmp,'packaged-context.json'),JSON.stringify({passed:true,target,reference:snapshot.value.identity.reference,resources:{permission,protocol},pi:process.env.SPI_TEST_PI_PATH},null,2)+'\n')
  }
  const pi=await evaluate('window.spi.findPi()')
  if(pi){
    const second=child(exe,[...headless,'--user-data-dir='+profile,'--cwd='+workspace],env)
    try{await exit(second)}finally{if(!second.done)second.kill()}
    await wait(()=>evaluate(`(async()=>{const api=window.spi.agent,r=await api.list(),tab=document.querySelector('.session-tab.active');if(!r.ok||r.value.length!==1||!tab)return false;const b=r.value[0];if(b.sessionId!==tab.dataset.sessionId)return false;const s=await api.snapshot({sessionId:b.sessionId,generation:b.generation});return s.ok&&s.value.state.ready})()`),'forwarded directory and real pi handshake')
    const firstId=await evaluate('document.querySelector(".session-tab.active").dataset.sessionId')
    const third=child(exe,[...headless,'--user-data-dir='+profile,'--cwd='+workspace],env)
    try{await exit(third)}finally{if(!third.done)third.kill()}
    await wait(()=>evaluate('window.spi.getLaunchRequest().then(r=>r===null)'),'directory acknowledged')
    assert.equal(await evaluate('document.querySelectorAll(".session-tab").length'),1)
    assert.equal(await evaluate('document.querySelector(".session-tab.active").dataset.sessionId'),firstId)
    console.log('PASS second-instance cwd forwarding reuses one real pi/session')
    if(process.env.SPI_ASSERT_WORKSPACE_UI==='1'){
      const features=await evaluate(`({api:['submit','snapshot','editMessage','updateMessage','cancelMessage','setAutomation'].every(k=>typeof window.spi.agent[k]==='function'),legacy:typeof window.spi.getPermissions==='function',toggle:document.querySelectorAll('input[aria-label="YOLO"]').length,divider:!!document.querySelector('.sidebar-resizer[role="separator"]'),selectors:Array.from(document.querySelectorAll('.tb-details select'),select=>select.dataset.control)})`)
      assert.deepEqual(features,{api:true,legacy:false,toggle:1,divider:true,selectors:['model','backend','thinking']})
      const state=await evaluate(`(async()=>{const api=window.spi.agent,r=await api.list();if(!r.ok)throw Error(r.error.code);const b=r.value.find(b=>b.sessionId===${JSON.stringify(firstId)});return api.snapshot({sessionId:b.sessionId,generation:b.generation})})()`)
      assert.equal(state.ok,true);assert.ok(Array.isArray(state.value.queue.items))
      console.log('PASS packaged editable-outbox APIs, YOLO switch and resizable-sidebar UI (not legacy queue-only UI)')
    }
  }else if(process.env.CI){throw Error('CI requires Pi for native integration check')}
  else console.log('SKIP Pi directory forwarding: Pi not installed')
  await evaluate('window.spi.updateAppSettings({confirmOnExit:false})')
  // On macOS renderer window.close() destroys a window without the native
  // close event; an app with no windows intentionally remains in the Dock.
  // Exercise the real, confirmation-aware application quit path instead.
  if(process.platform==='darwin')assert.equal(await evaluate('typeof window.spi.quitApp'),'function')
  await evaluate('window.spi.quitApp ? window.spi.quitApp() : window.close()').catch(()=>{})
  await exit(app)
  console.log('RESULT PASS',tmp)
})().catch(e=>{if(app){
  if(process.platform==='darwin'&&!app.done){
    const sample=path.join(tmp,'startup-stack.txt')
    try{
      execFileSync('/usr/bin/sample',[String(app.pid),'1','-file',sample],{timeout:10000,stdio:'ignore'})
      const symbols=fs.readFileSync(sample,'utf8').split('\n').filter(line=>/SecKeychain|SecItem|OSCrypt|Keychain|SafeStorage|safe_storage|GetPassword|dispatch_sync|ElectronMain|uv_run/.test(line)).slice(0,30)
      console.error('Packaged startup diagnostic symbols:\n'+symbols.join('\n'))
    }catch{}
  }
  fs.writeFileSync(path.join(tmp,'failure.log'),app.log);const events=app.log.match(/\[sPi lifecycle\] (?:quit-committed|quit-dispatched|before-quit|window-all-closed|closed|close)\b/g)||[];console.error(events.slice(-20).join('\n'))}console.error(e.message);process.exitCode=1}).finally(()=>{
  modelServer?.closeAllConnections();modelServer?.close()
  ws?.close()
  if(app&&!app.done){
    if(['linux','darwin'].includes(process.platform)&&(!app.started||start(app.pid)!==app.started)){app.stdout.destroy();app.stderr.destroy();return}
    if(['linux','darwin'].includes(process.platform)){const own=descendants(app.pid).map(pid=>[pid,start(pid)]);for(const[pid,s]of own.reverse())if(s&&start(pid)===s)try{process.kill(pid,'SIGKILL')}catch{}}
    app.kill('SIGKILL')
    app.stdout.destroy(); app.stderr.destroy()
  }
})
