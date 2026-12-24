import { AcpConnection as BaseAcpConnection, type AcpHandlers } from '../acp/connection'
import { agyEnvironment, validateAgyLauncher, type AgyLauncher } from './runtime'

export { AcpClosedError, AcpRemoteError, AcpTimeoutError, record, type AcpExit, type AcpHandlers, type AcpId, type Json } from '../acp/connection'

/** One long-lived `agy acp` server for one sPi session. Exposes semantic JSON-RPC only, never a raw tunnel. */
export class AcpConnection extends BaseAcpConnection {
  constructor(launcher: AgyLauncher, cwd: string, handlers: AcpHandlers) {
    super({ command: launcher.path, args: ['acp'], cwd, env: agyEnvironment(), validate: () => validateAgyLauncher(launcher) }, handlers)
  }
}
