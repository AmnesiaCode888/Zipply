const TELEGRAM_MAX_MESSAGE_LENGTH = 4096

/** Escapes special HTML characters for Telegram HTML parse_mode. */
export function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeHtmlAttr(value: string): string {
  return escapeTelegramHtml(value).replace(/"/g, '&quot;')
}

/** Converts inline Markdown spans (code, bold, italic, strikethrough, links) to Telegram HTML. */
function formatInlineMarkdown(line: string): string {
  const tokens: string[] = []
  const stash = (html: string): string => {
    const id = tokens.length
    tokens.push(html)
    return `\u0000TG${id}\u0000`
  }

  // Extract inline code first so markdown inside backticks is never parsed.
  let out = line.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    stash(`<code>${escapeTelegramHtml(code)}</code>`)
  )

  // Extract markdown links [label](https://...)
  out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) =>
    stash(`<a href="${escapeHtmlAttr(url)}">${escapeTelegramHtml(label)}</a>`)
  )

  out = escapeTelegramHtml(out)

  // Bold **text** or __text__
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
  out = out.replace(/__([^_\n]+)__/g, '<b>$1</b>')

  // Strikethrough ~~text~~
  out = out.replace(/~~([^~\n]+)~~/g, '<s>$1</s>')

  // Italic *text* or _text_
  out = out.replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, '$1<i>$2</i>')
  out = out.replace(/(^|[^\w_])_([^_\n]+)_(?=[^\w_]|$)/g, '$1<i>$2</i>')

  return out.replace(/\u0000TG(\d+)\u0000/g, (_m, idx: string) => tokens[Number(idx)] ?? '')
}

/**
 * Converts Markdown into Telegram-compatible HTML (`<b>`, `<i>`, `<s>`, `<code>`, `<pre>`, `<a>`, `<blockquote>`).
 */
export function markdownToTelegramHtml(markdown: string): string {
  const source = (markdown || '').replace(/\r\n/g, '\n')
  if (!source.trim()) return ''

  const lines = source.split('\n')
  const result: string[] = []
  let inCodeBlock = false
  let codeLang = ''
  let codeLines: string[] = []

  for (const line of lines) {
    const fenceMatch = line.match(/^```([a-zA-Z0-9_+-]*)\s*$/)
    if (fenceMatch) {
      if (!inCodeBlock) {
        inCodeBlock = true
        codeLang = fenceMatch[1] || ''
        codeLines = []
      } else {
        const escapedCode = escapeTelegramHtml(codeLines.join('\n'))
        if (codeLang) {
          result.push(`<pre><code class="language-${escapeHtmlAttr(codeLang)}">${escapedCode}</code></pre>`)
        } else {
          result.push(`<pre>${escapedCode}</pre>`)
        }
        inCodeBlock = false
        codeLang = ''
        codeLines = []
      }
      continue
    }

    if (inCodeBlock) {
      codeLines.push(line)
      continue
    }

    const headingMatch = line.match(/^#{1,6}\s+(.+)$/)
    if (headingMatch) {
      result.push(`<b>${formatInlineMarkdown(headingMatch[1].trim())}</b>`)
      continue
    }

    const quoteMatch = line.match(/^>\s?(.*)$/)
    if (quoteMatch) {
      result.push(`<blockquote>${formatInlineMarkdown(quoteMatch[1])}</blockquote>`)
      continue
    }

    const bulletMatch = line.match(/^[-*]\s+(.+)$/)
    if (bulletMatch) {
      result.push(`• ${formatInlineMarkdown(bulletMatch[1])}`)
      continue
    }

    result.push(formatInlineMarkdown(line))
  }

  if (inCodeBlock) {
    const escapedCode = escapeTelegramHtml(codeLines.join('\n'))
    result.push(
      codeLang
        ? `<pre><code class="language-${escapeHtmlAttr(codeLang)}">${escapedCode}</code></pre>`
        : `<pre>${escapedCode}</pre>`
    )
  }

  return result.join('\n')
}

/** Builds a Telegram Bot API expandable blockquote section. */
export function buildExpandableBlockquote(title: string, body: string): string {
  const header = title.trim() ? `<b>${escapeTelegramHtml(title.trim())}</b>\n` : ''
  const content = escapeTelegramHtml(body.trim())
  return `${header}<blockquote expandable>${content}</blockquote>`
}

/** Splits text into chunks <= maxLength without breaking lines when possible. */
export function splitTelegramMessage(text: string, maxLength = TELEGRAM_MAX_MESSAGE_LENGTH): string[] {
  if (text.length <= maxLength) return [text]
  const chunks: string[] = []
  let remaining = text

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf('\n', maxLength)
    if (splitAt < Math.floor(maxLength * 0.4)) {
      splitAt = remaining.lastIndexOf(' ', maxLength)
    }
    if (splitAt <= 0) {
      splitAt = maxLength
    }
    chunks.push(remaining.slice(0, splitAt).trimEnd())
    remaining = remaining.slice(splitAt).trimStart()
  }

  if (remaining.length > 0) chunks.push(remaining)
  return chunks
}
