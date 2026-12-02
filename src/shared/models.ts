export const DEFAULT_MODEL_CONTEXT_LENGTH = 500000

export const DEFAULT_ROUTER_MODELS = {
  model: 'zipply-1-pro',
  fastModel: 'zipply-1-lite',
  classifierModel: 'typesafe/jev-1.14',
  embeddingModel: 'text-embedding-3-small',
  voiceModel: 'faster-whisper-large-v3-turbo'
} as const

export const ROUTER_TEXT_MODEL_PRESETS: readonly string[] = [
  'zipply-1-pro',
  'zipply-1-lite',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'claude-opus-5.5',
  'claude-sonnet-5.5',
  'claude-haiku-5.5',
  'gemini-4-neon',
  'gemini-4-carbon',
  'deepseek-v4.1-flash',
  'glm-5.3',
  'kimi-k3.1-pro',
  'anthropic/claude-sonnet-4',
  'openai/gpt-4.1',
  'openai/gpt-4.1-mini',
  'google/gemini-2.5-flash',
  'deepseek/deepseek-chat'
]

export const ROUTER_CLASSIFIER_MODEL_PRESETS: readonly string[] = [
  'typesafe/jev-1.14',
  'zipply-1-lite',
  'openai/gpt-4.1-mini'
]

export const ROUTER_EMBEDDING_MODEL_PRESETS: readonly string[] = [
  'text-embedding-3-small',
  'openai/text-embedding-3-small',
  'openai/text-embedding-3-large',
  'qwen/qwen3-embedding-8b'
]

export const ROUTER_VOICE_MODEL_PRESETS: readonly string[] = [
  'gigaam-v4',
  'gigaam-v3',
  'faster-whisper-large-v3-turbo',
  'parakeet-v3',
  'faster-whisper-small',
  'x-ai/grok-stt-2.0',
  'google/gemini-2.5-flash',
  'openai/gpt-4o-audio-preview',
  'openai/gpt-4o-mini-transcribe',
  'whisper-1',
  'whisper-large-v3'
]

export const MODEL_CONTEXT_LENGTHS: Record<string, number> = {
  'zipply-1-pro': 500000,
  'zipply-1-lite': 500000,
  'deepseek-v4-1-flash-1017-uncensored': 500000,
  'glm-5-3-flash-uncensored': 500000,
  'zipply-ultra': 500000,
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
  if (/^(?:gpt-4\.1|gemini-(?:1\.5|2|3))/.test(bare)) return 1000000
  if (/^(?:claude-|o[134](?:$|[-._])|gpt-5|codex)/.test(bare)) return 200000
  if (/^(?:gpt-4o|gpt-4-turbo|deepseek-|qwen)/.test(bare)) return 128000
  if (/^gpt-3\.5/.test(bare)) return 16384

  return DEFAULT_MODEL_CONTEXT_LENGTH
}
