// Deterministic component & boundary tests for AgentApp and src/renderer/src/components/agent/*.
// NOTE: SSR/component rendering tests verify React rendering and state logic, NOT actual desktop Electron windowing.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const esbuild = require('esbuild')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

const root = path.resolve(__dirname, '..')
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-gui-test-')))
if (!Module._extensions['.css']) Module._extensions['.css'] = () => {}

function inspectInputs(entryRelative) {
  const result = esbuild.buildSync({
    absWorkingDir: root,
    entryPoints: [entryRelative],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    write: false,
    loader: { '.css': 'empty' },
    external: ['react', 'react-dom', 'react-dom/client', 'react-dom/server', 'react/jsx-runtime', '@xterm/xterm', '@xterm/addon-fit'],
    metafile: true,
  })
  return Object.keys(result.metafile.inputs).map(f => f.replaceAll('\\', '/'))
}

function buildTestBarrel() {
  const entry = path.join(tmp, 'barrel.ts')
  fs.writeFileSync(
    entry,
    [
      `export { default as AgentApp } from ${JSON.stringify(path.join(root, 'src/renderer/src/AgentApp.tsx'))}`,
      `export { AgentStore } from ${JSON.stringify(path.join(root, 'src/renderer/src/agentStore.ts'))}`,
      `export { AgentChatView, AgentInteractionCard, copyHandler, watchDeadline, thinkingToggleCollapsed } from ${JSON.stringify(path.join(root, 'src/renderer/src/components/agent/AgentChatView.tsx'))}`,
      `export { detectCompletionTrigger, isCompletionCurrent, createFileCompletionLoader } from ${JSON.stringify(path.join(root, 'src/renderer/src/components/agent/AgentInputBar.tsx'))}`,
      `export { openSessionRow } from ${JSON.stringify(path.join(root, 'src/renderer/src/components/agent/AgentSidebar.tsx'))}`,
      `export { AgentSettingsDialog } from ${JSON.stringify(path.join(root, 'src/renderer/src/components/agent/AgentSettingsDialog.tsx'))}`,
      `export { AgentBootstrapGate } from ${JSON.stringify(path.join(root, 'src/renderer/src/components/agent/AgentBootstrapGate.tsx'))}`,
      `export { AgentSessionHealthBanner } from ${JSON.stringify(path.join(root, 'src/renderer/src/components/agent/AgentSessionHealthBanner.tsx'))}`,
      `export { AgentSessionActionDialog } from ${JSON.stringify(path.join(root, 'src/renderer/src/components/agent/AgentSessionActions.tsx'))}`,
      `export { createAgentBootstrapPort } from ${JSON.stringify(path.join(root, 'src/renderer/src/components/agent/agentBootstrapAdapter.ts'))}`,
      `export { AgentI18nProvider, agentTranslate, localizeMessageError, localizeAgentError, localizeBootstrapCode, localizeAgentNotification } from ${JSON.stringify(path.join(root, 'src/renderer/src/components/agent/agentI18n.tsx'))}`,
    ].join('\n')
  )
  const filename = path.join(tmp, 'barrel.cjs')
  const result = esbuild.buildSync({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    write: false,
    loader: { '.css': 'empty' },
    external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime', '@xterm/xterm', '@xterm/addon-fit'],
    metafile: true,
  })
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, filename)
  mod.loaded = true
  return { mod: mod.exports, inputs: Object.keys(result.metafile.inputs).map(f => f.replaceAll('\\', '/')) }
}

let passed = 0
let completed = false
process.once('beforeExit', () => {
  if (!completed) {
    console.error('FAIL agent-gui test did not reach completion marker')
    process.exitCode = 1
  }
})

async function check(name, fn) {
  await fn()
  passed++
  console.log('PASS', name)
}

function makeCapabilities(overrides = {}) {
  const cap = (scope, level = 'supported') => ({
    level,
    scope: [scope],
    evidence: [{ kind: 'contract-test', reference: 'scripts/agent-gui.test.cjs' }],
  })
  return {
    core: {
      submit: cap('message'),
      cancel: { ...cap('cancel'), confirmation: 'task-settled' },
      interactions: cap('form'),
      snapshots: cap('snapshot'),
      ...(overrides.core || {}),
    },
    optional: {
      images: cap('inline-image'),
      models: cap('model-list'),
      options: cap('options'),
      history: cap('catalog'),
      steering: cap('steer'),
      followUp: cap('follow-up'),
      nativeQueue: cap('native-queue'),
      returnQueuedMessagesOnCancel: cap('return-queue-on-cancel'),
      commands: cap('commands'),
      contextUsage: cap('context'),
      compaction: cap('compact'),
      naming: cap('naming'),
      recovery: cap('recovery'),
      historyRename: cap('history-rename'),
      historyDelete: cap('history-delete'),
      fileChanges: cap('standard-file-change'),
      ...(overrides.optional || {}),
    },
    safety: {
      oneShotApproval: cap('fixture.allow-once', 'partial'),
      preExecutionGate: { ...cap('fixture-gate'), hooks: ['tool-call', 'user-bash'] },
      gateWhenNotReady: cap('not-ready'),
      gateWithoutLiveUi: cap('no-ui'),
      gateWhileStopped: cap('stop'),
      gateDuringTransitions: cap('transitions'),
      ...(overrides.safety || {}),
    },
  }
}

function makePorts(overrides = {}) {
  const noopUnsub = () => () => {}
  return {
    host: overrides.host ?? { kind: 'local' },
    api: {
      backends: async () => ({ ok: true, value: overrides.backends ?? [] }),
      list: async () => ({ ok: true, value: [] }),
      open: async () => ({ ok: false, error: { code: 'unavailable' } }),
      snapshot: async () => ({ ok: false, error: { code: 'unavailable' } }),
      eventsSince: async () => ({ ok: true, value: { events: [] } }),
      subscribe: async () => ({ ok: true, value: undefined }),
      unsubscribe() {},
      close: async () => ({ ok: true, value: undefined }),
      checkHealth: async () => ({ ok: true, value: { mode: 'active', transport: { status: 'healthy' } } }),
      recover: async () => ({ ok: false, error: { code: 'unavailable' } }),
      rename: async () => ({ ok: true, value: undefined }),
      pins: async () => ({ ok: true, value: [] }),
      togglePin: async () => ({ ok: true, value: [] }),
      cleanupDeleted: async () => ({ ok: true, value: { reference: { agentBackendId: 'fixture-memory', profileId: 'test-profile', locator: 'x' }, cleanup: 'complete' } }),
      submit: async () => ({ ok: true, value: { id: 'm1' } }),
      steer: async () => ({ ok: true, value: { disposition: 'started' } }),
      followUp: async () => ({ ok: true, value: { disposition: 'queued' } }),
      cancel: async () => ({ ok: true, value: { status: 'confirmed' } }),
      answer: async () => ({ ok: true, value: undefined }),
      setAutomation: async () => ({ ok: true, value: undefined }),
      editMessage: async () => ({ ok: true, value: undefined }),
      updateMessage: async () => ({ ok: true, value: undefined }),
      finishEditing: async () => ({ ok: true, value: undefined }),
      cancelMessage: async () => ({ ok: true, value: undefined }),
      resumeMessages: async () => ({ ok: true, value: undefined }),
      models: async () => ({ ok: true, value: [] }),
      selectModel: async () => ({ ok: true, value: undefined }),
      setOption: async () => ({ ok: true, value: undefined }),
      commands: async () => ({ ok: true, value: [] }),
      invokeCommand: async () => ({ ok: true, value: { disposition: 'handled' } }),
      contextUsage: async () => ({ ok: true, value: null }),
      compact: async () => ({ ok: true, value: undefined }),
      suggestName: async () => ({ ok: true, value: 'Title' }),
      historyList: async () => ({ ok: true, value: [] }),
      historyResolve: async ref => ({ ok: true, value: ref }),
      historyRename: async () => ({ ok: true, value: undefined }),
      historyDelete: async () => ({ ok: true, value: undefined }),
      onEvent: noopUnsub,
      onBindingReplaced: noopUnsub,
      ...(overrides.api || {}),
    },
    bootstrap: {
      getView: async () => overrides.bootstrap ?? { phase: 'ready', scope: 'local', notices: [], version: 1, layout: {}, items: [] },
      skipSources: async () => ({ status: 'applied', view: { phase: 'ready', scope: 'local', notices: [], version: 1, layout: {}, items: [] } }),
      retry: async () => ({ phase: 'ready', scope: 'local', notices: [], version: 1, layout: {}, items: [] }),
      dismissNotice: async () => ({ phase: 'ready', scope: 'local', notices: [], version: 1, layout: {}, items: [] }),
      beginRestore: async () => ({ status: 'ready' }),
      claimRestore: async () => ({ status: 'refused', reason: 'not-claimable' }),
      reportRestore: async () => ({ status: 'recorded' }),
      completeRestore: async () => ({ status: 'ready' }),
      acquireAutosave: async () => ({ status: 'granted', lease: 'l1', version: 1 }),
      saveLayout: async () => ({ status: 'saved', version: 2 }),
      discardUnavailable: async () => ({ status: 'saved', version: 2 }),
      ...(overrides.bootstrapPort || {}),
    },
    fs: {
      getHome: async () => '/home/fixture',
      listDirs: async () => [],
      listFiles: async () => [],
    },
    preferences: {
      get: async () => overrides.settings ?? { theme: 'dark', language: 'en', confirmOnExit: true },
      update: async patch => ({ theme: 'dark', language: 'en', confirmOnExit: true, ...patch }),
    },
    launcher: overrides.launcher,
    remote: overrides.remote,
    terminal: overrides.terminal,
  }
}

function seedStoreWithTab(AgentStore, ports, tabOverrides = {}) {
  const store = new AgentStore({
    host: ports.host,
    api: ports.api,
    bootstrap: ports.bootstrap,
    terminal: ports.terminal,
    remoteWindow: tabOverrides.remoteWindow ?? null,
  })
  const identity = {
    sessionId: tabOverrides.sessionId ?? 's-1',
    agentBackendId: tabOverrides.agentBackendId ?? 'fixture-memory',
    profileId: tabOverrides.profileId ?? 'test-profile',
    reference: {
      agentBackendId: tabOverrides.agentBackendId ?? 'fixture-memory',
      profileId: tabOverrides.profileId ?? 'test-profile',
      locator: 'urn:s-1',
    },
  }
  const binding = {
    sessionId: identity.sessionId,
    generation: tabOverrides.generation ?? 1,
    identity,
    cwd: '/fixture/work',
  }
  const caps = makeCapabilities(tabOverrides.capabilities)
  const snapshot = {
    identity,
    generation: binding.generation,
    revision: 1,
    cwd: binding.cwd,
    state: {
      lifecycle: 'open',
      ready: true,
      execution: 'idle',
      compaction: { status: 'idle' },
      transport: { status: 'healthy' },
      selectedModelKey: 'opaque-model-1',
      displayName: 'Fixture Session',
      options: [
        {
          id: 'thinking',
          label: 'Thinking',
          kind: 'choice',
          editable: true,
          choices: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
          value: 'low',
        },
        {
          id: 'verbose',
          label: 'Verbose',
          kind: 'boolean',
          editable: false,
          value: true,
          unavailableReason: 'Locked by profile',
        },
        {
          id: 'custom-note',
          label: 'Note',
          kind: 'text',
          editable: true,
          value: 'hello',
        },
        {
          id: 'opaque-native',
          label: 'OpaqueSetting',
          kind: 'unknown',
          editable: false,
          displayValue: 'native-readonly-val',
        },
      ],
      ...(tabOverrides.state || {}),
    },
    capabilities: caps,
    messages: tabOverrides.messages ?? [],
    tools: tabOverrides.tools ?? [],
    interactions: tabOverrides.interactions ?? [],
    queue: tabOverrides.queue ?? { version: 1, paused: false, items: [] },
    automation: tabOverrides.automation ?? { enabled: false, available: true, effective: false },
    synchronization: tabOverrides.synchronization ?? { status: 'ready' },
    notifications: tabOverrides.notifications ?? [],
  }
  const key = JSON.stringify([ports.host.kind === 'local' ? 'local' : `remote:${ports.host.hostId}`, identity.agentBackendId, identity.profileId, identity.sessionId])
  // Populate store state via public event/attach mechanics: attach with mocked subscribe+snapshot
  const origSubscribe = ports.api.subscribe
  const origSnapshot = ports.api.snapshot
  const origModels = ports.api.models
  ports.api.subscribe = async () => ({ ok: true, value: undefined })
  ports.api.snapshot = async () => ({ ok: true, value: snapshot })
  ports.api.models = async () => ({
    ok: true,
    value: [
      { key: 'opaque-model-1', label: 'Balanced Model' },
      { key: 'opaque-model-2', label: 'Reasoning Model' },
    ],
  })
  return store.attachBinding(binding, { activate: true }).then(() => {
    ports.api.subscribe = origSubscribe
    ports.api.snapshot = origSnapshot
    ports.api.models = origModels
    const s = store.getState()
    // Apply optional bootstrap/health overrides cleanly via state for SSR inspection
    store.state = {
      ...s,
      bootstrap: tabOverrides.bootstrap ?? { phase: 'ready', scope: 'local', notices: [], version: 1, layout: {}, items: [] },
    }
    if (tabOverrides.healthMode) {
      store.state = {
        ...store.state,
        tabs: {
          ...store.state.tabs,
          [key]: { ...store.state.tabs[key], healthMode: tabOverrides.healthMode },
        },
      }
    }
    if (tabOverrides.operationError) {
      store.state = {
        ...store.state,
        tabs: {
          ...store.state.tabs,
          [key]: {
            ...store.state.tabs[key],
            ui: { ...store.state.tabs[key].ui, operationError: tabOverrides.operationError },
          },
        },
      }
    }
    return { store, key }
  })
}

;(async () => {
  try {
    const barrel = buildTestBarrel()
    const mainInputs = inspectInputs('src/renderer/src/main.tsx')

    const { AgentApp, AgentStore, AgentI18nProvider, AgentChatView, AgentInteractionCard, AgentSettingsDialog, AgentBootstrapGate, AgentSessionHealthBanner, AgentSessionActionDialog, createAgentBootstrapPort, agentTranslate, localizeMessageError, localizeAgentError, localizeBootstrapCode, localizeAgentNotification } = barrel.mod
    const { copyHandler, watchDeadline, thinkingToggleCollapsed, detectCompletionTrigger, isCompletionCurrent, openSessionRow } = barrel.mod
    const agentAppBundle = { inputs: barrel.inputs }

    await check('production main.tsx bundles the standard Agent graph, and new Agent modules have zero legacy Pi/IPC dependencies', () => {
      // M3 C cutover: the formal entry now renders AgentApp through agentComposition. The original
      // protection stays, inverted: the standard graph must be linked AND no legacy module may be.
      assert.ok(mainInputs.some(f => f.includes('AgentApp') && f.endsWith('AgentApp.tsx')), 'production must bundle AgentApp')
      assert.ok(mainInputs.some(f => f.endsWith('agentStore.ts')), 'production must bundle the standard agent store')
      const forbidden = ['src/renderer/src/store.ts', 'src/renderer/src/App.tsx', 'src/renderer/src/preferences.ts', 'src/renderer/src/remote.ts', 'src/renderer/src/terminals.ts']
      for (const file of mainInputs) assert.equal(forbidden.includes(file), false, 'Forbidden legacy import in the formal entry: ' + file)
      for (const file of agentAppBundle.inputs) {
        assert.equal(forbidden.includes(file), false, 'Forbidden legacy import: ' + file)
      }
      const sourceFiles = agentAppBundle.inputs.filter(f => f.startsWith('src/renderer/src/components/agent/') || f.endsWith('AgentApp.tsx') || f.endsWith('agentStore.ts'))
      for (const rel of sourceFiles) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8')
        assert.equal(/\bPiState\b|\bPiRecord\b|\bwindow\.spi\b/.test(text), false, 'Forbidden legacy symbol in ' + rel)
      }
    })

    await check('automation GUI polling waits only for snapshot conflict and never retries writes or hides other errors', async () => {
      const H = require('./agent-smoke-helpers.cjs')
      let failure = new Error('Agent smoke agent.snapshot: conflict'), calls = []
      const page = { eval: async expression => {
        calls.push(expression)
        if (expression.includes('["list"]')) return [{ sessionId: 's', generation: 1 }]
        assert.ok(expression.includes('["snapshot"]'), 'polling must use read-only list/snapshot only')
        if (failure) throw failure
        return { state: { ready: true }, automation: { enabled: true } }
      } }
      assert.equal(await H.pollAutomationSessions(page), null)
      failure = null
      assert.deepEqual(await H.pollAutomationSessions(page), { sessions: { s: { ready: true, enabled: true } } })
      failure = new Error('Agent smoke agent.snapshot: unavailable')
      await assert.rejects(H.pollAutomationSessions(page), /unavailable/)
      assert.equal(calls.length, 6)
    })

    await check('queue GUI snapshot polling only waits for snapshot conflict, not list conflict or unavailable', async () => {
      const H = require('./agent-smoke-helpers.cjs')
      let failure = 'snapshot: conflict', reads = []
      const expected = { queue: { items: [], paused: false } }
      const page = { eval: async expression => {
        const method = expression.includes('["list"]') ? 'list' : 'snapshot'
        reads.push(method)
        assert.ok(expression.includes('["' + method + '"]'), 'only read-only methods may be polled')
        if (failure?.startsWith(method + ':')) throw Error('Agent smoke agent.' + failure)
        return method === 'list' ? [{ sessionId: 's', generation: 1 }] : expected
      } }
      assert.equal(await H.pollSnapshot(page, 's'), null)
      failure = null
      assert.equal(await H.pollSnapshot(page, 's'), expected)
      failure = 'snapshot: unavailable'
      await assert.rejects(H.pollSnapshot(page, 's'), /snapshot: unavailable/)
      failure = 'list: conflict'
      await assert.rejects(H.pollSnapshot(page, 's'), /list: conflict/)
      assert.deepEqual(reads, ['list', 'snapshot', 'list', 'snapshot', 'list', 'snapshot', 'list'])
      const workspace = fs.readFileSync(path.join(root, 'scripts/workspace-ui-smoke.cjs'), 'utf8')
      assert.match(workspace, /state=\(\)=>waitFor\(\(\)=>H\.pollAutomationSessions/)
      assert.match(workspace, /const queue=async\(\)=> \(await waitFor\(\(\)=>H\.pollSnapshot/)
    })

    await check('owned notification codes localize independently of fallback text and legacy native notes remain readable', () => {
      const note = { id: 'notice', level: 'warning', code: 'cursor-stop-unconfirmed', message: 'OLDER_PEER_FALLBACK' }
      assert.ok(localizeAgentNotification(note, 'zh').includes('尚未确认外部工具'))
      assert.ok(localizeAgentNotification(note, 'en').includes('external tool completion is not confirmed'))
      assert.ok(!localizeAgentNotification(note, 'en').includes('OLDER_PEER_FALLBACK'))
      assert.equal(localizeAgentNotification({ id: 'legacy', level: 'info', message: 'Native extension notice' }, 'en'), 'Native extension notice')
      assert.equal(localizeAgentNotification({ id: 'future', level: 'info', code: 'future-owned-code', message: 'Readable fallback' }, 'zh'), 'Readable fallback')
    })

    await check('AgentChatView renders standard text/thinking/image/tool/diff blocks, model error codes, notifications, and read-only native queue with zero raw JSON', async () => {
      const ports = makePorts()
      const { store, key } = await seedStoreWithTab(AgentStore, ports, {
        messages: [
          {
            id: 'm-user',
            role: 'user',
            complete: true,
            blocks: [
              { id: 'b-ut', messageId: 'm-user', kind: 'text', text: 'Inspect diff', complete: true },
              { id: 'b-ui', messageId: 'm-user', kind: 'image', image: { mimeType: 'image/png', data: 'AQID' }, alt: 'user-shot' },
            ],
          },
          {
            id: 'm-asst',
            role: 'assistant',
            complete: true,
            ending: { reason: 'error', error: { code: 'rate-limit' } },
            blocks: [
              { id: 'b-th', messageId: 'm-asst', kind: 'thinking', text: 'pondering', complete: false },
              { id: 'b-tx', messageId: 'm-asst', kind: 'text', text: 'Here is **bold** `code`\n```ts\nconst x = 1\n```', complete: true },
              { id: 'b-im', messageId: 'm-asst', kind: 'image', image: { mimeType: 'image/png', data: 'Ag==' }, alt: 'reply-img' },
              { id: 'b-tc', messageId: 'm-asst', kind: 'tool-call', toolCallId: 'tool-1', name: 'edit', inputText: '{"path":"a.ts"}', complete: true },
            ],
          },
          {
            id: 'm-sum',
            role: 'summary',
            complete: true,
            blocks: [{ id: 'b-sm', messageId: 'm-sum', kind: 'text', text: 'Compacted summary', complete: true }],
          },
        ],
        tools: [
          {
            id: 'tool-1',
            messageId: 'm-asst',
            blockId: 'b-tc',
            name: 'edit',
            input: { path: 'a.ts' },
            status: 'succeeded',
            startedAt: 1000,
            endedAt: 2500,
            output: [
              { id: 'to-1', toolCallId: 'tool-1', kind: 'text', text: '\u001b[32mupdated\u001b[0m' },
              { id: 'to-2', toolCallId: 'tool-1', kind: 'image', image: { mimeType: 'image/png', data: 'Aw==' } },
            ],
            fileChanges: [
              { id: 'fc-1', toolCallId: 'tool-1', kind: 'modify', path: 'a.ts', beforeText: 'old()', afterText: 'new()' },
              { id: 'fc-2', toolCallId: 'tool-1', kind: 'rename', previousPath: 'old.bin', path: 'new.bin', binary: true },
            ],
          },
        ],
        notifications: [{ id: 'n1', level: 'warning', message: 'Public warning note' }],
        state: {
          nativeQueue: {
            items: [
              { id: 'nq-1', kind: 'steer', text: 'duplicate text' },
              { id: 'nq-2', kind: 'follow-up', text: 'duplicate text', images: [{ mimeType: 'image/png', data: 'AQID' }] },
            ],
          },
        },
        queue: {
          version: 2,
          paused: true,
          items: [
            { id: 'q-1', revision: 3, text: 'unsaved outbox edit', images: [{ mimeType: 'image/png', data: 'AQID' }], priority: true, status: 'editing' },
          ],
        },
      })

      store.setPendingPanelCollapsed(key, true)
      const tab = store.getState().tabs[key]

      const htmlEn = renderToStaticMarkup(
        React.createElement(
          AgentI18nProvider,
          { language: 'en' },
          React.createElement(AgentChatView, { tab, store, readOnly: false })
        )
      )
      assert.ok(htmlEn.includes('data-user-message'))
      assert.ok(htmlEn.includes('data:image/png;base64,AQID'))
      assert.ok(htmlEn.includes('data:image/png;base64,Ag=='))
      assert.ok(htmlEn.includes('data:image/png;base64,Aw=='))
      assert.ok(htmlEn.includes('pondering'))
      assert.ok(htmlEn.includes('<strong>bold</strong>'))
      assert.ok(htmlEn.includes('data-error-code="rate-limit"'))
      assert.ok(htmlEn.includes('Model error: rate limited'))
      assert.ok(htmlEn.includes('data-notification-level="warning"'))
      assert.ok(htmlEn.includes('Public warning note'))
      assert.ok(htmlEn.includes('File modify: a.ts'))
      assert.ok(htmlEn.includes('old.bin → new.bin'))
      assert.ok(htmlEn.includes('Binary file changed'))
      assert.ok(htmlEn.includes('data-native-queue="readonly"'))
      assert.equal(htmlEn.match(/duplicate text/g)?.length, 2, 'native queue must not deduplicate repeated text')
      assert.ok(htmlEn.includes('unsaved outbox edit'))
      assert.ok(!htmlEn.includes('raw-block'))

      // Read-only mode hides editable outbox while keeping native read-only queue visible
      const htmlReadOnly = renderToStaticMarkup(
        React.createElement(
          AgentI18nProvider,
          { language: 'en' },
          React.createElement(AgentChatView, { tab, store, readOnly: true })
        )
      )
      assert.ok(!htmlReadOnly.includes('pending-messages'))
      assert.ok(htmlReadOnly.includes('data-native-queue="readonly"'))

      // Chinese localization check
      const htmlZh = renderToStaticMarkup(
        React.createElement(
          AgentI18nProvider,
          { language: 'zh' },
          React.createElement(AgentChatView, { tab, store, readOnly: false })
        )
      )
      assert.ok(htmlZh.includes('模型错误：触发速率限制'))
      store.dispose()
    })

    await check('long inline Markdown stays flat, complete and escaped without recursive stack overflow', async () => {
      const repeats = 10000
      const text = 'prefix <unsafe> **bold** and `code` '.repeat(repeats) + 'tail & unmatched ** `'
      const { store, key } = await seedStoreWithTab(AgentStore, makePorts(), {
        messages: [{ id: 'long', role: 'assistant', complete: false, blocks: [{ id: 'long-text', messageId: 'long', kind: 'text', text, complete: false }] }],
      })
      try {
        const html = renderToStaticMarkup(React.createElement(AgentI18nProvider, { language: 'en' }, React.createElement(AgentChatView, { tab: store.getState().tabs[key], store, readOnly: false })))
        assert.equal((html.match(/<strong>bold<\/strong>/g) || []).length, repeats)
        assert.equal((html.match(/<code class="inline-code">code<\/code>/g) || []).length, repeats)
        assert.equal((html.match(/&lt;unsafe&gt;/g) || []).length, repeats)
        assert.ok(html.includes('tail &amp; unmatched ** `'))
      } finally { store.dispose() }
    })

    await check('assistant Markdown renders headings, lists, tables, links, quotes, tasks and code blocks; streaming extension stays incremental and correct', async () => {
      const md = [
        '# Title',
        '',
        'Intro with **bold**, *em*, ~~del~~ and [docs](https://example.com).',
        '',
        '- one',
        '- [x] done task',
        '- two',
        '  - nested',
        '',
        '1. first',
        '2. second',
        '',
        '| a | b |',
        '|:--|--:|',
        '| 1 | 2 |',
        '',
        '> quoted **text**',
        '',
        '---',
        '',
        '```ts',
        'const x = 1',
        '```',
      ].join('\n')
      const renderMd = async (text) => {
        const { store, key } = await seedStoreWithTab(AgentStore, makePorts(), {
          messages: [{ id: 'md', role: 'assistant', complete: true, blocks: [{ id: 'stream-md', messageId: 'md', kind: 'text', text, complete: true }] }],
        })
        try {
          return renderToStaticMarkup(React.createElement(AgentI18nProvider, { language: 'en' }, React.createElement(AgentChatView, { tab: store.getState().tabs[key], store, readOnly: false })))
        } finally { store.dispose() }
      }
      const html = await renderMd(md)
      assert.ok(html.includes('<h1 class="md-heading">Title</h1>'))
      assert.ok(html.includes('<strong>bold</strong>'))
      assert.ok(html.includes('<em>em</em>'))
      assert.ok(html.includes('<del>del</del>'))
      assert.ok(html.includes('<a href="https://example.com" target="_blank" rel="noopener noreferrer">docs</a>'))
      assert.ok(html.includes('<ul class="md-list">'))
      assert.ok(html.includes('<ol class="md-list"'))
      assert.ok(html.includes('type="checkbox"') && html.includes('class="md-task"') && html.includes('checked'))
      assert.ok(html.includes('<table class="md-table">'))
      assert.ok(html.includes('<blockquote class="md-quote">'))
      assert.ok(html.includes('<hr class="md-hr"'))
      assert.ok(html.includes('class="code-block"'))
      assert.ok(html.includes('<div class="code-lang">ts</div>'))
      assert.ok(html.includes('const x = 1'))
      assert.ok(!html.includes('# Title'))
      // Streaming: same block id, text extended — incremental re-lex must keep
      // earlier blocks and pick up the new trailing list item.
      const partial = '# Title\n\nIntro with **bold**.'
      const first = await renderMd(partial)
      assert.ok(first.includes('<h1 class="md-heading">Title</h1>'))
      assert.ok(first.includes('<strong>bold</strong>'))
      const extended = await renderMd(partial + '\n\n- streamed item')
      assert.ok(extended.includes('<h1 class="md-heading">Title</h1>'))
      assert.ok(extended.includes('<strong>bold</strong>'))
      assert.ok(extended.includes('streamed item'))
      // A non-extension (replaced text) falls back to a full lex.
      const replaced = await renderMd('## Replaced heading')
      assert.ok(replaced.includes('<h2 class="md-heading">Replaced heading</h2>'))
    })

    await check('completed interaction audit survives an empty pending snapshot without resurrecting answers or controls', async () => {
      const { store, key } = await seedStoreWithTab(AgentStore, makePorts(), { interactions: [], messages: [] })
      const tab = store.getState().tabs[key]
      tab.ui.interactionResolutions = { 'resolved-1': { id: 'resolved-1', resolution: 'auto-allow-once', approvalScope: 'fixture.once', toolName: 'bash' } }
      const html = renderToStaticMarkup(React.createElement(AgentI18nProvider, { language: 'en' }, React.createElement(AgentChatView, { tab, store, readOnly: true })))
      assert.ok(html.includes('data-auto-approved="true"')); assert.ok(html.includes('resolved-1'))
      assert.ok(!html.includes('data-interaction-kind=') && !html.includes('agent-interaction-form'))
      assert.equal((html.match(/class="dialog-card answered"/g) || []).length, 1)
      store.dispose()
    })

    await check('AgentInteractionCard renders select, multi-choice, confirm, text/multiline/sensitive/defaults/required/cancel/deadline and resolution badges', () => {
      const formInteraction = {
        id: 'form-1',
        kind: 'feedback',
        status: 'pending',
        title: 'Deployment Form',
        deadline: Date.now() + 60_000,
        fields: [
          { id: 'env', label: 'Environment', kind: 'choice', required: true, choices: [{ id: 'dev', label: 'Dev' }, { id: 'prod', label: 'Prod' }], defaultValue: 'dev' },
          { id: 'flags', label: 'Flags', kind: 'multi-choice', required: true, choices: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }], defaultValue: ['a'] },
          { id: 'confirm', label: 'Confirm', kind: 'confirm', required: true, defaultValue: true },
          { id: 'secret', label: 'Token', kind: 'text', multiline: false, required: true, sensitive: true, maxLength: 64 },
          { id: 'notes', label: 'Notes', kind: 'text', multiline: true, required: false, placeholder: 'Optional' },
        ],
      }
      const html = renderToStaticMarkup(
        React.createElement(
          AgentI18nProvider,
          { language: 'en' },
          React.createElement(AgentInteractionCard, {
            interaction: formInteraction,
            readOnly: false,
            onAnswer: async () => true,
          })
        )
      )
      assert.ok(html.includes('Deployment Form'))
      assert.ok(html.includes('type="password"'))
      assert.ok(html.includes('<textarea'))
      assert.ok(html.includes('Required'))
      assert.ok(html.includes('Deadline:'))
      assert.ok(html.includes('Cancel'))

      const resolvedHtml = renderToStaticMarkup(
        React.createElement(
          AgentI18nProvider,
          { language: 'zh' },
          React.createElement(AgentInteractionCard, {
            interaction: {
              id: 'app-1',
              kind: 'tool-approval',
              status: 'answered',
              title: 'Allow bash?',
              fields: [
                { id: 'action', label: 'Action', kind: 'choice', required: true, choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }] },
              ],
              approval: {
                scope: 'fixture.allow-once',
                toolName: 'bash',
                actionFieldId: 'action',
                actions: [
                  { id: 'allow', label: 'Allow', effect: 'allow-once' },
                  { id: 'deny', label: 'Deny', effect: 'deny-once' },
                ],
              },
            },
            resolution: { id: 'app-1', resolution: 'auto-allow-once', approvalScope: 'fixture.allow-once', toolName: 'bash' },
            readOnly: false,
            onAnswer: async () => true,
          })
        )
      )
      assert.ok(resolvedHtml.includes('data-auto-approved="true"'))
      assert.ok(resolvedHtml.includes('YOLO 已自动回复 Allow（仅本次）'))
    })

    await check('AgentApp renders model/options/YOLO/health/recovery-failed/language without fault buttons when healthy', async () => {
      const portsEn = makePorts({
        backends: [{ agentBackendId: 'fixture-memory', label: 'Fixture', profiles: [{ id: 'test-profile', label: 'Default' }], capabilities: makeCapabilities(), availability: { status: 'available' } }],
      })
      const { store: healthyStore } = await seedStoreWithTab(AgentStore, portsEn, {
        automation: { enabled: true, available: false, effective: false, reason: 'unknown-safety' },
      })
      const healthyHtml = renderToStaticMarkup(
        React.createElement(AgentApp, {
          ports: portsEn,
          store: healthyStore,
          initialSettings: { theme: 'dark', language: 'en', confirmOnExit: true },
        })
      )
      assert.ok(healthyHtml.includes('data-automation-enabled="true"'))
      assert.ok(healthyHtml.includes('data-automation-available="false"'))
      assert.ok(healthyHtml.includes('data-automation-effective="false"'))
      assert.ok(healthyHtml.includes('data-option-kind="unknown"'))
      const header = healthyHtml.slice(healthyHtml.indexOf('<header'), healthyHtml.indexOf('</header>'))
      assert.match(header, /<select[^>]*data-control="backend"[^>]*disabled=""/)
      assert.ok(header.indexOf('data-control="backend"') < header.indexOf('data-control="model"'))
      assert.ok(header.indexOf('data-control="model"') < header.indexOf('data-option-kind="unknown"'))
      assert.ok(header.indexOf('data-control="context"') < header.indexOf('data-control="yolo"'))
      assert.ok(healthyHtml.includes('OpaqueSetting: native-readonly-val'))
      assert.ok(!healthyHtml.includes('data-action="recover-session"'), 'healthy session must not show fault buttons')
      assert.ok(!healthyHtml.includes('data-error-notice="true"'))
      healthyStore.dispose()

      // Recovery-failed + Chinese locale
      const portsZh = makePorts({
        backends: [{ agentBackendId: 'fixture-memory', label: 'Fixture', profiles: [{ id: 'test-profile', label: 'Default' }], capabilities: makeCapabilities(), availability: { status: 'available' } }],
      })
      const { store: failedStore } = await seedStoreWithTab(AgentStore, portsZh, {
        healthMode: 'recovery-failed',
        capabilities: {
          safety: {
            oneShotApproval: { level: 'unsupported', scope: [], evidence: [] },
            preExecutionGate: { level: 'unsupported', scope: [], evidence: [], hooks: [] },
            gateWhenNotReady: { level: 'unsupported', scope: [], evidence: [] },
            gateWithoutLiveUi: { level: 'unsupported', scope: [], evidence: [] },
            gateWhileStopped: { level: 'unsupported', scope: [], evidence: [] },
            gateDuringTransitions: { level: 'unsupported', scope: [], evidence: [] },
          },
        },
        operationError: { kind: 'operation', code: 'delivery-uncertain' },
      })
      const failedHtml = renderToStaticMarkup(
        React.createElement(AgentApp, {
          ports: portsZh,
          store: failedStore,
          initialSettings: { theme: 'dark', language: 'zh', confirmOnExit: true },
        })
      )
      assert.ok(failedHtml.includes('data-health-mode="recovery-failed"'))
      assert.ok(failedHtml.includes('data-action="retry-recover"'))
      assert.ok(failedHtml.includes('data-action="close-failed-session"'))
      assert.ok(failedHtml.includes('无法确认是否已交付'))
      failedStore.dispose()
    })

    await check('title bar backend picker enables only fresh empty sessions and disables unavailable choices and switching sends', async () => {
      const ports = makePorts()
      const { store, key } = await seedStoreWithTab(AgentStore, ports)
      store.state = { ...store.state, backends: [
        { agentBackendId: 'fixture-memory', label: 'Fixture', profiles: [{ id: 'test-profile', label: 'Default' }], availability: { status: 'available' } },
        { agentBackendId: 'cursor', label: 'Cursor CLI', profiles: [{ id: 'default', label: 'Cursor' }], availability: { status: 'unavailable' } },
      ] }
      store.patchTab(key, tab => ({ ...tab, ui: { ...tab.ui, backendSelectable: true } }))
      const render = () => renderToStaticMarkup(React.createElement(AgentApp, { ports, store, initialSettings: { theme: 'dark', language: 'en', confirmOnExit: true } }))
      let html = render()
      const picker = html.match(/<select[^>]*data-control="backend"[^>]*>[\s\S]*?<\/select>/)[0]
      assert.ok(!picker.slice(0, picker.indexOf('>')).includes('disabled'))
      assert.match(picker, /<option value="cursor" disabled="">Cursor CLI \(Unavailable\)<\/option>/)
      assert.ok(!html.includes('发送第一条消息前'), 'backend help is translated in English')
      const readySnapshot = store.getState().tabs[key].snapshot
      store.patchTab(key, tab => ({ ...tab, snapshot: { ...tab.snapshot, state: { ...tab.snapshot.state, ready: false } } }))
      html = render()
      assert.match(html, /<select[^>]*data-control="backend"[^>]*disabled=""/)
      assert.ok(html.includes('Backend switching is temporarily unavailable'))
      assert.ok(!html.includes('Started sessions and history sessions cannot switch backend'))
      store.patchTab(key, tab => ({ ...tab, snapshot: readySnapshot }))
      assert.ok(!render().match(/<select[^>]*data-control="backend"[^>]*>/)[0].includes('disabled'))
      store.patchTab(key, tab => ({ ...tab, ui: { ...tab.ui, operationError: { kind: 'ui', code: 'backend-switch-target-not-ready' } } }))
      assert.ok(render().includes('Cannot switch backend: the new session is not ready. Please retry later.'))
      store.patchTab(key, tab => ({ ...tab, ui: { ...tab.ui, backendSwitching: true } }))
      html = render()
      assert.match(html, /<select[^>]*data-control="backend"[^>]*disabled=""/)
      assert.ok(html.includes('Switching backend'))
      assert.match(html, /<button[^>]*class="btn-send icon-button"[^>]*disabled=""/)
      assert.match(html, /<textarea[^>]*disabled=""/)
      assert.match(html, /<button[^>]*class="session-tab-close"[^>]*disabled=""/)
      store.dispose()
    })

    await check('a refusal blocked by another session names that tab, or says another open session when it has no tab', async () => {
      const ports = makePorts({ backends: [{ agentBackendId: 'fixture-memory', label: 'Fixture', profiles: [{ id: 'test-profile', label: 'Default' }], capabilities: makeCapabilities(), availability: { status: 'available' } }] })
      const { store } = await seedStoreWithTab(AgentStore, ports)
      const named = store.operationFailure({ code: 'unavailable', blockedBy: { sessionId: 's-1' } })
      assert.deepEqual(named, { kind: 'operation', code: 'unavailable', blockedBy: { label: 'Fixture Session' } })
      assert.ok(localizeAgentError(named, 'zh').includes('会话「Fixture Session」正在执行任务或无响应'))
      assert.ok(localizeAgentError(named, 'en').includes('Session "Fixture Session" is busy or not responding'))
      assert.ok(localizeAgentError(store.operationFailure({ code: 'unavailable', blockedBy: { sessionId: 'not-open-here' } }), 'en').startsWith('Another open session is busy'))
      assert.deepEqual(store.operationFailure({ code: 'conflict' }), { kind: 'operation', code: 'conflict' })
      store.dispose()
    })

    await check('notifications remain bounded; unpositioned legacy results are grouped before, never after, the transcript', async () => {
      const ports = makePorts({ backends: [{ agentBackendId: 'fixture-memory', label: 'Fixture', profiles: [{ id: 'test-profile', label: 'Default' }], capabilities: makeCapabilities(), availability: { status: 'available' } }] })
      const notifications = Array.from({ length: 6 }, (_, i) => ({ id: 'note-' + i, level: 'info', message: 'Extension note ' + i }))
      const { store, key } = await seedStoreWithTab(AgentStore, ports, { notifications, messages: [{ id: 'm1', role: 'user', complete: true, blocks: [{ id: 'b1', messageId: 'm1', kind: 'text', text: 'hi', complete: true }] }] })
      store.patchTab(key, tab => ({ ...tab, ui: { ...tab.ui, interactionResolutions: Object.fromEntries(Array.from({ length: 5 }, (_, i) => ['r-' + i, { id: 'r-' + i, resolution: 'auto-allow-once', approvalScope: 'fixture.allow-once', toolName: 'bash' }])) } }))
      const html = renderToStaticMarkup(React.createElement(AgentChatView, { tab: store.getState().tabs[key], store, readOnly: false }))
      assert.equal((html.match(/data-notification-level=/g) ?? []).length, 3); assert.ok(html.includes('Extension note 5') && !html.includes('Extension note 2'))
      assert.equal((html.match(/data-action="dismiss-notification"/g) ?? []).length, 3)
      assert.equal((html.match(/data-auto-approved="true"/g) ?? []).length, 5)
      assert.ok(html.includes('data-unplaced-results="5"'))
      assert.ok(html.indexOf('data-unplaced-results') < html.indexOf('data-user-message'))
      assert.ok(!html.includes('data-older-results'))
      store.dispose()
    })

    await check('approval results and pending forms render below their own tool, never in a bottom audit pile', async () => {
      const tools = Array.from({ length: 5 }, (_, i) => ({ id: 'tool-' + i, messageId: 'm-' + i, blockId: 'call-' + i, name: 'bash', input: { command: 'command-' + i }, status: 'succeeded', output: [{ id: 'out-' + i, toolCallId: 'tool-' + i, kind: 'text', text: 'OUTPUT_' + i }], fileChanges: [] }))
      const messages = tools.map((tool, i) => ({ id: tool.messageId, role: 'assistant', complete: true, blocks: [{ id: tool.blockId, messageId: tool.messageId, kind: 'tool-call', toolCallId: tool.id, name: 'bash', inputText: '{}', complete: true }, { id: 'after-' + i, messageId: tool.messageId, kind: 'text', text: 'AFTER_TOOL_' + i, complete: true }] }))
      const pending = { id: 'pending-tool', toolCallId: 'tool-4', kind: 'feedback', title: 'Still needs an answer', status: 'pending', fields: [{ id: 'ok', kind: 'confirm', label: 'Confirm', required: true }] }
      const { store, key } = await seedStoreWithTab(AgentStore, makePorts(), { messages, tools, interactions: [pending] })
      store.patchTab(key, tab => ({ ...tab, ui: { ...tab.ui, interactionResolutions: Object.fromEntries(tools.map((tool, i) => ['result-' + i, { id: 'result-' + i, toolCallId: tool.id, toolName: 'bash', resolution: i % 2 ? 'manual' : 'auto-allow-once' }])) } }))
      try {
        const html = renderToStaticMarkup(React.createElement(AgentI18nProvider, { language: 'en' }, React.createElement(AgentChatView, { tab: store.getState().tabs[key], store, readOnly: false })))
        for (let i = 0; i < tools.length; i++) {
          const at = html.indexOf('data-interaction-id="result-' + i + '"')
          assert.ok(at > html.indexOf('OUTPUT_' + i) && at < html.indexOf('AFTER_TOOL_' + i), 'result must be under its matching execution, even for repeated bash calls')
          assert.equal(html.split('data-interaction-id="result-' + i + '"').length - 1, 1)
        }
        assert.ok(html.indexOf('Still needs an answer') > html.indexOf('OUTPUT_4') && html.indexOf('Still needs an answer') < html.indexOf('AFTER_TOOL_4'))
        assert.ok(!html.includes('data-older-results') && !html.includes('data-unplaced-results'))
        const viewer = renderToStaticMarkup(React.createElement(AgentChatView, { tab: store.getState().tabs[key], store, readOnly: true }))
        assert.ok(viewer.includes('Still needs an answer') && viewer.includes('disabled=""'))
      } finally { store.dispose() }
    })

    await check('title bar status shows native auto-retry progress instead of a plain running state', async () => {
      const backends = [{ agentBackendId: 'fixture-memory', label: 'Fixture', profiles: [{ id: 'test-profile', label: 'Default' }], capabilities: makeCapabilities(), availability: { status: 'available' } }]
      const render = async (language, retry) => {
        const ports = makePorts({ backends })
        const { store } = await seedStoreWithTab(AgentStore, ports, { state: { execution: 'running', retry } })
        const html = renderToStaticMarkup(React.createElement(AgentApp, { ports, store, initialSettings: { theme: 'dark', language, confirmOnExit: true } }))
        store.dispose(); return html
      }
      const zh = await render('zh', { kind: 'model', status: 'waiting', attempt: 2, maxAttempts: 3 })
      assert.ok(zh.includes('自动重试 2/3')); assert.ok(!zh.includes('>运行中<'))
      assert.ok((await render('en', { kind: 'model', status: 'waiting', attempt: 2, maxAttempts: 3 })).includes('Retry 2/3'))
      assert.ok((await render('en', { kind: 'summary', status: 'running' })).includes('Retrying'))
    })

    await check('unavailable backends and blocked bootstrap keep Settings usable; remote Settings hides local Pi/Node path controls', async () => {
      const ports = makePorts({
        backends: [
          {
            agentBackendId: 'pi',
            label: 'Pi',
            profiles: [{ id: 'default', label: 'Default' }],
            capabilities: makeCapabilities(),
            availability: { status: 'unavailable', reason: 'backend-unavailable' },
          },
        ],
      })
      const store = new AgentStore({
        host: { kind: 'local' },
        api: ports.api,
        bootstrap: ports.bootstrap,
      })
      store.state = {
        ...store.getState(),
        backends: [
          {
            agentBackendId: 'pi',
            label: 'Pi',
            profiles: [{ id: 'default', label: 'Default' }],
            capabilities: makeCapabilities(),
            availability: { status: 'unavailable', reason: 'backend-unavailable' },
          },
        ],
        backendsLoaded: true,
        bootstrap: { phase: 'blocked', scope: 'local', notices: [], reason: 'state-invalid' },
      }
      const blockedHtml = renderToStaticMarkup(
        React.createElement(AgentApp, {
          ports,
          store,
          initialSettings: { theme: 'dark', language: 'en', confirmOnExit: true },
        })
      )
      assert.ok(blockedHtml.includes('data-bootstrap-phase="blocked"'))
      assert.ok(blockedHtml.includes('data-action="open-settings"'))
      assert.ok(blockedHtml.includes('app-settings-button'))

      // Ready phase with unavailable backend shows non-blocking settings entry instead of crashing
      store.state = {
        ...store.getState(),
        bootstrap: { phase: 'ready', scope: 'local', notices: [], version: 1, layout: {}, items: [] },
      }
      const unavailableHtml = renderToStaticMarkup(
        React.createElement(AgentApp, {
          ports,
          store,
          initialSettings: { theme: 'dark', language: 'en', confirmOnExit: true },
        })
      )
      assert.ok(unavailableHtml.includes('data-backends-unavailable="true"'))
      assert.ok(unavailableHtml.includes('data-action="open-settings-unavailable"'))

      // Settings dialog in local vs remote window: local shows Pi/Node path controls, remote hides them!
      let portalNode = null
      const origDoc = global.document
      // Verify remote vs local dialog logic via createPortal mock
      const remotePorts = makePorts({ host: { kind: 'remote', hostId: 'h1' } })
      const remoteStore = new AgentStore({
        host: { kind: 'remote', hostId: 'h1' },
        api: remotePorts.api,
        bootstrap: remotePorts.bootstrap,
        remoteWindow: { hostId: 'h1', hostName: 'HostOne', state: 'connected', access: 'control' },
      })
      // Direct JSX check when document is temporarily stubbed for portal capture
      const reactDom = require('react-dom')
      const origPortal = reactDom.createPortal
      reactDom.createPortal = node => {
        portalNode = node
        return node
      }
      global.document = { body: {} }
      try {
        const localSettingsHtml = renderToStaticMarkup(
          React.createElement(
            AgentI18nProvider,
            { language: 'en' },
            React.createElement(AgentSettingsDialog, {
              store,
              state: store.getState(),
              settings: { theme: 'dark', language: 'en', confirmOnExit: true },
              preferences: ports.preferences,
              launcher: { getPiPath: async () => null, setPiPath: async () => {}, getNodePath: async () => null, setNodePath: async () => {} },
              remote: { getWindow: async () => null },
              remoteWindow: null,
              onSettingsChange: () => {},
              onClose: () => {},
            })
          )
        )
        assert.ok(localSettingsHtml.includes('data-setting="defaultBackend"'), 'settings exposes default backend picker')
        assert.ok(localSettingsHtml.includes('data-setting="defaultProfile"'), 'settings exposes default profile picker')
        assert.ok(localSettingsHtml.includes('data-setting="piPath"'))
        assert.ok(localSettingsHtml.includes('data-setting="nodePath"'))
        assert.ok(localSettingsHtml.includes('data-section="backend-availability"'))
        for (const language of ['en','zh']) {
          const statuses = { ...store.getState(), backends: [
            { agentBackendId:'available', label:'READY', profiles:[], capabilities:makeCapabilities(), availability:{status:'available'} },
            { agentBackendId:'unavailable', label:'MISSING', profiles:[], capabilities:makeCapabilities(), availability:{status:'unavailable',reason:'backend-unavailable'} },
            { agentBackendId:'unknown', label:'UNVERIFIED', profiles:[], capabilities:makeCapabilities(), availability:{status:'unknown',reason:'PRIVATE_STATUS_CODE'} },
            { agentBackendId:'absent', label:'UNDECLARED', profiles:[], capabilities:makeCapabilities() },
          ] }
          const html=renderToStaticMarkup(React.createElement(AgentI18nProvider,{language},React.createElement(AgentSettingsDialog,{store,state:statuses,settings:{theme:'dark',language,confirmOnExit:true},preferences:ports.preferences,remoteWindow:null,onSettingsChange(){},onClose(){}})))
          const row=id=>new RegExp('data-backend-id="'+id+'"[^>]*>([\\s\\S]*?)</li>').exec(html)?.[1]||''
          assert.ok(row('available').includes(language==='en'?'Available':'可用'))
          assert.ok(row('unavailable').includes(language==='en'?'Unavailable':'不可用'))
          assert.ok(row('unknown').includes(language==='en'?'Unknown':'未知'))
          assert.ok(row('absent').includes(language==='en'?'Unknown':'未知'))
          assert.ok(!html.includes('PRIVATE_STATUS_CODE')&&!html.includes('backend-unavailable'))
        }

        const remoteSettingsHtml = renderToStaticMarkup(
          React.createElement(
            AgentI18nProvider,
            { language: 'en' },
            React.createElement(AgentSettingsDialog, {
              store: remoteStore,
              state: remoteStore.getState(),
              settings: { theme: 'dark', language: 'en', confirmOnExit: true },
              preferences: remotePorts.preferences,
              launcher: { getPiPath: async () => null, setPiPath: async () => {}, getNodePath: async () => null, setNodePath: async () => {} },
              remote: { getWindow: async () => ({ hostId: 'h1', hostName: 'HostOne', state: 'connected', access: 'control' }) },
              remoteWindow: { hostId: 'h1', hostName: 'HostOne', state: 'connected', access: 'control' },
              onSettingsChange: () => {},
              onClose: () => {},
            })
          )
        )
        assert.ok(!remoteSettingsHtml.includes('data-setting="piPath"'), 'remote window must hide local Pi path')
        assert.ok(!remoteSettingsHtml.includes('data-setting="nodePath"'), 'remote window must hide local Node path')
        assert.ok(remoteSettingsHtml.includes('data-section="backend-availability"'))
        void portalNode
      } finally {
        reactDom.createPortal = origPortal
        global.document = origDoc
        store.dispose()
        remoteStore.dispose()
      }
    })

    await check('AgentBootstrapGate renders needs-user-decision (local & remote canDecide:false), restoring held/unheld, and real registerAgentStateApi bridge', async () => {
      const ports = makePorts()
      const store = new AgentStore({ host: { kind: 'local' }, api: ports.api, bootstrap: ports.bootstrap })
      const html = renderToStaticMarkup(
        React.createElement(
          AgentI18nProvider,
          { language: 'zh' },
          React.createElement(AgentBootstrapGate, {
            bootstrap: {
              phase: 'needs-user-decision',
              scope: 'local',
              notices: [],
              decisionId: 1,
              canDecide: true,
              problems: [
                { source: 'gui', status: 'invalid' },
                { source: 'remote', status: 'unreadable' },
              ],
            },
            store,
            onOpenSettings: () => {},
          })
        )
      )
      assert.ok(html.includes('data-bootstrap-phase="needs-user-decision"'))
      assert.ok(html.includes('跳过旧 GUI 配置'))
      assert.ok(html.includes('跳过旧远程配置'))
      assert.match(html, /disabled=""[^>]*data-action="bootstrap-skip"/)

      // Remote window cannot decide local skips
      const remoteHtml = renderToStaticMarkup(
        React.createElement(
          AgentI18nProvider,
          { language: 'en' },
          React.createElement(AgentBootstrapGate, {
            bootstrap: {
              phase: 'needs-user-decision',
              scope: 'remote',
              notices: [],
              decisionId: 1,
              canDecide: false,
              problems: [{ source: 'gui', status: 'invalid' }],
            },
            store,
            onOpenSettings: () => {},
          })
        )
      )
      assert.ok(remoteHtml.includes('data-can-decide="false"'))
      assert.ok(remoteHtml.includes('Only a local window can decide to skip legacy configuration sources.'))

      // Restoring held vs non-held
      const waitHtml = renderToStaticMarkup(
        React.createElement(
          AgentI18nProvider,
          { language: 'en' },
          React.createElement(AgentBootstrapGate, {
            bootstrap: {
              phase: 'restoring',
              scope: 'local',
              notices: [],
              version: 2,
              layout: {},
              held: false,
              items: [],
            },
            store,
            onOpenSettings: () => {},
          })
        )
      )
      assert.ok(waitHtml.includes('data-restore-held="false"'))
      assert.ok(waitHtml.includes('Another window is currently restoring sessions'))

      // Unavailable saved-ref placeholder renders retry + discard actions
      const placeholderHtml = renderToStaticMarkup(
        React.createElement(
          AgentI18nProvider,
          { language: 'en' },
          React.createElement(AgentSessionHealthBanner, {
            tab: {
              key: 'placeholder-1',
              host: { kind: 'local' },
              agentBackendId: 'fixture-memory',
              profileId: 'test-profile',
              sessionId: 'unavailable:item-1',
              cwd: '/missing',
              binding: null,
              snapshot: null,
              synchronization: { status: 'resync-required', reason: 'disconnected' },
              healthMode: 'active',
              unavailableReason: 'restore-failed',
              unavailableItemId: 'item-1',
              ui: {
                draft: '',
                draftRevision: 0,
                pendingImages: [],
                sendMode: 'normal',
                pendingPanelCollapsed: false,
                collapsedThinking: {},
                expandedTools: {},
                scrollState: { autoScroll: true, scrollTop: 0 },
                submitting: false,
                cancelling: false,
                recovering: false,
                checkingHealth: false,
                interactionResolutions: {},
                models: [],
                modelsLoading: false,
                commands: [],
                contextUsage: null,
              },
            },
            store,
            readOnly: false,
          })
        )
      )
      assert.ok(placeholderHtml.includes('data-action="retry-unavailable-tab"'))
      assert.ok(placeholderHtml.includes('data-action="remove-unavailable-tab"'))

      // Adapter roundtrip against real registerAgentStateApi + damaged state -> blocked AgentApp view
      const load = require('./fixtures/source-module-loader.cjs').createSourceLoader(root, tmp, module)
      const { createAgentBootstrap } = load('src/main/config/agentBootstrap.ts')
      const { createAgentStateStore } = load('src/main/config/agentStateStore.ts')
      const { createLegacyAgentImport } = load('src/main/config/legacyAgentImport.ts')
      const { registerAgentStateApi } = load('src/main/agents/agentStateApi.ts')
      const { ApiRegistry } = load('src/main/api/registry.ts')
      const { AGENT_STATE_CHANNELS } = load('src/shared/agent/bootstrap.ts')
      const stateDir = fs.mkdtempSync(path.join(tmp, 'gui-adapter-'))
      fs.writeFileSync(path.join(stateDir, 'spi-agent-state.json'), '{ damaged')
      const realBoot = createAgentBootstrap(stateDir, {
        isPairedHost: () => false,
        store: createAgentStateStore(stateDir),
        importer: createLegacyAgentImport(stateDir),
      })
      const reg = new ApiRegistry()
      const stateReg = registerAgentStateApi({
        api: reg,
        bootstrap: realBoot,
        requireLocal: () => {},
        windowHost: () => ({ kind: 'local' }),
        emitLocal: () => {},
      })
      const caller = { kind: 'local', owner: 'gui-w1', sender: {}, mainFrame: true }
      const stateApi = { onChanged: () => () => {} }
      for (const [m, ch] of Object.entries(AGENT_STATE_CHANNELS)) {
        stateApi[m] = (...args) => reg.invoke(ch, caller, args)
      }
      const adapted = createAgentBootstrapPort(stateApi)
      const realView = await adapted.getView()
      assert.equal(realView.phase, 'blocked')
      assert.equal(realView.reason, 'state-invalid')
      assert.ok(localizeBootstrapCode(realView.reason, 'en').includes('damaged'))
      stateReg.close()
      store.dispose()
    })

    await check('all standard operation/message/sync errors localize cleanly in zh/en with safe unknown fallback and no duplicate disconnect banner', async () => {
      assert.equal(agentTranslate('无法获取配对码。', 'en'), 'Could not retrieve the pairing code.')
      assert.equal(agentTranslate('无法获取配对码。', 'zh'), '无法获取配对码。')
      assert.notEqual(agentTranslate('无法获取配对码。', 'en'), agentTranslate('无法生成配对码。', 'en'))
      for (const code of ['auth', 'rate-limit', 'context-limit', 'request-options', 'model-unavailable', 'network', 'timeout', 'provider-error', 'unknown']) {
        const zh = localizeMessageError(code, 'zh')
        const en = localizeMessageError(code, 'en')
        assert.ok(zh && en && zh !== en)
      }
      assert.equal(localizeMessageError('PRIVATE_NATIVE_BODY', 'en'), localizeMessageError('unknown', 'en'))
      for (const code of ['unsupported', 'unavailable', 'conflict', 'invalid-request', 'delivery-uncertain']) {
        const zh = localizeAgentError({ kind: 'operation', code }, 'zh')
        const en = localizeAgentError({ kind: 'operation', code }, 'en')
        assert.ok(zh && en && zh !== en)
      }

      for (const [code, zhPart, enPart] of [
        ['backend-switch-session-used', '原会话已被使用', 'the original session has been used'],
        ['backend-switch-source-not-ready', '原会话状态已变化或暂不可操作', 'the original session has changed or is temporarily unavailable'],
        ['backend-switch-target-not-ready', '新会话尚未就绪', 'the new session is not ready'],
      ]) {
        assert.ok(localizeAgentError({ kind: 'ui', code }, 'zh').includes(zhPart))
        assert.ok(localizeAgentError({ kind: 'ui', code }, 'en').includes(enPart))
      }

      // Remote read-only disconnecting window: one top-level remote banner, no duplicate sync disconnect banner, no InputBar
      const remotePorts = makePorts({ host: { kind: 'remote', hostId: 'h1' } })
      const { store } = await seedStoreWithTab(AgentStore, remotePorts, {
        remoteWindow: { hostId: 'h1', hostName: 'HostOne', state: 'reconnecting', access: 'read-only' },
        synchronization: { status: 'resync-required', reason: 'disconnected' },
      })
      const roHtml = renderToStaticMarkup(
        React.createElement(AgentApp, {
          ports: remotePorts,
          store,
          initialSettings: { theme: 'dark', language: 'en', confirmOnExit: true },
        })
      )
      assert.ok(roHtml.includes('data-remote-access="read-only"'))
      assert.ok(roHtml.includes('data-remote-banner="reconnecting"'))
      assert.ok(!roHtml.includes('data-sync-reason="disconnected"'), 'must not render duplicate disconnect banner')
      assert.ok(!roHtml.includes('input-bar-wrap'), 'read-only viewer must not render InputBar')
      store.dispose()
    })

    await check('React.StrictMode SSR + pending cleanup warning banner renders explicit retry-cleanup action', async () => {
      const ports = makePorts()
      const { store } = await seedStoreWithTab(AgentStore, ports, {
        displayName: 'StrictMode Session',
      })
      store.recordPendingCleanup({
        cleanupId: 'cleanup-retry-1',
        reference: { agentBackendId: 'fixture-memory', profileId: 'test-profile', locator: 'urn:s-1' },
        label: 'Session To Clean',
      })
      const strictHtml = renderToStaticMarkup(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(AgentApp, {
            ports,
            store,
            initialSettings: { theme: 'dark', language: 'en', confirmOnExit: true },
          })
        )
      )
      assert.ok(strictHtml.includes('data-global-error="true"'))
      assert.ok(strictHtml.includes('data-action="retry-cleanup"'))
      assert.ok(strictHtml.includes('data-cleanup-id="cleanup-retry-1"'))
      assert.ok(strictHtml.includes('Retry cleanup'))
      assert.equal(typeof AgentSessionActionDialog, 'function')
      assert.ok(AgentI18nProvider)
      store.dispose()
    })

    await check('Ctrl+C copy handler copies the user selection, falling back to the block source only without one', () => {
      const copied = (handler) => {
        const data = {}
        let prevented = false
        handler({ clipboardData: { setData: (type, value) => { data[type] = value } }, preventDefault: () => { prevented = true } })
        return { data, prevented }
      }
      assert.deepEqual(copied(copyHandler('whole **markdown** block', () => 'markdown')), { data: { 'text/plain': 'markdown' }, prevented: true })
      assert.deepEqual(copied(copyHandler('whole **markdown** block', () => '')), { data: { 'text/plain': 'whole **markdown** block' }, prevented: true })
      // No document in this runtime: the default selection reader must not throw.
      assert.equal(copied(copyHandler('block')).data['text/plain'], 'block')
    })

    await check('approval deadline watcher keeps re-arming past the 60 s chunk and stops when cancelled', () => {
      let now = 1_000_000
      const timers = []
      const clock = {
        now: () => now,
        setTimeout: (handler, ms) => { const timer = { handler, at: now + ms, cleared: false }; timers.push(timer); return timer },
        clearTimeout: timer => { timer.cleared = true },
      }
      const advance = ms => {
        const target = now + ms
        for (;;) {
          const due = timers.filter(t => !t.cleared && !t.fired && t.at <= target).sort((a, b) => a.at - b.at)[0]
          if (!due) break
          now = due.at; due.fired = true; due.handler()
        }
        now = target
      }
      const ticks = []
      watchDeadline(now + 150_000, () => ticks.push(now), clock)
      advance(59_000)
      assert.equal(ticks.length, 0)
      advance(120_000) // 179 s total: crosses the first 60 s chunk and the deadline
      assert.ok(ticks.length >= 3, `expected a tick per chunk up to the deadline, got ${ticks.length}`)
      assert.ok(ticks.at(-1) >= 1_000_000 + 150_000, 'the last tick is at or after the deadline')
      const settled = ticks.length
      advance(600_000)
      assert.equal(ticks.length, settled, 'no further timers once the deadline has passed')

      const cancelled = []
      const cancel = watchDeadline(now + 500_000, () => cancelled.push(1), clock)
      advance(61_000); assert.ok(cancelled.length >= 1)
      cancel(); const before = cancelled.length
      advance(600_000); assert.equal(cancelled.length, before)

      const immediate = []
      watchDeadline(now - 1, () => immediate.push(1), clock)
      assert.deepEqual(immediate, [1], 'an already-expired deadline reports immediately')
    })

    await check('thinking toggle records only user changes, never the open state React applied itself', () => {
      // Rendered open (streaming) and DOM open: mount/echo event -> ignore, so completion can still auto-collapse.
      assert.equal(thinkingToggleCollapsed(false, true), null)
      // Rendered collapsed (complete) and DOM closed: the auto-collapse echo -> ignore.
      assert.equal(thinkingToggleCollapsed(true, false), null)
      // User expanded a collapsed block / collapsed an open one.
      assert.equal(thinkingToggleCollapsed(true, true), false)
      assert.equal(thinkingToggleCollapsed(false, false), true)
    })

    await check('file completions share in-flight directory reads, isolate cwd, cache success and retry failures', async () => {
      let finish, calls = []
      const loader = barrel.mod.createFileCompletionLoader({ listFiles: cwd => { calls.push(cwd); return new Promise(resolve => { finish = resolve }) } })
      const first = loader('/work'), selected = loader('/work'), typedAgain = loader('/work')
      assert.equal(first, selected); assert.equal(first, typedAgain)
      await Promise.resolve(); assert.deepEqual(calls, ['/work'], 'onChange/onSelect and more keystrokes share one host round-trip')
      const files = [{ name: 'src', isDir: true }]; finish(files)
      assert.deepEqual(await Promise.all([first, selected, typedAgain]), [files, files, files])
      assert.equal(await loader('/work'), files); assert.equal(calls.length, 1)
      const other = loader('/other'); await Promise.resolve(); finish([]); await other
      assert.deepEqual(calls, ['/work', '/other'])
      let attempts = 0
      const retry = barrel.mod.createFileCompletionLoader({ listFiles: async () => { if (++attempts === 1) throw Error('offline'); return files } })
      const failed = retry('/work'); assert.equal(failed, retry('/work'))
      await assert.rejects(failed, /offline/); assert.equal(await retry('/work'), files); assert.equal(attempts, 2)
    })
    await check('completion popup is only actionable while the cursor is still inside a trigger of the same kind', () => {
      assert.deepEqual(detectCompletionTrigger('see @src', 8), { type: 'file', prefix: 'src', start: 4 })
      assert.deepEqual(detectCompletionTrigger('/com', 4), { type: 'command', prefix: 'com', start: 0 })
      assert.equal(detectCompletionTrigger('mail a@b', 8), null)
      const file = { type: 'file', prefix: 'src', start: 4 }
      assert.equal(isCompletionCurrent(file, 'see @src', 8), true)
      assert.equal(isCompletionCurrent(file, 'see @src and more', 17), false, 'cursor left the token: stale')
      assert.equal(isCompletionCurrent(file, '/compact', 8), false, 'kind changed: stale')
      assert.equal(isCompletionCurrent(file, 'see @test', 9), false, 'same kind but different prefix: stale')
      assert.equal(isCompletionCurrent(file, '@src see @src', 4), false, 'same prefix but a different token: stale')
      assert.equal(isCompletionCurrent({ type: 'command', prefix: 'com', start: 0 }, 'plain text', 10), false)
    })

    await check('sidebar history click reopens a detached placeholder instead of only focusing it', async () => {
      const calls = []
      const store = {
        setActiveTab: key => calls.push(['active', key]),
        openHistoryEntry: async (reference, cwd) => { calls.push(['history', reference.locator, cwd]); return null },
        reopenDetachedTab: async key => { calls.push(['reopen', key]); return reopenResult },
      }
      const reference = { agentBackendId: 'b', profileId: 'p', locator: 'urn:1' }
      let reopenResult = { key: 'new' }
      const live = { key: 'live', binding: { sessionId: 's' }, restoreReference: undefined }
      const detached = { key: 'dead', binding: null, restoreReference: reference }
      const unavailable = { key: 'placeholder', binding: null, restoreReference: reference, unavailableItemId: 'item-1' }

      await openSessionRow(store, { liveTab: live, reference }, '/w')
      await openSessionRow(store, { liveTab: detached, reference }, '/w')
      await openSessionRow(store, { liveTab: unavailable, reference }, '/w')
      await openSessionRow(store, { liveTab: undefined, reference }, '/w')
      assert.deepEqual(calls, [
        ['active', 'live'],
        ['reopen', 'dead'],
        ['active', 'placeholder'],
        ['history', 'urn:1', '/w'],
      ])
      calls.length = 0
      reopenResult = null // reopen failed: the tab (and its draft) must still be reachable.
      await openSessionRow(store, { liveTab: detached, reference }, '/w')
      assert.deepEqual(calls, [['reopen', 'dead'], ['active', 'dead']])
    })

    await check('renderer wiring: IME guard, drag-persist split, stable menu effect, per-tab title bar busy', () => {
      const read = rel => fs.readFileSync(path.join(root, rel), 'utf8')
      const sidebar = read('src/renderer/src/components/agent/AgentSidebar.tsx')
      const pathInput = sidebar.slice(sidebar.indexOf('session-list-path-input'))
      assert.match(pathInput.slice(0, pathInput.indexOf('onBlur')), /isImeComposing\(e\)\) return[\s\S]*e\.key === 'Enter'/, 'path input Enter/Escape must be IME-guarded')

      // Dragging updates the store live but persists only on commit (pointer up / key / double click).
      const split = sidebar.slice(sidebar.indexOf('function AgentSidebarSplit'), sidebar.indexOf('function AgentDirectoryTree'))
      const onPointerMove = split.slice(split.indexOf('onPointerMove'), split.indexOf('onPointerUp'))
      assert.match(onPointerMove, /onChange\(/)
      assert.doesNotMatch(onPointerMove, /onCommit|onPersistLayout/)
      assert.match(split.slice(split.indexOf('onPointerUp')), /onCommit\(\)/)
      assert.match(sidebar, /onChange=\{val => store\.setSidebarSplit\(val\)\}\s*onCommit=\{onPersistLayout\}/)

      const icons = read('src/renderer/src/components/agent/AgentIcons.tsx')
      const menuEffectDeps = icons.slice(icons.indexOf('export function AgentContextMenu')).match(/\}, \[([^\]]*)\]\)/)
      assert.ok(menuEffectDeps && !/onClose/.test(menuEffectDeps[1]), 'menu effect must not depend on the caller\'s inline onClose: ' + menuEffectDeps?.[1])

      const titleBar = read('src/renderer/src/components/agent/AgentTitleBar.tsx')
      assert.match(titleBar, /<AgentContextUsageControl key=\{activeTab\.key\}/)
      assert.match(titleBar, /yoloBusy = activeTab !== null && yoloBusyKeys\.has\(activeTab\.key\)/)
    })

    completed = true
    console.log(`RESULT PASS ${passed} agent-gui checks`)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})().catch(error => {
  console.error(error)
  process.exitCode = 1
})
