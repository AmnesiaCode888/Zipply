import type { AgentContextStatus, AgentHistoryMessage } from '../../shared/agentEvents'
import { shortHistory } from '../../shared/contextHandoff'

export function selectedModel(): string {
  return document.querySelector<HTMLElement>('#composer-model')?.dataset.modelId ?? ''
}

// No network request or model invocation for the preview. The current draft is never in the excerpt.
export function chooseHistory(
  history: readonly AgentHistoryMessage[], status?: AgentContextStatus, preserveLastRequest = false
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
