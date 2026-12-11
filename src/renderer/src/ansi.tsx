// 极简 ANSI 转义序列 → React 节点
// 支持 SGR（颜色/加粗/下划线）和常见光标控制序列（忽略）

interface Style {
  color?: string
  bgColor?: string
  bold?: boolean
  underline?: boolean
}

const SGR_COLORS: Record<number, string> = {
  30: '#000', 31: '#e06c75', 32: '#98c379', 33: '#e5c07b',
  34: '#61afef', 35: '#c678dd', 36: '#56b6c2', 37: '#abb2bf',
  90: '#5c6370', 91: '#e06c75', 92: '#98c379', 93: '#e5c07b',
  94: '#61afef', 95: '#c678dd', 96: '#56b6c2', 97: '#ffffff',
  40: '#1e1e1e', 41: '#4a2c30', 42: '#2c3a2c', 43: '#3a3524',
  44: '#243447', 45: '#3a2c40', 46: '#243a3d', 47: '#5c6370',
  100: '#3a3f4b', 101: '#6b3a40', 102: '#3b4f3b', 103: '#5a4f32',
  104: '#33506b', 105: '#51405a', 106: '#33545a', 107: '#8a919e'
}

// Keep the existing SGR parsing budget (including the CSI introducer).
const MAX_SGR_END_OFFSET = 31

// 256 色 / truecolor 映射
function rgbToHex(r: number, g: number, b: number): string {
  return '#' + [r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')
}

// 0-15 复用 SGR 调色板（前景 30-37/90-97，背景 40-47/100-107）。
function color256(n: number, background = false): string {
  if (n < 8) return SGR_COLORS[(background ? 40 : 30) + n]
  if (n < 16) return SGR_COLORS[(background ? 100 : 90) + n - 8]
  if (n < 232) {
    // 6x6x6 色块：16 + 36r + 6g + b，每个分量 0-5
    const i = n - 16
    const level = (component: number) => component === 0 ? 0 : 55 + component * 40
    return rgbToHex(
      level(Math.floor(i / 36)),
      level(Math.floor(i / 6) % 6),
      level(i % 6)
    )
  }
  // 24 级灰度：232-255
  const gray = 8 + (n - 232) * 10
  return rgbToHex(gray, gray, gray)
}

const isByte = (n: number | undefined): n is number =>
  n !== undefined && Number.isInteger(n) && n >= 0 && n <= 255

/** Apply one SGR parameter list. An empty list or an empty parameter means 0 (reset). */
function applySgr(style: Style, codes: readonly number[]): Style {
  let next = style
  for (let k = 0; k < codes.length; k++) {
    const c = codes[k]
    if (c === 0) next = {}
    else if (c === 1) next = { ...next, bold: true }
    else if (c === 4) next = { ...next, underline: true }
    else if (c === 22) next = { ...next, bold: false }
    else if (c === 24) next = { ...next, underline: false }
    else if (c === 39) next = { ...next, color: undefined }
    else if (c === 49) next = { ...next, bgColor: undefined }
    else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) next = { ...next, color: SGR_COLORS[c] }
    else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) next = { ...next, bgColor: SGR_COLORS[c] }
    else if (c === 38 || c === 48) {
      // Extended colour: its sub-parameters belong to this code and must not be re-read as SGR codes.
      const mode = codes[k + 1]
      let color: string | undefined
      if (mode === 5) {
        const n = codes[k + 2]
        if (isByte(n)) color = color256(n, c === 48)
        k += 2
      } else if (mode === 2) {
        const r = codes[k + 2]
        const g = codes[k + 3]
        const b = codes[k + 4]
        if (isByte(r) && isByte(g) && isByte(b)) color = rgbToHex(r, g, b)
        k += 4
      }
      if (color) next = c === 38 ? { ...next, color } : { ...next, bgColor: color }
    }
  }
  return next
}

export function renderAnsi(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  let style: Style = {}
  let buf = ''
  let key = 0

  function flush(): void {
    if (buf) {
      nodes.push(
        <span
          key={key++}
          style={{
            color: style.color,
            backgroundColor: style.bgColor,
            fontWeight: style.bold ? 700 : undefined,
            textDecoration: style.underline ? 'underline' : undefined
          }}
        >
          {buf}
        </span>
      )
      buf = ''
    }
  }

  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\u001b' && text[i + 1] === '[') {
      const start = i
      i += 2
      // CSI = parameter bytes, intermediate bytes, then one final byte.
      // Consume the prefix even on EOF or malformed input; leave the first
      // invalid byte for the outer loop (it may start another sequence).
      while (i < text.length && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x3f) i++
      const parameterEnd = i
      while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++
      const end = i
      const final = text.charCodeAt(end)
      if (!(final >= 0x40 && final <= 0x7e)) continue
      i++

      // Don't interpret private parameters or intermediate bytes as SGR.
      // Long sequences are consumed once, without allocating a parameter list.
      if (final === 0x6d && end === parameterEnd && end - start <= MAX_SGR_END_OFFSET) {
        const params = text.slice(start + 2, end)
        if (!/^[0-9;]*$/.test(params)) continue
        flush()
        const codes = params === '' ? [0] : params.split(';').map((c) => (c === '' ? 0 : parseInt(c, 10)))
        style = applySgr(style, codes)
      }
      continue
    }
    buf += ch
    i++
  }
  flush()
  return nodes
}
