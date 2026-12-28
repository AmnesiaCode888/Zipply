interface TextStyle {
  fg?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
}

interface TerminalSegment {
  text: string
  style: TextStyle
}

interface TerminalLine {
  chars: string[]
  styles: TextStyle[]
  dirty?: boolean
  view?: { element: HTMLElement; cursor: boolean }
}

// In ANSI index order, shared with the xterm theme.
export const terminalPalette = {
  black: '#2c2c2c',
  red: '#e94f44',
  green: '#26bc68',
  yellow: '#d8a52a',
  blue: '#338fee',
  magenta: '#d66446',
  cyan: '#24b8c2',
  white: '#dcdcdc',
  brightBlack: '#787878',
  brightRed: '#ff6353',
  brightGreen: '#37d77b',
  brightYellow: '#f6c13c',
  brightBlue: '#49a6ff',
  brightMagenta: '#f57652',
  brightCyan: '#32d3de',
  brightWhite: '#f5f5f5'
} as const

const ANSI_16: readonly string[] = Object.values(terminalPalette)

function color256(n: number): string | undefined {
  if (!Number.isInteger(n) || n < 0 || n > 255) return undefined
  if (n < 16) return ANSI_16[n]
  if (n < 232) {
    const idx = n - 16
    const b = idx % 6
    const g = Math.floor(idx / 6) % 6
    const r = Math.floor(idx / 36)
    const map = (v: number): number => (v === 0 ? 0 : 55 + v * 40)
    return `rgb(${map(r)} ${map(g)} ${map(b)})`
  }
  const gray = 8 + (n - 232) * 10
  return `rgb(${gray} ${gray} ${gray})`
}

function sameStyle(a: TextStyle, b: TextStyle): boolean {
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.dim) === Boolean(b.dim) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.underline) === Boolean(b.underline) &&
    Boolean(a.inverse) === Boolean(b.inverse)
  )
}

/**
 * Streaming VT100/ANSI screen buffer producing safe styled spans.
 * Handles SGR colors (16/256/RGB), CR line overwrites, BS, tabs, and OSC/CSI stripping.
 */
export class AnsiTerminalBuffer {
  private lines: TerminalLine[] = [{ chars: [], styles: [] }]
  private row = 0
  private col = 0
  private style: TextStyle = {}
  private pendingEsc = ''

  constructor(private readonly maxLines = 1500) {}

  clear(): void {
    this.lines = [{ chars: [], styles: [] }]
    this.row = 0
    this.col = 0
    this.pendingEsc = ''
  }

  append(chunk: string): void {
    if (!chunk) return
    const input = this.pendingEsc + chunk
    this.pendingEsc = ''

    let i = 0
    while (i < input.length) {
      const ch = input[i]

      if (ch === '\x1b') {
        const next = input[i + 1]
        if (next === undefined) {
          this.pendingEsc = input.slice(i)
          break
        }
        // CSI sequence: ESC [ ... finalByte
        if (next === '[') {
          let end = i + 2
          while (end < input.length && !/[@-~]/.test(input[end])) end++
          if (end >= input.length) {
            this.pendingEsc = input.slice(i)
            break
          }
          const body = input.slice(i + 2, end)
          const cmd = input[end]
          this.handleCsi(body, cmd)
          i = end + 1
          continue
        }
        // OSC sequence: ESC ] ... (BEL | ST)
        if (next === ']') {
          const bel = input.indexOf('\x07', i + 2)
          const st = input.indexOf('\x1b\\', i + 2)
          const end = bel !== -1 && (st === -1 || bel < st) ? bel + 1 : st !== -1 ? st + 2 : -1
          if (end === -1) {
            // Protect against runaway malformed OSC
            if (input.length - i < 512) {
              this.pendingEsc = input.slice(i)
              break
            }
            i += 2
            continue
          }
          i = end
          continue
        }
        // Other 2-byte ESC codes (e.g. ESC =, ESC >)
        i += 2
        continue
      }

      if (ch === '\r') {
        this.col = 0
        i++
        continue
      }

      if (ch === '\n') {
        this.newLine()
        i++
        continue
      }

      if (ch === '\b') {
        if (this.col > 0) this.col--
        i++
        continue
      }

      if (ch === '\t') {
        const nextStop = Math.floor(this.col / 8) * 8 + 8
        while (this.col < nextStop) this.writeChar(' ')
        i++
        continue
      }

      // Skip other C0 control characters
      const code = ch.charCodeAt(0)
      if (code < 32 || code === 127) {
        i++
        continue
      }

      this.writeChar(ch)
      i++
    }
  }

  private ensureLine(row: number): TerminalLine {
    while (this.lines.length <= row) {
      this.lines.push({ chars: [], styles: [] })
    }
    return this.lines[row]
  }

  private newLine(): void {
    this.row++
    this.col = 0
    this.ensureLine(this.row)
    if (this.lines.length > this.maxLines) {
      const drop = this.lines.length - this.maxLines
      this.lines.splice(0, drop)
      this.row = Math.max(0, this.row - drop)
    }
  }

  private writeChar(ch: string): void {
    const line = this.ensureLine(this.row)
    while (line.chars.length < this.col) {
      line.chars.push(' ')
      line.styles.push({})
    }
    line.dirty = true
    line.chars[this.col] = ch
    line.styles[this.col] = { ...this.style }
    this.col++
  }

  private handleCsi(rawParams: string, cmd: string): void {
    const cleanParams = rawParams.replace(/^[?>=]/, '')
    const nums = cleanParams === '' ? [] : cleanParams.split(';').map(v => Number(v || 0))

    if (cmd === 'm') {
      this.applySgr(nums.length === 0 ? [0] : nums)
      return
    }
    if (cmd === 'K') {
      const line = this.ensureLine(this.row)
      line.dirty = true
      const mode = nums[0] ?? 0
      if (mode === 0) {
        line.chars.length = Math.min(line.chars.length, this.col)
        line.styles.length = line.chars.length
      } else if (mode === 1) {
        for (let idx = 0; idx < Math.min(this.col, line.chars.length); idx++) {
          line.chars[idx] = ' '
          line.styles[idx] = {}
        }
      } else if (mode === 2) {
        line.chars = []
        line.styles = []
      }
      return
    }
    if (cmd === 'J') {
      const mode = nums[0] ?? 0
      if (mode === 2 || mode === 3) {
        this.lines = [{ chars: [], styles: [] }]
        this.row = 0
        this.col = 0
      } else if (mode === 0) {
        const cur = this.ensureLine(this.row)
        cur.dirty = true
        cur.chars.length = Math.min(cur.chars.length, this.col)
        cur.styles.length = cur.chars.length
        this.lines.length = this.row + 1
      }
      return
    }
    if (cmd === 'H' || cmd === 'f') {
      const targetRow = Math.max(0, (nums[0] || 1) - 1)
      const targetCol = Math.max(0, (nums[1] || 1) - 1)
      this.row = Math.min(this.lines.length - 1, targetRow)
      this.col = targetCol
      return
    }
    if (cmd === 'G') {
      this.col = Math.max(0, (nums[0] || 1) - 1)
      return
    }
    if (cmd === 'C') {
      this.col += Math.max(1, nums[0] || 1)
      return
    }
    if (cmd === 'D') {
      this.col = Math.max(0, this.col - Math.max(1, nums[0] || 1))
    }
  }

  private applySgr(codes: number[]): void {
    for (let idx = 0; idx < codes.length; idx++) {
      const c = codes[idx]
      if (c === 0) {
        this.style = {}
      } else if (c === 1) {
        this.style.bold = true
      } else if (c === 2) {
        this.style.dim = true
      } else if (c === 3) {
        this.style.italic = true
      } else if (c === 4) {
        this.style.underline = true
      } else if (c === 7) {
        this.style.inverse = true
      } else if (c === 22) {
        delete this.style.bold
        delete this.style.dim
      } else if (c === 23) {
        delete this.style.italic
      } else if (c === 24) {
        delete this.style.underline
      } else if (c === 27) {
        delete this.style.inverse
      } else if (c >= 30 && c <= 37) {
        this.style.fg = ANSI_16[c - 30]
      } else if (c >= 90 && c <= 97) {
        this.style.fg = ANSI_16[c - 90 + 8]
      } else if (c === 39) {
        delete this.style.fg
      } else if (c >= 40 && c <= 47) {
        this.style.bg = ANSI_16[c - 40]
      } else if (c >= 100 && c <= 107) {
        this.style.bg = ANSI_16[c - 100 + 8]
      } else if (c === 49) {
        delete this.style.bg
      } else if ((c === 38 || c === 48) && codes[idx + 1] === 5 && codes[idx + 2] !== undefined) {
        const mapped = color256(codes[idx + 2])
        if (mapped) {
          if (c === 38) this.style.fg = mapped
          else this.style.bg = mapped
        }
        idx += 2
      } else if (
        (c === 38 || c === 48) &&
        codes[idx + 1] === 2 &&
        codes[idx + 4] !== undefined
      ) {
        const r = Math.max(0, Math.min(255, codes[idx + 2]))
        const g = Math.max(0, Math.min(255, codes[idx + 3]))
        const b = Math.max(0, Math.min(255, codes[idx + 4]))
        const css = `rgb(${r} ${g} ${b})`
        if (c === 38) this.style.fg = css
        else this.style.bg = css
        idx += 4
      }
    }
  }

  getLineCount(): number {
    return this.lines.length
  }

  renderInto(host: HTMLElement, showCursorOnActiveRow = false): void {
    const rows = this.lines.map((line, index) => {
      const cursor = showCursorOnActiveRow && index === this.row
      if (!line.view || line.dirty || line.view.cursor !== cursor) {
        line.view = { element: this.renderLine(line, cursor), cursor }
        line.dirty = false
      }
      return line.view.element
    })
    const visible = new Set<Element>(rows)
    for (const child of Array.from(host.children)) {
      if (!visible.has(child)) child.remove()
    }
    let next = host.firstElementChild
    for (const row of rows) {
      if (row === next) next = next.nextElementSibling
      else host.insertBefore(row, next)
    }
  }

  private renderLine(line: TerminalLine, showCursor: boolean): HTMLElement {
    const div = document.createElement('div')
    div.className = 'ws-term-line'

    const segments: TerminalSegment[] = []
    for (let i = 0; i < line.chars.length; i++) {
      const st = line.styles[i] || {}
      const last = segments[segments.length - 1]
      if (last && sameStyle(last.style, st)) {
        last.text += line.chars[i]
      } else {
        segments.push({ text: line.chars[i], style: st })
      }
    }

    if (segments.length === 0 && !showCursor) {
      div.textContent = '\u200B'
    } else {
      for (const seg of segments) {
        const isPlain =
          !seg.style.fg &&
          !seg.style.bg &&
          !seg.style.bold &&
          !seg.style.dim &&
          !seg.style.italic &&
          !seg.style.underline &&
          !seg.style.inverse
        if (isPlain) {
          div.append(document.createTextNode(seg.text))
          continue
        }
        const span = document.createElement('span')
        span.textContent = seg.text
        if (seg.style.inverse) {
          span.style.color = seg.style.bg ?? '#141414'
          span.style.backgroundColor = seg.style.fg ?? '#e4e4e7'
        } else {
          if (seg.style.fg) span.style.color = seg.style.fg
          if (seg.style.bg) span.style.backgroundColor = seg.style.bg
        }
        if (seg.style.bold) span.style.fontWeight = '600'
        if (seg.style.dim) span.style.opacity = '0.68'
        if (seg.style.italic) span.style.fontStyle = 'italic'
        if (seg.style.underline) span.style.textDecoration = 'underline'
        div.append(span)
      }
    }

    if (showCursor) {
      const cursor = document.createElement('span')
      cursor.className = 'ws-term-cursor'
      cursor.ariaHidden = 'true'
      cursor.textContent = ' '
      div.append(cursor)
    }
    return div
  }

  /** Converts the parsed terminal buffer into clean plain-text lines. */
  toPlainText(): string {
    const rawLines = this.lines.map(line => line.chars.join('').replace(/\s+$/, ''))
    while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
      rawLines.pop()
    }
    return rawLines.join('\n')
  }
}

/**
 * Converts raw VT100/ANSI terminal output into readable plain text.
 */
export function ansiToPlainText(raw: string, maxLines = 4000): string {
  if (!raw) return ''
  const buf = new AnsiTerminalBuffer(maxLines)
  buf.append(raw)
  return buf.toPlainText()
}
