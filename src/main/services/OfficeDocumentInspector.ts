import * as path from 'path'
import mammoth from 'mammoth'
import { unzipSync } from 'fflate'
import type {
  DocumentHeading,
  DocumentStats,
  EmbeddedMediaAsset,
  PptxSlideData
} from '../../shared/workspaceFiles'
import { assertSafeZipArchive, OFFICE_ZIP_LIMITS } from './ArchiveInspector'
import {
  decodeXmlEntities,
  findAllXmlNodes,
  findTagEnd,
  isXmlNode,
  parseTagAttributes,
  parseXml,
  type XmlNode
} from './XmlTree'

const MAX_EMBEDDED_IMAGES = 50
const MAX_EMBEDDED_IMAGE_BYTES = 20 * 1024 * 1024
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const

const ALLOWED_HTML_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'br', 'hr',
  'strong', 'b', 'em', 'i', 'u', 's', 'sub', 'sup',
  'blockquote', 'pre', 'code',
  'ul', 'ol', 'li',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'a', 'img', 'span', 'div'
])

const VOID_HTML_TAGS = new Set(['br', 'hr', 'img'])
const DROP_BODY_HTML_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'applet', 'noscript', 'template'
])
const HEADING_HTML_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

const RTF_SKIP_DESTINATIONS = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object',
  'header', 'footer', 'headerl', 'headerr', 'headerf',
  'footerl', 'footerr', 'footerf', 'footnote', 'fldinst',
  'listtable', 'listoverridetable', 'revtbl', 'rsidtbl',
  'pgdsctbl', 'themedata', 'colorschememapping', 'latentstyles',
  'datastore', 'xmlnstbl', 'mmathpr'
])

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml'
}

const OLE_METADATA_NOISE = new Set([
  'Root Entry', 'WordDocument', '1Table', '0Table', 'SummaryInformation',
  'DocumentSummaryInformation', 'CompObj', 'MSWordDoc', 'Microsoft Word'
])

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function sanitizeHref(rawHref: string | undefined): { href: string; external: boolean } | null {
  if (!rawHref) return null
  const cleaned = decodeXmlEntities(rawHref).replace(/[\u0000-\u001F\u007F]/g, '').trim()
  if (!cleaned) return null
  if (cleaned.startsWith('#')) {
    return { href: cleaned, external: false }
  }
  const normalizedScheme = cleaned.replace(/\s+/g, '').toLowerCase()
  if (normalizedScheme.startsWith('https://') || normalizedScheme.startsWith('http://')) {
    return { href: cleaned, external: true }
  }
  if (normalizedScheme.startsWith('mailto:')) {
    return { href: cleaned, external: true }
  }
  return null
}

function sanitizeEmbeddedImageSrc(rawSrc: string | undefined): string | null {
  if (!rawSrc) return null
  const cleaned = decodeXmlEntities(rawSrc).replace(/[\u0000-\u001F\u007F]/g, '').trim()
  return /^zipply-embedded:\/\/[a-zA-Z0-9._-]+$/.test(cleaned) ? cleaned : null
}

function parseTableSpanAttr(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const n = Number.parseInt(trimmed, 10)
  return n >= 1 && n <= 100 ? String(n) : null
}

interface SanitizerFrame {
  tag: string
  attrText: string
  htmlParts: string[]
  plainParts: string[]
}

/**
 * Sanitizes document HTML with a strict tag/attribute allowlist and assigns deterministic
 * `doc-h-N` IDs to extracted headings.
 */
export function sanitizeDocumentHtml(rawHtml: string): { html: string; headings: DocumentHeading[] } {
  const headings: DocumentHeading[] = []
  const root: SanitizerFrame = { tag: '#root', attrText: '', htmlParts: [], plainParts: [] }
  const stack: SanitizerFrame[] = [root]
  let dropDepth = 0
  let dropTagName = ''
  let pos = 0
  const len = rawHtml.length

  const appendText = (text: string): void => {
    const decoded = decodeXmlEntities(text)
    const top = stack[stack.length - 1]
    top.htmlParts.push(escapeHtml(decoded))
    top.plainParts.push(decoded)
  }

  const closeTopFrame = (): void => {
    const frame = stack.pop()
    if (!frame || stack.length === 0) return
    const parent = stack[stack.length - 1]
    const innerHtml = frame.htmlParts.join('')
    const innerPlain = frame.plainParts.join('')
    parent.plainParts.push(innerPlain)

    if (HEADING_HTML_TAGS.has(frame.tag)) {
      const headingText = innerPlain.replace(/\s+/g, ' ').trim()
      if (headingText) {
        const id = `doc-h-${headings.length + 1}`
        headings.push({
          level: Number.parseInt(frame.tag.slice(1), 10),
          text: headingText,
          id
        })
        parent.htmlParts.push(`<${frame.tag} id="${id}">${innerHtml}</${frame.tag}>`)
        return
      }
    }
    parent.htmlParts.push(`<${frame.tag}${frame.attrText}>${innerHtml}</${frame.tag}>`)
  }

  while (pos < len) {
    const lt = rawHtml.indexOf('<', pos)
    if (lt === -1) {
      if (dropDepth === 0) appendText(rawHtml.slice(pos))
      break
    }
    if (lt > pos && dropDepth === 0) {
      appendText(rawHtml.slice(pos, lt))
    }

    if (rawHtml.startsWith('<!--', lt)) {
      const end = rawHtml.indexOf('-->', lt + 4)
      pos = end === -1 ? len : end + 3
      continue
    }

    const gt = findTagEnd(rawHtml, lt + 1)
    if (gt === -1) break
    const inside = rawHtml.slice(lt + 1, gt).trim()
    pos = gt + 1
    if (!inside) continue

    if (inside.startsWith('/')) {
      const closeName = inside.slice(1).trim().split(/[\s/>]/)[0]?.toLowerCase() ?? ''
      if (dropDepth > 0) {
        if (closeName === dropTagName) {
          dropDepth--
          if (dropDepth === 0) dropTagName = ''
        }
        continue
      }
      if (!ALLOWED_HTML_TAGS.has(closeName) || VOID_HTML_TAGS.has(closeName)) continue
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === closeName) {
          while (stack.length - 1 >= i) closeTopFrame()
          break
        }
      }
      continue
    }

    let nameEnd = 0
    while (nameEnd < inside.length && !/[\s/]/.test(inside[nameEnd])) nameEnd++
    const tag = inside.slice(0, nameEnd).toLowerCase()
    if (!tag) continue
    const { attrs, selfClosing } = parseTagAttributes(inside.slice(nameEnd), true)

    if (dropDepth > 0) {
      if (tag === dropTagName && !selfClosing) dropDepth++
      continue
    }

    if (DROP_BODY_HTML_TAGS.has(tag)) {
      if (!selfClosing) {
        dropDepth = 1
        dropTagName = tag
      }
      continue
    }

    if (!ALLOWED_HTML_TAGS.has(tag)) continue

    if (tag === 'img') {
      const safeSrc = sanitizeEmbeddedImageSrc(attrs.src)
      if (!safeSrc) continue
      const alt = attrs.alt ? ` alt="${escapeHtml(attrs.alt)}"` : ''
      stack[stack.length - 1].htmlParts.push(`<img src="${escapeHtml(safeSrc)}"${alt}>`)
      continue
    }

    if (VOID_HTML_TAGS.has(tag)) {
      stack[stack.length - 1].htmlParts.push(`<${tag}>`)
      continue
    }

    let attrText = ''
    if (tag === 'a') {
      const safeHref = sanitizeHref(attrs.href)
      if (safeHref) {
        attrText += ` href="${escapeHtml(safeHref.href)}"`
        if (safeHref.external) {
          attrText += ' target="_blank" rel="noopener noreferrer"'
        }
      }
    } else if (tag === 'th' || tag === 'td') {
      const colspan = parseTableSpanAttr(attrs.colspan)
      const rowspan = parseTableSpanAttr(attrs.rowspan)
      if (colspan) attrText += ` colspan="${colspan}"`
      if (rowspan) attrText += ` rowspan="${rowspan}"`
    }

    stack.push({ tag, attrText, htmlParts: [], plainParts: [] })
    if (selfClosing) closeTopFrame()
  }

  while (stack.length > 1) closeTopFrame()

  return {
    html: root.htmlParts.join(''),
    headings
  }
}

function htmlToPlainText(html: string): string {
  const blockEndRe = /^\/?(?:p|h[1-6]|li|tr|blockquote|pre|div|table|br|hr)$/i
  const out: string[] = []
  let pos = 0
  while (pos < html.length) {
    const lt = html.indexOf('<', pos)
    if (lt === -1) {
      out.push(decodeXmlEntities(html.slice(pos)))
      break
    }
    if (lt > pos) {
      out.push(decodeXmlEntities(html.slice(pos, lt)))
    }
    const gt = html.indexOf('>', lt + 1)
    if (gt === -1) break
    const tagRaw = html.slice(lt + 1, gt).trim()
    const tagToken = tagRaw.split(/[\s/]/)[0] ?? ''
    const tagName = tagToken.toLowerCase()
    if (tagName === '/td' || tagName === '/th') {
      out.push('\t')
    } else if (blockEndRe.test(tagToken) && (tagToken.startsWith('/') || tagName === 'br' || tagName === 'hr')) {
      out.push('\n')
    }
    pos = gt + 1
  }
  return out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function computeDocumentStats(plainText: string): DocumentStats {
  const trimmed = plainText.trim()
  return {
    words: trimmed ? trimmed.split(/\s+/).filter(Boolean).length : 0,
    chars: trimmed.length,
    paragraphs: trimmed ? trimmed.split(/\n+/).filter(line => line.trim().length > 0).length : 0
  }
}

function buildDocumentResult(
  format: 'docx' | 'odt' | 'rtf' | 'doc',
  rawHtml: string,
  images: EmbeddedMediaAsset[],
  warning?: string
): {
  format: 'docx' | 'odt' | 'rtf' | 'doc'
  html: string
  plainText: string
  images: EmbeddedMediaAsset[]
  headings: DocumentHeading[]
  stats: DocumentStats
  warning?: string
} {
  const sanitized = sanitizeDocumentHtml(rawHtml)
  const plainText = htmlToPlainText(sanitized.html)
  const stats = computeDocumentStats(plainText)
  return {
    format,
    html: sanitized.html,
    plainText,
    images,
    headings: sanitized.headings,
    stats,
    ...(warning ? { warning } : {})
  }
}

function extractDocxXmlFallback(bytes: Uint8Array): string {
  const files = unzipSync(bytes)
  const docXml = files['word/document.xml']
  if (!docXml) {
    throw new Error('Архив .docx не содержит word/document.xml.')
  }
  const tree = parseXml(new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(docXml))
  const paragraphs = findAllXmlNodes(tree, 'w:p')
  const htmlParts: string[] = []
  for (const p of paragraphs) {
    const texts = findAllXmlNodes(p, 'w:t')
      .map(t => t.children.filter((c): c is string => typeof c === 'string').join(''))
      .join('')
      .trim()
    if (!texts) continue
    const styleNode = findAllXmlNodes(p, 'w:pStyle')[0]
    const styleVal = styleNode?.attrs['w:val'] ?? ''
    const headingMatch = /^(?:Heading|Заголовок)\s*([1-6])$/i.exec(styleVal)
    if (headingMatch) {
      const level = headingMatch[1]
      htmlParts.push(`<h${level}>${escapeHtml(texts)}</h${level}>`)
    } else {
      htmlParts.push(`<p>${escapeHtml(texts)}</p>`)
    }
  }
  return htmlParts.join('')
}

async function inspectDocxBytes(bytes: Uint8Array) {
  assertSafeZipArchive(bytes, OFFICE_ZIP_LIMITS)
  const images: EmbeddedMediaAsset[] = []
  let totalImageBytes = 0

  try {
    const result = await mammoth.convertToHtml(
      { buffer: Buffer.from(bytes) },
      {
        convertImage: mammoth.images.imgElement(async image => {
          if (images.length >= MAX_EMBEDDED_IMAGES) {
            return { src: '' }
          }
          const b64 = await image.readAsBase64String()
          const imgBuf = Buffer.from(b64, 'base64')
          if (totalImageBytes + imgBuf.byteLength > MAX_EMBEDDED_IMAGE_BYTES) {
            return { src: '' }
          }
          totalImageBytes += imgBuf.byteLength
          const id = `img-${images.length + 1}`
          images.push({
            id,
            mime: image.contentType || 'image/png',
            bytes: new Uint8Array(imgBuf)
          })
          return { src: `zipply-embedded://${id}` }
        })
      }
    )

    return buildDocumentResult('docx', result.value, images)
  } catch {
    const fallbackHtml = extractDocxXmlFallback(bytes)
    return buildDocumentResult(
      'docx',
      fallbackHtml,
      [],
      'Документ открыт в упрощённом режиме из word/document.xml (часть стилей или медиа не поддерживается).'
    )
  }
}

function renderOdtInline(node: XmlNode): string {
  const parts: string[] = []
  for (const child of node.children) {
    if (typeof child === 'string') {
      parts.push(escapeHtml(child))
    } else if (child.tag === 'text:s') {
      const count = Math.min(64, Math.max(1, Number.parseInt(child.attrs['text:c'] ?? '1', 10) || 1))
      parts.push(' '.repeat(count))
    } else if (child.tag === 'text:tab') {
      parts.push('\t')
    } else if (child.tag === 'text:line-break') {
      parts.push('<br>')
    } else if (child.tag === 'text:a') {
      const href = child.attrs['xlink:href'] ?? ''
      parts.push(`<a href="${escapeHtml(href)}">${renderOdtInline(child)}</a>`)
    } else {
      parts.push(renderOdtInline(child))
    }
  }
  return parts.join('')
}

function renderOdtNode(node: XmlNode): string {
  if (node.tag === 'text:h') {
    const rawLevel = Number.parseInt(node.attrs['text:outline-level'] ?? '1', 10)
    const level = Number.isFinite(rawLevel) ? Math.min(6, Math.max(1, rawLevel)) : 1
    return `<h${level}>${renderOdtInline(node)}</h${level}>`
  }
  if (node.tag === 'text:p') {
    return `<p>${renderOdtInline(node)}</p>`
  }
  if (node.tag === 'text:list') {
    const items = node.children
      .filter((c): c is XmlNode => isXmlNode(c) && c.tag === 'text:list-item')
      .map(item => `<li>${item.children.filter(isXmlNode).map(renderOdtNode).join('')}</li>`)
      .join('')
    return items ? `<ul>${items}</ul>` : ''
  }
  if (node.tag === 'table:table') {
    const rows = node.children
      .filter((c): c is XmlNode => isXmlNode(c) && c.tag === 'table:table-row')
      .map(row => {
        const cells = row.children
          .filter((c): c is XmlNode => isXmlNode(c) && c.tag === 'table:table-cell')
          .map(cell => {
            const colSpan = parseTableSpanAttr(cell.attrs['table:number-columns-spanned'])
            const rowSpan = parseTableSpanAttr(cell.attrs['table:number-rows-spanned'])
            const attrs = `${colSpan ? ` colspan="${colSpan}"` : ''}${rowSpan ? ` rowspan="${rowSpan}"` : ''}`
            const body = cell.children.filter(isXmlNode).map(renderOdtNode).join('')
            return `<td${attrs}>${body}</td>`
          })
          .join('')
        return `<tr>${cells}</tr>`
      })
      .join('')
    return rows ? `<table><tbody>${rows}</tbody></table>` : ''
  }
  return node.children.filter(isXmlNode).map(renderOdtNode).join('')
}

function inspectOdtBytes(bytes: Uint8Array) {
  assertSafeZipArchive(bytes, OFFICE_ZIP_LIMITS)
  const files = unzipSync(bytes, { filter: e => e.name === 'content.xml' })
  const xmlBytes = files['content.xml']
  if (!xmlBytes) {
    throw new Error('Файл ODT не содержит content.xml.')
  }
  const tree = parseXml(new TextDecoder('utf-8').decode(xmlBytes))
  const textRoot = findAllXmlNodes(tree, 'office:text')[0] ?? tree
  const rawHtml = renderOdtNode(textRoot)
  return buildDocumentResult('odt', rawHtml, [])
}

const RTF_CODEPAGE_MAP: Record<number, string> = {
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
  65001: 'utf-8'
}

interface RtfGroupState {
  bold: boolean
  italic: boolean
  underline: boolean
  strike: boolean
  skip: boolean
  uc: number
}

interface RtfRun {
  html: string
}

function formatRtfTextChunk(text: string, state: RtfGroupState): string {
  if (!text) return ''
  let html = escapeHtml(text)
  if (state.strike) html = `<s>${html}</s>`
  if (state.underline) html = `<u>${html}</u>`
  if (state.italic) html = `<em>${html}</em>`
  if (state.bold) html = `<strong>${html}</strong>`
  return html
}

function inspectRtfBytes(bytes: Uint8Array) {
  const raw = Buffer.from(bytes).toString('latin1')
  if (!raw.trimStart().startsWith('{\\rtf')) {
    throw new Error('Некорректный формат RTF.')
  }

  let encoding = 'windows-1252'
  let decoder = new TextDecoder(encoding, { fatal: false })
  const stack: RtfGroupState[] = [{ bold: false, italic: false, underline: false, strike: false, skip: false, uc: 1 }]
  const paragraphs: RtfRun[][] = [[]]
  let hexBytes: number[] = []
  let skipReplacementChars = 0
  let i = 0
  const len = raw.length

  const current = (): RtfGroupState => stack[stack.length - 1]
  const emitHtml = (html: string): void => {
    if (!html || current().skip) return
    paragraphs[paragraphs.length - 1].push({ html })
  }
  const emitPlain = (text: string): void => {
    if (!text || current().skip) return
    emitHtml(formatRtfTextChunk(text, current()))
  }
  const flushHex = (): void => {
    if (hexBytes.length === 0) return
    const decoded = decoder.decode(new Uint8Array(hexBytes))
    hexBytes = []
    emitPlain(decoded)
  }

  while (i < len) {
    const ch = raw[i]
    if (ch === '{') {
      flushHex()
      const top = current()
      stack.push({ ...top })
      i++
      continue
    }
    if (ch === '}') {
      flushHex()
      if (stack.length > 1) stack.pop()
      i++
      continue
    }
    if (ch === '\r' || ch === '\n') {
      i++
      continue
    }
    if (ch === '\\') {
      i++
      if (i >= len) break
      const next = raw[i]
      if (next === '\\' || next === '{' || next === '}') {
        flushHex()
        if (skipReplacementChars > 0) skipReplacementChars--
        else emitPlain(next)
        i++
        continue
      }
      if (next === '*') {
        flushHex()
        current().skip = true
        i++
        continue
      }
      if (next === '\'') {
        const hex = raw.slice(i + 1, i + 3)
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          if (skipReplacementChars > 0) {
            skipReplacementChars--
          } else if (!current().skip) {
            hexBytes.push(Number.parseInt(hex, 16))
          }
          i += 3
        } else {
          i++
        }
        continue
      }
      flushHex()
      if (next === '~') {
        emitPlain('\u00a0')
        i++
        continue
      }
      if (next === '_') {
        emitPlain('-')
        i++
        continue
      }
      if (next === '-') {
        i++
        continue
      }
      if (next === '\r' || next === '\n') {
        paragraphs.push([])
        i++
        continue
      }
      if (!/[a-zA-Z]/.test(next)) {
        i++
        continue
      }

      const wordStart = i
      while (i < len && /[a-zA-Z]/.test(raw[i])) i++
      const word = raw.slice(wordStart, i).toLowerCase()

      let param: number | undefined
      if (i < len && (raw[i] === '-' || /[0-9]/.test(raw[i]))) {
        const numStart = i
        if (raw[i] === '-') i++
        while (i < len && /[0-9]/.test(raw[i])) i++
        const parsed = Number.parseInt(raw.slice(numStart, i), 10)
        if (Number.isFinite(parsed)) param = parsed
      }
      if (i < len && raw[i] === ' ') i++

      if (RTF_SKIP_DESTINATIONS.has(word)) {
        current().skip = true
        continue
      }
      if (word === 'ansicpg' && param !== undefined && RTF_CODEPAGE_MAP[param]) {
        encoding = RTF_CODEPAGE_MAP[param]
        decoder = new TextDecoder(encoding, { fatal: false })
        continue
      }
      if (current().skip) continue

      if (word === 'uc' && param !== undefined) {
        current().uc = Math.max(0, param)
      } else if (word === 'u' && param !== undefined) {
        const codeUnit = param < 0 ? param + 65536 : param
        emitPlain(String.fromCharCode(codeUnit))
        skipReplacementChars = current().uc
      } else if (word === 'par') {
        paragraphs.push([])
      } else if (word === 'line') {
        emitHtml('<br>')
      } else if (word === 'tab') {
        emitPlain('\t')
      } else if (word === 'bullet') {
        emitPlain('•')
      } else if (word === 'emdash') {
        emitPlain('—')
      } else if (word === 'endash') {
        emitPlain('–')
      } else if (word === 'lquote') {
        emitPlain('‘')
      } else if (word === 'rquote') {
        emitPlain('’')
      } else if (word === 'ldblquote') {
        emitPlain('“')
      } else if (word === 'rdblquote') {
        emitPlain('”')
      } else if (word === 'b') {
        current().bold = param !== 0
      } else if (word === 'i') {
        current().italic = param !== 0
      } else if (word === 'ul') {
        current().underline = param !== 0
      } else if (word === 'ulnone') {
        current().underline = false
      } else if (word === 'strike') {
        current().strike = param !== 0
      } else if (word === 'plain') {
        current().bold = false
        current().italic = false
        current().underline = false
        current().strike = false
      }
      continue
    }

    flushHex()
    if (skipReplacementChars > 0) {
      skipReplacementChars--
      i++
      continue
    }
    const textStart = i
    while (i < len && raw[i] !== '{' && raw[i] !== '}' && raw[i] !== '\\' && raw[i] !== '\r' && raw[i] !== '\n') {
      if (skipReplacementChars > 0) break
      i++
    }
    if (i > textStart) {
      emitPlain(raw.slice(textStart, i))
    }
  }

  flushHex()
  const rawHtml = paragraphs
    .map(runs => `<p>${runs.map(r => r.html).join('')}</p>`)
    .join('')
  return buildDocumentResult('rtf', rawHtml, [])
}

function isReadableDocCodeUnit(code: number): boolean {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return true
  if (code >= 0x20 && code <= 0x7e) return true
  if (code >= 0x0400 && code <= 0x04ff) return true
  if (code >= 0x2010 && code <= 0x2026) return true
  return false
}

function pushReadableChunk(out: string[], run: string, minLen: number): void {
  const cleaned = run.replace(/\r/g, '\n').trim()
  if (cleaned.length >= minLen && !OLE_METADATA_NOISE.has(cleaned)) {
    out.push(cleaned)
  }
}

function extractLegacyDocChunks(bytes: Uint8Array): string[] {
  const utf16Chunks: string[] = []
  for (const offset of [0, 1]) {
    let run = ''
    for (let i = offset; i + 1 < bytes.length; i += 2) {
      const code = bytes[i] | (bytes[i + 1] << 8)
      if (isReadableDocCodeUnit(code)) {
        run += String.fromCharCode(code)
      } else {
        pushReadableChunk(utf16Chunks, run, 4)
        run = ''
      }
    }
    pushReadableChunk(utf16Chunks, run, 4)
    if (utf16Chunks.length > 0) break
  }

  if (utf16Chunks.length > 0) return utf16Chunks

  const asciiChunks: string[] = []
  let run = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) {
      run += String.fromCharCode(b)
    } else {
      pushReadableChunk(asciiChunks, run, 8)
      run = ''
    }
  }
  pushReadableChunk(asciiChunks, run, 8)
  return asciiChunks
}

async function inspectDocBytes(bytes: Uint8Array) {
  // Some `.doc` files on disk are actually ZIP/DOCX, RTF, or HTML saved with a `.doc` extension.
  if (bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    const docxResult = await inspectDocxBytes(bytes)
    return { ...docxResult, format: 'doc' as const }
  }
  const headText = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(512, bytes.byteLength))).trimStart()
  if (headText.startsWith('{\\rtf')) {
    const rtfResult = inspectRtfBytes(bytes)
    return { ...rtfResult, format: 'doc' as const }
  }
  if (/^(?:<!doctype\s+html|<html\b|<\?xml\b)/i.test(headText)) {
    const decoded = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(bytes)
    return buildDocumentResult('doc', decoded, [])
  }
  if (bytes.byteLength < OLE2_MAGIC.length || !OLE2_MAGIC.every((b, idx) => bytes[idx] === b)) {
    throw new Error('Некорректный формат документа .doc (ожидается OLE2, RTF, HTML или DOCX).')
  }
  const chunks = extractLegacyDocChunks(bytes)
  const rawHtml = chunks
    .join('\n')
    .split(/\n+/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => `<p>${escapeHtml(line)}</p>`)
    .join('')

  return buildDocumentResult(
    'doc',
    rawHtml,
    [],
    'Устаревший бинарный формат .doc поддерживается ограниченно. Для точного форматирования откройте файл в системном приложении.'
  )
}

/**
 * Inspects `.docx`, `.odt`, `.rtf`, or `.doc` document bytes and emits sanitized HTML,
 * extracted embedded images (via `zipply-embedded://`), headings, plain text, and stats.
 */
export async function inspectOfficeDocumentBytes(
  bytes: Uint8Array,
  format: 'docx' | 'odt' | 'rtf' | 'doc'
): Promise<{
  format: 'docx' | 'odt' | 'rtf' | 'doc'
  html: string
  plainText: string
  images: EmbeddedMediaAsset[]
  headings: DocumentHeading[]
  stats: DocumentStats
  warning?: string
}> {
  if (format === 'docx') return inspectDocxBytes(bytes)
  if (format === 'odt') return inspectOdtBytes(bytes)
  if (format === 'rtf') return inspectRtfBytes(bytes)
  return inspectDocBytes(bytes)
}

function resolvePptxRelTarget(baseDir: string, target: string): string {
  const cleaned = target.replace(/\\/g, '/')
  if (cleaned.startsWith('/')) {
    return path.posix.normalize(cleaned.slice(1))
  }
  return path.posix.normalize(path.posix.join(baseDir, cleaned))
}

function parseRelationships(xmlBytes: Uint8Array | undefined, baseDir: string): Map<string, { type: string; target: string }> {
  const map = new Map<string, { type: string; target: string }>()
  if (!xmlBytes) return map
  const tree = parseXml(new TextDecoder('utf-8').decode(xmlBytes))
  for (const rel of findAllXmlNodes(tree, 'Relationship')) {
    if (rel.attrs.TargetMode === 'External') continue
    const id = rel.attrs.Id
    const target = rel.attrs.Target
    if (!id || !target) continue
    map.set(id, {
      type: rel.attrs.Type ?? '',
      target: resolvePptxRelTarget(baseDir, target)
    })
  }
  return map
}

function extractDrawingParagraphs(container: XmlNode): string[] {
  const paragraphs: string[] = []
  for (const pNode of findAllXmlNodes(container, 'a:p')) {
    const runs: string[] = []
    const visit = (cur: XmlNode): void => {
      for (const child of cur.children) {
        if (!isXmlNode(child)) continue
        if (child.tag === 'a:t') {
          runs.push(child.children.filter(c => typeof c === 'string').join(''))
        } else if (child.tag === 'a:br') {
          runs.push('\n')
        } else {
          visit(child)
        }
      }
    }
    visit(pNode)
    const text = runs.join('').trim()
    if (text) paragraphs.push(text)
  }
  return paragraphs
}

function collectShapesOutsideTables(node: XmlNode, out: XmlNode[]): void {
  for (const child of node.children) {
    if (!isXmlNode(child)) continue
    if (child.tag === 'p:sp') {
      out.push(child)
    } else if (child.tag !== 'a:tbl') {
      collectShapesOutsideTables(child, out)
    }
  }
}

function extractSlideNotes(xmlBytes: Uint8Array): string {
  const tree = parseXml(new TextDecoder('utf-8').decode(xmlBytes))
  const shapes: XmlNode[] = []
  collectShapesOutsideTables(tree, shapes)
  const notesParagraphs: string[] = []
  for (const sp of shapes) {
    const ph = findAllXmlNodes(sp, 'p:ph')[0]
    const phType = ph?.attrs.type ?? ''
    if (phType === 'sldNum' || phType === 'hdr' || phType === 'ftr' || phType === 'dt') continue
    notesParagraphs.push(...extractDrawingParagraphs(sp))
  }
  return notesParagraphs.join('\n')
}

/**
 * Inspects `.pptx` presentation bytes, preserving slide order and extracting titles,
 * body text paragraphs, tables, speaker notes, and embedded images.
 */
export async function inspectPptxBytes(
  bytes: Uint8Array
): Promise<{ slides: PptxSlideData[]; images: EmbeddedMediaAsset[] }> {
  assertSafeZipArchive(bytes, OFFICE_ZIP_LIMITS)

  const files = unzipSync(bytes, {
    filter: entry =>
      entry.name === 'ppt/presentation.xml' ||
      entry.name === 'ppt/_rels/presentation.xml.rels' ||
      /^ppt\/slides\/[^/]+\.xml$/i.test(entry.name) ||
      /^ppt\/slides\/_rels\/[^/]+\.xml\.rels$/i.test(entry.name) ||
      /^ppt\/notesSlides\/[^/]+\.xml$/i.test(entry.name) ||
      /^ppt\/media\//i.test(entry.name)
  })

  const presRels = parseRelationships(files['ppt/_rels/presentation.xml.rels'], 'ppt')
  const slidePaths: string[] = []
  if (files['ppt/presentation.xml']) {
    const presTree = parseXml(new TextDecoder('utf-8').decode(files['ppt/presentation.xml']))
    for (const sldId of findAllXmlNodes(presTree, 'p:sldId')) {
      const rId = sldId.attrs['r:id']
      const rel = rId ? presRels.get(rId) : undefined
      if (rel && files[rel.target]) {
        slidePaths.push(rel.target)
      }
    }
  }

  if (slidePaths.length === 0) {
    const fallbackSlides = Object.keys(files)
      .filter(k => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    slidePaths.push(...fallbackSlides)
  }

  const images: EmbeddedMediaAsset[] = []
  const imageIdByPath = new Map<string, string>()
  let totalImageBytes = 0

  const slides: PptxSlideData[] = slidePaths.map((slidePath, idx) => {
    const slideTree = parseXml(new TextDecoder('utf-8').decode(files[slidePath]))
    const shapes: XmlNode[] = []
    collectShapesOutsideTables(slideTree, shapes)

    let title = ''
    const texts: string[] = []
    for (const sp of shapes) {
      const ph = findAllXmlNodes(sp, 'p:ph')[0]
      const phType = ph?.attrs.type ?? ''
      const paragraphs = extractDrawingParagraphs(sp)
      if (paragraphs.length === 0) continue
      if ((phType === 'title' || phType === 'ctrTitle') && !title) {
        title = paragraphs.join(' ')
      } else {
        texts.push(...paragraphs)
      }
    }

    const tables: string[][][] = findAllXmlNodes(slideTree, 'a:tbl').map(tblNode =>
      tblNode.children
        .filter((c): c is XmlNode => isXmlNode(c) && c.tag === 'a:tr')
        .map(trNode =>
          trNode.children
            .filter((c): c is XmlNode => isXmlNode(c) && c.tag === 'a:tc')
            .map(tcNode => extractDrawingParagraphs(tcNode).join('\n'))
        )
    )

    const slideFileName = path.posix.basename(slidePath)
    const relsPath = `ppt/slides/_rels/${slideFileName}.rels`
    const slideRels = parseRelationships(files[relsPath], 'ppt/slides')

    let notes = ''
    const imageIds: string[] = []

    for (const rel of slideRels.values()) {
      const isNotes = rel.type.endsWith('/notesSlide') || rel.target.startsWith('ppt/notesSlides/')
      if (isNotes && !notes && files[rel.target]) {
        notes = extractSlideNotes(files[rel.target])
        continue
      }
      const isImage = rel.type.endsWith('/image') || rel.target.startsWith('ppt/media/')
      if (isImage && files[rel.target]) {
        let imgId = imageIdByPath.get(rel.target)
        if (!imgId) {
          const mediaBytes = files[rel.target]
          if (images.length >= MAX_EMBEDDED_IMAGES || totalImageBytes + mediaBytes.byteLength > MAX_EMBEDDED_IMAGE_BYTES) {
            continue
          }
          totalImageBytes += mediaBytes.byteLength
          imgId = `pptx-img-${images.length + 1}`
          const ext = path.posix.extname(rel.target).toLowerCase()
          images.push({
            id: imgId,
            mime: MEDIA_MIME_BY_EXT[ext] ?? 'application/octet-stream',
            bytes: mediaBytes
          })
          imageIdByPath.set(rel.target, imgId)
        }
        if (!imageIds.includes(imgId)) {
          imageIds.push(imgId)
        }
      }
    }

    return {
      index: idx + 1,
      title,
      texts,
      tables,
      notes,
      imageIds
    }
  })

  return { slides, images }
}
