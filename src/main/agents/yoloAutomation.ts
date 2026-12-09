/** Session-local opt-in only. Enabling automation never grants native execution or changes permissions. */
export class YoloAutomation {
  private readonly enabled = new Map<string, boolean>()
  open(id: string): void { this.enabled.set(id, false) }
  close(id: string): void { this.enabled.delete(id) }
  isEnabled(id: string): boolean { return this.enabled.get(id) === true }
  setEnabled(id: string, enabled: boolean): void {
    if (typeof enabled !== 'boolean') throw new Error('YOLO must be a boolean')
    if (!this.enabled.has(id)) throw new Error('session not found')
    this.enabled.set(id, enabled)
  }
}
