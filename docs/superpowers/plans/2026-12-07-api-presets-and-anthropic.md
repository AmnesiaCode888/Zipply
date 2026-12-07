# API Provider Presets & Native Anthropic Messages Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add 15 curated non-overlapping API provider presets (plus `custom` «Свой URL») with isolated per-preset credentials/models, native Anthropic `/v1/messages` support, and preset selection in both Settings and Auth Gate.

**Architecture:**
- `src/shared/apiPresets.ts` provides the single source of truth for the 15 presets (`openai`, `anthropic`, `google`, `openrouter`, `deepseek`, `xai`, `groq`, `mistral`, `together`, `fireworks`, `deepinfra`, `cerebras`, `zai`, `moonshot`, `ollama`) plus `custom`, and extends `src/shared/provider.ts` with `ApiMode = 'chat_completions' | 'responses' | 'anthropic_messages'` and `CustomPresetProfile`.
- `ProviderSettings.ts` and `settingsService.ts` persist per-preset keys, formats, models, and catalogs under `guestPresetProfiles` while preserving full backward compatibility with legacy V1/V2 configs and `ProviderStatus`.
- `src/main/agent/services/chat/anthropicProtocol.ts` implements native Anthropic `/v1/messages` request/tool/image/thinking/SSE-stream handling with `anthropicBlocks` signature preservation during active runs (`AgentRunner.ts`, `messageSanitizer.ts`), while `EmbeddingProvider.ts` avoids 404 requests on providers without `/embeddings`.
- `providers-models.ts`, `auth-gate.ts`, `settings-controls.ts`, `index.html`, and CSS wire `#settings-router-preset-select` and `#auth-guest-preset-select` cleanly using `.zipply-select` and `DESIGN.md` `0.4px` / `clip-path` styling.

**Tech Stack:** Electron 33, TypeScript, electron-vite, Vanilla DOM + CSS, Node `--test` + `esbuild`, Playwright Core.

**Spec:** `docs/superpowers/specs/2026-12-07-api-presets-and-anthropic-design.md`

## Global Constraints

- Exclude OpenCode Zen completely.
- Exactly 15 non-overlapping presets + `custom` («Свой URL»).
- Store separate API key, `apiMode`, selected 4 model roles, and imported models per preset; switching presets never wipes other presets' keys or models.
- Never return raw API keys to renderer (`hasKey` boolean only).
- Native Anthropic format (`anthropic_messages`): endpoint `/messages`, headers `x-api-key` + `anthropic-version: 2023-06-01`, no conflicting `Authorization: Bearer` header.
- Keep `custom` («Свой URL») default classifier model `'typesafe/jev-1.14'` and starter classifier list `['typesafe/jev-1.14', 'liquid/d1.3-ultra']` unchanged for existing tests.
- Follow `DESIGN.md`: `#171717` / `#202020` / `#242424` surfaces, `0.4px` micro-outlines, directional `clip-path` transitions, and `prefers-reduced-motion` support.
- Always stage only task-specific files when committing (`git add <exact files>`), never `git add -A`.

---

### Task 1: Curated Preset Registry & Shared Provider Contracts

**Files:**
- Create: `src/shared/apiPresets.ts`
- Modify: `src/shared/provider.ts`
- Test: `tests/api-presets.test.cjs`

**Interfaces:**
- Produces in `src/shared/apiPresets.ts`:
  - `export type ApiPresetId = 'openai' | 'anthropic' | 'google' | 'openrouter' | 'deepseek' | 'xai' | 'groq' | 'mistral' | 'together' | 'fireworks' | 'deepinfra' | 'cerebras' | 'zai' | 'moonshot' | 'ollama' | 'custom'`
  - `export type PresetAuthScheme = 'bearer' | 'anthropic_x_api_key'`
  - `export interface ApiPresetDefinition { id: ApiPresetId; label: string; group: 'Прямые провайдеры' | 'Роутеры и облака' | 'Локальные' | 'Другое'; baseUrl: string; defaultApiMode: ApiMode; supportedApiModes: readonly ApiMode[]; authScheme: PresetAuthScheme | 'dynamic'; requiresApiKey: boolean; keyPlaceholder: string; supportsEmbeddings: boolean; defaultModels: { model: string; fastModel: string; classifierModel: string; embeddingModel: string }; starterModels: readonly ZipplyCodeModel[] }`
  - `export const API_PRESETS: readonly ApiPresetDefinition[]` (length 16: 15 named + `custom`)
  - `export function isApiPresetId(value: unknown): value is ApiPresetId`
  - `export function getApiPreset(id?: unknown): ApiPresetDefinition`
  - `export function matchApiPresetByBaseUrl(baseUrl?: string | null): ApiPresetId`
  - `export function resolvePresetAuthScheme(presetId: ApiPresetId, apiMode: ApiMode): PresetAuthScheme`
  - `export function normalizePresetBaseUrl(raw?: string | null): string`
- Produces in `src/shared/provider.ts`:
  - `export type ApiMode = 'chat_completions' | 'responses' | 'anthropic_messages'`
  - `export interface CustomPresetProfile { baseUrl: string; apiMode: ApiMode; model: string; fastModel: string; classifierModel: string; embeddingModel: string; hasKey: boolean; models: ZipplyCodeModel[] }`
  - `presetId?: ApiPresetId` and `presetProfiles?: Partial<Record<ApiPresetId, CustomPresetProfile>>` on `CustomApiSnapshot` and `ProviderStatus`, and `presetId?: ApiPresetId` on `ProviderSettingsInput`.

- [ ] **Step 1: Write the failing unit test `tests/api-presets.test.cjs`**

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const built = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('API_PRESETS exposes 15 unique providers/routers plus custom without OpenCode Zen', () => {
  const {
    API_PRESETS,
    getApiPreset,
    matchApiPresetByBaseUrl,
    resolvePresetAuthScheme
  } = load('src/shared/apiPresets.ts')

  const named = API_PRESETS.filter(p => p.id !== 'custom')
  assert.equal(named.length, 15)
  assert.equal(API_PRESETS.length, 16)
  assert.equal(new Set(API_PRESETS.map(p => p.id)).size, 16)
  assert.equal(new Set(named.map(p => p.baseUrl)).size, 15)
  assert.equal(API_PRESETS.some(p => /opencode/i.test(p.id) || /opencode/i.test(p.label)), false)

  const anthropic = getApiPreset('anthropic')
  assert.equal(anthropic.baseUrl, 'https://api.anthropic.com/v1')
  assert.equal(anthropic.defaultApiMode, 'anthropic_messages')
  assert.deepEqual(anthropic.supportedApiModes, ['anthropic_messages'])
  assert.equal(anthropic.supportsEmbeddings, false)
  assert.equal(resolvePresetAuthScheme('anthropic', 'anthropic_messages'), 'anthropic_x_api_key')
  assert.equal(resolvePresetAuthScheme('custom', 'anthropic_messages'), 'anthropic_x_api_key')
  assert.equal(resolvePresetAuthScheme('openrouter', 'chat_completions'), 'bearer')

  assert.equal(matchApiPresetByBaseUrl('https://openrouter.ai/api/v1/'), 'openrouter')
  assert.equal(matchApiPresetByBaseUrl('https://API.ANTHROPIC.COM/v1/'), 'anthropic')
  assert.equal(matchApiPresetByBaseUrl('http://localhost:11434/v1'), 'ollama')
  assert.equal(matchApiPresetByBaseUrl('https://proxy.example.com/v1'), 'custom')
  assert.equal(matchApiPresetByBaseUrl(''), 'custom')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/api-presets.test.cjs`
Expected: FAIL because `src/shared/apiPresets.ts` does not exist yet.

- [ ] **Step 3: Update `src/shared/provider.ts`**

Update `src/shared/provider.ts` to add `anthropic_messages` to `ApiMode`, `CustomPresetProfile`, and `presetId` / `presetProfiles`:

```ts
import type { ApiPresetId } from './apiPresets'
import type { AuthMode, ZipplyCodeModel } from './auth'

export type ApiMode = 'chat_completions' | 'responses' | 'anthropic_messages'

export interface RouterModelRoles {
  /** Основная текстовая модель. */
  model: string
  /** Дешёвая / быстрая текстовая модель (в т.ч. для автоназваний, компакции и голоса). */
  fastModel: string
  /** Модель классификатора. */
  classifierModel: string
  /** Модель векторизации (embeddings). */
  embeddingModel: string
  /** Локальная модель распознавания речи (Whisper / GigaAM / Parakeet). */
  voiceModel: string
}

export interface CustomPresetProfile {
  baseUrl: string
  apiMode: ApiMode
  model: string
  fastModel: string
  classifierModel: string
  embeddingModel: string
  hasKey: boolean
  models: ZipplyCodeModel[]
}

export interface CustomApiSnapshot extends CustomPresetProfile {
  presetId?: ApiPresetId
  presetProfiles?: Partial<Record<ApiPresetId, CustomPresetProfile>>
}

export interface ProviderStatus extends RouterModelRoles {
  authMode: AuthMode
  presetId?: ApiPresetId
  baseUrl: string
  apiMode: ApiMode
  reasoningEffort: string
  reasoningByModel: Record<string, string>
  hasKey: boolean
  hasTavilyKey: boolean
  hasFishAudioKey: boolean
  fishAudioVoiceId: string
  fishAudioEnabled: boolean
  models?: ZipplyCodeModel[]
  customApi?: CustomApiSnapshot
}

export interface ProviderSettingsInput {
  authMode?: AuthMode
  presetId?: ApiPresetId
  baseUrl?: string
  apiMode?: ApiMode
  model: string
  reasoningEffort?: string
  fastModel?: string
  classifierModel?: string
  embeddingModel?: string
  voiceModel?: string
  apiKey?: string
  tavilyApiKey?: string
  fishAudioApiKey?: string
  fishAudioVoiceId?: string
  fishAudioEnabled?: boolean
}
```

- [ ] **Step 4: Create `src/shared/apiPresets.ts`**

Create `src/shared/apiPresets.ts` containing all 15 non-overlapping providers + `custom`:

```ts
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
```

- [ ] **Step 5: Run tests and typecheck**

Run: `node --test tests/api-presets.test.cjs`
Expected: PASS

Run: `npm run typecheck`
Expected: PASS

- [ ] **Step 6: Commit Task 1**

```bash
git add src/shared/apiPresets.ts src/shared/provider.ts tests/api-presets.test.cjs
git commit -m "feat(presets): add 15 API provider presets registry and profile contracts"
```

---

### Task 2: Per-Preset Profile Persistence & Anthropic `/models` Import

**Files:**
- Modify: `src/main/services/ProviderSettings.ts`
- Modify: `src/main/index.ts:207-218`
- Modify: `src/preload/index.ts:118-119`
- Modify: `src/preload/index.d.ts:73`
- Modify: `src/renderer/src/services/settingsService.ts:295-476`
- Modify: `tests/provider-settings.test.cjs`
- Modify: `tests/shared-auth-contracts.test.cjs` (if contract test checks `ProviderStatus` fields — verify before editing)

**Interfaces:**
- Consumes: `API_PRESETS`, `ApiPresetId`, `getApiPreset`, `matchApiPresetByBaseUrl`, `normalizePresetBaseUrl`, `resolvePresetAuthScheme` from `src/shared/apiPresets.ts`; `ApiMode`, `CustomApiSnapshot`, `CustomPresetProfile`, `ProviderSettingsInput`, `ProviderStatus` from `src/shared/provider.ts`.
- Produces:
  - `ProviderSettings.importGuestModels(overrideBaseUrl?: string, overrideApiKey?: string, overridePresetId?: ApiPresetId): Promise<ProviderStatus>`
  - `ProviderSettings.getChatConfig(): ChatConfig` including `presetId`
  - `settingsService.importRouterModels(baseUrl?: string, apiKey?: string, mode?: AuthMode, presetId?: ApiPresetId): Promise<ProviderStatus>`

- [ ] **Step 1: Write failing tests in `tests/provider-settings.test.cjs`**

Append tests to `tests/provider-settings.test.cjs`:
1. Switching presets (`openrouter` → `anthropic` → `openai` → back to `openrouter`) retains separate `apiKey`, `apiMode`, selected models, and imported `models` per preset in `presetProfiles`, while `custom` still clears stored key if `custom` origin changes without incoming `apiKey`.
2. Calling `save({ authMode: 'guest', presetId: 'anthropic', apiKey: 'sk-ant-123', model: 'claude-sonnet-4-5' })` resolves `baseUrl = 'https://api.anthropic.com/v1'`, `apiMode = 'anthropic_messages'`, `embeddingModel = ''`, and `importGuestModels` sends `x-api-key: sk-ant-123` + `anthropic-version: 2023-06-01` (without `Authorization: Bearer`) to `https://api.anthropic.com/v1/models`.

```js
test('ProviderSettings isolates keys, apiMode, and models across presets and supports Anthropic headers on /models', async () => {
  const { ProviderSettings } = load('src/main/services/ProviderSettings.ts')
  const values = new Map()
  const fetchCalls = []
  const store = new ProviderSettings(
    { get: k => values.get(k) || '', set: (k, v) => values.set(k, v) },
    undefined,
    async (url, init) => {
      const headers = new Headers(init?.headers)
      fetchCalls.push({
        url: String(url),
        auth: headers.get('Authorization'),
        xApiKey: headers.get('x-api-key'),
        anthropicVersion: headers.get('anthropic-version')
      })
      return Response.json({
        data: [
          { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
          { id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' }
        ]
      })
    }
  )

  const orStatus = store.save({
    authMode: 'guest',
    presetId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiMode: 'chat_completions',
    apiKey: 'sk-or-secret',
    model: 'anthropic/claude-sonnet-4'
  })
  assert.equal(orStatus.presetId, 'openrouter')
  assert.equal(orStatus.hasKey, true)

  const antStatus = store.save({
    authMode: 'guest',
    presetId: 'anthropic',
    apiKey: 'sk-ant-secret',
    model: 'claude-sonnet-4-5'
  })
  assert.equal(antStatus.presetId, 'anthropic')
  assert.equal(antStatus.baseUrl, 'https://api.anthropic.com/v1')
  assert.equal(antStatus.apiMode, 'anthropic_messages')
  assert.equal(antStatus.embeddingModel, '')
  assert.equal(antStatus.hasKey, true)
  assert.equal(antStatus.customApi?.presetProfiles?.openrouter?.hasKey, true)
  assert.equal(antStatus.customApi?.presetProfiles?.openrouter?.model, 'anthropic/claude-sonnet-4')

  const importedAnt = await store.importGuestModels(undefined, undefined, 'anthropic')
  assert.equal(fetchCalls[0].url, 'https://api.anthropic.com/v1/models')
  assert.equal(fetchCalls[0].auth, null)
  assert.equal(fetchCalls[0].xApiKey, 'sk-ant-secret')
  assert.equal(fetchCalls[0].anthropicVersion, '2023-06-01')
  assert.equal(importedAnt.models?.length, 2)

  // Switch back to OpenRouter without passing apiKey -> OpenRouter key and model are preserved
  const backToOr = store.save({
    authMode: 'guest',
    presetId: 'openrouter',
    model: 'anthropic/claude-sonnet-4'
  })
  assert.equal(backToOr.presetId, 'openrouter')
  assert.equal(backToOr.baseUrl, 'https://openrouter.ai/api/v1')
  assert.equal(backToOr.hasKey, true)
  assert.equal(store.getChatConfig().apiKey, 'sk-or-secret')
  assert.equal(store.getChatConfig().presetId, 'openrouter')

  // Switch back to Anthropic without passing apiKey -> Anthropic key and imported models remain intact
  const backToAnt = store.save({
    authMode: 'guest',
    presetId: 'anthropic',
    model: 'claude-sonnet-4-5'
  })
  assert.equal(backToAnt.hasKey, true)
  assert.equal(backToAnt.models?.length, 2)
  assert.equal(store.getChatConfig().apiKey, 'sk-ant-secret')
  assert.equal(store.getChatConfig().apiMode, 'anthropic_messages')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/provider-settings.test.cjs`
Expected: FAIL because `ProviderSettings` does not yet persist `presetId` / `presetProfiles` or send Anthropic headers.

- **Step 3: Update `src/main/services/ProviderSettings.ts`**

Add `StoredCustomPresetProfile` and `guestPresetId` / `guestPresetProfiles` to `StoredProviderSettingsV2`. Key helpers to implement in `src/main/services/ProviderSettings.ts`:

```ts
interface StoredCustomPresetProfile {
  baseUrl: string
  apiMode: ApiMode
  model: string
  fastModel: string
  classifierModel: string
  embeddingModel: string
  apiKey: string
  models: ZipplyCodeModel[]
}

function normalizeGuestApiMode(raw: unknown, presetId: ApiPresetId): ApiMode {
  const preset = getApiPreset(presetId)
  const candidate: ApiMode = raw === 'responses'
    ? 'responses'
    : raw === 'anthropic_messages'
      ? 'anthropic_messages'
      : raw === 'chat_completions'
        ? 'chat_completions'
        : preset.defaultApiMode
  return preset.supportedApiModes.includes(candidate) ? candidate : preset.defaultApiMode
}

function defaultProfileForPreset(presetId: ApiPresetId): StoredCustomPresetProfile {
  const preset = getApiPreset(presetId)
  return {
    baseUrl: preset.baseUrl,
    apiMode: preset.defaultApiMode,
    model: preset.defaultModels.model,
    fastModel: preset.defaultModels.fastModel,
    classifierModel: preset.defaultModels.classifierModel,
    embeddingModel: preset.defaultModels.embeddingModel,
    apiKey: '',
    models: []
  }
}
```

Ensure:
- In `load()`: migrate legacy `openrouter_settings_v1` and old V2 without `guestPresetProfiles` by inferring `guestPresetId = isApiPresetId(parsed.guestPresetId) ? parsed.guestPresetId : matchApiPresetByBaseUrl(guestBaseUrl)` and seeding `guestPresetProfiles[guestPresetId]` from the flat fields.
- In `buildCustomApiSnapshot(saved)`: project safe `presetProfiles` (`hasKey: Boolean(profile.apiKey)`, never returning `apiKey`), set `presetId: saved.guestPresetId`, and include `presetId` on `ProviderStatus`.
- In `save(input)` (non-Zipply branch):
  1. Resolve candidate preset: `isApiPresetId(raw.presetId) ? raw.presetId : typeof raw.baseUrl === 'string' ? matchApiPresetByBaseUrl(raw.baseUrl) : previous.guestPresetId`.
  2. Resolve URL: `raw.baseUrl !== undefined ? raw.baseUrl : candidatePreset !== 'custom' ? getApiPreset(candidatePreset).baseUrl : prevCandidate.baseUrl`.
  3. Normalize URL (`normalizeGuestBaseUrl`), then if `candidatePreset !== 'custom'` and `normalizePresetBaseUrl(guestBaseUrl) !== normalizePresetBaseUrl(getApiPreset(candidatePreset).baseUrl)`, switch `resolvedPresetId = matchApiPresetByBaseUrl(guestBaseUrl)`.
  4. Compute `originChanged = resolvedPresetId === 'custom' && hasOriginChanged(prevProfile.baseUrl, guestBaseUrl)` (so switching presets never clears other presets' keys).
  5. When `!preset.supportsEmbeddings` and `raw.embeddingModel` is omitted/empty, store `guestEmbeddingModel = ''` instead of falling back to `DEFAULT_GUEST_MODELS.embeddingModel`.
  6. Update `guestPresetProfiles[resolvedPresetId]` and mirror into the flat `guest*` fields.
- In `setActiveModel(model, reasoningEffort)`: update `guestPresetProfiles[saved.guestPresetId].model` alongside `guestModel`.
- In `getChatConfig()`: include `presetId: saved.guestPresetId` and return `embeddingModel: saved.guestEmbeddingModel` (allowing `''` when `!getApiPreset(saved.guestPresetId).supportsEmbeddings`).
- In `importGuestModels(overrideBaseUrl?, overrideApiKey?, overridePresetId?)`:
  ```ts
  const targetPresetId = isApiPresetId(overridePresetId)
    ? overridePresetId
    : (typeof overrideBaseUrl === 'string' && overrideBaseUrl.trim()
        ? matchApiPresetByBaseUrl(overrideBaseUrl)
        : previous.guestPresetId)
  const preset = getApiPreset(targetPresetId)
  const prevProfile = previous.guestPresetProfiles[targetPresetId] ?? defaultProfileForPreset(targetPresetId)
  const targetBaseUrl = normalizeGuestBaseUrl(
    typeof overrideBaseUrl === 'string' && overrideBaseUrl.trim()
      ? overrideBaseUrl
      : (prevProfile.baseUrl || preset.baseUrl),
    true
  )
  const targetApiMode = normalizeGuestApiMode(prevProfile.apiMode, targetPresetId)
  const authScheme = resolvePresetAuthScheme(targetPresetId, targetApiMode)
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (authScheme === 'anthropic_x_api_key') {
    headers['anthropic-version'] = '2023-06-01'
    if (apiKey) headers['x-api-key'] = apiKey
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }
  ```
  After parsing `/models`, enrich `context_length` via `getModelContextLength(m.id, m.context_length)` when `0`, set `nextEmbeddingModel = preset.supportsEmbeddings ? ... : ''`, and update `nextProfiles[targetPresetId]` (plus mirror flat `guest*` fields when `targetPresetId === previous.guestPresetId` or explicitly targeted).

- [ ] **Step 4: Wire `presetId` through IPC, Preload, and `settingsService.ts`**

1. In `src/main/index.ts`:
```ts
ipcMain.handle('provider:importModels', async (event, payload: { baseUrl?: unknown; apiKey?: unknown; mode?: unknown; presetId?: unknown } = {}) => {
  requireMainFrame(event)
  const forceGuest = payload.mode === 'guest' || (typeof payload.baseUrl === 'string' && payload.baseUrl.trim().length > 0) || isApiPresetId(payload.presetId)
  if (!forceGuest && authService.getState().authMode === 'zipply') {
    await authService.refreshModels({ force: true })
    return provider.getStatus()
  }
  return provider.importGuestModels(
    typeof payload.baseUrl === 'string' ? payload.baseUrl : undefined,
    typeof payload.apiKey === 'string' ? payload.apiKey : undefined,
    isApiPresetId(payload.presetId) ? payload.presetId : undefined
  )
})
```
2. In `src/preload/index.ts` and `src/preload/index.d.ts`: add `presetId?: ApiPresetId` to `provider.importModels`.
3. In `src/renderer/src/services/settingsService.ts`:
   - Extend `normalizeApiMode` to accept `'anthropic_messages'`.
   - Maintain `presetId` and `presetProfiles` inside `ROUTER_FALLBACK_KEY` and `${LOCAL_SECRET_PREFIX}${presetId}`; skip `MODEL_ID` check on empty `embeddingModel` when `!getApiPreset(presetId).supportsEmbeddings`.
   - Pass `presetId` in `importRouterModels(baseUrl, apiKey, mode, presetId)`.

- [ ] **Step 5: Run tests and typecheck**

Run: `node --test tests/provider-settings.test.cjs tests/shared-auth-contracts.test.cjs tests/api-presets.test.cjs`
Expected: PASS

Run: `npm run typecheck`
Expected: PASS

- [ ] **Step 6: Commit Task 2**

```bash
git add src/main/services/ProviderSettings.ts src/main/index.ts src/preload/index.ts src/preload/index.d.ts src/renderer/src/services/settingsService.ts tests/provider-settings.test.cjs
git commit -m "feat(presets): persist isolated profiles per preset and support Anthropic /models import"
```

---

### Task 3: Native Anthropic Messages Protocol & Embeddings Guard

**Files:**
- Create: `src/main/agent/services/chat/anthropicProtocol.ts`
- Modify: `src/main/agent/services/chat/types.ts`
- Modify: `src/main/agent/services/chat/messageSanitizer.ts`
- Modify: `src/main/agent/services/ChatService.ts`
- Modify: `src/main/agent/core/ContextCompactor.ts`
- Modify: `src/main/agent/core/AgentRunner.ts`
- Modify: `src/main/services/context/EmbeddingProvider.ts`
- Test: `tests/anthropic-protocol.test.cjs`
- Modify: `tests/code-context-vectorization.test.cjs`

**Interfaces:**
- Produces in `src/main/agent/services/chat/types.ts`:
  - `export type AnthropicContentBlock = Record<string, unknown> & { type: string }`
  - `export function usesAnthropicApi(config?: ChatConfig): boolean`
  - `presetId?: ApiPresetId` on `ChatConfig`
  - `anthropicBlocks?: readonly AnthropicContentBlock[]` on `ChatResponse`
- Produces in `src/main/agent/core/ContextCompactor.ts`:
  - `anthropicBlocks?: readonly AnthropicContentBlock[]` on `OpenAiMessage`
- Produces in `src/main/agent/services/chat/anthropicProtocol.ts`:
  - `export function buildAnthropicBody(cleanModel: string, messages: OpenAiMessage[], tools: OpenAiToolDefinition[] | undefined, config: ChatConfig, isStreaming: boolean): Record<string, unknown>`
  - `export function parseAnthropicJson(json: any, onContentChunk?: ..., onReasoningChunk?: ...): ChatResponse`
  - `export async function parseAnthropicStream(response: Response, onContentChunk?: ..., onReasoningChunk?: ..., onToolCallChunk?: ...): Promise<ChatResponse>`

- [ ] **Step 1: Write failing tests in `tests/anthropic-protocol.test.cjs` and `tests/code-context-vectorization.test.cjs`**

Create `tests/anthropic-protocol.test.cjs` covering:
1. `buildAnthropicBody`:
   - Hoists leading `system` / `developer` messages into `system: [{ type: 'text', text, cache_control: { type: 'ephemeral' } }]`.
   - Converts `image_url` base64 data URI to Anthropic `{ type: 'image', source: { type: 'base64', media_type, data } }`.
   - Merges consecutive `tool` messages into a single `user` turn with `tool_result` blocks.
   - Echoes `msg.anthropicBlocks` verbatim (including `thinking` + `signature` + `tool_use`) when present on `assistant`.
   - Maps `reasoningEffort: 'high'` to `thinking: { type: 'enabled', budget_tokens: 16384 }`, ensures `max_tokens > 16384`, and omits `temperature`.
   - Converts `OpenAiToolDefinition[]` to `{ name, description, input_schema }`.
2. `parseAnthropicStream`:
   - Streams `message_start`, `thinking_delta`, `signature_delta`, `text_delta`, `input_json_delta`, `content_block_stop`, `message_delta`, `message_stop`.
   - Returns reconstructed `content`, `reasoningContent`, `toolCalls`, `anthropicBlocks` (containing `thinking` with accumulated `signature` and `tool_use` with parsed `input`), and normalized `usage` including `cachedTokens`.
   - Maps `stop_reason: 'max_tokens'` to `status: 'incomplete'`, `incompleteReason: 'max_output_tokens'`.
3. `ChatService.chat`:
   - Sends `POST https://api.anthropic.com/v1/messages` with `x-api-key` and `anthropic-version: 2023-06-01` (and NO `Authorization` header) when `apiMode: 'anthropic_messages'`.
4. `EmbeddingProvider`:
   - Returns clear unavailable reason when `presetId: 'anthropic'` or `apiMode: 'anthropic_messages'` without calling `fetch`.

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const built = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    loader: { '.svg': 'dataurl' }
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('buildAnthropicBody translates system, base64 images, tools, thinking, and preserved anthropicBlocks', () => {
  const { buildAnthropicBody } = load('src/main/agent/services/chat/anthropicProtocol.ts')

  const body = buildAnthropicBody(
    'claude-sonnet-4-5',
    [
      { role: 'system', content: 'Be precise.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect image' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
        ]
      },
      {
        role: 'assistant',
        content: 'Checking',
        anthropicBlocks: [
          { type: 'thinking', thinking: 'Need tool', signature: 'sig-123' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } }
        ],
        tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }]
      },
      { role: 'tool', tool_call_id: 'toolu_1', name: 'read_file', content: 'ok' }
    ],
    [
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
        }
      }
    ],
    { apiMode: 'anthropic_messages', reasoningEffort: 'high', temperature: 0.4 },
    true
  )

  assert.equal(body.model, 'claude-sonnet-4-5')
  assert.equal(body.stream, true)
  assert.equal(body.temperature, undefined)
  assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 16384 })
  assert.ok(body.max_tokens > 16384)
  assert.deepEqual(body.system, [{ type: 'text', text: 'Be precise.', cache_control: { type: 'ephemeral' } }])
  assert.equal(body.messages.length, 3)
  assert.deepEqual(body.messages[0].content[1], {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'AAAA' }
  })
  assert.deepEqual(body.messages[1].content[0], { type: 'thinking', thinking: 'Need tool', signature: 'sig-123' })
  assert.deepEqual(body.messages[2], {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }]
  })
  assert.deepEqual(body.tools, [
    {
      name: 'read_file',
      description: 'Read a file',
      input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      cache_control: { type: 'ephemeral' }
    }
  ])
})

test('parseAnthropicStream handles thinking_delta, signature_delta, text_delta, input_json_delta, and max_tokens', async () => {
  const { parseAnthropicStream } = load('src/main/agent/services/chat/anthropicProtocol.ts')

  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":40}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-abc"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Done"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_9","name":"list_dir","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\".\\"}"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":55}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  ].join('')

  const res = new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
  const chunks = []
  const reasoning = []
  const toolDeltas = []
  const parsed = await parseAnthropicStream(
    res,
    c => chunks.push(c),
    r => reasoning.push(r),
    (id, name, d, full) => toolDeltas.push({ id, name, d, full })
  )

  assert.equal(chunks.join(''), 'Done')
  assert.equal(reasoning.join(''), 'Step 1')
  assert.equal(parsed.toolCalls.length, 1)
  assert.equal(parsed.toolCalls[0].argumentsJson, '{"path":"."}')
  assert.deepEqual(parsed.anthropicBlocks?.[0], { type: 'thinking', thinking: 'Step 1', signature: 'sig-abc' })
  assert.equal(parsed.usage?.promptTokens, 140)
  assert.equal(parsed.usage?.completionTokens, 55)
  assert.equal(parsed.usage?.cachedTokens, 40)
  assert.equal(parsed.status, 'completed')
})

test('ChatService sends x-api-key and anthropic-version to /messages for anthropic_messages', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const calls = []
  const res = await ChatService.chat(
    {
      authMode: 'guest',
      presetId: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiMode: 'anthropic_messages',
      apiKey: 'sk-ant-test',
      model: 'claude-sonnet-4-5',
      stream: false,
      requestTransport: async (url, init) => {
        const headers = new Headers(init.headers)
        calls.push({
          url: String(url),
          xApiKey: headers.get('x-api-key'),
          anthropicVersion: headers.get('anthropic-version'),
          auth: headers.get('Authorization'),
          body: JSON.parse(init.body)
        })
        return Response.json({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Hello from Claude' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 }
        })
      }
    },
    [{ role: 'user', content: 'Hi' }]
  )

  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages')
  assert.equal(calls[0].xApiKey, 'sk-ant-test')
  assert.equal(calls[0].anthropicVersion, '2023-06-01')
  assert.equal(calls[0].auth, null)
  assert.equal(res.content, 'Hello from Claude')
})
```

Also add a test in `tests/code-context-vectorization.test.cjs` verifying `EmbeddingProvider.getUnavailableReason('enabled')` returns a diagnostic string for `presetId: 'anthropic'` / `apiMode: 'anthropic_messages'` without calling `ChatService.embed`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test tests/anthropic-protocol.test.cjs tests/code-context-vectorization.test.cjs`
Expected: FAIL because `anthropicProtocol.ts` and `usesAnthropicApi` do not exist yet.

- [ ] **Step 3: Implement `anthropicProtocol.ts` and wire types, sanitizer, `ChatService`, `AgentRunner`, `EmbeddingProvider`**

1. `src/main/agent/core/ContextCompactor.ts`:
```ts
export type AnthropicContentBlock = Record<string, unknown> & { type: string }
// Add onto OpenAiMessage:
anthropicBlocks?: readonly AnthropicContentBlock[]
```

2. `src/main/agent/services/chat/types.ts`:
```ts
// Add to ChatConfig:
presetId?: ApiPresetId
// Add to ChatResponse:
anthropicBlocks?: readonly AnthropicContentBlock[]
// Add helper:
export function usesAnthropicApi(config?: ChatConfig): boolean {
  return config?.apiMode === 'anthropic_messages' || /\/messages\/*$/.test(config?.baseUrl || '')
}
```

3. `src/main/agent/services/chat/messageSanitizer.ts`:
   - In `sanitizeMessages`: `const keepAnthropicBlocks = usesAnthropicApi(config)` and preserve `...(keepAnthropicBlocks && rawMsg.anthropicBlocks?.length ? { anthropicBlocks: rawMsg.anthropicBlocks } : {})` on `assistant` turns (mirroring `responsesOutput`).

4. `src/main/agent/core/AgentRunner.ts`:
   - In `toSavedHistory`: strip `anthropicBlocks: _anthropicBlocks` alongside `responsesOutput: _responsesOutput`.
   - In `drainSteers`, `pushInterimAssistant`, and tool-call `messages.push(...)`: pass `anthropicBlocks` identically to `responsesOutput`.

5. Create `src/main/agent/services/chat/anthropicProtocol.ts`:
```ts
import type { AnthropicContentBlock, OpenAiMessage } from '../../core/ContextCompactor'
import {
  normalizeUsage,
  type ChatConfig,
  type ChatResponse,
  type ChatResponseStatus,
  type ChatResponseUsage,
  type OpenAiToolDefinition,
  type ToolCallChunk
} from './types'

const THINKING_BUDGETS: Record<string, number> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32000
}

function toAnthropicPart(part: { type: string; text?: string; image_url?: { url: string } }): AnthropicContentBlock | null {
  if (part.type === 'image_url' && part.image_url?.url) {
    const url = part.image_url.url
    const match = url.match(/^data:([^;]+);base64,(.+)$/i)
    if (match) {
      return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } }
    }
    if (/^https?:\/\//i.test(url)) {
      return { type: 'image', source: { type: 'url', url } }
    }
    return { type: 'text', text: '[Прикреплённое изображение]' }
  }
  return part.text ? { type: 'text', text: part.text } : null
}

function pushTurn(
  turns: Array<{ role: 'user' | 'assistant'; content: AnthropicContentBlock[] }>,
  role: 'user' | 'assistant',
  blocks: AnthropicContentBlock[]
): void {
  if (blocks.length === 0) return
  const last = turns[turns.length - 1]
  if (last && last.role === role) {
    last.content.push(...blocks)
  } else {
    turns.push({ role, content: [...blocks] })
  }
}

export function buildAnthropicBody(
  cleanModel: string,
  messages: OpenAiMessage[],
  tools: OpenAiToolDefinition[] | undefined,
  config: ChatConfig,
  isStreaming: boolean
): Record<string, unknown> {
  const systemTexts: string[] = []
  const turns: Array<{ role: 'user' | 'assistant'; content: AnthropicContentBlock[] }> = []

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer') {
      if (typeof msg.content === 'string' && msg.content.trim()) {
        systemTexts.push(msg.content.trim())
      }
      continue
    }
    if (msg.role === 'tool') {
      pushTurn(turns, 'user', [{
        type: 'tool_result',
        tool_use_id: msg.tool_call_id || '',
        content: typeof msg.content === 'string' && msg.content ? msg.content : '(completed with no output)'
      }])
      continue
    }
    if (msg.role === 'user') {
      const blocks: AnthropicContentBlock[] = Array.isArray(msg.content)
        ? msg.content.map(toAnthropicPart).filter((b): b is AnthropicContentBlock => b !== null)
        : (typeof msg.content === 'string' && msg.content ? [{ type: 'text', text: msg.content }] : [])
      pushTurn(turns, 'user', blocks)
      continue
    }
    if (msg.role === 'assistant') {
      if (msg.anthropicBlocks && msg.anthropicBlocks.length > 0) {
        pushTurn(turns, 'assistant', [...msg.anthropicBlocks])
        continue
      }
      const blocks: AnthropicContentBlock[] = []
      if (typeof msg.content === 'string' && msg.content.trim() && !(msg.tool_calls?.length && msg.content === '(empty response)')) {
        blocks.push({ type: 'text', text: msg.content })
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          let parsedInput: Record<string, unknown> = {}
          try {
            const raw = JSON.parse(tc.function.arguments || '{}')
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsedInput = raw as Record<string, unknown>
          } catch { /* fallback empty object */ }
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: parsedInput })
        }
      }
      pushTurn(turns, 'assistant', blocks)
    }
  }

  if (turns.length === 0 || turns[0].role !== 'user') {
    turns.unshift({ role: 'user', content: [{ type: 'text', text: 'Continue' }] })
  }

  const effort = (config.reasoningEffort || '').trim().toLowerCase()
  const budgetTokens = THINKING_BUDGETS[effort]
  const baseMaxTokens = typeof config.maxTokens === 'number' && config.maxTokens > 0 ? Math.floor(config.maxTokens) : 16384
  const maxTokens = budgetTokens ? Math.max(baseMaxTokens, budgetTokens + 4096) : baseMaxTokens

  const body: Record<string, unknown> = {
    model: cleanModel,
    max_tokens: maxTokens,
    messages: turns,
    stream: isStreaming
  }

  if (systemTexts.length > 0) {
    body.system = [{ type: 'text', text: systemTexts.join('\n\n'), cache_control: { type: 'ephemeral' } }]
  }
  if (budgetTokens) {
    body.thinking = { type: 'enabled', budget_tokens: budgetTokens }
  } else if (typeof config.temperature === 'number') {
    body.temperature = Math.max(0, Math.min(1, config.temperature))
  }
  if (tools && tools.length > 0) {
    body.tools = tools.map((t, idx) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
      ...(idx === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {})
    }))
    body.tool_choice = { type: 'auto' }
  }
  return body
}
```
   Also implement `parseAnthropicJson` and `parseAnthropicStream` in `anthropicProtocol.ts`:
   - `parseAnthropicJson`: extracts `thinking`, `redacted_thinking`, `text`, `tool_use` blocks into `content`, `reasoningContent`, `toolCalls`, `anthropicBlocks`, maps `stop_reason === 'max_tokens'` to `status: 'incomplete'`, `incompleteReason: 'max_output_tokens'`, and computes `usage` (`promptTokens = input_tokens + cache_creation_input_tokens + cache_read_input_tokens`, `completionTokens = output_tokens`, `totalTokens = promptTokens + completionTokens`, `cachedTokens = cache_read_input_tokens`).
   - `parseAnthropicStream`: parses SSE `event:` + `data:` frames (`message_start`, `content_block_start`, `content_block_delta` (`thinking_delta`, `signature_delta`, `text_delta`, `input_json_delta`), `content_block_stop`, `message_delta`, `message_stop`, `error`), reconstructing identical `anthropicBlocks` and `toolCalls` and detecting incomplete streams when `message_stop` was not received after partial output.

6. `src/main/agent/services/ChatService.ts`:
   - In `_sendRequest`:
     ```ts
     const useResponsesApi = usesResponsesApi(config)
     const useAnthropicApi = !useResponsesApi && usesAnthropicApi(config)
     const url = useAnthropicApi
       ? (baseUrl.endsWith('/messages') ? baseUrl : `${baseUrl}/messages`)
       : useResponsesApi
         ? (baseUrl.endsWith('/responses') ? baseUrl : `${baseUrl}/responses`)
         : (baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`)
     ```
   - Build body with `buildAnthropicBody` when `useAnthropicApi`.
   - Headers: when `useAnthropicApi`, set `'anthropic-version': '2023-06-01'` and `'x-api-key': config.apiKey.trim()` instead of `'Authorization': \`Bearer ...\``.
   - Parse response with `parseAnthropicStream` / `parseAnthropicJson` when `useAnthropicApi`.

7. `src/main/services/context/EmbeddingProvider.ts`:
   - Update `getUnavailableReason(mode)`:
     ```ts
     if (config.authMode === 'zipply') return null
     if (config.apiMode === 'anthropic_messages') {
       return 'Формат Anthropic Messages не поддерживает API эмбеддингов — используется текстовый поиск по коду.'
     }
     const effectivePresetId = config.presetId ?? matchApiPresetByBaseUrl(config.baseUrl)
     const preset = getApiPreset(effectivePresetId)
     if (!preset.supportsEmbeddings) {
       return `Провайдер ${preset.label} не поддерживает API эмбеддингов — используется текстовый поиск по коду.`
     }
     ```

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test tests/anthropic-protocol.test.cjs tests/code-context-vectorization.test.cjs tests/request-optimization.test.cjs`
Expected: PASS

Run: `npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit Task 3**

```bash
git add src/main/agent/services/chat/anthropicProtocol.ts src/main/agent/services/chat/types.ts src/main/agent/services/chat/messageSanitizer.ts src/main/agent/services/ChatService.ts src/main/agent/core/ContextCompactor.ts src/main/agent/core/AgentRunner.ts src/main/services/context/EmbeddingProvider.ts tests/anthropic-protocol.test.cjs tests/code-context-vectorization.test.cjs
git commit -m "feat(anthropic): add native Messages API protocol and embeddings guard"
```

---

### Task 4: Markup, Grouped `.zipply-select`, Styles & `DESIGN.md`

**Files:**
- Modify: `src/renderer/src/settings/settings-controls.ts:1-110`
- Modify: `src/renderer/index.html:402-445,968-1095`
- Modify: `src/renderer/src/assets/settings-view.css`
- Modify: `src/renderer/src/assets/auth-gate.css`
- Modify: `DESIGN.md`

**Interfaces:**
- Produces in `src/renderer/src/settings/settings-controls.ts`:
  - Optional `group?: string` on `SelectOptionItem`, rendering `<div class="zipply-dropdown-group" role="presentation">` headings when `item.group` changes while keeping `[role="option"]` keyboard navigation working.
- Produces in `src/renderer/index.html`:
  - `#settings-router-preset-select` inside `#settings-guest-connection-card`
  - Third `<button class="settings-segment" type="button" role="radio" aria-checked="false" data-value="anthropic_messages">Anthropic</button>` inside `[data-setting="apiMode"]`
  - `<p class="settings-row-desc settings-model-note" id="settings-model-embedding-note" hidden></p>` under `#settings-model-embedding-row`
  - `#auth-guest-preset-select` inside `#auth-gate-guest-form`

- [ ] **Step 1: Extend `bindCustomSelect` in `src/renderer/src/settings/settings-controls.ts`**

Add `group?: string` to `SelectOptionItem` and render non-interactive group labels in `setOptions`:

```ts
export interface SelectOptionItem {
  value: string
  label: string
  group?: string
  badge?: string
  title?: string
  disabled?: boolean
}
```

Inside `setOptions`:
```ts
    let lastGroup = ''
    const nodes: HTMLElement[] = []
    for (const item of items) {
      if (item.group && item.group !== lastGroup) {
        lastGroup = item.group
        const groupEl = document.createElement('div')
        groupEl.className = 'zipply-dropdown-group'
        groupEl.setAttribute('role', 'presentation')
        groupEl.textContent = item.group
        nodes.push(groupEl)
      }
      const btn = document.createElement('button')
      // existing option rendering
      nodes.push(btn)
    }
    menu.replaceChildren(...nodes)
```

Also allow `bindCustomSelect` to work seamlessly with an optional `onOpenChange?: (open: boolean) => void` callback (3rd optional parameter) so `.auth-gate-stage` can toggle `data-dropdown-open="true"` when `#auth-guest-preset-select` opens/closes!

- [ ] **Step 2: Update `src/renderer/index.html`**

1. In `#auth-gate-guest-form` (right above `Base URL`):
   ```html
   <div class="auth-gate-field">
     <span class="auth-gate-label">Провайдер</span>
     <div class="zipply-select auth-gate-select" id="auth-guest-preset-select" data-value="custom">
       <button class="zipply-select-trigger" id="auth-guest-preset-trigger" type="button" aria-haspopup="listbox" aria-expanded="false">
         <span class="zipply-select-value">Свой URL</span>
         <span class="ui-icon pack-icon icon-chevron zipply-select-chevron" aria-hidden="true"></span>
       </button>
       <div class="zipply-dropdown-menu zipply-scroll" role="listbox" hidden></div>
     </div>
   </div>
   ```
2. In `#settings-guest-connection-card` (right above `#settings-router-base-url-row`):
   ```html
   <div class="settings-row" id="settings-router-preset-row">
     <div class="settings-row-info">
       <label class="settings-row-label" for="settings-router-preset-trigger">Пресет API</label>
       <p class="settings-row-desc">Популярные провайдеры и роутеры со своим сохранённым ключом</p>
     </div>
     <div class="zipply-select settings-preset-select" id="settings-router-preset-select" data-value="custom">
       <button class="zipply-select-trigger" id="settings-router-preset-trigger" type="button" aria-haspopup="listbox" aria-expanded="false">
         <span class="zipply-select-value">Свой URL</span>
         <span class="ui-icon pack-icon icon-chevron zipply-select-chevron" aria-hidden="true"></span>
       </button>
       <div class="zipply-dropdown-menu zipply-scroll" role="listbox" hidden></div>
     </div>
   </div>
   ```
3. In `[data-setting="apiMode"]`: add `<button class="settings-segment" type="button" role="radio" aria-checked="false" data-value="anthropic_messages">Anthropic</button>`.
4. Under `#settings-model-embedding-custom-wrap`: add `<p class="settings-row-desc settings-model-note" id="settings-model-embedding-note" hidden></p>`.

- [ ] **Step 3: Add styling in `settings-view.css` and `auth-gate.css`, and update `DESIGN.md`**

1. In `src/renderer/src/assets/settings-view.css`:
   - `.zipply-dropdown-group` (`padding: 6px 10px 3px; font: 600 11px/14px Inter, system-ui, sans-serif; color: var(--text-muted); letter-spacing: 0.02em; user-select: none;`)
   - `.settings-preset-select { min-inline-size: 210px; }`
   - `.settings-model-note { margin-block-start: -4px; color: var(--text-muted); }`
2. In `src/renderer/src/assets/auth-gate.css`:
   - `.auth-gate-stage[data-dropdown-open='true'] { overflow: visible; }`
   - `.auth-gate-select { inline-size: 100%; min-inline-size: 0; max-inline-size: none; }`
   - Match `.auth-gate-select .zipply-select-trigger` (`border-radius: 14px; min-block-size: 42px; background: rgb(255 255 255 / 5%); box-shadow: inset 0 0 0 0.4px rgb(255 255 255 / 9%);`) and `.zipply-dropdown-menu` tokens (`#202020` / `var(--control-surface)`, `0.4px` outline, `clip-path` motion).
3. In `DESIGN.md` line 33: mention the 15 API provider presets + «Свой URL», per-preset key/model persistence, and native Anthropic Messages (`anthropic_messages`) support alongside `Chat Completions` and `Responses`.

- [ ] **Step 4: Run typecheck & build to verify HTML/CSS/TS compilation**

Run: `npm run build`
Expected: PASS

- [ ] **Step 5: Commit Task 4**

```bash
git add src/renderer/src/settings/settings-controls.ts src/renderer/index.html src/renderer/src/assets/settings-view.css src/renderer/src/assets/auth-gate.css DESIGN.md
git commit -m "feat(ui): add API preset selector markup, grouped dropdowns, and styling"
```

---

### Task 5: Wire Settings & Auth Gate Controllers + E2E & Integration Tests

**Files:**
- Modify: `src/renderer/src/settings/sections/providers-models.ts`
- Modify: `src/renderer/src/auth-gate.ts`
- Modify: `tests/settings-overhaul.test.cjs`
- Create: `tests/auth-gate-presets.test.cjs`
- Modify: `tests/e2e/electron-oauth-guest.test.cjs`

**Interfaces:**
- Consumes: `API_PRESETS`, `ApiPresetId`, `getApiPreset`, `matchApiPresetByBaseUrl` from `src/shared/apiPresets.ts`; `bindCustomSelect` (`group` + `onOpenChange`) from `src/renderer/src/settings/settings-controls.ts`; `initDropdownGlobalDismiss` or document outside-click dismiss for `#auth-guest-preset-select`.

- [ ] **Step 1: Write failing UI tests in `tests/settings-overhaul.test.cjs` and `tests/auth-gate-presets.test.cjs`**

1. In `tests/settings-overhaul.test.cjs`, add:
```js
test('mountProvidersModelsSection switches between API presets with isolated drafts, Anthropic mode, and embedding hint', async t => {
  const dom = createDomEnv(t)
  const { mountProvidersModelsSection, loadAuthState } = loadSettingsOverhaulBundle()
  // Build panel including #settings-router-preset-select, anthropic_messages segment, and #settings-model-embedding-note
  // Assert:
  // 1) preset dropdown renders all 16 options and badges 'Ключ' for openrouter when presetProfiles.openrouter.hasKey === true
  // 2) selecting 'anthropic' sets baseUrlInput.value = 'https://api.anthropic.com/v1', apiKeyInput.placeholder = 'sk-ant-...',
  //    selects 'anthropic_messages', disables/hides chat_completions/responses segments, and reveals embeddingNote
  // 3) typing apiKey 'sk-ant-draft', switching to 'openrouter', then switching back to 'anthropic' restores 'sk-ant-draft'
  // 4) typing 'https://proxy.custom/v1' into baseUrlInput auto-switches preset select to 'custom'
})
```
2. Create `tests/auth-gate-presets.test.cjs`:
```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const EventEmitter = require('node:events')
const Module = require('node:module')
const path = require('node:path')

test('auth-gate preset selector populates Base URL, model, and saves Anthropic apiMode', async () => {
  // Mount minimal DOM with #auth-gate, #auth-gate-stage, #auth-gate-guest-form,
  // #auth-guest-preset-select, #auth-guest-base-url, #auth-guest-api-key, #auth-guest-model
  // Mock window.api.auth + window.api.provider.save
  // Select 'anthropic' -> assert baseUrl === 'https://api.anthropic.com/v1', placeholder === 'sk-ant-...', model === 'claude-sonnet-4-5'
  // Submit form -> assert provider.save received presetId: 'anthropic', apiMode: 'anthropic_messages'
})
```
*(Expand both tests with the `FakeElement` DOM helpers matching `tests/settings-overhaul.test.cjs`'s `createDomEnv` when implementing.)*

- [ ] **Step 2: Run failing tests**

Run: `node --test tests/settings-overhaul.test.cjs tests/auth-gate-presets.test.cjs`
Expected: FAIL because `providers-models.ts` and `auth-gate.ts` don't wire the preset selects yet.

- [ ] **Step 3: Implement preset controller logic in `src/renderer/src/settings/sections/providers-models.ts`**

1. Track `activePresetId: ApiPresetId` and an in-memory session draft map `draftByPreset = new Map<ApiPresetId, PresetDraftState>()` (cleared on successful `saveAll` or external `refresh`).
2. `buildPresetSelectOptions(provider)`: maps `API_PRESETS` into `SelectOptionItem[]` with `group: preset.group` and `badge: hasSavedKey ? 'Ключ' : undefined`.
3. `syncApiModeSegments(preset, targetMode)`:
   - For each `[role="radio"]` inside `apiModeGroup`: hide/disable modes not in `preset.supportedApiModes`, and coerce `activeApiMode` into `preset.supportedApiModes` (falling back to `preset.defaultApiMode`).
4. `applyPresetToForm(presetId, provider)`:
   - Save current form values into `draftByPreset.set(activePresetId, ...)`.
   - Load profile from `draftByPreset.get(presetId)` OR `custom.presetProfiles?.[presetId]` OR `preset.defaultModels` + `preset.baseUrl` + `preset.defaultApiMode`.
   - Populate `baseUrlInput.value`, `apiKeyInput.value` (from draft or `''`), `apiKeyInput.placeholder = preset.keyPlaceholder`, `keyBadge`, `apiMode` segments, model role selectors (`starterModels` when profile has no imported `models` — keeping `'custom'` backed by `GUEST_*_MODEL_PRESETS` so existing E2E expectations remain identical!), and `#settings-model-embedding-note` (`hidden = preset.supportsEmbeddings`, showing `'Выбранный провайдер не поддерживает API эмбеддингов — поиск по коду работает в текстовом режиме.'`).
   - Disable `#settings-model-embedding-select` trigger (or keep optional empty `''`) and send `embeddingModel: preset.supportsEmbeddings ? (embeddingField.getValue() || preset.defaultModels.embeddingModel) : ''` on save!
5. On `baseUrlInput` `input` event:
   - `const matched = matchApiPresetByBaseUrl(baseUrlInput.value)`
   - If `matched !== activePresetId`, update `activePresetId = matched`, `presetSelect?.setValue(matched)`, `syncApiModeSegments(getApiPreset(matched), activeApiMode)`, and update `#settings-model-embedding-note`.
6. On `importGuestModelsButton` click: pass `activePresetId` as the 4th arg to `importRouterModels(baseUrl, apiKey, 'guest', activePresetId)`.
7. On `saveAll`: pass `presetId: activePresetId` in `saveRouterSettings(...)` and clear `draftByPreset`.

- [ ] **Step 4: Implement preset selector in `src/renderer/src/auth-gate.ts`**

1. Initialize `#auth-guest-preset-select` via `bindCustomSelect(..., onSelect, onOpenChange)`:
   - Populate options from `API_PRESETS` (`group: preset.group`), defaulting to `'custom'`.
   - Toggle `stageEl.dataset.dropdownOpen = String(open)` in `onOpenChange` so the dropdown menu isn't clipped by `.auth-gate-stage`.
   - Wire outside-click dismiss on `gateEl` via `initDropdownGlobalDismiss` (or `closeAllSettingsDropdowns()` on click/cancel/back).
2. Track `selectedGuestPresetId: ApiPresetId = 'custom'` and `guestModelEditedManually = false` (reset when switching preset cleanly if model matches previous preset's default or wasn't manually customized).
3. On preset change:
   - Fill `guestBaseUrlInput.value = preset.baseUrl`.
   - Update `guestApiKeyInput.placeholder = preset.keyPlaceholder`.
   - Update `guestModelInput.value = preset.defaultModels.model` (if `!guestModelEditedManually` or empty or equals previous preset default).
4. On `guestBaseUrlInput` `input`: sync `selectedGuestPresetId = matchApiPresetByBaseUrl(guestBaseUrlInput.value)` and update preset select value + key placeholder (without clobbering user's `guestModelInput`).
5. On `handleGuestSubmit`:
   - `const preset = getApiPreset(selectedGuestPresetId)`
   - Call `saveRouterSettings({ authMode: 'guest', presetId: selectedGuestPresetId, baseUrl, apiMode: preset.defaultApiMode, model, ...(apiKey ? { apiKey } : {}) })`.

- [ ] **Step 5: Update `tests/e2e/electron-oauth-guest.test.cjs` & run full verification**

1. Add assertions in `tests/e2e/electron-oauth-guest.test.cjs` verifying `#auth-guest-preset-select` and `#settings-router-preset-select` (including selecting a preset, verifying `Base URL` / `Anthropic` format / key persistence across preset switches, without breaking existing guest `/v1/models` flow).
2. Run unit tests:
   `npm test`
   Expected: ALL unit tests PASS.
3. Run typecheck and production build:
   `npm run build`
   Expected: PASS.
4. Run relevant E2E tests:
   `node --test --test-concurrency=1 tests/e2e/electron-oauth-guest.test.cjs tests/e2e/demo-renderer.test.cjs`
   Expected: PASS.

- [ ] **Step 6: Commit Task 5**

```bash
git add src/renderer/src/settings/sections/providers-models.ts src/renderer/src/auth-gate.ts tests/settings-overhaul.test.cjs tests/auth-gate-presets.test.cjs tests/e2e/electron-oauth-guest.test.cjs
git commit -m "feat(presets): wire API presets in Settings and Auth Gate with E2E coverage"
```
