import { fundingIssue, type ModelQuote } from '../../shared/modelQuote'
import { fitRejectedHistory } from '../../shared/contextHandoff'
import { ContextCompactor } from '../agent/core/ContextCompactor'
import type { RunJournalRecord } from '../agent/core/RunJournal'
import type { ChatConfig } from '../agent/services/chat/types'

const maxBytes = 4 * 1024 * 1024

// Mirror the local 413 recovery, without modifying the saved turn or
// uploading attachments. The actual generation still goes through admission.
function coldPreview(full: string) {
  if (Buffer.byteLength(full) <= maxBytes) return full
  const body = JSON.parse(full)
  if (!Array.isArray(body.messages)) return
  const messages = fitRejectedHistory(body.messages, (item) => ContextCompactor.isRealUserMessage(item))
  if (!messages) return
  const reduced = JSON.stringify({ ...body, messages })
  if (Buffer.byteLength(reduced) <= maxBytes) return reduced
}

export async function checkFunding(cfg: ChatConfig, pause: NonNullable<RunJournalRecord['fundingPause']>) {
  const { owner, payload, full } = pause
  const { requestTransport: send, baseUrl } = cfg
  if (!send || !baseUrl || cfg.cacheAccount !== owner || cfg.authMode !== 'zipply' || !cfg.currentAccount?.())
    return null
  const quote = (body: string) =>
    send(baseUrl.replace(/\/+$/, '') + '/quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    })
  let response = await quote(payload)
  if ([409, 413].includes(response.status) && full && cfg.currentAccount?.()) {
    await response.body?.cancel().catch(() => {})
    const cold = coldPreview(full)
    if (!cold) return null
    response = await quote(cold)
  }
  if (!response.ok || !cfg.currentAccount?.()) return null
  const result = (await response.json()) as Partial<ModelQuote> & { resetsAt?: number }
  if (!['ready', 'busy', 'exhausted'].includes(result.decision ?? '') || !cfg.currentAccount?.()) return null
  return {
    decision: result.decision,
    issue: result.decision === 'exhausted' ? fundingIssue(result) : undefined,
    resetsAt: Number.isSafeInteger(result.resetsAt) ? result.resetsAt : null,
  }
}
