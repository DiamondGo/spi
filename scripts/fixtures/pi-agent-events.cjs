// Synthetic Pi records only. No installed Agent, user transcript or credential is read.
// Keep these fixtures outside src/: production must never register a fixture backend.
const unicode = '中文🙂 e\u0301\nLF / CRLF\r\nline\u2028paragraph\u2029end'
const update = (type, fields = {}) => ({ type: 'message_update', assistantMessageEvent: { type, ...fields } })
const stream = [
  { type: 'agent_start' },
  { type: 'message_start', message: { role: 'user', content: 'Synthetic question' } },
  { type: 'message_start', message: { role: 'assistant', content: [] } },
  update('thinking_start', { contentIndex: 0 }),
  update('thinking_delta', { contentIndex: 0, delta: '检查🙂' }),
  update('thinking_end', { contentIndex: 0, content: '检查🙂' }),
  update('text_start', { contentIndex: 1 }),
  update('text_delta', { contentIndex: 1, delta: unicode.slice(0, 2) }),
  update('text_delta', { contentIndex: 1, delta: unicode.slice(2) }),
  update('text_end', { contentIndex: 1, content: unicode }),
  update('toolcall_start', { contentIndex: 2, id: 'fixture-tool', toolName: 'read' }),
  update('toolcall_delta', { contentIndex: 2, delta: '{"path":' }),
  update('toolcall_delta', { contentIndex: 2, delta: '"fixture.txt"}' }),
  update('toolcall_end', { contentIndex: 2, toolCall: { id: 'fixture-tool', name: 'read', arguments: { path: 'fixture.txt' } } }),
  { type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } },
  { type: 'tool_execution_start', toolCallId: 'fixture-tool', toolName: 'read', args: { path: 'fixture.txt' } },
  { type: 'tool_execution_update', toolCallId: 'fixture-tool', partialResult: { content: [{ type: 'text', text: 'first' }] } },
  { type: 'tool_execution_update', toolCallId: 'fixture-tool', partialResult: { content: [{ type: 'text', text: 'first + second' }] } },
  { type: 'tool_execution_end', toolCallId: 'fixture-tool', result: { content: [{ type: 'text', text: unicode }] }, isError: false, durationMs: 12 },
  // This is deliberately NOT agent_settled: retry/compaction/queued work may follow.
  { type: 'agent_end' }
]
const history = [
  { role: 'compactionSummary', summary: 'Synthetic compacted summary' },
  { role: 'user', content: [{ type: 'text', text: 'Synthetic question' }, { type: 'image', mimeType: 'image/png', data: 'AQID' }] },
  { role: 'assistant', content: [{ type: 'thinking', thinking: '检查🙂' }, { type: 'text', text: unicode }, { type: 'toolCall', id: 'fixture-tool', name: 'read', arguments: { path: 'fixture.txt' } }] },
  { role: 'toolResult', toolCallId: 'fixture-tool', toolName: 'read', content: [{ type: 'text', text: unicode }], isError: false }
]
const interactions = [
  { type: 'extension_ui_request', id: 'fixture-select', method: 'select', title: 'Choose one', options: ['First', '第二🙂'] },
  { type: 'extension_ui_request', id: 'fixture-confirm', method: 'confirm', title: 'Confirm plan?' },
  { type: 'extension_ui_request', id: 'fixture-input', method: 'input', title: 'One line', placeholder: 'Synthetic input' },
  { type: 'extension_ui_request', id: 'fixture-editor', method: 'editor', title: 'Multiple lines', prefill: 'line one\n第二行' }
]
const nonBlockingUi = [
  { type: 'extension_ui_request', method: 'notify', message: 'Synthetic public notification', notifyType: 'warning' },
  { type: 'extension_ui_request', method: 'setStatus', statusKey: 'fixture', statusText: 'Synthetic status' },
  { type: 'extension_ui_request', method: 'setWidget', widgetKey: 'fixture', widgetLines: ['Synthetic widget'] },
  { type: 'extension_ui_request', method: 'setTitle', title: 'Do not replace GUI title' },
  { type: 'extension_ui_request', method: 'set_editor_text', text: 'Do not replace GUI draft' }
]
const lifecycle = [
  { type: 'queue_update', steering: ['Synthetic steer'], followUp: ['Synthetic follow-up'] },
  { type: 'auto_retry_start', attempt: 1, maxAttempts: 2, errorMessage: 'Synthetic transient failure' },
  { type: 'auto_retry_end', success: true },
  { type: 'compaction_start', reason: 'auto' },
  { type: 'compaction_end', reason: 'auto' },
  { type: 'queue_update', steering: [], followUp: [] }
]
function privateNotifications(token, requestId = 'fixture-title-request') {
  return [
    { type: 'extension_ui_request', method: 'notify', message: 'spi-permission-ready:' + token },
    { type: 'extension_ui_request', method: 'notify', message: 'spi-title-result:' + token + ':' + JSON.stringify({ requestId, name: 'Synthetic title' }) }
  ]
}
function frames(records, eol = '\n') {
  return Buffer.from(records.map(record => JSON.stringify(record)).join(eol) + eol, 'utf8')
}
// Includes splits *inside* multi-byte characters for the stage-3 runtime regression.
function byteChunks(bytes, width = 1) {
  if (!Number.isSafeInteger(width) || width < 1) throw new Error('Invalid fixture chunk width')
  const chunks = []
  for (let offset = 0; offset < bytes.length; offset += width) chunks.push(bytes.subarray(offset, offset + width))
  return chunks
}
module.exports = { unicode, stream, history, interactions, nonBlockingUi, lifecycle, privateNotifications, frames, byteChunks }
