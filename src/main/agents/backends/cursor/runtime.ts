import { execFile, spawn } from 'node:child_process'
import { access, realpath, stat } from 'node:fs/promises'
import { constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { AgentOperationError } from '../../../../shared/agent/types'
import { CURSOR_STREAM_LIMIT, CursorLimitError } from './limits'

export interface CursorLauncher { readonly path: string; readonly signature: string; readonly version: string; readonly promptRoute: 'agent'; readonly acp?: true }
/** The dedicated chat action has no command tree in the verified Cursor CLI.
 * Root --help is insufficient: Commander also dispatches hidden root commands.
 */
export function cursorPromptRoute(rootHelp: string, chatHelp: string): 'agent' {
  if (!/^Commands:\s*$/m.test(rootHelp) || !/^  agent(?:\s|$)/m.test(rootHelp) ||
      !/^Usage:\s+\S+\s+agent\s+\[options\]\s+\[prompt\.\.\.\]\s*$/m.test(chatHelp) ||
      !/Start the Cursor Agent/.test(chatHelp) || /^Commands:/m.test(chatHelp)) throw new AgentOperationError('unavailable')
  return 'agent'
}
function signature(file: string): string { const s = statSync(file); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}` }
export function validateCursorLauncher(launcher: CursorLauncher): void {
  try { if (launcher.promptRoute === 'agent' && signature(launcher.path) === launcher.signature) return } catch { /* Missing/replaced launchers require a new selection. */ }
  throw new AgentOperationError('unavailable')
}
export function cursorEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_OPEN_BROWSER: '1' }
  // Never give another backend sPi's private Pi bridge token/preload or Electron boot flags.
  for (const key of Object.keys(env)) if (key.startsWith('SPI_') || ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_VITE_DEV_SERVER_URL'].includes(key)) delete env[key]
  return env
}
export function cursorRead(path: string, args: string[], cwd?: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    let failed = false, output: string | undefined
    const child = execFile(path, args, { cwd, signal, env: cursorEnvironment(), timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, windowsHide: true }, (error, stdout) => { failed = !!error; output = stdout })
    // Abort can reject the execFile callback before the child has actually died.
    // Keep cleanup ownership until close, just as for a generation turn.
    child.once('close', () => failed || output === undefined ? reject(new AgentOperationError('unavailable')) : resolve(output))
  })
}
/** Observational help/version only; sPi never invokes login/install/update or reads credential files. */
export async function findCursorLauncher(locations?: readonly string[], signal?: AbortSignal): Promise<CursorLauncher> {
  const names = process.platform === 'win32' ? ['cursor-agent.exe', 'agent.exe'] : ['cursor-agent', 'agent']
  const directories = locations ?? [...(process.env.PATH ?? '').split(delimiter).filter(Boolean), join(homedir(), '.local', 'bin')]
  const seen = new Set<string>()
  for (const name of names) for (const directory of [...new Set(directories)]) {
    if (signal?.aborted) throw new AgentOperationError('unavailable')
    try {
      const path = await realpath(join(directory, name))
      if (seen.has(path)) continue
      seen.add(path)
      if (!(await stat(path)).isFile()) continue
      await access(path, constants.X_OK)
      const before = signature(path), help = await cursorRead(path, ['--help'], undefined, signal)
      if (!/Cursor Agent/.test(help) || !['--print', '--output-format', 'stream-json', '--stream-partial-output', '--resume'].every(flag => help.includes(flag))) continue
      const promptRoute = cursorPromptRoute(help, await cursorRead(path, ['agent', '--help'], undefined, signal))
      const version = (await cursorRead(path, ['--version'], undefined, signal)).trim()
      const acpHelp = await cursorRead(path, ['help', 'acp'], undefined, signal).catch(() => '')
      const acp = /^Usage:\s+\S+\s+acp\s+\[options\]\s*$/m.test(acpHelp) && /Start the Cursor Agent as an ACP \(Agent Client Protocol\) server/.test(acpHelp) && !/^Commands:/m.test(acpHelp)
      if (!/^[a-zA-Z0-9._+-]{1,100}$/.test(version) || before !== signature(path)) continue
      if (signal?.aborted) throw new AgentOperationError('unavailable')
      return Object.freeze({ path, signature: before, version, promptRoute, ...(acp ? { acp: true as const } : {}) })
    } catch { /* A name collision or unavailable executable is not a usable Cursor CLI. */ }
  }
  throw new AgentOperationError('unavailable')
}
/** `limited`: a per-turn resource guard stopped the run (retryable). `malformed`: corrupt/foreign traffic (fail closed). */
export interface CursorExit { code: number | null; stopped: boolean; malformed: boolean; limited: boolean; stderr: string }
export interface CursorProcess { started: Promise<void>; closed: Promise<CursorExit>; stop(): void }
/** One owned, non-interactive turn. No shell, permission bypass, automatic retry or native RPC tunnel. */
export function runCursor(launcher: CursorLauncher, cwd: string, chatId: string | undefined, text: string, onLine: (value: unknown) => void, model?: string): CursorProcess {
  validateCursorLauncher(launcher)
  const args = ['--print', '--output-format', 'stream-json', '--stream-partial-output']
  if (chatId) args.push('--resume', chatId)
  if (model) args.push('--model', model)
  // -- only ends option parsing. At the root, Commander would STILL dispatch
  // a prompt equal to logout/update/help (including hidden command names).
  // Select the verified leaf chat action before providing the literal operand.
  args.push(launcher.promptRoute, '--', text)
  const grouped = process.platform !== 'win32'
  const child = spawn(launcher.path, args, { cwd, env: cursorEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], shell: false, detached: grouped, windowsHide: true })
  let stopped = false, malformed = false, limited = false, ended = false, pending = '', stderr = '', bytes = 0
  const timers: Array<ReturnType<typeof setTimeout>> = [], decoder = new StringDecoder('utf8')
  const signal = (value: NodeJS.Signals) => {
    if (ended || !child.pid) return
    try { if (grouped) process.kill(-child.pid, value); else child.kill(value) } catch { /* The owned process may already be exiting. */ }
  }
  const stop = () => {
    if (stopped || ended) return
    stopped = true; signal('SIGINT')
    timers.push(setTimeout(() => signal('SIGTERM'), 1000), setTimeout(() => signal('SIGKILL'), 2500))
    for (const timer of timers) timer.unref()
  }
  const parse = (line: string) => {
    if (!line.trim()) return
    if (Buffer.byteLength(line) > 2 * 1024 * 1024) throw new Error('frame-limit')
    onLine(JSON.parse(line))
  }
  const fail = (error?: unknown) => { if (error instanceof CursorLimitError) limited = true; else malformed = true; stop() }
  child.stdout.on('data', (data: Buffer) => {
    if (malformed || limited) return
    try {
      bytes += data.length
      if (bytes > CURSOR_STREAM_LIMIT) throw new CursorLimitError('stream-limit')
      pending += decoder.write(data)
      let at: number
      while ((at = pending.indexOf('\n')) >= 0) { const line = pending.slice(0, at); pending = pending.slice(at + 1); parse(line) }
      if (pending.length > 2 * 1024 * 1024) throw new Error('frame-limit')
    } catch (error) { fail(error) }
  })
  child.stderr.on('data', data => { stderr = (stderr + String(data)).slice(-8192) })
  const started = new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => reject(new AgentOperationError('unavailable'))) })
  // Install a handler immediately; callers may still be publishing the committed run.
  void started.catch(() => {})
  const closed = new Promise<CursorExit>(resolve => {
    child.once('close', code => {
      if (!malformed && !limited) {
        try {
          pending += decoder.end()
          if (pending.trim()) {
            // An owned stop (SIGINT/TERM/KILL) can cut the final line mid-frame. That unterminated
            // fragment is expected and discarded; complete corrupt lines were already fatal above.
            if (Buffer.byteLength(pending) > 2 * 1024 * 1024) throw new Error('frame-limit')
            let value: unknown
            try { value = JSON.parse(pending) } catch (error) { if (stopped && error instanceof SyntaxError) value = undefined; else throw error }
            if (value !== undefined) onLine(value)
          }
        } catch (error) { if (error instanceof CursorLimitError) limited = true; else malformed = true }
      }
      ended = true; for (const timer of timers) clearTimeout(timer)
      resolve({ code, stopped, malformed, limited, stderr })
    })
  })
  return { started, closed, stop }
}
