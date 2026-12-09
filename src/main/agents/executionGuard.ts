/** Instance-local execution facts. No automation switch, permission settings or native transport. */
export interface ExecutionGuardState { generation: number; ready: boolean; held: boolean; stopping: boolean }
interface ExecutionEntry { generation: number; ready: boolean; held: boolean; stops: number }
export class ExecutionGuard {
  private readonly sessions = new Map<string, ExecutionEntry>()
  private generation = 0
  open(id: string): number {
    const generation = ++this.generation
    this.sessions.set(id, { generation, ready: false, held: false, stops: 0 })
    return generation
  }
  private session(id: string): ExecutionEntry {
    const state = this.sessions.get(id)
    if (!state) throw new Error('session not found')
    return state
  }
  ready(id: string): void { this.session(id).ready = true }
  begin(id: string): void { const state = this.session(id); if (!state.stops) state.held = false }
  beginStop(id: string): () => void {
    const state = this.session(id); state.stops++; state.held = true
    let released = false
    return () => {
      if (released) return
      released = true
      if (this.sessions.get(id) === state) state.stops--
    }
  }
  hold(id: string): void { this.session(id).held = true }
  close(id: string): void { this.sessions.delete(id) }
  state(id: string): ExecutionGuardState | undefined {
    const state = this.sessions.get(id)
    return state && { generation: state.generation, ready: state.ready, held: state.held, stopping: state.stops > 0 }
  }
  entries(): Array<[string, ExecutionGuardState]> { return [...this.sessions.keys()].map(id => [id, this.state(id)!]) }
}
