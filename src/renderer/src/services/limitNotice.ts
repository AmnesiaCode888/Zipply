import type { ZipplyAuthState } from '../../../shared/auth'
import { reservedNativeId } from '../../../shared/native'
import { quotaPeriod } from './usage'

const dismissed = new Map<string, string>()

let snapshot: ZipplyAuthState | undefined
const paused = new Set<string>()
let lastLimits = ''

export function setPausedNotice(request:string, blocked:boolean) {
  if (blocked) paused.add(request)
  else paused.delete(request)
  if (snapshot) render(snapshot)
}

export function syncModelNotice(): void {
  if (snapshot) render(snapshot)
}

export function syncLimitNotice(state: ZipplyAuthState): void {
  if (snapshot?.profile?.id !== state.profile?.id) paused.clear()
  snapshot = state
  const signature = JSON.stringify([state.profile?.id,state.limits?.wallet,state.limits?.subscription?.windows])
  if (signature !== lastLimits) {
    lastLimits = signature
    window.dispatchEvent(new Event('zipply:limits-update'))
  }
  render(state)
}

function render(state: ZipplyAuthState): void {
  const notice = document.getElementById('limit-notice')
  const button = notice?.querySelector('button')
  if (!notice || !button) return
  const account = state.profile?.id
  if (!account || state.authMode !== 'zipply' || state.sessionStatus !== 'authenticated') {
    notice.hidden = true
    return
  }
  const key = 'zipply-limit:' + account
  // A paused turn has its own, more precise message. Never override it
  // with a stale account-wide warning or reset the period dismissal.
  if (paused.size || reservedNativeId(document.getElementById('composer-model')?.dataset?.modelId)) {
    notice.hidden = true
    return
  }
  const wallet = state.limits?.wallet
  const positive = (wallet?.balance ?? ((wallet?.available ?? 0) + (wallet?.reserved ?? 0))) > 0
  const period = positive ? null : quotaPeriod(state.limits?.subscription)
  if (!period) {
    notice.hidden = true
    if (state.limits && !state.limitsStale) {
      dismissed.delete(key)
      try { localStorage.removeItem(key) } catch { /* Session-only dismissal */ }
    }
    return
  }
  let hidden = dismissed.get(key)
  try { hidden ??= localStorage.getItem(key) ?? undefined } catch { /* Session-only dismissal */ }
  notice.hidden = hidden === period
  button.onclick = () => {
    notice.hidden = true
    dismissed.set(key, period)
    try { localStorage.setItem(key, period) } catch { /* Session-only dismissal */ }
  }
}
