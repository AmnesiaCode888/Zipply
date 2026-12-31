/** Public desktop contract only. Entitlements and admission are resolved by the gateway. */
export interface NativeLimit {
  group: 'zipply-native'
  unit: 'percent'
  usedPercent: number
  heldPercent: number
  remainingPercent: number
  resetsAtUtc: string
  allowFlex: boolean
}

export interface NativeAllowance {
  id: string
  name: string
  balance: NativeLimit
  online?: boolean
  resumeAtUtc?: string | null
  is_beta?: boolean
}

export interface NativeQueue {
  position: number
  waiting: number
  running: number
  slots: number
  waitSeconds: number
  flex: boolean
}

export function reservedNativeId(id: unknown): boolean {
  return typeof id === 'string' && /(?:^|[\s/:])zipply[-_ /:]?(?:native|[0-9])/i.test(id.trim())
}

export function nativeId(id: unknown): id is string {
  return typeof id === 'string' && /^zipply-(?:native-|[0-9]+-)[a-z0-9][a-z0-9-]{0,62}$/.test(id)
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function nativeLimit(raw: unknown): NativeLimit | undefined {
  if (!record(raw)) return
  const { group, unit, usedPercent, heldPercent, remainingPercent, resetsAtUtc, allowFlex } = raw
  const pct = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 100
  if (
    group !== 'zipply-native' ||
    unit !== 'percent' ||
    !pct(usedPercent) ||
    !pct(heldPercent) ||
    !pct(remainingPercent) ||
    Math.abs(usedPercent + heldPercent + remainingPercent - 100) > 0.01 ||
    typeof resetsAtUtc !== 'string' ||
    !Number.isFinite(Date.parse(resetsAtUtc))
  )
    return
  return { group, unit, usedPercent, heldPercent, remainingPercent, resetsAtUtc, allowFlex: allowFlex === true }
}

export function nativeResume(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null
}

export function nativeAllowances(raw: unknown): NativeAllowance[] {
  return !Array.isArray(raw)
    ? []
    : raw.flatMap((item) => {
        if (!record(item) || !nativeId(item.id) || typeof item.name !== 'string' || !item.name.trim()) return []
        const balance = nativeLimit(item.balance)
        return balance
          ? [
              {
                id: item.id,
                name: item.name,
                balance,
                is_beta: item.is_beta !== false,
                ...(typeof item.online === 'boolean' && {
                  online: item.online,
                  resumeAtUtc: item.online ? null : nativeResume(item.resumeAtUtc)
                })
              }
            ]
          : []
      })
}

export function nativeQueue(raw: unknown): NativeQueue | undefined {
  if (!record(raw)) return
  const { position, waiting, running, slots, waitSeconds, flex } = raw
  if (count(position) && count(waiting) && count(running) && count(slots) && count(waitSeconds)) {
    return { position, waiting, running, slots, waitSeconds, flex: flex === true }
  }
  return undefined
}

export const NATIVE_ACCESS_LOST =
  'Нет доступа к выбранной модели. История сохранена. Проверьте права или выберите другую модель вручную.'
export const NATIVE_OFFLINE = 'Сервер модели временно недоступен. Попробуйте позже. Внешний баланс не расходуется.'
export const NATIVE_TEXT_ONLY =
  'Эта модель работает только с текстом. Уберите изображения и другие медиа или откройте новый чат.'
