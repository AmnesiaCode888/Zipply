import type { AgentHistoryMessage } from '../../shared/agentEvents'
import { shortHistory } from '../../shared/contextHandoff'
import { formatModelDisplayName } from '../../shared/models'
import { modelAdvice } from '../../shared/modelQuote'
import { getCachedAuthState, isElectronAuthAvailable } from './services/authService'
export function selectedModel(): string {
  return document.querySelector<HTMLElement>('#composer-model')?.dataset.modelId ?? ''
}

export interface HandoffTarget { id: string; name: string }

type PrepareSelection = (model: HandoffTarget) => Promise<false | (() => void)>
let prepare: PrepareSelection | undefined

export function registerHandoff(handler: PrepareSelection): void {
  prepare = handler
}

/** Ask before changing the provider. The closure only commits a prepared
 * history after the provider has acknowledged the exact model. */
export async function planHandoff(target: HandoffTarget): ReturnType<PrepareSelection> {
  return prepare ? prepare(target) : () => {}
}

export function historyQuote() {
  // A signed-out local session has no account provider to query.
  if (isElectronAuthAvailable() && getCachedAuthState().authMode === 'guest') return undefined
  return window.api?.provider?.quoteHistory
}

// Only the size goes to the pricing endpoint. No model invocation.
export function historySize(history: readonly AgentHistoryMessage[], draft: string): number {
  const encoder = new TextEncoder()
  return encoder.encode(JSON.stringify(history)).length + encoder.encode(draft).length
}

export function chooseHistory(
  history: readonly AgentHistoryMessage[], preserveLastRequest = false, draft = '',
  target?: HandoffTarget
): Promise<readonly AgentHistoryMessage[] | undefined> {
  if (document.querySelector('.model-handoff[open]')) return Promise.resolve(undefined)
  const end = preserveLastRequest ? history.findLastIndex(m => m.role === 'user' && !m.name) : history.length
  const shortened = end > 0 ? shortHistory(history.slice(0, end)) : undefined
  const dialog = document.createElement('dialog')
  dialog.className = 'model-handoff decision-dialog'
  dialog.setAttribute('aria-labelledby', 'model-handoff-heading')
  const heading = document.createElement('h2')
  heading.id = 'model-handoff-heading'
  const model = target?.id || selectedModel()
  const label = document.getElementById('composer-model')
  const name = target?.name || (label?.dataset.displayId === model && label.dataset.displayName) || formatModelDisplayName(model)
  heading.textContent = 'Что передать ' + name + '?'
  const detail = document.createElement('p')
  detail.id = 'model-handoff-detail'
  detail.ariaLive = 'polite'
  dialog.setAttribute('aria-describedby', detail.id)
  const buttons = document.createElement('footer')
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.value = 'cancel'
  cancel.textContent = 'Отмена'
  cancel.onclick = () => dialog.close()
  const send = document.createElement('button')
  send.type = 'button'
  send.value = 'confirm'
  send.className = 'decision-allow'
  send.textContent = 'Передать'
  buttons.append(cancel, send)
  let mode = shortened ? 'short' : 'full'
  const warning = document.createElement('p')
  warning.setAttribute('role', 'status')
  warning.hidden = true
  const quote = historyQuote()
  const estimates = new Map<string, Promise<string>>()
  const describe = (): void => {
    const when = target ? 'Со следующим запросом модель получит ' : 'Вместе с запросом модель получит '
    detail.textContent = when + (mode === 'short'
      ? 'выдержки из начала и конца диалога без старых вложений и журналов.'
      : 'всю историю беседы.')
    warning.hidden = true
    if (!quote || !model) return
    const selected = mode
    let estimate = estimates.get(selected)
    if (!estimate) {
      const messages = selected === 'short' && shortened ? [...shortened, ...history.slice(end)] : history
      const bytes = historySize(messages, draft)
      if (bytes > 4000000) return
      estimate = quote(model, bytes).then(value => value ? modelAdvice(value) : '').catch(() => '')
      estimates.set(selected, estimate)
    }
    void estimate.then(message => {
      if (!dialog.isConnected || selected !== mode) return
      warning.textContent = message
      warning.hidden = !message
      warning.classList.toggle('quote-warning', !!message)
    })
  }
  describe()
  dialog.append(heading, detail)
  if (shortened) {
    const group = document.createElement('section')
    group.className = 'handoff-choice'
    group.setAttribute('role', 'radiogroup')
    group.ariaLabel = 'Объём истории'
    const options = [['Краткую сводку', 'short'], ['Всю историю', 'full']]
    for (const [label, value] of options) {
      const button = document.createElement('button')
      button.type = 'button'
      button.setAttribute('role', 'radio')
      button.textContent = label
      button.value = value
      button.tabIndex = value === mode ? 0 : -1
      button.ariaChecked = String(mode === value)
      button.onclick = () => {
        mode = value
        for (const option of group.querySelectorAll('button')) {
          option.tabIndex = option === button ? 0 : -1
          option.ariaChecked = String(option === button)
        }
        describe()
      }
      group.append(button)
    }
    group.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      const index = event.key === 'Home' ? 0 : event.key === 'End' || mode === 'short' ? 1 : 0
      const next = group.children[index] as HTMLButtonElement
      next.focus()
      next.click()
    })
    dialog.append(group)
  } else cancel.autofocus = true
  send.onclick = () => dialog.close(mode)
  dialog.append(warning, buttons)
  document.body.append(dialog)
  return new Promise(resolve => {
    dialog.onclose = () => {
      dialog.remove()
      resolve(dialog.returnValue === 'short' && shortened
        ? [...shortened, ...history.slice(end)]
        : dialog.returnValue === 'full' ? history : undefined)
    }
    dialog.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation() })
    dialog.showModal()
  })
}
