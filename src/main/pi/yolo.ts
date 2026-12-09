import type { YoloSnapshot } from '../../shared/types'
import { ExecutionGuard, type ExecutionGuardState } from '../agents/executionGuard'
import { YoloAutomation } from '../agents/yoloAutomation'

// Pi compatibility view only: ready/hold live in ExecutionGuard, enabled in YoloAutomation.
// Both switch states delegate tool decisions to Pi; never read/write spi-permissions.json.
export class YoloPolicy {
  private readonly execution = new ExecutionGuard()
  private readonly automation = new YoloAutomation()
  private observers = new Set<() => void>()
  constructor(private changed: (state: YoloSnapshot) => void) {}
  snapshot(): YoloSnapshot {
    return { sessions: Object.fromEntries(this.execution.entries().map(([id, state]) => [id, { enabled: this.automation.isEnabled(id), ready: state.ready }])) }
  }
  subscribe(listener: () => void): () => void { this.observers.add(listener); return () => this.observers.delete(listener) }
  private emit(): void { this.changed(this.snapshot()); for (const observer of this.observers) observer() }
  open(id: string): number { const generation = this.execution.open(id); this.automation.open(id); this.emit(); return generation }
  ready(id: string): void { this.execution.ready(id); this.emit() }
  isReady(id: string): boolean { return this.execution.state(id)?.ready === true }
  executionState(id: string): ExecutionGuardState | undefined { return this.execution.state(id) }
  isEnabled(id: string): boolean { return this.automation.isEnabled(id) }
  setEnabled(id: string, enabled: boolean): void { this.automation.setEnabled(id, enabled); this.emit() }
  begin(id: string): void { this.execution.begin(id) }
  beginStop(id: string): () => void { return this.execution.beginStop(id) }
  isStopping(id: string): boolean { return this.execution.state(id)?.stopping === true }
  hold(id: string): void { this.execution.hold(id) }
  stop(id: string): void { this.hold(id) }
  close(id: string): void { this.execution.close(id); this.automation.close(id); this.emit() }
}
