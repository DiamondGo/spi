import { execFile } from 'node:child_process'
import { access, realpath, stat } from 'node:fs/promises'
import { constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { AgentOperationError } from '../../../../shared/agent/types'

export interface AgyLauncher { readonly path: string; readonly signature: string; readonly version: string }
export const agyConversationId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
function signature(file: string): string { const s = statSync(file); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}` }
export function validateAgyLauncher(launcher: AgyLauncher): void {
  try { if (signature(launcher.path) === launcher.signature) return } catch { /* Missing/replaced launchers require a new selection. */ }
  throw new AgentOperationError('unavailable')
}
export function agyEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_OPEN_BROWSER: '1' }
  // Never give another backend sPi's private Pi bridge token/preload or Electron boot flags.
  for (const key of Object.keys(env)) if (key.startsWith('SPI_') || ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_VITE_DEV_SERVER_URL'].includes(key)) delete env[key]
  return env
}
interface AgyOutput { code: number | null; stdout: string; stderr: string }
/** agy prints usage to stderr, so both streams are returned; callers decide what an exit code means. */
export function agyRun(path: string, args: string[], signal?: AbortSignal, timeout = 8000): Promise<AgyOutput> {
  return new Promise((resolve, reject) => {
    let result: AgyOutput | undefined
    const child = execFile(path, args, { signal, env: agyEnvironment(), timeout, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null) : 0
      result = { code, stdout: String(stdout), stderr: String(stderr) }
    })
    // Abort can reject the execFile callback before the child has actually died; keep ownership until close.
    child.once('close', () => result ? resolve(result) : reject(new AgentOperationError('unavailable')))
  })
}
export function isAgyAcpHelp(help: string): boolean {
  return /^Usage:\s+\S+\s+acp\s+\[flags\]\s*$/m.test(help) && /Start the Agent Client Protocol \(ACP\) stdio server/.test(help)
}
/** Observational help/version only; sPi never invokes login/install/update or reads credential files. */
export async function findAgyLauncher(locations?: readonly string[], signal?: AbortSignal): Promise<AgyLauncher> {
  const names = process.platform === 'win32' ? ['agy.exe'] : ['agy']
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
      const help = await agyRun(path, ['help', 'acp'], signal)
      if (help.code !== 0 || !isAgyAcpHelp(help.stdout + help.stderr)) continue
      const version = await agyRun(path, ['--version'], signal)
      const value = version.stdout.trim()
      if (version.code !== 0 || !/^[a-zA-Z0-9._+-]{1,100}$/.test(value) || before !== signature(path)) continue
      if (signal?.aborted) throw new AgentOperationError('unavailable')
      return Object.freeze({ path, signature: before, version: value })
    } catch { /* A name collision or unavailable executable is not a usable agy. */ }
  }
  throw new AgentOperationError('unavailable')
}
/** Permanent native delete. A conversation agy no longer knows is already gone, which is the requested end state. */
export async function deleteAgyConversation(launcher: AgyLauncher, id: string): Promise<void> {
  if (!agyConversationId(id)) throw new AgentOperationError('invalid-request')
  validateAgyLauncher(launcher)
  const result = await agyRun(launcher.path, ['conversations', 'clean', '--yes', id], undefined, 30000)
  if (result.code === 0) return
  if (result.code === 1 && /conversation "[0-9a-f-]+" not found/i.test(result.stderr)) return
  throw new AgentOperationError('unavailable')
}
