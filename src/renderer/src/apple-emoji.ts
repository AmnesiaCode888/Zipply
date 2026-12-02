import { APPLE_EMOJI_ALIASES, APPLE_EMOJI_EXACT } from './apple-emoji-map'

const EMOJI_REGEX = /(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|(?:\p{Extended_Pictographic}|[\u2600-\u27BF])(?:\uFE0F|\u{1F3FB}|\u{1F3FC}|\u{1F3FD}|\u{1F3FE}|\u{1F3FF})?(?:\u200D(?:\p{Extended_Pictographic}|[\u2600-\u27BF])(?:\uFE0F|\u{1F3FB}|\u{1F3FC}|\u{1F3FD}|\u{1F3FE}|\u{1F3FF})?)*)/gu

export function emojiToUnified(emoji: string): string {
  const codepoints: string[] = []
  for (const char of emoji) {
    const cp = char.codePointAt(0)
    if (cp !== undefined) codepoints.push(cp.toString(16))
  }
  return codepoints.join('-')
}

export function resolveAppleEmojiId(emoji: string): string | null {
  const unified = emojiToUnified(emoji)
  if (APPLE_EMOJI_EXACT.has(unified)) return unified
  const aliased = APPLE_EMOJI_ALIASES[unified]
  if (aliased) return aliased
  if (unified.includes('-fe0f')) {
    const stripped = unified.replace(/-fe0f/g, '')
    if (APPLE_EMOJI_EXACT.has(stripped)) return stripped
    const strippedAlias = APPLE_EMOJI_ALIASES[stripped]
    if (strippedAlias) return strippedAlias
  }
  return null
}

export function createAppleEmojiNode(emoji: string): Node {
  const id = resolveAppleEmojiId(emoji)
  if (!id) return document.createTextNode(emoji)

  const img = document.createElement('img')
  img.className = 'apple-emoji'
  img.alt = emoji
  img.draggable = false
  img.src = `./emoji/apple/${id}.png`
  img.addEventListener('error', () => {
    img.replaceWith(document.createTextNode(emoji))
  })
  return img
}

export function appendTextWithAppleEmoji(target: Node, text: string): void {
  EMOJI_REGEX.lastIndex = 0
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = EMOJI_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      target.appendChild(document.createTextNode(text.slice(lastIndex, match.index)))
    }
    target.appendChild(createAppleEmojiNode(match[0]))
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) {
    target.appendChild(document.createTextNode(text.slice(lastIndex)))
  }
}

export function renderAppleEmojiFragment(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment()
  appendTextWithAppleEmoji(fragment, text)
  return fragment
}
