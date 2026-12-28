import { controlIcon } from './control-icon'
import { tasklist } from '@mdit/plugin-tasklist'
import { tex } from '@mdit/plugin-tex'
import hljs from 'highlight.js/lib/common'
import { renderToString } from 'katex'
import MarkdownIt from 'markdown-it'
import deflist from 'markdown-it-deflist'
import footnote from 'markdown-it-footnote'
import { parseChatVisual } from '../../shared/chatVisual'
import { renderAppleEmojiFragment } from './apple-emoji'
import { languageAliases, languageLabels, resolveLanguageIconUrl } from './file-icons'
import { markdownExtras } from './markdown-extras'
import './chat-visual'

const md = new MarkdownIt({ html: false, linkify: true, breaks: true })
const escapeHtml = md.utils.escapeHtml
let nextDocumentId = 1

export type MarkdownCodeCache = Map<number, { code: string; language: string; html: string }>

md.validateLink = url => {
  if (url.startsWith('#')) return url.length > 1 && !/\s/u.test(url)
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:'
  } catch {
    return false
  }
}
md.linkify.set({ fuzzyLink: false, fuzzyEmail: false })

md.use(tasklist, { label: false })
md.use(footnote)
md.use(deflist)
md.use(markdownExtras)
const mathCache = new Map<string, string>()

md.use(tex, {
  delimiters: 'all',
  mathFence: true,
  render: (source, displayMode) => {
    const cacheKey = `${displayMode ? '1' : '0'}:${source}`
    const cached = mathCache.get(cacheKey)
    if (cached !== undefined) return cached
    let rendered: string
    try {
      const formula = renderToString(source, {
        displayMode, output: 'mathml', trust: false, throwOnError: true, strict: 'ignore', maxExpand: 256, maxSize: 20
      })
      rendered = displayMode ? `<div class="md-math-block zipply-scroll">${formula}</div>` : formula
    } catch {
      rendered = escapeHtml(displayMode ? `$$${source}$$` : `$${source}$`)
    }
    if (mathCache.size >= 128) {
      const oldest = mathCache.keys().next().value
      if (oldest !== undefined) mathCache.delete(oldest)
    }
    mathCache.set(cacheKey, rendered)
    return rendered
  }
})

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/gu, '-')
    .replace(/^-+|-+$/gu, '')
}

for (const [tokenType, className] of Object.entries({
  heading_open: 'md-heading',
  paragraph_open: 'md-paragraph',
  bullet_list_open: 'md-list md-list-ul',
  ordered_list_open: 'md-list md-list-ol',
  blockquote_open: 'md-quote',
  dl_open: 'md-definition-list',
  hr: 'md-hr',
  code_inline: 'md-inline-code'
})) {
  const render = md.renderer.rules[tokenType]
  md.renderer.rules[tokenType] = (tokens, index, options, env, renderer) => {
    tokens[index].attrJoin('class', className)
    if (tokenType === 'heading_open' && !tokens[index].attrGet('id')) {
      const inline = tokens[index + 1]
      const rawText = inline?.type === 'inline'
        ? renderer.renderInlineAsText(inline.children ?? [], options, env)
        : ''
      const baseSlug = slugifyHeading(rawText)
      if (baseSlug) {
        const counts = (env.headingSlugs ??= new Map<string, number>()) as Map<string, number>
        const seen = counts.get(baseSlug) ?? 0
        counts.set(baseSlug, seen + 1)
        tokens[index].attrSet('id', seen === 0 ? baseSlug : `${baseSlug}-${seen}`)
      }
    }
    return render?.(tokens, index, options, env, renderer) ?? renderer.renderToken(tokens, index, options)
  }
}

md.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  const link = tokens[index]
  const href = link.attrGet('href') ?? ''
  link.attrSet('class', 'md-link')
  if (!href.startsWith('#')) {
    link.attrSet('target', '_blank')
    link.attrSet('rel', 'noopener noreferrer')
  }
  return renderer.renderToken(tokens, index, options)
}

md.renderer.rules.checkbox_input = (tokens, index, options, _env, renderer) => {
  tokens[index].attrs = tokens[index].attrs?.filter(([name]) => name !== 'id') ?? null
  return renderer.renderToken(tokens, index, options)
}

md.renderer.rules.softbreak = md.renderer.rules.hardbreak = (_tokens, _index, _options, env) => {
  return env.activity ? '\n' : '<br>\n'
}

md.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const image = tokens[index]
  const label = escapeHtml(renderer.renderInlineAsText(image.children ?? [], options, env) || 'Изображение')
  const source = image.attrGet('src')
  // Keep external media behind a link instead of fetching it when a message is displayed.
  const insideLink = tokens.slice(0, index).findLast(token => token.type === 'link_open' || token.type === 'link_close')
    ?.type === 'link_open'
  if (!source || insideLink) return label
  const href = escapeHtml(source)
  const link = `<a class="md-link" href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
  if (!/^https:\/\//iu.test(source) || env.activity) return link
  return `<span class="md-image-preview">${link} <button class="md-image-toggle" type="button" aria-expanded="false">Показать</button></span>`
}

function renderVisualTag(type: string, specJson: string): string {
  return `<zipply-visual data-visual-type="${type}" data-spec="${escapeHtml(specJson)}"></zipply-visual>\n`
}

md.block.ruler.before('paragraph', 'raw_visual', (state, startLine, endLine, silent) => {
  const firstLine = state.getLines(startLine, startLine + 1, state.blkIndent, false).trim()
  if (!firstLine.startsWith('{') || !firstLine.includes('"type"')) return false
  const limit = Math.min(endLine, startLine + 40)
  for (let nextLine = startLine + 1; nextLine <= limit; nextLine++) {
    const candidate = state.getLines(startLine, nextLine, state.blkIndent, false).trim()
    const visual = parseChatVisual(candidate)
    if (visual) {
      if (silent) return true
      const token = state.push('raw_visual', '', 0)
      token.map = [startLine, nextLine]
      token.content = JSON.stringify(visual)
      token.meta = visual.type
      state.line = nextLine
      return true
    }
    if (nextLine < limit && state.isEmpty(nextLine)) break
  }
  return false
})

md.renderer.rules.raw_visual = (tokens, index) => {
  const token = tokens[index]
  return renderVisualTag(String(token.meta), token.content)
}

md.renderer.rules.fence = md.renderer.rules.code_block = (tokens, index, _options, env) => {
  const token = tokens[index]
  // The opening line can still be receiving the language name.
  if (token.type === 'fence' && token.map && token.map[0] === env.openLine) return ''
  let language = token.info.trim().split(/\s+/u, 1)[0].toLowerCase()
  const code = token.content.replace(/\n$/u, '')
  if (language === 'zipply-visual' || language === 'visual') {
    const end = (token.map?.[1] ?? 0) - 1
    const lastLine = env.sourceLines?.[end] ?? ''
    const close = /^(?:>\s*)*(`{3,}|~{3,})\s*$/u.exec(lastLine.trim())?.[1]
    if (close?.startsWith(token.markup) && env.openLine !== end) {
      const visual = parseChatVisual(code)
      if (visual) return renderVisualTag(visual.type, JSON.stringify(visual))
    } else if (env.streaming) {
      return ''
    }
    language = 'json'
  }
  const grammar = /^[\w+#-]+$/u.test(language) && hljs.getLanguage(language)
  const cache: MarkdownCodeCache | undefined = env.codeCache
  const firstLine = token.map?.[0]
  const cached = firstLine === undefined ? undefined : cache?.get(firstLine)
  let highlighted: string
  if (cached && cached.language === language && cached.code === code) {
    highlighted = cached.html
  } else if (grammar && code.length <= 20_000) {
    highlighted = hljs.highlight(code, { language, ignoreIllegals: true }).value
    if (cache && firstLine !== undefined && (cache.has(firstLine) || cache.size < 16)) {
      cache.set(firstLine, { language, code, html: highlighted })
    }
  } else {
    highlighted = escapeHtml(code)
  }
  const iconKey = languageAliases.get(language) ?? language
  const icon = resolveLanguageIconUrl(language)
  const headerIcon = icon
    ? `<img class="md-code-icon" src="${escapeHtml(icon)}" alt="" draggable="false">`
    : '<span class="md-code-icon pack-icon icon-code" aria-hidden="true"></span>'
  const label = escapeHtml(languageLabels.get(language) ?? languageLabels.get(iconKey) ?? language)
  const heading = language ? `<span class="md-code-language">${headerIcon}<span>${label}</span></span>` : ''
  const copy = '<button class="md-code-copy" type="button" title="Копировать код" aria-label="Копировать код"></button>'
  return `<div class="md-code-frame"><div class="md-code-header">${heading}${copy}</div><pre class="md-code-block zipply-scroll"><code>${highlighted}</code></pre></div>\n`
}

md.renderer.rules.table_open = () => '<div class="md-table-scroll zipply-scroll" role="region" aria-label="Таблица" tabindex="0"><table class="md-table">\n'
md.renderer.rules.table_close = () => '</table></div>\n'
md.renderer.rules.th_open = md.renderer.rules.td_open = (tokens, index, options, _env, renderer) => {
  const cell = tokens[index]
  const alignment = cell.attrGet('style')?.match(/^text-align:(left|center|right)$/u)?.[1]
  if (alignment) {
    cell.attrs = cell.attrs?.filter(([name]) => name !== 'style') ?? null
    cell.attrSet('data-align', alignment)
  }
  return renderer.renderToken(tokens, index, options)
}

// Preview only the inline content that is still receiving tokens.
md.core.ruler.at('inline', state => {
  const env = state.env
  if (state.tokens.some(token => token.type === 'fence' && /^(?:zipply-)?visual(?:\s|$)/iu.test(token.info.trim()))) {
    env.sourceLines = state.src.split('\n')
  }
  if (env.streaming && !state.src.endsWith('\n')) {
    const end = (env.sourceLines ?? state.src.split('\n')).length
    env.openLine = end - 1
    env.tail = state.tokens.findLast(token => token.type === 'inline' && token.map?.[1] === end)
  }

  for (const token of state.tokens) {
    if (token.type !== 'inline') continue
    env.preview = token === env.tail
    state.md.inline.parse(token.content, state.md, env, token.children ??= [])
  }
  env.preview = false
})

md.inline.ruler.after('link', 'unfinished_link', (state, silent) => {
  if (silent || state.src[state.pos] !== '[' || state.src[state.pos - 1] === '!') return false
  const source = state.src.slice(state.pos, state.posMax)
  const labelEnd = state.md.helpers.parseLinkLabel(state, state.pos, true)
  const afterLabel = labelEnd + 1
  const hasDestination = labelEnd > state.pos && state.src[afterLabel] === '('
  if (hasDestination) {
    let depth = 1
    for (let i = afterLabel + 1; i < state.posMax; i++) {
      const char = state.src[i]
      if (char === '\\') i++
      else if (char === '(') depth++
      else if (char === ')' && --depth === 0) return false
      else if (char === '\n') return false
    }
    state.push(state.env.preview ? 'pending_label' : 'literal_link', '', 0).content = state.env.preview
      ? state.src.slice(state.pos + 1, labelEnd)
      : source
  } else if (state.env.preview && /^\[[^\[\]\n]+\]?$/u.test(source)) {
    state.push('pending_label', '', 0).content = source.slice(1).replace(/\]$/u, '')
  } else {
    return false
  }
  state.pos = state.posMax
  return true
})

md.renderer.rules.pending_label = (tokens, index) => md.renderInline(tokens[index].content)
md.renderer.rules.literal_link = (tokens, index) => escapeHtml(tokens[index].content)

md.inline.ruler.before('backticks', 'unfinished_format', (state, silent) => {
  if (silent || !state.env.preview || !/[`*_~]/u.test(state.src[state.pos])) return false
  const rest = state.src.slice(state.pos, state.posMax)
  if (rest.includes('\n')) return false
  const marker = /^(?:`+|\*{1,3}|_{1,3}|~~)/u.exec(rest)?.[0]
  if (!marker) return false
  const char = marker[0]
  const body = rest.slice(marker.length)
  if (!body && (state.pos === 0 || /\s/u.test(state.src[state.pos - 1]))) {
    state.pos = state.posMax
    return true
  }
  if (!body.trim() || body.includes(marker)) return false
  if (char !== '`' && (!state.scanDelims(state.pos, char !== '_').can_open || /^\s/u.test(body))) return false

  const tag = char === '`' ? 'code' : char === '~' ? 's' : marker.length === 1 ? 'em' : 'strong'
  const token = state.push('pending_format', tag, 0)
  let end = body.length
  while (char !== '`' && marker.length > 1 && end > 0 && body[end - 1] === char) end--
  token.content = body.slice(0, end)
  token.markup = marker
  state.pos = state.posMax
  return true
})

md.renderer.rules.pending_format = (tokens, index) => {
  const { tag, content, markup } = tokens[index]
  if (tag === 'code') return `<code class="md-inline-code">${escapeHtml(content)}</code>`
  const body = md.renderInline(content)
  return markup.length === 3 ? `<strong><em>${body}</em></strong>` : `<${tag}>${body}</${tag}>`
}

md.core.ruler.after('linkify', 'pending_url', state => {
  if (state.env.activity) {
    for (const token of state.tokens) {
      if (token.type === 'inline' && token.children) {
        token.children = token.children.filter(child => child.markup !== 'linkify' ||
          (child.type !== 'link_open' && child.type !== 'link_close'))
      }
    }
  }
  const tail = state.env.tail as MarkdownIt.Token | undefined
  const children = tail?.children
  if (!children || /\s$/u.test(state.src)) return
  const [open, label, close] = children.slice(-3)
  if (open?.type === 'link_open' && close?.type === 'link_close' && close.markup === 'linkify' &&
      state.src.endsWith(label.content)) {
    children.splice(-3, 3, label)
  }
})

export function markdownHtmlToFragment(html: string, block = true): DocumentFragment {
  // MarkdownIt escapes the source with raw HTML disabled. The renderers only add fixed markup.
  const template = document.createElement('template')
  template.innerHTML = html
  const fragment = template.content
  if (block) {
    for (const node of [...fragment.childNodes]) {
      if (node instanceof Text && !node.data.trim()) node.remove()
    }
  }
  for (const link of fragment.querySelectorAll<HTMLAnchorElement>('.footnote-backref')) {
    link.ariaLabel = 'Вернуться к тексту'
    link.replaceChildren(controlIcon('revert'))
  }
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT)
  const emojiNodes: Text[] = []
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u.test(node.data) &&
        !node.parentElement?.closest('code, math')) {
      emojiNodes.push(node)
    }
  }
  for (const node of emojiNodes) node.replaceWith(renderAppleEmojiFragment(node.data))
  return fragment
}

function splitFrontmatter(text: string): { entries: Array<[string, string]>; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)
  if (!match) return null
  const lines = match[1].split(/\r?\n/u)
  const entries: Array<[string, string]> = []
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/u.exec(rawLine)
    if (kv) {
      const value = kv[2].trim().replace(/^(['"])(.*)\1$/u, '$2')
      entries.push([kv[1], value])
    } else if (/^\s+/u.test(rawLine) && entries.length > 0) {
      const prev = entries[entries.length - 1]
      prev[1] = prev[1] ? `${prev[1]} ${trimmed}` : trimmed
    } else {
      return null
    }
  }
  if (entries.length === 0) return null
  return { entries, body: text.slice(match[0].length) }
}

export function renderInlineMarkdown(text: string, streaming = false): DocumentFragment {
  return text
    ? markdownHtmlToFragment(md.renderInline(text, { activity: true, preview: streaming }), false)
    : document.createDocumentFragment()
}

function markdownSource(text: string, streaming: boolean): { body: string; frontmatter: string } {
  const fm = !streaming ? splitFrontmatter(text) : null
  const frontmatter = fm
    ? `<div class="md-frontmatter">${fm.entries
        .map(([k, v]) => `<span class="md-fm-item"><span class="md-fm-key">${escapeHtml(k)}</span><span class="md-fm-val">${escapeHtml(v)}</span></span>`)
        .join('')}</div>`
    : ''
  return { body: fm?.body ?? text, frontmatter }
}

export function renderMarkdown(
  text: string,
  streaming = false,
  docId = `message-${nextDocumentId++}`,
  codeCache?: MarkdownCodeCache
): DocumentFragment {
  const { body, frontmatter } = markdownSource(text, streaming)
  return markdownHtmlToFragment(`${frontmatter}${md.render(body, { streaming, docId, codeCache })}`)
}

export function renderMarkdownBlocks(text: string, streaming: boolean, docId: string, codeCache: MarkdownCodeCache): string[] {
  const { body, frontmatter } = markdownSource(text, streaming)
  const env = { streaming, docId, codeCache }
  const tokens = md.parse(body, env)
  const blocks = frontmatter ? [frontmatter] : []
  let start = 0
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (token.level !== 0 || token.nesting > 0) continue
    const html = md.renderer.render(tokens.slice(start, index + 1), md.options, env)
    if (html) blocks.push(html)
    start = index + 1
  }
  return blocks
}
