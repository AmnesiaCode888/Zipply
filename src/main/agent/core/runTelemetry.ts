import type { AgentRunReason } from '../../../shared/agentEvents'

// Stable numeric categories only. Never send provider text or request payloads.
export function runOutcome(reason: AgentRunReason, detail: string, error?: Error): number {
  if (reason === 'cancelled') return Number(error?.name === 'WalletApprovalCancelled')
  if (reason !== 'error' && reason !== 'incomplete') return 0
  // v1 returns a machine code and a display message with underscores replaced
  // by spaces. Use the code for decisions, even if the message is localized.
  const { status, code } = (error ?? {}) as { status?: number; code?: string }
  if (status === 402) {
    if (code === 'task_budget_exceeded') return 4
    if (code === 'insufficient_balance' || code === 'context_budget_exceeded') return 5
    return 0
  }
  if (code === 'idempotency_conflict' || code === 'request_confirmed') return 6
  if (/Поток ответа модели оборвался/.test(detail)) return 2
  if (/пустой ответ/i.test(detail)) return 3
  if (/автоматический повтор остановлен/i.test(detail)) return 6
  if (/timeout|время ожидания/i.test(detail)) return 7
  if (/fetch failed|ECONNRESET|ENOTFOUND|network error/i.test(detail)) return 8
  return 0
}
