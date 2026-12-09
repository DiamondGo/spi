// Real packaged GUI + real Pi, with no Node on the GUI's PATH; login shell supplies it.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
module.exports=async({app,workspace,waitFor,pass,hashes,before,artifacts,launch,stop,launchOptions})=>{
  const create=(page=app,reference)=>page.eval(`window.spi.agent.open(${JSON.stringify({agentBackendId:'pi',profileId:'default',cwd:workspace,reference})})`)
  const target=b=>({sessionId:b.sessionId,generation:b.generation})
  const snapshot=(b,page=app)=>page.eval(`window.spi.agent.snapshot(${JSON.stringify(target(b))})`)
  const unwrap=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.value}
  const close=async b=>unwrap(await app.eval(`window.spi.agent.close(${JSON.stringify(target(b))})`))
  const opened=unwrap(await create())
  assert.ok(opened.sessionId);assert.equal(unwrap(await snapshot(opened)).state.ready,true)
  pass('new standard session opens with no Node on desktop PATH; Pi launcher and login-selected Node are preserved')
  const prompt='Read the private fixture '+JSON.stringify({tool:'read',input:{path:path.join(workspace,'smoke.txt')}})
  const roundtrip=async (binding,clientId)=>{
    unwrap(await app.eval(`window.spi.agent.submit(${JSON.stringify({target:target(binding),message:{clientId,text:prompt}})})`))
    return waitFor(async()=>{
      const value=unwrap(await snapshot(binding))
      return value.identity.reference&&value.messages.some(m=>m.role==='assistant'&&m.blocks.some(b=>b.kind==='text'&&b.text.includes('SPI_FIXTURE_DONE')))&&value
    },'private loopback reply and durable reference: '+clientId)
  }
  const history=await roundtrip(opened,'sparse-path-roundtrip')
  assert.ok(history.messages.length>1)
  const reference=history.identity.reference
  pass('actual real-Pi read/model roundtrip succeeds without modifying Pi/model/auth configuration')
  await close(opened)
  const reopened=unwrap(await create(app,reference))
  assert.notEqual(reopened.sessionId,opened.sessionId)
  assert.ok(JSON.stringify(unwrap(await snapshot(reopened)).messages).includes('SPI_FIXTURE_DONE'))
  pass('saved history session reopens with its messages under the same sparse desktop environment')
  await close(reopened)
  const fresh=unwrap(await create())
  assert.notEqual(fresh.sessionId,opened.sessionId)
  assert.equal(unwrap(await snapshot(fresh)).messages.length,0)
  const freshHistory=await roundtrip(fresh,'sparse-path-fresh-history')
  assert.notEqual(freshHistory.identity.reference.locator,reference.locator)
  pass('a fresh session after close starts empty and persists to a different history reference')
  const standard=await app.eval(`(async()=>{
    const api=window.spi.agent,backends=await api.backends();if(!backends.ok)throw Error('Standard backend metadata unavailable');
    const opened=await api.open({agentBackendId:'pi',profileId:'default',cwd:${JSON.stringify(workspace)}});if(!opened.ok)throw Error('Standard open failed: '+opened.error.code);
    const target={sessionId:opened.value.sessionId,generation:opened.value.generation},events=[];const off=api.onEvent(e=>events.push(e));let closed=false;
    try{
      const subscription=await api.subscribe(target),snapshot=await api.snapshot(target),models=await api.models(target),usage=await api.contextUsage(target),automation=await api.setAutomation({target,enabled:true});
      if(!subscription.ok||!snapshot.ok||!models.ok||!usage.ok||!automation.ok)throw Error('Standard local IPC operation failed');
      const state=await api.snapshot(target);if(!state.ok)throw Error('Standard resync failed');
      const before=await api.list();
      const result=await api.close(target);closed=result.ok;const list=await api.list();
      return {backend:backends.value[0].agentBackendId,generation:opened.value.generation,ready:snapshot.value.state.ready,sync:snapshot.value.synchronization.status,automation:state.value.automation.effective,
        closed,hadBefore:before.ok&&before.value.some(b=>b.sessionId===target.sessionId),closedGone:list.ok&&!list.value.some(b=>b.sessionId===target.sessionId),events:events.map(e=>e.change.type),nativeLeak:JSON.stringify({snapshot,models}).includes('baseUrl')};
    }finally{off();if(!closed)await api.close(target)}
  })()`)
  assert.equal(standard.backend,'pi');assert.ok(standard.generation>0&&standard.ready&&standard.automation);assert.equal(standard.sync,'ready');assert.ok(standard.hadBefore&&standard.closed&&standard.closedGone,'standard open/close/list state: '+JSON.stringify(standard));assert.equal(standard.nativeLeak,false)
  assert.ok(standard.events.includes('automation')&&standard.events.includes('lifecycle'))
  pass('official Electron preload/core Agent API opens, subscribes, snapshots and closes one real Pi with sparse PATH; close removes only the target session, never the launch-drain one')
  const node=path.join(artifacts,'login-node-bin/node'),shell=path.join(artifacts,'login-shell')
  const originalShell=fs.readFileSync(shell)
  await app.eval(`document.querySelector('.app-settings-button').click()`)
  await waitFor(()=>app.eval(`!!document.querySelector('.node-settings')&&!document.querySelector('.node-settings').disabled`),'manual Node setting loaded')
  const input=async value=>{await app.eval(`(()=>{const e=document.querySelector('[data-setting="nodePath"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}))})()`);await waitFor(()=>app.eval(`!document.querySelector('[data-action="save-node"]').disabled`),'manual Node save enabled')}
  await input('/fixture/missing-node');await app.eval(`document.querySelector('[data-action="save-node"]').click()`)
  await waitFor(()=>app.eval(`document.querySelector('.node-settings .settings-error')?.textContent.includes('Configured Node.js')`),'invalid Node path feedback')
  assert.equal(await app.eval('window.spi.getNodePath()'),null)
  pass('Settings rejects invalid Node executables without overwriting the saved automatic choice')
  await input(node);await app.eval(`document.querySelector('[data-action="save-node"]').click()`)
  await waitFor(()=>app.eval(`window.spi.getNodePath().then(p=>p===${JSON.stringify(node)})`),'manual Node path saved')
  await app.eval(`document.querySelector('.settings-close').click()`)
  fs.writeFileSync(shell,'#!/bin/sh\nexit 1\n')
  const manual=unwrap(await create())
  assert.ok(manual.sessionId);assert.equal(unwrap(await snapshot(fresh)).state.ready,true)
  pass('manual Node starts new sessions when automatic/login-shell detection is unavailable; existing sessions stay alive')
  fs.unlinkSync(node)
  const failure=await create()
  assert.deepEqual(failure,{ok:false,error:{code:'unavailable'}},'removed saved Node must not fall back silently')
  assert.equal(unwrap(await snapshot(manual)).state.ready,true)
  fs.symlinkSync(process.execPath,node)
  assert.ok(unwrap(await create()).sessionId,'restoring the saved Node alone makes a fresh open succeed')
  pass('a removed saved Node fails explicitly, never silently falls back or kills an already-running session')
  let restarted
  try{
    await stop(app);restarted=await launch(launchOptions)
    assert.equal(await restarted.eval('window.spi.getNodePath()'),node)
    const saved=unwrap(await create(restarted,reference))
    assert.ok(unwrap(await snapshot(saved,restarted)).messages.length>1)
    pass('manual Node persists across app restart and saved history reopens even with login detection unavailable')
    fs.writeFileSync(shell,originalShell)
    await restarted.eval(`document.querySelector('.app-settings-button').click()`)
    await waitFor(()=>restarted.eval(`!!document.querySelector('.node-settings')&&!document.querySelector('.node-settings').disabled`),'persisted Node settings loaded')
    await restarted.eval(`document.querySelector('[data-action="auto-node"]').click()`)
    await waitFor(()=>restarted.eval(`window.spi.getNodePath().then(p=>p===null)`),'cleared manual Node')
    assert.ok(unwrap(await create(restarted)).sessionId)
    pass('Settings can clear the override and return new sessions to automatic login-shell detection')
  }finally{await stop(restarted);fs.writeFileSync(shell,originalShell)}
  assert.deepEqual(hashes(),before)
}
