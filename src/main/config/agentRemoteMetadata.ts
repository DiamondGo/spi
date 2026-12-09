// Strict access to the client's pairing metadata for the new write path. Prepared module: the production
// RemoteClientService is switched to it by the stage-7 integration, not by importing this file.
import { join } from 'path'
import type { AgentForgetNotice, AgentForgetResult } from '../../shared/agent/bootstrap'
import { isAgentHostId } from '../../shared/agent/persistence'
import type { TransportAddress } from '../remote/transport'
import type { AgentStateStore } from './agentStateStore'
import { inspectJsonObject, jsonObject, updateJsonObject } from './atomicJson'

export const REMOTE_HOSTS_FILE = 'spi-remote-hosts.json'
export interface RemoteHostRecord { id: string; name: string; hostKey: string; address: TransportAddress; pairedAt: number }
export type RemoteMetadataRead =
  | { status: 'missing' | 'ready'; hosts: RemoteHostRecord[] }
  | { status: 'invalid' | 'unreadable' | 'unsupported-version' }

function text(value: unknown): value is string { return typeof value === 'string' && value.length > 0 }
function address(value: unknown): value is TransportAddress { return jsonObject(value) && typeof value.kind === 'string' }
/** Same acceptance rule as the existing client, so no already usable pairing disappears. */
function usable(value: unknown): boolean { return jsonObject(value) && typeof value.id === 'string' && typeof value.hostKey === 'string' && address(value.address) }
function problem(data: Record<string, unknown>): 'invalid' | 'unsupported-version' | null {
  if (data.version !== undefined && data.version !== 1) return 'unsupported-version'
  return data.hosts !== undefined && !Array.isArray(data.hosts) ? 'invalid' : null
}
function plain(value: unknown): unknown { try { return JSON.parse(JSON.stringify(value)) } catch { return undefined } }

/** Every call reads the CURRENT disk document; nothing is cached or written back from startup state.
 * Writes touch only the matching host record: legacy `layouts` (present or absent), other records and unknown
 * keys stay as stored. Damaged, unreadable or newer documents are refused, never rebuilt.
 */
export function createAgentRemoteMetadata(dataDir: string) {
  const file = join(dataDir, REMOTE_HOSTS_FILE)
  function read(): RemoteMetadataRead {
    let document: ReturnType<typeof inspectJsonObject>
    try { document = inspectJsonObject(file) } catch { return { status: 'unreadable' } }
    if (document.kind === 'missing') return { status: 'missing', hosts: [] }
    if (document.kind === 'invalid') return { status: 'invalid' }
    const bad = problem(document.value)
    if (bad) return { status: bad }
    return { status: 'ready', hosts: ((document.value.hosts ?? []) as unknown[]).filter(usable) as RemoteHostRecord[] }
  }
  function hosts(): RemoteHostRecord[] {
    const current = read()
    if (current.status !== 'missing' && current.status !== 'ready') throw new Error(`Remote host metadata is ${current.status} at ${file}; file was not changed`)
    return current.hosts
  }
  /** Unavailable metadata grants no access. */
  function has(id: string): boolean { try { return hosts().some(host => host.id === id) } catch { return false } }
  function update(change: (records: unknown[]) => unknown[]): void {
    updateJsonObject(file, data => {
      if (problem(data)) throw new Error(`Unsupported remote host metadata at ${file}; file was not changed`)
      data.hosts = change((data.hosts ?? []) as unknown[])
      data.version = 1
    })
  }
  const matches = (value: unknown, id: string): value is Record<string, unknown> => jsonObject(value) && value.id === id
  /** Add or replace one pairing; unknown keys on a record with the same host ID are retained. */
  function pair(value: RemoteHostRecord): void {
    const record = plain(value)
    if (!jsonObject(record) || !text(record.id) || typeof record.name !== 'string' || !text(record.hostKey) || !address(record.address) || !Number.isFinite(record.pairedAt)) throw new Error('Invalid remote host record')
    update(records => {
      const previous = records.find(item => matches(item, record.id as string))
      return [...records.filter(item => !matches(item, record.id as string)), { ...(jsonObject(previous) ? previous : {}), ...record }]
    })
  }
  /** Connect (rediscovered address) and rename. Never inserts: a late callback cannot resurrect a forgotten host. */
  function patch(id: string, value: { name?: string; address?: TransportAddress }): boolean {
    const next = plain(value)
    if (!jsonObject(next) || Object.keys(next).some(key => key !== 'name' && key !== 'address') || (next.name !== undefined && typeof next.name !== 'string') || (next.address !== undefined && !address(next.address))) throw new Error('Invalid remote host update')
    if (!hosts().some(host => host.id === id)) return false
    update(records => records.map(item => matches(item, id) ? { ...item, ...next } : item))
    return true
  }
  function remove(id: string): boolean {
    if (!hosts().some(host => host.id === id)) return false
    update(records => records.filter(item => !matches(item, id)))
    return true
  }
  return { file, read, hosts, has, pair, patch, remove }
}
export type AgentRemoteMetadata = ReturnType<typeof createAgentRemoteMetadata>

export interface AgentRemoteForgetDependencies {
  metadata: AgentRemoteMetadata
  state: Pick<AgentStateStore, 'read' | 'forgetRemoteHost'>
  /** Close the host's windows and connection. A failure means the host was NOT forgotten. */
  closeHost(hostId: string): void | Promise<void>
  /** After pairing removal committed, e.g. AgentBootstrap.dropHost. */
  forgotten?(hostId: string): void
}

/** Pairing removal comes first and never depends on the new Agent state. The two files are not one transaction. */
export function createAgentRemoteForget(deps: AgentRemoteForgetDependencies) {
  const flights = new Map<string, Promise<AgentForgetResult>>()
  function stateProblem(): AgentForgetNotice['reason'] | null {
    const current = deps.state.read()
    if (current.status === 'invalid' || current.status === 'unreadable' || current.status === 'unsupported-version') return `state-${current.status}`
    return current.status !== 'ready' || !current.state.legacyImport ? 'state-initialization-required' : null
  }
  /** Writes only the new state, and only for an initialized, usable document. Never creates or resets one. */
  function cleanup(hostId: string): AgentForgetResult {
    const skipped = (reason: AgentForgetNotice['reason']): AgentForgetResult => ({ status: 'forgotten', notices: [{ code: 'layout-cleanup-skipped', reason }] })
    // The new state cannot hold an entry under any other key form.
    if (!isAgentHostId(hostId)) return { status: 'forgotten', notices: [] }
    try {
      const before = stateProblem()
      if (before) return skipped(before)
      deps.state.forgetRemoteHost(hostId)
      return { status: 'forgotten', notices: [] }
    } catch {
      let reason: AgentForgetNotice['reason'] | null = null
      try { reason = stateProblem() } catch { /* Report the failed write. */ }
      return skipped(reason ?? 'write-failed')
    }
  }
  async function run(hostId: string): Promise<AgentForgetResult> {
    if (!deps.metadata.hosts().some(host => host.id === hostId)) throw new Error('Unknown remote host')
    await deps.closeHost(hostId)
    if (!deps.metadata.remove(hostId)) throw new Error('Unknown remote host')
    try { deps.forgotten?.(hostId) } catch { /* In-memory notification cannot undo a committed removal. */ }
    return cleanup(hostId)
  }
  function forget(hostId: string): Promise<AgentForgetResult> {
    let flight = flights.get(hostId)
    if (!flight) {
      flight = run(hostId).finally(() => flights.delete(hostId))
      flights.set(hostId, flight)
    }
    return flight
  }
  /** Explicit later cleanup of a skipped layout. Refused while paired; never repeats the forget. */
  function cleanupLayout(hostId: string): AgentForgetResult {
    if (deps.metadata.hosts().some(host => host.id === hostId)) throw new Error('Remote host is still paired')
    return cleanup(hostId)
  }
  return { forget, cleanupLayout }
}
