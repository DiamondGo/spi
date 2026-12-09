import type { MessageSubmission } from '../../../../shared/types'
import { AgentOperationError, type AgentMessageSubmission } from '../../../../shared/agent/types'
import type { AgentDeliveryMode, AgentManagedOperations } from '../../agentManager'
import type { PiManager } from '../../../pi/piManager'

const nativeMode = (mode: AgentDeliveryMode) => mode === 'follow-up' ? 'followUp' : mode
/** Pi-private serialized [provider, modelId] selection, NOT AgentModelDescriptor.key (a hash).
 * The facade converts serialization failures to rejected operation promises. Never persist this.
 */
export function encodePiNativeModelSelection(provider: string, modelId: string): string { return JSON.stringify([provider, modelId]) }

/** Pi-specific migration adapter. All original per-operation checks remain in the one PiManager;
 * No new availability shortcut, native process, queue, command retry or event producer.
 */
export function createPiManagedOperations(owner: PiManager) {
  return {
    open: (cwd: string, locator?: string, id?: string) => owner.open(cwd, locator, id),
    close: (id: string) => owner.close(id),
    closeAndWait: (id: string) => owner.closeAndWait(id),
    shutdown: (): void | Promise<void> => owner.closeAll(),
    checkHealth: (id: string) => owner.checkSession(id),
    recover: (id: string, committed?: () => void) => owner.recoverSession(id, committed),
    legacyPrompt: (id, text, mode, images) => owner.sendPrompt(id, text, nativeMode(mode), images),
    deliver: (id, text, mode, images) => owner.promptForBackend(id, text, nativeMode(mode), images),
    stop: (id: string) => owner.abort(id),
    cancel: (id: string) => owner.cancelForBackend(id),
    // Readonly is a caller-side contract. The old validator already copies images/content;
    // do not rewrite incoming values before it (including malformed legacy requests).
    submitMessage: (id: string, message: AgentMessageSubmission) => owner.submitMessage(id, message as MessageSubmission),
    editPendingMessage: (id, messageId, revision) => owner.editPendingMessage(id, messageId, revision),
    updatePendingMessage: (id, messageId, revision, text, images) => owner.updatePendingMessage(id, messageId, revision, text, images),
    finishEditingMessage: (id, messageId, revision) => owner.finishEditingMessage(id, messageId, revision),
    cancelPendingMessage: (id, messageId, revision) => owner.cancelPendingMessage(id, messageId, revision),
    resumePendingMessages: (id: string) => owner.resumePendingMessages(id),
    renameSession: (id: string, name: string) => owner.renameSession(id, name),
    deleteHistory: (locator: string, remove: () => Promise<void>) => owner.deleteSessionFile(locator, remove),
    suggestName: (id: string, language: string) => owner.generateSessionName(id, language as 'zh' | 'en'),
    compact: (id: string, instructions?: unknown) => owner.compactSession(id, instructions),
    answerInteraction: (id: string, interactionId: string, payload: unknown) => owner.answerExtensionUi(id, interactionId, payload as { value?: string; confirmed?: boolean; cancelled?: boolean }),
    selectModel: (id: string, nativeSelection: string): Promise<void> => {
      if (typeof nativeSelection !== 'string') return Promise.reject(new AgentOperationError('invalid-request'))
      let selection: unknown
      try { selection = JSON.parse(nativeSelection) }
      catch { return Promise.reject(new AgentOperationError('invalid-request')) }
      if (!Array.isArray(selection) || selection.length !== 2 || selection.some(value => typeof value !== 'string')) {
        return Promise.reject(new AgentOperationError('invalid-request'))
      }
      return owner.setModel(id, selection[0], selection[1])
    },
    setOption: (id, optionId, value) => {
      if (optionId !== 'thinking-level') return Promise.reject(new Error('Unsupported Pi session option'))
      return owner.setThinkingLevel(id, value as string)
    },
    setAutomationEnabled: (id: string, enabled: boolean) => owner.setYoloEnabled(id, enabled)
  } satisfies AgentManagedOperations
}
export type PiManagedOperations = ReturnType<typeof createPiManagedOperations>
