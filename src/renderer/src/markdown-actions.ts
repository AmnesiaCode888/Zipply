const copyTimers = new WeakMap<HTMLButtonElement, number>()

async function copyCode(button: HTMLButtonElement): Promise<void> {
  const code = button.closest('.md-code-frame')?.querySelector('pre code')?.textContent
  if (code === undefined) return

  let copied = false
  try {
    await navigator.clipboard.writeText(code)
    copied = true
  } catch {
    // Keep the code selectable if the clipboard is unavailable.
  }

  window.clearTimeout(copyTimers.get(button))
  button.dataset.copyState = copied ? 'copied' : 'error'
  button.title = copied ? 'Скопировано' : 'Не удалось скопировать'
  button.ariaLabel = button.title
  copyTimers.set(button, window.setTimeout(() => {
    delete button.dataset.copyState
    button.title = 'Копировать код'
    button.ariaLabel = button.title
    copyTimers.delete(button)
  }, 1800))
}

function toggleImage(button: HTMLButtonElement): void {
  const preview = button.closest('.md-image-preview')
  const link = preview?.querySelector<HTMLAnchorElement>('a')
  if (!preview || !link) return

  let image = preview.querySelector('img')
  const expanded = button.ariaExpanded !== 'true'
  button.ariaExpanded = String(expanded)
  button.textContent = expanded ? 'Скрыть' : 'Показать'
  if (!image) {
    image = document.createElement('img')
    image.className = 'md-image-content'
    image.alt = link.textContent ?? ''
    image.referrerPolicy = 'no-referrer'
    image.decoding = 'async'
    const currentImage = image
    image.addEventListener('load', () => {
      currentImage.hidden = button.ariaExpanded !== 'true'
    }, { once: true })
    image.addEventListener('error', () => {
      currentImage.remove()
      button.ariaExpanded = 'false'
      button.textContent = 'Повторить'
    }, { once: true })
    image.src = link.href
    preview.append(image)
  }
  image.hidden = !expanded || !image.naturalWidth
}

function revealSpoiler(button: HTMLButtonElement): void {
  const spoiler = button.closest<HTMLElement>('.md-spoiler')
  const content = spoiler?.querySelector<HTMLElement>(':scope > .md-spoiler-content')
  if (!spoiler || !content || spoiler.hasAttribute('data-revealed')) return

  spoiler.setAttribute('data-revealed', '')
  button.ariaExpanded = 'true'
  content.inert = false
  content.focus({ preventScroll: true })
  if (spoiler.closest('.ws-markdown-preview')) return
  window.setTimeout(() => {
    const restoreFocus = content.contains(document.activeElement)
    spoiler.removeAttribute('data-revealed')
    button.ariaExpanded = 'false'
    content.inert = true
    if (restoreFocus) button.focus({ preventScroll: true })
  }, 10_000)
}

function scrollToFragment(link: HTMLAnchorElement, event: MouseEvent): void {
  const href = link.getAttribute('href')
  if (!href?.startsWith('#') || href.length < 2) return
  event.preventDefault()
  let rawId = href.slice(1)
  try {
    rawId = decodeURIComponent(rawId)
  } catch {
    // Use the undecoded fragment if malformed.
  }
  const scope = link.closest('.ws-markdown-preview, .chat-reply-copy') ?? document
  const selector = `[id="${CSS.escape(rawId)}"]`
  const target = scope.querySelector<HTMLElement>(selector) ?? document.getElementById(rawId)
  target?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
}

export function handleMarkdownClick(event: MouseEvent): void {
  if (!(event.target instanceof Element)) return
  const anchor = event.target.closest<HTMLAnchorElement>('a[href^="#"]')
  if (anchor) {
    scrollToFragment(anchor, event)
    return
  }
  const button = event.target.closest<HTMLButtonElement>('.md-code-copy, .md-image-toggle, .md-spoiler-toggle')
  if (!button) return

  if (button.classList.contains('md-code-copy')) void copyCode(button)
  else if (button.classList.contains('md-image-toggle')) toggleImage(button)
  else revealSpoiler(button)
}
