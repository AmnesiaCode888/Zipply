export interface XmlNode {
  tag: string
  local: string
  attrs: Record<string, string>
  children: Array<XmlNode | string>
}

const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0'
}

/**
 * Decodes standard named and numeric XML/HTML entities safely.
 */
export function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const cp = Number.parseInt(entity.slice(2), 16)
      return isSafeCodePoint(cp) ? String.fromCodePoint(cp) : ''
    }
    if (entity.startsWith('#')) {
      const cp = Number.parseInt(entity.slice(1), 10)
      return isSafeCodePoint(cp) ? String.fromCodePoint(cp) : ''
    }
    return NAMED_XML_ENTITIES[entity.toLowerCase()] ?? full
  })
}

function isSafeCodePoint(cp: number): boolean {
  if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10ffff) return false
  if (cp >= 0xd800 && cp <= 0xdfff) return false
  return true
}

function localTagName(tag: string): string {
  const idx = tag.indexOf(':')
  return idx === -1 ? tag : tag.slice(idx + 1)
}

export function parseTagAttributes(
  raw: string,
  lowercaseNames = false
): { attrs: Record<string, string>; selfClosing: boolean } {
  const trimmed = raw.trimEnd()
  const selfClosing = trimmed.endsWith('/')
  const src = selfClosing ? trimmed.slice(0, -1) : trimmed
  const attrs: Record<string, string> = {}
  let i = 0
  const len = src.length

  while (i < len) {
    while (i < len && /\s/.test(src[i])) i++
    if (i >= len) break
    const nameStart = i
    while (i < len && !/[\s=/>]/.test(src[i])) i++
    const rawName = src.slice(nameStart, i)
    const name = lowercaseNames ? rawName.toLowerCase() : rawName
    if (!name) {
      i++
      continue
    }
    while (i < len && /\s/.test(src[i])) i++
    if (src[i] !== '=') {
      attrs[name] = ''
      continue
    }
    i++
    while (i < len && /\s/.test(src[i])) i++
    if (i >= len) break
    const quote = src[i]
    if (quote === '"' || quote === "'") {
      i++
      const valStart = i
      const closeIdx = src.indexOf(quote, i)
      if (closeIdx === -1) {
        attrs[name] = decodeXmlEntities(src.slice(valStart))
        break
      }
      attrs[name] = decodeXmlEntities(src.slice(valStart, closeIdx))
      i = closeIdx + 1
    } else {
      const valStart = i
      while (i < len && !/[\s>]/.test(src[i])) i++
      attrs[name] = decodeXmlEntities(src.slice(valStart, i))
    }
  }

  return { attrs, selfClosing }
}

/**
 * Parses an XML document string into a lightweight node tree without external dependencies.
 */
export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { tag: '#root', local: '#root', attrs: {}, children: [] }
  const stack: XmlNode[] = [root]
  let pos = 0
  const len = xml.length

  while (pos < len) {
    const lt = xml.indexOf('<', pos)
    if (lt === -1) {
      const tail = decodeXmlEntities(xml.slice(pos))
      if (tail) stack[stack.length - 1].children.push(tail)
      break
    }
    if (lt > pos) {
      const text = decodeXmlEntities(xml.slice(pos, lt))
      if (text) stack[stack.length - 1].children.push(text)
    }

    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4)
      pos = end === -1 ? len : end + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9)
      if (end === -1) {
        stack[stack.length - 1].children.push(xml.slice(lt + 9))
        break
      }
      stack[stack.length - 1].children.push(xml.slice(lt + 9, end))
      pos = end + 3
      continue
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2)
      pos = end === -1 ? len : end + 2
      continue
    }
    if (xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2)
      pos = end === -1 ? len : end + 1
      continue
    }

    const gt = findTagEnd(xml, lt + 1)
    if (gt === -1) break
    const inside = xml.slice(lt + 1, gt).trim()
    pos = gt + 1
    if (!inside) continue

    if (inside.startsWith('/')) {
      const closeTag = inside.slice(1).trim()
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === closeTag || stack[i].local === localTagName(closeTag)) {
          stack.length = i
          break
        }
      }
      continue
    }

    let nameEnd = 0
    while (nameEnd < inside.length && !/[\s/]/.test(inside[nameEnd])) nameEnd++
    const tag = inside.slice(0, nameEnd)
    if (!tag) continue
    const rest = inside.slice(nameEnd)
    const { attrs, selfClosing } = parseTagAttributes(rest)
    const node: XmlNode = { tag, local: localTagName(tag), attrs, children: [] }
    stack[stack.length - 1].children.push(node)
    if (!selfClosing) {
      stack.push(node)
    }
  }

  return root
}

export function findTagEnd(xml: string, start: number): number {
  let quote: string | null = null
  for (let i = start; i < xml.length; i++) {
    const ch = xml[i]
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

export function isXmlNode(item: XmlNode | string): item is XmlNode {
  return typeof item !== 'string'
}

export function findAllXmlNodes(node: XmlNode, tagOrLocal: string): XmlNode[] {
  const result: XmlNode[] = []
  const visit = (cur: XmlNode): void => {
    for (const child of cur.children) {
      if (!isXmlNode(child)) continue
      if (child.tag === tagOrLocal || child.local === tagOrLocal) {
        result.push(child)
      }
      visit(child)
    }
  }
  visit(node)
  return result
}

export function collectXmlText(node: XmlNode): string {
  const parts: string[] = []
  const visit = (cur: XmlNode): void => {
    for (const child of cur.children) {
      if (typeof child === 'string') {
        parts.push(child)
      } else {
        visit(child)
      }
    }
  }
  visit(node)
  return parts.join('')
}
