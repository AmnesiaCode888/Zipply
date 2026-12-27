import type { AgentRunReason } from '../../../shared/agentEvents'

export const RENDERER_INTERRUPTED = Symbol('renderer-interrupted')
// Preserve the standard AbortError. A later click must not relabel an earlier abort.
const manualStops = new WeakSet<AbortSignal>()
export function wasStoppedByUser(signal: AbortSignal): boolean {
  return manualStops.has(signal)
}

export function stopByUser(controller: AbortController): void {
  if (controller.signal.aborted) return
  manualStops.add(controller.signal)
  controller.abort()
}

// Stable numeric categories only. Never send provider text or request payloads.
export function runOutcome(reason: AgentRunReason, detail: string, error?: Error, signal?: AbortSignal): number {
  if (reason === 'cancelled') {
    if (signal && manualStops.has(signal)) return 9
    if (signal?.reason === RENDERER_INTERRUPTED) return 10
    return Number(error?.name === 'WalletApprovalCancelled')
  }
  if (reason === 'limit_rounds') return 11
  if (reason === 'limit_tokens') return 12
  if (reason === 'limit_time') return 13
  if (reason === 'no_progress') return 14
  if (reason !== 'error' && reason !== 'incomplete') return 0
  // v1 returns a machine code and a display message with underscores replaced
  // by spaces. Use the code for decisions, even if the message is localized.
  const { status, code } = (error ?? {}) as { status?: number; code?: string }
  if (status === 429) {
    if (code === 'quota_exhausted' || code === 'billing_limit_exceeded') return 16
    if (code === 'rate_limit_exceeded' || code === 'rate_limit' || code === 'rate_limited') return 17
    if (code === 'provider_rate_limit') return 19
  }
  if (status === 413 && (code === 'context_length_exceeded' || code === 'body_too_large' || code === 'provider_context_too_large')) return 18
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
  return reason === 'incomplete' ? 15 : 0
}
