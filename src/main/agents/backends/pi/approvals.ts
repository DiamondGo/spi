import { createHash } from 'node:crypto'
import type { PiRecord } from '../../../../shared/types'
/** Private display correlation only: never publish the raw approval title in an audit. */
export function approvalDisplayKey(title: unknown): string | undefined {
  return typeof title === 'string' && title.length <= 1024 * 1024 ? createHash('sha256').update(title).digest('hex') : undefined
}
export interface ToolApproval { adapter: 'permission-modes'; tool: string }
const commonOptions = ['Allow', 'Allow always (this project)', 'Allow always (global)', 'Block']
const writeOptions = [...commonOptions.slice(0, 3), 'Allow all (enable bypass)', 'Block']
/** Format compatibility ONLY. Never authenticates extension provenance or adds an approval policy. */
export function recognizeToolApproval(request: PiRecord): ToolApproval | null {
  if (request.type !== 'extension_ui_request' || request.method !== 'select' || typeof request.title !== 'string' || request.title.length > 1024 * 1024 ||
    request.message !== undefined || request.prefill !== undefined || request.placeholder !== undefined || !Array.isArray(request.options)) return null
  const options = request.options
  const same = (expected: string[]) => options.length === expected.length && expected.every((option, index) => options[index] === option)
  const common = /^Allow (bash|read|write|edit|grep|find|ls)\? ([\s\S]+)$/.exec(request.title)
  if (common && common[2].trim() && same(commonOptions)) return { adapter: 'permission-modes', tool: common[1] }
  const write = /^Allow (edit|write) on ([\s\S]+)\?$/.exec(request.title)
  if (write && write[2].trim() && same(writeOptions)) return { adapter: 'permission-modes', tool: write[1] }
  return null
}
