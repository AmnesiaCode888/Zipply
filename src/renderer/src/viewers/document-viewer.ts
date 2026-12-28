import { controlIcon } from '../control-icon'
import type {
  DocumentHeading,
  EmbeddedMediaAsset,
  WorkspaceFilePreview
} from '../../../shared/workspaceFiles'

type DocxPreviewData = Extract<WorkspaceFilePreview, { kind: 'docx' }>
type PptxPreviewData = Extract<WorkspaceFilePreview, { kind: 'pptx' }>

const BLOCKED_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'meta',
  'link',
  'base',
  'svg',
  'math'
])

function toBlobUrl(asset: EmbeddedMediaAsset, objectUrls: string[]): string {
  const copy = new Uint8Array(asset.bytes.byteLength)
  copy.set(asset.bytes)
  const url = URL.createObjectURL(new Blob([copy.buffer], { type: asset.mime || 'application/octet-stream' }))
  objectUrls.push(url)
  return url
}

function buildImageUrlMap(images: EmbeddedMediaAsset[], objectUrls: string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const img of images) {
    if (!img.id) continue
    map.set(img.id, toBlobUrl(img, objectUrls))
  }
  return map
}

function isSafeLinkHref(raw: string): boolean {
  if (raw.startsWith('#')) return raw.length > 1 && !/\s/u.test(raw)
  try {
    const { protocol } = new URL(raw)
    return protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:'
  } catch {
    return false
  }
}

function isSafeImageSrc(raw: string): boolean {
  if (raw.startsWith('blob:')) return true
  try {
    const { protocol } = new URL(raw)
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

function sanitizeDocumentBody(
  html: string,
  imageMap: Map<string, string>,
  headings: DocumentHeading[]
): DocumentFragment {
  const fragment = document.createDocumentFragment()
  if (!html.trim()) return fragment

  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const body = parsed.body
  const headingQueue = [...headings]
  let headingCursor = 0

  const walk = (root: Element): void => {
    const children = Array.from(root.children)
    for (const el of children) {
      const tag = el.tagName.toLowerCase()
      if (BLOCKED_TAGS.has(tag)) {
        el.remove()
        continue
      }

      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase()
        if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
          el.removeAttribute(attr.name)
        }
      }

      if (tag === 'img') {
        const rawSrc = el.getAttribute('src')?.trim() ?? ''
        if (rawSrc.startsWith('zipply-embedded://')) {
          const id = rawSrc.slice('zipply-embedded://'.length)
          const resolved = imageMap.get(id)
          if (resolved) {
            el.setAttribute('src', resolved)
          } else {
            el.remove()
            continue
          }
        } else if (!isSafeImageSrc(rawSrc)) {
          el.remove()
          continue
        }
        el.setAttribute('loading', 'lazy')
        el.setAttribute('decoding', 'async')
      } else if (tag === 'a') {
        const href = el.getAttribute('href')?.trim() ?? ''
        if (!isSafeLinkHref(href)) {
          el.removeAttribute('href')
        } else if (!href.startsWith('#')) {
          el.setAttribute('target', '_blank')
          el.setAttribute('rel', 'noopener noreferrer')
        }
      } else if (/^h[1-6]$/u.test(tag)) {
        const existingId = el.getAttribute('data-doc-heading-id') || el.id
        if (existingId) {
          el.setAttribute('data-doc-heading-id', existingId)
          if (!el.id) el.id = existingId
        } else if (headingCursor < headingQueue.length) {
          const nextHeading = headingQueue[headingCursor++]
          el.setAttribute('data-doc-heading-id', nextHeading.id)
          el.id = nextHeading.id
        }
      }

      walk(el)

      if (tag === 'table') {
        el.classList.add('md-table')
        const wrapper = parsed.createElement('div')
        wrapper.className = 'md-table-scroll zipply-scroll'
        el.replaceWith(wrapper)
        wrapper.append(el)
      }
    }
  }

  walk(body)
  for (const child of Array.from(body.childNodes)) {
    fragment.append(document.importNode(child, true))
  }
  return fragment
}

function createCopyButton(getText: () => string, label = 'Копировать текст'): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'ws-btn ws-btn-ghost ws-doc-copy-btn'
  btn.textContent = label
  let timer: number | null = null
  btn.addEventListener('click', () => {
    void navigator.clipboard
      .writeText(getText())
      .then(() => {
        btn.textContent = 'Скопировано'
      })
      .catch(() => {
        btn.textContent = 'Ошибка'
      })
      .finally(() => {
        if (timer !== null) window.clearTimeout(timer)
        timer = window.setTimeout(() => {
          btn.textContent = label
          timer = null
        }, 1800)
      })
  })
  return btn
}

/**
 * Renders DOCX / ODT / RTF / DOC previews with Document/Text toggle, outline TOC, stats, and safe embedded media.
 */
export function renderWorkspaceDocumentViewer(
  body: HTMLElement,
  opts: {
    data: DocxPreviewData
    objectUrls: string[]
    onOpenExternal?: () => void
  }
): void {
  const { data, objectUrls, onOpenExternal } = opts
  const imageMap = buildImageUrlMap(data.images, objectUrls)

  const root = document.createElement('div')
  root.className = 'ws-doc-viewer'

  const bar = document.createElement('div')
  bar.className = 'ws-doc-bar'

  const segmented = document.createElement('div')
  segmented.className = 'ws-segmented'
  segmented.role = 'group'
  segmented.ariaLabel = 'Режим просмотра документа'

  const docModeBtn = document.createElement('button')
  docModeBtn.type = 'button'
  docModeBtn.className = 'ws-segmented-btn'
  docModeBtn.textContent = 'Документ'
  docModeBtn.ariaPressed = 'true'

  const textModeBtn = document.createElement('button')
  textModeBtn.type = 'button'
  textModeBtn.className = 'ws-segmented-btn'
  textModeBtn.textContent = 'Текст'
  textModeBtn.ariaPressed = 'false'

  segmented.append(docModeBtn, textModeBtn)

  const stats = document.createElement('span')
  stats.className = 'ws-doc-stats'
  stats.textContent = `${data.stats.words} слов · ${data.stats.paragraphs} абз.`

  bar.append(segmented, stats)

  const page = document.createElement('article')
  page.className = 'ws-doc-page'
  const sanitizedFragment = sanitizeDocumentBody(data.html, imageMap, data.headings)
  if (sanitizedFragment.childNodes.length > 0) {
    page.append(sanitizedFragment)
  } else if (data.plainText.trim()) {
    const fallbackP = document.createElement('p')
    fallbackP.className = 'ws-doc-empty-fallback'
    fallbackP.textContent = data.plainText
    page.append(fallbackP)
  } else {
    const empty = document.createElement('div')
    empty.className = 'ws-viewer-empty'
    empty.textContent = 'Документ не содержит отображаемого текста'
    page.append(empty)
  }

  let tocWrap: HTMLDivElement | null = null
  if (data.headings.length >= 2) {
    tocWrap = document.createElement('div')
    tocWrap.className = 'ws-doc-toc-wrap'

    const tocBtn = document.createElement('button')
    tocBtn.type = 'button'
    tocBtn.className = 'ws-btn ws-btn-ghost ws-doc-toc-btn'
    tocBtn.textContent = 'Содержание'
    tocBtn.ariaExpanded = 'false'

    const drawer = document.createElement('div')
    drawer.className = 'ws-doc-toc-drawer zipply-scroll'
    drawer.hidden = true

    const closeDrawer = (): void => {
      drawer.hidden = true
      tocBtn.ariaExpanded = 'false'
    }

    for (const heading of data.headings) {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'ws-doc-toc-item'
      const clampedLevel = Math.max(1, Math.min(6, heading.level || 1))
      item.dataset.level = String(clampedLevel)
      item.textContent = heading.text
      item.title = heading.text
      item.addEventListener('click', () => {
        if (docModeBtn.ariaPressed !== 'true') {
          setMode('doc')
        }
        const escaped = CSS.escape(heading.id)
        const target =
          page.querySelector<HTMLElement>(`[data-doc-heading-id="${escaped}"]`) ??
          page.querySelector<HTMLElement>(`#${escaped}`)
        target?.scrollIntoView({
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          block: 'start'
        })
        closeDrawer()
      })
      drawer.append(item)
    }

    tocBtn.addEventListener('click', event => {
      event.stopPropagation()
      const next = drawer.hidden
      drawer.hidden = !next
      tocBtn.ariaExpanded = String(next)
    })

    root.addEventListener('click', event => {
      if (!drawer.hidden && event.target instanceof Node && !tocWrap?.contains(event.target)) {
        closeDrawer()
      }
    })

    tocWrap.append(tocBtn, drawer)
    bar.append(tocWrap)
  }

  const docSearchWrap = document.createElement('div')
  docSearchWrap.className = 'ws-doc-search'
  const docSearchInput = document.createElement('input')
  docSearchInput.type = 'search'
  docSearchInput.className = 'ws-sql-input ws-doc-search-input'
  docSearchInput.placeholder = 'Поиск в документе…'
  docSearchInput.ariaLabel = 'Поиск в документе'
  docSearchInput.spellcheck = false
  const docSearchMeta = document.createElement('span')
  docSearchMeta.className = 'ws-sql-meta'
  const docSearchNext = document.createElement('button')
  docSearchNext.type = 'button'
  docSearchNext.className = 'ws-icon-btn ws-sql-page-btn'
  docSearchNext.title = 'Следующее совпадение'
  docSearchNext.ariaLabel = docSearchNext.title
  docSearchNext.append(controlIcon('chevron-right'))
  docSearchNext.hidden = true
  docSearchWrap.append(docSearchInput, docSearchMeta, docSearchNext)

  const copyBtn = createCopyButton(() => data.plainText)
  bar.append(docSearchWrap, copyBtn)
  root.append(bar)

  if (data.warning) {
    const notice = document.createElement('div')
    notice.className = 'ws-viewer-notice'
    const textSpan = document.createElement('span')
    textSpan.className = 'ws-viewer-notice-text'
    textSpan.textContent = data.warning
    notice.append(textSpan)
    if (onOpenExternal) {
      const extBtn = document.createElement('button')
      extBtn.type = 'button'
      extBtn.className = 'ws-btn ws-btn-subtle'
      extBtn.textContent = 'Открыть в программе ОС'
      extBtn.addEventListener('click', onOpenExternal)
      notice.append(extBtn)
    }
    root.append(notice)
  }

  const scroll = document.createElement('div')
  scroll.className = 'ws-doc-scroll zipply-scroll'

  const plainPre = document.createElement('pre')
  plainPre.className = 'ws-doc-plain'
  plainPre.textContent = data.plainText
  plainPre.hidden = true

  scroll.append(page, plainPre)
  root.append(scroll)
  body.replaceChildren(root)

  const setMode = (mode: 'doc' | 'text'): void => {
    const isDoc = mode === 'doc'
    docModeBtn.ariaPressed = String(isDoc)
    textModeBtn.ariaPressed = String(!isDoc)
    page.hidden = !isDoc
    plainPre.hidden = isDoc
    if (tocWrap) tocWrap.hidden = !isDoc
  }

  docModeBtn.addEventListener('click', () => setMode('doc'))
  textModeBtn.addEventListener('click', () => setMode('text'))

  let docMatchEls: HTMLElement[] = []
  let docMatchCursor = -1
  const clearDocHighlights = (): void => {
    for (const el of docMatchEls) el.classList.remove('ws-doc-match-hl')
    docMatchEls = []
    docMatchCursor = -1
  }
  const jumpDocMatch = (delta: number): void => {
    if (docMatchEls.length === 0) return
    docMatchCursor = (docMatchCursor + delta + docMatchEls.length) % docMatchEls.length
    const target = docMatchEls[docMatchCursor]
    docSearchMeta.textContent = `${docMatchCursor + 1}/${docMatchEls.length}`
    target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' })
  }
  const runDocSearch = (): void => {
    clearDocHighlights()
    const q = docSearchInput.value.trim().toLowerCase()
    if (!q) {
      docSearchMeta.textContent = ''
      docSearchNext.hidden = true
      return
    }
    if (docModeBtn.ariaPressed !== 'true') setMode('doc')
    const blocks = Array.from(page.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6,p,li,td,th,blockquote,pre'))
    docMatchEls = blocks.filter(el => (el.textContent || '').toLowerCase().includes(q))
    for (const el of docMatchEls) el.classList.add('ws-doc-match-hl')
    docSearchNext.hidden = docMatchEls.length <= 1
    if (docMatchEls.length === 0) {
      docSearchMeta.textContent = '0/0'
      return
    }
    jumpDocMatch(1)
  }
  docSearchInput.addEventListener('input', runDocSearch)
  docSearchInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault()
      jumpDocMatch(e.shiftKey ? -1 : 1)
    }
  })
  docSearchNext.addEventListener('click', () => jumpDocMatch(1))
}

/**
 * Renders PPTX presentations as a vertical slide deck with quick navigation, tables, images, and speaker notes.
 */
export function renderWorkspacePptxViewer(
  body: HTMLElement,
  opts: {
    data: PptxPreviewData
    objectUrls: string[]
  }
): void {
  const { data, objectUrls } = opts
  const imageMap = buildImageUrlMap(data.images, objectUrls)
  const slides = data.slides

  const root = document.createElement('div')
  root.className = 'ws-pptx-viewer'

  const bar = document.createElement('div')
  bar.className = 'ws-pptx-bar'

  const navGroup = document.createElement('div')
  navGroup.className = 'ws-pptx-nav'

  const prevBtn = document.createElement('button')
  prevBtn.type = 'button'
  prevBtn.className = 'ws-icon-btn ws-sql-page-btn'
  prevBtn.append(controlIcon('chevron-left'))
  prevBtn.title = 'Предыдущий слайд'
  prevBtn.ariaLabel = 'Предыдущий слайд'

  const counter = document.createElement('span')
  counter.className = 'ws-pptx-counter'

  const nextBtn = document.createElement('button')
  nextBtn.type = 'button'
  nextBtn.className = 'ws-icon-btn ws-sql-page-btn'
  nextBtn.append(controlIcon('chevron-right'))
  nextBtn.title = 'Следующий слайд'
  nextBtn.ariaLabel = 'Следующий слайд'

  navGroup.append(prevBtn, counter, nextBtn)

  const chipsWrap = document.createElement('div')
  chipsWrap.className = 'ws-pptx-chips zipply-scroll'

  bar.append(navGroup, chipsWrap)
  root.append(bar)

  const deck = document.createElement('div')
  deck.className = 'ws-pptx-deck zipply-scroll'

  if (slides.length === 0) {
    counter.textContent = 'Нет слайдов'
    prevBtn.disabled = true
    nextBtn.disabled = true
    const empty = document.createElement('div')
    empty.className = 'ws-viewer-empty'
    empty.textContent = 'В презентации не найдено слайдов'
    deck.append(empty)
    root.append(deck)
    body.replaceChildren(root)
    return
  }

  let activeIdx = 0
  const chipButtons: HTMLButtonElement[] = []
  const slideCards: HTMLElement[] = []

  const updateActiveSlide = (idx: number): void => {
    activeIdx = Math.max(0, Math.min(slides.length - 1, idx))
    counter.textContent = `Слайд ${activeIdx + 1} из ${slides.length}`
    prevBtn.disabled = activeIdx === 0
    nextBtn.disabled = activeIdx === slides.length - 1
    chipButtons.forEach((btn, i) => {
      if (i === activeIdx) btn.setAttribute('aria-current', 'true')
      else btn.removeAttribute('aria-current')
    })
  }

  const goToSlide = (idx: number): void => {
    const clamped = Math.max(0, Math.min(slides.length - 1, idx))
    updateActiveSlide(clamped)
    slideCards[clamped]?.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'start'
    })
  }

  for (let i = 0; i < slides.length; i++) {
    const slide = slides[i]

    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'ws-pptx-chip'
    chip.textContent = String(i + 1)
    chip.title = slide.title ? `Слайд ${i + 1}: ${slide.title}` : `Слайд ${i + 1}`
    chip.addEventListener('click', () => goToSlide(i))
    chipsWrap.append(chip)
    chipButtons.push(chip)

    const card = document.createElement('section')
    card.className = 'ws-pptx-slide'
    card.dataset.slideIndex = String(i)

    const header = document.createElement('header')
    header.className = 'ws-pptx-slide-header'
    const numBadge = document.createElement('span')
    numBadge.className = 'ws-pptx-slide-num'
    numBadge.textContent = `Слайд ${i + 1}`
    header.append(numBadge)
    if (slide.title.trim()) {
      const titleEl = document.createElement('h2')
      titleEl.className = 'ws-pptx-slide-title'
      titleEl.textContent = slide.title
      header.append(titleEl)
    }
    card.append(header)

    if (slide.texts.length > 0) {
      const list = document.createElement('ul')
      list.className = 'ws-pptx-bullets'
      for (const line of slide.texts) {
        if (!line.trim()) continue
        const li = document.createElement('li')
        li.textContent = line
        list.append(li)
      }
      if (list.childElementCount > 0) card.append(list)
    }

    for (const tableData of slide.tables) {
      if (tableData.length === 0) continue
      const tableWrap = document.createElement('div')
      tableWrap.className = 'md-table-scroll zipply-scroll'
      const table = document.createElement('table')
      table.className = 'md-table'

      if (tableData.length > 1) {
        const thead = document.createElement('thead')
        const tr = document.createElement('tr')
        for (const cell of tableData[0]) {
          const th = document.createElement('th')
          th.textContent = cell
          tr.append(th)
        }
        thead.append(tr)
        table.append(thead)
      }

      const tbody = document.createElement('tbody')
      const startRow = tableData.length > 1 ? 1 : 0
      for (let r = startRow; r < tableData.length; r++) {
        const tr = document.createElement('tr')
        for (const cell of tableData[r]) {
          const td = document.createElement('td')
          td.textContent = cell
          tr.append(td)
        }
        tbody.append(tr)
      }
      table.append(tbody)
      tableWrap.append(table)
      card.append(tableWrap)
    }

    if (slide.imageIds.length > 0) {
      const imagesGrid = document.createElement('div')
      imagesGrid.className = 'ws-pptx-images'
      for (const imageId of slide.imageIds) {
        const url = imageMap.get(imageId)
        if (!url) continue
        const img = document.createElement('img')
        img.className = 'ws-pptx-img'
        img.src = url
        img.alt = slide.title || `Изображение слайда ${i + 1}`
        img.loading = 'lazy'
        img.decoding = 'async'
        imagesGrid.append(img)
      }
      if (imagesGrid.childElementCount > 0) card.append(imagesGrid)
    }

    if (slide.notes.trim()) {
      const details = document.createElement('details')
      details.className = 'ws-pptx-notes'
      const summary = document.createElement('summary')
      summary.append(controlIcon('chevron'), 'Заметки докладчика')
      const notesBody = document.createElement('div')
      notesBody.className = 'ws-pptx-notes-body'
      notesBody.textContent = slide.notes
      details.append(summary, notesBody)
      card.append(details)
    }

    deck.append(card)
    slideCards.push(card)
  }

  prevBtn.addEventListener('click', () => goToSlide(activeIdx - 1))
  nextBtn.addEventListener('click', () => goToSlide(activeIdx + 1))

  deck.addEventListener('scroll', () => {
    const deckTop = deck.getBoundingClientRect().top
    let bestIdx = activeIdx
    let bestDist = Infinity
    for (let i = 0; i < slideCards.length; i++) {
      const dist = Math.abs(slideCards[i].getBoundingClientRect().top - deckTop - 16)
      if (dist < bestDist) {
        bestDist = dist
        bestIdx = i
      }
    }
    if (bestIdx !== activeIdx) updateActiveSlide(bestIdx)
  })

  updateActiveSlide(0)
  root.append(deck)
  body.replaceChildren(root)
}
