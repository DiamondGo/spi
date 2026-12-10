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
  44: '#243447', 45: '#3a2c40', 46: '#243a3d', 47: '#5c6370'
}

// Keep the existing SGR parsing budget (including the CSI introducer).
const MAX_SGR_END_OFFSET = 31

// 256 色 / truecolor 映射
function rgbToHex(r: number, g: number, b: number): string {
  return '#' + [r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')
}

function color256(n: number): string {
  if (n < 16) return SGR_COLORS[n] ?? '#abb2bf'
  if (n < 256) {
    // 6x6x6 色块
    if (n >= 16) {
      const i = n - 16
      return rgbToHex(
        (i >> 6) * 51,
        ((i >> 3) & 7) * 51,
        (i & 7) * 51
      )
    }
  }
  // 灰度
  return rgbToHex(n, n, n)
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
        const codes = params.split(';').map((c) => parseInt(c, 10))
        for (const c of codes) {
          if (Number.isNaN(c)) continue
          if (c === 0) style = {}
          else if (c === 1) style.bold = true
          else if (c === 4) style.underline = true
          else if (c === 22) style.bold = false
          else if (c === 24) style.underline = false
          else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) style.color = SGR_COLORS[c]
          else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) style.bgColor = SGR_COLORS[c]
          else if (c === 38 && codes[codes.indexOf(38) + 1] === 5) {
            const n = codes[codes.indexOf(38) + 2]
            if (Number.isFinite(n)) style.color = color256(n)
          } else if (c === 38 && codes[codes.indexOf(38) + 1] === 2) {
            const r = codes[codes.indexOf(38) + 2]
            const g = codes[codes.indexOf(38) + 3]
            const b = codes[codes.indexOf(38) + 4]
            if ([r, g, b].every(Number.isFinite)) style.color = rgbToHex(r, g, b)
          } else if (c === 48 && codes[codes.indexOf(48) + 1] === 2) {
            const r = codes[codes.indexOf(48) + 2]
            const g = codes[codes.indexOf(48) + 3]
            const b = codes[codes.indexOf(48) + 4]
            if ([r, g, b].every(Number.isFinite)) style.bgColor = rgbToHex(r, g, b)
          }
        }
      }
      continue
    }
    buf += ch
    i++
  }
  flush()
  return nodes
}
