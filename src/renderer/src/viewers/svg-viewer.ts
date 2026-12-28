import { controlIcon } from '../control-icon'
const SVG_ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4]

type SvgBackdrop = 'dark' | 'checker' | 'light'

/**
 * Renders `.svg` files safely via a `blob:` URL inside `<img>` (never inline `<svg>` in DOM).
 */
export function renderWorkspaceSvgViewer(
  body: HTMLElement,
  opts: {
    text: string
    objectUrls: string[]
  }
): void {
  const { text, objectUrls } = opts
  const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }))
  objectUrls.push(url)

  let zoomMode: 'fit' | number = 'fit'
  let backdrop: SvgBackdrop = 'dark'

  const root = document.createElement('div')
  root.className = 'ws-svg-viewer'

  const bar = document.createElement('div')
  bar.className = 'ws-svg-bar'

  const backdropGroup = document.createElement('div')
  backdropGroup.className = 'ws-segmented'
  backdropGroup.role = 'group'
  backdropGroup.ariaLabel = 'Фон предпросмотра SVG'

  const backdropItems: Array<{ id: SvgBackdrop; label: string }> = [
    { id: 'dark', label: 'Тёмный' },
    { id: 'checker', label: 'Сетка' },
    { id: 'light', label: 'Светлый' }
  ]
  const backdropBtns = new Map<SvgBackdrop, HTMLButtonElement>()

  for (const item of backdropItems) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'ws-segmented-btn'
    btn.textContent = item.label
    btn.ariaPressed = String(item.id === backdrop)
    btn.addEventListener('click', () => {
      backdrop = item.id
      stage.dataset.backdrop = backdrop
      for (const [id, b] of backdropBtns) {
        b.ariaPressed = String(id === backdrop)
      }
    })
    backdropBtns.set(item.id, btn)
    backdropGroup.append(btn)
  }

  const zoomGroup = document.createElement('div')
  zoomGroup.className = 'ws-svg-zoom-group'

  const zoomOutBtn = document.createElement('button')
  zoomOutBtn.type = 'button'
  zoomOutBtn.className = 'ws-icon-btn ws-sql-page-btn'
  zoomOutBtn.append(controlIcon('minus'))
  zoomOutBtn.title = 'Уменьшить'
  zoomOutBtn.ariaLabel = 'Уменьшить масштаб'

  const zoomResetBtn = document.createElement('button')
  zoomResetBtn.type = 'button'
  zoomResetBtn.className = 'ws-btn ws-btn-ghost ws-svg-zoom-btn'
  zoomResetBtn.textContent = 'Вписать'
  zoomResetBtn.title = 'Переключить: Вписать / 100%'

  const zoomInBtn = document.createElement('button')
  zoomInBtn.type = 'button'
  zoomInBtn.className = 'ws-icon-btn ws-sql-page-btn'
  zoomInBtn.append(controlIcon('add'))
  zoomInBtn.title = 'Увеличить'
  zoomInBtn.ariaLabel = 'Увеличить масштаб'

  zoomGroup.append(zoomOutBtn, zoomResetBtn, zoomInBtn)
  bar.append(backdropGroup, zoomGroup)

  const stage = document.createElement('div')
  stage.className = 'ws-svg-stage zipply-scroll'
  stage.dataset.backdrop = backdrop

  const img = document.createElement('img')
  img.className = 'ws-svg-img'
  img.src = url
  img.alt = 'Предпросмотр SVG'
  img.draggable = false

  const applyZoom = (): void => {
    if (zoomMode === 'fit') {
      img.classList.add('is-fit')
      img.style.inlineSize = ''
      img.style.blockSize = ''
      zoomResetBtn.textContent = 'Вписать'
      return
    }
    img.classList.remove('is-fit')
    const baseW = img.naturalWidth > 0 ? img.naturalWidth : 320
    const baseH = img.naturalHeight > 0 ? img.naturalHeight : 240
    img.style.inlineSize = `${Math.round(baseW * zoomMode)}px`
    img.style.blockSize = `${Math.round(baseH * zoomMode)}px`
    zoomResetBtn.textContent = `${Math.round(zoomMode * 100)}%`
  }

  zoomOutBtn.addEventListener('click', () => {
    const current = zoomMode === 'fit' ? 1 : zoomMode
    const prev = [...SVG_ZOOM_STEPS].reverse().find(z => z < current - 0.01) ?? SVG_ZOOM_STEPS[0]
    zoomMode = prev
    applyZoom()
  })

  zoomInBtn.addEventListener('click', () => {
    const current = zoomMode === 'fit' ? 1 : zoomMode
    const next = SVG_ZOOM_STEPS.find(z => z > current + 0.01) ?? SVG_ZOOM_STEPS[SVG_ZOOM_STEPS.length - 1]
    zoomMode = next
    applyZoom()
  })

  zoomResetBtn.addEventListener('click', () => {
    zoomMode = zoomMode === 'fit' ? 1 : 'fit'
    applyZoom()
  })

  img.addEventListener('load', applyZoom)
  applyZoom()

  stage.append(img)
  root.append(bar, stage)
  body.replaceChildren(root)
}
