// Private-display Electron fixture GUI smoke for AgentApp (run via: node scripts/with-display.cjs scripts/agent-gui-smoke.cjs).
// Wires the real ApiRegistry + registerAgentWorkspace (agent, agentState, agentTerminal, catalog) against isolated temp state and FixtureAgentBackend ONLY;
// no installed Pi, no external providers, no user HOME config, no leaked parent env, and no production entry activation.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const esbuild = require('esbuild')
const { createHash } = require('node:crypto')
const electron = require('electron')
const { isolatedEnvironment } = require('./m3-baseline.cjs')

const root = path.resolve(__dirname, '..')

function buildHarness(tempDir) {
  // Match the packaged/out main dependency lookup without changing the production loader.
  // This owned test junction is removed with the temporary harness, never copied into production.
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  const mainBundle = path.join(tempDir, 'main.cjs')
  const preloadBundle = path.join(tempDir, 'preload.cjs')
  const rendererBundle = path.join(tempDir, 'renderer.js')
  const htmlFile = path.join(tempDir, 'index.html')

  const mainEntry = path.join(tempDir, 'main-entry.ts')
  fs.writeFileSync(
    mainEntry,
    `
import { app, BrowserWindow, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { ApiRegistry, type Caller } from ${JSON.stringify(path.join(root, 'src/main/api/registry.ts'))}
import { AgentManager } from ${JSON.stringify(path.join(root, 'src/main/agents/agentManager.ts'))}
import { registerAgentWorkspace } from ${JSON.stringify(path.join(root, 'src/main/agents/agentWorkspace.ts'))}
import { createAgentBootstrap } from ${JSON.stringify(path.join(root, 'src/main/config/agentBootstrap.ts'))}
import { createAgentStateStore } from ${JSON.stringify(path.join(root, 'src/main/config/agentStateStore.ts'))}
import { createLegacyAgentImport } from ${JSON.stringify(path.join(root, 'src/main/config/legacyAgentImport.ts'))}
import { TerminalManager } from ${JSON.stringify(path.join(root, 'src/main/terminalManager.ts'))}
import { FixtureAgentBackend, FixtureAgentSession, fixtureCapabilities } from ${JSON.stringify(path.join(root, 'scripts/fixtures/fixtureAgentBackend.ts'))}

const stateDir = process.env.SPI_SMOKE_STATE_DIR!
const workspaceDir = process.env.SPI_FIXTURE_WORKSPACE || process.cwd()
const reportPath = process.env.SPI_SMOKE_REPORT_PATH!

const report: {
  schemaVersion: number
  ok: boolean
  strictMode: boolean
  error?: string
  steps: Record<string, unknown>
  diagnostics: {
    consoleErrors: string[]
    rendererErrors: string[]
    failedLoads: string[]
    renderProcessGone: string[]
  }
} = {
  schemaVersion: 1,
  ok: false,
  strictMode: true,
  steps: {},
  diagnostics: {
    consoleErrors: [],
    rendererErrors: [],
    failedLoads: [],
    renderProcessGone: [],
  },
}

function flushReport(): void {
  if (!reportPath) return
  try {
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\\n')
  } catch (err) {
    console.error('[smoke-main] failed to write report:', err)
  }
}

const store = createAgentStateStore(stateDir)
const importer = createLegacyAgentImport(stateDir)
const bootstrap = createAgentBootstrap(stateDir, {
  isPairedHost: () => false,
  id: () => randomUUID(),
  store,
  importer,
})

const manager = new AgentManager()
const caps = fixtureCapabilities()
caps.optional.commands.level = 'supported'
caps.optional.recovery = {
  level: 'supported',
  scope: ['recovery'],
  evidence: [{ kind: 'contract-test', reference: 'scripts/agent-gui-smoke.cjs' }],
}
const backend = new FixtureAgentBackend('fixture-memory', [{ id: 'test-profile', label: 'Test Profile' }])
;(backend as { capabilities: typeof caps }).capabilities = caps

const sessions = new Map<string, FixtureAgentSession>()
let latestSessionId = ''
const commandInvocations: Array<{id:string;args:string}> = []
const remoteViews = new Map<number, any>()
const requests: Array<{owner:number;channel:string}> = []

const outbox = manager.createOutbox(backend.agentBackendId, {
  state: async id => {
    const s = sessions.get(id)
    const snap = s ? await s.getSnapshot() : null
    return {
      busy: Boolean(snap && snap.state.execution !== 'idle'),
      activeRun: Boolean(snap && snap.state.execution !== 'idle'),
    }
  },
  changed() {},
  deliver: async (id, item, handoff) => {
    const s = sessions.get(id)
    if (!s || !handoff.canHandoff() || !handoff.commit()) return { status: 'not-sent' }
    await s.submit({ id: item.id, text: item.text, images: item.images })
    return { status: 'accepted', disposition: 'started' }
  },
})

function makeManagement(session: FixtureAgentSession, sessionId: string) {
  return {
    checkHealth: async () => (await session.getSnapshot()).state.transport,
    rename: async (name: string) => {
      ;(session as any).state.displayName = name
      ;(session as any).publishState()
    },
    close: async () => {
      await session.dispose()
      if (sessions.get(sessionId) === session) sessions.delete(sessionId)
      outbox.close(sessionId)
    },
    recover: async (nextCtx: Parameters<FixtureAgentBackend['createSession']>[0], committed: () => void) => {
      committed(); await session.dispose()
      const nextSession = await backend.createSession(nextCtx)
      sessions.set(nextCtx.identity.sessionId, nextSession)
      latestSessionId = nextCtx.identity.sessionId
      return { session: nextSession, management: makeManagement(nextSession, nextCtx.identity.sessionId) }
    },
  }
}

// Fixture adapter owns task observations, like the production Pi adapter: a settled
// task wakes the SAME manager Outbox; UI snapshots never replay/drain operations.
const createSession = backend.createSession.bind(backend)
backend.createSession = async ctx => {
  let session: FixtureAgentSession | undefined
  session = await createSession({ ...ctx, emit(event) {
    ctx.emit(event)
    if (session && sessions.get(ctx.identity.sessionId) === session && event.change.type === 'state' && event.change.state.task?.status === 'settled') outbox.activity(ctx.identity.sessionId, false)
  } })
  return session
}
// Use official typed createBinding hook; never monkeypatch AgentManager private fields.
backend.createBinding = async ctx => {
  const session = await backend.createSession(ctx)
  session.operations.commands = {
    list: async () => [{id:'opaque-command:f91e',label:'/menu-review',description:'Review command'},{id:'opaque-command:c02a',label:'/compact'}],
    invoke: async (id,args) => { commandInvocations.push({id,args}); return {disposition:'handled'} },
  }
  if (!outbox.hasSession(ctx.identity.sessionId)) outbox.open(ctx.identity.sessionId)
  sessions.set(ctx.identity.sessionId, session)
  latestSessionId = ctx.identity.sessionId
  return {
    session,
    management: makeManagement(session, ctx.identity.sessionId),
  }
}

manager.registerBackend(backend, {
  open: async () => ({ sessionId: '' }),
  close: async id => {
    await sessions.get(id)?.dispose()
    sessions.delete(id)
    outbox.close(id)
  },
  closeAndWait: async id => {
    await sessions.get(id)?.dispose()
    sessions.delete(id)
    outbox.close(id)
  },
  shutdown: async () => {},
  checkHealth: async () => ({ status: 'healthy', checkedAt: Date.now() }),
  recover: async () => ({}),
  legacyPrompt: async () => {},
  deliver: async () => {},
  stop: async () => {},
  cancel: async id => sessions.get(id)!.cancel(),
  submitMessage: (id, msg) => outbox.submit(id, msg),
  editPendingMessage: (id, mid, rev) => outbox.edit(id, mid, rev),
  updatePendingMessage: (id, mid, rev, text, imgs) => outbox.update(id, mid, rev, text, imgs),
  finishEditingMessage: (id, mid, rev) => outbox.finishEditing(id, mid, rev),
  cancelPendingMessage: (id, mid, rev) => outbox.cancel(id, mid, rev),
  resumePendingMessages: id => outbox.resume(id),
  renameSession: async () => {},
  deleteHistory: async () => {},
  suggestName: async () => 'Fixture Title',
  compact: async () => {},
  answerInteraction: async () => {},
  selectModel: async () => {},
  setOption: async () => {},
  setAutomationEnabled: (id, en) => manager.observeAutomation(backend.agentBackendId, id, en),
} as any)

const api = new ApiRegistry()
const workspaceReg = registerAgentWorkspace({
  api,
  manager,
  bootstrap,
  store,
  hostEpoch: 1,
  id: () => randomUUID(),
  requireLocal: caller => {
    if (caller.kind !== 'local' || !caller.mainFrame || caller.sender.isDestroyed()) {
      throw new Error('Agent API requires a local application window')
    }
  },
  windowHost: () => ({ kind: 'local' }),
  emitLocal: (caller, channel, payload) => {
    if (caller.kind === 'local' && !caller.sender.isDestroyed()) {
      caller.sender.send(channel, payload)
    }
  },
  createTerminals: emit => new TerminalManager(emit),
})

api.handle('remote:window-info', caller => caller.kind === 'local' ? remoteViews.get(caller.sender.id) ?? null : null, {remote:false})
let settings = { theme: 'dark', language: 'en', confirmOnExit: true }
api.handle('settings:get', () => settings, { remote: false })
api.handle(
  'settings:update',
  (_caller, patch: Record<string, unknown>) => {
    settings = { ...settings, ...patch }
    return settings
  },
  { remote: false }
)
api.handle('app:home', () => workspaceDir, { remote: false })
api.handle(
  'fs:list-dirs',
  (_caller, dirPath: string) => {
    try {
      return fs.readdirSync(dirPath, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(dirPath, d.name))
    } catch {
      return []
    }
  },
  { remote: false }
)
api.handle(
  'fs:list-files',
  (_caller, dirPath: string) => {
    try {
      return fs.readdirSync(dirPath, { withFileTypes: true }).filter(d => d.isFile()).map(d => d.name)
    } catch {
      return []
    }
  },
  { remote: false }
)

const localCaller = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): Caller => ({
  kind: 'local',
  owner: 'local:' + event.sender.id,
  sender: event.sender,
  mainFrame: !event.senderFrame || event.senderFrame === event.sender.mainFrame,
})

for (const channel of api.invokeChannels) {
  ipcMain.handle(channel, (event, ...args) => { requests.push({owner:event.sender.id,channel}); return api.invoke(channel, localCaller(event), args) })
}
for (const channel of api.sendChannels) {
  ipcMain.on(channel, (event, ...args) => api.send(channel, localCaller(event), args))
}

let win: BrowserWindow | null = null
let remoteWin: BrowserWindow | null = null
let cleanedUp = false
async function cleanupBounded(): Promise<void> {
  if (cleanedUp) return
  cleanedUp = true
  try {
    if (remoteWin && !remoteWin.isDestroyed()) remoteWin.destroy()
    if (win && !win.isDestroyed()) win.destroy()
  } catch {}
  try {
    workspaceReg.close()
  } catch {}
  try {
    await Promise.race([manager.closeAll(), new Promise(r => setTimeout(r, 2000))])
  } catch {}
}

async function waitForSelector(selector: string, timeoutMs = 6000): Promise<boolean> {
  if (!win) throw new Error('BrowserWindow missing')
  return win.webContents.executeJavaScript(\`
    (async () => {
      const deadline = Date.now() + \${timeoutMs}
      while (Date.now() < deadline) {
        if (document.querySelector(\${JSON.stringify(selector)})) return true
        await new Promise(r => setTimeout(r, 40))
      }
      return false
    })()
  \`)
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise(r => setTimeout(r, 40))
  }
  throw new Error('Timed out waiting for ' + label)
}

async function runSmoke(): Promise<void> {
  await bootstrap.prepare()
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    show: false,
    webPreferences: {
      preload: ${JSON.stringify(preloadBundle)},
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    const entry = \`[\${level}] \${message} (\${sourceId}:\${line})\`
    if (level >= 2) {
      report.diagnostics.consoleErrors.push(entry)
      console.error('[smoke-renderer-console]', entry)
      if (message.includes('[smoke-window-error]') || message.includes('[smoke-unhandledrejection]')) {
        report.diagnostics.rendererErrors.push(entry)
      }
    }
  })
  win.webContents.on('did-fail-load', (_e, errorCode, errorDescription) => {
    const entry = \`\${errorCode}: \${errorDescription}\`
    report.diagnostics.failedLoads.push(entry)
    console.error('[smoke-did-fail-load]', entry)
  })
  win.webContents.on('render-process-gone', (_e, details) => {
    const entry = JSON.stringify(details)
    report.diagnostics.renderProcessGone.push(entry)
    console.error('[smoke-render-process-gone]', entry)
  })

  await win.loadFile(${JSON.stringify(htmlFile)})

  // 1. Bootstrap ready & StrictMode remount settles cleanly -> directory tree renders.
  const hasTree = await waitForSelector('.dir-tree .tree-node', 8000)
  assert.equal(hasTree, true, 'Expected .dir-tree .tree-node after bootstrap ready under React.StrictMode')
  report.steps.bootstrapReady = true

  // 2. Select workspace directory in tree so session list header + .btn-new appear.
  await win.webContents.executeJavaScript(\`
    (() => {
      const node = document.querySelector('.dir-tree .tree-node')
      if (!node) throw new Error('Missing .dir-tree .tree-node')
      node.click()
    })()
  \`)
  const hasNewBtn = await waitForSelector('.btn-new:not(:disabled)', 5000)
  assert.equal(hasNewBtn, true, 'Expected .btn-new after selecting directory')
  report.steps.dirSelected = true

  // 3. Click .btn-new -> real session opens & binds (generation 1) -> layout.sessions autosaved.
  await win.webContents.executeJavaScript(\`
    (() => {
      const btn = document.querySelector('.btn-new')
      if (!btn) throw new Error('Missing .btn-new')
      btn.click()
    })()
  \`)
  const hasTab = await waitForSelector('.session-tab[data-generation="1"]', 5000)
  assert.equal(hasTab, true, 'Expected .session-tab[data-generation="1"]')
  report.steps.sessionOpened = true

  await waitUntil(() => (store.read().state.local.layout.sessions?.length ?? 0) >= 1, 4000, 'layout.sessions autosave')
  report.steps.layoutSavedSessions = store.read().state.local.layout.sessions?.length ?? 0

  // Opaque command IDs must never become slash text or fall through to the Outbox/model.
  await win.webContents.executeJavaScript(\`(() => {const ta=document.querySelector('.input-message textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(ta,'/men');ta.dispatchEvent(new Event('input',{bubbles:true}))})()\`)
  assert.equal(await waitForSelector('.completion-item',4000),true)
  const menu=await win.webContents.executeJavaScript('document.querySelector(".completion-popup").innerText')
  assert.ok(menu.includes('/menu-review'));assert.ok(!menu.includes('opaque-command:'))
  await win.webContents.executeJavaScript(\`document.querySelector('.input-message textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true}))\`)
  await waitUntil(async()=> (await win!.webContents.executeJavaScript('document.querySelector(".input-message textarea").value'))==='/menu-review ',3000,'label completion')
  await win.webContents.executeJavaScript(\`(() => {const ta=document.querySelector('.input-message textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(ta,'/menu-review arg');ta.dispatchEvent(new Event('input',{bubbles:true}))})()\`)
  await win.webContents.executeJavaScript(\`document.querySelector('.btn-send').click()\`)
  await waitUntil(()=>commandInvocations.length===1,4000,'opaque invocation')
  assert.deepEqual(commandInvocations,[{id:'opaque-command:f91e',args:'arg'}]);assert.equal(sessions.get(latestSessionId)!.submissions.length,0)
  report.steps.opaqueCommandLabelAndId=true

  // 4. Send initial prompt + queue second prompt while running + edit queued prompt.
  const sendEnabled = await waitForSelector('.input-message textarea:not(:disabled)', 4000)
  assert.equal(sendEnabled, true, 'Expected enabled .input-message textarea')
  await win.webContents.executeJavaScript(\`
    (() => {
      const ta = document.querySelector('.input-message textarea')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, 'hello fixture')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })()
  \`)
  await win.webContents.executeJavaScript(\`document.querySelector('.btn-send').click()\`)

  const firstSession = sessions.get(latestSessionId)
  assert.ok(firstSession, 'Missing created FixtureAgentSession')
  await waitUntil(() => firstSession.submissions.length >= 1, 4000, 'first submission delivery')
  report.steps.messageSubmitted = firstSession.submissions[0].text

  // While running, queue second message and edit it via Outbox UI.
  await win.webContents.executeJavaScript(\`
    (() => {
      const ta = document.querySelector('.input-message textarea')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, 'queued msg')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })()
  \`)
  await win.webContents.executeJavaScript(\`document.querySelector('.btn-send').click()\`)
  const hasPending = await waitForSelector('.pending-message button', 4000)
  assert.equal(hasPending, true, 'Expected queued .pending-message UI')
  await win.webContents.executeJavaScript(\`document.querySelector('.pending-message .pending-message-actions button').click()\`)
  const hasPendingEditor = await waitForSelector('.pending-editor textarea', 4000)
  assert.equal(hasPendingEditor, true, 'Expected .pending-editor textarea after clicking Edit')
  await win.webContents.executeJavaScript(\`
    (() => {
      const ta = document.querySelector('.pending-editor textarea')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, 'edited queued msg')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })()
  \`)
  await win.webContents.executeJavaScript(\`document.querySelector('.pending-editor .pending-message-actions button').click()\`)
  await waitUntil(async () => {
    const txt = await win!.webContents.executeJavaScript('document.querySelector(".pending-message-preview")?.innerText || ""')
    return txt.includes('edited queued msg')
  }, 4000, 'edited pending message preview')
  report.steps.outboxEdited = true

  // Settle first run -> queued edited message auto-delivers -> settle queued run too.
  firstSession.settle('completed')
  await waitUntil(() => firstSession.submissions.length >= 2, 4000, 'edited queued message delivery')
  assert.equal(firstSession.submissions[1].text, 'edited queued msg')
  firstSession.settle('completed')

  // 5. Interaction form: emit feedback request & submit from UI.
  firstSession.request({
    id: 'smoke-form-1',
    kind: 'feedback',
    title: 'Smoke Feedback Form',
    fields: [{ id: 'note', kind: 'text', label: 'Note', required: true, multiline: false }, { id: 'choice', kind: 'choice', label: 'Choice', required: true, choices: [{ id: 'keep', label: 'Keep' }], defaultValue: 'keep' }],
    status: 'pending',
  })
  const hasForm = await waitForSelector('.dialog-card form.agent-interaction-form', 4000)
  assert.equal(hasForm, true, 'Expected .dialog-card form.agent-interaction-form')
  await win.webContents.executeJavaScript(\`
    (() => {
      const input = document.querySelector('.dialog-card .dialog-input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, 'approved-smoke')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()
  \`)
  await win.webContents.executeJavaScript(\`document.querySelector('.dialog-card button[type="submit"]').click()\`)
  await waitUntil(() => firstSession.answers.length >= 1, 4000, 'interaction answer receipt')
  assert.equal(firstSession.answers[0].answer.kind, 'submit')
  assert.equal((firstSession.answers[0].answer as any).values.note, 'approved-smoke')
  firstSession.settle('completed')
  report.steps.interactionAnswered = true

  // 6. Settings locale switch (en -> zh).
  await win.webContents.executeJavaScript(\`document.querySelector('.app-settings-button').click()\`)
  const hasLangSelect = await waitForSelector('.app-settings-dialog select[data-setting="language"]', 4000)
  assert.equal(hasLangSelect, true, 'Expected language selector in settings dialog')
  await win.webContents.executeJavaScript(\`
    (() => {
      const sel = document.querySelector('.app-settings-dialog select[data-setting="language"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
      setter.call(sel, 'zh')
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    })()
  \`)
  await waitUntil(async () => {
    const title = await win!.webContents.executeJavaScript('document.querySelector("#agent-settings-title")?.innerText || ""')
    return title.includes('设置')
  }, 4000, 'zh locale heading')
  await win.webContents.executeJavaScript(\`document.querySelector('.app-settings-dialog .settings-close').click()\`)
  report.steps.localeSwitched = 'zh'

  // 7. Draft preservation + Recovery binding replacement (generation 1 -> 2).
  await win.webContents.executeJavaScript(\`
    (() => {
      const ta = document.querySelector('.input-message textarea')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, 'keep-draft-gen2')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })()
  \`)
  ;(firstSession as any).state.transport = { status: 'unresponsive' }
  ;(firstSession as any).publishState()

  const hasRecoverBtn = await waitForSelector('.session-health button[data-action="recover-session"]', 4000)
  assert.equal(hasRecoverBtn, true, 'Expected recover-session button on unresponsive transport')
  await win.webContents.executeJavaScript(\`document.querySelector('.session-health button[data-action="recover-session"]').click()\`)
  const hasConfirmRecover = await waitForSelector('.session-recovery-dialog button[type="submit"]', 4000)
  assert.equal(hasConfirmRecover, true, 'Expected .session-recovery-dialog submit button')
  await win.webContents.executeJavaScript(\`document.querySelector('.session-recovery-dialog button[type="submit"]').click()\`)

  const hasGen2 = await waitForSelector('.session-tab[data-generation="2"]', 6000)
  assert.equal(hasGen2, true, 'Expected recovered .session-tab[data-generation="2"]')
  const preservedDraft = await win.webContents.executeJavaScript('document.querySelector(".input-message textarea")?.value || ""')
  assert.equal(preservedDraft, 'keep-draft-gen2', 'Expected draft preserved across binding replacement')
  report.steps.bindingRecovered = true

  // 8. Exercise agentTerminal IPC toggle without hanging if native node-pty binary is absent/blocked.
  const hasTerminalBtn = await waitForSelector('.terminal-toggle', 3000)
  assert.equal(hasTerminalBtn, true, 'Expected .terminal-toggle button')
  await win.webContents.executeJavaScript(\`document.querySelector('.terminal-toggle').click()\`)
  const terminalState = await win.webContents.executeJavaScript(\`
    (async () => {
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        if (document.querySelector('.terminal-panel')) return 'opened'
        if (document.querySelector('.terminal-error')) return 'error-handled'
        await new Promise(r => setTimeout(r, 50))
      }
      return 'settled'
    })()
  \`)
  report.steps.terminalToggleResult = terminalState
  assert.equal(terminalState, 'opened', 'Expected a real PTY panel, not a handled spawn error')
  const current = manager.listSessionBindings().find(binding => binding.sessionId === latestSessionId)!
  const target = { sessionId: current.sessionId, generation: current.generation }
  const getTerminal = () => win!.webContents.executeJavaScript('window.agentSmokeBridge.agentTerminal.get(' + JSON.stringify({ target }) + ')')
  let terminal: any
  await waitUntil(async () => { const result = await getTerminal(); if (result.ok && result.value?.pid > 0) { terminal = result.value; return true }; return false }, 3000, 'actual PTY binding')
  const data = "printf 'SPI_A_TERMINAL_%s_OK" + String.fromCharCode(92) + "n' ready" + String.fromCharCode(13)
  await win!.webContents.executeJavaScript('window.agentSmokeBridge.agentTerminal.write(' + JSON.stringify({ target, terminalId: terminal.terminalId, attachmentToken: terminal.attachmentToken, data }) + ')')
  await waitUntil(async () => { const result = await getTerminal(); return result.ok && result.value?.history.includes('SPI_A_TERMINAL_ready_OK') }, 4000, 'actual PTY output roundtrip')
  report.steps.actualPtyRoundtrip = true

  // App owns construction of this remote store: no injected preconfigured store may hide wiring bugs.
  remoteWin=new BrowserWindow({show:false,width:1100,height:750,webPreferences:{preload:${JSON.stringify(preloadBundle)},contextIsolation:true,nodeIntegration:false}})
  const remoteId=remoteWin.webContents.id,info={hostId:'review-host',hostName:'Review Host',state:'connected',access:'read-only'}
  remoteViews.set(remoteId,info);remoteWin.on('closed',()=>workspaceReg.release('local:'+remoteId))
  await remoteWin.loadFile(${JSON.stringify(htmlFile)},{query:{remote:'1'}})
  await waitUntil(async()=>remoteWin!.webContents.executeJavaScript("!!document.querySelector('.app-root[data-read-only=true] .session-tab')"),5000,'remote App viewer attach')
  await new Promise(resolve=>setTimeout(resolve,200))
  assert.equal(requests.some(r=>r.owner===remoteId&&['agent:open','agent-state:layout-save'].includes(r.channel)),false)
  remoteWin.webContents.send('remote:window-changed',{...info,state:'reconnecting'})
  await waitUntil(async()=>remoteWin!.webContents.executeJavaScript("!!document.querySelector('[data-remote-banner=reconnecting]')"),3000,'App disconnect')
  const beforeReconnect=requests.length
  remoteWin.webContents.send('remote:window-changed',{...info,access:'control',resync:true})
  await waitUntil(()=>requests.slice(beforeReconnect).some(r=>r.owner===remoteId&&r.channel==='agent:snapshot'),4000,'App reconnect read resync')
  assert.equal(await remoteWin.webContents.executeJavaScript('document.querySelector(".app-root").dataset.readOnly'),'false')
  assert.equal(requests.some(r=>r.owner===remoteId&&['agent:open','agent:submit','agent:answer'].includes(r.channel)),false)
  report.steps.remoteAppRoleAndReadResync=true
  remoteWin.destroy();remoteWin=null

  assert.equal(report.diagnostics.consoleErrors.length, 0, 'Unexpected renderer warnings/errors')
  assert.equal(report.diagnostics.rendererErrors.length, 0, 'Unexpected renderer uncaught errors')
  assert.equal(report.diagnostics.renderProcessGone.length, 0, 'Unexpected renderer crash')
  assert.equal(report.diagnostics.failedLoads.length, 0, 'Unexpected failed loads')

  report.ok = true
  flushReport()
  console.log('SMOKE_REPORT_JSON:' + JSON.stringify(report))
}

let exitCode = 0
const mainWatchdog = setTimeout(async () => {
  report.ok = false
  report.error = 'Main process watchdog timeout exceeded'
  flushReport()
  console.error('[smoke-main] timeout, cleaning up...')
  await cleanupBounded()
  app.exit(1)
}, 30000)

app.whenReady().then(async () => {
  try {
    await runSmoke()
  } catch (err: any) {
    exitCode = 1
    report.ok = false
    report.error = err?.stack || err?.message || String(err)
    console.error('[smoke-main] FAILED:', report.error)
    flushReport()
  } finally {
    clearTimeout(mainWatchdog)
    await cleanupBounded()
    app.exit(exitCode)
  }
}).catch(async err => {
  report.ok = false
  report.error = err?.stack || err?.message || String(err)
  console.error('[smoke-main] app.whenReady FAILED:', report.error)
  flushReport()
  clearTimeout(mainWatchdog)
  await cleanupBounded()
  app.exit(1)
})
`
  )

  // Compile the real production preload source; the fixture main registers only reviewed local handlers.
  const preloadEntry = path.join(root, 'src/preload/index.ts')

  const rendererEntry = path.join(tempDir, 'renderer-entry.tsx')
  fs.writeFileSync(
    rendererEntry,
    `
import React from 'react'
import ReactDOM from 'react-dom/client'
import AgentApp from ${JSON.stringify(path.join(root, 'src/renderer/src/AgentApp.tsx'))}
import { createAgentBootstrapPort } from ${JSON.stringify(path.join(root, 'src/renderer/src/components/agent/agentBootstrapAdapter.ts'))}

window.addEventListener('error', event => {
  console.error('[smoke-window-error]', event.message || String(event.error))
})
window.addEventListener('unhandledrejection', event => {
  console.error('[smoke-unhandledrejection]', event.reason instanceof Error ? event.reason.stack || event.reason.message : String(event.reason))
})

const bridge = (window as any).spi
;(window as any).agentSmokeBridge = { agent: bridge.agent, agentState: bridge.agentState, agentTerminal: bridge.agentTerminal }

const ports: any = {
  host: new URLSearchParams(location.search).has('remote') ? {kind:'remote',hostId:'review-host'} : {kind:'local'},
  remote: { getWindow: () => bridge.getRemoteWindow(), onWindowChanged: (listener:any) => bridge.onRemoteWindowChanged(listener) },
  api: bridge.agent,
  bootstrap: createAgentBootstrapPort(bridge.agentState),
  terminalApi: bridge.agentTerminal,
  fs: {
    getHome: () => bridge.getHome(),
    listDirs: (p: string) => bridge.listDirs(p),
    listFiles: (p: string) => bridge.listFiles(p),
  },
  preferences: {
    get: () => bridge.getAppSettings(),
    update: (patch: any) => bridge.updateAppSettings(patch),
  },
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AgentApp ports={ports} />
  </React.StrictMode>
)
`
  )

  const nodePaths = [path.join(root, 'node_modules')]
  esbuild.buildSync({
    absWorkingDir: root,
    nodePaths,
    entryPoints: [mainEntry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron', 'node-pty'],
    outfile: mainBundle,
  })
  esbuild.buildSync({
    absWorkingDir: root,
    nodePaths,
    entryPoints: [preloadEntry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    outfile: preloadBundle,
  })
  esbuild.buildSync({
    absWorkingDir: root,
    nodePaths,
    entryPoints: [rendererEntry],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    outfile: rendererBundle,
  })
  const cssFile = rendererBundle.replace(/\.js$/, '.css')
  const cssTag = fs.existsSync(cssFile) ? `<link rel="stylesheet" href="${cssFile}">` : ''
  fs.writeFileSync(
    htmlFile,
    `<!doctype html><html><head>${cssTag}</head><body><div id="root"></div><script src="${rendererBundle}"></script></body></html>`
  )
  return mainBundle
}

async function main() {
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && process.env.SPI_TEST_VIRTUAL_DISPLAY !== '1') {
    throw new Error('Run agent-gui-smoke.cjs via: node scripts/with-display.cjs scripts/agent-gui-smoke.cjs')
  }
  const reportRoot = path.join(root, '.pi/verification/agent-gui')
  fs.mkdirSync(reportRoot, { recursive: true })
  const evidence = fs.mkdtempSync(path.join(reportRoot, new Date().toISOString().replace(/[:.]/g, '-') + '-'))
  const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spi-agent-gui-smoke-')))
  const home = path.join(tempDir, 'home')
  const stateDir = path.join(tempDir, 'agent-state')
  const workspace = path.join(tempDir, 'workspace')
  const reportPath = path.join(tempDir, 'smoke-report.json')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(workspace, { recursive: true })

  // Sanitize child Electron env: zero ...process.env inheritance, forward only private display vars.
  const childEnv = isolatedEnvironment(home)
  for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_SESSION_TYPE', 'SPI_TEST_VIRTUAL_DISPLAY']) {
    if (process.env[key] !== undefined) childEnv[key] = process.env[key]
  }
  childEnv.SPI_SMOKE_STATE_DIR = stateDir
  childEnv.SPI_FIXTURE_WORKSPACE = workspace
  childEnv.SPI_SMOKE_REPORT_PATH = reportPath

  try {
    const mainBundle = buildHarness(tempDir)
    const artifactHashes = () => Object.fromEntries(['main.cjs', 'preload.cjs', 'renderer.js', 'renderer.css', 'index.html'].map(name => [name, createHash('sha256').update(fs.readFileSync(path.join(tempDir, name))).digest('hex')]))
    const beforeArtifacts = artifactHashes()
    const child = spawn(electron, [mainBundle], {
      env: childEnv,
      stdio: 'inherit',
    })
    let timedOut = false
    let killTimer
    const parentTimeout = setTimeout(() => {
      timedOut = true
      console.error('[smoke-parent] Electron smoke timeout (45s); terminating owned child only')
      try { child.kill('SIGTERM') } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
      }, 2000)
      killTimer.unref()
    }, 45000)
    const code = await new Promise((resolve, reject) => {
      child.once('error', err => { clearTimeout(parentTimeout); clearTimeout(killTimer); reject(err) })
      child.once('exit', (c, sig) => {
        clearTimeout(parentTimeout)
        clearTimeout(killTimer)
        resolve(c ?? (sig ? 1 : 0))
      })
    })
    const report = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, 'utf8')) : null
    const artifacts = artifactHashes()
    assert.deepEqual(artifacts, beforeArtifacts, 'executed fixture artifacts must remain unchanged')
    fs.writeFileSync(path.join(evidence, 'completion.json'), JSON.stringify({ report, exitCode: code, timedOut, artifacts, scope: 'actual private-display Electron prepared workspace and PTY + synthetic Agent backend; not production cutover/native Pi/package acceptance' }, null, 2) + '\n', { flag: 'wx' })
    console.log('Agent GUI report:', path.relative(root, evidence))
    if (timedOut || code !== 0 || !report || report.ok !== true) {
      throw new Error(
        `Electron GUI smoke failed (exit=${code}, timedOut=${timedOut}): ` +
        JSON.stringify(report ?? { error: 'Missing smoke completion report' })
      )
    }
    assert.equal(report.strictMode, true)
    assert.equal(report.steps.bootstrapReady, true)
    assert.equal(report.steps.dirSelected, true)
    assert.equal(report.steps.sessionOpened, true)
    assert.ok((report.steps.layoutSavedSessions || 0) >= 1)
    assert.equal(report.steps.messageSubmitted, 'hello fixture')
    assert.equal(report.steps.outboxEdited, true)
    assert.equal(report.steps.interactionAnswered, true)
    assert.equal(report.steps.localeSwitched, 'zh')
    assert.equal(report.steps.bindingRecovered, true)
    assert.equal(report.steps.actualPtyRoundtrip, true)
    assert.equal(report.steps.opaqueCommandLabelAndId, true)
    assert.equal(report.steps.remoteAppRoleAndReadResync, true)
    console.log('PASS agent-gui-smoke:', JSON.stringify(report.steps))
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

module.exports = { buildHarness }

if (require.main === module) {
  main().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
