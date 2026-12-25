import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { agentErrorText } from '../../../../shared/agent/api'
import { agentEnglish } from '../../../../shared/agent/i18n'
import { agentBootstrapText, type AgentBootstrapTextCode } from '../../../../shared/agent/bootstrap'
import type { AgentNotification, AgentSyncReason } from '../../../../shared/agent/events'
import type { AgentMessageErrorCode } from '../../../../shared/agent/messages'
import type { AgentOperationErrorCode } from '../../../../shared/agent/types'
import { translate, type TextParams } from '../../../../shared/i18n'
import type { AppLanguage } from '../../../../shared/types'
import { shortenHome } from '../../pathFormat'
import type { AgentLocalizedError, AgentUiErrorCode } from './agentContracts'

const operationCodes = new Set<AgentOperationErrorCode>([
  'unsupported', 'unavailable', 'conflict', 'invalid-request', 'delivery-uncertain',
])
const messageErrorLabels: Record<AgentMessageErrorCode, string> = {
  auth: '模型错误：认证失败',
  'rate-limit': '模型错误：触发速率限制',
  'context-limit': '模型错误：超出上下文长度限制',
  'request-options': '模型错误：请求参数无效',
  'model-unavailable': '模型错误：所选模型不可用',
  network: '模型错误：网络连接异常',
  timeout: '模型错误：请求超时',
  'provider-error': '模型错误：供应商错误',
  unknown: '模型错误：未知错误',
}
const notificationLabels: Readonly<Record<string, string>> = {
  'cursor-stop-unconfirmed': '已请求停止 Cursor CLI；尚未确认外部工具已经结束。',
  'cursor-stop-forced': 'Cursor CLI 在 15 秒内没有响应停止请求，已强制结束进程；可以点击“恢复会话”重新加载此会话。',
  'cursor-connect-timeout': 'Cursor CLI 没有在限定时间内完成连接。可以点击“恢复会话”重试。',
  'cursor-auth-failed': 'Cursor CLI 未登录或认证已失效；请先在终端运行 cursor-agent login，然后点击“恢复会话”。',
  'cursor-connect-failed': 'Cursor CLI 未能打开此会话（启动失败、未登录或会话已不存在）。可以点击“恢复会话”重试。',
  'cursor-exited': 'Cursor CLI 进程已意外退出；可以点击“恢复会话”重新加载此会话。',
  'cursor-history-unavailable': 'Cursor CLI 无法读取续聊前的历史；只显示本次打开后产生的输出。',
  'cursor-launcher-unavailable': 'Cursor CLI 启动器已被替换或移除，无法重新定位；请确认 Cursor CLI 已安装后重试。',
  'cursor-turn-limit': 'Cursor CLI 单轮输出超过资源上限，已停止本轮；尚未确认外部工具已经结束。可以重试或继续下一轮。',
  'agy-connect-timeout': 'agy 没有在限定时间内完成连接，常见原因是 agy 暂时无法访问 Google 服务。可以点击“恢复会话”重试。',
  'agy-connect-failed': 'agy 未能打开此会话（启动失败、未登录或会话已不存在）。可以点击“恢复会话”重试。',
  'agy-exited': 'agy 进程已意外退出；可以点击“恢复会话”重新加载此会话。',
  'agy-models-unavailable': 'agy 没有返回可用模型列表，暂时无法切换模型；可以点击“恢复会话”重试。',
  'agy-model-restore-failed': '无法恢复此会话上次选择的模型，本次使用 agy 的默认模型。',
  'agy-stop-forced': 'agy 在 15 秒内没有响应停止请求，已强制结束 agy 进程；可以点击“恢复会话”重新加载此会话。',
  'claude-connect-timeout': 'Claude Code 没有在限定时间内完成连接。可以点击“恢复会话”重试。',
  'claude-connect-failed': 'Claude Code 未能打开此会话（启动失败、未登录或会话已不存在）。可以点击“恢复会话”重试。',
  'claude-auth-required': 'Claude Code 尚未登录。请在终端运行 claude 完成登录，然后点击“恢复会话”重试。',
  'claude-exited': 'Claude Code 进程已意外退出；可以点击“恢复会话”重新加载此会话。',
  'claude-models-unavailable': 'Claude Code 没有返回可用模型列表，暂时无法切换模型；可以点击“恢复会话”重试。',
  'claude-stop-forced': 'Claude Code 在 15 秒内没有响应停止请求，已强制结束其进程；可以点击“恢复会话”重新加载此会话。',
}
const syncReasonLabels: Record<AgentSyncReason, string> = {
  initializing: '同步原因：正在初始化', gap: '同步原因：事件序号缺口',
  overflow: '同步原因：事件缓冲区溢出', conflict: '同步原因：状态冲突',
  disconnected: '同步原因：连接已断开', malformed: '同步原因：消息格式异常',
  'history-changed': '同步原因：历史已变更',
}
const uiErrorLabels: Record<AgentUiErrorCode, string> = {
  'compact-with-images': '带有图片时不能执行 /compact。',
  'compact-gated': '当前会话不支持或暂不允许压缩上下文。',
  'compact-instructions-invalid': '压缩指令无效（最多 16000 个字符且不能包含空字符）。',
  'readonly-cannot-open': '无法附着：只读模式不能打开未运行的会话。',
  'missing-on-host': '主机上的会话已关闭或不可用；你的草稿和图片已保留。',
  'restore-failed': '恢复保存的会话引用失败；该标签未当作新会话重开。',
  'dir-open-failed': '无法打开目录：{path}',
  'validation-failed': '表单验证未通过，请检查必填项与格式限制。',
  'unprotected-consent-required': '此会话所属后端缺少执行前安全门控；继续前需要当前代际的知情确认。',
  'cleanup-pending': '历史记录已从磁盘删除，但清理快捷引用失败，可在状态恢复后重试。',
  'backend-unavailable': '后端不可用。',
  'backend-switch-session-used': '无法切换后端：原会话已被使用，草稿和附件仍保留在原会话。',
  'backend-switch-source-not-ready': '无法切换后端：原会话状态已变化或暂不可操作，请待状态恢复后重试。',
  'backend-switch-target-not-ready': '无法切换后端：新会话尚未就绪，请稍后重试。',
  'terminal-start-failed': '启动终端失败：{error}',
  'diagnostic-malformed': '收到后端诊断通知：格式异常事件。',
  'diagnostic-unsupported': '收到后端诊断通知：未支持事件。',
  'diagnostic-transport': '收到后端诊断通知：传输异常。',
}
export function agentTranslate(text: string, language: AppLanguage, params: TextParams = {}): string {
  const mapped = language === 'en' ? agentEnglish[text] : undefined
  if (mapped !== undefined) return mapped.replace(/\{(\w+)\}/g, (match, key: string) => Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match)
  return translate(text, language, params)
}
export function agentAvailabilityLabel(status: 'available' | 'unavailable' | 'unknown' | undefined, language: AppLanguage): string {
  return agentTranslate(status === 'available' ? '可用' : status === 'unavailable' ? '不可用' : '未知', language)
}
export function agentAvailabilityReason(reason: string, language: AppLanguage): string {
  return agentTranslate(reason === 'backend-unavailable' ? '后端运行环境或资源不可用。' : '后端状态原因未知。', language)
}
export function localizeAgentError(error: AgentLocalizedError, language: AppLanguage): string {
  if (error.kind === 'operation' && error.blockedBy) {
    return error.blockedBy.label
      ? agentTranslate('会话「{name}」正在执行任务或无响应，暂时无法确认会话文件归属。请等它完成，或检查/恢复该会话后重试。', language, { name: error.blockedBy.label })
      : agentTranslate('另一个打开的会话正在执行任务或无响应，暂时无法确认会话文件归属。请等它完成，或检查/恢复该会话后重试。', language)
  }
  if (error.kind === 'operation') return agentErrorText(operationCodes.has(error.code) ? error.code : 'unavailable', language)
  if (error.kind === 'custom') return language === 'en' ? error.en : error.zh
  return agentTranslate(uiErrorLabels[error.code] ?? uiErrorLabels['backend-unavailable'], language, error.params)
}
export function localizeMessageError(code: AgentMessageErrorCode | string | undefined, language: AppLanguage): string {
  const key = code && Object.prototype.hasOwnProperty.call(messageErrorLabels, code) ? code as AgentMessageErrorCode : 'unknown'
  return agentTranslate(messageErrorLabels[key], language)
}
export function localizeAgentNotification(note: AgentNotification, language: AppLanguage): string {
  return agentTranslate(note.code && Object.hasOwn(notificationLabels, note.code) ? notificationLabels[note.code] : note.message, language)
}
export function localizeSyncReason(reason: AgentSyncReason, language: AppLanguage): string { return agentTranslate(syncReasonLabels[reason] ?? syncReasonLabels.conflict, language) }
export function localizeBootstrapCode(code: AgentBootstrapTextCode, language: AppLanguage): string { return agentBootstrapText(code, language) }
export interface AgentI18nContextValue { language: AppLanguage; t: (text: string, params?: TextParams) => string }
const AgentI18nContext = createContext<AgentI18nContextValue>({ language: 'en', t: (text, params) => agentTranslate(text, 'en', params) })
export function AgentI18nProvider({ language, children }: { language: AppLanguage; children: ReactNode }): React.JSX.Element {
  const value = useMemo<AgentI18nContextValue>(() => ({ language, t: (text, params) => agentTranslate(text, language, params) }), [language])
  return <AgentI18nContext.Provider value={value}>{children}</AgentI18nContext.Provider>
}
export function useAgentT(): (text: string, params?: TextParams) => string { return useContext(AgentI18nContext).t }
export function useAgentLanguage(): AppLanguage { return useContext(AgentI18nContext).language }
export const AgentHomeDirectoryContext = createContext('')
export function useAgentPathFormatter(): (path: string) => string { const home = useContext(AgentHomeDirectoryContext); return value => shortenHome(value, home) }
