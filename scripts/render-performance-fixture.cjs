// Synthetic workload only: real Pi consumes this loopback SSE stream.
const { once } = require('node:events')
const TEXT_CHUNK = 'Streaming **synthetic** text with `code` and 中文.\n'
const CHUNKS = 2500
const TEXT = TEXT_CHUNK.repeat(CHUNKS) + '\nSPI_PERF_TEXT_DONE'
const COMMAND = "printf SPI_PERF_TOOL_DONE # " + 'x'.repeat(CHUNKS * 8)
const ARGS = JSON.stringify({ command: COMMAND })

async function stream(req, res, body, metrics) {
  const last = body.messages.at(-1)
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const send = async (delta, finish_reason = null) => {
    const data = 'data: ' + JSON.stringify({ id: 'chatcmpl-perf', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
    if (!res.write(data)) await once(res, 'drain')
  }
  if (last.role !== 'user') {
    await send({ role: 'assistant', content: 'SPI_PERF_REPLY_DONE' })
    await send({}, 'stop')
  } else {
    metrics.startedAt = Date.now()
    metrics.textChunks = 0
    metrics.argumentChunks = 0
    await send({ role: 'assistant' })
    for (let i = 0; i < CHUNKS; i++) {
      await send({ content: TEXT_CHUNK + (i === CHUNKS - 1 ? '\nSPI_PERF_TEXT_DONE' : '') })
      metrics.textChunks++
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    // Fixed count includes the initial tool-call declaration and every argument fragment.
    for (let i = 0; i < CHUNKS; i++) {
      const start = Math.floor(i * ARGS.length / CHUNKS)
      const end = Math.floor((i + 1) * ARGS.length / CHUNKS)
      await send({ tool_calls: [{ index: 0, ...(i === 0 ? { id: 'call_perf', type: 'function' } : {}), function: { ...(i === 0 ? { name: 'bash' } : {}), arguments: ARGS.slice(start, end) } }] })
      metrics.argumentChunks++
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    await send({}, 'tool_calls')
    metrics.endedAt = Date.now()
  }
  res.end('data: [DONE]\n\n')
}

const extension = `export default function(pi) {
  pi.registerCommand('fixture-perf-history', { description: 'Synthetic performance history', handler: async (_args, ctx) => {
    await ctx.newSession({ setup: async sm => {
      const now = Date.now();
      for (let i = 0; i < 500; i++) {
        sm.appendMessage(i % 2 === 0
          ? { role: 'user', content: 'Synthetic question ' + i, timestamp: now + i }
          : { role: 'assistant', content: [{ type: 'text', text: 'Synthetic reply **' + i + '** with code and 中文.\\n'.repeat(4) }], api: 'openai-completions', provider: 'spi-test', model: 'fixture', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: now + i });
      }
    } });
  } });
}`
module.exports = { stream, extension, TEXT, COMMAND }
