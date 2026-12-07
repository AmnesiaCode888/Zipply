import type { ZipplyCodeModel, ZipplyModelCategory } from './auth'
import { DEFAULT_GUEST_MODELS } from './models'
import type { ApiMode } from './provider'

export type ApiPresetId =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'openrouter'
  | 'deepseek'
  | 'xai'
  | 'groq'
  | 'mistral'
  | 'together'
  | 'fireworks'
  | 'deepinfra'
  | 'cerebras'
  | 'zai'
  | 'moonshot'
  | 'ollama'
  | 'custom'

export type PresetAuthScheme = 'bearer' | 'anthropic_x_api_key'

export type ApiPresetGroup =
  | 'Прямые провайдеры'
  | 'Роутеры и облака'
  | 'Локальные'
  | 'Другое'

export interface ApiPresetDefinition {
  id: ApiPresetId
  label: string
  group: ApiPresetGroup
  baseUrl: string
  defaultApiMode: ApiMode
  supportedApiModes: readonly ApiMode[]
  authScheme: PresetAuthScheme | 'dynamic'
  requiresApiKey: boolean
  keyPlaceholder: string
  supportsEmbeddings: boolean
  defaultModels: {
    model: string
    fastModel: string
    classifierModel: string
    embeddingModel: string
  }
  starterModels: readonly ZipplyCodeModel[]
}

function modelItem(
  id: string,
  displayName: string,
  category: ZipplyModelCategory,
  contextLength: number,
  extra?: Partial<ZipplyCodeModel>
): ZipplyCodeModel {
  return {
    id,
    display_name: displayName,
    category,
    context_length: contextLength,
    ...extra
  }
}

export const API_PRESETS: readonly ApiPresetDefinition[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    group: 'Прямые провайдеры',
    baseUrl: 'https://api.openai.com/v1',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions', 'responses'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: 'sk-...',
    supportsEmbeddings: true,
    defaultModels: {
      model: 'gpt-4.1',
      fastModel: 'gpt-4.1-mini',
      classifierModel: 'gpt-4.1-nano',
      embeddingModel: 'text-embedding-3-small'
    },
    starterModels: [
      modelItem('gpt-4.1', 'GPT-4.1', 'chat', 1_000_000, { is_default: true }),
      modelItem('gpt-4.1-mini', 'GPT-4.1 Mini', 'chat', 1_000_000),
      modelItem('gpt-4.1-nano', 'GPT-4.1 Nano', 'chat', 1_000_000),
      modelItem('gpt-4o', 'GPT-4o', 'chat', 128_000),
      modelItem('o4-mini', 'o4-mini', 'chat', 200_000, { reasoning_levels: ['low', 'medium', 'high'] }),
      modelItem('o3', 'o3', 'chat', 200_000, { reasoning_levels: ['low', 'medium', 'high'] }),
      modelItem('text-embedding-3-small', 'text-embedding-3-small', 'embeddings', 8192, { is_default: true }),
      modelItem('text-embedding-3-large', 'text-embedding-3-large', 'embeddings', 8192)
    ]
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    group: 'Прямые провайдеры',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultApiMode: 'anthropic_messages',
    supportedApiModes: ['anthropic_messages'],
    authScheme: 'anthropic_x_api_key',
    requiresApiKey: true,
    keyPlaceholder: 'sk-ant-...',
    supportsEmbeddings: false,
    defaultModels: {
      model: 'claude-sonnet-4-5',
      fastModel: 'claude-haiku-4-5',
      classifierModel: 'claude-haiku-4-5',
      embeddingModel: ''
    },
    starterModels: [
      modelItem('claude-sonnet-4-5', 'Claude Sonnet 4.5', 'chat', 200_000, {
        is_default: true,
        reasoning_levels: ['off', 'low', 'medium', 'high', 'max'],
        default_reasoning_effort: 'off'
      }),
      modelItem('claude-opus-4-5', 'Claude Opus 4.5', 'chat', 200_000, {
        reasoning_levels: ['off', 'low', 'medium', 'high', 'max'],
        default_reasoning_effort: 'off'
      }),
      modelItem('claude-haiku-4-5', 'Claude Haiku 4.5', 'chat', 200_000, {
        reasoning_levels: ['off', 'low', 'medium', 'high']
      }),
      modelItem('claude-sonnet-4-20250514', 'Claude Sonnet 4', 'chat', 200_000, {
        reasoning_levels: ['off', 'low', 'medium', 'high']
      })
    ]
  },
  {
    id: 'google',
    label: 'Google Gemini',
    group: 'Прямые провайдеры',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: 'AIza...',
    supportsEmbeddings: true,
    defaultModels: {
      model: 'gemini-2.5-pro',
      fastModel: 'gemini-2.5-flash',
      classifierModel: 'gemini-2.5-flash-lite',
      embeddingModel: 'gemini-embedding-001'
    },
    starterModels: [
      modelItem('gemini-2.5-pro', 'Gemini 2.5 Pro', 'chat', 1_000_000, {
        is_default: true,
        reasoning_levels: ['low', 'medium', 'high']
      }),
      modelItem('gemini-2.5-flash', 'Gemini 2.5 Flash', 'chat', 1_000_000, {
        reasoning_levels: ['off', 'low', 'medium', 'high']
      }),
      modelItem('gemini-2.5-flash-lite', 'Gemini 2.5 Flash-Lite', 'chat', 1_000_000),
      modelItem('gemini-embedding-001', 'gemini-embedding-001', 'embeddings', 2048, { is_default: true })
    ]
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    group: 'Роутеры и облака',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions', 'responses'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: 'sk-or-v1-...',
    supportsEmbeddings: true,
    defaultModels: {
      model: 'anthropic/claude-sonnet-4',
      fastModel: 'google/gemini-2.5-flash',
      classifierModel: 'openai/gpt-4.1-nano',
      embeddingModel: 'openai/text-embedding-3-small'
    },
    starterModels: [
      modelItem('anthropic/claude-sonnet-4', 'Claude Sonnet 4', 'chat', 200_000, { is_default: true }),
      modelItem('openai/gpt-4.1', 'GPT-4.1', 'chat', 1_000_000),
      modelItem('openai/gpt-4.1-nano', 'GPT-4.1 Nano', 'chat', 1_000_000),
      modelItem('google/gemini-2.5-pro', 'Gemini 2.5 Pro', 'chat', 1_000_000),
      modelItem('google/gemini-2.5-flash', 'Gemini 2.5 Flash', 'chat', 1_000_000),
      modelItem('deepseek/deepseek-chat', 'DeepSeek Chat', 'chat', 128_000),
      modelItem('openai/text-embedding-3-small', 'text-embedding-3-small', 'embeddings', 8192, { is_default: true })
    ]
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    group: 'Прямые провайдеры',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: 'sk-...',
    supportsEmbeddings: false,
    defaultModels: {
      model: 'deepseek-chat',
      fastModel: 'deepseek-chat',
      classifierModel: 'deepseek-chat',
      embeddingModel: ''
    },
    starterModels: [
      modelItem('deepseek-chat', 'DeepSeek Chat', 'chat', 128_000, { is_default: true }),
      modelItem('deepseek-reasoner', 'DeepSeek Reasoner', 'chat', 128_000)
    ]
  },
  {
    id: 'xai',
    label: 'xAI (Grok)',
    group: 'Прямые провайдеры',
    baseUrl: 'https://api.x.ai/v1',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions', 'responses'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: 'xai-...',
    supportsEmbeddings: false,
    defaultModels: {
      model: 'grok-4',
      fastModel: 'grok-3-mini',
      classifierModel: 'grok-3-mini',
      embeddingModel: ''
    },
    starterModels: [
      modelItem('grok-4', 'Grok 4', 'chat', 256_000, { is_default: true }),
      modelItem('grok-3', 'Grok 3', 'chat', 131_072),
      modelItem('grok-3-mini', 'Grok 3 Mini', 'chat', 131_072)
    ]
  },
  {
    id: 'groq',
    label: 'Groq',
    group: 'Роутеры и облака',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: 'gsk_...',
    supportsEmbeddings: false,
    defaultModels: {
      model: 'llama-3.3-70b-versatile',
      fastModel: 'llama-3.1-8b-instant',
      classifierModel: 'llama-3.1-8b-instant',
      embeddingModel: ''
    },
    starterModels: [
      modelItem('llama-3.3-70b-versatile', 'Llama 3.3 70B Versatile', 'chat', 131_072, { is_default: true }),
      modelItem('llama-3.1-8b-instant', 'Llama 3.1 8B Instant', 'chat', 131_072),
      modelItem('openai/gpt-oss-120b', 'GPT-OSS 120B', 'chat', 131_072)
    ]
  },
  {
    id: 'mistral',
    label: 'Mistral AI',
    group: 'Прямые провайдеры',
    baseUrl: 'https://api.mistral.ai/v1',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: '...',
    supportsEmbeddings: true,
    defaultModels: {
      model: 'mistral-large-latest',
      fastModel: 'mistral-small-latest',
      classifierModel: 'ministral-8b-latest',
      embeddingModel: 'mistral-embed'
    },
    starterModels: [
      modelItem('mistral-large-latest', 'Mistral Large', 'chat', 128_000, { is_default: true }),
      modelItem('codestral-latest', 'Codestral', 'chat', 256_000),
      modelItem('mistral-small-latest', 'Mistral Small', 'chat', 128_000),
      modelItem('ministral-8b-latest', 'Ministral 8B', 'chat', 128_000),
      modelItem('mistral-embed', 'mistral-embed', 'embeddings', 8192, { is_default: true })
    ]
  },
  {
    id: 'together',
    label: 'Together AI',
    group: 'Роутеры и облака',
    baseUrl: 'https://api.together.xyz/v1',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: '...',
    supportsEmbeddings: true,
    defaultModels: {
      model: 'deepseek-ai/DeepSeek-V3',
      fastModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
      classifierModel: 'Qwen/Qwen2.5-7B-Instruct-Turbo',
      embeddingModel: 'BAAI/bge-large-en-v1.5'
    },
    starterModels: [
      modelItem('deepseek-ai/DeepSeek-V3', 'DeepSeek V3', 'chat', 128_000, { is_default: true }),
      modelItem('meta-llama/Llama-3.3-70B-Instruct-Turbo', 'Llama 3.3 70B Turbo', 'chat', 131_072),
      modelItem('Qwen/Qwen2.5-7B-Instruct-Turbo', 'Qwen 2.5 7B Turbo', 'chat', 32_768),
      modelItem('BAAI/bge-large-en-v1.5', 'BAAI/bge-large-en-v1.5', 'embeddings', 512, { is_default: true })
    ]
  },
  {
    id: 'fireworks',
    label: 'Fireworks AI',
    group: 'Роутеры и облака',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: 'fw_...',
    supportsEmbeddings: true,
    defaultModels: {
      model: 'accounts/fireworks/models/deepseek-v3p1',
      fastModel: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
      classifierModel: 'accounts/fireworks/models/qwen3-8b',
      embeddingModel: 'nomic-ai/nomic-embed-text-v1.5'
    },
    starterModels: [
      modelItem('accounts/fireworks/models/deepseek-v3p1', 'DeepSeek V3.1', 'chat', 128_000, { is_default: true }),
      modelItem('accounts/fireworks/models/llama-v3p3-70b-instruct', 'Llama 3.3 70B', 'chat', 131_072),
      modelItem('accounts/fireworks/models/qwen3-8b', 'Qwen 3 8B', 'chat', 32_768),
      modelItem('nomic-ai/nomic-embed-text-v1.5', 'nomic-embed-text-v1.5', 'embeddings', 8192, { is_default: true })
    ]
  },
  {
    id: 'deepinfra',
    label: 'DeepInfra',
    group: 'Роутеры и облака',
    baseUrl: 'https://api.deepinfra.com/v1/openai',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: '...',
    supportsEmbeddings: true,
    defaultModels: {
      model: 'deepseek-ai/DeepSeek-V3',
      fastModel: 'Qwen/Qwen3-32B',
      classifierModel: 'Qwen/Qwen2.5-7B-Instruct',
      embeddingModel: 'BAAI/bge-m3'
    },
    starterModels: [
      modelItem('deepseek-ai/DeepSeek-V3', 'DeepSeek V3', 'chat', 128_000, { is_default: true }),
      modelItem('Qwen/Qwen3-32B', 'Qwen 3 32B', 'chat', 32_768),
      modelItem('Qwen/Qwen2.5-7B-Instruct', 'Qwen 2.5 7B', 'chat', 32_768),
      modelItem('BAAI/bge-m3', 'BAAI/bge-m3', 'embeddings', 8192, { is_default: true })
    ]
  },
  {
    id: 'cerebras',
    label: 'Cerebras',
    group: 'Роутеры и облака',
    baseUrl: 'https://api.cerebras.ai/v1',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: 'csk-...',
    supportsEmbeddings: false,
    defaultModels: {
      model: 'qwen-3-32b',
      fastModel: 'llama3.1-8b',
      classifierModel: 'llama3.1-8b',
      embeddingModel: ''
    },
    starterModels: [
      modelItem('qwen-3-32b', 'Qwen 3 32B', 'chat', 65_536, { is_default: true }),
      modelItem('llama-3.3-70b', 'Llama 3.3 70B', 'chat', 65_536),
      modelItem('llama3.1-8b', 'Llama 3.1 8B', 'chat', 32_768)
    ]
  },
  {
    id: 'zai',
    label: 'Z.ai (GLM)',
    group: 'Прямые провайдеры',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: '...',
    supportsEmbeddings: true,
    defaultModels: {
      model: 'glm-4.5',
      fastModel: 'glm-4.5-air',
      classifierModel: 'glm-4.5-flash',
      embeddingModel: 'embedding-3'
    },
    starterModels: [
      modelItem('glm-4.5', 'GLM-4.5', 'chat', 128_000, { is_default: true }),
      modelItem('glm-4.5-air', 'GLM-4.5 Air', 'chat', 128_000),
      modelItem('glm-4.5-flash', 'GLM-4.5 Flash', 'chat', 128_000),
      modelItem('embedding-3', 'embedding-3', 'embeddings', 8192, { is_default: true })
    ]
  },
  {
    id: 'moonshot',
    label: 'Moonshot AI (Kimi)',
    group: 'Прямые провайдеры',
    baseUrl: 'https://api.moonshot.ai/v1',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions'],
    authScheme: 'bearer',
    requiresApiKey: true,
    keyPlaceholder: 'sk-...',
    supportsEmbeddings: false,
    defaultModels: {
      model: 'kimi-k2-0905-preview',
      fastModel: 'moonshot-v1-8k',
      classifierModel: 'moonshot-v1-8k',
      embeddingModel: ''
    },
    starterModels: [
      modelItem('kimi-k2-0905-preview', 'Kimi K2', 'chat', 256_000, { is_default: true }),
      modelItem('moonshot-v1-8k', 'Moonshot v1 8K', 'chat', 8192),
      modelItem('moonshot-v1-32k', 'Moonshot v1 32K', 'chat', 32_768)
    ]
  },
  {
    id: 'ollama',
    label: 'Ollama',
    group: 'Локальные',
    baseUrl: 'http://localhost:11434/v1',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions', 'responses'],
    authScheme: 'bearer',
    requiresApiKey: false,
    keyPlaceholder: 'Необязательно для Ollama',
    supportsEmbeddings: true,
    defaultModels: {
      model: 'qwen2.5-coder:14b',
      fastModel: 'qwen2.5:7b',
      classifierModel: 'qwen2.5:7b',
      embeddingModel: 'nomic-embed-text'
    },
    starterModels: [
      modelItem('qwen2.5-coder:14b', 'qwen2.5-coder:14b', 'chat', 131_072, { is_default: true }),
      modelItem('qwen2.5:7b', 'qwen2.5:7b', 'chat', 131_072),
      modelItem('llama3.1:8b', 'llama3.1:8b', 'chat', 131_072),
      modelItem('nomic-embed-text', 'nomic-embed-text', 'embeddings', 8192, { is_default: true })
    ]
  },
  {
    id: 'custom',
    label: 'Свой URL',
    group: 'Другое',
    baseUrl: '',
    defaultApiMode: 'chat_completions',
    supportedApiModes: ['chat_completions', 'responses', 'anthropic_messages'],
    authScheme: 'dynamic',
    requiresApiKey: false,
    keyPlaceholder: 'sk-... (необязательно для локального API)',
    supportsEmbeddings: true,
    defaultModels: {
      model: DEFAULT_GUEST_MODELS.model,
      fastModel: DEFAULT_GUEST_MODELS.fastModel,
      classifierModel: DEFAULT_GUEST_MODELS.classifierModel,
      embeddingModel: DEFAULT_GUEST_MODELS.embeddingModel
    },
    starterModels: []
  }
]

const PRESET_BY_ID = new Map<ApiPresetId, ApiPresetDefinition>(
  API_PRESETS.map(preset => [preset.id, preset])
)

export function isApiPresetId(value: unknown): value is ApiPresetId {
  return typeof value === 'string' && PRESET_BY_ID.has(value as ApiPresetId)
}

export function getApiPreset(id?: unknown): ApiPresetDefinition {
  if (isApiPresetId(id)) {
    return PRESET_BY_ID.get(id)!
  }
  return PRESET_BY_ID.get('custom')!
}

export function normalizePresetBaseUrl(raw?: string | null): string {
  const trimmed = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : ''
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`
  } catch {
    return trimmed.toLowerCase()
  }
}

export function matchApiPresetByBaseUrl(baseUrl?: string | null): ApiPresetId {
  const normalized = normalizePresetBaseUrl(baseUrl)
  if (!normalized) return 'custom'
  for (const preset of API_PRESETS) {
    if (preset.id === 'custom' || !preset.baseUrl) continue
    if (normalizePresetBaseUrl(preset.baseUrl) === normalized) {
      return preset.id
    }
  }
  return 'custom'
}

export function resolvePresetAuthScheme(presetId: ApiPresetId, apiMode: ApiMode): PresetAuthScheme {
  if (apiMode === 'anthropic_messages') return 'anthropic_x_api_key'
  const preset = getApiPreset(presetId)
  if (preset.authScheme === 'anthropic_x_api_key') return 'anthropic_x_api_key'
  return 'bearer'
}
