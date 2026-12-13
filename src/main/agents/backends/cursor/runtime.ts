import { execFile } from 'node:child_process'
import { access, realpath, stat } from 'node:fs/promises'
import { constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { AgentOperationError } from '../../../../shared/agent/types'

export interface CursorLauncher { readonly path: string; readonly signature: string; readonly version: string }
function signature(file: string): string { const s = statSync(file); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}` }
export function validateCursorLauncher(launcher: CursorLauncher): void {
  try { if (signature(launcher.path) === launcher.signature) return } catch { /* Missing/replaced launchers require a new selection. */ }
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
/** `acp` is hidden from root help, so its own help is the proof of the ACP server entry. */
export function isCursorAcpHelp(help: string): boolean {
  return /^Usage:\s+\S+(?:\s+agent)?\s+acp\s+\[options\]\s*$/m.test(help) && /Start the Cursor Agent as an ACP \(Agent Client Protocol\) server/.test(help) && !/^Commands:/m.test(help)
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
      const before = signature(path)
      if (!/Cursor Agent/.test(await cursorRead(path, ['--help'], undefined, signal))) continue
      if (!isCursorAcpHelp(await cursorRead(path, ['help', 'acp'], undefined, signal))) continue
      const version = (await cursorRead(path, ['--version'], undefined, signal)).trim()
      if (!/^[a-zA-Z0-9._+-]{1,100}$/.test(version) || before !== signature(path)) continue
      if (signal?.aborted) throw new AgentOperationError('unavailable')
      return Object.freeze({ path, signature: before, version })
    } catch { /* A name collision or unavailable executable is not a usable Cursor CLI. */ }
  }
  throw new AgentOperationError('unavailable')
}
/** `limited`: a per-turn resource guard stopped the run (retryable). `malformed`: corrupt/foreign traffic (fail closed). */
export interface CursorExit { code: number | null; stopped: boolean; malformed: boolean; limited: boolean; stderr: string }
export interface CursorProcess { started: Promise<void>; closed: Promise<CursorExit>; stop(): void }
