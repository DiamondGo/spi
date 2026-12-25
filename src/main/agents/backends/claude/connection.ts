import { AcpConnection as BaseAcpConnection, type AcpHandlers } from '../acp/connection'
import { claudeEnvironment, validateClaudeLauncher, type ClaudeLauncher } from './runtime'

export { AcpClosedError, AcpRemoteError, AcpTimeoutError, record, type AcpExit, type AcpHandlers, type AcpId, type Json } from '../acp/connection'

/** One long-lived bundled claude-agent-acp server for one sPi session. Exposes semantic JSON-RPC only, never a raw tunnel. */
export class AcpConnection extends BaseAcpConnection {
  constructor(launcher: ClaudeLauncher, cwd: string, handlers: AcpHandlers) {
    super({ command: launcher.runner, args: [launcher.adapter], cwd, env: claudeEnvironment(launcher), validate: () => validateClaudeLauncher(launcher) }, handlers)
  }
}
