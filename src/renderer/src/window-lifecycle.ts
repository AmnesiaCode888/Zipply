import type { WindowLeave } from '../../shared/windowUi'
import { askDecision } from './decision-dialog'
import { hasEditorChanges } from './workspace-drafts'

const warnings = {
  files: 'Несохранённые изменения в файлах будут потеряны.',
  draft: 'Есть несохранённый черновик или незагруженное вложение.',
  history: 'Сохранение части переписки не подтверждено.',
  voice: 'Голосовой ввод ещё не закончен. Запись будет потеряна.',
  request: 'Выполняется запрос. Его результат может не сохраниться.',
  terminal: 'В терминале есть активные сеансы. Работа команд может прерваться.'
}
export type ExitRisk = keyof typeof warnings

type Check = {
  prepare?: () => void | Promise<boolean>
  risks: () => ExitRisk[]
}
const checks = new Set<Check>()

export function registerExitCheck(check: Check): () => void {
  checks.add(check)
  return () => checks.delete(check)
}

function currentRisks(): Set<ExitRisk> {
  const risks = new Set<ExitRisk>()
  if (hasEditorChanges()) risks.add('files')
  if (document.querySelector('.composer-mic:is([data-recording="true"],[data-busy="true"])')) risks.add('voice')
  for (const check of checks) for (const risk of check.risks()) risks.add(risk)
  return risks
}

let deciding = false

/** Stop before services are torn down. Never treat a slow write as a successful save. */
export async function prepareToLeave(
  kind: WindowLeave | 'restart',
  requestAttention?: () => void
): Promise<boolean> {
  if (deciding) return false
  deciding = true
  try {
    const pending = await Promise.allSettled(Array.from(checks, async check => await check.prepare?.()))
    const risks = currentRisks()
    if (pending.some(result => result.status === 'rejected' || result.value === false)) risks.add('history')
    if (!risks.size) return true
    requestAttention?.()
    const [title, confirm] = kind === 'restart' ? ['Перезапустить Zipply?', 'Перезапустить']
      : kind === 'quit' ? ['Выйти из Zipply?', 'Выйти'] : ['Закрыть окно?', 'Закрыть']
    const agreed = await askDecision({
      title, confirm, detail: Array.from(risks, key => warnings[key]).join(' '), danger: true
    })
    // Another window or an async operation may have created an additional risk.
    return agreed && [...currentRisks()].every(key => risks.has(key))
  } finally {
    deciding = false
  }
}

export function bindWindowLifecycle(): void {
  const native = window.api?.onWindowLeave
  native?.(prepareToLeave)
  window.addEventListener('beforeunload', event => {
    // Non-standard routes such as reload, which bypass the close menu.
    if (!(native ? currentRisks().size : hasEditorChanges())) return
    event.preventDefault()
    event.returnValue = true
  })
}
