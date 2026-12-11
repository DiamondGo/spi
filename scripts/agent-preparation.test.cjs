// Prepared M3 A2 contracts; real manager/API/state with synthetic backend effects, never installed Pi/model.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const root = path.resolve(__dirname, '..'), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-preparation-')))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)
const { AgentManager } = load('src/main/agents/agentManager.ts')
const { FixtureAgentBackend } = load('scripts/fixtures/fixtureAgentBackend.ts')
const { AgentOperationError } = load('src/shared/agent/types.ts')
const { runAgentOperation, assertAgentOperation, agentCallerLease } = load('src/main/agents/agentOperationLease.ts')
const { registerAgentApi } = load('src/main/agents/agentApi.ts'), { ApiRegistry } = load('src/main/api/registry.ts')
const { AGENT_CHANNELS, AGENT_BINDING_REPLACED } = load('src/shared/agent/api.ts')
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
const tick = () => new Promise(r => setImmediate(r)), local = { kind: 'local' }, managers = []
let checks = 0, sequence = 0, completed = false
process.once('beforeExit', () => { if (!completed) { console.error('FAIL A2 completion marker missing'); process.exitCode = 1 } })
const check = async (name, run) => { await run(); checks++; console.log('PASS', name) }
const ref = locator => ({ agentBackendId: 'fixture-memory', profileId: 'test-profile', locator })
function host() {
  const manager = new AgentManager(), backend = new FixtureAgentBackend(), effects = { creates: 0, closes: 0, recoveries: 0, failRecovery: false, failSnapshot: false, native: false }, ports = {}
  managers.push(manager)
  for (const name of ['open','close','closeAndWait','shutdown','checkHealth','recover','legacyPrompt','deliver','stop','cancel','submitMessage','editPendingMessage','updatePendingMessage','finishEditingMessage','cancelPendingMessage','resumePendingMessages','renameSession','deleteHistory','suggestName','compact','answerInteraction','selectModel','setOption','setAutomationEnabled']) ports[name] = async () => {}
  backend.catalog = { list: async () => [], resolve: async r => ({ ...r, locator: r.locator.replace('alias', 'canonical') }) }
  backend.ownsSession = () => effects.native
  backend.ownedSessionIds = () => effects.native ? backend.sessions.filter(s => !s.disposed).map(s => s.identity.sessionId) : []
  const create = backend.createSession.bind(backend)
  const pair = async context => {
    effects.creates++; effects.native = true
    const session = await create(context)
    if (effects.failSnapshot) session.getSnapshot = async () => { throw new AgentOperationError('unavailable') }
    const management = {
      checkHealth: async () => ({ status: effects.native ? 'healthy' : 'exited' }),
      rename: async name => { assertAgentOperation(); effects.name = name },
      close: async () => { effects.closes++; effects.native = false; await session.dispose() },
      recover: async (next, committed) => {
        committed(); effects.recoveries++; await session.dispose()
        if (effects.failRecovery) throw new AgentOperationError('unavailable')
        return pair(next)
      }
    }
    return { session, management }
  }
  backend.createBinding = pair
  manager.registerBackend(backend, ports)
  return { manager, backend, effects, ports, pair, async open(id = 'synthetic-session', reference) {
    await manager.openSession({ identity: { agentBackendId: backend.agentBackendId, profileId: 'test-profile', sessionId: id, ...(reference ? { reference } : {}) }, cwd: '/synthetic/cwd' })
    return manager.listSessionBindings().find(b => b.sessionId === id)
  } }
}
;(async () => { try {
  await check('shared canonical open retains B when A expires; caller loss cannot dispose another waiter owner', async () => {
    const f = host(), entered = gate(), release = gate(); let aLive = true
    f.backend.createBinding = async context => { entered.resolve(); await release.promise; return f.pair(context) }
    const request = { agentBackendId: 'fixture-memory', profileId: 'test-profile', cwd: '/synthetic/cwd', reference: ref('urn:alias') }
    const a = f.manager.openOrAttach(request, () => 'open-' + ++sequence, agentCallerLease(() => { if (!aLive) throw Error('closed') })).then(() => null, error => error)
    await entered.promise
    const b = f.manager.openOrAttach({ ...request, reference: ref('urn:canonical') }, () => 'open-' + ++sequence, agentCallerLease(() => {}))
    await tick(); aLive = false; release.resolve()
    assert.ok(await a); const binding = await b
    assert.equal(f.effects.creates, 1); assert.equal(f.effects.closes, 0)
    assert.equal(f.manager.listSessionBindings()[0].sessionId, binding.sessionId)
    const again = await f.manager.openOrAttach(request, () => 'never', agentCallerLease(() => {}))
    assert.equal(again.sessionId, binding.sessionId); assert.equal(f.effects.creates, 1)
  })
  await check('same-reference owner lookup itself is single-flight across exclusive native reservations', async () => {
    const f=host(), entered=gate(), release=gate();let lookups=0,locked=false,aLive=true
    f.backend.ownerForReference=async()=>{if(locked)throw Error('exclusive reservation');locked=true;lookups++;entered.resolve();await release.promise;locked=false;return undefined}
    const request={agentBackendId:'fixture-memory',profileId:'test-profile',cwd:'/synthetic',reference:ref('urn:canonical')}
    const a=f.manager.openOrAttach(request,()=> 'lookup-'+ ++sequence,agentCallerLease(()=>{if(!aLive)throw Error('gone')})).catch(e=>e)
    await entered.promise
    const b=f.manager.openOrAttach(request,()=> 'lookup-'+ ++sequence,agentCallerLease(()=>{}))
    await tick();aLive=false;release.resolve();assert.ok((await a).code);assert.ok((await b).sessionId);assert.equal(lookups,1);assert.equal(f.effects.creates,1)
  })
  await check('cold saved-reference normalization belongs to backend explicit cwd authority', async()=>{
    const f=host();let remembered=false
    f.backend.resolveOpenReference=async(reference,cwd)=>{assert.equal(cwd,'/new-workspace');remembered=true;return{...reference,locator:'urn:canonical'}}
    f.backend.ownerForReference=async()=>{assert.ok(remembered);return undefined}
    const binding=await f.manager.openOrAttach({agentBackendId:'fixture-memory',profileId:'test-profile',cwd:'/new-workspace',reference:ref('urn:custom-root')},()=> 'cold-'+ ++sequence,agentCallerLease(()=>{}))
    assert.equal(binding.identity.reference.locator,'urn:canonical')
  })
  await check('all invalid waiters release only the flight-created unclaimed binding once', async () => {
    const f = host(), started = gate(), release = gate(); let alive = true
    f.backend.createBinding = async context => { started.resolve(); await release.promise; return f.pair(context) }
    const result = f.manager.openOrAttach({ agentBackendId: 'fixture-memory', profileId: 'test-profile', cwd: '/synthetic' }, () => 'orphan-' + ++sequence, agentCallerLease(() => { if (!alive) throw Error('gone') })).catch(error => error)
    await started.promise; alive = false; release.resolve(); assert.ok(await result)
    assert.equal(f.effects.creates, 1); assert.equal(f.effects.closes, 1); assert.equal(f.manager.listSessionBindings().length, 0)
  })
  await check('durable reference publication reuses a previously reference-less standard binding; Legacy owner is not adopted', async () => {
    const f = host(), binding = await f.open(), session = f.backend.sessions[0]
    session.identity.reference = ref('urn:canonical')
    session.emit({ type: 'identity', identity: session.identity })
    const reused = await f.manager.openOrAttach({ agentBackendId: 'fixture-memory', profileId: 'test-profile', cwd: '/elsewhere', reference: ref('urn:alias') }, () => 'never', agentCallerLease(() => {}))
    assert.equal(reused.sessionId, binding.sessionId); assert.equal(f.effects.creates, 1)
    f.backend.ownerForReference = async () => 'legacy-only'
    await assert.rejects(f.manager.openOrAttach({ agentBackendId: 'fixture-memory', profileId: 'test-profile', cwd: '/synthetic', reference: ref('urn:different') }, () => 'never', agentCallerLease(() => {})), e => e.code === 'conflict')
    assert.equal(f.effects.creates, 1)
  })
  await check('cached reference cannot bypass an uncertain backend file authority', async () => {
    const f=host(), binding=await f.open('authority',ref('urn:canonical'))
    f.backend.ownerForReference=async()=>{throw new AgentOperationError('unavailable')}
    await assert.rejects(f.manager.openOrAttach({agentBackendId:'fixture-memory',profileId:'test-profile',cwd:'/synthetic',reference:binding.identity.reference},()=> 'never',agentCallerLease(()=>{})),e=>e.code==='unavailable')
    assert.equal(f.effects.creates,1)
  })
  await check('close failure retains management without restoring execution and explicit close can retry', async () => {
    const f=host(), create=f.backend.createBinding;let calls=0
    f.backend.createBinding=async context=>{const pair=await create(context),close=pair.management.close;pair.management.close=async()=>{if(++calls===1)throw new AgentOperationError('unavailable');await close()};return pair}
    const binding=await f.open('close-failure')
    await assert.rejects(f.manager.closeSession(binding.sessionId));assert.equal(f.manager.sessionMode(binding),'recovery-failed')
    await assert.rejects(f.manager.withSession(binding,session=>session.submit({id:'no',text:'no',images:[]})))
    await f.manager.closeSession(binding.sessionId);assert.equal(calls,2);assert.equal(f.effects.native,false)
  })
  await check('recovery replaces generation atomically and notifies only old generation interests before cleanup', async () => {
    const f = host(), old = await f.open(), api = new ApiRegistry(), frames = [], live = new Set(['a', 'b'])
    const bridge = registerAgentApi({ api, manager: async () => f.manager, id: () => 'id-' + ++sequence, requireLocal: c => { if (!live.has(c.owner)) throw Error('closed') }, emitLocal: (c, channel, value) => frames.push({ owner: c.owner, channel, value }) })
    const caller = owner => ({ kind: 'local', owner, mainFrame: true })
    for (const id of ['a','b']) assert.equal((await api.invoke(AGENT_CHANNELS.subscribe, caller(id), [{ sessionId: old.sessionId, generation: old.generation }])).ok, true)
    const result = await api.invoke(AGENT_CHANNELS.recover, caller('a'), [{ sessionId: old.sessionId, generation: old.generation }])
    assert.equal(result.ok, true); const next = result.value
    assert.ok(next.generation > old.generation); assert.equal(next.sessionId, old.sessionId)
    const replacements = frames.filter(frame => frame.channel === AGENT_BINDING_REPLACED)
    assert.deepEqual(replacements.map(frame => frame.owner), ['a','b'])
    assert.ok(replacements.every(frame => frame.value.oldGeneration === old.generation && frame.value.binding.generation === next.generation))
    const count = frames.length; f.backend.sessions.at(-1).replaceMessage({ id:'after', role:'assistant',complete:true,blocks:[] })
    assert.equal(frames.length, count, 'new content must not flow along old subscription')
    assert.throws(() => f.manager.sessionBinding({ sessionId: old.sessionId, generation: old.generation }), e => e.code === 'conflict')
    bridge.close()
  })
  await check('uncommitted recovery admission rejection preserves live state, automation, terminal and operation access',async()=>{
    const f=host(),create=f.backend.createBinding;let before=0
    f.backend.createBinding=async ctx=>{const pair=await create(ctx);pair.management.recover=async()=>{throw new AgentOperationError('unavailable')};return pair}
    const target=await f.open('admission');f.manager.onBeforeRecovery(()=>before++)
    const old=f.manager.currentSessionSnapshot(target.sessionId)
    await assert.rejects(f.manager.recover(target));assert.equal(f.manager.sessionMode(target),'active');assert.equal(before,0)
    assert.deepEqual(f.manager.currentSessionSnapshot(target.sessionId),old)
    await f.manager.withSession(target,()=>{});assert.equal(f.effects.creates,1);assert.equal(f.effects.native,true)
  })
  await check('shared recovery survives caller A loss and completes host-owned after commit even if all waiters leave',async()=>{
    const f=host(),create=f.backend.createBinding,before=gate(),after=gate();let aLive=true,bLive=true,commitSeen=false
    f.backend.createBinding=async ctx=>{const pair=await create(ctx);pair.management.recover=async(next,commit)=>{await before.promise;assertAgentOperation();commit();commitSeen=true;await pair.session.dispose();await after.promise;assertAgentOperation();return f.pair(next)};return pair}
    const target=await f.open('shared-recovery'),a=f.manager.recover(target,agentCallerLease(()=>{if(!aLive)throw Error('gone')})),b=f.manager.recover(target,agentCallerLease(()=>{if(!bLive)throw Error('gone')}))
    assert.strictEqual(a,b);aLive=false;before.resolve();await tick();assert.equal(commitSeen,true);bLive=false;after.resolve()
    const binding=await b;assert.ok(binding.generation>target.generation);assert.equal(f.manager.sessionMode(binding),'active');assert.equal(f.effects.creates,2)
  })
  await check('coalesced snapshot capture has no first-caller lease and cannot invalidate a healthy owner when A leaves',async()=>{
    const f=host(),target=await f.open('shared-read'),release=gate(),session=f.backend.sessions[0],read=session.getSnapshot.bind(session);let aLive=true,reads=0
    session.getSnapshot=async()=>{reads++;await release.promise;assertAgentOperation();return read()}
    const a=f.manager.withSession(target,()=>f.manager.getSessionSnapshot(target.sessionId),false,agentCallerLease(()=>{if(!aLive)throw Error('gone')})).catch(e=>e)
    const b=f.manager.withSession(target,()=>f.manager.getSessionSnapshot(target.sessionId),false,agentCallerLease(()=>{}))
    aLive=false;release.resolve();assert.ok((await a).code);assert.equal((await b).state.transport.status,'healthy');assert.equal(reads,1);assert.equal(f.manager.currentSessionSnapshot(target.sessionId).synchronization.status,'ready')
  })
  await check('failed recovery retains a legal management target for health, retry and actual close after active dispose retires', async () => {
    const f = host(), old = await f.open(); f.effects.failRecovery = true
    const before = []; f.manager.onBeforeRecovery(t => before.push(t.generation))
    await assert.rejects(f.manager.recover(old)); assert.equal(f.manager.sessionMode(old), 'recovery-failed')
    assert.equal((await f.manager.checkHealth(old)).mode, 'recovery-failed')
    await assert.rejects(f.manager.withSession(old, s => s.submit({ id:'no',text:'no',images:[] })))
    f.effects.failRecovery = false
    const next = await f.manager.recover(old); assert.equal(f.effects.recoveries, 2); assert.ok(next.generation > old.generation)
    assert.deepEqual(before, [old.generation,old.generation])
    await f.manager.closeSession(next.sessionId); assert.equal(f.effects.closes, 1); assert.equal(f.effects.native, false)
  })
  await check('failure after replacement creation keeps the replacement management handle, not stale dispose', async () => {
    const f = host(), old = await f.open(); f.effects.failSnapshot = true
    let notices = 0; f.manager.onBindingReplaced(() => notices++)
    await assert.rejects(f.manager.recover(old)); assert.equal(f.manager.sessionMode(old), 'recovery-failed'); assert.equal(notices, 0)
    await f.manager.closeSession(old.sessionId); assert.equal(f.effects.closes, 1); assert.equal(f.effects.native, false)
  })
  await check('late old snapshot cannot synchronize or clear the new generation snapshot flight', async () => {
    const f = host(), old = await f.open(), release = gate(), original = f.backend.sessions[0].getSnapshot.bind(f.backend.sessions[0])
    const captured = await original(); f.backend.sessions[0].getSnapshot = async () => { await release.promise; return captured }
    const pending = f.manager.getSessionSnapshot(old.sessionId).catch(e => e)
    const next = await f.manager.recover(old); release.resolve(); assert.ok((await pending).code)
    assert.equal((await f.manager.getSessionSnapshot(next.sessionId)).generation, next.generation)
  })
  await check('invocation lease spans awaits to final write; background drain does not inherit old submitter lease', async () => {
    const f = host(), target = await f.open(), wait = gate(); let alive = true, writes = 0
    const caller = agentCallerLease(() => { if (!alive) throw Error('gone') })
    const pending = f.manager.withSession(target, async () => { await wait.promise; assertAgentOperation(); writes++ }, true, caller).catch(e => e)
    alive = false; wait.resolve(); assert.ok((await pending).code); assert.equal(writes, 0)
    const drain = gate(); let currentUi = true
    const queue = f.manager.createOutbox('fixture-memory', { state: async () => { await drain.promise; return { busy:false, activeRun:false } }, changed() {}, deliver: async (_id,_item,handoff) => { assertAgentOperation(); if (!currentUi || !handoff.commit()) return {status:'not-sent',reason:'admission'}; writes++; return {status:'accepted',disposition:'handled'} } })
    queue.open(target.sessionId); alive = true
    await runAgentOperation(caller, () => queue.submit(target.sessionId, { clientId:'accepted',text:'accepted' }))
    alive = false; drain.resolve(); await tick(); assert.equal(writes, 1, 'another current eligible UI keeps host queue deliverable')
    currentUi = false; queue.submit(target.sessionId, {clientId:'no-ui',text:'hold'}); await tick(); assert.equal(writes,1); assert.equal(queue.snapshot(target.sessionId).paused,true)
  })
  await check('host-issued consent is target/principal/native-generation/fingerprint bound, single use, and unknown safety rejects', async () => {
    const f = host(), target = await f.open(), caps = f.backend.capabilities
    caps.safety.preExecutionGate.level = 'unsupported'
    const facts = {generation:7,lifecycle:'open',health:'healthy',ready:true,liveUi:true,stopping:false,held:false,retired:false,exited:false}
    const context = { agentBackendId:'fixture-memory',sessionId:target.sessionId,protection:{scope:'fixture-gate',hooks:['tool-call','user-bash'],gates:{gateWhenNotReady:'not-ready',gateWithoutLiveUi:'no-ui',gateWhileStopped:'stop',gateDuringTransitions:'transitions'}},readCapabilities:()=>caps }
    f.backend.executionContext = () => ({context,read:()=>facts})
    assert.throws(() => f.manager.requireSessionExecution(target,'deliver'),e=>e.code==='unavailable')
    const caller = agentCallerLease(() => {}), one = f.manager.executionConsent(target,'a','challenge',caller)
    assert.throws(() => f.manager.confirmExecution(target,'b',one.challengeId,caller), e => e.code==='conflict')
    const two = f.manager.executionConsent(target,'a','challenge',caller)
    f.manager.confirmExecution(target,'a',two.challengeId,caller)
    assert.equal(f.manager.canAcceptExecution(()=>facts,context,'deliver').allowed,true)
    f.manager.requireSessionExecution(target,'deliver')
    assert.throws(() => f.manager.confirmExecution(target,'a',two.challengeId,caller), e=>e.code==='conflict')
    const revoked = f.manager.executionConsent(target,'a','challenge',caller)
    f.manager.forgetExecutionAcknowledgement('fixture-memory',target.sessionId)
    assert.throws(() => f.manager.confirmExecution(target,'a',revoked.challengeId,caller),e=>e.code==='conflict')
    const three = f.manager.executionConsent(target,'a','challenge',caller); facts.generation++
    assert.throws(() => f.manager.confirmExecution(target,'a',three.challengeId,caller),e=>e.code==='conflict')
    caps.safety.preExecutionGate.level='unknown'
    assert.throws(() => f.manager.executionConsent(target,'a','challenge',caller),e=>e.code==='unsupported')
  })
  await check('catalog metadata/alias cleanup touches new local state only and partial delete receipt never repeats trash', async () => {
    const { createAgentStateStore } = load('src/main/config/agentStateStore.ts'), { createAgentBootstrap } = load('src/main/config/agentBootstrap.ts'), { createAgentCatalogState } = load('src/main/agents/agentCatalogState.ts')
    const f = host(), dir = path.join(tmp,'catalog'); fs.mkdirSync(dir)
    const legacy = path.join(dir,'spi-config.json'); fs.writeFileSync(legacy,'{}')
    const store = createAgentStateStore(dir), bootstrap = createAgentBootstrap(dir,{isPairedHost:()=>true,store})
    await bootstrap.prepare(); const begin = bootstrap.beginRestore('window',local); assert.equal(begin.status,'granted'); assert.equal(bootstrap.completeRestore('window',local,begin.lease).status,'ready')
    store.saveLayout(local,{sessions:[{agentBackendId:'fixture-memory',profileId:'test-profile',cwd:'/synthetic',reference:ref('urn:alias')}]})
    store.saveLayout({kind:'remote',hostId:'0123-4567'},{sessions:[{agentBackendId:'fixture-memory',profileId:'test-profile',cwd:'/remote',reference:ref('urn:canonical')}]})
    store.togglePinned(ref('urn:alias')); const saved = fs.readFileSync(store.file), old = fs.readFileSync(legacy)
    for(const name of ['history','historyRename','historyDelete']) f.backend.capabilities.optional[name].level='supported'
    let trash=0,locked=false,renamed;const events=[]
    f.backend.catalog.mutate=async(reference,action)=>{assert.equal(locked,false);locked=true;try{return await action({reference,rename:async name=>{assertAgentOperation();renamed=name},delete:async()=>{assertAgentOperation();trash++;fs.writeFileSync(store.file,'{ synthetic damage after trash')}})}finally{locked=false}}
    const service = createAgentCatalogState({manager:f.manager,bootstrap,store,hostEpoch:42,id:()=> 'cleanup-'+ ++sequence,emit:(channel,value)=>events.push({channel,value})}), lease=agentCallerLease(()=>{})
    await service.rename(ref('urn:alias'),'  Trimmed title  ',lease)
    assert.equal(renamed,'Trimmed title');assert.equal(events.find(e=>e.value.kind==='renamed').value.displayName,'Trimmed title')
    const receipt = await service.delete(ref('urn:alias'),lease)
    assert.equal(trash,1); assert.equal(receipt.cleanup,'pending'); assert.ok(receipt.cleanupId)
    assert.equal(fs.readFileSync(store.file,'utf8'),'{ synthetic damage after trash')
    const event = events.find(e=>e.value.kind==='deleted').value; assert.equal(event.reference.locator,'urn:canonical'); assert.equal(event.cleanup,'pending'); assert.equal('path' in event,false)
    await assert.rejects(service.rename(ref('urn:alias'),'not committed',lease),e=>e.code==='unavailable')
    fs.writeFileSync(store.file,saved)
    assert.equal(service.cleanupDeleted(receipt.cleanupId,lease).cleanup,'complete'); assert.equal(trash,1)
    const state = store.read().state; assert.equal(state.local.pinned.length,0); assert.equal(state.local.layout.sessions.length,0); assert.equal(state.remote['0123-4567'].layout.sessions.length,1)
    assert.deepEqual(fs.readFileSync(legacy),old)
    assert.throws(()=>service.cleanupDeleted(receipt.cleanupId,lease))
  })
  console.log('RESULT PASS',checks,'M3 prepared manager/lease/catalog checks'); completed=true
} finally {
  for(const manager of managers) await manager.closeAll().catch(()=>{})
  fs.rmSync(tmp,{recursive:true,force:true})
}})().catch(error=>{console.error(error);process.exitCode=1})
