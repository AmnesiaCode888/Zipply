import { reducedMotion } from './motion-preference'

const MIN_DISPLAY_MS = 900
const MAX_WAIT_MS = 12_000
const FONTS_TIMEOUT_MS = 1_500
const HIDE_TRANSITION_MS = 260

const loader = document.querySelector<HTMLElement>('#startup-loader')
const startedAt = performance.now()
const pendingTasks: Promise<unknown>[] = []
let settled = false
let safetyTimer: number | undefined

function hideLoader(): void {
  if (settled) return
  settled = true
  window.clearTimeout(safetyTimer)

  if (!loader) return

  if (reducedMotion.matches) {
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

  if (!reducedMotion.matches) {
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
  void awaitStartupCompletion()
}
