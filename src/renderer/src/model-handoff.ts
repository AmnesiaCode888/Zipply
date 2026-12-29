import type { AgentContextStatus, AgentHistoryMessage } from '../../shared/agentEvents'
import { shortHistory } from '../../shared/contextHandoff'
import { formatModelDisplayName } from '../../shared/models'
import { dollars, modelAdvice } from '../../shared/modelQuote'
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

export const oversized = 'Переписка слишком большая для оценки. Передайте историю кратко или начните новый чат.'
export function chooseHistory(
  history: readonly AgentHistoryMessage[], status?: AgentContextStatus, preserveLastRequest = false, draft = '',
  target?: HandoffTarget
): Promise<readonly AgentHistoryMessage[] | undefined> {
  if (document.querySelector('.model-handoff[open]')) return Promise.resolve(undefined)
  const end = preserveLastRequest ? history.findLastIndex(m => m.role === 'user' && !m.name) : history.length
  const shortened = end > 0 ? shortHistory(history.slice(0, end)) : undefined
  const dialog = document.createElement('dialog')
  dialog.className = 'model-handoff decision-dialog'
  dialog.setAttribute('aria-labelledby', 'model-handoff-heading')
  dialog.setAttribute('aria-describedby', 'model-handoff-cost')
  const heading = document.createElement('h2')
  heading.id = 'model-handoff-heading'
  const model = target?.id || selectedModel()
  const label = document.getElementById('composer-model')
  const name = target?.name || (label?.dataset.displayId === model && label.dataset.displayName) || formatModelDisplayName(model)
  heading.textContent = 'Что передать ' + name + '?'
  const cost = document.createElement('p')
  cost.id = 'model-handoff-cost'
  const tokens = status?.promptTokens || status?.estimatedTokens
  const context = tokens ? 'Прошлый запрос использовал около ' + tokens.toLocaleString('ru-RU') + ' входных токенов. ' : ''
  cost.textContent = context + (historyQuote()
    ? 'После смены модели обработка истории может оплачиваться заново.' : 'В этом чате сохранится вся переписка.')
  const detail = document.createElement('p')
  detail.id = 'model-handoff-detail'
  detail.ariaLive = 'polite'
  dialog.setAttribute('aria-describedby', detail.id + ' ' + cost.id)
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
  const describe = (): void => {
    const when = target ? 'Со следующим запросом модель получит ' : 'Вместе с запросом модель получит '
    detail.textContent = when + (mode === 'short'
      ? 'выдержки из начала и конца диалога без старых вложений и журналов.'
      : 'всю историю беседы. Это может потребовать больше токенов.')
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
  dialog.append(cost)
  const quote = historyQuote()
  if (quote && model) {
    const preview = document.createElement('p')
    preview.textContent = 'Проверяю стоимость переноса истории…'
    dialog.append(preview)
    const variants: [string, readonly AgentHistoryMessage[]][] = [['Вся история', history]]
    if (shortened) variants.unshift(['Кратко', [...shortened, ...history.slice(end)]])
    preview.setAttribute('role', 'status')
    void Promise.all(variants.map(async ([name, messages]) => {
      const bytes = historySize(messages, draft)
      const value = bytes > 4000000 ? null : await quote(model, bytes).catch(() => null)
      return { name, value, bytes }
    })).then(rows => {
      if (!dialog.isConnected) return
      const full = rows[rows.length - 1]
      const brief = shortened ? rows[0].value : null
      const fits = !!brief && brief.minWallet <= brief.cash
      const advice = full.value ? modelAdvice(full.value, true, fits) : full.bytes > 4000000 ? oversized : ''
      const sample = full.value ?? rows[0].value
      preview.textContent = rows.map(({ name, value }) => {
        if (!value) return name + ' — оценка недоступна'
        const blocked = value.minWallet > value.cash
        return name + ' — ' + dollars(value.total) +
          (value.wallet ? ' (из кошелька ' + dollars(value.wallet) + ')' : '') +
          (blocked ? ' · может не хватить даже на короткий ответ' : '')
      }).join('\n')
      if (sample) {
        preview.textContent += '\n' + (sample.included ? 'Остаток тарифа ' + dollars(sample.available) + '. ' : '') +
          'Кошелёк ' + dollars(sample.cash) + '.'
        preview.prepend('Примерный резерв на текст и ответ до ' + sample.output + ' токенов\n')
        preview.append('\nИтог зависит от длины ответа, вложений и инструментов.')
      }
      if (advice) {
        const warning = document.createElement('p')
        warning.className = 'quote-warning'
        warning.setAttribute('role', 'alert')
        warning.textContent = (shortened ? 'Вся история. ' : '') + advice
        buttons.before(warning)
      }
    })
  }
  dialog.append(buttons)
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
