import { ZIPPLY_WEB_APP_URL } from '../../../shared/auth'
import { controlIcon } from '../control-icon'
import { copyTextToClipboard } from '../utils/clipboard'
import { refreshProfileAndLimits, refreshZipplyModels } from './authService'

let cancelRefresh: (() => void) | undefined

/** Reuse the account popover. Only its explicit top-up action opens the browser. */
export function createWalletButton(): HTMLButtonElement | undefined {
  const card = document.getElementById('usage-card')
  if (!card || !document.querySelector('#sidebar-usage:not([hidden])')) return
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'chat-wallet'
  button.popoverTargetElement = card
  button.append(controlIcon('wallet'), 'Кошелёк')
  return button
}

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
