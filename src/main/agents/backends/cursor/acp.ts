import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { AgentOperationError } from '../../../../shared/agent/types'
import type { AgentInteraction } from '../../../../shared/agent/interactions'
import { CURSOR_STREAM_LIMIT, CursorLimitError } from './limits'
import { cursorChatId } from './projection'
import { cursorEnvironment, validateCursorLauncher, type CursorExit, type CursorLauncher, type CursorProcess } from './runtime'
import { CURSOR_ACP_APPROVAL } from './capabilities'

type RpcId = string | number
type Json = Record<string, unknown>
const record = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
const rpcId = (value: unknown): value is RpcId => typeof value === 'number' ? Number.isSafeInteger(value) : typeof value === 'string' && value.length > 0 && value.length <= 256
const bounded = (value: unknown, size: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= size

export function parseAcpPermission(id: string, value: unknown): AgentInteraction | undefined {
  const params = record(value), tool = record(params.toolCall)
  if (!bounded(tool.toolCallId, 256) || !Array.isArray(params.options) || !params.options.length || params.options.length > 32) return
  const seen = new Set<string>()
  const actions: { id: string; label: string; effect: 'allow-once' | 'deny-once' }[] = []
  for (const raw of params.options) {
    const option = record(raw)
    if (!bounded(option.optionId, 256) || !bounded(option.name, 256) || seen.has(option.optionId)) return
    seen.add(option.optionId)
    if (option.kind === 'allow_once' || option.kind === 'reject_once') actions.push({ id: option.optionId, label: option.name, effect: option.kind === 'allow_once' ? 'allow-once' : 'deny-once' })
  }
  if (!actions.length || actions.filter(action => action.effect === 'allow-once').length > 1) return
  return { id, kind: 'tool-approval', status: 'pending', title: bounded(tool.title, 1024) ? tool.title : 'Cursor tool confirmation',
    fields: [{ id: 'action', kind: 'choice', label: '', required: true, choices: actions.map(({ id, label }) => ({ id, label })) }],
    approval: { scope: CURSOR_ACP_APPROVAL, actionFieldId: 'action', actions } }
}

export interface AcpPermission {
  interaction: AgentInteraction
  prepare(optionId?: string): (() => void) | null
}
export interface CursorAcpCallbacks {
  mayPrompt(): boolean
  session(id: string): void
  update(update: Json): void
  permission(request: AcpPermission): void
  result(success: boolean, error?: string): void
}

/** One isolated ACP process per turn. No arbitrary RPC, native settings changes, or fallback dispatch. */
export function runCursorAcp(launcher: CursorLauncher, cwd: string, previousId: string | undefined, text: string, prefix: string, callbacks: CursorAcpCallbacks): CursorProcess {
  validateCursorLauncher(launcher)
  const grouped = process.platform !== 'win32'
  const child = spawn(launcher.path, ['acp'], { cwd, env: cursorEnvironment(), stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: grouped, windowsHide: true })
  const decoder = new StringDecoder('utf8'), timers: ReturnType<typeof setTimeout>[] = []
  const ids = new Set<RpcId>(), pending = new Set<RpcId>()
  let phase: 'initialize' | 'session' | 'prompt' | 'done' = 'initialize', sessionId = previousId, ordinal = 0
  let stopped = false, ended = false, malformed = false, limited = false, bytes = 0, buf = '', stderr = ''
  let reapingCompletedServer = false
  const signal = (value: NodeJS.Signals) => {
    if (ended || !child.pid) return
    try { if (grouped) process.kill(-child.pid, value); else child.kill(value) } catch { /* Already exited. */ }
  }
  const stop = () => {
    if (stopped || ended) return
    stopped = true; pending.clear(); signal('SIGINT')
    timers.push(setTimeout(() => signal('SIGTERM'), 1000), setTimeout(() => signal('SIGKILL'), 2500))
    for (const timer of timers) timer.unref()
  }
  const fail = (error?: unknown) => { if (error instanceof CursorLimitError) limited = true; else malformed = true; stop() }
  const write = (frame: Json) => {
    if (stopped || ended || !child.stdin.writable) throw new Error('acp-not-writable')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }
  const call = (id: number, method: string, params: Json) => write({ id, method, params })
  const finish = (success: boolean, error?: string) => {
    if (pending.size) throw new Error('acp-unsettled-permission')
    clearTimeout(setup)
    phase = 'done'; callbacks.result(success, error); child.stdin.end()
    // Native ACP is a server and may keep running after EOF. Reap our server only
    // after a final response; awaiting its close still fences the next writer.
    timers.push(setTimeout(() => { if (!stopped) { reapingCompletedServer = true; signal('SIGTERM') } }, 250),
      setTimeout(() => { if (!stopped) signal('SIGKILL') }, 2500))
    for (const timer of timers) timer.unref()
  }
  const setup = setTimeout(() => { if (phase !== 'prompt' && phase !== 'done') fail() }, 20000)
  setup.unref()

  const receive = (frame: Json): void => {
    if (frame.jsonrpc !== '2.0') throw new Error('acp-frame')
    // The server keeps publishing UI hints (command lists, titles) after the final response; the turn is already settled.
    if (phase === 'done') return
    const params = record(frame.params)
    if (frame.method === 'session/update' && frame.id === undefined) {
      if (phase !== 'prompt' && !(phase === 'session' && previousId)) throw new Error('acp-unexpected-update')
      if (params.sessionId !== sessionId) throw new Error('acp-foreign-update')
      // session/load replays history; do not duplicate previously observed messages.
      if (phase === 'prompt') callbacks.update(record(params.update))
      return
    }
    if (typeof frame.method === 'string' && rpcId(frame.id)) {
      const id = frame.id
      if (ids.has(id)) throw new Error('acp-reused-request-id')
      if (ids.size >= 1024) throw new CursorLimitError('acp-request-limit')
      ids.add(id)
      if (frame.method !== 'session/request_permission') {
        write({ id, error: { code: -32601, message: 'Method not supported' } }); return
      }
      if (phase !== 'prompt' || params.sessionId !== sessionId) throw new Error('acp-foreign-permission')
      const interaction = parseAcpPermission(`${prefix}:permission:${++ordinal}`, params)
      const cancel = { outcome: 'cancelled' }
      if (!interaction || pending.size >= 32) { write({ id, result: { outcome: cancel } }); return }
      pending.add(id)
      callbacks.permission({ interaction, prepare: optionId => {
        if (stopped || ended || phase !== 'prompt' || !child.stdin.writable || !pending.has(id)) return null
        const choice = optionId === undefined ? undefined : interaction.fields[0].kind === 'choice' && interaction.fields[0].choices.find(item => item.id === optionId)
        if (optionId !== undefined && !choice) return null
        return () => {
          if (!pending.delete(id)) throw new Error('acp-stale-permission')
          write({ id, result: { outcome: choice ? { outcome: 'selected', optionId: choice.id } : cancel } })
        }
      } })
      return
    }
    if (frame.method !== undefined || frame.id !== (phase === 'initialize' ? 1 : phase === 'session' ? 2 : 3) || Object.hasOwn(frame, 'result') === Object.hasOwn(frame, 'error')) throw new Error('acp-unexpected-response')
    if (frame.error !== undefined) {
      const message = record(frame.error).message
      finish(false, typeof message === 'string' ? message.slice(0, 8192) : undefined); return
    }
    const result = record(frame.result)
    if (phase === 'initialize') {
      if (result.protocolVersion !== 1) throw new Error('acp-version')
      phase = 'session'
      call(2, previousId ? 'session/load' : 'session/new', { cwd, mcpServers: [], ...(previousId ? { sessionId: previousId } : {}) })
    } else if (phase === 'session') {
      if (!previousId) {
        if (!cursorChatId(result.sessionId)) throw new Error('acp-invalid-session-id')
        sessionId = result.sessionId
      }
      callbacks.session(sessionId!)
      if (!callbacks.mayPrompt()) { stop(); return }
      clearTimeout(setup)
      phase = 'prompt'
      call(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
    } else {
      if (!['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(String(result.stopReason))) throw new Error('acp-stop-reason')
      finish(result.stopReason === 'end_turn' || result.stopReason === 'max_tokens' || result.stopReason === 'max_turn_requests')
    }
  }
  child.stdout.on('data', (data: Buffer) => {
    if (stopped || ended) return
    try {
      bytes += data.length
      if (bytes > CURSOR_STREAM_LIMIT) throw new CursorLimitError('acp-stream-limit')
      buf += decoder.write(data)
      let end: number
      while (!stopped && (end = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, end); buf = buf.slice(end + 1)
        if (Buffer.byteLength(line) > 2 * 1024 * 1024) throw new Error('acp-frame-limit')
        if (line.trim()) receive(record(JSON.parse(line)))
      }
      if (Buffer.byteLength(buf) > 2 * 1024 * 1024) throw new Error('acp-frame-limit')
    } catch (error) { fail(error) }
  })
  child.stderr.on('data', data => { stderr = (stderr + String(data)).slice(-8192) })
  child.stdin.on('error', () => { if (phase !== 'done' && !stopped) fail() })
  const started = new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(new AgentOperationError('unavailable')))
    child.once('spawn', () => {
      try { if (!stopped) call(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} }); resolve() }
      catch (error) { fail(error); reject(new AgentOperationError('unavailable')) }
    })
  })
  void started.catch(() => {})
  const closed = new Promise<CursorExit>(resolve => child.once('close', (code, signal) => {
    ended = true; clearTimeout(setup); for (const timer of timers) clearTimeout(timer)
    if (!stopped && (buf.trim() || pending.size)) malformed = true
    const reaped = reapingCompletedServer && phase === 'done' && !stopped && (code === 143 || signal === 'SIGTERM' || signal === 'SIGKILL' || process.platform === 'win32')
    pending.clear(); resolve({ code: reaped ? 0 : code, stopped, malformed, limited, stderr })
  }))
  return { started, closed, stop }
}
