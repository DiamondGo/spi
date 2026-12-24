// Pure AgentStore tests against production AgentManager, SessionProjection, MessageQueue, AgentSessionReplica, and FixtureAgentBackend.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const root = path.resolve(__dirname, '..')
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-store-test-')))
const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)

const { AgentManager } = load('src/main/agents/agentManager.ts')
const { AgentOperationError } = load('src/shared/agent/types.ts')
const { AGENT_CHANNELS } = load('src/shared/agent/api.ts')
const { AGENT_STATE_CHANNELS, AGENT_STATE_CHANGED } = load('src/shared/agent/bootstrap.ts')
const { ApiRegistry } = load('src/main/api/registry.ts')
const { createAgentBootstrap } = load('src/main/config/agentBootstrap.ts')
const { createAgentStateStore } = load('src/main/config/agentStateStore.ts')
const { createLegacyAgentImport } = load('src/main/config/legacyAgentImport.ts')
const { registerAgentStateApi } = load('src/main/agents/agentStateApi.ts')
const { createAgentBootstrapPort } = load('src/renderer/src/components/agent/agentBootstrapAdapter.ts')
const { FixtureAgentBackend, fixtureCapabilities } = load('scripts/fixtures/fixtureAgentBackend.ts')
const { AgentStore, agentTabKey } = load('src/renderer/src/agentStore.ts', {
  react: { useSyncExternalStore: () => {} },
})
const { drainLaunchRequests } = load('src/renderer/src/launchRequests.ts')

const deferred = () => {
  let resolve, reject
  const promise = new Promise((a, b) => {
    resolve = a
    reject = b
  })
  return { promise, resolve, reject }
}
const tick = () => new Promise(resolve => setImmediate(resolve))

let passed = 0
let completed = false
process.once('beforeExit', () => {
  if (!completed) {
    console.error('FAIL agent-store test did not reach completion marker')
    process.exitCode = 1
  }
})

async function check(name, fn) {
  await fn()
  passed++
  console.log('PASS', name)
}

function createHostHarness(hostId = 'local') {
  const manager = new AgentManager()
  const backendA = new FixtureAgentBackend('fixture-a', [
    { id: 'test-profile', label: 'Test Profile' },
    { id: 'other-profile', label: 'Other Profile' },
  ])
  const backendB = new FixtureAgentBackend('fixture-b', [
    { id: 'test-profile', label: 'Test Profile' },
  ])
  const sessionsById = new Map()
  const emitter = new EventEmitter()
  const calls = []
  let nextId = 0
  let nextRecoverBehavior = 'succeed' // 'succeed' | 'fail'
  let nextHealth = { status: 'healthy', checkedAt: Date.now() }
  let pins = []
  const historyRows = [
    {
      host: { kind: 'local' },
      reference: { agentBackendId: 'fixture-a', profileId: 'test-profile', locator: 'urn:hist-1' },
      label: 'History One',
      cwd: '/work/one',
      updatedAt: 100,
    },
    {
      host: { kind: 'local' },
      reference: { agentBackendId: 'fixture-a', profileId: 'test-profile', locator: 'urn:hist-2' },
      label: 'History Two',
      cwd: '/work/two',
      updatedAt: 200,
    },
  ]

  function wireBackend(backend, queueRef) {
    const origCreate = backend.createSession.bind(backend)
    backend.capabilities.optional.history.level = 'supported'
    backend.catalog = {
      list: async () => historyRows.filter(r => r.reference.agentBackendId === backend.agentBackendId),
      resolve: async ref => (ref.locator === 'urn:alias-1' ? { ...ref, locator: 'urn:hist-1' } : ref),
      rename: async () => {},
      delete: async () => {},
    }
    backend.createSession = async context => {
      const session = await origCreate(context)
      sessionsById.set(context.identity.sessionId, session)
      queueRef.queue.open(context.identity.sessionId)
      return session
    }
    const queue = manager.createOutbox(backend.agentBackendId, {
      state: async id => {
        const s = sessionsById.get(id)
        const snap = s ? await s.getSnapshot() : null
        return { busy: Boolean(snap && snap.state.execution !== 'idle'), activeRun: Boolean(snap && snap.state.execution !== 'idle') }
      },
      changed() {},
      deliver: async (id, item, handoff) => {
        if (!handoff.canHandoff() || !handoff.commit()) return { status: 'not-sent' }
        await sessionsById.get(id).submit({ id: item.id, text: item.text, images: item.images })
        return { status: 'accepted', disposition: 'started' }
      },
    })
    queueRef.queue = queue
    const baseOps = {
      open: async () => ({ sessionId: '' }),
      close: async id => {
        await sessionsById.get(id)?.dispose()
        sessionsById.delete(id)
        queue.close(id)
      },
      closeAndWait: async id => {
        await sessionsById.get(id)?.dispose()
        sessionsById.delete(id)
        queue.close(id)
      },
      shutdown: async () => {},
      checkHealth: async () => nextHealth,
      recover: async () => ({}),
      legacyPrompt: async () => {},
      deliver: async () => {},
      stop: async () => {},
      cancel: async id => sessionsById.get(id).cancel(),
      submitMessage: (id, message) => queue.submit(id, message),
      editPendingMessage: (id, messageId, rev) => queue.edit(id, messageId, rev),
      updatePendingMessage: (id, messageId, rev, text, images) => queue.update(id, messageId, rev, text, images),
      finishEditingMessage: (id, messageId, rev) => queue.finishEditing(id, messageId, rev),
      cancelPendingMessage: (id, messageId, rev) => queue.cancel(id, messageId, rev),
      resumePendingMessages: id => queue.resume(id),
      renameSession: async () => {},
      deleteHistory: async () => {},
      suggestName: async () => 'AI Suggested Title',
      compact: async () => {},
      answerInteraction: async () => {},
      selectModel: async () => {},
      setOption: async () => {},
      setAutomationEnabled: (id, enabled) => {
        manager.observeAutomation(backend.agentBackendId, id, enabled)
      },
    }
    manager.registerBackend(backend, baseOps, caps =>
      caps.safety.oneShotApproval.level === 'unknown'
        ? { allowed: false, reason: 'unknown-safety' }
        : { allowed: true }
    )
    const origRegister = manager.openSession.bind(manager)
    void origRegister
  }

  const queueRefA = { queue: null }
  const queueRefB = { queue: null }
  wireBackend(backendA, queueRefA)
  wireBackend(backendB, queueRefB)

  // Patch manager.openSession management handle so checkHealth/recover/rename/close work with AgentManager 2.3/2.4
  const origOpenSession = manager.openSession.bind(manager)
  manager.openSession = async context => {
    const id = await origOpenSession(context)
    const backend = context.identity.agentBackendId === 'fixture-a' ? backendA : backendB
    const entry = manager.sessions.get(context.identity.sessionId)
    if (entry) {
      const makeManagement = () => ({
        checkHealth: async () => nextHealth,
        rename: async name => {
          const s = sessionsById.get(context.identity.sessionId)
          if (s) {
            s.state.displayName = name
            s.publishState()
          }
        },
        close: async () => {
          await entry.session?.dispose()
          sessionsById.delete(context.identity.sessionId)
        },
        recover: async (nextCtx, committed) => {
          committed()
          if (nextRecoverBehavior === 'fail') throw new AgentOperationError('unavailable')
          const newSession = await backend.createSession(nextCtx)
          sessionsById.set(context.identity.sessionId, newSession)
          return { session: newSession, management: makeManagement() }
        },
      })
      entry.management = makeManagement()
    }
    return id
  }

  const subscriptions = new Map()
  manager.onBindingReplaced(ev => {
    emitter.emit('bindingReplaced', ev)
  })

  const lease = { assertCurrent() {} }
  const wrap = async fn => {
    try {
      return { ok: true, value: await fn() }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error && error.name === 'AgentOperationError' ? error.code : 'unavailable',
        },
      }
    }
  }

  let fixedNextId = null
  const api = {
    backends: () =>
      wrap(async () => {
        calls.push('backends')
        return manager.listBackends()
      }),
    list: () =>
      wrap(async () => {
        calls.push('list')
        return manager.listSessionBindings()
      }),
    open: req =>
      wrap(async () => {
        calls.push(['open', req])
        return manager.openOrAttach(req, () => fixedNextId ?? `sess-${++nextId}`, lease)
      }),
    snapshot: target =>
      wrap(async () => {
        calls.push(['snapshot', target])
        manager.sessionBinding(target)
        return manager.getSessionSnapshot(target.sessionId)
      }),
    eventsSince: req =>
      wrap(async () => {
        calls.push(['eventsSince', req])
        manager.sessionBinding(req.target)
        return manager.sessionEventsSince(req.target.sessionId, req.target.generation, req.revision)
      }),
    subscribe: target =>
      wrap(async () => {
        calls.push(['subscribe', target])
        manager.sessionBinding(target)
        const key = `${target.sessionId}:${target.generation}`
        if (subscriptions.has(key)) return
        const off = manager.subscribeSession(target.sessionId, event => {
          if (event.generation === target.generation) emitter.emit('event', event)
        })
        subscriptions.set(key, off)
      }),
    unsubscribe: target => {
      calls.push(['unsubscribe', target])
      const key = `${target.sessionId}:${target.generation}`
      subscriptions.get(key)?.()
      subscriptions.delete(key)
    },
    close: target =>
      wrap(async () => {
        calls.push(['close', target])
        manager.sessionBinding(target)
        await manager.closeSession(target.sessionId)
      }),
    checkHealth: target =>
      wrap(async () => {
        calls.push(['checkHealth', target])
        return manager.checkHealth(target, lease)
      }),
    recover: target =>
      wrap(async () => {
        calls.push(['recover', target])
        return manager.recover(target, lease)
      }),
    rename: req =>
      wrap(async () => {
        calls.push(['rename', req])
        return manager.rename(req.target, req.name, lease)
      }),
    executionConsent: target =>
      wrap(async () => {
        calls.push(['executionConsent', target])
        return { challengeId: `chal-${target.sessionId}-${target.generation}` }
      }),
    acknowledgeExecution: req =>
      wrap(async () => {
        calls.push(['acknowledgeExecution', req])
      }),
    pins: () =>
      wrap(async () => {
        calls.push('pins')
        return [...pins]
      }),
    togglePin: ref =>
      wrap(async () => {
        calls.push(['togglePin', ref])
        const idx = pins.findIndex(
          p =>
            p.agentBackendId === ref.agentBackendId &&
            p.profileId === ref.profileId &&
            p.locator === ref.locator
        )
        if (idx >= 0) pins.splice(idx, 1)
        else pins.push(ref)
        return [...pins]
      }),
    submit: req =>
      wrap(async () => {
        calls.push(['submit', req])
        return manager.withSession(
          req.target,
          (_s, writes) => writes.submitMessage(req.target.sessionId, req.message),
          true,
          lease
        )
      }),
    steer: req =>
      wrap(async () => {
        calls.push(['steer', req])
        return { disposition: 'started', taskId: 'steer-1' }
      }),
    followUp: req =>
      wrap(async () => {
        calls.push(['followUp', req])
        return { disposition: 'queued', taskId: 'followup-1' }
      }),
    cancel: target =>
      wrap(async () => {
        calls.push(['cancel', target])
        return manager.withSession(target, s => s.cancel(), true, lease)
      }),
    answer: req =>
      wrap(async () => {
        calls.push(['answer', req])
        return manager.withSession(
          req.target,
          s => s.answer(req.interactionId, req.answer),
          true,
          lease
        )
      }),
    setAutomation: req =>
      wrap(async () => {
        calls.push(['setAutomation', req])
        return manager.withSession(
          req.target,
          (_s, writes) => writes.setAutomationEnabled(req.target.sessionId, req.enabled),
          false,
          lease
        )
      }),
    editMessage: req =>
      wrap(async () =>
        manager.withSession(
          req.target,
          (_s, writes) => writes.editPendingMessage(req.target.sessionId, req.messageId, req.revision),
          false,
          lease
        )
      ),
    updateMessage: req =>
      wrap(async () =>
        manager.withSession(
          req.target,
          (_s, writes) =>
            writes.updatePendingMessage(
              req.target.sessionId,
              req.messageId,
              req.revision,
              req.text,
              req.images
            ),
          false,
          lease
        )
      ),
    finishEditing: req =>
      wrap(async () =>
        manager.withSession(
          req.target,
          (_s, writes) => writes.finishEditingMessage(req.target.sessionId, req.messageId, req.revision),
          false,
          lease
        )
      ),
    cancelMessage: req =>
      wrap(async () =>
        manager.withSession(
          req.target,
          (_s, writes) => writes.cancelPendingMessage(req.target.sessionId, req.messageId, req.revision),
          false,
          lease
        )
      ),
    resumeMessages: target =>
      wrap(async () =>
        manager.withSession(target, (_s, writes) => writes.resumePendingMessages(target.sessionId), false, lease)
      ),
    models: target =>
      wrap(async () =>
        manager.withSession(target, s => s.operations.models.list(), false, lease)
      ),
    selectModel: req =>
      wrap(async () =>
        manager.withSession(req.target, s => s.operations.models.select(req.key), false, lease)
      ),
    setOption: req =>
      wrap(async () =>
        manager.withSession(req.target, s => s.operations.options.set(req.optionId, req.value), false, lease)
      ),
    commands: () => wrap(async () => [{ id: 'opaque-command:7f19', label: '/help', description: 'Help command' }]),
    invokeCommand: req =>
      wrap(async () => {
        calls.push(['invokeCommand', req])
        return { disposition: 'handled' }
      }),
    contextUsage: () => wrap(async () => ({ tokens: 200, contextWindow: 4000, percent: 5 })),
    compact: req =>
      wrap(async () => {
        calls.push(['compact', req])
      }),
    suggestName: () => wrap(async () => 'Suggested'),
    historyList: () => wrap(async () => historyRows),
    historyResolve: ref =>
      wrap(async () => {
        calls.push(['historyResolve', ref])
        if (ref.locator === 'urn:alias-1') {
          return { ...ref, locator: 'urn:hist-1' }
        }
        return ref
      }),
    historyRename: () => wrap(async () => {}),
    historyDelete: () => wrap(async () => {}),
    onEvent: listener => {
      emitter.on('event', listener)
      return () => emitter.off('event', listener)
    },
    onBindingReplaced: listener => {
      emitter.on('bindingReplaced', listener)
      return () => emitter.off('bindingReplaced', listener)
    },
  }

  return {
    hostId,
    manager,
    backendA,
    backendB,
    sessionsById,
    calls,
    emitter,
    api,
    setFixedNextId(id) {
      fixedNextId = id
    },
    setRecoverBehavior(mode) {
      nextRecoverBehavior = mode
    },
    setNextHealth(health) {
      nextHealth = health
    },
  }
}

function createBootstrapMock(initialPhase = 'ready', initialLayout = {}) {
  const savedLayouts = []
  let version = 1
  let items = (initialLayout.sessions ?? []).map((entry, idx) => ({
    itemId: `mock-item-${idx + 1}`,
    entry: structuredClone(entry),
    busy: false,
    status: initialPhase === 'ready' ? 'restored' : 'pending',
  }))
  let state = {
    scope: 'local',
    notices: [],
    phase: initialPhase,
    ...(initialPhase === 'blocked' ? { reason: 'state-invalid' } : {}),
    ...(initialPhase === 'initialized' ? { version, layout: initialLayout } : {}),
    ...(initialPhase === 'ready' ? { version, layout: initialLayout, items } : {}),
  }
  const emitter = new EventEmitter()
  return {
    savedLayouts,
    getView: async () => state,
    skipSources: async () => ({ status: 'applied', view: state }),
    retry: async () => state,
    dismissNotice: async () => state,
    beginRestore: async () => {
      if (state.phase === 'ready') return { status: 'ready' }
      if (state.phase !== 'initialized') return { status: 'refused', reason: 'not-ready' }
      return { status: 'granted', lease: 'mock-lease', layout: initialLayout, items }
    },
    claimRestore: async (_lease, itemId) => {
      const item = items.find(i => i.itemId === itemId)
      if (!item) return { status: 'refused', reason: 'not-claimable' }
      return { status: 'claimed', item: { ...item, busy: true } }
    },
    reportRestore: async (_lease, itemId, outcome) => {
      const item = items.find(i => i.itemId === itemId)
      if (!item) return { status: 'refused', reason: 'not-claimable' }
      item.status = outcome.status
      if (outcome.status === 'restored') item.target = outcome.target
      else item.code = outcome.code
      return { status: 'recorded' }
    },
    completeRestore: async () => {
      version++
      state = { scope: 'local', notices: [], phase: 'ready', version, layout: initialLayout, items }
      emitter.emit('changed')
      return { status: 'ready' }
    },
    acquireAutosave: async v =>
      v === version
        ? { status: 'granted', lease: 'mock-auto', version }
        : { status: 'rejected', reason: 'stale-version' },
    saveLayout: async (_lease, v, layout) => {
      if (v !== version) return { status: 'rejected', reason: 'stale-version' }
      version++
      savedLayouts.push(structuredClone(layout))
      state = { ...state, version }
      return { status: 'saved', version }
    },
    discardUnavailable: async (_lease, v, itemId) => {
      if (v !== version) return { status: 'rejected', reason: 'stale-version' }
      items = items.filter(i => i.itemId !== itemId)
      version++
      state = { ...state, version, items }
      return { status: 'saved', version }
    },
    onChanged: listener => {
      emitter.on('changed', listener)
      return () => emitter.off('changed', listener)
    },
    setState(next) {
      version++
      items = (next.layout?.sessions ?? []).map((entry, idx) => ({
        itemId: `mock-item-${idx + 1}`,
        entry: structuredClone(entry),
        busy: false,
        status: next.phase === 'ready' ? 'restored' : 'pending',
      }))
      state = {
        scope: 'local',
        notices: [],
        ...next,
        ...(next.phase === 'initialized' ? { version } : {}),
        ...(next.phase === 'ready' ? { version, items } : {}),
      }
      emitter.emit('changed')
    },
  }
}

;(async () => {
  try {
    await check('tab keys isolate identical session IDs across hosts, backends and profiles without colliding', async () => {
      const h1 = createHostHarness('host-1')
      const h2 = createHostHarness('host-2')
      h1.setFixedNextId('shared-id')
      h2.setFixedNextId('shared-id')

      const storeLocal = new AgentStore({
        host: { kind: 'local' },
        api: h1.api,
        bootstrap: createBootstrapMock(),
      })
      const storeRemote = new AgentStore({
        host: { kind: 'remote', hostId: 'host-2' },
        api: h2.api,
        bootstrap: createBootstrapMock(),
        remoteWindow: { hostId: 'host-2', hostName: 'Remote', state: 'connected', access: 'control' },
      })
      await storeLocal.initialize()
      await storeRemote.initialize()

      const tabA = await storeLocal.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/a' })
      h1.setFixedNextId('shared-id-2')
      const tabAOtherProfile = await storeLocal.openSession({ agentBackendId: 'fixture-a', profileId: 'other-profile', cwd: '/b' })
      h1.setFixedNextId('shared-id-3')
      const tabB = await storeLocal.openSession({ agentBackendId: 'fixture-b', profileId: 'test-profile', cwd: '/c' })
      const tabRemote = await storeRemote.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/d' })

      assert.equal(new Set([tabA.key, tabAOtherProfile.key, tabB.key, tabRemote.key]).size, 4)
      assert.equal(agentTabKey({ kind: 'local' }, 'fixture-a', 'test-profile', 'shared-id'), tabA.key)
      assert.equal(agentTabKey({ kind: 'remote', hostId: 'host-2' }, 'fixture-a', 'test-profile', 'shared-id'), tabRemote.key)

      storeLocal.setDraft(tabA.key, 'draft-local')
      storeRemote.setDraft(tabRemote.key, 'draft-remote')
      assert.equal(storeLocal.getState().tabs[tabA.key].ui.draft, 'draft-local')
      assert.equal(storeRemote.getState().tabs[tabRemote.key].ui.draft, 'draft-remote')
      storeLocal.dispose()
      storeRemote.dispose()
    })

    await check('new-session backend replacement preserves cwd, draft, attachments and tab position, but not model or consent', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const source = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'other-profile', cwd: '/new' })
      const peer = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/peer' })
      store.setActiveTab(source.key)
      store.setDraft(source.key, 'unsent 中文')
      const images = [{ mimeType: 'image/png', data: 'aW1hZ2U=' }]
      store.setPendingImages(source.key, images)
      await store.selectModel(source.key, 'fast')
      store.patchTab(source.key, tab => ({ ...tab, ui: { ...tab.ui, unprotectedConsentGeneration: source.binding.generation } }))
      assert.equal(store.canSelectBackend(source.key), true)
      const next = await store.selectBackend(source.key, 'fixture-b')
      assert.ok(next)
      assert.equal(next.agentBackendId, 'fixture-b')
      assert.equal(next.profileId, 'test-profile')
      assert.equal(next.cwd, '/new')
      assert.equal(next.ui.draft, 'unsent 中文')
      assert.deepEqual(next.ui.pendingImages, images)
      assert.equal(next.ui.unprotectedConsentGeneration, undefined)
      assert.equal(next.snapshot.state.selectedModelKey, 'balanced')
      assert.equal(next.snapshot.automation.enabled, false)
      assert.equal(store.getState().tabs[source.key], undefined)
      assert.deepEqual(store.getState().tabOrder, [next.key, peer.key])
      assert.equal(store.getState().activeTabKey, next.key)
      assert.equal(h.manager.listSessionBindings().some(b => b.sessionId === source.sessionId), false)
      assert.equal(h.calls.some(c => Array.isArray(c) && c[0] === 'submit'), false)
      // Cursor represents unsupported compaction as unknown, not idle.
      h.sessionsById.get(next.sessionId).replaceCapabilities({ ...h.backendB.capabilities, optional: { ...h.backendB.capabilities.optional, compaction: { level: 'unsupported', scope: [], evidence: [] } } })
      h.sessionsById.get(next.sessionId).setCompaction({ status: 'unknown' })
      assert.equal(store.canSelectBackend(next.key), true)
      const backToA = await store.selectBackend(next.key, 'fixture-a')
      assert.ok(backToA)
      assert.equal(backToA.profileId, h.backendA.profiles[0].id, 'title-bar switching uses the first registered target profile, not the old sidebar profile')
      store.dispose()
    })

    await check('temporary sync, transport and readiness changes never permanently lock an unused backend', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/unused' })
      const healthy = store.getState().tabs[tab.key]
      const temporary = [
        ...['gap', 'conflict', 'history-changed', 'disconnected'].map(reason => ({ synchronization: { status: 'resync-required', reason } })),
        { snapshot: null },
        { snapshot: { ...healthy.snapshot, state: { ...healthy.snapshot.state, ready: false } } },
        { snapshot: { ...healthy.snapshot, state: { ...healthy.snapshot.state, transport: { status: 'unresponsive' } } } },
        { snapshot: { ...healthy.snapshot,
          capabilities: { ...healthy.snapshot.capabilities, optional: { ...healthy.snapshot.capabilities.optional, compaction: { level: 'supported', scope: ['compact'], evidence: [] } } },
          state: { ...healthy.snapshot.state, compaction: { status: 'unknown' } },
        } },
        { healthMode: 'recovering' },
      ]
      for (const change of temporary) {
        store.patchTab(tab.key, current => ({ ...current, ...change }))
        assert.equal(store.canSelectBackend(tab.key), false)
        assert.equal(store.getState().tabs[tab.key].ui.backendSelectable, true, JSON.stringify(change))
        store.patchTab(tab.key, current => ({ ...current, snapshot: healthy.snapshot, synchronization: healthy.synchronization, healthMode: healthy.healthMode }))
        assert.equal(store.canSelectBackend(tab.key), true, 'temporary gates recover without resetting eligibility')
      }
      // Exercise the real replica disconnect/list/subscribe/snapshot flow, not only patched UI state.
      store.invalidateAllOnDisconnect()
      assert.equal(store.canSelectBackend(tab.key), false)
      assert.equal(store.getState().tabs[tab.key].ui.backendSelectable, true)
      await store.reconnectWithoutOpenOrReplay()
      assert.equal(store.canSelectBackend(tab.key), true)
      assert.equal(h.calls.filter(c => Array.isArray(c) && c[0] === 'open').length, 1, 'reconnect never creates another session')
      assert.ok(await store.selectBackend(tab.key, 'fixture-b'))
      store.dispose()
    })

    await check('every observed usage signal permanently locks backend selection even after content is cleared', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const signals = [
        snapshot => ({ ...snapshot, messages: [{}] }),
        snapshot => ({ ...snapshot, tools: [{}] }),
        snapshot => ({ ...snapshot, interactions: [{}] }),
        snapshot => ({ ...snapshot, queue: { ...snapshot.queue, items: [{}] } }),
        snapshot => ({ ...snapshot, state: { ...snapshot.state, nativeQueue: { items: [{}] } } }),
        snapshot => ({ ...snapshot, state: { ...snapshot.state, task: { id: 'settled', status: 'settled', outcome: 'completed' } } }),
        snapshot => ({ ...snapshot, state: { ...snapshot.state, execution: 'running' } }),
      ]
      for (const signal of signals) {
        const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/used' })
        const empty = store.getState().tabs[tab.key].snapshot
        store.patchTab(tab.key, current => ({ ...current, snapshot: signal(empty) }))
        assert.equal(store.getState().tabs[tab.key].ui.backendSelectable, false)
        store.patchTab(tab.key, current => ({ ...current, snapshot: empty }))
        assert.equal(store.canSelectBackend(tab.key), false)
        assert.equal(await store.selectBackend(tab.key, 'fixture-b'), null)
      }
      store.dispose()
    })

    await check('backend switching locks once sent or externally used; empty history and attached sessions stay locked', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/new' })
      store.setDraft(tab.key, 'first message')
      await store.submitDraft(tab.key)
      assert.equal(store.canSelectBackend(tab.key), false)
      h.sessionsById.get(tab.sessionId).settle('completed')
      assert.equal(store.canSelectBackend(tab.key), false, 'settling never unlocks a used session')
      assert.equal(await store.selectBackend(tab.key, 'fixture-b'), null)
      const history = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/history', reference: { agentBackendId: 'fixture-a', profileId: 'test-profile', locator: 'urn:hist-1' } })
      assert.equal(history.snapshot.messages.length, 0)
      assert.equal(store.canSelectBackend(history.key), false)
      const attached = await h.api.open({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/attached' })
      const attachedTab = await store.attachBinding(attached.value)
      assert.equal(store.canSelectBackend(attachedTab.key), false)
      const external = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/external' })
      await h.sessionsById.get(external.sessionId).submit({ id: 'outside', text: 'from another window' })
      h.sessionsById.get(external.sessionId).settle('completed')
      assert.equal(store.canSelectBackend(external.key), false)
      store.dispose()
    })

    await check('backend switch failures preserve the source and drafts; concurrent switches and sends are blocked', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const source = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/new' })
      store.setDraft(source.key, 'keep me')
      const open = h.api.open
      h.api.open = async () => ({ ok: false, error: { code: 'unavailable' } })
      assert.equal(await store.selectBackend(source.key, 'fixture-b'), null)
      assert.equal(store.getState().tabs[source.key].ui.draft, 'keep me')
      assert.equal(store.canSelectBackend(source.key), true)
      h.api.open = open
      const subscribe = h.api.subscribe
      h.api.subscribe = async target => {
        if (target.sessionId !== source.sessionId) throw new Error('subscribe transport failure')
        return subscribe(target)
      }
      assert.equal(await store.selectBackend(source.key, 'fixture-b'), null)
      assert.deepEqual(store.getState().tabOrder, [source.key], 'a thrown subscribe cleans up its already-created tab')
      assert.equal(h.manager.listSessionBindings().length, 1)
      h.api.subscribe = subscribe
      const gate = deferred()
      h.api.open = async req => { await gate.promise; return open(req) }
      const switching = store.selectBackend(source.key, 'fixture-b')
      assert.equal(store.getState().tabs[source.key].ui.backendSwitching, true)
      assert.equal(await store.selectBackend(source.key, 'fixture-b'), null)
      await store.submitDraft(source.key)
      assert.equal(h.calls.some(c => Array.isArray(c) && c[0] === 'submit'), false)
      store.setDraft(source.key, 'latest unsent text')
      gate.resolve()
      const next = await switching
      assert.equal(next.ui.draft, 'latest unsent text')
      assert.equal(h.calls.filter(c => Array.isArray(c) && c[0] === 'open' && c[1].agentBackendId === 'fixture-b').length, 2, 'one failed attach and one successful switch; concurrent switch was ignored')
      // Closing the original fails: the replacement is cleaned up and no input is lost.
      const close = h.api.close
      h.api.close = target => target.sessionId === next.sessionId
        ? Promise.resolve({ ok: false, error: { code: 'unavailable' } }) : close(target)
      assert.equal(await store.selectBackend(next.key, 'fixture-a'), null)
      assert.equal(store.getState().tabs[next.key].ui.draft, 'latest unsent text')
      assert.deepEqual(store.getState().tabOrder, [next.key])
      store.dispose()
    })

    await check('a target that connects in the background is switched to while connecting, keeping the draft', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const source = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/new' })
      store.setDraft(source.key, 'waiting draft')
      const open = h.api.open
      let target
      h.api.open = async request => {
        const result = await open(request)
        if (result.ok && request.agentBackendId === 'fixture-b') {
          target = h.sessionsById.get(result.value.sessionId)
          target.state.ready = false; target.state.transport = { status: 'connecting' }
          target.publishState()
        }
        return result
      }
      const next = await store.selectBackend(source.key, 'fixture-b')
      assert.ok(next); assert.equal(next.agentBackendId, 'fixture-b'); assert.equal(next.ui.draft, 'waiting draft')
      assert.equal(store.canSelectBackend(next.key), true, 'still unused while connecting')
      target.state.transport = { status: 'exited' }; target.publishState(); await tick()
      assert.equal(store.canSelectBackend(next.key), false, 'a failed connection is not a replaceable empty session')
      store.dispose()
    })

    await check('post-open readiness failures explain cancellation, retain drafts, clean up replacements and remain retryable', async () => {
      for (const failure of ['source-not-ready', 'target-not-ready', 'target-snapshot-failed']) {
        const h = createHostHarness()
        const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
        await store.initialize()
        const source = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/new' })
        store.setDraft(source.key, 'unsent draft')
        const images = [{ mimeType: 'image/png', data: 'aW1hZ2U=' }]
        store.setPendingImages(source.key, images)
        const open = h.api.open, snapshot = h.api.snapshot
        h.api.open = async request => {
          const result = await open(request)
          if (result.ok && failure !== 'target-snapshot-failed') {
            const session = h.sessionsById.get(failure === 'source-not-ready' ? source.sessionId : result.value.sessionId)
            session.state.ready = false
            session.publishState()
          }
          return result
        }
        if (failure === 'target-snapshot-failed') h.api.snapshot = target => target.sessionId === source.sessionId
          ? snapshot(target) : Promise.resolve({ ok: false, error: { code: 'unavailable' } })
        assert.equal(await store.selectBackend(source.key, 'fixture-b'), null)
        const current = store.getState().tabs[source.key]
        assert.deepEqual(current.ui.operationError, { kind: 'ui', code: failure === 'source-not-ready' ? 'backend-switch-source-not-ready' : 'backend-switch-target-not-ready' })
        assert.equal(current.ui.draft, 'unsent draft')
        assert.deepEqual(current.ui.pendingImages, images)
        assert.equal(current.ui.backendSelectable, true)
        assert.equal(current.ui.backendSwitching, false)
        assert.deepEqual(store.getState().tabOrder, [source.key])
        assert.equal(h.manager.listSessionBindings().length, 1)
        assert.equal(h.calls.some(c => Array.isArray(c) && c[0] === 'close' && c[1].sessionId === source.sessionId), false)
        h.api.open = open
        h.api.snapshot = snapshot
        const session = h.sessionsById.get(source.sessionId)
        session.state.ready = true
        session.publishState()
        assert.equal(store.canSelectBackend(source.key), true)
        const replacement = await store.selectBackend(source.key, 'fixture-b')
        assert.ok(replacement)
        assert.equal(replacement.ui.operationError, undefined)
        assert.equal(replacement.ui.draft, 'unsent draft')
        store.dispose()
      }
    })

    await check('backend replacement rejects unavailable/read-only/disconnected requests and rechecks activity and focus after opening', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const source = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/new' })
      const peer = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/peer' })
      store.state = { ...store.state, readOnly: true }
      assert.equal(await store.selectBackend(source.key, 'fixture-b'), null)
      store.state = { ...store.state, readOnly: false, connected: false }
      assert.equal(await store.selectBackend(source.key, 'fixture-b'), null)
      store.state = { ...store.state, connected: true, backends: store.state.backends.map(b => b.agentBackendId === 'fixture-b' ? { ...b, availability: { status: 'unavailable' } } : b) }
      assert.equal(await store.selectBackend(source.key, 'fixture-b'), null)
      await store.refreshBackends()
      const open = h.api.open, gate = deferred()
      h.api.open = async req => { await gate.promise; return open(req) }
      store.setActiveTab(source.key)
      const switching = store.selectBackend(source.key, 'fixture-b')
      store.setActiveTab(peer.key)
      gate.resolve()
      assert.ok(await switching)
      assert.equal(store.getState().activeTabKey, peer.key, 'switching a background tab never steals focus')
      const fresh = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/race' })
      const gate2 = deferred()
      h.api.open = async req => { await gate2.promise; return open(req) }
      const racing = store.selectBackend(fresh.key, 'fixture-b')
      await h.sessionsById.get(fresh.sessionId).submit({ id: 'outside', text: 'concurrent remote message' })
      gate2.resolve()
      assert.equal(await racing, null)
      assert.ok(store.getState().tabs[fresh.key], 'a now-active source must not be closed')
      assert.equal(store.getState().tabs[fresh.key].snapshot.messages.length, 1)
      assert.deepEqual(store.getState().tabs[fresh.key].ui.operationError, { kind: 'ui', code: 'backend-switch-session-used' })
      store.dispose()
    })

    await check('ready remount attaches newly saved references with empty original restore items, blocks premature autosave and prefers live tabs over placeholders', async () => {
      const h=createHostHarness(),reference={agentBackendId:'fixture-a',profileId:'test-profile',locator:'urn:hist-1'}
      const opened=await h.api.open({agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/work/one',reference});assert.ok(opened.ok)
      const boot=createBootstrapMock('ready',{sessions:[{agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/missing',reference:{...reference,locator:'urn:missing'}},{agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/work/one',reference}]})
      const get=boot.getView;boot.getView=async()=>({...await get(),items:[]})
      const gate=deferred(),snapshot=h.api.snapshot;h.api.snapshot=async t=>{await gate.promise;return snapshot(t)}
      const store=new AgentStore({host:{kind:'local'},api:h.api,bootstrap:boot}),initializing=store.initialize()
      await tick();assert.equal(await store.persistLayout(),false);assert.equal(boot.savedLayouts.length,0)
      gate.resolve();await initializing
      let state=store.getState();assert.equal(state.tabs[state.activeTabKey].sessionId,opened.value.sessionId)
      assert.equal(h.calls.filter(c=>Array.isArray(c)&&c[0]==='open').length,1,'ready remount never reopens')
      assert.ok(Object.values(state.tabs).some(t=>t.restoreReference?.locator==='urn:missing'))
      const peer=await store.openSession({agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/peer'});await store.closeTab(peer.key)
      state=store.getState();assert.equal(state.tabs[state.activeTabKey].sessionId,opened.value.sessionId)
      await store.refreshBootstrap();assert.equal(h.calls.filter(c=>Array.isArray(c)&&c[0]==='open').length,2,'refresh is attach/read only')
      store.dispose()
    })

    await check('ready attach thrown list reads are retryable without saving a partial layout or reopening a writer', async () => {
      for (const stage of ['restore-items', 'saved-references']) {
        const h=createHostHarness(),reference={agentBackendId:'fixture-a',profileId:'test-profile',locator:'urn:hist-1'}
        const opened=await h.api.open({agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/work/one',reference});assert.ok(opened.ok)
        const boot=createBootstrapMock('ready',{sessions:[{agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/work/one',reference}]})
        const get=boot.getView;boot.getView=async()=>{const v=await get();return {...v,items:stage==='restore-items'?v.items.map(i=>({...i,target:{sessionId:opened.value.sessionId,generation:opened.value.generation}})):[]}}
        const list=h.api.list;h.api.list=async()=>{throw Error('ready-list-failure:'+stage)}
        const store=new AgentStore({host:{kind:'local'},api:h.api,bootstrap:boot})
        try {
          await assert.rejects(store.initialize(),/ready-list-failure/)
          assert.equal(await store.persistLayout(),false);assert.equal(boot.savedLayouts.length,0)
          assert.equal(store.initialBootstrapHandled,false,'failed ready attach must remain retryable')
          h.api.list=list;await store.refreshBootstrap()
          assert.equal(store.readyLayoutAttaching,false);assert.equal(await store.persistLayout(),true)
          assert.ok(boot.savedLayouts.at(-1).sessions.some(s=>s.reference?.locator===reference.locator))
          assert.equal(h.calls.filter(c=>Array.isArray(c)&&c[0]==='open').length,1,'retry is list/attach only')
        } finally { store.dispose() }
      }
    })

    await check('dispose clears ready attach barriers before blocked or read-only remounts', async () => {
      for (const stage of ['restore-items', 'saved-references']) for (const next of ['blocked', 'read-only']) {
        const h=createHostHarness(),reference={agentBackendId:'fixture-a',profileId:'test-profile',locator:'urn:hist-1'}
        const boot=createBootstrapMock('ready',{sessions:[{agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/saved',reference}]})
        const get=boot.getView;boot.getView=async()=>{const v=await get();return {...v,items:stage==='restore-items'?(v.items??[]).map(i=>({...i,target:{sessionId:'missing-restored',generation:1}})):[]}}
        const gate=deferred(),list=h.api.list;h.api.list=()=>gate.promise
        let access='control'
        const store=new AgentStore({host:{kind:'remote',hostId:'review-host'},api:h.api,bootstrap:boot,getRemoteWindow:async()=>({hostId:'review-host',hostName:'Review',state:'connected',access})})
        const initializing=store.initialize()
        try {
          await tick();assert.equal(store.readyLayoutAttaching,true)
          store.dispose();assert.equal(store.readyLayoutAttaching,false)
          h.api.list=list
          if(next==='blocked')boot.setState({phase:'blocked',reason:'state-invalid'})
          else access='read-only'
          await store.initialize();assert.equal(store.readyLayoutAttaching,false)
          gate.resolve(await list());await initializing
          assert.equal(store.readyLayoutAttaching,false,'old await/finally must not relock the new epoch')
          assert.equal(boot.savedLayouts.length,0)
        } finally { gate.resolve({ok:true,value:[]});store.dispose() }
      }
    })

    await check('old ready attach completion or rejection cannot reset a new mount restore barrier', async () => {
      for (const stage of ['restore-items', 'saved-references']) for (const outcome of ['resolve', 'reject']) {
        const h=createHostHarness(),reference={agentBackendId:'fixture-a',profileId:'test-profile',locator:'urn:hist-1'}
        const boot=createBootstrapMock('ready',{sessions:[{agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/saved',reference}]})
        const get=boot.getView;boot.getView=async()=>{const v=await get();return {...v,items:stage==='restore-items'?(v.items??[]).map(i=>({...i,target:{sessionId:'missing-restored',generation:1}})):[]}}
        const oldGate=deferred(),newGate=deferred(),list=h.api.list;h.api.list=()=>oldGate.promise
        const store=new AgentStore({host:{kind:'local'},api:h.api,bootstrap:boot})
        const oldInit=store.initialize().then(()=>null,e=>e)
        let newInit
        try {
          await tick();store.dispose();h.api.list=()=>newGate.promise
          newInit=store.initialize();await tick()
          assert.equal(store.readyLayoutAttaching,true);assert.equal(store.initialBootstrapHandled,true)
          if(outcome==='reject')oldGate.reject(Error('retired-ready-read'))
          else oldGate.resolve(await list())
          const oldError=await oldInit;if(outcome==='reject')assert.match(oldError.message,/retired-ready-read/)
          assert.equal(store.readyLayoutAttaching,true,'retired finally cannot unlock a current read')
          assert.equal(store.initialBootstrapHandled,true,'retired exception cannot reset the new restore decision')
          assert.equal(await store.persistLayout(),false)
          newGate.resolve(await list());await newInit
          assert.equal(store.readyLayoutAttaching,false);assert.equal(await store.persistLayout(),true)
        } finally {oldGate.resolve({ok:true,value:[]});newGate.resolve({ok:true,value:[]});await oldInit;await newInit;store.dispose()}
      }
    })

    await check('UI requests supported or explicitly scoped partial capabilities, never unknown/unsupported/unscoped partial', () => {
      const {canRequestAgentCapability}=load('src/renderer/src/agentStore.ts'),cap=level=>({level,scope:['native-operation'],evidence:[]})
      assert.equal(canRequestAgentCapability(cap('supported')),true);assert.equal(canRequestAgentCapability(cap('partial')),true)
      for(const level of ['unknown','unsupported'])assert.equal(canRequestAgentCapability(cap(level)),false)
      assert.equal(canRequestAgentCapability({...cap('partial'),scope:[]}),false);assert.equal(canRequestAgentCapability(undefined),false)
    })

    await check('context usage replies, including late state echoes, do not trigger another query or write', async () => {
      const h=createHostHarness(),store=new AgentStore({host:{kind:'local'},api:h.api,bootstrap:createBootstrapMock()});await store.initialize()
      const tab=await store.openSession({agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/usage'}),session=h.sessionsById.get(tab.sessionId)
      let reads=0;h.api.contextUsage=async()=>{reads++;setImmediate(()=>{session.state.contextUsage={tokens:3,contextWindow:100,percent:3};session.publishState()});return{ok:true,value:{tokens:3,contextWindow:100,percent:3}}}
      session.state.execution='running';session.publishState();session.state.execution='idle';session.publishState()
      for(let i=0;i<5;i++)await tick()
      assert.equal(reads,1,'a context-only state echo must not recursively query')
      assert.equal(h.calls.filter(c=>Array.isArray(c)&&c[0]==='submit').length,0);store.dispose()
    })

    await check('attach subscribes BEFORE snapshot and buffers response-boundary events via AgentSessionReplica', async () => {
      const h = createHostHarness()
      const gate = deferred()
      const origSnapshot = h.api.snapshot
      h.api.snapshot = async target => {
        // Emit a live message AFTER subscribe was sent and BEFORE snapshot returns.
        const s = h.sessionsById.get(target.sessionId)
        s.replaceMessage({
          id: 'mid-flight',
          role: 'assistant',
          complete: true,
          blocks: [{ id: 'mid-flight:t', messageId: 'mid-flight', kind: 'text', text: 'buffered delta', complete: true }],
        })
        await gate.promise
        return origSnapshot(target)
      }

      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const opening = store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      await tick()
      const subIdx = h.calls.findIndex(c => Array.isArray(c) && c[0] === 'subscribe')
      assert.ok(subIdx >= 0, 'subscribe must have completed before snapshot resolves')
      gate.resolve()
      const tab = await opening
      const snapIdx = h.calls.findIndex(c => Array.isArray(c) && c[0] === 'snapshot')
      assert.ok(snapIdx > subIdx, 'subscribe must precede snapshot')
      assert.equal(tab.synchronization.status, 'ready')
      assert.equal(tab.snapshot.messages.some(m => m.id === 'mid-flight'), true)
      store.dispose()
    })

    await check('generation replacement via recover/onBindingReplaced uses new replica, preserves draft/images/UI, and drops cross-gen events', async () => {
      const h = createHostHarness()
      const terminalClosed = []
      const terminalPort = {
        open: async target => ({
          sessionId: target.sessionId,
          generation: target.generation,
          terminalId: `term-gen-${target.generation}`,
          attachmentToken: `tok-${target.generation}`,
          cwd: '/work',
          shell: '/bin/sh',
          pid: 100 + target.generation,
          cols: 80,
          rows: 12,
        }),
        attach: async (target, terminalId) => ({
          sessionId: target.sessionId,
          generation: target.generation,
          terminalId,
          attachmentToken: `tok-${target.generation}`,
          cwd: '/work',
          shell: '/bin/sh',
          pid: 100,
          cols: 80,
          rows: 12,
          history: '',
          seq: 0,
        }),
        get: async () => null,
        write: _req => {},
        resize: _req => {},
        acknowledge() {},
        close: async (target, terminalId) => {
          terminalClosed.push([target.generation, terminalId])
        },
        onEvent: () => () => {},
      }

      const store = new AgentStore({
        host: { kind: 'local' },
        api: h.api,
        bootstrap: createBootstrapMock(),
        terminal: terminalPort,
      })
      await store.initialize()

      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      const oldGen = tab.binding.generation
      store.setDraft(tab.key, 'unsent recovery draft')
      const img = { mimeType: 'image/png', data: 'AQID' }
      store.setPendingImages(tab.key, [img])
      store.setSendMode(tab.key, 'priority')
      store.setPendingPanelCollapsed(tab.key, true)
      store.setScrollState(tab.key, { autoScroll: false, scrollTop: 42 })
      await store.toggleTerminal(tab.key)
      assert.ok(store.getState().terminals.terminals[`${tab.sessionId}:${oldGen}`])

      // 1. Failing recovery keeps recovery-failed + old management target + draft/images
      h.setRecoverBehavior('fail')
      const failed = await store.recoverSession(tab.key)
      assert.equal(failed.ok, false)
      assert.equal(store.getState().tabs[tab.key].healthMode, 'recovery-failed')
      assert.equal(store.getState().tabs[tab.key].binding.generation, oldGen)
      assert.equal(store.getState().tabs[tab.key].ui.draft, 'unsent recovery draft')
      assert.deepEqual(store.getState().tabs[tab.key].ui.pendingImages, [img])
      assert.equal(store.getState().terminals.terminals[`${tab.sessionId}:${oldGen}`], undefined)

      // 2. Retrying recovery succeeds -> new generation, new replica, UI preserved, old terminal not rebound
      h.setRecoverBehavior('succeed')
      const recovered = await store.recoverSession(tab.key)
      assert.equal(recovered.ok, true)
      const after = store.getState().tabs[tab.key]
      assert.ok(after.binding.generation > oldGen)
      assert.equal(after.healthMode, 'active')
      assert.equal(after.ui.draft, 'unsent recovery draft')
      assert.deepEqual(after.ui.pendingImages, [img])
      assert.equal(after.ui.sendMode, 'priority')
      assert.equal(after.ui.pendingPanelCollapsed, true)
      assert.deepEqual(after.ui.scrollState, { autoScroll: false, scrollTop: 42 })
      assert.equal(Object.keys(store.getState().terminals.terminals).length, 0)

      // 3. Stale cross-generation event must NOT corrupt new generation replica
      h.emitter.emit('event', {
        agentBackendId: 'fixture-a',
        profileId: 'test-profile',
        sessionId: tab.sessionId,
        generation: oldGen,
        previousRevision: 0,
        revision: 1,
        change: {
          type: 'message',
          operation: 'replace',
          message: {
            id: 'stale-msg',
            role: 'assistant',
            complete: true,
            blocks: [{ id: 'stale-msg:t', messageId: 'stale-msg', kind: 'text', text: 'stale', complete: true }],
          },
        },
      })
      assert.equal(
        store.getState().tabs[tab.key].snapshot.messages.some(m => m.id === 'stale-msg'),
        false
      )
      store.dispose()
    })

    await check('disconnect invalidates snapshot; reconnect uses list/subscribe/snapshot ONLY and preserves missing-tab drafts without open or replay', async () => {
      const h = createHostHarness('remote-1')
      let windowListener
      const bootstrap = createBootstrapMock('initialized', {
        viewMode: 'dir',
        sessions: [{ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/from-layout' }],
      })
      const store = new AgentStore({
        host: { kind: 'remote', hostId: 'remote-1' },
        api: h.api,
        bootstrap,
        remoteWindow: { hostId: 'remote-1', hostName: 'Host', state: 'connected', access: 'control' },
        onWindowChanged: cb => {
          windowListener = cb
          return () => {}
        },
      })
      await store.initialize()
      const initialTabs = Object.values(store.getState().tabs)
      assert.equal(initialTabs.length, 1)
      const tab = initialTabs[0]
      store.setDraft(tab.key, 'draft during disconnect')
      store.setPendingImages(tab.key, [{ mimeType: 'image/png', data: 'AQID' }])

      const callsBeforeDisconnect = h.calls.length
      windowListener({ hostId: 'remote-1', hostName: 'Host', state: 'reconnecting', access: 'control' })
      await tick()
      assert.equal(store.getState().tabs[tab.key].synchronization.status, 'resync-required')
      assert.equal(store.getState().tabs[tab.key].synchronization.reason, 'disconnected')
      assert.equal(store.getState().tabs[tab.key].snapshot.automation.effective, false)

      // Reconnect while session is still live on host
      h.calls.length = 0
      windowListener({ hostId: 'remote-1', hostName: 'Host', state: 'connected', access: 'control', resync: true })
      await tick()
      await tick()
      assert.equal(h.calls.some(c => Array.isArray(c) && c[0] === 'open'), false, 'reconnect must NEVER call open')
      assert.equal(h.calls.some(c => Array.isArray(c) && ['submit', 'steer', 'followUp', 'answer', 'cancel'].includes(c[0])), false)
      assert.equal(store.getState().tabs[tab.key].synchronization.status, 'ready')
      assert.equal(store.getState().tabs[tab.key].ui.draft, 'draft during disconnect')

      // Now close session on host while disconnected, then reconnect -> missing-on-host keeps draft/images!
      windowListener({ hostId: 'remote-1', hostName: 'Host', state: 'reconnecting', access: 'control' })
      await h.manager.closeSession(tab.sessionId)
      h.calls.length = 0
      windowListener({ hostId: 'remote-1', hostName: 'Host', state: 'connected', access: 'control', resync: true })
      await tick()
      await tick()
      assert.equal(h.calls.some(c => Array.isArray(c) && c[0] === 'open'), false)
      assert.equal(store.getState().tabs[tab.key].unavailableReason, 'missing-on-host')
      assert.equal(store.getState().tabs[tab.key].ui.draft, 'draft during disconnect')
      assert.equal(store.getState().tabs[tab.key].ui.pendingImages.length, 1)
      void callsBeforeDisconnect
      store.dispose()
    })

    await check('a CLI directory launch waits, unacknowledged, while no backend is available and opens once discovery succeeds', async () => {
      const h = createHostHarness(), backends = h.api.backends
      h.api.backends = async () => {
        const listed = await backends()
        return listed.ok ? { ok: true, value: listed.value.map(item => ({ ...item, availability: { status: 'unavailable', reason: 'backend-unavailable' } })) } : listed
      }
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      let pending = { id: 'launch-1', cwd: '/launched' }; const acknowledged = []
      const queue = { get: async () => pending, acknowledge: async id => { acknowledged.push(id); if (pending?.id === id) pending = null } }
      await drainLaunchRequests(queue, store, () => false)
      assert.equal(store.hasOpenableBackend(), false); assert.deepEqual(acknowledged, [], 'no backend: the request stays pending')
      assert.equal(h.calls.some(call => Array.isArray(call) && call[0] === 'open'), false)
      assert.deepEqual(store.getState().globalError, { kind: 'ui', code: 'backend-unavailable' }, 'unavailability is reported, not silent')
      h.api.backends = backends; await store.refreshBackends() // e.g. Pi configured in Settings
      assert.equal(store.hasOpenableBackend(), true)
      await drainLaunchRequests(queue, store, () => false)
      assert.deepEqual(acknowledged, ['launch-1'])
      assert.ok(Object.values(store.getState().tabs).some(tab => tab.binding && tab.cwd === '/launched'))
      store.dispose()
    })

    await check('a detached tab keeps its history reference through save and restore, after a close elsewhere or a reconnect', async () => {
      const reference = { agentBackendId: 'fixture-a', profileId: 'test-profile', locator: 'urn:hist-1' }
      const entry = { agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work', reference }
      const restoreOpens = async (h, layout, options) => {
        const restored = new AgentStore({ api: h.api, bootstrap: createBootstrapMock('initialized', layout), ...options })
        h.calls.length = 0; await restored.initialize()
        const opens = h.calls.filter(call => Array.isArray(call) && call[0] === 'open').map(call => call[1].reference)
        restored.dispose(); return opens
      }
      // Closed by another window while this one holds an unsent draft.
      const local = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: local.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession(entry)
      store.setDraft(tab.key, 'unsent'); await local.manager.closeSession(tab.sessionId)
      for (let i = 0; i < 10; i++) await tick()
      assert.equal(store.getState().tabs[tab.key].binding, null)
      const layout = store.buildLayoutSnapshot(); store.dispose()
      assert.deepEqual(layout.sessions, [entry], 'the saved layout keeps the history reference, not only the cwd')
      assert.deepEqual(await restoreOpens(local, layout, { host: { kind: 'local' } }), [reference])

      // Missing from the host's list after a reconnect.
      const remote = createHostHarness('remote-1'), role = { hostId: 'remote-1', hostName: 'Host', state: 'connected', access: 'control' }
      let windowListener
      const options = { host: { kind: 'remote', hostId: 'remote-1' }, remoteWindow: role, onWindowChanged: cb => { windowListener = cb; return () => {} } }
      const viewer = new AgentStore({ api: remote.api, bootstrap: createBootstrapMock('initialized', { sessions: [entry] }), ...options })
      await viewer.initialize()
      const remoteTab = Object.values(viewer.getState().tabs)[0]
      windowListener({ ...role, state: 'reconnecting' }); await remote.manager.closeSession(remoteTab.sessionId)
      windowListener({ ...role, resync: true }); await tick(); await tick()
      assert.equal(viewer.getState().tabs[remoteTab.key].unavailableReason, 'missing-on-host')
      const remoteLayout = viewer.buildLayoutSnapshot(); viewer.dispose()
      assert.deepEqual(remoteLayout.sessions, [entry])
      assert.deepEqual(await restoreOpens(remote, remoteLayout, options), [reference])
    })

    await check('initial remote role is awaited, later push beats stale getWindow, and reconnect/promotion never open writers', async () => {
      const h=createHostHarness('remote-initial'),role=deferred();let changed,lists=0
      const list=h.api.list;h.api.list=()=>{lists++;return list()}
      await h.manager.openOrAttach({agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/host',reference:{agentBackendId:'fixture-a',profileId:'test-profile',locator:'urn:hist-1'}},()=> 'host-live',{assertCurrent(){}})
      const boot=createBootstrapMock('initialized',{sessions:[{agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/must-not-open'}]})
      const store=new AgentStore({host:{kind:'remote',hostId:'remote-initial'},api:h.api,bootstrap:boot,getRemoteWindow:()=>role.promise,onWindowChanged:listener=>{changed=listener;return()=>{}}})
      const initial=store.initialize();await tick();await store.refreshBootstrap();assert.equal(h.calls.some(c=>c[0]==='open'),false)
      changed({hostId:'remote-initial',hostName:'Host',state:'connected',access:'read-only'})
      role.resolve({hostId:'remote-initial',hostName:'Host',state:'connected',access:'control'});await initial
      assert.equal(store.getState().readOnly,true);assert.equal(store.getState().connected,true);assert.equal(store.getState().bootstrap.phase,'ready');assert.equal(await store.persistLayout(),false)
      const ready=store.getState().bootstrap
      await store.handleBootstrapView({phase:'initialized',scope:'remote',notices:[],version:ready.version,layout:{sessions:[]}})
      assert.equal(store.getState().bootstrap.phase,'ready','late initialized response must not roll back ready')
      assert.equal(h.calls.some(c=>c[0]==='open'),false)
      const tab=Object.values(store.getState().tabs).find(tab=>tab.binding);assert.ok(tab)
      changed({hostId:'remote-initial',hostName:'Host',state:'reconnecting',access:'read-only'});await tick();assert.equal(store.getState().tabs[tab.key].synchronization.status,'resync-required')
      const listsBefore=lists;h.calls.length=0;changed({hostId:'remote-initial',hostName:'Host',state:'connected',access:'control',resync:true});await tick();await tick()
      assert.equal(store.getState().readOnly,false);assert.equal(h.calls.some(c=>c[0]==='open'),false);assert.ok(lists>listsBefore)
      store.dispose()
    })
    await check('initial remote controller restores once only after initial getWindow resolves',async()=>{
      const h=createHostHarness('initial-control'),role=deferred(),freshRole=deferred();let roleReads=0
      const store=new AgentStore({host:{kind:'remote',hostId:'initial-control'},api:h.api,bootstrap:createBootstrapMock('initialized',{sessions:[{agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/first'}]}),getRemoteWindow:()=>++roleReads===1?role.promise:freshRole.promise})
      const initializing=store.initialize();await tick();assert.equal(h.calls.some(c=>c[0]==='open'),false)
      role.resolve({hostId:'initial-control',hostName:'Host',state:'connected',access:'control'});await initializing;await store.initialize()
      assert.equal(h.calls.filter(c=>c[0]==='open').length,1);store.dispose()
      assert.equal(store.getState().readOnly,true);assert.equal(store.getState().connected,false)
      const remount=store.initialize();await tick();await store.refreshBootstrap();assert.equal(h.calls.filter(c=>c[0]==='open').length,1)
      freshRole.resolve({hostId:'initial-control',hostName:'Host',state:'connected',access:'read-only'});await remount
      assert.equal(store.getState().readOnly,true);assert.equal(h.calls.filter(c=>c[0]==='open').length,1);store.dispose()
    })
    await check('viewer history click matches list/historyResolve only and NEVER calls open', async () => {
      const h = createHostHarness('remote-viewer')
      const liveRef = { agentBackendId: 'fixture-a', profileId: 'test-profile', locator: 'urn:hist-1' }
      const aliasRef = { agentBackendId: 'fixture-a', profileId: 'test-profile', locator: 'urn:alias-1' }
      const closedRef = { agentBackendId: 'fixture-a', profileId: 'test-profile', locator: 'urn:hist-2' }
      // Host opens liveRef before viewer connects
      await h.manager.openOrAttach({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work/one', reference: liveRef }, () => 'live-1', { assertCurrent() {} })

      let windowListener
      const bootstrap = createBootstrapMock('initialized', {
        sessions: [{ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/never-open' }],
      })
      const store = new AgentStore({
        host: { kind: 'remote', hostId: 'remote-viewer' },
        api: h.api,
        bootstrap,
        remoteWindow: { hostId: 'remote-viewer', hostName: 'Host', state: 'connected', access: 'read-only' },
        onWindowChanged: cb => {
          windowListener = cb
          return () => {}
        },
      })
      await store.initialize()
      assert.equal(h.calls.some(c => Array.isArray(c) && c[0] === 'open'), false, 'viewer must never restore/open layout')

      // Click closed history -> rejected locally, zero open() calls
      h.calls.length = 0
      const denied = await store.openHistoryEntry(closedRef, '/work/two')
      assert.equal(denied, null)
      assert.equal(store.getState().globalError.code, 'readonly-cannot-open')
      assert.equal(h.calls.some(c => Array.isArray(c) && c[0] === 'open'), false)

      // Click alias ref matching live session via historyResolve -> attaches read-only without calling open
      const attached = await store.openHistoryEntry(aliasRef, '/work/one')
      assert.equal(attached.sessionId, 'live-1')
      assert.equal(h.calls.some(c => Array.isArray(c) && c[0] === 'open'), false)

      // Promoting viewer -> control must NOT replay initial layout restore
      h.calls.length = 0
      windowListener({ hostId: 'remote-viewer', hostName: 'Host', state: 'connected', access: 'control' })
      await tick()
      assert.equal(h.calls.some(c => Array.isArray(c) && c[0] === 'open'), false)
      store.dispose()
    })

    await check('draft receipt revision concurrency preserves newer text (even identical) and newly added images', async () => {
      const h = createHostHarness()
      const gate = deferred()
      const origSubmit = h.api.submit
      h.api.submit = async req => {
        await gate.promise
        return origSubmit(req)
      }
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })

      const imgOld = { mimeType: 'image/png', data: 'AQID' }
      const imgNew = { mimeType: 'image/png', data: 'Ag==' }
      store.setDraft(tab.key, 'same text')
      store.setPendingImages(tab.key, [imgOld])

      const inflight = store.submitDraft(tab.key, '(Image)')
      // User edits text to something else and back to exact same text while inflight, and adds imgNew
      store.setDraft(tab.key, 'intermediate')
      store.setDraft(tab.key, 'same text')
      store.setPendingImages(tab.key, prev => [...prev, imgNew])

      gate.resolve()
      await inflight

      assert.equal(store.getState().tabs[tab.key].ui.draft, 'same text')
      assert.deepEqual(store.getState().tabs[tab.key].ui.pendingImages, [imgNew])
      store.dispose()
    })

    await check('/compact keeps draft/images when unsupported, gated, or carrying images, and clears only on matching-revision success', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      const session = h.sessionsById.get(tab.sessionId)

      // 1. Fixture starts with compaction = unsupported
      store.setDraft(tab.key, '/compact keep facts')
      await assert.rejects(store.submitDraft(tab.key), /unsupported|not supported/i)
      assert.equal(store.getState().tabs[tab.key].ui.draft, '/compact keep facts')

      // 2. Enable compaction capability, but attach an image -> still rejected, input kept
      const caps = fixtureCapabilities()
      caps.optional.compaction.level = 'supported'
      session.replaceCapabilities(caps)
      const img = { mimeType: 'image/png', data: 'AQID' }
      store.setPendingImages(tab.key, [img])
      await assert.rejects(store.submitDraft(tab.key))
      assert.equal(store.getState().tabs[tab.key].ui.draft, '/compact keep facts')
      assert.deepEqual(store.getState().tabs[tab.key].ui.pendingImages, [img])

      // 3. Remove image, gate via pending interaction -> rejected, input kept
      store.setPendingImages(tab.key, [])
      session.request({
        id: 'pending-q',
        kind: 'feedback',
        status: 'pending',
        title: 'Block compact',
        fields: [{ id: 'ok', kind: 'confirm', label: 'OK', required: true }],
      })
      await assert.rejects(store.submitDraft(tab.key))
      assert.equal(store.getState().tabs[tab.key].ui.draft, '/compact keep facts')

      // 4. Answer interaction so idle & clear -> /compact succeeds and clears draft!
      await store.answerInteraction(tab.key, 'pending-q', { kind: 'submit', values: { ok: true } })
      session.settle('completed')
      await store.submitDraft(tab.key)
      assert.equal(store.getState().tabs[tab.key].ui.draft, '')
      assert.equal(h.calls.filter(c => Array.isArray(c) && c[0] === 'compact').length, 1)

      // 5. Unprotected execution backend requires explicit consent before /compact or triggerCompact
      const unprotectedCaps = fixtureCapabilities()
      unprotectedCaps.optional.compaction.level = 'supported'
      unprotectedCaps.safety.preExecutionGate.level = 'unsupported'
      session.replaceCapabilities(unprotectedCaps)
      store.setDraft(tab.key, '/compact after consent')
      await assert.rejects(store.submitDraft(tab.key))
      assert.equal(store.getState().tabs[tab.key].ui.needsUnprotectedConfirmation, true)
      assert.deepEqual(store.getState().tabs[tab.key].ui.operationError, { kind: 'ui', code: 'unprotected-consent-required' })
      assert.equal(store.getState().tabs[tab.key].ui.draft, '/compact after consent')
      await assert.rejects(store.triggerCompact(tab.key, 'via button'))
      assert.equal(store.getState().tabs[tab.key].ui.needsUnprotectedConfirmation, true)
      assert.equal(h.calls.filter(c => Array.isArray(c) && c[0] === 'compact').length, 1)

      assert.equal(await store.acknowledgeUnprotectedExecution(tab.key), true)
      await store.triggerCompact(tab.key, 'via button')
      assert.equal(h.calls.filter(c => Array.isArray(c) && c[0] === 'compact').length, 2)
      await store.submitDraft(tab.key)
      assert.equal(store.getState().tabs[tab.key].ui.draft, '')
      assert.equal(h.calls.filter(c => Array.isArray(c) && c[0] === 'compact').length, 3)
      store.dispose()
    })

    await check('Stop consumes returnedMessages receipt once into draft/images and never replays from snapshots', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      const session = h.sessionsById.get(tab.sessionId)

      store.setDraft(tab.key, 'existing draft')
      session.setCancellationResult({
        status: 'confirmed',
        returnedMessages: [
          { kind: 'follow-up', text: 'returned-1', images: [{ mimeType: 'image/png', data: 'AQID' }] },
          { kind: 'steer', text: 'returned-2' },
        ],
      })

      await store.cancelSession(tab.key)
      assert.equal(store.getState().tabs[tab.key].ui.draft, 'existing draft\n\nreturned-1\n\nreturned-2')
      assert.equal(store.getState().tabs[tab.key].ui.pendingImages.length, 1)

      // Manual resync / second cancel with no returnedMessages must NOT duplicate returned text
      await store.manualResync(tab.key)
      await store.cancelSession(tab.key)
      assert.equal(store.getState().tabs[tab.key].ui.draft, 'existing draft\n\nreturned-1\n\nreturned-2')
      assert.equal(store.getState().tabs[tab.key].ui.pendingImages.length, 1)
      store.dispose()
    })

    await check('real registerAgentStateApi + createAgentBootstrap + createAgentBootstrapPort enforces leased restore, remote close/reopen preservation, placeholder tabs, and stale autosave rejection', async () => {
      const h = createHostHarness()
      const stateDir = fs.mkdtempSync(path.join(tmp, 'real-bootstrap-'))
      const stateStore = createAgentStateStore(stateDir)
      const importer = createLegacyAgentImport(stateDir)
      const paired = new Set(['remote-h1'])
      const bootstrap = createAgentBootstrap(stateDir, {
        isPairedHost: id => paired.has(id),
        store: stateStore,
        importer,
      })
      const registry = new ApiRegistry()
      const stateEmitter = new EventEmitter()
      const windowHosts = {
        w1: { kind: 'local' },
        w2: { kind: 'local' },
        r1: { kind: 'remote', hostId: 'remote-h1' },
        r2: { kind: 'remote', hostId: 'remote-h1' },
      }
      const deadWindows = new Set()
      const registration = registerAgentStateApi({
        api: registry,
        bootstrap,
        requireLocal: caller => {
          if (deadWindows.has(caller.owner)) throw new Error('closed')
        },
        windowHost: caller => windowHosts[caller.owner],
        emitLocal: (caller, channel) => stateEmitter.emit(caller.owner, channel),
      })

      const makeStateClient = owner => {
        const caller = { kind: 'local', owner, sender: {}, mainFrame: true }
        const client = {
          onChanged: listener => {
            const fn = channel => {
              if (channel === AGENT_STATE_CHANGED) listener()
            }
            stateEmitter.on(owner, fn)
            return () => stateEmitter.off(owner, fn)
          },
        }
        for (const [method, channel] of Object.entries(AGENT_STATE_CHANNELS)) {
          client[method] = (...args) => registry.invoke(channel, caller, args)
        }
        return createAgentBootstrapPort(client)
      }

      // Seed initialized spi-agent-state.json with 1 missing-ref entry + 1 no-ref entry for local,
      // and 1 no-ref + 1 saved-ref entry for remote-h1.
      await bootstrap.prepare()
      const missingRef = { agentBackendId: 'fixture-a', profileId: 'test-profile', locator: 'urn:missing-ref' }
      const okRef = { agentBackendId: 'fixture-a', profileId: 'test-profile', locator: 'urn:ok-ref' }
      stateStore.saveLayout({ kind: 'local' }, {
        viewMode: 'dir',
        sessions: [
          { agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/missing', reference: missingRef },
          { agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/fresh-local' },
        ],
      })
      stateStore.saveLayout({ kind: 'remote', hostId: 'remote-h1' }, {
        viewMode: 'recent',
        sessions: [
          { agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/remote-noref' },
          { agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/remote-ref', reference: okRef },
        ],
      })

      let failMissingRef = true
      const origOpen = h.api.open
      h.api.open = async req => {
        if (req.reference?.locator === 'urn:missing-ref' && failMissingRef) {
          return { ok: false, error: { code: 'unavailable' } }
        }
        return origOpen(req)
      }

      // Hold the local restore claim via a gate so window 2 collides on beginRestore -> 'held'
      const openGate = deferred()
      const firstOpenRef = h.api.open
      let gated = false
      h.api.open = async req => {
        if (req.cwd === '/fresh-local' && !gated) {
          gated = true
          await openGate.promise
        }
        return firstOpenRef(req)
      }

      const w1Port = makeStateClient('w1')
      const w2Port = makeStateClient('w2')
      const store1 = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: w1Port })
      const store2 = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: w2Port })

      const init1 = store1.initialize()
      await tick()
      // Window 2 initializes while Window 1 holds restore transaction -> Window 2 NEVER calls open!
      const callsBeforeW2 = h.calls.filter(c => Array.isArray(c) && c[0] === 'open').length
      await store2.initialize()
      const callsAfterW2 = h.calls.filter(c => Array.isArray(c) && c[0] === 'open').length
      assert.equal(callsAfterW2, callsBeforeW2, 'second window must not open entries without claims')

      openGate.resolve()
      await init1
      await tick()
      await tick()

      assert.equal(store1.getState().bootstrap.phase, 'ready')
      const tabs1 = Object.values(store1.getState().tabs)
      const placeholder = tabs1.find(t => t.unavailableReason === 'restore-failed')
      const liveTab = tabs1.find(t => t.binding !== null)
      assert.ok(placeholder?.unavailableItemId)
      assert.ok(liveTab)
      assert.deepEqual(store1.buildLayoutSnapshot().sessions.map(s => ('unavailableItemId' in s ? 'placeholder' : s.cwd)), ['placeholder', '/fresh-local'])

      // Stale autosave version is rejected without queuing/replaying, and placeholder survives autosave
      const diskBefore = stateStore.read().state.local.layout.sessions
      assert.equal(diskBefore.length, 2)
      assert.equal(await store1.persistLayout(), true)
      assert.equal(stateStore.read().state.local.layout.sessions.length, 2, 'placeholder protects failed saved ref on autosave')

      // Stale version injection fails cleanly (dropped, not replayed)
      const bogusVersion = store1.getState().bootstrap.version - 1
      const staleAcquire = await w1Port.acquireAutosave(bogusVersion)
      assert.equal(staleAcquire.status, 'rejected')
      assert.equal(staleAcquire.reason, 'stale-version')

      // Retry unavailable tab when backend recovers -> replaces placeholder with live session
      failMissingRef = false
      assert.equal(await store1.retryUnavailableTab(placeholder.key), true)
      assert.equal(Object.values(store1.getState().tabs).every(t => t.binding !== null), true)

      // Now test remote host close/reopen mid-restore: no-ref entry must NEVER be reopened!
      const remoteHost = { kind: 'remote', hostId: 'remote-h1' }
      const r1ApiCalls = []
      const remoteApi = {
        ...h.api,
        open: async req => {
          r1ApiCalls.push(req)
          return origOpen(req)
        },
      }
      const r1Gate = deferred()
      let gatedRemote = false
      remoteApi.open = async req => {
        r1ApiCalls.push(req)
        if (req.cwd === '/remote-noref' && !gatedRemote) {
          gatedRemote = true
          await r1Gate.promise
        }
        return origOpen(req)
      }
      const r1Store = new AgentStore({
        host: remoteHost,
        api: remoteApi,
        bootstrap: makeStateClient('r1'),
        remoteWindow: { hostId: 'remote-h1', hostName: 'H1', state: 'connected', access: 'control' },
      })
      const r1Init = r1Store.initialize()
      await tick()
      // Close r1 window mid-restore while /remote-noref was claimed and /remote-ref was pending!
      deadWindows.add('r1')
      registration.release('r1')
      r1Store.dispose()
      r1Gate.resolve()
      await r1Init

      // Reopen remote host in r2: /remote-noref MUST stay unavailable (never reopened!), /remote-ref can still restore!
      r1ApiCalls.length = 0
      const r2Store = new AgentStore({
        host: remoteHost,
        api: remoteApi,
        bootstrap: makeStateClient('r2'),
        remoteWindow: { hostId: 'remote-h1', hostName: 'H1', state: 'connected', access: 'control' },
      })
      await r2Store.initialize()
      await tick()
      await tick()
      assert.equal(r1ApiCalls.some(req => req.cwd === '/remote-noref'), false, 'reopened remote window must NEVER reopen claimed no-ref entry')
      assert.equal(r1ApiCalls.some(req => req.cwd === '/remote-ref'), true)
      const r2Tabs = Object.values(r2Store.getState().tabs)
      const r2Unavailable = r2Tabs.find(t => t.unavailableReason === 'restore-failed')
      assert.ok(r2Unavailable?.unavailableItemId)

      // Explicit discard removes the unavailable placeholder cleanly
      assert.equal(await r2Store.discardUnavailableTab(r2Unavailable.key), true)
      assert.equal(r2Store.getState().tabs[r2Unavailable.key], undefined)

      store1.dispose()
      store2.dispose()
      r2Store.dispose()
      registration.close()
    })

    await check('server-issued executionConsent/acknowledgeExecution blocks implicit consent, handles failure and generation change', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      const session = h.sessionsById.get(tab.sessionId)
      const caps = fixtureCapabilities()
      caps.safety.preExecutionGate.level = 'unsupported'
      session.replaceCapabilities(caps)

      // 1. Zero implicit confirmation: submitting without explicit click fails and sends no consent calls
      store.setDraft(tab.key, 'needs consent')
      await assert.rejects(store.submitDraft(tab.key))
      assert.equal(store.getState().tabs[tab.key].ui.needsUnprotectedConfirmation, true)
      assert.equal(store.getState().tabs[tab.key].ui.unprotectedConsentGeneration, undefined)
      assert.equal(h.calls.some(c => Array.isArray(c) && c[0] === 'executionConsent'), false)

      // 2. executionConsent failure does NOT grant UI consent
      const origConsent = h.api.executionConsent
      h.api.executionConsent = async () => ({ ok: false, error: { code: 'unavailable' } })
      assert.equal(await store.acknowledgeUnprotectedExecution(tab.key), false)
      assert.equal(store.getState().tabs[tab.key].ui.unprotectedConsentGeneration, undefined)
      h.api.executionConsent = origConsent

      // 3. acknowledgeExecution failure does NOT grant UI consent
      const origAck = h.api.acknowledgeExecution
      h.api.acknowledgeExecution = async () => ({ ok: false, error: { code: 'conflict' } })
      assert.equal(await store.acknowledgeUnprotectedExecution(tab.key), false)
      assert.equal(store.getState().tabs[tab.key].ui.unprotectedConsentGeneration, undefined)
      h.api.acknowledgeExecution = origAck

      // 4. Generation change mid-flight does NOT grant UI consent to old or new generation
      const gate = deferred()
      h.api.acknowledgeExecution = async req => {
        await gate.promise
        return origAck(req)
      }
      const pendingAck = store.acknowledgeUnprotectedExecution(tab.key)
      await tick()
      const replaced = await h.manager.recover({ sessionId: tab.sessionId, generation: tab.binding.generation }, { assertCurrent() {} })
      await tick()
      gate.resolve()
      assert.equal(await pendingAck, false)
      assert.equal(store.getState().tabs[tab.key].binding.generation, replaced.generation)
      assert.equal(store.getState().tabs[tab.key].ui.unprotectedConsentGeneration, undefined)

      // 5. Successful explicit consent on current generation unlocks submission once for that generation
      h.api.acknowledgeExecution = origAck
      h.sessionsById.get(tab.sessionId).replaceCapabilities(caps)
      await tick()
      assert.equal(await store.acknowledgeUnprotectedExecution(tab.key), true)
      assert.equal(store.getState().tabs[tab.key].ui.unprotectedConsentGeneration, replaced.generation)
      await store.submitDraft(tab.key)
      assert.equal(store.getState().tabs[tab.key].ui.draft, '')
      store.dispose()
    })

    await check('real agentTerminals controller ACKs every consumed packet seq (not 16384 increments)', async () => {
      const h = createHostHarness()
      const acks = []
      const termEmitter = new EventEmitter()
      const terminalLocalApi = {
        open: async req => ({
          ok: true,
          value: {
            sessionId: req.target.sessionId,
            generation: req.target.generation,
            terminalId: 'term-pkt-1',
            attachmentToken: 'tok-pkt-1',
            cwd: '/work',
            shell: '/bin/sh',
            pid: 999,
            cols: req.cols,
            rows: req.rows,
          },
        }),
        attach: async req => ({
          ok: true,
          value: {
            sessionId: req.target.sessionId,
            generation: req.target.generation,
            terminalId: req.terminalId,
            attachmentToken: 'tok-pkt-1',
            cwd: '/work',
            shell: '/bin/sh',
            pid: 999,
            cols: 80,
            rows: 12,
            history: '',
            seq: 0,
          },
        }),
        get: async () => ({ ok: true, value: null }),
        close: async () => ({ ok: true, value: undefined }),
        write: _req => {},
        resize: _req => {},
        acknowledge: req => {
          acks.push(req.seq)
        },
        onEvent: listener => {
          termEmitter.on('ev', listener)
          return () => termEmitter.off('ev', listener)
        },
      }
      const store = new AgentStore({
        host: { kind: 'local' },
        api: h.api,
        bootstrap: createBootstrapMock(),
        terminalApi: terminalLocalApi,
      })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      await store.toggleTerminal(tab.key)
      const target = { sessionId: tab.sessionId, generation: tab.binding.generation }

      const written = []
      const conn = store.terminalController.connect(target, {
        write: (data, done) => {
          written.push(data)
          done()
        },
      })
      await tick()
      for (const seq of [1, 2, 3]) {
        termEmitter.emit('ev', {
          type: 'data',
          sessionId: target.sessionId,
          generation: target.generation,
          terminalId: 'term-pkt-1',
          attachmentToken: 'tok-pkt-1',
          seq,
          data: `pkt-${seq}`,
        })
      }
      assert.deepEqual(written, ['pkt-1', 'pkt-2', 'pkt-3'])
      assert.deepEqual(acks, [1, 2, 3], 'must ACK every consumed packet seq, not byte offsets')
      conn.dispose()
      store.dispose()
    })

    await check('a session closed elsewhere keeps an unsent draft as a placeholder; closing it here still removes the tab', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const kept = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      const local = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      const empty = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      store.setDraft(kept.key, 'unsent words'); store.setDraft(local.key, 'also unsent')
      await h.manager.closeSession(kept.sessionId); await h.manager.closeSession(empty.sessionId)
      for (let i = 0; i < 10; i++) await tick()
      const placeholder = store.getState().tabs[kept.key]
      assert.ok(placeholder); assert.equal(placeholder.binding, null); assert.equal(placeholder.unavailableReason, 'missing-on-host'); assert.equal(placeholder.ui.draft, 'unsent words')
      assert.equal(store.getState().tabs[empty.key], undefined, 'nothing to keep: the tab goes away as before')
      assert.equal(await store.closeTab(local.key), true); assert.equal(store.getState().tabs[local.key], undefined)
      assert.equal(await store.closeTab(kept.key), true); assert.equal(store.getState().tabs[kept.key], undefined)
      store.dispose()
    })

    await check('a draft-keeping placeholder left by a host close can be reopened and carries its draft and images to the live tab', async () => {
      const reference = { agentBackendId: 'fixture-a', profileId: 'test-profile', locator: 'urn:hist-1' }
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work', reference })
      const image = { mimeType: 'image/png', data: 'AAAA' }
      store.setDraft(tab.key, 'unsent words')
      store.setPendingImages(tab.key, () => [image])
      store.setSendMode(tab.key, 'steer')
      await h.manager.closeSession(tab.sessionId)
      for (let i = 0; i < 10; i++) await tick()
      const dead = store.getState().tabs[tab.key]
      assert.equal(dead.binding, null)
      assert.equal(dead.restoreReference.locator, reference.locator)

      assert.equal(await store.reopenDetachedTab('no-such-tab'), null)
      const open = h.api.open; let release, opens = 0
      const gate = new Promise(resolve => { release = resolve })
      h.api.open = async (...args) => { opens++; await gate; return open(...args) }
      const first = store.reopenDetachedTab(tab.key), second = store.reopenDetachedTab(tab.key)
      assert.equal(first, second, 'double-click joins one reopen and cannot duplicate the draft')
      await tick(); store.setDraft(tab.key, 'latest words typed while reopening')
      release(); const reopened = await first; await second
      assert.equal(opens, 1)
      assert.ok(reopened?.binding, 'the placeholder becomes a live session again')
      assert.equal(reopened.binding.identity.reference.locator, reference.locator)
      const state = store.getState()
      const withRef = Object.values(state.tabs).filter(item => (item.binding?.identity.reference ?? item.restoreReference)?.locator === reference.locator)
      assert.equal(withRef.length, 1, 'no dead duplicate is left behind')
      assert.equal(withRef[0].binding !== null, true)
      assert.equal(withRef[0].ui.draft, 'latest words typed while reopening', 'the latest unsent draft is migrated, not an earlier snapshot')
      assert.deepEqual(withRef[0].ui.pendingImages, [image])
      assert.equal(withRef[0].ui.sendMode, 'steer')
      assert.equal(state.activeTabKey, withRef[0].key)
      assert.equal(state.tabOrder.length, 1)
      assert.equal(await store.reopenDetachedTab(withRef[0].key), null, 'a live tab is not a reopen target')

      // A failing open leaves the placeholder, with its draft, in place.
      await h.manager.closeSession(withRef[0].sessionId)
      for (let i = 0; i < 10; i++) await tick()
      const failing = Object.values(store.getState().tabs).find(item => item.binding === null)
      assert.ok(failing, 'draft still keeps a placeholder after the second close')
      h.api.open = async () => ({ ok: false, error: { code: 'unavailable' } })
      assert.equal(await store.reopenDetachedTab(failing.key), null)
      assert.equal(store.getState().tabs[failing.key].ui.draft, 'latest words typed while reopening')
      store.dispose()
    })

    await check('a dropped event is repaired from host replay with one eventsSince request, not one per later event', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      await tick()
      const session = h.sessionsById.get(tab.sessionId), emit = h.emitter.emit.bind(h.emitter)
      let drop = true
      h.emitter.emit = (name, ...args) => { if (name === 'event' && drop) { drop = false; return true } return emit(name, ...args) }
      for (const name of ['one', 'two', 'three']) { session.state.displayName = name; session.publishState() }
      for (let i = 0; i < 20; i++) await tick()
      assert.equal(h.calls.filter(call => Array.isArray(call) && call[0] === 'eventsSince').length, 1)
      const current = store.getState().tabs[tab.key]
      assert.equal(current.synchronization.status, 'ready'); assert.equal(current.snapshot.state.displayName, 'three')
      store.dispose()
    })

    await check('stream progress updates state immediately, preserves identities and notifies once per fixed 50ms window', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      await tick()
      const session = h.sessionsById.get(tab.sessionId)
      session.replaceMessage({ id: 'old', role: 'assistant', complete: true, blocks: [{ id: 'old-text', messageId: 'old', kind: 'text', text: 'unchanged', complete: true }] })
      session.replaceMessage({ id: 'stream', role: 'assistant', complete: false, blocks: [{ id: 'text', messageId: 'stream', kind: 'text', text: '', complete: false }] })
      const read = () => store.getState().tabs[tab.key]
      const retained = read().snapshot.messages[0]
      const { mock } = require('node:test')
      const notifications = []
      const off = store.subscribe(() => notifications.push(read().snapshot.messages[1].blocks[0].text))
      mock.timers.enable({ apis: ['setTimeout'] })
      try {
        for (let i = 0; i < 100; i++) session.appendText('stream', 'text', 'x')
        assert.equal(read().snapshot.messages[1].blocks[0].text, 'x'.repeat(100))
        assert.strictEqual(read().snapshot.messages[0], retained)
        assert.equal(notifications.length, 0)
        mock.timers.tick(49)
        session.appendText('stream', 'text', 'y')
        mock.timers.tick(1)
        assert.deepEqual(notifications, ['x'.repeat(100) + 'y'], 'later progress must not reset the deadline')
        session.replaceBlock('stream', { id: 'text', messageId: 'stream', kind: 'text', text: 'replacement', complete: false })
        assert.equal(read().snapshot.messages[1].blocks[0].text, 'replacement')
        assert.equal(notifications.length, 1)
        mock.timers.tick(50)
        assert.equal(notifications.length, 2)
        session.appendText('stream', 'text', ' draft')
        store.setDraft(tab.key, '中文组字')
        assert.equal(read().ui.draft, '中文组字')
        assert.equal(notifications.length, 3, 'controlled input and queued content notify synchronously')
        mock.timers.tick(100)
        assert.equal(notifications.length, 3, 'input flush cancels stale progress timer')
        session.appendText('stream', 'text', ' final')
        session.replaceBlock('stream', { id: 'text', messageId: 'stream', kind: 'text', text: 'complete', complete: true })
        assert.equal(notifications.at(-1), 'complete', 'completion is immediate')
        mock.timers.tick(100)
        assert.equal(notifications.length, 4)
      } finally { off(); store.dispose(); mock.timers.reset() }
    })

    await check('progress never delays interactions, safety companions, state errors or synchronization gaps', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      await tick()
      const session = h.sessionsById.get(tab.sessionId)
      session.replaceMessage({ id: 'stream', role: 'assistant', complete: false, blocks: [{ id: 'text', messageId: 'stream', kind: 'thinking', text: '', complete: false }] })
      const { mock } = require('node:test')
      let count = 0
      const off = store.subscribe(() => count++)
      mock.timers.enable({ apis: ['setTimeout'] })
      try {
        const expectImmediate = action => {
          session.appendText('stream', 'text', 'x')
          const before = count
          action()
          assert.ok(count > before)
          const after = count
          mock.timers.tick(50)
          assert.equal(count, after, 'immediate update cancels pending progress')
        }
        expectImmediate(() => session.publishState())
        const emit = h.emitter.emit
        h.emitter.emit = function (name, ...args) {
          if (name === 'event' && args[0].change.type === 'block') {
            h.emitter.emit = emit
            const automation = store.getState().tabs[tab.key].snapshot.automation
            args[0] = { ...args[0], automation: { ...automation, effective: !automation.effective } }
          }
          return emit.call(this, name, ...args)
        }
        const beforeCompanion = count
        session.appendText('stream', 'text', 'safety companion')
        assert.ok(count > beforeCompanion, 'content with changed atomic automation must notify immediately')
        expectImmediate(() => session.emit({ type: 'notification', notification: { id: 'warning', level: 'warning', message: 'warning' } }))
        expectImmediate(() => session.emit({ type: 'interaction', operation: 'replace', interaction: { id: 'feedback', kind: 'feedback', status: 'pending', title: 'Confirm', fields: [{ id: 'confirm', kind: 'confirm', label: 'Confirm', required: true }] } }))
        expectImmediate(() => session.emit({ type: 'diagnostic', code: 'test', category: 'transport' }))
        expectImmediate(() => h.manager.observeAutomation('fixture-a', tab.sessionId, true))
        session.appendText('stream', 'text', 'queued')
        const before = count
        const current = store.getState().tabs[tab.key].snapshot
        h.emitter.emit('event', { agentBackendId: 'fixture-a', profileId: 'test-profile', sessionId: tab.sessionId, generation: current.generation, previousRevision: current.revision + 1, revision: current.revision + 2, change: { type: 'block', operation: 'append', messageId: 'stream', blockId: 'text', text: 'gap' } })
        assert.ok(count > before)
        assert.equal(store.getState().tabs[tab.key].synchronization.status, 'resync-required')
      } finally { off(); store.dispose(); mock.timers.reset() }
    })

    await check('tool parameters/output coalesce across sessions; input and disposal flush or cancel presentation only', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tabs = []
      for (const cwd of ['/one', '/two']) {
        const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd })
        const session = h.sessionsById.get(tab.sessionId)
        session.replaceMessage({ id: 'tool-message', role: 'assistant', complete: false, blocks: [{ id: 'call', messageId: 'tool-message', kind: 'tool-call', toolCallId: 'tool', name: 'bash', inputText: '', complete: false }] })
        tabs.push({ tab, session })
      }
      await tick()
      const { mock } = require('node:test')
      let count = 0
      const off = store.subscribe(() => count++)
      mock.timers.enable({ apis: ['setTimeout'] })
      try {
        for (const { session } of tabs) session.replaceBlock('tool-message', { id: 'call', messageId: 'tool-message', kind: 'tool-call', toolCallId: 'tool', name: 'bash', inputText: '{"command":', complete: false })
        assert.equal(count, 0)
        mock.timers.tick(50)
        assert.equal(count, 1)
        const { tab, session } = tabs[0]
        session.replaceTool({ id: 'tool', messageId: 'tool-message', blockId: 'call', name: 'bash', input: {}, status: 'running', output: [{ id: 'out', toolCallId: 'tool', kind: 'text', text: '' }], fileChanges: [] })
        const baseline = count
        session.replaceTool({ id: 'tool', messageId: 'tool-message', blockId: 'call', name: 'bash', input: {}, status: 'running', output: [{ id: 'out', toolCallId: 'tool', kind: 'text', text: 'progress ' }], fileChanges: [] })
        assert.equal(count, baseline, 'running-to-running tool progress is deferred')
        session.emit({ type: 'tool-output', operation: 'append', toolCallId: 'tool', blockId: 'out', text: 'latest' })
        assert.equal(count, baseline)
        assert.equal(store.getState().tabs[tab.key].snapshot.tools[0].output[0].text, 'progress latest')
        store.setDraft(tabs[1].tab.key, 'other session')
        assert.equal(count, baseline + 1)
        session.emit({ type: 'tool-output', operation: 'append', toolCallId: 'tool', blockId: 'out', text: ' before dispose' })
        store.dispose()
        const disposed = count
        mock.timers.tick(500)
        assert.equal(count, disposed, 'disposed store has no deferred callback')
        assert.ok(store.getState().tabs[tab.key].snapshot.tools[0].output[0].text.endsWith('before dispose'))
      } finally { off(); store.dispose(); mock.timers.reset() }
    })

    await check('interaction anchors stay at their execution/message, retain over 50 visible audits, and prune with compacted content', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      const session = h.sessionsById.get(tab.sessionId)
      const ui = () => store.getState().tabs[tab.key].ui
      try {
        for (let i = 0; i < 60; i++) {
          session.replaceMessage({ id: 'm-' + i, role: 'assistant', complete: true, blocks: [{ id: 'b-' + i, messageId: 'm-' + i, kind: 'tool-call', toolCallId: 't-' + i, name: 'bash', inputText: '{}', complete: true }] })
          session.emit({ type: 'interaction-result', result: { id: 'r-' + i, toolCallId: 't-' + i, toolName: 'bash', resolution: 'auto-allow-once' } })
        }
        assert.equal(Object.keys(ui().interactionResolutions).length, 60)
        assert.deepEqual(ui().interactionAnchors['r-0'], { kind: 'tool', id: 't-0' })
        session.emit({ type: 'interaction', operation: 'replace', interaction: { id: 'feedback-position', kind: 'feedback', title: 'Question', status: 'pending', fields: [] } })
        assert.deepEqual(ui().interactionAnchors['feedback-position'], { kind: 'message', id: 'm-59' })
        session.replaceMessage({ id: 'later', role: 'assistant', complete: true, blocks: [{ id: 'later-text', messageId: 'later', kind: 'text', text: 'later reply', complete: true }] })
        session.emit({ type: 'interaction-result', result: { id: 'feedback-position', resolution: 'manual' } })
        session.emit({ type: 'interaction', operation: 'replace', interaction: { id: 'feedback-position', kind: 'feedback', title: 'Question', status: 'answered', fields: [] } })
        assert.deepEqual(ui().interactionAnchors['feedback-position'], { kind: 'message', id: 'm-59' }, 'answer cannot move below later prose')
        session.emit({ type: 'history', operation: 'replace', messages: [{ id: 'summary', role: 'summary', complete: true, blocks: [{ id: 'summary-text', messageId: 'summary', kind: 'text', text: 'compacted', complete: true }] }], tools: [] })
        assert.deepEqual(ui().interactionResolutions, {})
        assert.deepEqual(ui().interactionAnchors, {})
      } finally { store.dispose() }
    })

    await check('display cache prunes deleted messages/tools and large history metadata stays lightweight', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work', reference: {agentBackendId:'fixture-a',profileId:'test-profile',locator:'urn:hist-1'} })
      const session = h.sessionsById.get(tab.sessionId)

      // Seed 3 MiB history
      const bigHistory = Array.from({ length: 100 }, (_, i) => ({
        id: `big-${i}`,
        role: 'assistant',
        complete: true,
        blocks: [
          {
            id: `big-${i}:think`,
            messageId: `big-${i}`,
            kind: 'thinking',
            text: 'y'.repeat(32 * 1024),
            complete: true,
          },
        ],
      }))
      const entry = h.manager.sessions.get(tab.sessionId)
      entry.projection.receive({
        sequence: 1,
        change: { type: 'history', operation: 'replace', messages: bigHistory, tools: [] },
      })
      store.setThinkingCollapsed(tab.key, 'big-0:think', false)
      assert.equal(store.getState().tabs[tab.key].ui.collapsedThinking['big-0:think'], false)

      // Ordinary metadata must not deep-clone or scan the retained transcript per event.
      const retained = store.getState().tabs[tab.key].snapshot.messages
      assert.ok(Object.isFrozen(retained) && Object.isFrozen(retained[0].blocks))
      let wholeHistoryClones = 0
      const clone = global.structuredClone
      global.structuredClone = value => {
        if (value?.messages?.some?.(message => message.id?.startsWith('big-')) || value?.change?.snapshot?.messages?.some?.(message => message.id?.startsWith('big-'))) wholeHistoryClones++
        return clone(value)
      }
      try {
        const defensive = store.replicas.get(tab.key).snapshot()
        assert.equal(wholeHistoryClones, 1, 'positive control: explicit defensive snapshot is measured')
        assert.notStrictEqual(defensive.messages, retained)
        defensive.messages[0].blocks[0].text = 'independent mutable copy'
        assert.equal(retained[0].blocks[0].text.length, 32 * 1024)
        wholeHistoryClones = 0
        for (let sequence = 2; sequence <= 51; sequence++) {
          entry.projection.receive({ sequence, change: { type: 'state', state: {
            ready: true, execution: 'idle', compaction: { status: 'idle' }, transport: { status: 'healthy' }, displayName: 'Large History Title', options: [],
          } } })
          assert.strictEqual(store.getState().tabs[tab.key].snapshot.messages, retained)
        }
      } finally { global.structuredClone = clone }
      assert.equal(wholeHistoryClones, 0)
      assert.equal(store.getState().tabs[tab.key].snapshot.state.displayName, 'Large History Title')
      console.log('METRIC agent-store-metadata', JSON.stringify({ historyBytes: 100 * 32 * 1024, deltas: 50, wholeHistoryClones }))

      // A catalog-only name is an invalidation, never a cloned/authoritatively patched snapshot.
      const authoritative=store.getState().tabs[tab.key].snapshot,rev=store.getState().catalogRevision
      assert.ok(authoritative.identity.reference, 'positive control: rename notification must match this active durable reference')
      store.handleCatalogChanged({hostEpoch:1,revision:1,kind:'renamed',reference:authoritative.identity.reference,displayName:'Not an authoritative state'})
      assert.strictEqual(store.getState().tabs[tab.key].snapshot,authoritative)
      assert.equal(store.getState().tabs[tab.key].snapshot.state.displayName,'Large History Title');assert.equal(store.getState().catalogRevision,rev+1)

      // Replace history removing big-0 -> display cache prunes big-0:think
      entry.projection.receive({
        sequence: 52,
        change: { type: 'history', operation: 'replace', messages: [], tools: [] },
      })
      assert.equal(store.getState().tabs[tab.key].ui.collapsedThinking['big-0:think'], undefined)
      void session
      store.dispose()
    })

    await check('catalog deletion removes failed restore placeholders so later autosave cannot resurrect deleted shortcuts',async()=>{
      const h=createHostHarness(),reference={agentBackendId:'fixture-a',profileId:'test-profile',locator:'urn:missing'},other={...reference,locator:'urn:unknown-alias'}
      h.api.open=async()=>({ok:false,error:{code:'unavailable'}})
      const store=new AgentStore({host:{kind:'local'},api:h.api,bootstrap:createBootstrapMock('initialized',{sessions:[{agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/work',reference},{agentBackendId:'fixture-a',profileId:'test-profile',cwd:'/other',reference:other}]})})
      await store.initialize();assert.equal(store.getState().tabOrder.length,2)
      store.handleCatalogChanged({hostEpoch:1,revision:1,kind:'deleted',reference,affectedReferences:[reference],cleanup:'complete'})
      assert.equal(store.getState().tabOrder.length,1);assert.equal(store.getState().tabs[store.getState().tabOrder[0]].restoreReference.locator,other.locator);assert.equal(store.buildLayoutSnapshot().sessions.length,1);store.dispose()
    })

    await check('real Outbox edit/revision/pause/resume and sendMode variants (normal/priority/steer/followUp/command) work end-to-end', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      const session = h.sessionsById.get(tab.sessionId)
      const caps = fixtureCapabilities()
      caps.optional.steering.level = 'supported'
      caps.optional.followUp.level = 'supported'
      caps.optional.commands.level = 'supported'
      session.replaceCapabilities(caps)

      // Make backend busy so outbox queues items
      await session.submit({ id: 'busy-1', text: 'initial run' })
      store.setSendMode(tab.key, 'priority')
      store.setDraft(tab.key, 'priority msg')
      await store.submitDraft(tab.key)
      const item = store.getState().tabs[tab.key].snapshot.queue.items[0]
      assert.equal(item.priority, true)

      // Edit with revision concurrency
      assert.equal(await store.editOutboxMessage(tab.key, item.id, item.revision), true)
      const editingItem = store.getState().tabs[tab.key].snapshot.queue.items[0]
      assert.equal(editingItem.status, 'editing')
      // Stale revision fails cleanly with localized operationError
      assert.equal(await store.updateOutboxMessage(tab.key, item.id, item.revision, 'stale', []), false)
      assert.equal(store.getState().tabs[tab.key].ui.operationError.kind, 'operation')
      // Valid revision succeeds
      assert.equal(await store.updateOutboxMessage(tab.key, item.id, editingItem.revision, 'updated msg', []), true)
      assert.equal(store.getState().tabs[tab.key].snapshot.queue.items[0].text, 'updated msg')
      // Cancel with current revision
      const currentItem = store.getState().tabs[tab.key].snapshot.queue.items[0]
      assert.equal(await store.cancelOutboxMessage(tab.key, currentItem.id, currentItem.revision), true)
      assert.equal(store.getState().tabs[tab.key].snapshot.queue.items.length, 0)

      // Steer, followUp, and slash command invocation
      await store.refreshSessionMetadata(tab.key, { sessionId: tab.sessionId, generation: tab.binding.generation })
      store.setSendMode(tab.key, 'steer')
      store.setDraft(tab.key, 'steer now')
      await store.submitDraft(tab.key)
      assert.ok(h.calls.some(c => Array.isArray(c) && c[0] === 'steer'))

      store.setSendMode(tab.key, 'followUp')
      store.setDraft(tab.key, 'native follow')
      await store.submitDraft(tab.key)
      assert.ok(h.calls.some(c => Array.isArray(c) && c[0] === 'followUp'))

      store.setDraft(tab.key, '/help topic')
      await store.submitDraft(tab.key)
      assert.ok(h.calls.some(c => Array.isArray(c) && c[0] === 'invokeCommand' && c[1].commandId === 'opaque-command:7f19'))
      store.dispose()
    })

    await check('recovery-failed allows checkHealth and explicit closeTab; independent onBindingReplaced preserves drafts', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      const tab = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      store.setDraft(tab.key, 'keep across external replace')

      // Independent manager-pushed replacement (e.g. triggered by another window)
      const replaced = await h.manager.recover({ sessionId: tab.sessionId, generation: tab.binding.generation }, { assertCurrent() {} })
      await tick()
      await tick()
      assert.equal(store.getState().tabs[tab.key].binding.generation, replaced.generation)
      assert.equal(store.getState().tabs[tab.key].ui.draft, 'keep across external replace')

      // Failed recovery -> checkHealth reports recovery-failed -> closeTab cleans up
      h.setRecoverBehavior('fail')
      const failRes = await store.recoverSession(tab.key)
      assert.equal(failRes.ok, false)
      const health = await store.checkHealth(tab.key)
      assert.equal(health.mode, 'recovery-failed')
      assert.equal(await store.closeTab(tab.key), true)
      assert.equal(store.getState().tabs[tab.key], undefined)
      store.dispose()
    })

    await check('pure construction binds zero subscriptions; StrictMode mount -> dispose -> remount reactivates cleanly without duplicate restore', async () => {
      const h = createHostHarness()
      let eventSubs = 0
      let bindingReplacedSubs = 0
      let catalogSubs = 0
      let pinSubs = 0
      let bootstrapSubs = 0
      let windowSubs = 0
      let terminalSubs = 0
      let activeSubs = 0

      const origOnEvent = h.api.onEvent
      const origOnReplaced = h.api.onBindingReplaced
      const wrappedApi = {
        ...h.api,
        onEvent: cb => {
          eventSubs++
          activeSubs++
          const off = origOnEvent(cb)
          return () => { activeSubs--; off() }
        },
        onBindingReplaced: cb => {
          bindingReplacedSubs++
          activeSubs++
          const off = origOnReplaced(cb)
          return () => { activeSubs--; off() }
        },
        onCatalogChanged: () => { catalogSubs++; activeSubs++; return () => { activeSubs-- } },
        onPinsChanged: () => { pinSubs++; activeSubs++; return () => { activeSubs-- } },
      }
      const gate = deferred()
      let beginCount = 0
      const baseBoot = createBootstrapMock('initialized', {
        viewMode: 'dir',
        selectedDir: '/strict',
        sidebarSplit: 0.5,
        sessions: [{ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/strict' }],
      })
      const wrappedBoot = {
        ...baseBoot,
        getView: async () => {
          if (beginCount === 0) await gate.promise
          return baseBoot.getView()
        },
        beginRestore: async () => {
          beginCount++
          return baseBoot.beginRestore()
        },
        onChanged: () => { bootstrapSubs++; activeSubs++; return () => { activeSubs-- } },
      }
      const terminalMock = {
        open: async () => { throw new Error('unused') },
        attach: async () => { throw new Error('unused') },
        get: async () => null,
        close: async () => {},
        write: () => {},
        resize: () => {},
        acknowledge: () => {},
        onEvent: () => { terminalSubs++; activeSubs++; return () => { activeSubs-- } },
      }

      const store = new AgentStore({
        host: { kind: 'local' },
        api: wrappedApi,
        bootstrap: wrappedBoot,
        terminal: terminalMock,
        onWindowChanged: () => { windowSubs++; activeSubs++; return () => { activeSubs-- } },
      })

      // 1. Pure construction must register ZERO external subscriptions.
      assert.equal(eventSubs, 0)
      assert.equal(bindingReplacedSubs, 0)
      assert.equal(catalogSubs, 0)
      assert.equal(pinSubs, 0)
      assert.equal(bootstrapSubs, 0)
      assert.equal(windowSubs, 0)
      assert.equal(terminalSubs, 0)
      assert.equal(activeSubs, 0)
      assert.equal(store.terminalController, undefined)

      // 2. Simulated React.StrictMode: Mount 1 starts initialize (paused on gate) -> Dispose -> Remount 2 -> Resolve gate.
      const mount1 = store.initialize()
      assert.equal(activeSubs, 7)
      assert.ok(store.terminalController, 'mount creates terminalController')

      // StrictMode simulated unmount before mount 1 finishes
      store.dispose()
      assert.equal(activeSubs, 0, 'dispose must unsubscribe all 7 listeners')
      assert.equal(store.terminalController, undefined, 'dispose tears down terminalController')

      // StrictMode simulated remount
      beginCount = 0
      const mount2 = store.initialize()
      assert.equal(activeSubs, 7, 'remount rebinds all 7 listeners')
      assert.ok(store.terminalController, 'remount creates fresh live terminalController')

      gate.resolve()
      await Promise.all([mount1, mount2])

      // Only the remount epoch ran restore -> 1 beginRestore, 1 open, 1 tab, and idempotent repeat initialize() does nothing.
      assert.equal(beginCount, 1)
      assert.equal(h.calls.filter(c => Array.isArray(c) && c[0] === 'open').length, 1)
      assert.equal(store.getState().tabOrder.length, 1)

      await store.initialize()
      assert.equal(beginCount, 1, 'idempotent initialize within same epoch must not re-run restore')
      assert.equal(activeSubs, 7)

      store.dispose()
      assert.equal(activeSubs, 0)
    })

    await check('pending cleanup tracks cleanupId, retries ONLY cleanupDeleted without historyDelete, and clears notice when complete', async () => {
      const h = createHostHarness()
      const ref = { agentBackendId: 'fixture-a', profileId: 'test-profile', locator: 'urn:del-1' }
      const calls = []
      let cleanupOutcome = 'pending'
      h.api.cleanupDeleted = async req => {
        calls.push(['cleanupDeleted', req.cleanupId])
        if (cleanupOutcome === 'error') return { ok: false, error: { code: 'unavailable' } }
        return { ok: true, value: { reference: ref, cleanup: cleanupOutcome, ...(cleanupOutcome === 'pending' ? { cleanupId: 'cln-2' } : {}) } }
      }
      h.api.historyDelete = async () => {
        calls.push(['historyDelete'])
        return { ok: true, value: { reference: ref, cleanup: 'pending', cleanupId: 'cln-1' } }
      }

      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()

      store.recordPendingCleanup({ cleanupId: 'cln-1', reference: ref, label: 'Session One' })
      assert.equal(store.getState().cleanupPendingNotice, true)
      assert.equal(store.getState().pendingCleanups.length, 1)

      assert.equal(await store.retryPendingCleanup('cln-1'), 'pending')
      assert.equal(store.getState().pendingCleanups[0].cleanupId, 'cln-2')
      assert.equal(store.getState().cleanupPendingNotice, true)

      cleanupOutcome = 'error'
      assert.equal(await store.retryPendingCleanup('cln-2'), 'failed')
      assert.equal(store.getState().pendingCleanups[0].errorCode, 'unavailable')

      cleanupOutcome = 'complete'
      assert.equal(await store.retryPendingCleanup('cln-2'), 'complete')
      assert.equal(store.getState().pendingCleanups.length, 0)
      assert.equal(store.getState().cleanupPendingNotice, false)
      assert.equal(calls.filter(c => c[0] === 'historyDelete').length, 0, 'retryPendingCleanup must NEVER re-run historyDelete')
      assert.deepEqual(calls, [['cleanupDeleted', 'cln-1'], ['cleanupDeleted', 'cln-2'], ['cleanupDeleted', 'cln-2']])
      store.dispose()
    })

    await check('openDirectory focuses a live session for the directory, prefers the active tab, opens only when absent and single-flights concurrent opens', async () => {
      const h = createHostHarness()
      const store = new AgentStore({ host: { kind: 'local' }, api: h.api, bootstrap: createBootstrapMock() })
      await store.initialize()
      assert.equal(store.getState().backendsLoaded, true)
      const liveCount = () => Object.values(store.getState().tabs).filter(tab => tab.binding).length

      // No live session yet: openDirectory opens one for the directory.
      const opened = await store.openDirectory('/work')
      assert.ok(opened, 'openDirectory must open a session when the directory has none')
      assert.equal(opened.cwd, '/work')
      assert.equal(liveCount(), 1)

      // Existing live session for the same directory: focus it, never duplicate.
      const focused = await store.openDirectory('/work')
      assert.equal(focused.key, opened.key)
      assert.equal(store.getState().activeTabKey, opened.key)
      assert.equal(liveCount(), 1)

      // Two live tabs sharing /work plus one in another directory: the active tab wins over order.
      await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/other' })
      const duplicate = await store.openSession({ agentBackendId: 'fixture-a', profileId: 'test-profile', cwd: '/work' })
      store.setActiveTab(duplicate.key)
      const preferred = await store.openDirectory('/work')
      assert.equal(preferred.key, duplicate.key)

      // Concurrent opens for one directory join a single flight instead of duplicating.
      const gate = deferred()
      const origOpen = h.api.open
      let openCalls = 0
      h.api.open = async req => {
        openCalls++
        await gate.promise
        return origOpen(req)
      }
      const before = liveCount()
      const first = store.openDirectory('/unique')
      const second = store.openDirectory('/unique')
      gate.resolve()
      const [t1, t2] = await Promise.all([first, second])
      assert.equal(openCalls, 1, 'concurrent openDirectory must single-flight to one open')
      assert.equal(t1.key, t2.key)
      assert.equal(liveCount(), before + 1)

      store.dispose()
    })

    completed = true
    console.log(`RESULT PASS ${passed} agent-store checks`)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})().catch(error => {
  console.error(error)
  process.exitCode = 1
})
