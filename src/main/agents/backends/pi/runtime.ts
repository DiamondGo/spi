import { spawn, type ChildProcess } from 'child_process'
import { randomUUID } from 'crypto'
import { StringDecoder } from 'string_decoder'
import { basename, dirname, join } from 'path'
import { realpathSync } from 'fs'
import { pathToFileURL } from 'url'
import type { PiRecord } from '../../../../shared/types'
import { piInvocation } from './invocation'
import { killProcessTree } from './processTree'
import { assertAgentOperation, runAgentBackground } from '../../agentOperationLease'

interface CommandResponse extends PiRecord { command: string; success: boolean; data?: unknown; error?: string }
interface Pending { command: string; complete(response: CommandResponse): void }

const EXIT_OUTPUT_GRACE_MS = 2000
/** Far above any real frame (images are base64 inside JSON); bounds memory for a runaway writer. */
const MAX_FRAME_CHARS = 64 * 1024 * 1024

/** Both are fixed production resource names; never supplied by a renderer or Pi profile. */
export function piContextProtocolPath(extensionPath: string): string {
  return join(dirname(extensionPath), basename(extensionPath) === 'spi-permission-extension.mjs' ? 'spi-pi-context-protocol.mjs' : 'piContextProtocol.js')
}

/** Explicit test-host sandbox paths only. Production omits this and preserves inherited Agent env.
 * Never persisted as command/env templates or provider configuration.
 */
export interface PiRuntimeEnvironment { readonly home?: string; readonly agentDirectory?: string }

/** One native Pi writer. LF-only JSONL framing; no readline or per-chunk UTF-8 conversion. */
export class PiRuntime {
  readonly child: ChildProcess
  onEvent: (event: PiRecord) => void = () => {}
  onExit: (code: number | null) => void = () => {}
  /** Native exit and stdout closure observed (natural EOF or bounded truncation). */
  onDrained: () => void = () => {}
  onStderr: (text: string) => void = () => {}
  private decoder = new StringDecoder('utf8')
  private stderrDecoder = new StringDecoder('utf8')
  // Keep chunks separate: searching even only the new suffix of a concatenated string forces V8
  // to flatten the whole rope on every chunk, which is still quadratic for large RPC frames.
  private frameParts: string[] = []
  private frameChars = 0
  private discardingFrame = false
  private pending = new Map<string, Pending>()
  private exited = false
  private stdoutClosed = false
  private streamFailure: Error | null = null
  private stderrTail = ''
  private exitFailure: Error | null = null
  private closeTimer?: ReturnType<typeof setTimeout>
  private outputTimer?: ReturnType<typeof setTimeout>
  private termination?: Promise<void>
  private rejectTermination?: (error: Error) => void
  private killRequested = false
  private resolveDrained!: () => void
  private readonly drained = new Promise<void>(resolve => { this.resolveDrained = resolve })
  private drainNotified = false

  get hasExited(): boolean { return this.exited }
  get failureMessage(): string { return this.exitFailure?.message || this.streamFailure?.message || 'Pi exited before the session became ready' }

  constructor(readonly id: string, readonly cwd: string, readonly sessionPath: string | undefined, piPath: string, extensionPath: string, permissionToken: string, nodePath?: string | null, environment?: PiRuntimeEnvironment) {
    const args = ['--mode', 'rpc', '--extension', extensionPath]
    if (sessionPath) args.push('--session', sessionPath)
    const invocation = piInvocation(piPath, args, { ...process.env,
      ...(environment?.home ? { HOME: environment.home, USERPROFILE: environment.home } : {}),
      ...(environment?.agentDirectory ? { PI_CODING_AGENT_DIR: environment.agentDirectory } : {}), SPI_PERMISSION_TOKEN: permissionToken }, nodePath)
    // Owned child-only preload, after invocation sanitization. Never accept inherited
    // NODE_OPTIONS or a renderer-selected module. It does not edit the selected Pi install.
    let protocolPath = piContextProtocolPath(extensionPath)
    try { protocolPath = (realpathSync.native ?? realpathSync)(protocolPath) } catch { /* Startup/detect checks report missing resources. */ }
    invocation.env.NODE_OPTIONS = '--import=' + pathToFileURL(protocolPath).href
    invocation.env.SPI_CONTEXT_PROTOCOL_PRELOAD = invocation.env.NODE_OPTIONS
    assertAgentOperation()
    this.child = runAgentBackground(() => spawn(invocation.command, invocation.args, { cwd, env: invocation.env, windowsHide: true }))
    this.child.stdin?.on('error', error => { this.failStream(error); this.onStderr('pi stdin: ' + error.message) })
    this.child.stdin?.on('close', () => this.failStream(new Error('Pi RPC input stream unavailable')))
    this.child.stdout?.on('data', (data: Buffer) => this.onData(data))
    const end = () => this.endOutput()
    this.child.stdout?.on('end', end)
    this.child.stdout?.on('close', end)
    this.child.stdout?.on('error', () => { end() })
    // Node's child close follows stdio closure; also covers spawn failure/missing stdout.
    this.child.on('close', end)
    this.child.stderr?.on('data', (data: Buffer) => {
      const text = this.stderrDecoder.write(data)
      this.stderrTail = (this.stderrTail + text).slice(-4096)
      if (text.trim()) this.onStderr(text.trim())
    })
    this.child.on('exit', (code, signal) => {
      if (this.exited) return
      console.error(`[pi:${this.id.slice(0, 8)}] exit code=${code}`)
      let reason = `Pi process exited (code ${code ?? 'none'}${signal ? ', signal ' + signal : ''}).`
      if (/node[^\n]*(?:not found|No such file|not recognized)|(?:not found|No such file)[^\n]*node/i.test(this.stderrTail)) {
        reason += ' Node.js is missing from the Pi launcher environment. The GUI PATH may differ from your terminal; check the Pi launcher and login-shell Node.js >=22.19.'
      } else if (/Cannot find module|ERR_MODULE_NOT_FOUND|error while loading shared libraries/.test(this.stderrTail)) {
        reason += ' Pi or an extension dependency could not be loaded; check the local Pi startup diagnostic.'
      }
      this.finish(new Error(reason), code)
    })
    this.child.on('error', error => {
      if (this.exited) return
      // ChildProcess also emits error for failed control operations on an already spawned child.
      // Only an actual startup failure (no PID), or exit itself, can retire the native writer.
      if (this.child.pid !== undefined) { this.failStream(new Error('Pi process control failed')); return }
      const failure = new Error(`failed to launch pi: ${error.message}`)
      this.onStderr(failure.message); this.finish(failure, null)
    })
  }

  private rejectPending(error: Error): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) entry.complete({ type: 'response', command: entry.command, success: false, error: error.message })
  }
  private failStream(error: Error): void {
    if (!this.streamFailure) this.streamFailure = error
    this.rejectPending(error)
    // Closing a pipe does NOT prove the native writer exited. terminate() still waits for exit.
  }
  private endOutput(): void {
    if (this.stdoutClosed) return
    this.stdoutClosed = true
    clearTimeout(this.outputTimer); this.outputTimer = undefined
    // A frame without LF is incomplete. Keep the decoder/buffer across exit, not across EOF.
    this.decoder.end(); this.frameParts = []; this.frameChars = 0
    this.failStream(new Error('Pi RPC output stream closed'))
    this.notifyDrained()
  }
  private notifyDrained(): void {
    if (this.drainNotified || !this.exited || !this.stdoutClosed) return
    this.drainNotified = true
    this.resolveDrained(); this.onDrained()
  }
  private boundOutputDrain(): void {
    if (this.stdoutClosed || this.outputTimer) return
    this.outputTimer = setTimeout(() => {
      this.outputTimer = undefined
      if (!this.exited || this.stdoutClosed) return
      // Extensions may leave descendants holding stdout open after Pi itself exits.
      // Close only our old read pipe, never signal descendants or claim they stopped.
      try { this.onStderr('Pi stdout did not close after exit; tail output may be truncated.') } catch { /* Diagnostics cannot prevent closure. */ }
      if (this.child.stdout) this.child.stdout.destroy()
      else this.endOutput()
    }, EXIT_OUTPUT_GRACE_MS)
    this.outputTimer.unref?.()
  }
  private finish(error: Error, code: number | null): void {
    this.exited = true; this.exitFailure = error
    clearTimeout(this.closeTimer)
    this.boundOutputDrain()
    // Reject writes/RPC immediately, but do not discard buffered UTF-8 or unread output.
    this.rejectPending(error)
    try { this.onExit(code) } finally { this.notifyDrained() }
  }
  private onData(data: Buffer): void {
    if (this.stdoutClosed) return
    const text = this.decoder.write(data)
    let start = 0
    while (!this.stdoutClosed && start < text.length) {
      const index = text.indexOf('\n', start), end = index < 0 ? text.length : index
      if (this.discardingFrame) {
        if (index < 0) return
        this.discardingFrame = false; start = index + 1; continue
      }
      const part = text.slice(start, end)
      this.frameChars += part.length
      if (this.frameChars > MAX_FRAME_CHARS) {
        this.frameParts = []; this.frameChars = 0; this.discardingFrame = index < 0
        this.failStream(new Error('Pi RPC frame exceeded 64 MiB'))
        try { this.onStderr('Pi sent an RPC frame larger than 64 MiB; it was discarded.') } catch { /* Diagnostics only. */ }
        if (index < 0) return
        start = index + 1; continue
      }
      if (part) this.frameParts.push(part)
      if (index < 0) return
      const line = this.frameParts.join('').replace(/\r$/, '')
      this.frameParts = []; this.frameChars = 0; start = index + 1
      if (!line.trim()) continue
      let record: PiRecord
      try {
        const value: unknown = JSON.parse(line)
        if (!value || typeof value !== 'object' || Array.isArray(value) || typeof (value as PiRecord).type !== 'string') continue
        record = value as PiRecord
      } catch { continue }
      if (record.type === 'response') {
        const entry = typeof record.id === 'string' ? this.pending.get(record.id) : undefined
        if (entry && record.command === entry.command && typeof record.success === 'boolean') {
          this.pending.delete(record.id as string); entry.complete(record as CommandResponse)
        }
        // Late, uncorrelated and parse-error responses are not session events.
      } else {
        try { this.onEvent(record) }
        catch { try { this.onStderr('sPi failed to handle a Pi event; continuing with the next one.') } catch { /* Diagnostics only. */ } }
      }
    }
  }

  sendCommand(type: string, fields: Record<string, unknown> = {}, timeoutMs = 15000): Promise<unknown> {
    return this.captureCommand(type, fields, timeoutMs, value => value)
  }
  /** Synchronous response-frame capture, before decoding any following event in the same chunk. */
  readAtBoundary<T>(type: 'get_state' | 'get_messages', capture: (data: unknown) => T): Promise<T> {
    return this.captureCommand(type, {}, 15000, capture) as Promise<T>
  }
  private captureCommand(type: string, fields: Record<string, unknown>, timeoutMs: number, capture: (data: unknown) => unknown): Promise<unknown> {
    try { assertAgentOperation() } catch (error) { return Promise.reject(error) }
    if (this.exited) return Promise.reject(this.exitFailure || new Error(this.failureMessage))
    if (this.streamFailure) return Promise.reject(this.streamFailure)
    const stream = this.child.stdin
    if (!stream || stream.destroyed || stream.writableEnded || stream.writable === false) return Promise.reject(new Error('Pi RPC input stream unavailable'))
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`command timeout: ${type}`)) }, timeoutMs)
      this.pending.set(id, { command: type, complete: response => {
        clearTimeout(timer)
        if (response.success) { try { resolve(capture(response.data)) } catch (error) { reject(error) } }
        else reject(new Error(response.error || `command failed: ${type}`))
      } })
      try {
        // fields cannot overwrite the correlation ID or operation selected by the adapter.
        const frame = JSON.stringify({ ...fields, id, type }) + '\n'
        try { assertAgentOperation() } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); return }
        stream.write(frame, error => { if (error) this.failStream(error) })
      } catch (error) { this.failStream(error instanceof Error ? error : new Error('Pi RPC write failed')) }
    })
  }
  close(): void {
    if (this.exited) return
    try { this.child.stdin?.end() } catch {}
    this.closeTimer ??= setTimeout(() => { if (!this.exited) this.child.kill() }, 3000)
    this.closeTimer.unref?.()
  }
  /** Bounded wait only: close() retains its stdin EOF / delayed signal grace period. */
  waitForExit(): Promise<void> {
    if (this.drainNotified) return Promise.resolve()
    if (this.termination) return this.termination
    this.termination = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Pi process did not exit or drain output; recovery cancelled')), 5000)
      this.rejectTermination = error => { clearTimeout(timer); reject(error) }
      void this.drained.then(() => { clearTimeout(timer); resolve() })
    }).finally(() => { this.termination = undefined; this.rejectTermination = undefined; this.killRequested = false })
    return this.termination
  }
  /** Never replace a writer until real exit AND its tail output have drained. */
  terminate(): Promise<void> {
    const wait = this.waitForExit()
    if (!this.exited && !this.killRequested) {
      this.killRequested = true
      // Takes Pi's bash-tool descendants with it; a plain child.kill('SIGKILL') orphans them.
      // Synchronous when there is no PID to resolve a tree for.
      killProcessTree(this.child).catch(() => this.rejectTermination?.(new Error('Pi process termination failed')))
    }
    return wait
  }
  kill(): void { this.child.kill() }
}
