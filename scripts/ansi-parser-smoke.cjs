const assert = require('node:assert/strict')
const H = require('./agent-smoke-helpers.cjs')

module.exports = async function ({ app, waitFor, pass, fill }) {
  const id = await app.eval('document.querySelector(".session-tab.active").dataset.sessionId')
  await H.selectModel(app, id)

  const sendTool = async (printfArgument, visibleText, rawLength) => {
    await fill(app, JSON.stringify({ tool: 'bash', input: { command: `printf '${printfArgument}'` } }))
    await app.eval('document.querySelector(".btn-send").click()')
    // CDP evaluation times out in the external driver even if rendering blocks.
    await waitFor(() => app.eval(`Array.from(document.querySelectorAll('.tool-card[data-tool-status="succeeded"]')).some(card =>
      card.querySelector('.tool-output-text')?.textContent === ${JSON.stringify(visibleText)} &&
      card.querySelector('.tool-output > summary')?.textContent.includes(${JSON.stringify(`（${rawLength} 字符）`)})) &&
      document.querySelector('.btn-send')?.getAttribute('aria-label') === '发送消息'`), `tool output and idle chat: ${visibleText}`)
  }

  const prefix = 'SPI_ANSI_TRUNCATED'
  await sendTool(`${prefix}\\033[38;5;`, prefix, `${prefix}\x1b[38;5;`.length)
  // A second distinct tool result proves the UI can submit and render again.
  const followUp = 'SPI_ANSI_FOLLOW_UP'
  await sendTool(followUp, followUp, followUp.length)
  assert.deepEqual(app.errors, [])
  pass('truncated ANSI is rendered and the chat remains interactive')
}
