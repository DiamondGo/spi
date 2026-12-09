import { existsSync } from 'fs'

export interface PiDiscoverySelection {
  revision: number
  manualPiPath: string | null
  nodePath: string | null
}
const same = (a: PiDiscoverySelection, b: PiDiscoverySelection) => a.revision === b.revision && a.manualPiPath === b.manualPiPath && a.nodePath === b.nodePath

/** One Core owns one positive result/flight. No construction I/O, global cache, timers or invocation cache.
 * Cache only the discovered path: Node/resource validation and the selection's spawn lease stay current.
 */
export function createPiDiscoveryCache(discover: () => Promise<string | null>, selection: () => PiDiscoverySelection, exists: (path: string) => boolean = existsSync) {
  let cached: { selection: PiDiscoverySelection; path: string } | undefined
  let flight: { selection: PiDiscoverySelection; promise: Promise<string | null> } | undefined
  function find(): Promise<string | null> {
    const key = { ...selection() }
    if (cached && same(cached.selection, key) && exists(cached.path) &&
      (!key.manualPiPath || key.manualPiPath === cached.path || !exists(key.manualPiPath))) return Promise.resolve(cached.path)
    cached = undefined
    if (flight && same(flight.selection, key)) return flight.promise
    const request = { selection: key, promise: undefined as unknown as Promise<string | null> }
    request.promise = Promise.resolve().then(() => {
      if (flight !== request || !same(key, selection())) return null
      return discover()
    }).then(path => {
      // An invalidated/older lookup cannot publish, clear a newer flight, or return a stale GUI path.
      if (flight !== request || !same(key, selection())) return null
      if (path && exists(path)) cached = { selection: key, path }
      return path
    }).finally(() => { if (flight === request) flight = undefined })
    flight = request
    return request.promise
  }
  function invalidate(): void { cached = undefined; flight = undefined }
  return { find, invalidate }
}
