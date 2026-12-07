import type { ZipplyCodeModel } from './auth'

export const DEFAULT_MODEL_CONTEXT_LENGTH = 500000

export const DEFAULT_ZIPPLY_MODELS = {
  model: 'z-ai-glm-5.3-flash',
  fastModel: 'z-ai-glm-5.3-flash',
  classifierModel: 'liquid/d1.3-ultra',
  embeddingModel: 'mongodb/voyage-code-4'
} as const

export const DEFAULT_GUEST_MODELS = {
  model: 'z-ai-glm-5.3-flash',
  fastModel: 'z-ai-glm-5.3-flash',
  classifierModel: 'typesafe/jev-1.14',
  embeddingModel: 'text-embedding-3-small',
  voiceModel: 'faster-whisper-large-v3-turbo'
} as const

export const DEFAULT_ROUTER_MODELS = DEFAULT_GUEST_MODELS

export const GUEST_TEXT_MODEL_PRESETS: readonly string[] = [
  'z-ai-glm-5.3-flash',
  'gpt-4.1',
  'gpt-4.1-mini',
  'openai-gpt-62-astra',
  'openai-gpt-62-sol',
  'anthropic-claude-sonnet-5.5',
  'gemini-4-neon',
  'glm-5-3-flash-uncensored',
  'deepseek-v4-1-flash-1017-uncensored',
  'claude-sonnet-4',
  'gemini-2.5-flash',
  'deepseek-chat'
]

export const GUEST_CLASSIFIER_MODEL_PRESETS: readonly string[] = [
  'typesafe/jev-1.14',
  'liquid/d1.3-ultra'
]

export const GUEST_EMBEDDING_MODEL_PRESETS: readonly string[] = [
  'text-embedding-3-small',
  'text-embedding-3-large',
  'mongodb/voyage-code-4'
]

export const REAL_ZIPPLY_FALLBACK_MODELS: readonly ZipplyCodeModel[] = [
  {
    id: 'glm-5-3-flash-uncensored',
    display_name: 'GLM 5.3 Flash Uncensored',
    description: 'Рассуждающая кодирующая модель для агентских и ИБ-задач без фильтр-ограничений',
    category: 'chat',
    context_length: 1048576,
    is_cybersecurity: true,
    reasoning_levels: ['low', 'high', 'max'],
    default_reasoning_effort: 'high'
  },
  {
    id: 'deepseek-v4-1-flash-1017-uncensored',
    display_name: 'DeepSeek V4.1 Flash 1017 Uncensored',
    description: 'Мультимодальная MoE-модель без фильтр-ограничений для кода, анализа и ИБ-задач',
    category: 'chat',
    context_length: 1000000,
    is_cybersecurity: true,
    reasoning_levels: ['off', 'low', 'high', 'max'],
    default_reasoning_effort: 'low'
  },
  {
    id: 'deepseek-v4-1-flash-uncensored',
    display_name: 'DeepSeek V4.1 Flash Uncensored',
    description: 'Мультимодальная модель для ИБ-исследований, реверс-инжиниринга и кода без фильтр-ограничений',
    category: 'chat',
    context_length: 1000000,
    is_cybersecurity: true,
    reasoning_levels: ['off', 'low', 'high', 'max'],
    default_reasoning_effort: 'high'
  },
  {
    id: 'openai-gpt-62-astra',
    display_name: 'GPT-6.2 Astra',
    description: 'Флагман OpenAI серии GPT-6.2 для сложных инженерных проектов',
    category: 'chat',
    context_length: 1050000,
    reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
    default_reasoning_effort: 'high'
  },
  {
    id: 'openai-gpt-62-sol',
    display_name: 'GPT-6.2 Sol',
    description: 'Сбалансированная модель OpenAI GPT-6.2 для повседневных агентских задач',
    category: 'chat',
    context_length: 1050000,
    reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
    default_reasoning_effort: 'high'
  },
  {
    id: 'openai-gpt-61-terra',
    display_name: 'GPT-6.1 Terra',
    description: 'Быстрая модель для визуального рассуждения и автоматизации',
    category: 'chat',
    context_length: 1050000,
    reasoning_levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    default_reasoning_effort: 'high'
  },
  {
    id: 'openai-gpt-6-luna',
    display_name: 'GPT-6 Luna',
    description: 'Лёгкая и быстрая модель OpenAI для высокочастотных фоновых задач',
    category: 'chat',
    context_length: 1050000,
    reasoning_levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    default_reasoning_effort: 'high'
  },
  {
    id: 'anthropic-claude-opus-5.5',
    display_name: 'Claude Opus 5.5',
    description: 'Флагман Anthropic для сложного рефакторинга и долгосрочных агентских задач',
    category: 'chat',
    context_length: 1000000,
    reasoning_levels: ['off', 'low', 'high', 'max']
  },
  {
    id: 'anthropic-claude-sonnet-5.5',
    display_name: 'Claude Sonnet 5.5',
    description: 'Основная рабочая модель Anthropic для разработки и отладки',
    category: 'chat',
    context_length: 1000000,
    reasoning_levels: ['off', 'low', 'high', 'max']
  },
  {
    id: 'anthropic-claude-haiku-5.5',
    display_name: 'Claude Haiku 5.5',
    description: 'Быстрая компактная модель Anthropic для суммаризации и сабагентов',
    category: 'chat',
    context_length: 1000000,
    reasoning_levels: ['off', 'low', 'high', 'max']
  },
  {
    id: 'gemini-4-neon',
    display_name: 'Gemini 4 Neon',
    description: 'Модель Google с низкой задержкой для кода и рассуждений',
    category: 'chat',
    context_length: 1000000,
    reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
    default_reasoning_effort: 'high'
  },
  {
    id: 'gemini-4-carbon',
    display_name: 'Gemini 4 Carbon',
    description: 'Глубокое рассуждение для сложных проектов и defensive security',
    category: 'chat',
    context_length: 1000000,
    reasoning_levels: ['low', 'medium', 'high'],
    default_reasoning_effort: 'medium'
  },
  {
    id: 'gemini-4-argon',
    display_name: 'Gemini 4 Argon',
    description: 'Модель Google с единым контекстом 1M токенов',
    category: 'chat',
    context_length: 1000000,
    reasoning_levels: ['low', 'medium', 'high'],
    default_reasoning_effort: 'medium'
  },
  {
    id: 'gemini-4-hydrogen',
    display_name: 'Gemini 4 Hydrogen',
    description: 'Быстрая и экономичная модель Google для разработки',
    category: 'chat',
    context_length: 1000000,
    reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
    default_reasoning_effort: 'high'
  },
  {
    id: 'deepseek-v4.1-flash-1017',
    display_name: 'DeepSeek V4.1 Flash 1017',
    description: 'Быстрая MoE-модель DeepSeek V4.1 Flash',
    category: 'chat',
    context_length: 1048576,
    reasoning_levels: ['off', 'low', 'high', 'max']
  },
  {
    id: 'z-ai-glm-5.4',
    display_name: 'GLM 5.4',
    description: 'Флагманская Loop Transformer модель Z.ai для кода и анализа',
    category: 'chat',
    context_length: 1048576,
    reasoning_levels: ['off', 'low', 'high', 'max']
  },
  {
    id: 'z-ai-glm-5.3-flash',
    display_name: 'GLM 5.3 Flash',
    description: 'Быстрая мультимодальная модель Z.ai с контекстом 1M токенов',
    category: 'chat',
    context_length: 1048576,
    is_default: true,
    reasoning_levels: ['off', 'low', 'high', 'max'],
    default_reasoning_effort: 'high'
  },
  {
    id: 'minimax-minimax-m4',
    display_name: 'MiniMax M4',
    description: 'Открытая флагманская модель MiniMax с длинным контекстом',
    category: 'chat',
    context_length: 1000000,
    reasoning_levels: ['off', 'low', 'high', 'max']
  },
  {
    id: 'moonshotai-kimi-k3.1-pro',
    display_name: 'Kimi K3.1 Pro',
    description: 'Флагманская мультимодальная модель Moonshot AI',
    category: 'chat',
    context_length: 1048576,
    reasoning_levels: ['off', 'low', 'high', 'max']
  },
  {
    id: 'liquid/d1.3-ultra',
    display_name: 'LiquidAI: d1.3-ultra',
    description: 'Омнимодальная модель классификации и автоматических решений',
    category: 'classifier',
    context_length: 65536,
    icon_key: 'liquid',
    is_default: true
  },
  {
    id: 'mongodb/voyage-code-4',
    display_name: 'VoyageAI: voyage-code-4',
    description: 'Специализированная модель эмбеддингов для поиска по коду',
    category: 'embeddings',
    context_length: 32000,
    icon_key: 'voyage',
    is_default: true
  }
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
  | 'other'

export function resolveModelBrand(modelId: string, iconKey?: string | null): ModelBrandKey {
  const key = (iconKey || '').trim().toLowerCase()
  const cleanId = modelId.trim().toLowerCase()
  const target = `${key} ${cleanId}`
  if (/(?:^|[\s/_-])(claude|anthropic|fable)(?:$|[\s/_.-])/.test(target)) return 'claude'
  if (/(?:^|[\s/_-])(openai|gpt-|o[134](?:$|[-._])|codex)/.test(target)) return 'openai'
  if (/(?:^|[\s/_-])(gemini|google)(?:$|[\s/_.-])/.test(target)) return 'gemini'
  if (/deepseek/.test(target)) return 'deepseek'
  if (/(?:z-?ai|glm)/.test(target)) return 'zai'
  if (/(?:hunyuan|hy-4)/.test(target)) return 'hunyuan'
  if (/minimax/.test(target)) return 'minimax'
  if (/(?:kimi|moonshot)/.test(target)) return 'kimi'
  if (key === 'zipply' || /\bzipply\b/.test(cleanId)) return 'zipply'
  return 'other'
}

const VENDOR_DISPLAY_PREFIX_RE =
  /^(?:anthropic|openai|google|deepseek|z\.?\s*ai|moonshot(?:\s*ai)?|minimax|liquid(?:\s*ai)?|voyage(?:\s*ai)?|tencent(?:\s*hunyuan)?|zipply)\s*:\s*/i

export function formatModelDisplayName(modelId: string, rawDisplayName?: string | null): string {
  const id = modelId.trim()
  const raw = typeof rawDisplayName === 'string' ? rawDisplayName.trim() : ''
  const cleaned = raw
    .replace(VENDOR_DISPLAY_PREFIX_RE, '')
    .trim()
  return cleaned || id
}

export function formatReasoningLabel(level: string): string {
  const clean = level.trim().toLowerCase()
  if (clean === 'off' || clean === 'none') return 'Выкл'
  if (clean === 'low') return 'Low'
  if (clean === 'medium' || clean === 'pro') return 'Pro'
  if (clean === 'high') return 'High'
  if (clean === 'xhigh') return 'XHigh'
  if (clean === 'max') return 'Max'
  return level.trim() || 'Pro'
}

export function formatModelContextCompact(tokens?: number | null): string {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return ''
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    const rounded = m >= 10 || Math.abs(m - Math.round(m)) < 0.06
      ? String(Math.round(m))
      : m.toFixed(1).replace(/\.0$/, '')
    return `${rounded}M ctx`
  }
  if (tokens >= 65536 && tokens % 1024 === 0 && tokens % 1000 !== 0) {
    return `${Math.round(tokens / 1024)}K ctx`
  }
  return `${Math.round(tokens / 1000)}K ctx`
}

export const MODEL_CONTEXT_LENGTHS: Record<string, number> = {
  'deepseek-v4-1-flash-1017-uncensored': 1000000,
  'deepseek-v4-1-flash-uncensored': 1000000,
  'glm-5-3-flash-uncensored': 1048576,
  'openai-gpt-62-astra': 1050000,
  'openai-gpt-62-sol': 1050000,
  'openai-gpt-61-terra': 1050000,
  'openai-gpt-6-luna': 1050000,
  'anthropic-claude-opus-5.5': 1000000,
  'anthropic-claude-sonnet-5.5': 1000000,
  'anthropic-claude-haiku-5.5': 1000000,
  'gemini-4-neon': 1000000,
  'gemini-4-carbon': 1000000,
  'gemini-4-argon': 1000000,
  'gemini-4-hydrogen': 1000000,
  'deepseek-v4.1-flash-1017': 1048576,
  'deepseek-deepseek-v4.1-flash-1017': 1048576,
  'z-ai-glm-5.4': 1048576,
  'z-ai-glm-5.3-flash': 1048576,
  'z-ai-glm-5.3-flash-fast': 1048576,
  'minimax-minimax-m4': 1000000,
  'moonshotai-kimi-k3.1-pro': 1048576,
  'mongodb/voyage-code-4': 32000,
  'liquid/d1.3-ultra': 65536,
  'typesafe/jev-1.14': 65536,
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

  if (/^(?:(?:deepseek-)?deepseek-v4|z-ai-glm-5|glm-5|moonshotai-kimi-k3|kimi-k3|minimax-minimax-m4|minimax-m4|(?:anthropic-)?claude-.*5\.5)/.test(bare)) return 1000000
  if (/^(?:openai-)?gpt-6/.test(bare)) return 1050000
  if (/^(?:gpt-4\.1|gemini-(?:1\.5|2|3|4))/.test(bare)) return 1000000
  if (/^(?:claude-|o[134](?:$|[-._])|gpt-5|codex)/.test(bare)) return 200000
  if (/^(?:gpt-4o|gpt-4-turbo|deepseek-|qwen)/.test(bare)) return 128000
  if (/^gpt-3\.5/.test(bare)) return 16384

  return DEFAULT_MODEL_CONTEXT_LENGTH
}
