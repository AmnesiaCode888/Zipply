const PROTECTED_ABBREVIATIONS = new Set([
  'т.д',
  'т.е',
  'т.п',
  'т.к',
  'т.н',
  'т.о',
  'др',
  'пр',
  'стр',
  'рис',
  'см',
  'гл',
  'разд',
  'руб',
  'коп',
  'тыс',
  'млн',
  'млрд',
  'г',
  'гг',
  'ул',
  'д',
  'кв',
  'оф',
  'тел',
  'e.g',
  'i.e',
  'etc',
  'vs',
  'dr',
  'mr',
  'mrs',
  'ms',
  'prof',
  'inc',
  'ltd',
  'st',
  'fig',
  'vol',
  'no'
])

function formatUrlForSpeech(rawUrl: string): string {
  const match = /^(https?:\/\/[^\s)>\]"']+?)([.,!?;:]*)$/i.exec(rawUrl)
  const cleanUrl = match ? match[1] : rawUrl
  const trailing = match ? match[2] : ''
  try {
    const parsed = new URL(cleanUrl)
    const host = parsed.hostname.replace(/^www\./i, '')
    return `${host}${trailing}`
  } catch {
    return rawUrl
  }
}

/**
 * Strips Markdown formatting, code blocks, and long URLs into natural speech text.
 */
export function normalizeForSpeech(markdown: string): string {
  if (!markdown) return ''

  let text = markdown.replace(/\r\n/g, '\n')

  // Fenced code blocks: keep tiny one-liners, summarize multi-line or long code blocks.
  text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, body: string) => {
    const trimmed = body.trim()
    if (!trimmed) return ''
    if (trimmed.includes('\n') || trimmed.length > 60) {
      return ' код показан на экране. '
    }
    return ` ${trimmed} `
  })

  // Markdown images and links
  text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, (_m, alt: string) => (alt.trim() ? alt.trim() : ''))
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string) => label.trim())

  // Raw URLs -> short hostname
  text = text.replace(/https?:\/\/[^\s<>()]+/gi, url => formatUrlForSpeech(url))

  // Inline code backticks
  text = text.replace(/`([^`]+)`/g, (_m, code: string) => code)

  // Headings, blockquotes, horizontal rules, list markers, table separators
  text = text
    .split('\n')
    .map((line) => {
      const trimmed = line.trim()
      if (!trimmed) return ''
      if (/^[-*_]{3,}$/.test(trimmed)) return ''
      if (/^\|?(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(trimmed)) return ''
      let cleaned = line
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*>\s?/, '')
        .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, '')
      if (cleaned.includes('|')) {
        cleaned = cleaned
          .replace(/^\s*\|\s*/, '')
          .replace(/\s*\|\s*$/, '')
          .replace(/\s*\|\s*/g, ', ')
      }
      return cleaned
    })
    .filter(Boolean)
    .join('\n')

  // Emphasis & strikethrough markers (avoid mangling snake_case identifiers)
  text = text
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/(^|[^\p{L}\p{N}_])_([^_\n]+)_(?=[^\p{L}\p{N}_]|$)/gu, '$1$2')

  return text
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .replace(/\s*\n\s*/g, '\n')
    .trim()
}

function isProtectedDot(buffer: string, dotIndex: number, allowEnd = false): boolean {
  // Wait until the end of consecutive dots (e.g. "...")
  if (buffer[dotIndex + 1] === '.') {
    return true
  }

  // Must be followed by whitespace or newline to be a sentence end (protects 3.14, v1.2, example.com)
  const nextChar = buffer[dotIndex + 1]
  if ((!nextChar && !allowEnd) || (nextChar && !/\s/.test(nextChar))) {
    return true
  }

  // Extract token immediately preceding the dot (allowing internal dots for т.д., e.g.)
  let start = dotIndex - 1
  while (start >= 0 && /[\p{L}\p{N}.]/u.test(buffer[start])) {
    start--
  }
  const token = buffer.slice(start + 1, dotIndex).toLowerCase()
  if (!token) return false

  if (PROTECTED_ABBREVIATIONS.has(token)) {
    return true
  }

  // Single uppercase letter initial (e.g., "А. Пушкин")
  const rawToken = buffer.slice(start + 1, dotIndex)
  if (rawToken.length === 1 && /\p{Lu}/u.test(rawToken)) {
    return true
  }

  return false
}

// A retry can split identical text at different token boundaries. Captions are
// replaced by the final event, but audio already spoken cannot be taken back.
export function createVoiceOutput(callbacks: {
  onToken?: (text: string) => void
  onSpeechSentence?: (sentence: string) => void
}) {
  let visible = ''
  let offset = 0
  const spoken: string[] = []
  let sentenceIndex = 0
  return {
    retry() {
      offset = 0
      sentenceIndex = 0
    },
    token(text: string) {
      if (offset < 0) return
      const overlap = Math.min(text.length, visible.length - offset)
      if (visible.slice(offset, offset + overlap) !== text.slice(0, overlap)) {
        offset = -1
        return
      }
      offset += text.length
      const suffix = text.slice(overlap)
      visible += suffix
      if (suffix) callbacks.onToken?.(suffix)
    },
    speak(sentence: string) {
      if (spoken[sentenceIndex] !== sentence) {
        spoken.splice(sentenceIndex, spoken.length, sentence)
        callbacks.onSpeechSentence?.(sentence)
      }
      sentenceIndex++
    }
  }
}

/** Emits speakable sentences and clauses for low-latency TTS. */
export class SentenceChunker {
  private buffer = ''
  private emittedCount = 0
  private readonly minChunkChars: number
  private readonly maxClauseChars: number
  private readonly fastFirstClause: boolean

  constructor(options: { minChunkChars?: number; maxClauseChars?: number; fastFirstClause?: boolean } = {}) {
    this.minChunkChars = options.minChunkChars ?? 10
    this.maxClauseChars = options.maxClauseChars ?? 120
    this.fastFirstClause = options.fastFirstClause ?? false
  }

  push(token: string): string[] {
    if (!token) return []
    this.buffer += token
    const emitted: string[] = []

    while (true) {
      const splitIndex = this.findSplitIndex()
      if (splitIndex < 0) break
      const rawChunk = this.buffer.slice(0, splitIndex).replace(/\s+/g, ' ').trim()
      this.buffer = this.buffer.slice(splitIndex).replace(/^\s+/, '')
      if (rawChunk) {
        emitted.push(rawChunk)
        this.emittedCount++
      }
    }

    return emitted
  }

  flush(): string[] {
    const remaining = this.buffer.replace(/\s+/g, ' ').trim()
    this.buffer = ''
    if (remaining) this.emittedCount++
    return remaining ? [remaining] : []
  }

  /** Emit a complete trailing sentence after a brief stream pause. */
  flushCompleteSentence(): string[] {
    const text = this.buffer.trimEnd()
    if (!text || !/[.!?…]$/u.test(text)) return []
    const last = text.length - 1
    if (text[last] === '.' && (/\d\.$/u.test(text) || isProtectedDot(text, last, true))) return []
    return this.flush()
  }

  private findSplitIndex(): number {
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i]

      if (ch === '\n') {
        const candidate = this.buffer.slice(0, i).trim()
        if (candidate.length >= this.minChunkChars || /[.!?…]$/.test(candidate)) {
          return i + 1
        }
        continue
      }

      if (ch === '!' || ch === '?' || ch === '…') {
        if (i + 1 >= this.buffer.length) break
        const next = this.buffer[i + 1]
        if (next === '!' || next === '?') continue
        if (/\s/.test(next)) {
          return i + 1
        }
        continue
      }

      if (ch === '.') {
        if (i + 1 >= this.buffer.length) break
        if (isProtectedDot(this.buffer, i)) continue
        return i + 1
      }
    }

    if (this.fastFirstClause && this.emittedCount === 0 && this.buffer.length >= 36) {
      for (let i = 28; i < this.buffer.length - 1; i++) {
        const ch = this.buffer[i]
        if ((ch === ',' || ch === ';' || ch === ':' || ch === '—' || ch === '–') && /\s/.test(this.buffer[i + 1] ?? '')) {
          const prefix = this.buffer.slice(0, i).trim()
          if (prefix.split(/\s+/).length >= 5) {
            return i + 1
          }
        }
      }
    }

    if (this.buffer.length >= this.maxClauseChars) {
      const clauseSplit = this.findClauseBoundary(this.maxClauseChars)
      if (clauseSplit > 0) return clauseSplit
      const spaceIdx = this.buffer.lastIndexOf(' ', this.maxClauseChars + 60)
      if (spaceIdx >= this.minChunkChars) {
        return spaceIdx + 1
      }
    }

    return -1
  }

  private findClauseBoundary(limit: number): number {
    const searchLimit = Math.min(this.buffer.length - 1, limit + 40)
    for (let i = searchLimit; i >= this.minChunkChars; i--) {
      const ch = this.buffer[i]
      if ((ch === ',' || ch === ';' || ch === ':' || ch === '—' || ch === '–') && /\s/.test(this.buffer[i + 1] ?? '')) {
        return i + 1
      }
    }
    return -1
  }
}
