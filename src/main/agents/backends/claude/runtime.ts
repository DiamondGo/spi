import { execFile } from 'node:child_process'
import { access, realpath, stat } from 'node:fs/promises'
import { constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { AgentOperationError } from '../../../../shared/agent/types'

/** The bundled adapter passes the session's MCP servers and settings at initialize, which older Claude Code refuses. */
export const CLAUDE_MIN_VERSION = '2.1.327'
export interface ClaudeLauncher {
  /** Node-compatible runtime for the bundled adapter: Electron itself in node mode, or Node in tests. */
  readonly runner: string
  readonly adapter: string
  readonly claude: string
  readonly signature: string
  readonly version: string
}
export const claudeSessionId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
function fileSignature(file: string): string { const s = statSync(file); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}` }
function signature(launcher: Pick<ClaudeLauncher, 'runner' | 'adapter' | 'claude'>): string { return [launcher.runner, launcher.adapter, launcher.claude].map(fileSignature).join('|') }
export function validateClaudeLauncher(launcher: ClaudeLauncher): void {
  try { if (signature(launcher) === launcher.signature) return } catch { /* Missing/replaced files require a new selection. */ }
  throw new AgentOperationError('unavailable')
}
export function claudeEnvironment(launcher?: Pick<ClaudeLauncher, 'claude'>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  // Never give another backend sPi's private Pi bridge token/preload or Electron boot flags.
  for (const key of Object.keys(env)) if (key.startsWith('SPI_') || ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_VITE_DEV_SERVER_URL', 'CLAUDE_CODE_EXECUTABLE'].includes(key)) delete env[key]
  if (launcher) { env.ELECTRON_RUN_AS_NODE = '1'; env.CLAUDE_CODE_EXECUTABLE = launcher.claude }
  return env
}
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number), right = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0)
  return 0
}
/** `claude --version` prints e.g. "2.1.353 (Claude Code)". */
export function parseClaudeVersion(output: string): string | undefined {
  const match = /^(\d{1,4}\.\d{1,4}\.\d{1,6})\s+\(Claude Code\)\s*$/m.exec(output.trim())
  return match?.[1]
}
function run(path: string, args: string[], signal?: AbortSignal): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    let result: { code: number | null; stdout: string } | undefined
    const child = execFile(path, args, { signal, env: claudeEnvironment(), timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => {
      result = { code: error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null) : 0, stdout: String(stdout) }
    })
    child.once('close', () => result ? resolve(result) : reject(new AgentOperationError('unavailable')))
  })
}
export function claudeSearchPath(): string[] {
  const home = homedir()
  // Desktop launches often inherit a shorter PATH than the user's terminal.
  return [...(process.env.PATH ?? '').split(delimiter).filter(Boolean), join(home, '.local', 'bin'), join(home, '.claude', 'local'), join(home, '.npm-global', 'bin'), ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])]
}
/** Observational `--version` only; sPi never invokes login/install/update or reads credential files. */
export async function findClaudeLauncher(options: { runner: string; adapter: string; locations?: readonly string[]; signal?: AbortSignal }): Promise<ClaudeLauncher> {
  const { runner, adapter, signal } = options
  try { if (!(await stat(runner)).isFile() || !(await stat(adapter)).isFile()) throw new Error('missing') } catch { throw new AgentOperationError('unavailable') }
  const names = process.platform === 'win32' ? ['claude.exe'] : ['claude']
  const seen = new Set<string>()
  for (const name of names) for (const directory of [...new Set(options.locations ?? claudeSearchPath())]) {
    if (signal?.aborted) throw new AgentOperationError('unavailable')
    try {
      const path = await realpath(join(directory, name))
      if (seen.has(path)) continue
      seen.add(path)
      if (!(await stat(path)).isFile()) continue
      await access(path, constants.X_OK)
      const before = signature({ runner, adapter, claude: path })
      const output = await run(path, ['--version'], signal)
      const version = output.code === 0 ? parseClaudeVersion(output.stdout) : undefined
      if (!version || compareVersions(version, CLAUDE_MIN_VERSION) < 0 || before !== signature({ runner, adapter, claude: path })) continue
      if (signal?.aborted) throw new AgentOperationError('unavailable')
      return Object.freeze({ runner, adapter, claude: path, signature: before, version })
    } catch { /* A name collision, an outdated CLI or an unavailable executable is not a usable Claude Code. */ }
  }
  throw new AgentOperationError('unavailable')
}
