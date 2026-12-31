import type { ZipplyAuthState, ZipplyCodeModel } from '../../../shared/auth'
import type { NativeAllowance, NativeLimit } from '../../../shared/native'

export function percent(value: number): string {
  if (value > 0 && value < 0.01) return '<0,01%'
  if (value > 99.99 && value < 100) return '>99,99%'
  return value.toLocaleString('ru-RU', { maximumFractionDigits: 2 }) + '%'
}
export function nextWeek(balance: NativeLimit): string {
  return (
    'Сброс ' +
    new Date(balance.resetsAtUtc).toLocaleString('ru-RU', {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short'
    })
  )
}

export const modelLimitLabel = 'Модели Zipply'
export const modelLimitNote = 'На неделю · Без списаний с баланса'

// Quotas belong to the account, even while the composer is using another model.
// A shared percentage is meaningful only if the balances and reset dates agree.
export function modelAllowances(state: ZipplyAuthState) {
  if (state.authMode !== 'zipply' || state.sessionStatus !== 'authenticated') return
  const catalog = state.models?.filter(model => model.native_limit) ?? []
  const models: NativeAllowance[] = state.limits?.native?.map(entry => {
    const model = catalog.find(m => m.id === entry.id)
    return {
      ...entry,
      online: entry.online ?? model?.is_available,
      resumeAtUtc: entry.online == null ? model?.resume_at_utc : entry.resumeAtUtc,
      is_beta: entry.is_beta ?? model?.is_beta
    }
  }) ?? catalog.map(model => ({
    id: model.id, name: model.display_name, balance: model.native_limit!,
    online: model.is_available, resumeAtUtc: model.resume_at_utc, is_beta: model.is_beta
  }))
  if (!models.length) return
  const first = models[0].balance
  const same = models.every(({ balance }) =>
    balance.group === first.group && balance.remainingPercent === first.remainingPercent &&
    balance.usedPercent === first.usedPercent && balance.heldPercent === first.heldPercent &&
    Date.parse(balance.resetsAtUtc) === Date.parse(first.resetsAtUtc))
  const offline = models.filter(m => m.online === false)
  const status = models.length === 1 && offline.length ? unavailableUntil(models[0].resumeAtUtc)
    : offline.length === models.length ? 'Модели временно недоступны'
    : offline.length ? 'Некоторые модели недоступны' : ''
  return { models, balance: same ? first : null, status }
}

export function unavailableUntil(utc?: string | null): string {
  const ms = utc ? Date.parse(utc) : NaN
  const label = 'Временно недоступна'
  return ms > Date.now()
    ? label +
        ' до ' +
        new Date(ms).toLocaleTimeString('ru-RU', {
          hour: '2-digit',
          minute: '2-digit'
        })
    : label
}

export function nativeBetaBadge(): HTMLElement {
  const badge = document.createElement('span')
  badge.className = 'native-beta'
  badge.textContent = 'Beta'
  return badge
}

export function nativeSummary(model: ZipplyCodeModel): string {
  if (!model.native_limit) return ''
  return model.is_available === false
    ? unavailableUntil(model.resume_at_utc)
    : !model.native_limit.remainingPercent
      ? 'Лимит недели исчерпан'
      : 'Осталось ' + percent(model.native_limit.remainingPercent)
}

export function allowanceName(state: ZipplyAuthState, view: NativeAllowance): string {
  const model = state.models?.find(entry => entry.id === view.id)
  return [model?.display_name, view.name].find(name => name && !/^zipply[ _-]native$/i.test(name.trim()))
    || 'Модель Zipply'
}
