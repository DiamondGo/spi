/** Child-only Pi 1.7 runtime observer. Loaded by sPi's own --import, NEVER into Electron.
 * The installed CLI/modules stay untouched. A load hook appends observer installation to
 * the uniquely recognized runtime module; original bodies, arguments/results/errors remain intact.
 * Unsupported shapes are NOT guessed: the permission bridge refuses unobserved transitions.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import * as modules from 'node:module'

const key = Symbol.for('spi.pi-context-protocol.v1')
const token = process.env.SPI_PERMISSION_TOKEN
// Preserve the exact owned token: Node may realpath import.meta.url through a symlink.
const ownedPreload = process.env.SPI_CONTEXT_PROTOCOL_PRELOAD || '--import=' + import.meta.url
const methods = ['newSession', 'switchSession', 'fork', 'importFromJsonl'] as const
type Method = typeof methods[number]
type Runtime = { cwd: string; session: { sessionFile?: string; sessionId: string; sessionManager?: object; extensionRunner?: { assertActive?(): void } } }
type Transition = { id: string; parent?: string }
type NativeClass = { prototype: Record<Method, (this: Runtime, ...args: unknown[]) => Promise<unknown>> }
type HookResult = { format: string; source?: string | ArrayBufferView; [key: string]: unknown }
type Loader = (url: string, context: unknown, next: (url: string, context: unknown) => HookResult) => HookResult
const registerHooks = (modules as unknown as { registerHooks?: (hooks: { load: Loader }) => unknown }).registerHooks
const globals = globalThis as unknown as Record<symbol, unknown>
if (token && registerHooks && !globals[key]) {
  const scope = new AsyncLocalStorage<Transition>()
  const installed = new WeakSet<object>()
  let rpcManager: object | undefined, hostRuntime: Runtime | undefined
  // Pi takes over process.stdout.write in RPC mode. Capture the ORIGINAL writer before that;
  // use the same Writable queue (not synchronous fd writes) to preserve framing/backpressure.
  const write = process.stdout.write.bind(process.stdout)
  const emit = (record: object) => { write(JSON.stringify({ type: 'spi_context_transition', protocol: 1, token, ...record }) + '\n') }
  const state = (runtime: Runtime) => {
    try { return { file: runtime.session.sessionFile, nativeId: runtime.session.sessionId, cwd: runtime.cwd } }
    catch { return {} }
  }
  const detachPreload = () => {
    delete process.env.SPI_CONTEXT_PROTOCOL_PRELOAD
    const options = process.env.NODE_OPTIONS
    if (!options) return
    const escaped = ownedPreload.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const exact = new RegExp('(^|\\s)' + escaped + '(?=\\s|$)')
    if (exact.test(options)) {
      const rest = options.replace(exact, '$1').trim()
      if (rest) process.env.NODE_OPTIONS = rest; else delete process.env.NODE_OPTIONS
    }
  }
  const observer = {
    bindRpc(manager: object) { rpcManager = manager },
    current: (manager?: object) => !manager || manager === hostRuntime?.session?.sessionManager ? scope.getStore()?.id : undefined,
    detachPreload,
    instrument(klass: NativeClass) {
      if (installed.has(klass) || methods.some(name => typeof klass?.prototype?.[name] !== 'function')) return
      installed.add(klass)
      for (const method of methods) {
        const original = klass.prototype[method]
        klass.prototype[method] = async function (...args: unknown[]) {
          if (!hostRuntime && rpcManager && this?.session?.sessionManager === rpcManager) hostRuntime = this
          // SDK subagents in the same process are not the RPC writer. Do not invent
          // ownership frames for them or reinterpret their native results.
          if (this !== hostRuntime) return original.apply(this, args)
          const operation = { id: randomUUID(), parent: scope.getStore()?.id }
          return scope.run(operation, async () => {
            emit({ phase: 'begin', operationId: operation.id, parentId: operation.parent, method, ...state(this) })
            let outcome: 'completed' | 'cancelled' | 'failed' = 'failed'
            try {
              const result = await original.apply(this, args)
              outcome = result && typeof result === 'object' && 'cancelled' in result && result.cancelled === true ? 'cancelled' : 'completed'
              return result
            } finally {
              // Genuine operation completion, including a later extension's cancel or a
              // throw before session_start. No timer/idle/state-file inference of completion.
              emit({ phase: 'end', operationId: operation.id, method, outcome, ...state(this) })
            }
          })
        }
      }
      // JS launch wrappers may need to inherit the preload until they reach Pi. Once the
      // actual runtime is instrumented, remove ONLY our option before tools/descendants spawn.
      detachPreload()
    }
  }
  Object.defineProperty(globals, key, { value: Object.freeze(observer), configurable: false, writable: false })
  registerHooks({ load(url, context, next) {
    const result = next(url, context)
    if (result.format !== 'module' || !url.startsWith('file:') || !result.source) return result
    const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source.buffer, result.source.byteOffset, result.source.byteLength).toString('utf8')
    if (!source.includes('AgentSessionRuntime')) return result
    // Recognize BOTH modular SDK and the actual minified CLI graph. Do not edit method
    // bodies or depend on bundle chunk names. An ambiguous/changed implementation is unsupported.
    const bindings = [...source.matchAll(/(?:class\s+(AgentSessionRuntime\w*)\b|(?:var|let|const)\s+(AgentSessionRuntime\w*)\s*=\s*class\b)/g)]
    if (bindings.length !== 1 || !source.includes('emitBeforeSwitch') || !source.includes('teardownCurrent') || methods.some(method => !new RegExp('async\\s+' + method + '\\s*\\(').test(source))) return result
    const binding = bindings[0][1] || bindings[0][2]
    return { ...result, source: source + '\n;globalThis[Symbol.for("spi.pi-context-protocol.v1")].instrument(' + binding + ');\n' }
  } })
}
