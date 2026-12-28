import { refreshProfileAndLimits, refreshZipplyModels } from './authService'

let cancelRefresh: (() => void) | undefined

export function bindTopUp(button: HTMLButtonElement, onError: (message: string) => void): void {
  button.title = 'Открыть пополнение на zipply.my в браузере'
  button.addEventListener('click', async () => {
    if (button.disabled) return
    button.disabled = true
    try {
      if (!window.api?.auth?.openTopUp) throw new Error()
      await window.api.auth.openTopUp()
      cancelRefresh?.()
      const clear = (): void => {
        window.removeEventListener('focus', refresh)
        window.clearTimeout(timer)
        cancelRefresh = undefined
      }
      const refresh = (): void => {
        clear()
        void Promise.allSettled([refreshProfileAndLimits(), refreshZipplyModels()])
      }
      const timer = window.setTimeout(clear, 30 * 60_000)
      cancelRefresh = clear
      window.addEventListener('focus', refresh, { once: true })
    } catch {
      onError('Не удалось открыть браузер. Откройте на zipply.my раздел «Тарифы» и нажмите «Пополнить баланс».')
    } finally {
      button.disabled = false
    }
  })
}
