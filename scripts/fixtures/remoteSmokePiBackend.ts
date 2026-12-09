// Test-only fixture Pi backend for agent-remote-smoke: an in-memory FixtureAgentBackend wired
// through the formal Core's service boundary (it replaces PiAgentBackend in createServices).
// Never imported from src/ and never registered in the production entry; esbuild-bundled on its
// own so the formal core is loaded from out/ instead of being recompiled around a fixture.
//
// Like the real PiAgentBackend it consults options.resolveLauncher() in detect() and at session
// creation, and records the { piPath, nodePath } selection each created session actually used, so
// the joint gate can prove a launcher change reaches new detect/create while an existing writer is
// left untouched. The record is appended to <userData>/launcher-selections.jsonl for the driver.
import { appendFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { FixtureAgentBackend, type FixtureAgentSession } from './fixtureAgentBackend'

interface PiLauncherSelection {
  piPath: string
  nodePath: string | null
  validate(): void
}

export interface RemoteSmokePiBackendOptions {
  manager: {
    createOutbox(agentBackendId: string, handlers: Record<string, (...args: never[]) => unknown>): {
      open(id: string): void
      close(id: string): void
      submit(id: string, message: unknown): void
      edit(id: string, messageId: string, revision: number): void
      update(id: string, messageId: string, revision: number, text: string, images: unknown): void
      finishEditing(id: string, messageId: string): void
      cancel(id: string, messageId: string): void
      resume(id: string): void
      pendingCount: number
    }
    registerBackend(definition: unknown, operations: Record<string, unknown>, automation?: unknown): void
    observeAutomation(agentBackendId: string, id: string, enabled: boolean): void
  }
  yolo?: { setEnabled(id: string, enabled: boolean): void }
  resolveLauncher?(): Promise<PiLauncherSelection>
  nodePath?(): string | null
  [key: string]: unknown
}

/**
 * Returns a PiAgentBackend-shaped class. The Core instantiates it with
 * `{ manager, piPath, resolveLauncher, yolo, history, extensionPath,
 * hasUi, nodePath }`. `userData` scopes the synthetic legacy session files and the launcher
 * selection record.
 */
export function createRemoteSmokePiBackend(userData: string) {
  const fileFor = (id: string) => join(userData, id + '.jsonl')
  const selectionLog = join(userData, 'launcher-selections.jsonl')
  return class RemoteSmokePiBackend {
    legacy: Record<string, unknown>
    constructor(options: RemoteSmokePiBackendOptions) {
      const manager = options.manager
      const definition = new FixtureAgentBackend('fixture-memory', [{ id: 'test-profile', label: 'Test profile' }, { id: 'other-profile', label: 'Other profile' }])
      const sessionMap = new Map<string, FixtureAgentSession>()
      ;(definition as { ownsSession?: (id: string) => boolean }).ownsSession = id => sessionMap.has(id)
      ;(definition as { ownedSessionIds?: () => string[] }).ownedSessionIds = () => [...sessionMap.keys()]
      const caps = definition.capabilities as Record<string, Record<string, { level: string }>>
      caps.optional.history.level = 'supported'
      ;(definition as { catalog?: unknown }).catalog = {
        list: async () => [
          { reference: { agentBackendId: 'fixture-memory', profileId: 'test-profile', locator: 'urn:fixture-session' }, label: 'Fixture session', cwd: userData },
        ],
        resolve: async (ref: { locator: string }) => ref,
        rename: async () => {},
        delete: async () => {},
      }
      // The launcher is resolved exactly like the real backend: detect() gates availability and
      // every created session records the selection it actually used.
      const resolveSelection = async (): Promise<PiLauncherSelection> => {
        if (!options.resolveLauncher) throw new Error('resolve launcher unavailable')
        return options.resolveLauncher()
      }
      ;(definition as { detect: () => Promise<{ status: 'available' } | { status: 'unavailable'; reason: string }> }).detect = async () => {
        try { await resolveSelection(); return { status: 'available' } } catch { return { status: 'unavailable', reason: 'launcher-unavailable' } }
      }
      const queue = manager.createOutbox(definition.agentBackendId, {
        state: async (id: string) => {
          const session = sessionMap.get(id)
          const snap = session ? await session.getSnapshot() : null
          const busy = Boolean(snap && (snap as { state: { execution: string } }).state.execution !== 'idle')
          return { busy, activeRun: busy }
        },
        changed() {},
        deliver: async (id: string, item: { id: string; text: string; images: unknown }, handoff: { canHandoff(): boolean; commit(): boolean }) => {
          if (!handoff.canHandoff() || !handoff.commit()) return { status: 'not-sent' }
          await sessionMap.get(id)!.submit({ id: item.id, text: item.text, images: item.images as never })
          return { status: 'accepted', disposition: 'started' }
        },
      } as never)
      const create = definition.createSession.bind(definition)
      definition.createSession = async context => {
        const selected = await resolveSelection()
        const session = await create(context)
        sessionMap.set(context.identity.sessionId, session)
        queue.open(context.identity.sessionId)
        appendFileSync(selectionLog, JSON.stringify({ sessionId: context.identity.sessionId, profileId: context.identity.profileId, piPath: selected.piPath, nodePath: selected.nodePath }) + '\n')
        appendFileSync(fileFor(context.identity.sessionId), JSON.stringify({ type: 'session', id: 'synthetic-native', cwd: userData }) + '\n')
        return session
      }
      const noop = async () => {}
      const port: Record<string, (...args: never[]) => unknown> = {
        open: async () => ({ sessionId: '' }),
        close: async (id: string) => { await sessionMap.get(id)?.dispose(); sessionMap.delete(id); queue.close(id) },
        closeAndWait: async (id: string) => { await sessionMap.get(id)?.dispose(); sessionMap.delete(id); queue.close(id) },
        shutdown: async () => { for (const session of [...sessionMap.values()]) await session.dispose() },
        checkHealth: async () => ({ status: 'healthy', checkedAt: Date.now() }),
        recover: async () => ({}),
        legacyPrompt: noop,
        deliver: noop,
        stop: noop,
        cancel: async (id: string) => sessionMap.get(id)!.cancel(),
        submitMessage: (id: string, message: unknown) => queue.submit(id, message),
        editPendingMessage: (id: string, messageId: string, revision: number) => queue.edit(id, messageId, revision),
        updatePendingMessage: (id: string, messageId: string, revision: number, text: string, images: unknown) => queue.update(id, messageId, revision, text, images),
        finishEditingMessage: (id: string, messageId: string, revision: number) => queue.finishEditing(id, messageId, revision),
        cancelPendingMessage: (id: string, messageId: string, revision: number) => queue.cancel(id, messageId, revision),
        resumePendingMessages: (id: string) => queue.resume(id),
        renameSession: async () => {},
        deleteHistory: async () => {},
        suggestName: async () => 'Fixture Title',
        compact: async () => {},
        answerInteraction: async () => {},
        selectModel: async () => {},
        setOption: async () => {},
        setAutomationEnabled: (id: string, enabled: boolean) => {
          options.yolo?.setEnabled(id, enabled)
          manager.observeAutomation(definition.agentBackendId, id, enabled)
        },
      }
      manager.registerBackend(definition, port, (candidate: { safety: { oneShotApproval: { level: string } } }) =>
        candidate.safety.oneShotApproval.level === 'unknown' ? { allowed: false, reason: 'unknown-safety' } : { allowed: true }
      )
      const ownerOf = (file: string) => [...sessionMap.keys()].find(id => resolve(file) === fileFor(id))
      this.legacy = {
        get size() { return sessionMap.size },
        get pendingMessageCount() { return queue.pendingCount },
        closeAll: port.shutdown,
        listSessions: () => [...sessionMap.keys()].map(sessionId => ({ sessionId, cwd: userData })),
        getState: async (id: string) => ({ isStreaming: false, sessionFile: fileFor(id) }),
        getMessages: async () => [],
        sendPrompt: async () => {},
        abort: async () => ({ steering: [], followUp: [] }),
        close: async () => {},
        sessionFile: (id: string) => (sessionMap.has(id) ? fileFor(id) : undefined),
        sessionForFile: (file: string) => ownerOf(file),
        fileOwnership: (file: string) => ({ ownerId: ownerOf(file), certain: true, uncertainIds: [] }),
        withFileOwner: async (file: string, action: (id: string | undefined) => unknown) => action(ownerOf(file)),
        sessionInTransition: () => false,
        sessionAlive: (id: string) => sessionMap.has(id),
        renameSession: async () => {},
        deleteSessionFile: async () => {},
        setYoloEnabled: () => {},
        backendRuntime: (id: string) => (sessionMap.has(id) ? {} : undefined),
        getCwd: () => userData,
      }
    }
  }
}