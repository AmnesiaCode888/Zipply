import { formatModelDisplayName } from './models'
import { nativeAllowances, nativeId, nativeLimit, nativeResume, reservedNativeId, type NativeAllowance, type NativeLimit } from './native'

export type AuthMode = 'unselected' | 'zipply' | 'guest'
export type ZipplySessionStatus = 'signed_out' | 'authorizing' | 'authenticated' | 'expired'
export type ZipplyModelCategory = 'chat'

// The Worker serves OAuth and code on the same origin. Bearer requests reject cross-origin redirects.
export const ZIPPLY_WEB_APP_URL = 'https://zipply.my'
export const ZIPPLY_OAUTH_API_BASE_URL = ZIPPLY_WEB_APP_URL
export const ZIPPLY_OAUTH_AUTHORIZE_UI_URL = `${ZIPPLY_WEB_APP_URL}/oauth/authorize`
export const ZIPPLY_CODE_API_BASE_URL = `${ZIPPLY_OAUTH_API_BASE_URL}/api/code`
export const ZIPPLY_OAUTH_CLIENT_ID = 'zipply-code'
export const ZIPPLY_OAUTH_SCOPES = 'profile:read limits:read code:api'

export interface ZipplyCodeModel {
  accounting_group?: 'zipply-native'
  native_limit?: NativeLimit
  is_available?: boolean
  is_beta?: boolean
  resume_at_utc?: string | null
  max_output_tokens?: number
  supports_tools?: boolean
  supports_json?: boolean
  id: string
  display_name: string
  description?: string | null
  category: ZipplyModelCategory
  context_length: number
  avg_ttft_ms?: number
  avg_tokens_per_second?: number
  icon_key?: string | null
  icon_url?: string | null
  is_default?: boolean
  reasoning_levels?: string[]
  default_reasoning_effort?: string | null
  is_allowed?: boolean
  is_locked?: boolean
  required_plan_id?: string | null
  required_plan_name?: string | null
  lock_reason?: string | null
}

export interface ZipplyUserProfile {
  id: string
  displayName: string
  username: string | null
  email: string | null
  hasTelegramLinked: boolean
  hasGoogleLinked: boolean
  avatarUrl: string | null
}

export interface UsageWindowSnapshot {
  spent: number
  reserved: number
  limit: number
  resetsAt: string | null
  remainingApprox: number | null
}

export interface SubscriptionWindowSnapshot {
  window: string
  status: string
  remainingPercent: number | null
  heldPercent?: number
  usedPercent: number | null
  resetsAt: string | null
}

export interface ZipplySubscriptionSnapshot {
  planId: string | null
  planName: string | null
  expiresAt: string | null
  isBudgetPlan: boolean
  windows: SubscriptionWindowSnapshot[]
}

export interface ZipplyLimitsSnapshot {
  native?: NativeAllowance[]
  fiveHours: UsageWindowSnapshot
  week: UsageWindowSnapshot
  cycle?: UsageWindowSnapshot | null
  subscription?: ZipplySubscriptionSnapshot | null
  wallet?: { balance?: number; available: number; reserved: number } | null
  activePlanId: string | null
  activeExpiresAt: string | null
  averageCostPerRequest: number | null
  requiresTelegramLink: boolean
}

export interface UsageHistoryDay {
  date: string
  requests: number
  units: number
  tokens?: number
  missing?: number
  level: number
}

export interface UsageHistory {
  fromDate: string
  toDate: string
  timeZoneId: string
  totalRequests: number
  totalUnits: number
  activeDays: number
  currentStreakDays: number
  longestStreakDays: number
  days: UsageHistoryDay[]
}

export interface ZipplyAvatarPayload {
  profileId: string
  bytes: Uint8Array
  mimeType: string
}

export interface ZipplyDeviceFlowState {
  userCode: string
  verificationUri: string
  expiresAt: number
}

export interface ZipplyAuthState {
  authMode: AuthMode
  sessionStatus: ZipplySessionStatus
  sessionOnly?: boolean
  profile: ZipplyUserProfile | null
  avatarVersion: number
  limits: ZipplyLimitsSnapshot | null
  limitsFetchedAt?: number | null
  limitsStale?: boolean
  history?: UsageHistory | null
  models: ZipplyCodeModel[]
  modelsFetchedAt: number | null
  lastError: string | null
  deviceFlow?: ZipplyDeviceFlowState | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function mapUserDtoToProfile(raw: unknown): ZipplyUserProfile | null {
  const dto = asRecord(raw)
  if (!dto) return null
  const id = asNonEmptyString(dto.id)
  if (!id) return null
  const tg = asRecord(dto.telegramProfile)
  const google = asRecord(dto.googleProfile)
  const email = asNonEmptyString(dto.email)
  const username = asNonEmptyString(tg?.username)
  const displayName =
    asNonEmptyString(dto.displayName) ||
    asNonEmptyString(tg?.displayName) ||
    asNonEmptyString(google?.displayName) ||
    username ||
    email ||
    'Пользователь Zipply'
  const avatarUrl =
    asNonEmptyString(tg?.avatarUrl) ||
    asNonEmptyString(dto.avatarUrl) ||
    asNonEmptyString(google?.avatarUrl)
  return {
    id,
    displayName,
    username,
    email,
    hasTelegramLinked: dto.hasTelegramLinked === true,
    hasGoogleLinked: dto.hasGoogleLinked === true,
    avatarUrl
  }
}

function mapWindowSnapshot(raw: unknown): UsageWindowSnapshot {
  const win = asRecord(raw)
  return {
    spent: asFiniteNumber(win?.spent, 0),
    reserved: asFiniteNumber(win?.reserved, 0),
    limit: asFiniteNumber(win?.limit, 0),
    resetsAt: asNonEmptyString(win?.resetsAt),
    remainingApprox: typeof win?.remainingApprox === 'number' && Number.isFinite(win.remainingApprox)
      ? win.remainingApprox
      : null
  }
}

export function mapUsageLimitsDtoToSnapshot(raw: unknown): ZipplyLimitsSnapshot | null {
  const dto = asRecord(raw)
  if (!dto) return null
  const active = asRecord(dto.active)
  const subRaw = asRecord(dto.subscription)
  const walletRaw = asRecord(dto.wallet)
  // Some older servers return only the legacy windows. An empty object or
  // a malformed wallet must not turn a previous balance into a fresh zero.
  if (dto.wallet != null && (!walletRaw || !Number.isFinite(walletRaw.available) ||
    (walletRaw.balance != null && !Number.isFinite(walletRaw.balance)) ||
    (walletRaw.reserved != null && !Number.isFinite(walletRaw.reserved)))) return null
  if (!walletRaw && !Array.isArray(subRaw?.windows) &&
    ![dto.fiveHours, dto.week, dto.cycle].some(w => Number.isFinite(asRecord(w)?.limit))) return null
  const rawSubWindows = Array.isArray(subRaw?.windows) ? subRaw.windows : []
  const subscription: ZipplySubscriptionSnapshot | null = subRaw
    ? {
        planId: asNonEmptyString(subRaw.planId),
        planName: asNonEmptyString(subRaw.planName),
        expiresAt: asNonEmptyString(subRaw.expiresAt),
        isBudgetPlan: subRaw.isBudgetPlan === true,
        windows: rawSubWindows
          .map((item): SubscriptionWindowSnapshot | null => {
            const w = asRecord(item)
            const windowName = asNonEmptyString(w?.window)
            if (!windowName) return null
            const rem = typeof w?.remainingPercent === 'number' && Number.isFinite(w.remainingPercent)
              ? w.remainingPercent
              : null
            const used = typeof w?.usedPercent === 'number' && Number.isFinite(w.usedPercent)
              ? w.usedPercent
              : rem !== null
                ? Math.max(0, Math.min(100, 100 - rem))
                : null
            return {
              window: windowName,
              status: asNonEmptyString(w?.status) || 'active',
              remainingPercent: rem,
              ...(typeof w?.heldPercent === 'number' && w.heldPercent>0 ? {heldPercent:w.heldPercent} : {}),
              usedPercent: used,
              resetsAt: asNonEmptyString(w?.resetsAt)
            }
          })
          .filter((item): item is SubscriptionWindowSnapshot => item !== null)
      }
    : null
  const wallet = walletRaw
    ? {
        ...(typeof walletRaw.balance === 'number' && Number.isFinite(walletRaw.balance)
          ? { balance: walletRaw.balance } : {}),
        available: asFiniteNumber(walletRaw.available, 0),
        reserved: asFiniteNumber(walletRaw.reserved, 0)
      }
    : null
  return {
    ...(Array.isArray(dto.native) ? { native: nativeAllowances(dto.native) } : {}),
    fiveHours: mapWindowSnapshot(dto.fiveHours),
    week: mapWindowSnapshot(dto.week),
    ...(dto.cycle ? { cycle: mapWindowSnapshot(dto.cycle) } : {}),
    ...(subscription ? { subscription } : {}),
    ...(wallet ? { wallet } : {}),
    activePlanId: asNonEmptyString(active?.planId) || subscription?.planId || null,
    activeExpiresAt: asNonEmptyString(active?.expiresAt ?? active?.expiresAtUtc) || subscription?.expiresAt || null,
    averageCostPerRequest: typeof dto.averageCostPerRequest === 'number' && Number.isFinite(dto.averageCostPerRequest)
      ? dto.averageCostPerRequest
      : null,
    requiresTelegramLink: dto.requiresTelegramLink === true
  }
}

function normalizeModelCategory(_raw: unknown): ZipplyModelCategory {
  return 'chat'
}

export function isModelLocked(model?: Pick<ZipplyCodeModel, 'is_locked' | 'is_allowed'> | null): boolean {
  return Boolean(model && (model.is_locked === true || model.is_allowed === false))
}

export function formatModelLockMessage(
  model?: Pick<ZipplyCodeModel, 'is_locked' | 'is_allowed' | 'lock_reason' | 'required_plan_name'> | null
): string {
  if (!isModelLocked(model)) return ''
  const reason = typeof model?.lock_reason === 'string' ? model.lock_reason.trim() : ''
  if (reason) return reason
  const planName = typeof model?.required_plan_name === 'string' ? model.required_plan_name.trim() : ''
  return planName ? `Доступно на тарифе ${planName} и выше` : 'Недоступно на текущем тарифе'
}

export function formatModelPerformance(model?: ZipplyCodeModel): string {
  const rate = model?.avg_tokens_per_second
  const delay = model?.avg_ttft_ms
  const parts: string[] = []
  if (rate) parts.push(rate.toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' ток/с')
  if (delay) parts.push(delay < 1000 ? Math.round(delay) + ' мс' : (delay / 1000).toFixed(1).replace('.', ',') + ' с')
  return parts.length ? 'В среднем ' + parts.join(' · ') : ''
}

export function normalizeCodeModelsResponse(raw: unknown): ZipplyCodeModel[] {
  const obj = asRecord(raw)
  const list = Array.isArray(raw) ? raw : Array.isArray(obj?.data) ? obj.data : []
  const models: ZipplyCodeModel[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const rec = asRecord(item)
    const id = asNonEmptyString(rec?.id)
    if (!id || seen.has(id)) continue
    const balance = rec?.accounting_group === 'zipply-native' && nativeId(id) ? nativeLimit(rec.native_limit) : undefined
    const output = asFiniteNumber(rec?.max_output_tokens)
    if ((reservedNativeId(id) || rec?.accounting_group === 'zipply-native') &&
        (!balance || !Number.isSafeInteger(output) || output < 1)) continue
    seen.add(id)
    const rawLevels = Array.isArray(rec?.reasoning_levels)
      ? rec.reasoning_levels
      : Array.isArray(rec?.reasoning_efforts)
        ? rec.reasoning_efforts
        : null
    const caps = asRecord(rec?.capabilities)
    const levels = rawLevels
      ? rawLevels.filter((lv): lv is string => typeof lv === 'string' && lv.trim().length > 0).map(lv => lv.trim())
      : caps?.reasoning === true
        ? ['low', 'medium', 'high']
        : undefined
    const contextLen = typeof rec?.context_length === 'number' && Number.isFinite(rec.context_length) && rec.context_length > 0
      ? Math.floor(rec.context_length)
      : 0
    const explicitLocked = rec?.is_locked === true || rec?.is_locked === 'true'
    const explicitAllowed = rec?.is_allowed !== undefined
      ? rec.is_allowed === true || rec.is_allowed === 'true'
      : undefined
    const isLocked = explicitLocked || explicitAllowed === false
    const isAllowed = explicitAllowed !== undefined ? explicitAllowed : !isLocked
    const requiredPlanId = asNonEmptyString(rec?.required_plan_id)
    const requiredPlanName = asNonEmptyString(rec?.required_plan_name)
    const lockReason = asNonEmptyString(rec?.lock_reason)

    const rawCategory = typeof rec?.category === 'string' ? rec.category.trim().toLowerCase() : ''
    if (
      rawCategory === 'classifier' ||
      rawCategory === 'classifiers' ||
      rawCategory === 'decisions' ||
      rawCategory === 'embeddings' ||
      rawCategory === 'embedding'
    ) {
      continue
    }
    models.push({
      id,
      display_name: formatModelDisplayName(id, asNonEmptyString(rec?.display_name)),
      description: asNonEmptyString(rec?.description),
      category: normalizeModelCategory(rec?.category),
      context_length: contextLen,
      ...(balance && {
        accounting_group: 'zipply-native' as const, native_limit: balance, max_output_tokens: output,
        is_available: rec?.is_available === true, is_beta: rec?.is_beta !== false,
        resume_at_utc: rec?.is_available === true ? null : nativeResume(rec?.resume_at_utc),
        supports_tools: rec?.supports_tools === true, supports_json: rec?.supports_json === true
      }),
      ...(typeof rec?.avg_ttft_ms === 'number' && Number.isFinite(rec.avg_ttft_ms) && rec.avg_ttft_ms > 0
        ? { avg_ttft_ms: rec.avg_ttft_ms } : {}),
      ...(typeof rec?.avg_tokens_per_second === 'number' && Number.isFinite(rec.avg_tokens_per_second) && rec.avg_tokens_per_second > 0
        ? { avg_tokens_per_second: rec.avg_tokens_per_second } : {}),
      icon_key: asNonEmptyString(rec?.icon_key),
      icon_url: asNonEmptyString(rec?.icon_url),
      is_default: rec?.is_default === true,
      ...(levels && levels.length > 0 ? { reasoning_levels: levels } : {}),
      default_reasoning_effort: asNonEmptyString(rec?.default_reasoning_effort),
      ...(isLocked || explicitAllowed !== undefined ? { is_locked: isLocked, is_allowed: isAllowed } : {}),
      ...(requiredPlanId ? { required_plan_id: requiredPlanId } : {}),
      ...(requiredPlanName ? { required_plan_name: requiredPlanName } : {}),
      ...(lockReason ? { lock_reason: lockReason } : {})
    })
  }
  return models
}
