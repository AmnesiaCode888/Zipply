import { taskBudgetNano } from './task-budget'
import type { AgentContextStatus, AgentHistoryMessage } from '../../shared/agentEvents'
import { shortHistory } from '../../shared/contextHandoff'
export function selectedModel(): string {
  return document.querySelector<HTMLElement>('#composer-model')?.dataset.modelId ?? ''
}

import { dollars, modelAdvice } from '../../shared/modelQuote'

// Only the size goes to the pricing endpoint. No model invocation.
export function historySize(history: readonly AgentHistoryMessage[], draft: string): number {
  const encoder = new TextEncoder()
  return encoder.encode(JSON.stringify(history)).length + encoder.encode(draft).length
}

export const oversized = 'Переписка слишком большая для оценки. Передайте историю кратко или начните новый чат.'
export function chooseHistory(
  history: readonly AgentHistoryMessage[], status?: AgentContextStatus, preserveLastRequest = false, draft = ''
): Promise<readonly AgentHistoryMessage[] | undefined> {
  const end = preserveLastRequest ? history.findLastIndex(m => m.role === 'user' && !m.name) : history.length
  const shortened = end > 0 ? shortHistory(history.slice(0, end)) : undefined
  const dialog = document.createElement('dialog')
  dialog.className = 'model-handoff'
  dialog.setAttribute('aria-labelledby', 'model-handoff-heading')
  dialog.setAttribute('aria-describedby', 'model-handoff-cost')
  const heading = document.createElement('h2')
  heading.id = 'model-handoff-heading'
  heading.textContent = 'Что передать новой модели?'
  const cost = document.createElement('p')
  cost.id = 'model-handoff-cost'
  const tokens = status?.promptTokens || status?.estimatedTokens
  cost.textContent = (tokens ? 'В прошлом запросе около ' + tokens.toLocaleString('ru-RU') + ' входных токенов. ' : '') +
    'После смены модели кэш может не сработать. Тогда обработка истории оплачивается заново.'
  dialog.append(heading, cost)
  const buttons = document.createElement('div')
  const action = (label: string, value: string): void => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    button.value = value
    button.onclick = () => dialog.close(value)
    buttons.append(button)
  }
  if (shortened) {
    const detail = document.createElement('p')
    detail.textContent = 'В краткую версию войдут выдержки из начала и конца диалога без старых вложений и журналов. В чате останется вся переписка.'
    dialog.append(detail)
    action('Передать кратко', 'short')
  }
  const model = selectedModel()
  const quote = window.api?.provider?.quoteHistory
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
      const cap = taskBudgetNano()
      const full = rows[rows.length - 1]
      const brief = shortened ? rows[0].value : null
      const fits = !!brief && brief.minWallet <= brief.cash && (cap === null || brief.minimum <= cap)
      const advice = full.value ? modelAdvice(full.value, cap, true, fits) : full.bytes > 4000000 ? oversized : ''
      const sample = full.value ?? rows[0].value
      preview.textContent = rows.map(({ name, value }) => {
        if (!value) return name + ' — оценка недоступна'
        const blocked = value.minWallet > value.cash || (cap !== null && value.minimum > cap)
        return name + ' — ' + dollars(value.total) +
          (value.wallet ? ' (из кошелька ' + dollars(value.wallet) + ')' : '') +
          (blocked ? ' · может не хватить даже на короткий ответ' : '')
      }).join('\n')
      if (sample) {
        preview.textContent += '\n' + (sample.included ? 'Остаток тарифа ' + dollars(sample.available) + '. ' : '') +
          'Кошелёк ' + dollars(sample.cash) + '.' + (cap === null ? '' : ' Лимит задачи ' + dollars(cap) + '.')
        preview.prepend('Примерный резерв на текст и ответ до ' + sample.output + ' токенов\n')
        preview.append('\nИтог зависит от длины ответа, вложений и инструментов. Для оплаты из кошелька нужно ваше согласие.')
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
  action('Вся история', 'full')
  action('Отмена', 'cancel')
  dialog.append(buttons)
  document.body.append(dialog)
  return new Promise(resolve => {
    dialog.onclose = () => {
      dialog.remove()
      resolve(dialog.returnValue === 'short' && shortened
        ? [...shortened, ...history.slice(end)]
        : dialog.returnValue === 'full' ? history : undefined)
    }
    dialog.showModal()
  })
}
