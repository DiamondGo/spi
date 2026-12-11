import type { PiRecord } from '../../shared/types'
import { AgentOperationError } from '../../shared/agent/types'
import { InteractionManager, type InteractionDependencies } from '../agents/interactionManager'
import { approvalDisplayKey, recognizeToolApproval } from '../agents/backends/pi/approvals'
export { recognizeToolApproval, type ToolApproval } from '../agents/backends/pi/approvals'
type Request = PiRecord & { id: string }
type Payload = { value?: string; confirmed?: boolean; cancelled?: boolean }
type Response = Payload & { type: 'extension_ui_response'; id: string }
export type PiInteractionFactory = (deps: InteractionDependencies<Request, Payload>) => InteractionManager<Request, Payload>
interface Dependencies {
  canAutoAllow(sessionId: string, owner: object | undefined, request: PiRecord): boolean
  canAnswer(sessionId: string, owner?: object): boolean
  prepareResponse(sessionId: string, response: Response, owner?: object, automatic?: boolean, request?: PiRecord): (() => void) | null
  publish(sessionId: string, event: PiRecord): void
}
const dialogMethods = new Set(['select', 'confirm', 'input', 'editor'])
function timeout(request: PiRecord): number | undefined {
  return typeof request.timeout === 'number' && Number.isFinite(request.timeout) && request.timeout >= 0 ? Math.min(request.timeout, 2147483647) : undefined
}
function approval(request: PiRecord) { return request.timeout !== undefined && timeout(request) === undefined ? null : recognizeToolApproval(request) }
function response(request: Request, payload: Payload): Response {
  const result: Response = { type: 'extension_ui_response', id: request.id }
  if (payload?.cancelled === true) result.cancelled = true
  else if (request.method === 'confirm' && typeof payload?.confirmed === 'boolean') result.confirmed = payload.confirmed
  else if (['select', 'input', 'editor'].includes(String(request.method)) && typeof payload?.value === 'string' && payload.value.length <= 1024 * 1024) {
    if (request.method === 'select' && (!Array.isArray(request.options) || !request.options.includes(payload.value))) throw new Error('无效的扩展选项')
    result.value = payload.value
  } else throw new Error('无效的扩展答复')
  return result
}
/** Pi-only validation, native DTO and audit conversion. All single-use/timer state is manager-owned. */
export class ExtensionUi {
  private readonly interactions: InteractionManager<Request, Payload>
  constructor(deps: Dependencies, create: PiInteractionFactory = dependencies => new InteractionManager(dependencies)) {
    this.interactions = create({
      validateRequest(request) { if (request.type !== 'extension_ui_request' || !dialogMethods.has(String(request.method))) throw new AgentOperationError('invalid-request') },
      validateAnswer(request, payload) { response(request, payload) },
      canAnswer: deps.canAnswer,
      automatic: (id, request, owner) => approval(request) && deps.canAutoAllow(id, owner, request) ? { value: 'Allow' } : null,
      cancellation: () => ({ cancelled: true }), isCancellation: answer => answer.cancelled === true,
      prepare: (id, request, payload, owner, automatic) => deps.prepareResponse(id, response(request, payload), owner, automatic, request),
      publish: deps.publish,
      resolved(id, request, result) {
        const compatible = approval(request)
        deps.publish(id, { type: 'spi_extension_ui_result', id: result.id, resolution: result.resolution === 'auto-allow-once' ? 'auto-allow' : result.resolution,
          ...(compatible ? { adapter: compatible.adapter, tool: compatible.tool, displayKey: approvalDisplayKey(request.title) } : {}) })
      }
    })
  }
  receive(sessionId: string, event: PiRecord, owner?: object): boolean {
    if (event.type !== 'extension_ui_request' || !dialogMethods.has(String(event.method))) return false
    if (typeof event.id !== 'string' || !event.id || event.id.length > 256) return true
    const request: Request = { ...structuredClone(event), id: event.id, spiToolApproval: recognizeToolApproval(event) ?? undefined }
    this.interactions.receive(sessionId, request, owner, { timeoutMs: timeout(event), ...(recognizeToolApproval(event) ? { automaticForMs: 10 * 60 * 1000 } : {}) })
    return true
  }
  hasPending(id: string): boolean { return this.interactions.hasPending(id) }
  pendingRequests(id: string): PiRecord[] { return this.interactions.pendingRequests(id) }
  refresh(): void { this.interactions.refresh() }
  answer(sessionId: string, id: string, payload: Payload): void {
    try { this.interactions.answer(sessionId, id, payload) }
    catch (error) {
      if (error instanceof AgentOperationError) throw new Error(error.code === 'delivery-uncertain' ? '扩展答复发送失败' : '扩展询问已取消、过期或会话已停止')
      throw error
    }
  }
  cancel(id: string): void { this.interactions.cancel(id) }
  forget(id: string): void { this.interactions.forget(id) }
  closeAll(): void { this.interactions.closeAll() }
}
