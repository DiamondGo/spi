// Real production Electron + real Pi + formal Agent/v3 successor of the original remote GUI smoke.
// Loopback by default. --live remains an explicit separately authorized Dev Tunnels exercise.
const assert=require('node:assert/strict'),fs=require('node:fs'),net=require('node:net'),os=require('node:os'),path=require('node:path')
const {execFileSync}=require('node:child_process'),H=require('./agent-smoke-helpers.cjs')
async function tcpProxy(targetPort){
  const sockets=new Set(),server=net.createServer(a=>{const b=net.connect(targetPort,'127.0.0.1');for(const s of [a,b]){sockets.add(s);s.on('error',()=>{});s.on('close',()=>{sockets.delete(s);a.destroy();b.destroy()})}a.pipe(b);b.pipe(a)})
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const drop=()=>{for(const s of sockets)s.destroy()}
  return{port:server.address().port,drop,close:()=>new Promise(r=>{drop();server.close(r)})}
}
function viaPort(code,port){const raw=JSON.parse(Buffer.from(code.slice(5),'base64url').toString());return{hostPort:raw.a.port,code:'spi1.'+Buffer.from(JSON.stringify({...raw,a:{...raw.a,port}})).toString('base64url')}}
async function deleteLiveTunnel(file){
  const saved=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')).tunnel:null;if(!saved?.tunnelId)return false
  const {TunnelManagementHttpClient,ManagementApiVersions}=require('@microsoft/dev-tunnels-management')
  const token=execFileSync('gh',['auth','token','--hostname','github.com'],{encoding:'utf8',env:{...process.env,GH_PROMPT_DISABLED:'1'}}).trim()
  const api=new TunnelManagementHttpClient({name:'spi-smoke',version:'0'},ManagementApiVersions.Version20230927preview,async()=>'github '+token),id={tunnelId:saved.tunnelId,clusterId:saved.clusterId}
  const deleted=await api.deleteTunnel(id);try{await api.getTunnel(id);return false}catch(e){if(e?.response?.status!==404)throw e}return deleted
}
module.exports=async function({app:host,launch,stop,waitFor,pass,fill,artifacts,profile,workspace,connectPage,launchOptions}){
  const live=process.argv.includes('--live'),relayMs=live?120000:30000,heaps={}
  let client,remote,observer,viewer,proxy,liveCleaned=false
  const shot=async(page,name)=>{const s=await page.send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(artifacts,name+'.png'),Buffer.from(s.data,'base64'))}
  const step=async name=>{for(const [n,p] of [['host',host],['client',client],['remote',remote]])if(p?.eval){const mb=await p.eval('Math.round(performance.memory.usedJSHeapSize/1048576)');(heaps[n]??=[]).push([name,mb]);assert.ok(mb<512,n+' heap exceeds bound')}pass(name)}
  const openSettings=async page=>{await page.eval(`document.querySelector('.app-settings-button').click()`);await waitFor(()=>page.eval(`!!document.querySelector('[data-action="remote-settings"]')`),'settings opened');await page.eval(`document.querySelector('[data-action="remote-settings"]').click()`);await waitFor(()=>page.eval(`!!document.querySelector('.remote-settings')`),'remote settings opened')}
  const closeSettings=async page=>{await page.eval(`document.querySelector('.settings-close').click()`);await waitFor(()=>page.eval(`!document.querySelector('.app-settings-dialog')`),'settings closed')}
  const pages=async instance=>{try{return await(await fetch(instance.origin+'/json/list')).json()}catch{return[]}}
  const remotePage=async instance=>{const t=await waitFor(async()=>(await pages(instance)).find(t=>t.type==='page'&&t.id!==instance.targetId),'remote renderer',relayMs);const p=await connectPage(t);await waitFor(()=>p.eval(`!!document.querySelector('.app-root[data-host-kind="remote"]')`),'formal remote App');return p}
  const newClient=async name=>{const dir=path.join(artifacts,name);fs.mkdirSync(dir);const config=JSON.parse(fs.readFileSync(path.join(profile,'spi-config.json')));fs.writeFileSync(path.join(dir,'spi-config.json'),JSON.stringify({...config,layout:{viewMode:'dir',selectedDir:workspace,sessions:[]}}));fs.copyFileSync(path.join(profile,'spi-settings.json'),path.join(dir,'spi-settings.json'));return launch({...launchOptions,profile:dir,waitForSession:false})}
  const controlledFailure=async(page,expression)=>{const r=await page.eval(`Promise.resolve().then(()=>(${expression})).then(value=>({value}),()=>({rejected:true}))`);assert.ok(r.rejected||r.value?.ok===false,'forbidden call must not return host data: '+expression);return r}
  const stateFile=path.join(profile,'spi-remote-host.json')
  try{
    const status=await host.eval('window.spi.getRemoteStatus()');assert.equal(status.relay,live?'devtunnels':'loopback');assert.equal(status.host.enabled,false)
    await openSettings(host);await host.eval(`document.querySelector('[data-setting="remoteHost"]').click()`)
    await waitFor(()=>host.eval(`document.querySelector('[data-remote-host-state="online"]')!==null`),'host online',relayMs)
    assert.equal(await host.eval(`document.querySelector('[data-setting="remotePairingHours"]').value`),'1')
    const hours=async v=>host.eval(`(()=>{const e=document.querySelector('[data-setting="remotePairingHours"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(v)});e.dispatchEvent(new Event('input',{bubbles:true}))})()`)
    await hours('1441');assert.equal(await host.eval(`document.querySelector('[data-action="create-pairing-code"]').disabled`),true)
    await hours('1440');assert.equal(await host.eval(`document.querySelector('[data-action="create-pairing-code"]').disabled`),false)
    const generatedAt=Date.now();await host.eval(`document.querySelector('[data-action="create-pairing-code"]').click()`)
    const original=await waitFor(()=>host.eval(`document.querySelector('[data-remote-pairing-code]')?.textContent`),'pairing code')
    const expires=JSON.parse(Buffer.from(original.slice(5),'base64url').toString()).x;assert.ok(expires>=generatedAt+60*24*3600000&&expires<=Date.now()+60*24*3600000)
    await closeSettings(host);await openSettings(host)
    await waitFor(()=>host.eval(`!!document.querySelector('[data-remote-pairing-code]')`),'pending code recovered')
    assert.equal(await host.eval(`document.querySelector('[data-remote-pairing-code]').textContent`),original)
    assert.equal(await host.eval(`!!document.querySelector('[data-action="create-pairing-code"]')`),false,'pending code cannot be silently replaced')
    await shot(host,'remote-host-settings');await step('host settings validate 1–1440 hour pairing lifetime, retain the same pending code and prevent replacement')
    let code=original;if(!live){proxy=await tcpProxy(viaPort(code,1).hostPort);code=viaPort(code,proxy.port).code}
    client=await newClient('profile-client');await openSettings(client)
    await client.eval(`(()=>{const e=document.querySelector('[data-setting="remotePairCode"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(code)});e.dispatchEvent(new Event('input',{bubbles:true}))})()`)
    await client.eval(`document.querySelector('[data-action="pair-and-open"]').click()`);remote=await remotePage(client)
    await waitFor(()=>remote.eval(`window.spi.getRemoteWindow().then(r=>r.state==='connected'&&r.access==='control')`),'v3 controller ready',relayMs)
    assert.equal((await remote.eval('window.spi.getRemoteWindow()')).hostName,os.hostname().trim().slice(0,64))
    assert.equal(await client.eval('window.spi.getRemoteWindow()'),null);assert.equal(await host.eval('window.spi.getRemoteWindow()'),null)
    await waitFor(()=>host.eval(`!!document.querySelector('[data-remote-connected="1"]')`),'host badge')
    await waitFor(()=>host.eval(`!document.querySelector('[data-remote-pairing-code]')`),'used code cleared')
    await controlledFailure(remote,'window.spi.getPairingCode()');await controlledFailure(remote,`window.spi.pairRemoteHost('x')`)
    await closeSettings(host);await closeSettings(client)
    await step('pair-and-open uses formal production v3; local windows stay local and remote cannot read pairing secrets or manage access')
    await waitFor(()=>remote.eval(`window.spi.agentState.get().then(r=>r.ok&&r.value.phase==='ready')`),'remote bootstrap ready')
    // The remote window's own renderer autosaves with the same owner; it can take the lease or bump the version
    // between these calls, which correctly rejects this save. Retry from a fresh read rather than racing it.
    await waitFor(async()=>{
      const view=await H.call(remote,'agentState','get'),lease=await H.call(remote,'agentState','acquireAutosave',{version:view.version})
      if(lease.status!=='granted')return false
      return (await H.call(remote,'agentState','saveLayout',{lease:lease.lease,version:lease.version,layout:{...view.layout,viewMode:'dir',selectedDir:workspace,sessions:[]}})).status==='saved'
    },'remote layout saved through a fresh autosave lease')
    await remote.send('Page.reload');await waitFor(async()=>{try{return await remote.eval(`!!document.querySelector('.btn-new:not(:disabled)')`)}catch{return false}},'remote directory layout restored',30000)
    await remote.eval(`document.querySelector('.btn-new').click()`);await waitFor(()=>remote.eval(`!!document.querySelector(${JSON.stringify(H.liveTabs)})&&!!document.querySelector('.input-bar textarea')`),'GUI opens a real remote Pi')
    await remote.eval(`window.__remoteEvents=[];window.__remoteStates=[];window.__terminalEvents=[];window.spi.agent.onEvent(e=>window.__remoteEvents.push(e));window.spi.agentTerminal.onEvent(e=>window.__terminalEvents.push(e));window.spi.onRemoteWindowChanged(s=>window.__remoteStates.push(s))`)
    const sessionId=await remote.eval(`document.querySelector('.session-tab.active').dataset.sessionId`),target=await H.target(remote,sessionId)
    assert.ok((await H.agent(host,'list')).some(b=>b.sessionId===sessionId));await H.selectModel(remote,sessionId)
    const prompt=async marker=>{const before=await remote.eval(`window.__remoteEvents.filter(e=>e.sessionId===${JSON.stringify(sessionId)}&&e.change.type==='state'&&e.change.state.task?.status==='settled').length`);await fill(remote,JSON.stringify({tool:'bash',input:{command:'printf '+marker}}));await waitFor(()=>remote.eval(`!!document.querySelector('.btn-send:not(:disabled)')`),'remote send enabled');await remote.eval(`document.querySelector('.btn-send').click()`);await waitFor(()=>remote.eval(`window.__remoteEvents.filter(e=>e.sessionId===${JSON.stringify(sessionId)}&&e.change.type==='state'&&e.change.state.task?.status==='settled').length>${before}&&document.querySelector('.chat-messages')?.textContent.includes(${JSON.stringify(marker)})`),'real remote Pi task settled',60000)}
    await prompt('SPI_REMOTE_OUTPUT')
    await waitFor(async()=>(await H.layout(remote)).sessions?.some(s=>s.reference),'GUI autosaves durable remote reference')
    await remote.send('Page.reload');await waitFor(async()=>{try{return await remote.eval(`document.querySelector('.session-tab.active')?.dataset.sessionId===${JSON.stringify(sessionId)}`)}catch{return false}},'new-format layout restores the same host binding',30000)
    await remote.eval(`window.__remoteEvents=[];window.__remoteStates=[];window.__terminalEvents=[];window.spi.agent.onEvent(e=>window.__remoteEvents.push(e));window.spi.agentTerminal.onEvent(e=>window.__terminalEvents.push(e));window.spi.onRemoteWindowChanged(s=>window.__remoteStates.push(s))`)
    await shot(remote,'remote-window-chat');await step('real remote GUI sends through Agent/v3, autosaves a durable reference and reload reuses the same host binding')
    // Standard v3 may list/subscribe a local-created Agent owner; every old native/Pi RPC remains denied.
    const local=await H.agent(host,'open',{agentBackendId:'pi',profileId:'default',cwd:workspace}),localTarget={sessionId:local.sessionId,generation:local.generation}
    try{
      assert.ok((await H.agent(remote,'list')).some(b=>b.sessionId===local.sessionId));await H.agent(remote,'subscribe',localTarget);await H.agent(remote,'snapshot',localTarget)
      const retiredMethods=['listLiveSessions','getYoloState','getState','getMessages','sendPrompt','abortSession','closeSession','openSession','saveLayout']
      for(const method of retiredMethods)assert.equal(await remote.eval(`typeof window.spi[${JSON.stringify(method)}]`),'undefined',method)
      const bad=await remote.eval(`window.spi.agent.submit({target:{sessionId:${JSON.stringify(local.sessionId)},generation:${local.generation+999}},message:{clientId:'stale-v3',text:'SPI_FORBIDDEN_NATIVE'}})`);assert.equal(bad.ok,false)
      const snap=await H.agent(host,'snapshot',localTarget);assert.ok(!JSON.stringify(snap.messages).includes('SPI_FORBIDDEN_NATIVE'))
      await step('controlling v3 can read and subscribe to local-created sessions; old preload methods are absent and the host rejects stale Agent targets')
    }finally{await H.agent(host,'close',localTarget)}
    await remote.eval(`document.querySelector('.terminal-toggle').click()`);await waitFor(()=>remote.eval(`!!document.querySelector('.terminal-panel:not([hidden]) .xterm-helper-textarea')`),'remote xterm initialized')
    let terminal=await H.terminal(remote,'get',sessionId);assert.ok(terminal?.attachmentToken)
    const typeInTerminal=async marker=>{await remote.send('Page.bringToFront');const info=await H.terminal(remote,'get',sessionId);await H.terminalWrite(remote,info,`printf '${marker}_%s\\n' OK\r`);await waitFor(()=>remote.eval(`document.querySelector('.terminal-panel:not([hidden]) .xterm-screen')?.textContent.includes(${JSON.stringify(marker+'_OK')})`),'remote terminal '+marker)}
    await typeInTerminal('SPI_REMOTE_TERM');const hostTerminal=await host.eval(`window.spi.agentTerminal.get({target:${JSON.stringify(target)}})`);assert.ok(hostTerminal.ok?hostTerminal.value===null:hostTerminal.error.code==='conflict')
    await step('remote Agent terminal runs a real host PTY with generation/attachment token and renders xterm; host window cannot access its terminal')
    const writersBeforeViewer=(await H.agent(host,'list')).length
    observer=await newClient('profile-observer');const observerCode=await host.eval('window.spi.createPairingCode().then(r=>r.code)');await observer.eval(`window.spi.pairRemoteHost(${JSON.stringify(observerCode)}).then(r=>window.spi.connectRemoteHost(r.id))`);viewer=await remotePage(observer)
    await waitFor(()=>viewer.eval(`document.querySelector('.app-root')?.dataset.readOnly==='true'`),'viewer read-only App')
    assert.equal((await viewer.eval('window.spi.getRemoteWindow()')).access,'read-only')
    await viewer.eval(`window.__viewerTerminal=[];window.spi.agentTerminal.onEvent(e=>window.__viewerTerminal.push(e))`)
    await waitFor(()=>viewer.eval(`!!document.querySelector('.session-tab[data-session-id="${sessionId}"]')`),'viewer lists existing binding')
    await viewer.eval(`document.querySelector('.session-tab[data-session-id="${sessionId}"]').click()`)
    await waitFor(()=>viewer.eval(`document.querySelector('.chat-messages')?.textContent.includes('SPI_REMOTE_OUTPUT')`),'viewer attaches existing real history without opening')
    assert.equal((await H.agent(host,'list')).length,writersBeforeViewer,'viewer attach must create zero writers')
    assert.equal(await viewer.eval(`!!document.querySelector('.input-bar textarea')`),false)
    for(const expression of [`window.spi.agent.submit({target:${JSON.stringify(target)},message:{clientId:'viewer-denied',text:'SPI_VIEWER_MUST_NOT_RUN'}})`,`window.spi.agent.compact({target:${JSON.stringify(target)}})`,`window.spi.agentTerminal.open({target:${JSON.stringify(target)},cols:80,rows:24})`])await controlledFailure(viewer,expression)
    await prompt('SPI_VIEWER_LIVE_OUTPUT');await waitFor(()=>viewer.eval(`document.querySelector('.chat-messages')?.textContent.includes('SPI_VIEWER_LIVE_OUTPUT')`),'viewer live stream')
    await typeInTerminal('SPI_CONTROL_PRIVATE');assert.equal(await viewer.eval(`window.__viewerTerminal.length`),0)
    await shot(viewer,'remote-read-only-viewer');await step('viewer receives history/live Agent output but cannot submit/compact/open terminal and receives zero controller terminal events')
    if(process.argv.includes('--cursor-remote'))await require('./cursor-remote-check.cjs')({host,controller:remote,viewer,workspace,waitFor,pass,restoreId:sessionId})
    // Close viewer remote window (keep its parent process), so the controller remains the reconnect claimant.
    assert.equal(viewer.errors.length,0,JSON.stringify(viewer.errors));await viewer.eval('window.close()').catch(()=>{});viewer.ws.close();viewer=null
    if(!live){proxy.drop();await waitFor(()=>remote.eval(`window.__remoteStates.some(s=>s.state!=='connected')`),'relay drop observed');await waitFor(()=>remote.eval(`window.__remoteStates.at(-1)?.state==='connected'&&window.__remoteStates.some(s=>s.state==='connected'&&s.resync===true)`),'v3 reconnect/resync',relayMs);await waitFor(()=>remote.eval(`!document.querySelector('[data-remote-banner]')`),'drop banner cleared');assert.equal((await H.terminal(remote,'get',sessionId)).terminalId,terminal.terminalId);await typeInTerminal('SPI_AFTER_DROP');await prompt('SPI_AFTER_DROP_OUTPUT');await step('loopback drop reconnects with read-only resync, retains the same terminal and never replays sends')}
    await host.eval('window.spi.setRemoteHostEnabled(false)');await waitFor(()=>remote.eval(`!!document.querySelector('[data-remote-banner]')`),'host-off banner',relayMs);await controlledFailure(remote,`window.spi.agent.snapshot(${JSON.stringify(target)})`);await shot(remote,'remote-window-disconnected')
    await host.eval('window.spi.setRemoteHostEnabled(true)');await waitFor(()=>remote.eval(`window.spi.getRemoteWindow().then(r=>r.state==='connected')`),'host enabled reconnect',relayMs);await waitFor(()=>remote.eval(`!document.querySelector('[data-remote-banner]')`),'host-on banner cleared');await waitFor(()=>remote.eval(`!document.querySelector('.terminal-panel')`),'host restart invalidates old terminal');await prompt('SPI_AFTER_RESTART_OUTPUT');await remote.eval(`document.querySelector('.terminal-toggle').click()`);await waitFor(async()=>{const t=await H.terminal(remote,'get',sessionId);return t&&t.terminalId!==terminal.terminalId},'new terminal after host restart');await step('remote access off fails calls fast; on reconnects the existing binding without reopening and requires a fresh terminal')
    if(live){const before=JSON.parse(fs.readFileSync(stateFile)).tunnel?.tunnelId;await host.eval('window.spi.setRemoteHostEnabled(false)');assert.equal(await deleteLiveTunnel(stateFile),true);await host.eval('window.spi.setRemoteHostEnabled(true)');await waitFor(()=>remote.eval(`window.spi.getRemoteWindow().then(r=>r.state==='connected')`),'recreated live tunnel',relayMs);assert.notEqual(JSON.parse(fs.readFileSync(stateFile)).tunnel?.tunnelId,before);await prompt('SPI_AFTER_RECREATE_OUTPUT');await step('deleted live tunnel is recreated and found by label')}
    await observer.eval('window.spi.getRemoteStatus().then(s=>window.spi.connectRemoteHost(s.hosts[0].id))');viewer=await remotePage(observer);await waitFor(()=>viewer.eval(`window.spi.getRemoteWindow().then(r=>r.access==='read-only')`),'observer waits for control')
    const device=(await host.eval('window.spi.getRemoteStatus()')).host.devices.find(d=>d.access==='control');assert.ok(device);await host.eval(`window.spi.revokeRemoteDevice(${JSON.stringify(device.id)})`)
    await waitFor(()=>remote.eval(`window.spi.getRemoteWindow().then(r=>r.reason==='revoked'&&r.state==='rejected')`),'controller revoked',relayMs);await waitFor(()=>viewer.eval(`window.spi.getRemoteWindow().then(r=>r.access==='control')`),'viewer promoted');await waitFor(()=>viewer.eval(`!!document.querySelector('.input-bar textarea')`),'promoted composer');await step('revocation permanently rejects the controller and promotes the existing viewer to control without creating another Pi')
    await shot(remote,'remote-window-revoked');assert.equal(viewer.errors.length,0,JSON.stringify(viewer.errors));await viewer.eval('window.close()').catch(()=>{});viewer.ws.close();viewer=null;await waitFor(()=>host.eval(`!document.querySelector('[data-remote-connected]')`),'host badge cleared')
    const remaining=(await host.eval('window.spi.getRemoteStatus()')).host.devices;assert.equal(remaining.length,1);assert.equal(remaining[0].connected,false)
    assert.equal(remote.errors.length,0,JSON.stringify(remote.errors));await remote.eval('window.close()').catch(()=>{});remote.ws.close();remote=null;await waitFor(async()=>(await pages(client)).filter(t=>t.type==='page').length===1,'remote window closed')
    assert.equal(client.exited,false);for(const p of [host,client,observer])assert.equal(p.errors.length,0,JSON.stringify(p.errors));await step('closing remote windows leaves local apps alive, one offline observer paired, no badge or renderer errors')
    await openSettings(host);await host.eval(`document.querySelector('[data-action="create-pairing-code"]').click()`);const pending=await waitFor(()=>host.eval(`document.querySelector('[data-remote-pairing-code]')?.textContent`),'new pending code');await closeSettings(host);await openSettings(host);await waitFor(()=>host.eval(`!!document.querySelector('[data-action="cancel-pairing-code"]')`),'cancel survives reopen');assert.equal(await host.eval(`document.querySelector('[data-remote-pairing-code]').textContent`),pending);await host.eval(`document.querySelector('[data-action="cancel-pairing-code"]').click()`);await waitFor(()=>host.eval(`!!document.querySelector('[data-action="create-pairing-code"]')`),'pending cancelled');assert.equal(await host.eval('window.spi.getPairingCode()'),null);await closeSettings(host);await step('unused pending pairing survives reopen and can be explicitly cancelled without replacing its code')
    if(live){await host.eval('window.spi.setRemoteHostEnabled(false)');assert.equal(await deleteLiveTunnel(stateFile),true);liveCleaned=true}
  }catch(e){
    fs.writeFileSync(path.join(artifacts,'remote-heaps.json'),JSON.stringify(heaps,null,2))
    for(const [n,p] of [['host',host],['client',client],['remote',remote],['viewer',viewer]])if(p?.eval){try{fs.writeFileSync(path.join(artifacts,'remote-failure-'+n+'.json'),JSON.stringify(await p.eval(`(async()=>({body:document.body.innerText,info:await window.spi.getRemoteWindow(),states:window.__remoteStates,terminalEvents:window.__terminalEvents?.slice(-12),events:window.__remoteEvents?.slice(-12)}))()`),null,2));await shot(p,'remote-failure-'+n)}catch{}}
    throw e
  }finally{
    if(viewer){assert.equal(viewer.errors.length,0,JSON.stringify(viewer.errors));viewer.ws?.close()}
    remote?.ws?.close();await stop(observer);await stop(client);await proxy?.close()
    if(live&&!liveCleaned){try{await host.eval('window.spi.setRemoteHostEnabled(false)');await deleteLiveTunnel(stateFile)}catch(e){console.error('Live tunnel cleanup failed',e.message)}}
  }
}
