import type MarkdownIt from 'markdown-it'
import './spoiler-particles'

const spoilerOpen = /^<details(?:\s+(open)(?:=(?:"[^"]*"|'[^']*'|[^\s>]*))?)?>(?:\s*<summary>(.*?)<\/summary>)?\s*$/iu
const spoilerClose = /^<\/details>\s*$/iu

export function markdownExtras(md: MarkdownIt): void {
  md.block.ruler.before('paragraph', 'spoiler', (state, start, end, silent) => {
    if (state.sCount[start] - state.blkIndent >= 4) return false
    const line = (index: number): string =>
      state.src.slice(state.bMarks[index] + state.tShift[index], state.eMarks[index])
    const opening = spoilerOpen.exec(line(start))
    if (!opening) return false
    if (silent) return true

    const initiallyOpen = Boolean(opening[1])
    let bodyStart = start + 1
    let summary = opening[2]
    if (summary === undefined && bodyStart < end) {
      const match = /^<summary>(.*?)<\/summary>\s*$/iu.exec(line(bodyStart))
      if (match) {
        summary = match[1]
        bodyStart++
      }
    }

    let depth = 1
    let codeFence: string | undefined
    let closing = bodyStart
    for (; closing < end; closing++) {
      if (state.sCount[closing] < state.blkIndent && !state.isEmpty(closing)) break
      const text = line(closing)
      const fence = /^(?:`{3,}|~{3,})/u.exec(text)?.[0]
      if (codeFence) {
        if (fence && fence[0] === codeFence[0] && fence.length >= codeFence.length && text.trim() === fence) {
          codeFence = undefined
        }
      } else if (fence) {
        codeFence = fence
      } else if (spoilerOpen.test(text)) {
        depth++
      } else if (spoilerClose.test(text) && --depth === 0) {
        break
      }
    }
    const details = state.push('spoiler_open', 'div', 1)
    details.attrSet('class', 'md-spoiler')
    if (initiallyOpen) details.attrSet('data-revealed', '')
    const trigger = state.push('spoiler_summary_open', 'button', 1)
    trigger.attrSet('class', 'md-spoiler-toggle')
    trigger.attrSet('type', 'button')
    trigger.attrSet('aria-expanded', initiallyOpen ? 'true' : 'false')
    state.push('spoiler_label_open', 'span', 1).attrSet('class', 'md-spoiler-label')
    const title = state.push('text', '', 0)
    title.content = summary?.trim() || 'Подробнее'
    state.push('spoiler_label_close', 'span', -1)
    state.push('spoiler_summary_close', 'button', -1)
    state.push('spoiler_particles_open', 'zipply-spoiler-particles', 1).attrSet('aria-hidden', 'true')
    state.push('spoiler_particles_close', 'zipply-spoiler-particles', -1)
    const content = state.push('spoiler_content_open', 'div', 1)
    content.attrSet('class', 'md-spoiler-content')
    if (!initiallyOpen) content.attrSet('inert', '')
    content.attrSet('tabindex', '-1')

    const originalLineMax = state.lineMax
    state.lineMax = closing
    state.md.block.tokenize(state, bodyStart, closing)
    state.lineMax = originalLineMax
    state.push('spoiler_content_close', 'div', -1)
    state.push('spoiler_close', 'div', -1)
    state.line = depth === 0 ? closing + 1 : closing
    return true
  }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] })

  // Use only fixed, paired tags. Attributes (except plain-text abbr title) stay escaped.
  md.inline.ruler.before('autolink', 'basic_html_formatting', (state, silent) => {
    if (state.src[state.pos] !== '<') return false
    const source = state.src.slice(state.pos, state.posMax)
    const opening = /^<(?:(mark|sub|sup|u|kbd|ins|del|small)|(abbr)(?:\s+title=(?:"([^"<>]*)"|'([^'<>]*)'))?)>/iu.exec(source)
    if (!opening) return false

    const tag = (opening[1] ?? opening[2]).toLowerCase()
    const abbrTitle = opening[3] ?? opening[4]
    const endTag = `</${tag}>`
    const close = source.toLowerCase().indexOf(endTag, opening[0].length)
    if (close === -1) return false
    const end = state.pos + close
    if (!silent) {
      const originalMax = state.posMax
      const token = state.push('basic_html_open', tag, 1)
      if (tag === 'abbr' && abbrTitle) token.attrSet('title', abbrTitle)
      state.pos += opening[0].length
      state.posMax = end
      state.md.inline.tokenize(state)
      state.posMax = originalMax
      state.push('basic_html_close', tag, -1)
    }
    state.pos = end + endTag.length
    return true
  })

  // Support ==highlight==, ~sub~, and ^sup^ inline extensions safely.
  md.inline.ruler.after('escape', 'inline_extended_syntax', (state, silent) => {
    const start = state.pos
    const src = state.src
    const ch = src[start]
    if (ch !== '=' && ch !== '~' && ch !== '^') return false

    let markerLen = 1
    let tag: 'mark' | 'sub' | 'sup' = ch === '~' ? 'sub' : 'sup'
    if (ch === '=') {
      if (src[start + 1] !== '=' || src[start + 2] === '=') return false
      markerLen = 2
      tag = 'mark'
    } else if (ch === '~') {
      // Leave ~~strikethrough~~ and trailing ~ intact.
      if (src[start + 1] === '~' || (start > 0 && src[start - 1] === '~')) return false
    } else if (src[start + 1] === '^') {
      return false
    }

    const contentStart = start + markerLen
    if (contentStart >= state.posMax || /\s/u.test(src[contentStart])) return false

    const marker = ch.repeat(markerLen)
    let searchFrom = contentStart
    let close = -1
    while (searchFrom < state.posMax) {
      const candidate = src.indexOf(marker, searchFrom)
      if (candidate === -1 || candidate >= state.posMax) return false
      if (candidate > contentStart && src[candidate - 1] === '\\') {
        searchFrom = candidate + markerLen
        continue
      }
      if (markerLen === 1 && src[candidate + 1] === ch) {
        searchFrom = candidate + 2
        continue
      }
      if (!/\s/u.test(src[candidate - 1])) {
        const inner = src.slice(contentStart, candidate)
        // Subscript (~sub~) and superscript (^sup^) must stay compact inline tokens without spaces or broken markup.
        if (markerLen === 1 && (/[\s*`[\]$]/u.test(inner) || inner.length > 24)) {
          return false
        }
        close = candidate
        break
      }
      searchFrom = candidate + markerLen
    }
    if (close === -1) return false

    if (!silent) {
      const originalMax = state.posMax
      state.push('basic_html_open', tag, 1)
      state.pos = contentStart
      state.posMax = close
      state.md.inline.tokenize(state)
      state.posMax = originalMax
      state.push('basic_html_close', tag, -1)
    }
    state.pos = close + markerLen
    return true
  })
}
