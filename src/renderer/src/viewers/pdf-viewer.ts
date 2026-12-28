import { controlIcon, selectWithIcon } from '../control-icon'
import * as pdfjsLib from 'pdfjs-dist'
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  RenderTask
} from 'pdfjs-dist'
import type { TextLayer } from 'pdfjs-dist'
import { formatByteSize } from '../services/workspaceContext'

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).href

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5]

interface PageSlot {
  pageNumber: number
  el: HTMLDivElement
  canvasWrap: HTMLDivElement
  renderedScale: number | null
  rendering: boolean
  renderTask: RenderTask | null
  textLayer: TextLayer | null
  renderToken: number
  baseWidth: number
  baseHeight: number
}

export function renderWorkspacePdfViewer(
  body: HTMLElement,
  opts: {
    bytes: Uint8Array
    size: number
    fallbackText?: string
    isDestroyed: () => boolean
  }
): { destroy: () => void } {
  let destroyed = false
  let pdfDoc: PDFDocumentProxy | null = null
  let loadingTask: PDFDocumentLoadingTask | null = null
  let intersectionObserver: IntersectionObserver | null = null
  let resizeObserver: ResizeObserver | null = null
  let resizeTimer: number | null = null

  let zoomMode: 'fit' | number = 'fit'
  let currentPage = 1
  let totalPages = 0
  let extractedPageTexts: string[] | null = null
  let textExtractionPromise: Promise<string[]> | null = null
  let searchMatches: number[] = []
  let searchMatchCursor = -1
  let searchSeq = 0
  let searchTimer: number | null = null
  let copyTimer: number | null = null

  const slots: PageSlot[] = []

  const root = document.createElement('div')
  root.className = 'ws-pdf-viewer'
  root.tabIndex = -1

  const toolbar = document.createElement('div')
  toolbar.className = 'ws-pdf-toolbar'

  const navGroup = document.createElement('div')
  navGroup.className = 'ws-pdf-group'
  const prevBtn = document.createElement('button')
  prevBtn.type = 'button'
  prevBtn.className = 'ws-icon-btn ws-sql-page-btn'
  prevBtn.title = 'Предыдущая страница'
  prevBtn.ariaLabel = 'Предыдущая страница'
  prevBtn.append(controlIcon('chevron-left'))
  const pageInput = document.createElement('input')
  pageInput.type = 'number'
  pageInput.min = '1'
  pageInput.value = '1'
  pageInput.className = 'ws-pdf-page-input'
  pageInput.ariaLabel = 'Номер страницы'
  const pageTotalSpan = document.createElement('span')
  pageTotalSpan.className = 'ws-sql-meta'
  pageTotalSpan.textContent = '/ —'
  const nextBtn = document.createElement('button')
  nextBtn.type = 'button'
  nextBtn.className = 'ws-icon-btn ws-sql-page-btn'
  nextBtn.title = 'Следующая страница'
  nextBtn.ariaLabel = 'Следующая страница'
  nextBtn.append(controlIcon('chevron-right'))
  navGroup.append(prevBtn, pageInput, pageTotalSpan, nextBtn)

  const zoomGroup = document.createElement('div')
  zoomGroup.className = 'ws-pdf-group'
  const zoomOutBtn = document.createElement('button')
  zoomOutBtn.type = 'button'
  zoomOutBtn.className = 'ws-icon-btn ws-sql-page-btn'
  zoomOutBtn.title = 'Уменьшить'
  zoomOutBtn.ariaLabel = 'Уменьшить масштаб'
  zoomOutBtn.append(controlIcon('minus'))
  const zoomResetBtn = document.createElement('button')
  zoomResetBtn.type = 'button'
  zoomResetBtn.className = 'ws-btn ws-btn-subtle ws-pdf-zoom-btn'
  zoomResetBtn.title = 'Подогнать по ширине'
  zoomResetBtn.textContent = 'По ширине'
  const zoomInBtn = document.createElement('button')
  zoomInBtn.type = 'button'
  zoomInBtn.className = 'ws-icon-btn ws-sql-page-btn'
  zoomInBtn.title = 'Увеличить'
  zoomInBtn.ariaLabel = 'Увеличить масштаб'
  zoomInBtn.append(controlIcon('add'))
  zoomGroup.append(zoomOutBtn, zoomResetBtn, zoomInBtn)

  const searchGroup = document.createElement('div')
  searchGroup.className = 'ws-pdf-group ws-pdf-search-group'
  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'ws-sql-input ws-pdf-search-input'
  searchInput.placeholder = 'Поиск в PDF…'
  searchInput.ariaLabel = 'Поиск в PDF'
  searchInput.spellcheck = false
  const searchCount = document.createElement('span')
  searchCount.className = 'ws-sql-meta'
  const searchNextBtn = document.createElement('button')
  searchNextBtn.type = 'button'
  searchNextBtn.className = 'ws-icon-btn ws-sql-page-btn'
  searchNextBtn.title = 'Следующее совпадение'
  searchNextBtn.ariaLabel = 'Следующее совпадение'
  searchNextBtn.append(controlIcon('chevron-right'))
  searchNextBtn.hidden = true
  searchGroup.append(searchInput, searchCount, searchNextBtn)

  const copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'ws-btn ws-btn-subtle ws-pdf-copy-btn'
  copyBtn.textContent = 'Копировать текст'

  const language = document.createElement('select')
  language.ariaLabel = 'Язык распознавания'
  language.append(new Option('RU + EN', 'rus+eng'), new Option('EN', 'eng'), new Option('RU', 'rus'))
  const recognize = document.createElement('button')
  recognize.type = 'button'
  recognize.className = 'ws-btn ws-btn-subtle'
  recognize.textContent = 'Распознать страницу'
  const output = document.createElement('textarea')
  output.hidden = true
  output.readOnly = true
  output.rows = 5
  output.ariaLabel = 'Результат распознавания'
  toolbar.append(navGroup, zoomGroup, searchGroup, copyBtn)
  if (window.api?.workspace?.recognizePdfPage) toolbar.append(selectWithIcon(language), recognize)
  const recognized = new Map<number, string>()
  recognize.addEventListener('click', async () => {
    if (!pdfDoc || recognize.disabled || !window.api?.workspace?.recognizePdfPage) return
    const number = currentPage
    const lang = language.value
    recognize.disabled = true
    output.hidden = false
    output.value = 'Распознаю страницу ' + number + '…'
    try {
      const page = await pdfDoc.getPage(number)
      const base = page.getViewport({ scale: 1 })
      const scale = Math.min(2.5, 2800 / Math.max(base.width, base.height))
      const viewport = page.getViewport({ scale })
      const canvas = document.createElement('canvas')
      canvas.width = Math.ceil(viewport.width)
      canvas.height = Math.ceil(viewport.height)
      const canvasContext = canvas.getContext('2d')
      if (!canvasContext) throw new Error('Не удалось подготовить страницу.')
      await page.render({ canvasContext, viewport }).promise
      if (isDead()) return
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      if (!blob || isDead()) return
      const result = await window.api.workspace.recognizePdfPage(new Uint8Array(await blob.arrayBuffer()), lang)
      if (isDead()) return
      if (result.error || !result.data) throw new Error(result.error || 'Текст не найден.')
      recognized.set(number, result.data)
      if (extractedPageTexts) extractedPageTexts[number - 1] = result.data
      output.value = 'Страница ' + number + '\n' + result.data
      if (searchInput.value) void runSearch()
    } catch (error) {
      if (!isDead()) output.value = error instanceof Error ? error.message : 'Ошибка распознавания'
    } finally {
      recognize.disabled = false
    }
  })

  const pagesViewport = document.createElement('div')
  pagesViewport.className = 'ws-pdf-pages zipply-scroll'

  const loadingState = document.createElement('div')
  loadingState.className = 'ws-empty-state'
  loadingState.textContent = `Открытие PDF (${formatByteSize(opts.size)})…`
  pagesViewport.append(loadingState)

  root.append(toolbar, output, pagesViewport)
  body.replaceChildren(root)

  const isDead = (): boolean => destroyed || opts.isDestroyed()

  const computeScale = (baseWidth: number): number => {
    if (zoomMode === 'fit') {
      const avail = Math.max(240, pagesViewport.clientWidth - 36)
      return Math.max(0.4, Math.min(3, avail / Math.max(1, baseWidth)))
    }
    return zoomMode
  }

  const updateToolbar = (): void => {
    pageInput.max = String(Math.max(1, totalPages))
    pageInput.value = String(currentPage)
    pageTotalSpan.textContent = totalPages > 0 ? `/ ${totalPages}` : '/ —'
    prevBtn.disabled = totalPages === 0 || currentPage <= 1
    nextBtn.disabled = totalPages === 0 || currentPage >= totalPages
    zoomResetBtn.textContent = zoomMode === 'fit'
      ? 'По ширине'
      : `${Math.round(zoomMode * 100)}%`
  }

  const cancelSlotRender = (slot: PageSlot): void => {
    slot.renderToken++
    if (slot.renderTask) {
      try { slot.renderTask.cancel() } catch { /* ignore */ }
      slot.renderTask = null
    }
    if (slot.textLayer) {
      try { slot.textLayer.cancel() } catch { /* ignore */ }
      slot.textLayer = null
    }
    slot.rendering = false
  }

  const renderSlot = async (slot: PageSlot): Promise<void> => {
    if (isDead() || !pdfDoc) return
    const targetScale = computeScale(slot.baseWidth)
    if (slot.renderedScale !== null && Math.abs(slot.renderedScale - targetScale) < 0.01) {
      return
    }
    if (slot.rendering) cancelSlotRender(slot)

    const myToken = ++slot.renderToken
    slot.rendering = true
    let page: PDFPageProxy | null = null
    try {
      page = await pdfDoc.getPage(slot.pageNumber)
      if (isDead() || slot.renderToken !== myToken) return

      const unscaled = page.getViewport({ scale: 1 })
      slot.baseWidth = unscaled.width
      slot.baseHeight = unscaled.height

      const scale = computeScale(unscaled.width)
      const viewport = page.getViewport({ scale })
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5)

      slot.el.style.width = `${Math.round(viewport.width)}px`
      slot.el.style.height = `${Math.round(viewport.height)}px`

      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.floor(viewport.width * dpr))
      canvas.height = Math.max(1, Math.floor(viewport.height * dpr))
      canvas.style.width = `${Math.round(viewport.width)}px`
      canvas.style.height = `${Math.round(viewport.height)}px`

      const textLayerDiv = document.createElement('div')
      textLayerDiv.className = 'ws-pdf-text-layer textLayer'
      textLayerDiv.style.setProperty('--scale-factor', String(viewport.scale))

      const ctx = canvas.getContext('2d')
      if (!ctx) return

      slot.canvasWrap.replaceChildren(canvas, textLayerDiv)

      const renderTask = page.render({
        canvasContext: ctx,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined
      })
      slot.renderTask = renderTask
      await renderTask.promise
      if (isDead() || slot.renderToken !== myToken || slot.renderTask !== renderTask) return
      slot.renderTask = null

      const textLayer = new pdfjsLib.TextLayer({
        textContentSource: page.streamTextContent(),
        container: textLayerDiv,
        viewport
      })
      slot.textLayer = textLayer
      await textLayer.render()
      if (isDead() || slot.renderToken !== myToken || slot.textLayer !== textLayer) return
      slot.textLayer = null
      slot.renderedScale = scale
    } catch {
      // RenderingCancelledException or transient render abort
    } finally {
      if (slot.renderToken === myToken) {
        slot.rendering = false
      }
      page?.cleanup()
    }
  }

  const refreshAllSlotDimensions = (): void => {
    for (const slot of slots) {
      cancelSlotRender(slot)
      slot.renderedScale = null
      const scale = computeScale(slot.baseWidth)
      slot.el.style.width = `${Math.round(slot.baseWidth * scale)}px`
      slot.el.style.height = `${Math.round(slot.baseHeight * scale)}px`
    }
    const viewTop = pagesViewport.scrollTop
    const viewBottom = viewTop + pagesViewport.clientHeight
    for (const slot of slots) {
      const top = slot.el.offsetTop
      const bottom = top + slot.el.offsetHeight
      if (bottom >= viewTop - 300 && top <= viewBottom + 300) {
        void renderSlot(slot)
      }
    }
  }

  const jumpToPage = (pageNum: number): void => {
    if (totalPages === 0) return
    const clamped = Math.max(1, Math.min(totalPages, Math.floor(pageNum)))
    currentPage = clamped
    updateToolbar()
    const target = slots[clamped - 1]
    if (target) {
      target.el.scrollIntoView({ block: 'start' })
    }
  }

  const ensureAllPageTexts = async (): Promise<string[]> => {
    if (extractedPageTexts) return extractedPageTexts
    if (textExtractionPromise) return textExtractionPromise
    if (!pdfDoc) return opts.fallbackText ? [opts.fallbackText] : []

    const docRef = pdfDoc
    textExtractionPromise = (async () => {
      const texts: string[] = []
      try {
        for (let i = 1; i <= docRef.numPages; i++) {
          if (isDead()) return texts
          const page = await docRef.getPage(i)
          const content = await page.getTextContent()
          const str = content.items
            .map(item => ('str' in item ? item.str : ''))
            .join(' ')
          texts.push(str)
          page.cleanup()
        }
        for (const [number, text] of recognized) texts[number - 1] = text
        if (!isDead()) extractedPageTexts = texts
        return texts
      } finally {
        textExtractionPromise = null
      }
    })()

    return textExtractionPromise
  }

  const runSearch = async (): Promise<void> => {
    const seq = ++searchSeq
    const query = searchInput.value.trim().toLowerCase()
    if (!query) {
      searchMatches = []
      searchMatchCursor = -1
      searchCount.textContent = ''
      searchNextBtn.hidden = true
      return
    }
    const texts = await ensureAllPageTexts()
    if (isDead() || seq !== searchSeq) return
    const matches: number[] = []
    texts.forEach((txt, idx) => {
      if (txt.toLowerCase().includes(query)) matches.push(idx + 1)
    })
    searchMatches = matches
    searchMatchCursor = matches.length > 0 ? 0 : -1
    searchNextBtn.hidden = matches.length <= 1
    searchCount.textContent = matches.length === 0 ? '0' : `1 / ${matches.length}`
    if (matches.length > 0) jumpToPage(matches[0])
  }

  const showFallback = (reason: string): void => {
    if (pdfDoc) {
      try { void pdfDoc.destroy() } catch { /* ignore */ }
      pdfDoc = null
    }
    toolbar.hidden = !opts.fallbackText
    navGroup.hidden = true
    zoomGroup.hidden = true
    searchGroup.hidden = true

    const frag = document.createDocumentFragment()
    const notice = document.createElement('div')
    notice.className = 'ws-viewer-notice'
    notice.dataset.kind = 'error'
    notice.textContent = reason
    frag.append(notice)

    if (opts.fallbackText) {
      const pre = document.createElement('pre')
      pre.className = 'ws-pdf-fallback-text zipply-scroll'
      pre.textContent = opts.fallbackText
      frag.append(pre)
    }
    pagesViewport.replaceChildren(frag)
  }

  prevBtn.addEventListener('click', () => jumpToPage(currentPage - 1))
  nextBtn.addEventListener('click', () => jumpToPage(currentPage + 1))
  pageInput.addEventListener('change', () => {
    const val = Number(pageInput.value)
    if (Number.isFinite(val)) jumpToPage(val)
    else pageInput.value = String(currentPage)
  })

  zoomOutBtn.addEventListener('click', () => {
    const cur = zoomMode === 'fit'
      ? computeScale(slots[currentPage - 1]?.baseWidth ?? 595)
      : zoomMode
    const next = [...ZOOM_STEPS].reverse().find(z => z < cur - 0.02) ?? ZOOM_STEPS[0]
    zoomMode = next
    updateToolbar()
    refreshAllSlotDimensions()
  })

  zoomInBtn.addEventListener('click', () => {
    const cur = zoomMode === 'fit'
      ? computeScale(slots[currentPage - 1]?.baseWidth ?? 595)
      : zoomMode
    const next = ZOOM_STEPS.find(z => z > cur + 0.02) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]
    zoomMode = next
    updateToolbar()
    refreshAllSlotDimensions()
  })

  zoomResetBtn.addEventListener('click', () => {
    zoomMode = 'fit'
    updateToolbar()
    refreshAllSlotDimensions()
  })

  searchInput.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (searchTimer !== null) {
      window.clearTimeout(searchTimer)
      searchTimer = null
      void runSearch()
      return
    }
    if (searchMatches.length > 0 && searchInput.value.trim()) {
      searchMatchCursor = (searchMatchCursor + 1) % searchMatches.length
      searchCount.textContent = `${searchMatchCursor + 1} / ${searchMatches.length}`
      jumpToPage(searchMatches[searchMatchCursor])
    } else {
      void runSearch()
    }
  })

  searchInput.addEventListener('input', () => {
    if (searchTimer !== null) window.clearTimeout(searchTimer)
    searchTimer = window.setTimeout(() => {
      searchTimer = null
      void runSearch()
    }, 200)
  })

  searchNextBtn.addEventListener('click', () => {
    if (searchMatches.length === 0) return
    searchMatchCursor = (searchMatchCursor + 1) % searchMatches.length
    searchCount.textContent = `${searchMatchCursor + 1} / ${searchMatches.length}`
    jumpToPage(searchMatches[searchMatchCursor])
  })

  copyBtn.addEventListener('click', async () => {
    const texts = await ensureAllPageTexts()
    if (isDead()) return
    const fullText = texts.join('\n\n').trim() || opts.fallbackText || ''
    if (!fullText) return
    try {
      await navigator.clipboard.writeText(fullText)
      copyBtn.textContent = 'Скопировано'
      if (copyTimer !== null) window.clearTimeout(copyTimer)
      copyTimer = window.setTimeout(() => {
        copyTimer = null
        if (!isDead()) copyBtn.textContent = 'Копировать текст'
      }, 1600)
    } catch {
      // Clipboard write unavailable
    }
  })

  root.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      searchInput.focus()
      searchInput.select()
      return
    }
    if (document.activeElement === searchInput || document.activeElement === pageInput) return
    if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
      if (currentPage > 1) {
        event.preventDefault()
        jumpToPage(currentPage - 1)
      }
    } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
      if (currentPage < totalPages) {
        event.preventDefault()
        jumpToPage(currentPage + 1)
      }
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault()
      zoomInBtn.click()
    } else if (event.key === '-') {
      event.preventDefault()
      zoomOutBtn.click()
    }
  })

  pagesViewport.addEventListener('scroll', () => {
    if (slots.length === 0) return
    const mid = pagesViewport.scrollTop + pagesViewport.clientHeight * 0.35
    for (const slot of slots) {
      const top = slot.el.offsetTop
      if (mid >= top && mid <= top + slot.el.offsetHeight + 16) {
        if (currentPage !== slot.pageNumber) {
          currentPage = slot.pageNumber
          updateToolbar()
        }
        break
      }
    }
  }, { passive: true })

  const init = async (): Promise<void> => {
    try {
      loadingTask = pdfjsLib.getDocument({
        data: opts.bytes.slice(),
        isEvalSupported: false,
        useSystemFonts: true,
        verbosity: pdfjsLib.VerbosityLevel.ERRORS,
        stopAtErrors: false,
        cMapPacked: true
      })
      const doc = await loadingTask.promise
      if (isDead()) {
        void doc.destroy()
        return
      }
      pdfDoc = doc
      totalPages = doc.numPages
      updateToolbar()

      const firstPage = await doc.getPage(1)
      if (isDead()) return
      const defaultVp = firstPage.getViewport({ scale: 1 })
      firstPage.cleanup()

      const frag = document.createDocumentFragment()
      const initialScale = computeScale(defaultVp.width)

      for (let i = 1; i <= totalPages; i++) {
        const pageEl = document.createElement('div')
        pageEl.className = 'ws-pdf-page'
        pageEl.dataset.page = String(i)
        pageEl.style.width = `${Math.round(defaultVp.width * initialScale)}px`
        pageEl.style.height = `${Math.round(defaultVp.height * initialScale)}px`

        const canvasWrap = document.createElement('div')
        canvasWrap.className = 'ws-pdf-page-inner'
        pageEl.append(canvasWrap)

        slots.push({
          pageNumber: i,
          el: pageEl,
          canvasWrap,
          renderedScale: null,
          rendering: false,
          renderTask: null,
          textLayer: null,
          renderToken: 0,
          baseWidth: defaultVp.width,
          baseHeight: defaultVp.height
        })
        frag.append(pageEl)
      }

      pagesViewport.replaceChildren(frag)

      intersectionObserver = new IntersectionObserver(entries => {
        if (isDead()) return
        for (const entry of entries) {
          const pageNum = Number((entry.target as HTMLElement).dataset.page)
          const slot = slots[pageNum - 1]
          if (!slot) continue
          if (entry.isIntersecting) {
            void renderSlot(slot)
          } else if (slot.rendering) {
            cancelSlotRender(slot)
          }
        }
      }, {
        root: pagesViewport,
        rootMargin: '300px 0px'
      })

      for (const slot of slots) {
        intersectionObserver.observe(slot.el)
      }

      resizeObserver = new ResizeObserver(() => {
        if (isDead() || zoomMode !== 'fit') return
        if (resizeTimer !== null) window.clearTimeout(resizeTimer)
        resizeTimer = window.setTimeout(() => {
          resizeTimer = null
          if (!isDead() && zoomMode === 'fit') {
            refreshAllSlotDimensions()
          }
        }, 120)
      })
      resizeObserver.observe(pagesViewport)
    } catch (err) {
      if (isDead()) return
      const msg = err instanceof Error ? err.message : 'Ошибка загрузки PDF'
      showFallback(`Не удалось отобразить PDF (${msg}).`)
    }
  }

  void init()

  return {
    destroy: () => {
      destroyed = true
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer)
        resizeTimer = null
      }
      if (copyTimer !== null) {
        window.clearTimeout(copyTimer)
        copyTimer = null
      }
      if (searchTimer !== null) {
        window.clearTimeout(searchTimer)
        searchTimer = null
      }
      for (const slot of slots) {
        cancelSlotRender(slot)
      }
      intersectionObserver?.disconnect()
      intersectionObserver = null
      resizeObserver?.disconnect()
      resizeObserver = null
      try { void loadingTask?.destroy() } catch { /* ignore */ }
      loadingTask = null
      try { void pdfDoc?.destroy() } catch { /* ignore */ }
      pdfDoc = null
    }
  }
}
