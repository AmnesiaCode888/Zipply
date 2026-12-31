import { apiErrorCode, exhaustedLimit, formatDisplayErrorMessage } from '../../../../shared/apiError'

export function parseProviderChunk(payload: string, onUsage?: (usage: unknown) => void): any {
  let event: unknown
  try {
    event = JSON.parse(payload)
  } catch {
    throw new Error('Повреждён фрагмент ответа провайдера.')
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new Error('Неверный формат фрагмента ответа провайдера.')
  }
  // Some gateways attach final token counts to the error event itself.
  if (onUsage) {
    const frame = event as { usage?: unknown; response?: { usage?: unknown } }
    const usage = frame.usage ?? frame.response?.usage
    if (usage) onUsage(usage)
  }
  checkProviderError(event)
  return event
}

// Routers can report upstream failures inside a successful HTTP response, even
// after emitting deltas. Keep the error code so retry policy also applies here.
export function checkProviderError(payload: any): void {
  const choice = payload?.choices?.[0]
  const error = payload?.error ?? payload?.response?.error ?? choice?.error ?? choice?.delta?.error ?? choice?.message?.error
  const status = payload?.response?.status ?? payload?.status
  if (!error && payload?.type !== 'error' && payload?.type !== 'response.failed' &&
      payload?.type !== 'response.cancelled' && status !== 'failed' && status !== 'cancelled' &&
      choice?.finish_reason !== 'error' && payload?.stop_reason !== 'error' && payload?.delta?.stop_reason !== 'error') return

  const code = apiErrorCode(error, payload?.code)
  const detail = typeof error === 'string' ? error : error?.message ?? payload?.message ?? code
  const message = typeof detail === 'string' && detail.trim()
    ? formatDisplayErrorMessage(detail).slice(0, 300) : 'сбой при получении ответа'
  const numericStatus = Number(error?.status ?? error?.status_code ?? payload?.status_code ?? error?.code ?? payload?.code ?? code)
  const permanent = /^(?:invalid_request_error|invalid_api_key|authentication_error|permission_error|not_found_error|insufficient_quota|context_length_exceeded|billing_error)$/i.test(String(code))
  const reason = typeof code === 'string' && exhaustedLimit(code) ? formatDisplayErrorMessage(code) : message
  throw Object.assign(new Error(`Ошибка провайдера: ${reason}`), {
    ...(typeof code === 'string' && { code }),
    status: numericStatus >= 400 && numericStatus < 600 ? numericStatus : undefined,
    permanent
  })
}
