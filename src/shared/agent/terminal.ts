// Renderer-safe contract of the local-only, generation-scoped Agent terminal. No Electron, node or backend imports.
// Typed preload bridge is passive; only the prepared workspace registers the service before integrated cutover.
import type { AgentApiResult, AgentSessionTarget } from './api'
import type { AgentOperationErrorCode } from './types'

export interface AgentTerminalInfo extends AgentSessionTarget {
  terminalId: string
  /** Host-assigned. Input, resize and ACK are accepted only with the current one; attach replaces it. */
  attachmentToken: string
  cwd: string
  shell: string
  pid: number
  cols: number
  rows: number
}
export interface AgentTerminalSnapshot extends AgentTerminalInfo { history: string; seq: number }
export type AgentTerminalExitReason = 'exit' | 'closed' | 'session-recovering'
export type AgentTerminalEvent = AgentSessionTarget & { terminalId: string; attachmentToken: string } & (
  | { type: 'data'; seq: number; data: string }
  | { type: 'exit'; exitCode?: number; reason: AgentTerminalExitReason }
  /** A controlled code only; native error text never leaves main. */
  | { type: 'error'; message: AgentOperationErrorCode }
)

type Targeted<T> = { target: AgentSessionTarget } & T
type Attached<T> = Targeted<{ terminalId: string; attachmentToken: string } & T>
interface Call<R, V> { request: R; value: V }
export interface AgentTerminalApiCalls {
  open: Call<Targeted<{ cols: number; rows: number }>, AgentTerminalInfo>
  attach: Call<Targeted<{ terminalId: string }>, AgentTerminalSnapshot>
  get: Call<Targeted<{}>, AgentTerminalSnapshot | null>
  close: Call<Targeted<{ terminalId: string }>, void>
}
/** One-way messages. A stale target, terminal, owner or token has no effect and gets no reply. */
export interface AgentTerminalSendCalls {
  write: Attached<{ data: string }>
  resize: Attached<{ cols: number; rows: number }>
  acknowledge: Attached<{ seq: number }>
}
export const AGENT_TERMINAL_CHANNELS = Object.freeze({
  open: 'agent-terminal:open', attach: 'agent-terminal:attach', get: 'agent-terminal:get', close: 'agent-terminal:close'
} as const satisfies Record<keyof AgentTerminalApiCalls, `agent-terminal:${string}`>)
export const AGENT_TERMINAL_SENDS = Object.freeze({
  write: 'agent-terminal:write', resize: 'agent-terminal:resize', acknowledge: 'agent-terminal:ack'
} as const satisfies Record<keyof AgentTerminalSendCalls, `agent-terminal:${string}`>)
/** Channel name fixed by the M3 plan. Legacy payloads on it carry no generation/token and are ignored. */
export const AGENT_TERMINAL_EVENT = 'terminal:event'
export const AGENT_TERMINAL_INPUT_LIMIT = 64 * 1024

export type AgentTerminalLocalApi = {
  [K in keyof AgentTerminalApiCalls]: (request: AgentTerminalApiCalls[K]['request']) => Promise<AgentApiResult<AgentTerminalApiCalls[K]['value']>>
} & {
  [K in keyof AgentTerminalSendCalls]: (request: AgentTerminalSendCalls[K]) => void
} & {
  onEvent(listener: (event: AgentTerminalEvent) => void): () => void
}

/** Positional, throwing form consumed by renderer controllers. Rejections are AgentOperationError. */
export interface AgentTerminalClient {
  open(target: AgentSessionTarget, cols: number, rows: number): Promise<AgentTerminalInfo>
  attach(target: AgentSessionTarget, terminalId: string): Promise<AgentTerminalSnapshot>
  get(target: AgentSessionTarget): Promise<AgentTerminalSnapshot | null>
  write(target: AgentSessionTarget, terminalId: string, attachmentToken: string, data: string): void
  resize(target: AgentSessionTarget, terminalId: string, attachmentToken: string, cols: number, rows: number): void
  acknowledge(target: AgentSessionTarget, terminalId: string, attachmentToken: string, seq: number): void
  close(target: AgentSessionTarget, terminalId: string): Promise<void>
  onEvent(listener: (event: AgentTerminalEvent) => void): () => void
}

/** The subset of ipcRenderer the preload needs; injected so this module never imports Electron. */
export interface AgentTerminalIpc {
  invoke(channel: string, ...args: unknown[]): Promise<any>
  send(channel: string, ...args: unknown[]): void
  on(channel: string, listener: (event: any, ...args: any[]) => void): unknown
  removeListener(channel: string, listener: (event: any, ...args: any[]) => void): unknown
}
/** Builds `window.spi.agentTerminal`. Calling it registers nothing; only onEvent subscribes. */
export function createAgentTerminalPreload(ipc: AgentTerminalIpc): AgentTerminalLocalApi {
  return {
    open: request => ipc.invoke(AGENT_TERMINAL_CHANNELS.open, request),
    attach: request => ipc.invoke(AGENT_TERMINAL_CHANNELS.attach, request),
    get: request => ipc.invoke(AGENT_TERMINAL_CHANNELS.get, request),
    close: request => ipc.invoke(AGENT_TERMINAL_CHANNELS.close, request),
    write: request => ipc.send(AGENT_TERMINAL_SENDS.write, request),
    resize: request => ipc.send(AGENT_TERMINAL_SENDS.resize, request),
    acknowledge: request => ipc.send(AGENT_TERMINAL_SENDS.acknowledge, request),
    onEvent(listener) {
      const receive = (_event: unknown, payload: any) => {
        if (payload && Number.isSafeInteger(payload.generation) && typeof payload.attachmentToken === 'string') listener(payload as AgentTerminalEvent)
      }
      ipc.on(AGENT_TERMINAL_EVENT, receive)
      return () => { ipc.removeListener(AGENT_TERMINAL_EVENT, receive) }
    }
  }
}
