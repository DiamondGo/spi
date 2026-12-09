export interface PiFileOwner { runtime: object; generation: number }
export interface PiFileEpoch extends PiFileOwner {
  version: number
  confirmed: number
  workVersion: number
  confirmedWork: number
  reset: number
  publishedReset: number
  notifiedReset: number
  boundary: boolean
  requests: number
  running: boolean
  switching: boolean
  bridge: boolean
  cwd: string
  fresh: boolean
  dead: boolean
  nativeId?: string
  expectedNativeId?: string
  transitions: Map<string, string | undefined>
  claims: Map<string, string | undefined>
  target?: string
}
/** Pi-only owner metadata over the SAME file map used by native lifecycle/catalog operations.
 * No filesystem, RPC, timers, task delivery, second writer or queue. Callers normalize paths.
 */
export class PiFileOwnership {
  private readonly owners = new Map<string, PiFileEpoch>()
  constructor(private readonly files: Map<string, string>) {}
  attach(id: string, owner: PiFileOwner, cwd: string): PiFileEpoch {
    const epoch: PiFileEpoch = { ...owner, cwd, version: 0, confirmed: -1, workVersion: 0, confirmedWork: -1, reset: 0, publishedReset: 0, notifiedReset: 0, boundary: false, requests: 0, running: false, switching: false, bridge: false, fresh: false, dead: false, transitions: new Map(), claims: new Map() }
    this.owners.set(id, epoch); return epoch
  }
  get(id: string): PiFileEpoch | undefined { return this.owners.get(id) }
  current(id: string, epoch: PiFileEpoch): boolean { return this.owners.get(id) === epoch }
  remove(id: string, runtime: object): void { if (this.owners.get(id)?.runtime === runtime) this.owners.delete(id) }
  isFenced(epoch: PiFileEpoch): boolean { return epoch.switching || epoch.transitions.size > 0 }
  private claimsFile(epoch: PiFileEpoch, file: string): boolean { return epoch.target === file || [...epoch.claims.values()].includes(file) }
  dirty(id: string): void { const epoch = this.owners.get(id); if (epoch) { epoch.version++; epoch.workVersion++ } }
  work(id: string): () => void {
    const epoch = this.owners.get(id)
    if (!epoch) throw new Error('Pi file owner is unavailable')
    epoch.requests++; epoch.workVersion++; let done = false
    return () => { if (!done && this.current(id, epoch)) { done = true; epoch.requests--; epoch.workVersion++; this.confirmDead(epoch) } }
  }
  running(id: string, running: boolean): void { const epoch = this.owners.get(id); if (epoch) { epoch.running = running; epoch.workVersion++ } }
  beginNative(id: string, operationId: string, parent?: string): boolean {
    const epoch = this.owners.get(id)
    if (!epoch || epoch.transitions.has(operationId) || epoch.transitions.size >= 64) return false
    epoch.transitions.set(operationId, parent && epoch.transitions.has(parent) ? parent : undefined)
    epoch.expectedNativeId = undefined; epoch.boundary = true; epoch.version++; epoch.workVersion++
    return true
  }
  canEnterNative(id: string, operationId: string): boolean {
    const epoch = this.owners.get(id)
    if (!epoch?.transitions.has(operationId)) return false
    const ancestors = new Set<string>()
    for (let current: string | undefined = operationId; current && !ancestors.has(current); current = epoch.transitions.get(current)) ancestors.add(current)
    return [...epoch.transitions.keys()].every(key => ancestors.has(key))
  }
  endNative(id: string, operationId: string, file: string | undefined, nativeId: string): boolean {
    const epoch = this.owners.get(id)
    if (!epoch?.transitions.delete(operationId)) return false
    epoch.claims.delete(operationId); epoch.version++; epoch.workVersion++
    if (!epoch.transitions.size) {
      // A matched terminal permits READ-only verification, not authorization itself.
      epoch.claims.clear(); epoch.switching = false; epoch.target = file; epoch.expectedNativeId = nativeId
    }
    return true
  }
  before(id: string, target?: string, operationId?: string): boolean {
    const epoch = this.owners.get(id)
    if (!epoch) throw new Error('Pi file owner is unavailable')
    if (epoch.transitions.size && (!operationId || !this.canEnterNative(id, operationId))) return false
    if (!epoch.claims.size) epoch.target = target
    if (operationId) epoch.claims.set(operationId, target)
    epoch.switching = true; epoch.boundary = true; epoch.version++; epoch.workVersion++
    return true
  }
  denied(id: string, epoch: PiFileEpoch, operationId?: string): void {
    if (!this.current(id, epoch)) return
    if (epoch.transitions.size) {
      // A rejection is not a terminal. Never erase another (including outer) claim.
      if (operationId && epoch.claims.delete(operationId)) { epoch.version++; epoch.workVersion++ }
      return
    }
    epoch.switching = false; epoch.target = undefined; epoch.version++; epoch.workVersion++
  }
  ready(id: string, cwd: string, target?: string, reason?: string): void {
    const epoch = this.owners.get(id)
    if (!epoch) return
    if (epoch.bridge) { epoch.reset++; epoch.boundary = true; epoch.fresh = reason === 'new' || reason === 'fork' } // Resume is never a new-root grant.
    epoch.bridge = true; epoch.cwd = cwd; epoch.version++; epoch.workVersion++
    if (!epoch.transitions.size) { epoch.switching = false; epoch.target = target }
  }
  competing(id: string, file: string): string | undefined {
    for (const [other, epoch] of this.owners) if (other !== id && (this.claimsFile(epoch, file) || this.files.get(other) === file)) return other
    return undefined
  }
  observe(id: string, epoch: PiFileEpoch, version: number, workVersion: number, file: string | undefined, nativeId?: string): { changed: boolean } {
    if (!this.current(id, epoch) || epoch.version !== version || this.isFenced(epoch) || epoch.target !== undefined && epoch.target !== file || epoch.expectedNativeId !== undefined && (epoch.expectedNativeId !== nativeId || epoch.target !== file) || file !== undefined && this.competing(id, file)) throw new Error('Pi file ownership changed; refresh before trying again')
    const previous = this.files.get(id)
    const changed = previous !== undefined && previous !== file || epoch.nativeId !== undefined && nativeId !== undefined && epoch.nativeId !== nativeId || epoch.reset !== epoch.publishedReset
    if (changed && epoch.reset === epoch.publishedReset) epoch.reset++
    if (file === undefined) this.files.delete(id); else this.files.set(id, file)
    epoch.nativeId = nativeId; epoch.confirmed = version; epoch.confirmedWork = workVersion; epoch.target = undefined; epoch.expectedNativeId = undefined
    return { changed }
  }
  published(id: string, epoch: PiFileEpoch, version: number): void {
    if (!this.current(id, epoch) || epoch.version !== version || this.isFenced(epoch) || epoch.confirmed !== version) throw new Error('Pi file ownership changed while synchronizing')
    epoch.publishedReset = epoch.reset; epoch.boundary = false
  }
  private confirmDead(epoch: PiFileEpoch): void {
    if (epoch.dead && epoch.bridge && !this.isFenced(epoch) && epoch.confirmed === epoch.version && epoch.reset === epoch.publishedReset && !epoch.boundary) epoch.confirmedWork = epoch.workVersion
  }
  exited(id: string): void {
    const epoch = this.owners.get(id)
    if (epoch) { epoch.dead = true; epoch.running = false; epoch.workVersion++; this.confirmDead(epoch) }
  }
  needsRefresh(epoch: PiFileEpoch): boolean { return epoch.confirmed !== epoch.version || epoch.confirmedWork !== epoch.workVersion || epoch.transitions.size > 0 || epoch.reset !== epoch.publishedReset || epoch.boundary || epoch.switching }
  stableForOpen(epoch: PiFileEpoch): boolean { return !this.needsRefresh(epoch) && (epoch.bridge || !epoch.requests && !epoch.running) }
  access(file: string): { ownerId?: string; certain: boolean; uncertainIds: string[] } {
    let ownerId: string | undefined, certain = true
    const uncertainIds: string[] = []
    for (const [id, epoch] of this.owners) {
      const dirty = this.needsRefresh(epoch)
      if (dirty || epoch.requests || epoch.running) uncertainIds.push(id)
      if (this.claimsFile(epoch, file) || this.files.get(id) === file) {
        if (ownerId !== undefined && ownerId !== id) certain = false
        ownerId = id; if (dirty) certain = false
      }
    }
    return { ...(ownerId ? { ownerId } : {}), certain, uncertainIds }
  }
}
