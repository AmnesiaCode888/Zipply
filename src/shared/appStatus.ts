export type AppServiceMode = 'operational' | 'degraded' | 'maintenance'
export type AppComponentStatus = 'operational' | 'degraded' | 'outage' | 'maintenance'
export type AppAnnouncementSeverity = 'info' | 'warning' | 'critical' | 'maintenance'

export interface AppServiceComponent {
  id: string
  label: string
  status: AppComponentStatus
  note?: string
}

export interface AppAnnouncement {
  id: string
  severity: AppAnnouncementSeverity
  title: string
  body: string
  dismissible: boolean
  ctaLabel?: string
  ctaUrl?: string
  minVersion?: string
  maxVersion?: string
  startsAt?: number | null
  endsAt?: number | null
}

export interface AppStatusSnapshot {
  mode: AppServiceMode
  blockRequests: boolean
  title: string
  message: string
  etaAt: number | null
  services: AppServiceComponent[]
  announcements: AppAnnouncement[]
  updatedAt: number
  /** Time of the last successful status check. */
  checkedAt: number | null
  /** Time of the most recent completed check, including failures. */
  attemptedAt: number | null
  reachable: boolean
  error: string | null
}

export const ZIPPLY_STATUS_API_URL = 'https://zipply.my/api/app/status'
export const ZIPPLY_FALLBACK_STATUS_URL = 'https://api.zipply.my/api/app/status'

const MODES = new Set<AppServiceMode>(['operational', 'degraded', 'maintenance'])
const COMP_STATUSES = new Set<AppComponentStatus>(['operational', 'degraded', 'outage', 'maintenance'])
const SEVERITIES = new Set<AppAnnouncementSeverity>(['info', 'warning', 'critical', 'maintenance'])

function safeHttps(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = new URL(raw.trim())
    return parsed.protocol === 'https:' ? parsed.toString() : undefined
  } catch {
    return undefined
  }
}

export function createDefaultAppStatus(): AppStatusSnapshot {
  return {
    mode: 'operational',
    blockRequests: false,
    title: '',
    message: '',
    etaAt: null,
    services: [],
    announcements: [],
    updatedAt: 0,
    checkedAt: null,
    attemptedAt: null,
    reachable: false,
    error: null
  }
}

export function normalizeAppStatusDto(raw: unknown, checkedAt = Date.now()): AppStatusSnapshot {
  const dto = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null
  if (!dto || !MODES.has(dto.mode as AppServiceMode) ||
      (dto.mode === 'maintenance' && typeof dto.blockRequests !== 'boolean')) {
    return { ...createDefaultAppStatus(), attemptedAt: checkedAt, error: 'Некорректный ответ статуса.' }
  }
  const mode = dto.mode as AppServiceMode
  const services: AppServiceComponent[] = Array.isArray(dto.services)
    ? dto.services
        .map((item): AppServiceComponent | null => {
          if (!item || typeof item !== 'object') return null
          const rec = item as Record<string, unknown>
          const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim().slice(0, 32) : ''
          const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim().slice(0, 80) : ''
          const stRaw = rec.status as AppComponentStatus
          if (!id || !label || !COMP_STATUSES.has(stRaw)) return null
          const status = stRaw
          const note = typeof rec.note === 'string' && rec.note.trim() ? rec.note.trim().slice(0, 200) : undefined
          return { id, label, status, ...(note ? { note } : {}) }
        })
        .filter((x): x is AppServiceComponent => x !== null)
    : []

  const announcements: AppAnnouncement[] = Array.isArray(dto.announcements)
    ? dto.announcements
        .map((item): AppAnnouncement | null => {
          if (!item || typeof item !== 'object') return null
          const rec = item as Record<string, unknown>
          const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim().slice(0, 64) : ''
          const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim().slice(0, 140) : ''
          if (!id || !title) return null
          const sevRaw = typeof rec.severity === 'string' ? rec.severity : 'info'
          const severity: AppAnnouncementSeverity = SEVERITIES.has(sevRaw as AppAnnouncementSeverity)
            ? (sevRaw as AppAnnouncementSeverity)
            : 'info'
          const body = typeof rec.body === 'string' ? rec.body.trim().slice(0, 1000) : ''
          const ctaLabel = typeof rec.ctaLabel === 'string' && rec.ctaLabel.trim() ? rec.ctaLabel.trim().slice(0, 48) : undefined
          const ctaUrl = ctaLabel ? safeHttps(rec.ctaUrl) : undefined
          return {
            id,
            severity,
            title,
            body,
            dismissible: rec.dismissible !== false,
            ...(ctaLabel && ctaUrl ? { ctaLabel, ctaUrl } : {}),
            ...(typeof rec.minVersion === 'string' && rec.minVersion.trim() ? { minVersion: rec.minVersion.trim() } : {}),
            ...(typeof rec.maxVersion === 'string' && rec.maxVersion.trim() ? { maxVersion: rec.maxVersion.trim() } : {}),
            startsAt: typeof rec.startsAt === 'number' && Number.isFinite(rec.startsAt) ? rec.startsAt : null,
            endsAt: typeof rec.endsAt === 'number' && Number.isFinite(rec.endsAt) ? rec.endsAt : null
          }
        })
        .filter((x): x is AppAnnouncement => x !== null)
    : []

  return {
    mode,
    blockRequests: mode === 'maintenance' && dto.blockRequests === true,
    title: typeof dto.title === 'string' ? dto.title.trim().slice(0, 140) : '',
    message: typeof dto.message === 'string' ? dto.message.trim().slice(0, 1000) : '',
    etaAt: typeof dto.etaAt === 'number' && Number.isFinite(dto.etaAt) && dto.etaAt > 0 ? dto.etaAt : null,
    services,
    announcements,
    updatedAt: typeof dto.updatedAt === 'number' && Number.isFinite(dto.updatedAt) ? dto.updatedAt : 0,
    checkedAt,
    attemptedAt: checkedAt,
    reachable: true,
    error: null
  }
}

export function statusWarning(state: AppStatusSnapshot): string {
  if (state.reachable) return ''
  if (state.attemptedAt === null) return 'Проверяем статус…'
  if (state.checkedAt === null) return 'Не удалось получить статус'
  const time = new Date(state.checkedAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })
  return `Не удалось обновить статус. Данные на ${time}`
}

export function formatEtaCountdown(etaAt: number | null | undefined, now = Date.now()): string {
  if (!etaAt || !Number.isFinite(etaAt)) return ''
  const diffMs = etaAt - now
  if (diffMs <= 0) return 'скоро завершится'
  const totalMin = Math.ceil(diffMs / 60_000)
  if (totalMin < 60) return `≈ ${totalMin} мин`
  const hours = Math.floor(totalMin / 60)
  const mins = totalMin % 60
  return mins > 0 ? `≈ ${hours} ч ${mins} мин` : `≈ ${hours} ч`
}
