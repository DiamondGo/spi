import type { AgentStore } from './agentStore'

export interface LaunchRequestQueue {
  get(): Promise<{ id: string; cwd: string } | null>
  acknowledge(id: string): Promise<void>
}

/**
 * Opens queued CLI/second-instance directories in order. A request is acknowledged only after a
 * backend could take it; with no usable backend (e.g. Pi missing at startup) it stays pending so a
 * later drain, after backend discovery succeeds, opens it.
 */
export async function drainLaunchRequests(
  queue: LaunchRequestQueue,
  store: Pick<AgentStore, 'setViewMode' | 'setSelectedDir' | 'hasOpenableBackend' | 'openDirectory'>,
  cancelled: () => boolean
): Promise<void> {
  while (!cancelled()) {
    const request = await queue.get()
    if (!request || cancelled()) return
    store.setViewMode('dir')
    store.setSelectedDir(request.cwd)
    const openable = store.hasOpenableBackend()
    await store.openDirectory(request.cwd)
    if (!openable || cancelled()) return
    await queue.acknowledge(request.id)
  }
}
