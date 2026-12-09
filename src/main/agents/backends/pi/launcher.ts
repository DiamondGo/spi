import { discoverPi } from './discovery'
import { validateNodePath } from './invocation'

/** Main-only selection; validate closes the async discovery-to-spawn configuration window. */
export interface PiLauncherSelection { piPath: string; nodePath: string | null; validate?(): void }

/** Legacy fields remain the only persisted Pi/Node paths. No userData or path templates here. */
export interface PiLauncherConfig {
  loadManualPiPath(): string | null
  loadManualNodePath(): string | null
  saveManualNodePath(value: string | null): void
}
/** Passive composition: discovery/probing happen only on explicit calls, never at creation. */
export function createPiLauncher(config: PiLauncherConfig) {
  return {
    findPi: () => discoverPi(config.loadManualPiPath()),
    loadManualNodePath: () => config.loadManualNodePath(),
    saveManualNodePath(value: unknown): void {
      if (value !== null && value !== '' && typeof value !== 'string') throw new Error('Invalid Node.js path')
      // Validate first. The config writer then reads the latest file, preserving intervening edits.
      const selected = value === null || value === '' ? null : validateNodePath(value)
      config.saveManualNodePath(selected)
    }
  }
}
