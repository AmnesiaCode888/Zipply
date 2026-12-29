import { reducedMotion } from './motion-preference'
import { lineWipe } from './line-wipe'

const PHRASE_INTERVAL_MS = 1_150
const MIN_DISPLAY_MS = 900
const MAX_WAIT_MS = 12_000
const FONTS_TIMEOUT_MS = 1_500
const HIDE_TRANSITION_MS = 260
const REWRITE_DURATION_MS = 320
const REVEAL_DELAY_MS = 120

export const STARTUP_PHRASES = [
  'Будим нейроны',
  'Протираем пиксели',
  'Собираем чаты по полочкам',
  'Завариваем свежий контекст',
  'Разогреваем токены',
  'Ищем старые диалоги',
  'Сдуваем пыль с кэша',
  'Договариваемся с Electron',
  'Подкручиваем тёмную тему',
  'Синхронизируем мысли с диском',
  'Проверяем, все ли скобки закрыты',
  'Укладываем промпты поудобнее',
  'Заряжаем кнопку отправки',
  'Наводим порядок в истории',
  'Вспоминаем, о чём вчера болтали',
  'Готовим рабочее место'
] as const

const loader = document.querySelector<HTMLElement>('#startup-loader')
const textEl = document.querySelector<HTMLParagraphElement>('#startup-loader-text')

const startedAt = performance.now()
const pendingTasks: Promise<unknown>[] = []
let settled = false
let phraseTimer: number | undefined
let safetyTimer: number | undefined
let activeRewrite: { previous: HTMLSpanElement; animations: Animation[] } | undefined

const prefersReducedMotion = (): boolean =>
  reducedMotion.matches

function createDots(): HTMLSpanElement {
  const dots = document.createElement('span')
  dots.className = 'startup-loader-dots'
  dots.setAttribute('aria-hidden', 'true')
  for (let i = 0; i < 3; i++) {
    const dot = document.createElement('span')
    dot.className = 'startup-loader-dot'
    dot.style.setProperty('--dot-index', String(i))
    dot.textContent = '.'
    dots.append(dot)
  }
  return dots
}

function setPhraseContent(copy: HTMLSpanElement, phrase: string): void {
  copy.textContent = phrase
  copy.append(createDots())
}

function pickNextPhrase(current: string): string {
  const pool = STARTUP_PHRASES.filter(item => item !== current)
  const index = Math.floor(Math.random() * pool.length)
  return pool[index] ?? STARTUP_PHRASES[0]
}

function clearRewrite(): void {
  if (!activeRewrite) return
  activeRewrite.animations.forEach(animation => animation.cancel())
  activeRewrite.previous.remove()
  activeRewrite = undefined
}

async function rewritePhrase(copy: HTMLSpanElement, nextPhrase: string): Promise<void> {
  if (!textEl || !textEl.isConnected || settled) return

  if (prefersReducedMotion()) {
    clearRewrite()
    setPhraseContent(copy, nextPhrase)
    return
  }

  const oldCopy = copy.getBoundingClientRect()
  if (oldCopy.width === 0 || oldCopy.height === 0) {
    clearRewrite()
    setPhraseContent(copy, nextPhrase)
    return
  }

  const previous = copy.cloneNode(true) as HTMLSpanElement
  previous.className = 'startup-loader-previous'
  previous.setAttribute('aria-hidden', 'true')
  previous.style.inlineSize = `${Math.ceil(oldCopy.width)}px`

  clearRewrite()
  setPhraseContent(copy, nextPhrase)

  const newCopy = copy.getBoundingClientRect()
  if (newCopy.width === 0 || newCopy.height === 0) {
    previous.remove()
    return
  }

  const style = getComputedStyle(copy)
  const lineHeight = Number.parseFloat(style.lineHeight) || 34
  const easing = 'cubic-bezier(0.25, 0.15, 0.38, 1)'

  textEl.append(previous)

  const erase = previous.animate(lineWipe(oldCopy.height, lineHeight), {
    direction: 'reverse',
    duration: REVEAL_DELAY_MS,
    easing: 'ease-in-out',
    fill: 'forwards'
  })
  const reveal = copy.animate(lineWipe(newCopy.height, lineHeight), {
    delay: REVEAL_DELAY_MS,
    duration: Math.max(120, REWRITE_DURATION_MS - REVEAL_DELAY_MS),
    easing,
    fill: 'backwards'
  })

  const current = { previous, animations: [erase, reveal] }
  activeRewrite = current

  await Promise.allSettled(current.animations.map(animation => animation.finished))
  if (activeRewrite === current) clearRewrite()
}

function hideLoader(): void {
  if (settled) return
  settled = true
  window.clearInterval(phraseTimer)
  window.clearTimeout(safetyTimer)
  phraseTimer = undefined
  safetyTimer = undefined
  clearRewrite()

  if (!loader) return

  if (prefersReducedMotion()) {
    loader.remove()
    return
  }

  loader.classList.add('is-hiding')
  const cleanup = (): void => {
    loader.remove()
  }
  loader.addEventListener('transitionend', event => {
    if (event.target === loader) cleanup()
  }, { once: true })
  window.setTimeout(cleanup, HIDE_TRANSITION_MS + 60)
}

function startPhraseRotation(): void {
  if (!loader || !textEl) return
  let copy = textEl.querySelector<HTMLSpanElement>('.startup-loader-copy')
  if (!copy) {
    copy = document.createElement('span')
    copy.className = 'startup-loader-copy'
    textEl.replaceChildren(copy)
  }

  let currentPhrase = pickNextPhrase('')
  setPhraseContent(copy, currentPhrase)

  if (prefersReducedMotion()) return

  phraseTimer = window.setInterval(() => {
    if (settled || !copy) return
    currentPhrase = pickNextPhrase(currentPhrase)
    void rewritePhrase(copy, currentPhrase)
  }, PHRASE_INTERVAL_MS)
}

function waitForDomReady(): Promise<void> {
  if (document.readyState !== 'loading') return Promise.resolve()
  return new Promise(resolve => {
    document.addEventListener('DOMContentLoaded', () => resolve(), { once: true })
  })
}

function waitForFonts(): Promise<void> {
  if (!document.fonts?.ready) return Promise.resolve()
  return Promise.race([
    document.fonts.ready.then(() => undefined),
    new Promise<void>(resolve => { window.setTimeout(resolve, FONTS_TIMEOUT_MS) })
  ])
}

async function awaitStartupCompletion(): Promise<void> {
  safetyTimer = window.setTimeout(hideLoader, MAX_WAIT_MS)
  await waitForDomReady()
  await Promise.allSettled([waitForFonts(), ...pendingTasks])

  if (!prefersReducedMotion()) {
    const elapsed = performance.now() - startedAt
    const remaining = MIN_DISPLAY_MS - elapsed
    if (remaining > 0) {
      await new Promise<void>(resolve => { window.setTimeout(resolve, remaining) })
    }
  }

  hideLoader()
}

export function registerStartupTask(task: Promise<unknown>): void {
  if (settled) return
  pendingTasks.push(task)
}

if (loader) {
  startPhraseRotation()
  void awaitStartupCompletion()
}
