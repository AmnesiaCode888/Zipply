export const DEFAULT_MODEL_CONTEXT_LENGTH = 500000

export type ModelCensorship = 'uncensored' | 'censored'
export type ModelCompanyId = 'zipply' | 'openai' | 'anthropic' | 'google' | 'moonshot' | 'zai' | 'other'
export type ModelCatalogStatus = 'anonymous' | 'ready' | 'stale' | 'error'

export interface CatalogModelOption {
  id: string
  displayName: string
  shortName: string
  description: string
  companyId: ModelCompanyId
  companyName: string
  censorship: ModelCensorship
  isAvailable: boolean
  isDefault: boolean
  reasoningLevels: string[]
  defaultReasoningEffort: string | null
}

export interface ModelCompanyGroup {
  companyId: ModelCompanyId
  companyName: string
  models: CatalogModelOption[]
}

export interface ModelCatalogSnapshot {
  models: CatalogModelOption[]
  status: ModelCatalogStatus
  fetchedAt: number | null
  stale: boolean
  error: string | null
}

export const DEFAULT_ZIPPLY_MODEL_ID = 'deepseek-v4-1-flash-1017-uncensored'
export const DEFAULT_ZIPPLY_REASONING_EFFORT = 'high'

export const COMPANY_ORDER: readonly ModelCompanyId[] = [
  'openai',
  'anthropic',
  'google',
  'moonshot',
  'zai',
  'other'
] as const

export const COMPANY_LABELS: Record<ModelCompanyId, string> = {
  zipply: 'Zipply',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  moonshot: 'Moonshot',
  zai: 'Z.ai',
  other: 'Другие'
}

export const ZIPPLY_FALLBACK_MODELS: readonly CatalogModelOption[] = [
  {
    id: 'deepseek-v4-1-flash-1017-uncensored',
    displayName: 'Zipply Pro',
    shortName: 'Pro',
    description: 'Без цензуры (100%)',
    companyId: 'zipply',
    companyName: 'Zipply',
    censorship: 'uncensored',
    isAvailable: true,
    isDefault: true,
    reasoningLevels: ['off', 'low', 'high', 'max'],
    defaultReasoningEffort: 'high'
  },
  {
    id: 'glm-5-3-flash-uncensored',
    displayName: 'Zipply Lite',
    shortName: 'Lite',
    description: 'Цензура снята ~на 80%',
    companyId: 'zipply',
    companyName: 'Zipply',
    censorship: 'uncensored',
    isAvailable: true,
    isDefault: false,
    reasoningLevels: ['off', 'low', 'high', 'max'],
    defaultReasoningEffort: 'high'
  },
  {
    id: 'zipply-ultra',
    displayName: 'Zipply Ultra',
    shortName: 'Ultra',
    description: 'Скоро появится',
    companyId: 'zipply',
    companyName: 'Zipply',
    censorship: 'uncensored',
    isAvailable: false,
    isDefault: false,
    reasoningLevels: ['off', 'low', 'high', 'max'],
    defaultReasoningEffort: 'high'
  }
] as const

const LEGACY_MODEL_MAP: Record<string, string> = {
  base: DEFAULT_ZIPPLY_MODEL_ID,
  pro: DEFAULT_ZIPPLY_MODEL_ID,
  max: DEFAULT_ZIPPLY_MODEL_ID,
  ultra: DEFAULT_ZIPPLY_MODEL_ID,
  low: 'glm-5-3-flash-uncensored',
  'zipply-pro': DEFAULT_ZIPPLY_MODEL_ID,
  'zipply-lite': 'glm-5-3-flash-uncensored'
}

const ZIPPLY_IDS = new Set([
  'deepseek-v4-1-flash-1017-uncensored',
  'glm-5-3-flash-uncensored',
  'zipply-ultra',
  'zipply-pro',
  'zipply-lite'
])

const EFFORT_LABELS: Record<string, string> = {
  off: 'Без рассуждений',
  minimal: 'Минимальное',
  low: 'Лёгкое',
  medium: 'Среднее',
  high: 'Глубокое',
  xhigh: 'Усиленное',
  max: 'Максимум'
}

const EFFORT_FALLBACK_PREFERENCES: Record<string, readonly string[]> = {
  off: ['low', 'minimal', 'medium', 'high', 'xhigh', 'max'],
  minimal: ['low', 'off', 'medium', 'high', 'xhigh', 'max'],
  low: ['minimal', 'medium', 'off', 'high', 'xhigh', 'max'],
  medium: ['high', 'low', 'xhigh', 'max', 'minimal', 'off'],
  high: ['medium', 'xhigh', 'max', 'low', 'minimal', 'off'],
  xhigh: ['max', 'high', 'medium', 'low', 'minimal', 'off'],
  max: ['xhigh', 'high', 'medium', 'low', 'minimal', 'off']
}

export const MODEL_CONTEXT_LENGTHS: Record<string, number> = {
  'deepseek-v4-1-flash-1017-uncensored': 500000,
  'glm-5-3-flash-uncensored': 500000,
  'zipply-ultra': 500000,
  'gemini-4-neon': 1000000,
  'gemini-4-hydrogen': 1000000,
  'gemini-4-carbon': 1000000,
  'openai-gpt-62-astra': 200000,
  'openai-gpt-62-sol': 200000,
  'kimi-k3-1-pro': 200000,
  'claude-fable-5-2': 200000,
  'claude-sonnet-5-5': 200000,
  'claude-opus-5-5': 200000,
  'z-ai-glm-5-3': 200000,
  'z-ai-glm-5-3-flash': 200000,
  'gpt-4o': 128000,
  'gpt-4o-mini': 128000,
  'gpt-4-turbo': 128000,
  'gpt-4.1': 1000000,
  'gpt-4.1-mini': 1000000,
  'gpt-4.1-nano': 1000000,
  'gpt-3.5-turbo': 16384,
  'o1': 200000,
  'o3': 200000,
  'o3-mini': 200000,
  'o4-mini': 200000,
  'gpt-5': 200000,
  'claude-3-5-sonnet': 200000,
  'claude-3-7-sonnet': 200000,
  'claude-sonnet-4': 200000,
  'claude-opus-4': 200000,
  'gemini-1.5-pro': 1000000,
  'gemini-2.0-flash': 1000000,
  'gemini-2.5-pro': 1000000,
  'gemini-2.5-flash': 1000000,
  'deepseek-chat': 128000,
  'deepseek-reasoner': 128000
}

export function getModelContextLength(model?: string, explicitOverride?: number): number {
  if (typeof explicitOverride === 'number' && Number.isFinite(explicitOverride) && explicitOverride > 0) {
    return Math.floor(explicitOverride)
  }
  const normalized = (model || '').trim().toLowerCase().replace(/^models\//, '')
  if (!normalized) return DEFAULT_MODEL_CONTEXT_LENGTH

  const slashIdx = normalized.indexOf('/')
  const bare = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized
  if (MODEL_CONTEXT_LENGTHS[normalized]) return MODEL_CONTEXT_LENGTHS[normalized]
  if (MODEL_CONTEXT_LENGTHS[bare]) return MODEL_CONTEXT_LENGTHS[bare]

  if (/^deepseek-v4/.test(bare)) return 500000
  if (/^glm-5/.test(bare)) return 500000
  if (/^(?:gpt-4\.1|gemini-(?:1\.5|2|3|4))/.test(bare)) return 1000000
  if (/^(?:claude-|o[134](?:$|[-._])|gpt-5|openai-gpt-6|kimi-k3|z-ai-glm-5|codex)/.test(bare)) return 200000
  if (/^(?:gpt-4o|gpt-4-turbo|deepseek-|qwen)/.test(bare)) return 128000
  if (/^gpt-3\.5/.test(bare)) return 16384

  return DEFAULT_MODEL_CONTEXT_LENGTH
}

/**
 * Infers the company identifier for a catalog model ID.
 */
export function inferModelCompany(modelId: string): ModelCompanyId {
  const id = modelId.trim().toLowerCase()
  if (ZIPPLY_IDS.has(id)) return 'zipply'
  if (/^(?:openai-|gpt-|o[134](?:$|[-._])|codex)/.test(id)) return 'openai'
  if (/^claude-/.test(id)) return 'anthropic'
  if (/^gemini-/.test(id)) return 'google'
  if (/^(?:kimi-|moonshot-)/.test(id)) return 'moonshot'
  if (/^z-ai-/.test(id)) return 'zai'
  return 'other'
}

/**
 * Normalizes a reasoning effort label (`none`/`disabled` -> `off`).
 */
export function normalizeReasoningLevel(level?: string | null): string {
  if (typeof level !== 'string') return ''
  const normalized = level.trim().toLowerCase()
  if (!normalized) return ''
  if (normalized === 'none' || normalized === 'disabled') return 'off'
  return normalized
}

export function normalizeReasoningLevels(levels: unknown): string[] {
  if (!Array.isArray(levels)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of levels) {
    const normalized = normalizeReasoningLevel(typeof raw === 'string' ? raw : '')
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

export function getReasoningEffortTitle(level: string): string {
  const normalized = normalizeReasoningLevel(level)
  return EFFORT_LABELS[normalized] || normalized
}

/**
 * Computes a compact label suitable for the composer trigger button.
 */
export function formatModelShortName(id: string, displayName: string, companyId: ModelCompanyId): string {
  if (companyId === 'zipply') {
    const known = ZIPPLY_FALLBACK_MODELS.find(item => item.id === id)
    if (known) return known.shortName
  }

  let label = displayName.trim() || id.trim()
  label = label.replace(/^(?:OpenAI|Anthropic|Google|Moonshot|Z\.ai|Z-AI)\s+/i, '').trim()
  if (companyId === 'anthropic') {
    const stripped = label.replace(/^Claude\s+/i, '').trim()
    if (stripped) label = stripped
  }
  return label || displayName.trim() || id.trim()
}

/**
 * Normalizes the `/api/code/models` list into typed catalog options, keeping Zipply fallback models available.
 */
export function normalizeOAuthModelsCatalog(rawList: unknown): CatalogModelOption[] {
  const zipplyModels = ZIPPLY_FALLBACK_MODELS.map(item => ({
    ...item,
    reasoningLevels: [...item.reasoningLevels]
  }))
  const externalModels: CatalogModelOption[] = []
  const seenExternal = new Set<string>()

  if (Array.isArray(rawList)) {
    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      const rawId = typeof item.id === 'string' ? item.id.trim() : ''
      if (!rawId) continue

      const canonicalId = LEGACY_MODEL_MAP[rawId.toLowerCase()] || rawId
      const existingZipply = zipplyModels.find(model => model.id.toLowerCase() === canonicalId.toLowerCase())
      const parsedLevels = normalizeReasoningLevels(item.reasoning_levels ?? item.reasoningLevels)
      const rawDefault = normalizeReasoningLevel(
        typeof item.default_reasoning_effort === 'string'
          ? item.default_reasoning_effort
          : typeof item.defaultReasoningEffort === 'string'
            ? item.defaultReasoningEffort
            : null
      )

      if (existingZipply) {
        if (parsedLevels.length > 0) {
          existingZipply.reasoningLevels = parsedLevels
        }
        if (typeof item.description === 'string' && item.description.trim()) {
          existingZipply.description = item.description.trim()
        }
        if (existingZipply.reasoningLevels.length > 0) {
          existingZipply.defaultReasoningEffort = existingZipply.reasoningLevels.includes(DEFAULT_ZIPPLY_REASONING_EFFORT)
            ? DEFAULT_ZIPPLY_REASONING_EFFORT
            : (rawDefault && existingZipply.reasoningLevels.includes(rawDefault) ? rawDefault : existingZipply.reasoningLevels[0])
        } else {
          existingZipply.defaultReasoningEffort = null
        }
        continue
      }

      const dedupeKey = canonicalId.toLowerCase()
      if (seenExternal.has(dedupeKey)) continue
      seenExternal.add(dedupeKey)

      const companyId = inferModelCompany(canonicalId)
      const companyName = COMPANY_LABELS[companyId]
      const rawDisplayName = typeof item.display_name === 'string' && item.display_name.trim()
        ? item.display_name.trim()
        : typeof item.displayName === 'string' && item.displayName.trim()
          ? item.displayName.trim()
          : canonicalId
      const rawDescription = typeof item.description === 'string' && item.description.trim()
        ? item.description.trim()
        : `${companyName} · с цензурой`
      const defaultEffort = parsedLevels.length === 0
        ? null
        : (rawDefault && parsedLevels.includes(rawDefault) ? rawDefault : parsedLevels[0])

      externalModels.push({
        id: canonicalId,
        displayName: rawDisplayName,
        shortName: formatModelShortName(canonicalId, rawDisplayName, companyId),
        description: rawDescription,
        companyId,
        companyName,
        censorship: 'censored',
        isAvailable: item.isAvailable !== false,
        isDefault: Boolean(item.is_default ?? item.isDefault),
        reasoningLevels: parsedLevels,
        defaultReasoningEffort: defaultEffort
      })
    }
  }

  return [...zipplyModels, ...externalModels]
}

/**
 * Groups available censored models by company in display order, omitting empty companies.
 */
export function groupCensoredModelsByCompany(models: readonly CatalogModelOption[]): ModelCompanyGroup[] {
  const byCompany = new Map<ModelCompanyId, CatalogModelOption[]>()
  for (const model of models) {
    if (model.censorship !== 'censored' || !model.isAvailable) continue
    const list = byCompany.get(model.companyId)
    if (list) list.push(model)
    else byCompany.set(model.companyId, [model])
  }

  const groups: ModelCompanyGroup[] = []
  for (const companyId of COMPANY_ORDER) {
    const companyModels = byCompany.get(companyId)
    if (companyModels && companyModels.length > 0) {
      groups.push({
        companyId,
        companyName: COMPANY_LABELS[companyId],
        models: companyModels
      })
    }
  }
  return groups
}

/**
 * Resolves a model ID (including legacy aliases) to an available model in the catalog.
 */
export function resolveCatalogModel(
  models: readonly CatalogModelOption[],
  modelId?: string
): CatalogModelOption {
  const pool = models.length > 0 ? models : ZIPPLY_FALLBACK_MODELS
  const raw = (modelId || '').trim()
  const mappedId = LEGACY_MODEL_MAP[raw.toLowerCase()] || raw
  const matched = pool.find(m => m.id.toLowerCase() === mappedId.toLowerCase() && m.isAvailable)
  if (matched) return matched

  return (
    pool.find(m => m.id === DEFAULT_ZIPPLY_MODEL_ID && m.isAvailable) ||
    pool.find(m => m.isAvailable) ||
    ZIPPLY_FALLBACK_MODELS[0]
  )
}

/**
 * Resolves a valid reasoning effort supported by the given model, or `null` if the model does not support reasoning_effort.
 */
export function resolveSupportedReasoningEffort(
  model: Pick<CatalogModelOption, 'reasoningLevels' | 'defaultReasoningEffort'>,
  preferred?: string | null
): string | null {
  const levels = model.reasoningLevels
  if (!Array.isArray(levels) || levels.length === 0) return null

  const normalizedPreferred = normalizeReasoningLevel(preferred)
  if (normalizedPreferred && levels.includes(normalizedPreferred)) {
    return normalizedPreferred
  }

  if (normalizedPreferred) {
    const candidates = EFFORT_FALLBACK_PREFERENCES[normalizedPreferred] || []
    for (const candidate of candidates) {
      if (levels.includes(candidate)) return candidate
    }
  }

  const normalizedDefault = normalizeReasoningLevel(model.defaultReasoningEffort)
  if (normalizedDefault && levels.includes(normalizedDefault)) {
    return normalizedDefault
  }

  return levels[0]
}

export function createFallbackModelCatalogSnapshot(
  status: ModelCatalogStatus = 'anonymous',
  error: string | null = null
): ModelCatalogSnapshot {
  return {
    models: ZIPPLY_FALLBACK_MODELS.map(m => ({ ...m, reasoningLevels: [...m.reasoningLevels] })),
    status,
    fetchedAt: null,
    stale: false,
    error
  }
}
