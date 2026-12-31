import { ZIPPLY_WEB_APP_URL } from '../../../shared/auth'
import { copyTextToClipboard } from '../utils/clipboard'
import { refreshProfileAndLimits, refreshZipplyModels } from './authService'

let cancelRefresh: (() => void) | undefined

function offerTopUpLink(status: HTMLElement): void {
  const link = ZIPPLY_WEB_APP_URL + '/#plans?tab=topup'
  const copy = document.createElement('button')
  copy.type = 'button'
  copy.className = 'usage-copy'
  const label = document.createElement('span')
  label.textContent = 'Скопировать ссылку'
  const help = document.createElement('small')
  help.textContent = 'Браузер не открылся'
  const icon = document.createElement('span')
  icon.className = 'pack-icon control-icon icon-copy'
  icon.ariaHidden = 'true'
  copy.append(label, help, icon)
  copy.addEventListener('click', async () => {
    if (await copyTextToClipboard(link)) {
      label.textContent = 'Ссылка скопирована'
      help.textContent = 'Вставьте её в браузер'
      icon.className = 'pack-icon control-icon icon-complete'
    } else {
      label.textContent = 'Скопируйте ссылку вручную'
      help.textContent = link
      help.style.userSelect = 'text'
    }
  })
  status.replaceChildren(copy)
  status.hidden = false
}

export function bindTopUp(button: HTMLButtonElement, status: HTMLElement): void {
  button.title = 'Открыть пополнение на zipply.my в браузере'
  button.addEventListener('click', async () => {
    if (button.disabled) return
    button.disabled = true
    status.hidden = true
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
      offerTopUpLink(status)
    } finally {
      button.disabled = false
    }
  })
}
