export const DEFAULT_MODEL_CONTEXT_LENGTH = 500000

export const DEFAULT_GUEST_MODELS = {
  model: 'gpt-4.1',
  fastModel: 'gpt-4.1-mini',
  classifierModel: 'gpt-4.1-mini',
  embeddingModel: 'text-embedding-3-small',
  voiceModel: 'faster-whisper-large-v3-turbo'
} as const

export const DEFAULT_ROUTER_MODELS = DEFAULT_GUEST_MODELS

export const GUEST_TEXT_MODEL_PRESETS: readonly string[] = [
  'gpt-4.1',
  'gpt-4.1-mini',
  'claude-sonnet-4',
  'gemini-2.5-flash',
  'deepseek-chat'
]

export const GUEST_CLASSIFIER_MODEL_PRESETS: readonly string[] = [
  'gpt-4.1-mini',
  'liquid/d1.3-ultra',
  'deepseek-chat'
]

export const GUEST_EMBEDDING_MODEL_PRESETS: readonly string[] = [
  'text-embedding-3-small',
  'text-embedding-3-large',
  'mongodb/voyage-code-4'
]

export type ModelBrandKey =
  | 'zipply'
  | 'openai'
  | 'claude'
  | 'gemini'
  | 'deepseek'
  | 'zai'
  | 'hunyuan'
  | 'minimax'
  | 'kimi'

export function resolveModelBrand(modelId: string, iconKey?: string | null): ModelBrandKey {
  const key = (iconKey || '').trim().toLowerCase()
  const target = `${key} ${modelId.trim().toLowerCase()}`
  if (/(?:^|[\s/_-])(claude|anthropic|fable)(?:$|[\s/_.-])/.test(target)) return 'claude'
  if (/(?:^|[\s/_-])(openai|gpt-|o[134](?:$|[-._])|codex)/.test(target)) return 'openai'
  if (/(?:^|[\s/_-])(gemini|google)(?:$|[\s/_.-])/.test(target)) return 'gemini'
  if (/^deepseek-(?:v4-1-flash-1017-uncensored|1)/.test(modelId.trim().toLowerCase()) || /\bzipply\b/.test(target)) {
    return 'zipply'
  }
  if (/deepseek/.test(target)) return 'deepseek'
  if (/(?:z-?ai|glm)/.test(target)) return 'zai'
  if (/(?:hunyuan|hy-4)/.test(target)) return 'hunyuan'
  if (/minimax/.test(target)) return 'minimax'
  if (/(?:kimi|moonshot)/.test(target)) return 'kimi'
  return 'zipply'
}

export function formatReasoningLabel(level: string): string {
  const clean = level.trim().toLowerCase()
  if (clean === 'off' || clean === 'none') return 'Выкл'
  if (clean === 'low') return 'Low'
  if (clean === 'medium' || clean === 'pro') return 'Pro'
  if (clean === 'high') return 'High'
  if (clean === 'max') return 'Max'
  return level.trim() || 'Pro'
}

export const MODEL_CONTEXT_LENGTHS: Record<string, number> = {
  'zipply-pro': 65536,
  'zipply-lite': 65536,
  'zipply-1-pro': 500000,
  'zipply-1-lite': 500000,
  'deepseek-v4-1-flash-1017-uncensored': 500000,
  'glm-5-3-flash-uncensored': 500000,
  'mongodb/voyage-code-4': 32000,
  'liquid/d1.3-ultra': 65536,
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
  if (/^(?:claude-|o[134](?:$|[-._])|gpt-5|gpt-6|codex)/.test(bare)) return 200000
  if (/^(?:gpt-4o|gpt-4-turbo|deepseek-|qwen)/.test(bare)) return 128000
  if (/^gpt-3\.5/.test(bare)) return 16384

  return DEFAULT_MODEL_CONTEXT_LENGTH
}
