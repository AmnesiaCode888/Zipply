# Zipply OAuth 2.0 + PKCE & Guest Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Migrate Zipply desktop to Zipply OAuth 2.0 + PKCE (`https://api.zipply.my` / `https://web.zipply.my`), dynamic Code API models/chat/embeddings/search, account profile/limits, and Zipply app updates, while preserving a second **Guest with own API** mode (custom OpenAI-compatible Base URL + API key) and removing OpenRouter and cloud STT.

**Architecture:** `ZipplyAuthService` manages OAuth 2.0 + PKCE (`S256`), RFC 8414 discovery, ephemeral loopback HTTP callback + `zipplycode://callback` deep-link handling, `SecretStore` token persistence, single-flight refresh rotation (`refresh_token` rotates on every refresh), `/api/oauth/revoke`, and cached `/api/auth/me`, `/api/auth/me/avatar`, `/api/auth/me/limits`, and `/api/code/models`. `ProviderSettings` replaces `OpenRouterSettings` with `authMode: 'unselected' | 'zipply' | 'guest'`, migrating legacy `openrouter_settings_v1` configs and injecting `authService.createAuthorizedFetch()` via `ChatConfig.requestTransport` for `ChatService`, `EmbeddingProvider`, `WebSearchClient`, and voice LLM/classifiers. Renderer introduces `#auth-gate`, dynamic `#sidebar-profile`, live `#model-picker`, an Account settings tab, and local-only Voice STT.

**Tech Stack:** TypeScript, Electron (`safeStorage`, `shell.openExternal`, protocol client), Node `crypto`/`http`/`node:test`, `esbuild`, Playwright (`playwright-core`).

**Spec:** `docs/superpowers/specs/2026-12-06-oauth-and-guest-mode-design.md`

## Global Constraints
- OAuth endpoints: API `https://api.zipply.my`, Authorize UI `https://web.zipply.my/oauth/authorize`, `client_id: "zipply-code"`, `scope: "profile:read limits:read code:api"`, `code_challenge_method: "S256"`, redirect `http://127.0.0.1:<port>/callback` + `zipplycode://callback`.
- Never expose `accessToken` or `refreshToken` to renderer or `RendererSecretIpc`; store tokens only in main-process `SecretStore`.
- Single-flight lock on `POST /api/oauth/token` refresh because `refresh_token` is rotated and invalidated on every refresh.
- Web-session-only endpoints (`/api/oauth/authorize`, `/api/oauth/sessions`) are never called with OAuth bearer tokens; link users to `https://web.zipply.my` in external browser.
- Guest mode supports only custom OpenAI-compatible servers (`Base URL` + `apiMode` + `apiKey` + optional `Tavily` key); remove OpenRouter branding/presets and remove cloud STT (`voiceProvider: 'router'`) everywhere.
- Local chats, projects, prompts, and vector indexes remain shared across mode switches and sign-out.
- Follow `DESIGN.md`: surfaces `#101010`/`#171717`/`#202020`/`#242424`, borders `#303030`, `clip-path: inset(...)` + directional offset animations, `--accent` primary CTAs, keep existing DOM IDs (`#sidebar-profile`, `#model-picker`, `#settings-workspace`) intact and browser-only demo mode working when `window.api` is absent.
- Verification commands after changes: `npm run typecheck`, `npm test`, `npm run build`, `npm run test:e2e`.

---

### Task 1: Shared Auth, Provider, Models, Updates & WakeWord Contracts

**Files:**
- Create: `src/shared/auth.ts`
- Modify: `src/shared/provider.ts:1-46`
- Modify: `src/shared/models.ts:1-108`
- Modify: `src/shared/updates.ts:1-80`
- Modify: `src/shared/wakeWord.ts:34-54`
- Test: `tests/shared-auth-contracts.test.cjs`

**Interfaces:**
- Produces in `src/shared/auth.ts`:
  - `AuthMode = 'unselected' | 'zipply' | 'guest'`
  - `ZipplySessionStatus = 'signed_out' | 'authorizing' | 'authenticated' | 'expired'`
  - `ZipplyModelCategory = 'chat' | 'classifier' | 'embeddings'`
  - `ZipplyCodeModel`, `ZipplyUserProfile`, `UsageWindowSnapshot`, `ZipplyLimitsSnapshot`, `ZipplyAuthState`, `ZipplyAvatarPayload`
  - `ZIPPLY_OAUTH_API_BASE_URL`, `ZIPPLY_OAUTH_AUTHORIZE_UI_URL`, `ZIPPLY_OAUTH_CLIENT_ID`, `ZIPPLY_OAUTH_SCOPES`, `ZIPPLY_CODE_API_BASE_URL`, `ZIPPLY_WEB_APP_URL`
  - `mapUserDtoToProfile(raw: unknown): ZipplyUserProfile | null`
  - `mapUsageLimitsDtoToSnapshot(raw: unknown): ZipplyLimitsSnapshot | null`
  - `normalizeCodeModelsResponse(raw: unknown): ZipplyCodeModel[]`
- Produces in `src/shared/provider.ts`:
  - `ApiMode = 'chat_completions' | 'responses'`
  - `ProviderStatus`, `ProviderSettingsInput`, `RouterModelRoles` (without `router` or `voiceProvider`)
- Produces in `src/shared/models.ts`:
  - `DEFAULT_GUEST_MODELS`, `GUEST_TEXT_MODEL_PRESETS`, `GUEST_CLASSIFIER_MODEL_PRESETS`, `GUEST_EMBEDDING_MODEL_PRESETS`
  - `resolveModelBrand(modelId: string, iconKey?: string | null): ModelBrandKey`
  - `formatReasoningLabel(level: string): string`
- Produces in `src/shared/updates.ts`:
  - `ZIPPLY_UPDATE_API_URL = 'https://api.zipply.my/api/oauth/apps/zipply-code/update'`
  - `UpdateState` with `releaseNotes: string | null`

- [ ] **Step 1: Write failing test `tests/shared-auth-contracts.test.cjs`**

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

test('auth DTO mappers normalize /api/auth/me, /api/auth/me/limits, and /api/code/models', () => {
  const {
    ZIPPLY_OAUTH_CLIENT_ID,
    ZIPPLY_CODE_API_BASE_URL,
    mapUserDtoToProfile,
    mapUsageLimitsDtoToSnapshot,
    normalizeCodeModelsResponse
  } = load('src/shared/auth.ts')

  assert.equal(ZIPPLY_OAUTH_CLIENT_ID, 'zipply-code')
  assert.equal(ZIPPLY_CODE_API_BASE_URL, 'https://api.zipply.my/api/code')

  const profile = mapUserDtoToProfile({
    id: 'usr_1',
    email: 'user@zipply.my',
    hasTelegramLinked: true,
    hasGoogleLinked: false,
    telegramProfile: {
      username: 'zipply_dev',
      displayName: 'Zipply Dev',
      avatarUrl: '/api/auth/me/avatar'
    }
  })
  assert.deepEqual(profile, {
    id: 'usr_1',
    displayName: 'Zipply Dev',
    username: 'zipply_dev',
    email: 'user@zipply.my',
    hasTelegramLinked: true,
    hasGoogleLinked: false,
    avatarUrl: '/api/auth/me/avatar'
  })

  const limits = mapUsageLimitsDtoToSnapshot({
    fiveHours: { spent: 0.4, reserved: 0.1, limit: 2.0, resetsAt: '2026-12-06T22:00:00Z', remainingApprox: 120 },
    week: { spent: 1.5, reserved: 0, limit: 10.0, resetsAt: '2026-12-13T00:00:00Z' },
    active: { planId: 'pro', expiresAt: '2027-01-01T00:00:00Z' },
    averageCostPerRequest: 0.012,
    requiresTelegramLink: false
  })
  assert.equal(limits.fiveHours.spent, 0.4)
  assert.equal(limits.week.limit, 10)
  assert.equal(limits.activePlanId, 'pro')
  assert.equal(limits.requiresTelegramLink, false)

  const models = normalizeCodeModelsResponse({
    object: 'list',
    data: [
      {
        id: 'glm-5-3-flash-uncensored',
        display_name: 'Zipply Lite',
        description: 'Fast model',
        category: 'chat',
        context_length: 65536,
        is_cybersecurity: false,
        icon_key: 'zipply',
        icon_url: null,
        is_default: true,
        reasoning_levels: ['off', 'low', 'high'],
        default_reasoning_effort: 'low'
      },
      {
        id: 'liquid/d1.3-ultra',
        display_name: 'Liquid Classifier',
        category: 'classifier',
        context_length: 65536,
        is_default: true
      },
      {
        id: 'mongodb/voyage-code-4',
        display_name: 'Voyage Code 4',
        category: 'embeddings',
        context_length: 32000,
        is_default: true
      }
    ]
  })
  assert.equal(models.length, 3)
  assert.equal(models[0].is_default, true)
  assert.deepEqual(models[0].reasoning_levels, ['off', 'low', 'high'])
  assert.equal(models[1].category, 'classifier')
  assert.equal(models[2].category, 'embeddings')
})

test('model brand resolution, local-only STT protocol, and Zipply update endpoint constants', () => {
  const { resolveModelBrand, formatReasoningLabel, DEFAULT_GUEST_MODELS } = load('src/shared/models.ts')
  const { ZIPPLY_UPDATE_API_URL } = load('src/shared/updates.ts')
  const wakeWord = load('src/shared/wakeWord.ts')

  assert.equal(resolveModelBrand('claude-sonnet-5-5', 'anthropic'), 'claude')
  assert.equal(resolveModelBrand('openai-gpt-62-astra', null), 'openai')
  assert.equal(resolveModelBrand('unknown-model', 'zipply'), 'zipply')
  assert.equal(formatReasoningLabel('off'), 'Выкл')
  assert.equal(formatReasoningLabel('high'), 'High')
  assert.equal(DEFAULT_GUEST_MODELS.voiceModel, 'faster-whisper-large-v3-turbo')
  assert.equal(ZIPPLY_UPDATE_API_URL, 'https://api.zipply.my/api/oauth/apps/zipply-code/update')
  assert.ok(wakeWord.VOICE_TRANSCRIBE_CHANNEL)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/shared-auth-contracts.test.cjs`  
Expected: FAIL (`Could not resolve: "src/shared/auth.ts"`).

- [ ] **Step 3: Create `src/shared/auth.ts` and update `src/shared/provider.ts`, `src/shared/models.ts`, `src/shared/updates.ts`, `src/shared/wakeWord.ts`**

Create `src/shared/auth.ts`:
```ts
export type AuthMode = 'unselected' | 'zipply' | 'guest'
export type ZipplySessionStatus = 'signed_out' | 'authorizing' | 'authenticated' | 'expired'
export type ZipplyModelCategory = 'chat' | 'classifier' | 'embeddings'

export const ZIPPLY_OAUTH_API_BASE_URL = 'https://api.zipply.my'
export const ZIPPLY_OAUTH_AUTHORIZE_UI_URL = 'https://web.zipply.my/oauth/authorize'
export const ZIPPLY_WEB_APP_URL = 'https://web.zipply.my'
export const ZIPPLY_CODE_API_BASE_URL = 'https://api.zipply.my/api/code'
export const ZIPPLY_OAUTH_CLIENT_ID = 'zipply-code'
export const ZIPPLY_OAUTH_SCOPES = 'profile:read limits:read code:api'

export interface ZipplyCodeModel {
  id: string
  display_name: string
  description?: string | null
  category: ZipplyModelCategory
  context_length: number
  is_cybersecurity?: boolean
  icon_key?: string | null
  icon_url?: string | null
  is_default?: boolean
  reasoning_levels?: string[]
  default_reasoning_effort?: string | null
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

export interface ZipplyLimitsSnapshot {
  fiveHours: UsageWindowSnapshot
  week: UsageWindowSnapshot
  activePlanId: string | null
  activeExpiresAt: string | null
  averageCostPerRequest: number | null
  requiresTelegramLink: boolean
}

export interface ZipplyAvatarPayload {
  bytes: Uint8Array
  mimeType: string
}

export interface ZipplyAuthState {
  authMode: AuthMode
  sessionStatus: ZipplySessionStatus
  profile: ZipplyUserProfile | null
  avatarVersion: number
  limits: ZipplyLimitsSnapshot | null
  models: ZipplyCodeModel[]
  modelsFetchedAt: number | null
  lastError: string | null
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
  const email = asNonEmptyString(dto.email)
  const username = asNonEmptyString(tg?.username)
  const displayName =
    asNonEmptyString(tg?.displayName) ||
    username ||
    email ||
    'Пользователь Zipply'
  return {
    id,
    displayName,
    username,
    email,
    hasTelegramLinked: dto.hasTelegramLinked === true,
    hasGoogleLinked: dto.hasGoogleLinked === true,
    avatarUrl: asNonEmptyString(tg?.avatarUrl)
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
  return {
    fiveHours: mapWindowSnapshot(dto.fiveHours),
    week: mapWindowSnapshot(dto.week),
    activePlanId: asNonEmptyString(active?.planId),
    activeExpiresAt: asNonEmptyString(active?.expiresAt ?? active?.expiresAtUtc),
    averageCostPerRequest: typeof dto.averageCostPerRequest === 'number' && Number.isFinite(dto.averageCostPerRequest)
      ? dto.averageCostPerRequest
      : null,
    requiresTelegramLink: dto.requiresTelegramLink === true
  }
}

function normalizeModelCategory(raw: unknown): ZipplyModelCategory {
  if (raw === 'classifier' || raw === 'embeddings') return raw
  return 'chat'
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
    seen.add(id)
    const levels = Array.isArray(rec?.reasoning_levels)
      ? rec.reasoning_levels.filter((lv): lv is string => typeof lv === 'string' && lv.trim().length > 0).map(lv => lv.trim())
      : undefined
    const contextLen = typeof rec?.context_length === 'number' && Number.isFinite(rec.context_length) && rec.context_length > 0
      ? Math.floor(rec.context_length)
      : 65536
    models.push({
      id,
      display_name: asNonEmptyString(rec?.display_name) || id,
      description: asNonEmptyString(rec?.description),
      category: normalizeModelCategory(rec?.category),
      context_length: contextLen,
      is_cybersecurity: rec?.is_cybersecurity === true,
      icon_key: asNonEmptyString(rec?.icon_key),
      icon_url: asNonEmptyString(rec?.icon_url),
      is_default: rec?.is_default === true,
      ...(levels ? { reasoning_levels: levels } : {}),
      default_reasoning_effort: asNonEmptyString(rec?.default_reasoning_effort)
    })
  }
  return models
}
```

Update `src/shared/provider.ts`:
```ts
import type { AuthMode } from './auth'

export type ApiMode = 'chat_completions' | 'responses'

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

export interface ProviderStatus extends RouterModelRoles {
  authMode: AuthMode
  baseUrl: string
  apiMode: ApiMode
  reasoningEffort: string
  reasoningByModel: Record<string, string>
  hasKey: boolean
  hasTavilyKey: boolean
  hasFishAudioKey: boolean
  fishAudioVoiceId: string
  fishAudioEnabled: boolean
}

export interface ProviderSettingsInput {
  authMode?: AuthMode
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

Update `src/shared/models.ts`:
```ts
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
```

Update `src/shared/updates.ts`:
- Replace `ZIPPLY_RELEASES_API_URL = 'https://api.github.com/...'` with:
  `export const ZIPPLY_UPDATE_API_URL = 'https://api.zipply.my/api/oauth/apps/zipply-code/update'`
- Add `releaseNotes: string | null` to `UpdateState` (`src/shared/updates.ts:3-12`).

Update `src/shared/wakeWord.ts:34-39`:
- Replace `VoiceRecognitionProtocol` union with:
  `export type VoiceRecognitionProtocol = 'local_whisper'`

- [ ] **Step 4: Run test to verify pass**

Run: `node --test tests/shared-auth-contracts.test.cjs`  
Expected: PASS (2 tests passing).

- [ ] **Step 5: Commit**

```bash
git add src/shared/auth.ts src/shared/provider.ts src/shared/models.ts src/shared/updates.ts src/shared/wakeWord.ts tests/shared-auth-contracts.test.cjs
git commit -m "feat(auth): add shared OAuth, provider, model brand, and update contracts"
```

---

### Task 2: `ZipplyAuthService` — OAuth 2.0 + PKCE, Discovery, Loopback/Deep-Link, Single-Flight Refresh Rotation, Revoke, Profile/Avatar/Limits & Models Cache

**Files:**
- Create: `src/main/services/ZipplyAuthService.ts`
- Test: `tests/zipply-auth.test.cjs`

**Interfaces:**
- Consumes:
  - `SecretStore` (`get`, `set`)
  - `AppStorage` (`get`, `set`)
  - `src/shared/auth.ts` constants & mappers
- Produces `ZipplyAuthService` (extends `EventEmitter`, emits `'state-changed'` with `ZipplyAuthState`):
  - `createPkcePair(): { codeVerifier: string; codeChallenge: string }`
  - `getState(): ZipplyAuthState`
  - `hasTokens(): boolean`
  - `getAvatar(): Promise<ZipplyAvatarPayload | null>`
  - `startSignIn(): Promise<ZipplyAuthState>`
  - `cancelSignIn(): void`
  - `handleCallbackUrl(rawUrl: string): Promise<boolean>`
  - `signOut(): Promise<ZipplyAuthState>`
  - `enterGuestMode(): ZipplyAuthState`
  - `setAuthMode(mode: AuthMode): void`
  - `getValidAccessToken(): Promise<string>`
  - `refreshSession(failedAccessToken?: string): Promise<string>`
  - `createAuthorizedFetch(): typeof fetch`
  - `refreshProfileAndLimits(): Promise<ZipplyAuthState>`
  - `refreshModels(): Promise<ZipplyAuthState>`
  - `syncInBackground(): Promise<void>`
  - `dispose(): void`
  - `ZipplyAuthExpiredError` (thrown when OAuth tokens are missing or refresh fails with `invalid_grant`/revoked)

- [ ] **Step 1: Write failing test `tests/zipply-auth.test.cjs`**

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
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

function createMemoryStorage() {
  const map = new Map()
  return {
    get: key => map.has(key) ? { exists: true, value: map.get(key) } : { exists: false, value: null },
    set: (key, value) => {
      if (value === null) map.delete(key)
      else map.set(key, value)
    }
  }
}

function createMemorySecrets() {
  const map = new Map()
  return {
    get: key => map.get(key) || '',
    set: (key, value) => {
      if (value) map.set(key, value)
      else map.delete(key)
    }
  }
}

test('ZipplyAuthService performs PKCE S256 loopback login, fetches me/avatar/limits/models, and revokes on signOut', async () => {
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-auth-'))
  try {
    const secrets = createMemorySecrets()
    const storage = createMemoryStorage()
    const openedUrls = []
    const requests = []

    const service = new ZipplyAuthService({
      userDataDir,
      secrets,
      storage,
      openExternal: async url => {
        openedUrls.push(url)
        const parsed = new URL(url)
        assert.equal(parsed.searchParams.get('client_id'), 'zipply-code')
        assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256')
        assert.equal(parsed.searchParams.get('scope'), 'profile:read limits:read code:api')
        const redirect = parsed.searchParams.get('redirect_uri')
        const state = parsed.searchParams.get('state')
        setTimeout(() => {
          void fetch(`${redirect}?code=auth-code-1&state=${encodeURIComponent(state)}`)
        }, 15)
      },
      fetchFn: async (url, init = {}) => {
        requests.push({ url: String(url), method: init.method || 'GET', body: init.body, headers: init.headers })
        const u = String(url)
        if (u.endsWith('/.well-known/oauth-authorization-server')) {
          return Response.json({
            issuer: 'https://api.zipply.my',
            authorization_endpoint: 'https://web.zipply.my/oauth/authorize',
            token_endpoint: 'https://api.zipply.my/api/oauth/token',
            revocation_endpoint: 'https://api.zipply.my/api/oauth/revoke',
            code_challenge_methods_supported: ['S256']
          })
        }
        if (u.endsWith('/api/oauth/token')) {
          const form = new URLSearchParams(String(init.body))
          assert.equal(form.get('grant_type'), 'authorization_code')
          assert.equal(form.get('code'), 'auth-code-1')
          const verifier = form.get('code_verifier')
          const expectedChallenge = crypto.createHash('sha256').update(verifier).digest('base64url')
          const authUrl = new URL(openedUrls[0])
          assert.equal(expectedChallenge, authUrl.searchParams.get('code_challenge'))
          return Response.json({
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'profile:read limits:read code:api'
          })
        }
        if (u.endsWith('/api/auth/me')) {
          assert.equal(init.headers.Authorization, 'Bearer access-1')
          return Response.json({
            id: 'u1',
            hasTelegramLinked: true,
            telegramProfile: { username: 'tester', displayName: 'Tester', avatarUrl: '/api/auth/me/avatar' }
          })
        }
        if (u.endsWith('/api/auth/me/avatar')) {
          return new Response(Uint8Array.from([137, 80, 78, 71]), {
            status: 200,
            headers: { 'content-type': 'image/png' }
          })
        }
        if (u.endsWith('/api/auth/me/limits')) {
          return Response.json({
            fiveHours: { spent: 0.1, reserved: 0, limit: 2, resetsAt: '2026-12-06T23:00:00Z' },
            week: { spent: 0.5, reserved: 0, limit: 10, resetsAt: '2026-12-13T00:00:00Z' },
            requiresTelegramLink: false
          })
        }
        if (u.endsWith('/api/code/models')) {
          return Response.json({
            object: 'list',
            data: [
              { id: 'glm-5-3-flash-uncensored', display_name: 'Zipply Lite', category: 'chat', context_length: 65536, is_default: true },
              { id: 'liquid/d1.3-ultra', display_name: 'Classifier', category: 'classifier', context_length: 65536, is_default: true },
              { id: 'mongodb/voyage-code-4', display_name: 'Voyage Code 4', category: 'embeddings', context_length: 32000, is_default: true }
            ]
          })
        }
        if (u.endsWith('/api/oauth/revoke')) {
          return Response.json({ revoked: true })
        }
        return new Response('Not Found', { status: 404 })
      }
    })

    const signedIn = await service.startSignIn()
    assert.equal(signedIn.authMode, 'zipply')
    assert.equal(signedIn.sessionStatus, 'authenticated')
    assert.equal(signedIn.profile.displayName, 'Tester')
    assert.equal(signedIn.models.length, 3)

    const avatar = await service.getAvatar()
    assert.equal(avatar.mimeType, 'image/png')
    assert.deepEqual(Array.from(avatar.bytes), [137, 80, 78, 71])

    const signedOut = await service.signOut()
    assert.equal(signedOut.sessionStatus, 'signed_out')
    assert.equal(signedOut.authMode, 'unselected')
    assert.equal(service.hasTokens(), false)
    assert.ok(requests.some(r => r.url.endsWith('/api/oauth/revoke')))
    service.dispose()
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})

test('ZipplyAuthService single-flight refresh prevents rotating refresh_token races and expires on invalid_grant', async () => {
  const { ZipplyAuthService, ZipplyAuthExpiredError } = load('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-refresh-'))
  try {
    const secrets = createMemorySecrets()
    secrets.set('zipply_oauth_tokens_v1', JSON.stringify({
      accessToken: 'stale-access',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scope: 'profile:read limits:read code:api'
    }))

    let refreshCount = 0
    let failRefreshInvalidGrant = false

    const service = new ZipplyAuthService({
      userDataDir,
      secrets,
      storage: createMemoryStorage(),
      openExternal: async () => {},
      fetchFn: async (url, init = {}) => {
        const u = String(url)
        if (u.endsWith('/api/oauth/token')) {
          refreshCount++
          await new Promise(r => setTimeout(r, 20))
          if (failRefreshInvalidGrant) {
            return Response.json({ error: 'invalid_grant' }, { status: 400 })
          }
          const form = new URLSearchParams(String(init.body))
          assert.equal(form.get('refresh_token'), 'refresh-1')
          return Response.json({
            access_token: 'fresh-access',
            refresh_token: 'refresh-2',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'profile:read limits:read code:api'
          })
        }
        if (u.endsWith('/api/code/chat/completions')) {
          if (init.headers.Authorization === 'Bearer stale-access') {
            return new Response('Unauthorized', { status: 401 })
          }
          assert.equal(init.headers.Authorization, 'Bearer fresh-access')
          return Response.json({ choices: [{ message: { content: 'ok' } }] })
        }
        return new Response('Not Found', { status: 404 })
      }
    })

    const authedFetch = service.createAuthorizedFetch()
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => authedFetch('https://api.zipply.my/api/code/chat/completions', { method: 'POST', body: '{}' }))
    )
    assert.equal(refreshCount, 1)
    assert.equal(responses.every(r => r.status === 200), true)

    failRefreshInvalidGrant = true
    await assert.rejects(
      service.refreshSession('fresh-access'),
      err => err instanceof ZipplyAuthExpiredError
    )
    assert.equal(service.getState().sessionStatus, 'expired')
    assert.equal(service.hasTokens(), false)
    service.dispose()
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/zipply-auth.test.cjs`  
Expected: FAIL (`Could not resolve: "src/main/services/ZipplyAuthService.ts"`).

- [ ] **Step 3: Implement `src/main/services/ZipplyAuthService.ts`**

```ts
import * as crypto from 'crypto'
import { EventEmitter } from 'events'
import * as fs from 'fs/promises'
import * as http from 'http'
import * as path from 'path'
import {
  mapUsageLimitsDtoToSnapshot,
  mapUserDtoToProfile,
  normalizeCodeModelsResponse,
  ZIPPLY_CODE_API_BASE_URL,
  ZIPPLY_OAUTH_API_BASE_URL,
  ZIPPLY_OAUTH_AUTHORIZE_UI_URL,
  ZIPPLY_OAUTH_CLIENT_ID,
  ZIPPLY_OAUTH_SCOPES,
  type AuthMode,
  type ZipplyAuthState,
  type ZipplyAvatarPayload,
  type ZipplyCodeModel,
  type ZipplyLimitsSnapshot,
  type ZipplySessionStatus,
  type ZipplyUserProfile
} from '../../shared/auth'
import type { AppStorage } from './AppStorage'
import type { SecretStore } from './SecretStore'

const OAUTH_TOKENS_SECRET_KEY = 'zipply_oauth_tokens_v1'
const AUTH_CACHE_STORAGE_KEY = 'zipply_oauth_cache_v1'
const ACCESS_TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000
const SIGN_IN_TIMEOUT_MS = 300_000
const NETWORK_TIMEOUT_MS = 15_000

interface StoredOAuthTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
  scope: string
}

interface DiscoveryMetadata {
  authorization_endpoint: string
  token_endpoint: string
  revocation_endpoint: string
}

interface AuthCachePayload {
  authMode?: AuthMode
  profile?: ZipplyUserProfile | null
  avatarVersion?: number
  limits?: ZipplyLimitsSnapshot | null
  models?: ZipplyCodeModel[]
  modelsFetchedAt?: number | null
}

interface PendingAuthFlow {
  state: string
  codeVerifier: string
  redirectUri: string
  server?: http.Server
  timer: NodeJS.Timeout
  resolve: (code: string) => void
  reject: (err: Error) => void
}

export class ZipplyAuthExpiredError extends Error {
  readonly code = 'ZIPPLY_AUTH_EXPIRED'
  constructor(message = 'Сессия Zipply истекла — войдите снова или переключитесь на свой API.') {
    super(message)
    this.name = 'ZipplyAuthExpiredError'
  }
}

export interface ZipplyAuthServiceDeps {
  userDataDir: string
  secrets: Pick<SecretStore, 'get' | 'set'>
  storage: Pick<AppStorage, 'get' | 'set'>
  openExternal: (url: string) => Promise<void>
  focusWindow?: () => void
  fetchFn?: typeof fetch
  apiBaseUrl?: string
  authorizeUiUrl?: string
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch))
}

function renderCallbackHtml(title: string, detail: string, ok: boolean): string {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#101010;color:#ededed;font:14px/1.5 Inter,system-ui,sans-serif}
.card{max-width:420px;padding:28px;border-radius:16px;background:#171717;border:1px solid #303030;text-align:center}
h1{margin:0 0 8px;font-size:18px;font-weight:600;color:${ok ? '#f5f5f5' : '#ff6b63'}}
p{margin:0;color:#a0a0a0}</style></head>
<body><main class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></main></body></html>`
}

export class ZipplyAuthService extends EventEmitter {
  private readonly fetchFn: typeof fetch
  private readonly apiBaseUrl: string
  private readonly authorizeUiUrl: string
  private readonly avatarBinPath: string
  private readonly avatarMetaPath: string
  private discoveryCache: DiscoveryMetadata | null = null
  private pendingFlow: PendingAuthFlow | null = null
  private refreshPromise: Promise<string> | null = null
  private cachedState: ZipplyAuthState
  private cachedAvatar: ZipplyAvatarPayload | null = null

  constructor(private readonly deps: ZipplyAuthServiceDeps) {
    super()
    this.fetchFn = deps.fetchFn ?? fetch
    this.apiBaseUrl = (deps.apiBaseUrl ?? ZIPPLY_OAUTH_API_BASE_URL).replace(/\/+$/, '')
    this.authorizeUiUrl = (deps.authorizeUiUrl ?? ZIPPLY_OAUTH_AUTHORIZE_UI_URL).replace(/\/+$/, '')
    this.avatarBinPath = path.join(deps.userDataDir, 'oauth-avatar.bin')
    this.avatarMetaPath = path.join(deps.userDataDir, 'oauth-avatar.meta.json')

    const cache = this.readCache()
    const tokens = this.readTokens()
    const authMode: AuthMode = tokens
      ? 'zipply'
      : cache.authMode === 'guest' || cache.authMode === 'zipply'
        ? cache.authMode
        : 'unselected'
    const sessionStatus: ZipplySessionStatus = tokens
      ? 'authenticated'
      : authMode === 'zipply'
        ? 'expired'
        : 'signed_out'

    this.cachedState = {
      authMode,
      sessionStatus,
      profile: cache.profile ?? null,
      avatarVersion: typeof cache.avatarVersion === 'number' ? cache.avatarVersion : 0,
      limits: cache.limits ?? null,
      models: Array.isArray(cache.models) ? cache.models : [],
      modelsFetchedAt: typeof cache.modelsFetchedAt === 'number' ? cache.modelsFetchedAt : null,
      lastError: null
    }
  }

  public static createPkcePair(): { codeVerifier: string; codeChallenge: string } {
    const codeVerifier = crypto.randomBytes(48).toString('base64url')
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url')
    return { codeVerifier, codeChallenge }
  }

  public createPkcePair(): { codeVerifier: string; codeChallenge: string } {
    return ZipplyAuthService.createPkcePair()
  }

  public getState(): ZipplyAuthState {
    return {
      ...this.cachedState,
      models: [...this.cachedState.models]
    }
  }

  public hasTokens(): boolean {
    const tokens = this.readTokens()
    return Boolean(tokens?.accessToken && tokens?.refreshToken)
  }

  public setAuthMode(authMode: AuthMode): void {
    const sessionStatus: ZipplySessionStatus = this.hasTokens()
      ? 'authenticated'
      : authMode === 'zipply'
        ? 'expired'
        : 'signed_out'
    this.updateState({ authMode, sessionStatus, lastError: null })
  }

  public enterGuestMode(): ZipplyAuthState {
    this.cancelSignIn()
    this.updateState({ authMode: 'guest', lastError: null })
    return this.getState()
  }

  public async getAvatar(): Promise<ZipplyAvatarPayload | null> {
    if (this.cachedAvatar) return this.cachedAvatar
    try {
      const [bytes, metaRaw] = await Promise.all([
        fs.readFile(this.avatarBinPath),
        fs.readFile(this.avatarMetaPath, 'utf8')
      ])
      const meta = JSON.parse(metaRaw) as { mimeType?: unknown }
      if (typeof meta.mimeType === 'string' && bytes.length > 0) {
        this.cachedAvatar = { bytes: new Uint8Array(bytes), mimeType: meta.mimeType }
        return this.cachedAvatar
      }
    } catch { /* missing avatar cache */ }
    return null
  }

  public cancelSignIn(): void {
    if (!this.pendingFlow) return
    const flow = this.pendingFlow
    this.pendingFlow = null
    clearTimeout(flow.timer)
    try { flow.server?.close() } catch {}
    flow.reject(new Error('Авторизация отменена.'))
    if (this.cachedState.sessionStatus === 'authorizing') {
      this.updateState({
        sessionStatus: this.hasTokens() ? 'authenticated' : 'signed_out'
      })
    }
  }

  public async startSignIn(): Promise<ZipplyAuthState> {
    this.cancelSignIn()
    const discovery = await this.getDiscovery()
    const { codeVerifier, codeChallenge } = this.createPkcePair()
    const state = crypto.randomBytes(24).toString('base64url')

    const { server, port } = await this.startLoopbackServer()
    const redirectUri = `http://127.0.0.1:${port}/callback`

    const codePromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingFlow?.state === state) {
          this.pendingFlow = null
          try { server.close() } catch {}
          reject(new Error('Время ожидания входа в браузере истекло.'))
        }
      }, SIGN_IN_TIMEOUT_MS)
      timer.unref?.()
      this.pendingFlow = { state, codeVerifier, redirectUri, server, timer, resolve, reject }
    })

    this.updateState({ sessionStatus: 'authorizing', lastError: null })

    const authUrl = new URL(discovery.authorization_endpoint)
    authUrl.searchParams.set('client_id', ZIPPLY_OAUTH_CLIENT_ID)
    authUrl.searchParams.set('redirect_uri', redirectUri)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('scope', ZIPPLY_OAUTH_SCOPES)
    authUrl.searchParams.set('state', state)
    authUrl.searchParams.set('code_challenge', codeChallenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')

    try {
      await this.deps.openExternal(authUrl.toString())
      const code = await codePromise
      const tokens = await this.exchangeAuthorizationCode(discovery.token_endpoint, code, redirectUri, codeVerifier)
      this.writeTokens(tokens)
      this.updateState({
        authMode: 'zipply',
        sessionStatus: 'authenticated',
        lastError: null
      })
      await this.syncInBackground()
      return this.getState()
    } catch (error) {
      this.cancelSignIn()
      const msg = error instanceof Error ? error.message : 'Не удалось войти через Zipply.'
      this.updateState({
        sessionStatus: this.hasTokens() ? 'authenticated' : 'signed_out',
        lastError: msg
      })
      throw error
    }
  }

  public async handleCallbackUrl(rawUrl: string): Promise<boolean> {
    let parsed: URL
    try { parsed = new URL(rawUrl) } catch { return false }
    const flow = this.pendingFlow
    if (!flow) return false

    const errorParam = parsed.searchParams.get('error')
    const errorDesc = parsed.searchParams.get('error_description')
    const code = parsed.searchParams.get('code')
    const state = parsed.searchParams.get('state')

    if (!state || state !== flow.state) return false
    this.pendingFlow = null
    clearTimeout(flow.timer)
    try { flow.server?.close() } catch {}
    this.deps.focusWindow?.()

    if (errorParam) {
      flow.reject(new Error(errorDesc || `Ошибка OAuth: ${errorParam}`))
      return true
    }
    if (!code) {
      flow.reject(new Error('Сервер авторизации не вернул код подтверждения.'))
      return true
    }
    flow.resolve(code)
    return true
  }

  public async signOut(): Promise<ZipplyAuthState> {
    this.cancelSignIn()
    const tokens = this.readTokens()
    if (tokens) {
      try {
        const discovery = await this.getDiscovery()
        await Promise.allSettled([
          this.revokeToken(discovery.revocation_endpoint, tokens.refreshToken),
          this.revokeToken(discovery.revocation_endpoint, tokens.accessToken)
        ])
      } catch { /* best-effort revoke */ }
    }
    this.clearTokens()
    await this.clearAvatarCache()
    this.updateState({
      authMode: 'unselected',
      sessionStatus: 'signed_out',
      profile: null,
      avatarVersion: this.cachedState.avatarVersion + 1,
      limits: null,
      models: [],
      modelsFetchedAt: null,
      lastError: null
    })
    return this.getState()
  }

  public async getValidAccessToken(): Promise<string> {
    const tokens = this.readTokens()
    if (!tokens?.accessToken) {
      this.handleExpiredTokens()
      throw new ZipplyAuthExpiredError()
    }
    if (Date.now() + ACCESS_TOKEN_REFRESH_SKEW_MS < tokens.expiresAt) {
      return tokens.accessToken
    }
    return this.refreshSession(tokens.accessToken)
  }

  public async refreshSession(failedAccessToken?: string): Promise<string> {
    const current = this.readTokens()
    if (!current?.refreshToken) {
      this.handleExpiredTokens()
      throw new ZipplyAuthExpiredError()
    }
    if (failedAccessToken && current.accessToken && current.accessToken !== failedAccessToken &&
        Date.now() + ACCESS_TOKEN_REFRESH_SKEW_MS < current.expiresAt) {
      return current.accessToken
    }
    if (this.refreshPromise) return this.refreshPromise

    const run = (async (): Promise<string> => {
      const discovery = await this.getDiscovery()
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: ZIPPLY_OAUTH_CLIENT_ID,
        refresh_token: current.refreshToken
      })
      const response = await this.fetchFn(discovery.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS)
      })
      if (response.status === 400 || response.status === 401) {
        this.handleExpiredTokens()
        throw new ZipplyAuthExpiredError()
      }
      if (!response.ok) {
        throw new Error(`Не удалось обновить токен Zipply (HTTP ${response.status}).`)
      }
      const payload = (await response.json()) as {
        access_token?: string
        refresh_token?: string
        expires_in?: number
        scope?: string
      }
      if (!payload.access_token || !payload.refresh_token) {
        this.handleExpiredTokens()
        throw new ZipplyAuthExpiredError()
      }
      const next: StoredOAuthTokens = {
        accessToken: payload.access_token,
        refreshToken: payload.refresh_token,
        expiresAt: Date.now() + Math.max(60, Number(payload.expires_in) || 3600) * 1000,
        scope: typeof payload.scope === 'string' && payload.scope ? payload.scope : current.scope
      }
      this.writeTokens(next)
      this.updateState({ sessionStatus: 'authenticated', lastError: null })
      return next.accessToken
    })().finally(() => {
      this.refreshPromise = null
    })

    this.refreshPromise = run
    return run
  }

  public createAuthorizedFetch(): typeof fetch {
    return async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
      const sendWithToken = (token: string): Promise<Response> => {
        const headers = new Headers(init?.headers)
        headers.set('Authorization', `Bearer ${token}`)
        return this.fetchFn(input, { ...init, headers })
      }
      const token = await this.getValidAccessToken()
      const response = await sendWithToken(token)
      if (response.status !== 401 || init?.signal?.aborted) {
        return response
      }
      const refreshed = await this.refreshSession(token)
      return sendWithToken(refreshed)
    }
  }

  public async refreshProfileAndLimits(): Promise<ZipplyAuthState> {
    if (!this.hasTokens()) return this.getState()
    const authedFetch = this.createAuthorizedFetch()
    const [meRes, limitsRes] = await Promise.allSettled([
      authedFetch(`${this.apiBaseUrl}/api/auth/me`, { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) }),
      authedFetch(`${this.apiBaseUrl}/api/auth/me/limits`, { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) })
    ])

    let nextProfile = this.cachedState.profile
    let nextAvatarVersion = this.cachedState.avatarVersion
    if (meRes.status === 'fulfilled' && meRes.value.ok) {
      const parsed = mapUserDtoToProfile(await meRes.value.json())
      if (parsed) {
        nextProfile = parsed
        if (parsed.avatarUrl) {
          const updated = await this.fetchAndCacheAvatar(authedFetch, parsed.avatarUrl)
          if (updated) nextAvatarVersion++
        }
      }
    }

    let nextLimits = this.cachedState.limits
    if (limitsRes.status === 'fulfilled' && limitsRes.value.ok) {
      const parsedLimits = mapUsageLimitsDtoToSnapshot(await limitsRes.value.json())
      if (parsedLimits) nextLimits = parsedLimits
    }

    this.updateState({
      profile: nextProfile,
      avatarVersion: nextAvatarVersion,
      limits: nextLimits
    })
    return this.getState()
  }

  public async refreshModels(): Promise<ZipplyAuthState> {
    if (!this.hasTokens()) return this.getState()
    const authedFetch = this.createAuthorizedFetch()
    const res = await authedFetch(`${this.apiBaseUrl}/api/code/models`, {
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS)
    })
    if (res.ok) {
      const models = normalizeCodeModelsResponse(await res.json())
      if (models.length > 0) {
        this.updateState({ models, modelsFetchedAt: Date.now() })
      }
    }
    return this.getState()
  }

  public async syncInBackground(): Promise<void> {
    if (!this.hasTokens()) return
    await Promise.allSettled([this.refreshProfileAndLimits(), this.refreshModels()])
  }

  public dispose(): void {
    this.cancelSignIn()
  }

  private async fetchAndCacheAvatar(authedFetch: typeof fetch, avatarPath: string): Promise<boolean> {
    try {
      const url = /^https?:\/\//i.test(avatarPath) ? avatarPath : `${this.apiBaseUrl}${avatarPath.startsWith('/') ? '' : '/'}${avatarPath}`
      const res = await authedFetch(url, { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) })
      if (res.status === 404) {
        await this.clearAvatarCache()
        return false
      }
      if (!res.ok) return false
      const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png'
      const bytes = new Uint8Array(await res.arrayBuffer())
      if (bytes.length === 0) return false
      this.cachedAvatar = { bytes, mimeType }
      await fs.mkdir(path.dirname(this.avatarBinPath), { recursive: true })
      await Promise.all([
        fs.writeFile(this.avatarBinPath, bytes),
        fs.writeFile(this.avatarMetaPath, JSON.stringify({ mimeType }), 'utf8')
      ])
      return true
    } catch {
      return false
    }
  }

  private async clearAvatarCache(): Promise<void> {
    this.cachedAvatar = null
    await Promise.allSettled([fs.unlink(this.avatarBinPath), fs.unlink(this.avatarMetaPath)])
  }

  private async getDiscovery(): Promise<DiscoveryMetadata> {
    if (this.discoveryCache) return this.discoveryCache
    const candidates = [
      `${this.apiBaseUrl}/.well-known/oauth-authorization-server`,
      `${this.apiBaseUrl}/api/oauth/.well-known/oauth-authorization-server`
    ]
    for (const url of candidates) {
      try {
        const res = await this.fetchFn(url, { signal: AbortSignal.timeout(5000) })
        if (!res.ok) continue
        const json = (await res.json()) as Partial<DiscoveryMetadata>
        if (json.token_endpoint && json.authorization_endpoint) {
          this.discoveryCache = {
            authorization_endpoint: json.authorization_endpoint,
            token_endpoint: json.token_endpoint,
            revocation_endpoint: json.revocation_endpoint || `${this.apiBaseUrl}/api/oauth/revoke`
          }
          return this.discoveryCache
        }
      } catch { /* fallback below */ }
    }
    this.discoveryCache = {
      authorization_endpoint: this.authorizeUiUrl,
      token_endpoint: `${this.apiBaseUrl}/api/oauth/token`,
      revocation_endpoint: `${this.apiBaseUrl}/api/oauth/revoke`
    }
    return this.discoveryCache
  }

  private startLoopbackServer(): Promise<{ server: http.Server; port: number }> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const rawPath = req.url || '/'
        if (!rawPath.startsWith('/callback')) {
          res.writeHead(404)
          res.end()
          return
        }
        const fullUrl = `http://127.0.0.1${rawPath}`
        const parsed = new URL(fullUrl)
        const hasError = Boolean(parsed.searchParams.get('error'))
        void this.handleCallbackUrl(fullUrl)
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(
          hasError
            ? renderCallbackHtml('Вход не выполнен', 'Можно закрыть эту вкладку и вернуться в Zipply.', false)
            : renderCallbackHtml('Вход выполнен', 'Вы можете закрыть эту вкладку и вернуться в Zipply.', true)
        )
      })
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          server.close()
          reject(new Error('Не удалось запустить локальный обработчик OAuth.'))
          return
        }
        resolve({ server, port: addr.port })
      })
    })
  }

  private async exchangeAuthorizationCode(
    tokenEndpoint: string,
    code: string,
    redirectUri: string,
    codeVerifier: string
  ): Promise<StoredOAuthTokens> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: ZIPPLY_OAUTH_CLIENT_ID,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier
    })
    const res = await this.fetchFn(tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS)
    })
    const payload = (await res.json().catch(() => ({}))) as {
      access_token?: string
      refresh_token?: string
      expires_in?: number
      scope?: string
      error_description?: string
      error?: string
    }
    if (!res.ok || !payload.access_token || !payload.refresh_token) {
      throw new Error(payload.error_description || payload.error || `Ошибка обмена кода OAuth (HTTP ${res.status}).`)
    }
    return {
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      expiresAt: Date.now() + Math.max(60, Number(payload.expires_in) || 3600) * 1000,
      scope: payload.scope || ZIPPLY_OAUTH_SCOPES
    }
  }

  private async revokeToken(revocationEndpoint: string, token: string): Promise<void> {
    if (!token) return
    await this.fetchFn(revocationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(4000)
    })
  }

  private handleExpiredTokens(): void {
    this.clearTokens()
    this.updateState({
      sessionStatus: 'expired',
      lastError: 'Сессия Zipply истекла — войдите снова или переключитесь на свой API.'
    })
  }

  private readTokens(): StoredOAuthTokens | null {
    try {
      const raw = this.deps.secrets.get(OAUTH_TOKENS_SECRET_KEY)
      if (!raw) return null
      const parsed = JSON.parse(raw) as Partial<StoredOAuthTokens>
      if (!parsed.accessToken || !parsed.refreshToken) return null
      return {
        accessToken: parsed.accessToken,
        refreshToken: parsed.refreshToken,
        expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : 0,
        scope: typeof parsed.scope === 'string' ? parsed.scope : ZIPPLY_OAUTH_SCOPES
      }
    } catch {
      return null
    }
  }

  private writeTokens(tokens: StoredOAuthTokens): void {
    this.deps.secrets.set(OAUTH_TOKENS_SECRET_KEY, JSON.stringify(tokens))
  }

  private clearTokens(): void {
    try { this.deps.secrets.set(OAUTH_TOKENS_SECRET_KEY, '') } catch {}
  }

  private readCache(): AuthCachePayload {
    try {
      const res = this.deps.storage.get(AUTH_CACHE_STORAGE_KEY)
      if (!res.exists || !res.value) return {}
      return JSON.parse(res.value) as AuthCachePayload
    } catch {
      return {}
    }
  }

  private writeCache(state: ZipplyAuthState): void {
    const payload: AuthCachePayload = {
      authMode: state.authMode,
      profile: state.profile,
      avatarVersion: state.avatarVersion,
      limits: state.limits,
      models: state.models,
      modelsFetchedAt: state.modelsFetchedAt
    }
    try { this.deps.storage.set(AUTH_CACHE_STORAGE_KEY, JSON.stringify(payload)) } catch {}
  }

  private updateState(patch: Partial<ZipplyAuthState>): void {
    this.cachedState = { ...this.cachedState, ...patch }
    this.writeCache(this.cachedState)
    this.emit('state-changed', this.getState())
  }
}
```

- [ ] **Step 4: Run test to verify pass**

Run: `node --test tests/zipply-auth.test.cjs`  
Expected: PASS (2 tests passing).

- [ ] **Step 5: Commit**

```bash
git add src/main/services/ZipplyAuthService.ts tests/zipply-auth.test.cjs
git commit -m "feat(auth): implement ZipplyAuthService with PKCE, single-flight refresh, and profile/models cache"
```

---

### Task 3: `ProviderSettings` (Replacing `OpenRouterSettings.ts`), Legacy Migration, `EmbeddingProvider` & `ChatService` Routing

**Files:**
- Create: `src/main/services/ProviderSettings.ts`
- Delete: `src/main/services/OpenRouterSettings.ts`
- Modify: `src/main/agent/services/chat/types.ts:8-52`
- Modify: `src/main/agent/services/ChatService.ts:131-226`
- Modify: `src/main/services/context/EmbeddingProvider.ts:61-78`
- Create: `tests/provider-settings.test.cjs`
- Delete: `tests/openrouter-settings.test.cjs`
- Modify: `tests/embedding-provider.test.cjs:24-89`

**Interfaces:**
- Consumes: `SecretStore`, optional `ZipplyAuthService` (`hasTokens`, `getState`, `createAuthorizedFetch`, `setAuthMode`)
- Produces `ProviderSettings` (`src/main/services/ProviderSettings.ts`):
  - `getStatus(): ProviderStatus`
  - `save(input: unknown): ProviderStatus`
  - `setActiveModel(model: string, reasoningEffort?: string): ProviderStatus`
  - `setVoiceModel(voiceModel: string): ProviderStatus`
  - `getChatConfig(): ChatConfig`
  - `getSpeechConfig(): { voiceModel: string }`
  - `getTitleConfig(): ChatConfig`
  - `getFishAudioConfig(): { apiKey: string; voiceId: string; enabled: boolean }`
- Produces in `ChatConfig` (`src/main/agent/services/chat/types.ts`):
  - `authMode?: AuthMode`

- [ ] **Step 1: Write failing test `tests/provider-settings.test.cjs` and update `tests/embedding-provider.test.cjs`**

`tests/provider-settings.test.cjs`:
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

test('ProviderSettings migrates legacy openrouter_settings_v1 into guest custom mode and starts unselected when empty', () => {
  const { ProviderSettings } = load('src/main/services/ProviderSettings.ts')
  const emptyValues = new Map()
  const emptyStore = new ProviderSettings({
    get: key => emptyValues.get(key) || '',
    set: (key, value) => emptyValues.set(key, value)
  })
  assert.equal(emptyStore.getStatus().authMode, 'unselected')
  assert.throws(() => emptyStore.getChatConfig(), /Войдите|Свой API/i)

  const legacyValues = new Map()
  legacyValues.set('openrouter_settings_v1', JSON.stringify({
    router: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiMode: 'chat_completions',
    model: 'openai/gpt-4o',
    fastModel: 'openai/gpt-4o-mini',
    classifierModel: 'typesafe/jev-1.14',
    embeddingModel: 'openai/text-embedding-3-small',
    voiceProvider: 'router',
    voiceModel: 'gigaam-v3',
    apiKey: 'legacy-secret'
  }))
  const migrated = new ProviderSettings({
    get: key => legacyValues.get(key) || '',
    set: (key, value) => legacyValues.set(key, value)
  })
  const status = migrated.getStatus()
  assert.equal(status.authMode, 'guest')
  assert.equal(status.baseUrl, 'https://openrouter.ai/api/v1')
  assert.equal(status.model, 'openai/gpt-4o')
  assert.equal(status.hasKey, true)
  assert.equal(migrated.getSpeechConfig().voiceModel, 'gigaam-v3')
})

test('ProviderSettings resolves zipply models from /api/code/models cache and preserves guest config separately', () => {
  const { ProviderSettings } = load('src/main/services/ProviderSettings.ts')
  const values = new Map()
  const fakeTransport = async () => Response.json({ ok: true })
  const authMock = {
    hasTokens: () => true,
    createAuthorizedFetch: () => fakeTransport,
    setAuthMode: () => {},
    getState: () => ({
      authMode: 'zipply',
      sessionStatus: 'authenticated',
      models: [
        {
          id: 'glm-5-3-flash-uncensored',
          display_name: 'Zipply Lite',
          category: 'chat',
          context_length: 65536,
          is_default: true,
          reasoning_levels: ['off', 'low', 'high'],
          default_reasoning_effort: 'low'
        },
        {
          id: 'deepseek-v4-1-flash-1017-uncensored',
          display_name: 'Zipply Pro',
          category: 'chat',
          context_length: 131072,
          reasoning_levels: ['low', 'high', 'max'],
          default_reasoning_effort: 'high'
        },
        {
          id: 'liquid/d1.3-ultra',
          display_name: 'Liquid Classifier',
          category: 'classifier',
          context_length: 65536,
          is_default: true
        },
        {
          id: 'mongodb/voyage-code-4',
          display_name: 'Voyage Code 4',
          category: 'embeddings',
          context_length: 32000,
          is_default: true
        }
      ]
    })
  }

  const store = new ProviderSettings(
    { get: k => values.get(k) || '', set: (k, v) => values.set(k, v) },
    authMock
  )

  const initialZipply = store.getChatConfig()
  assert.equal(initialZipply.authMode, 'zipply')
  assert.equal(initialZipply.baseUrl, 'https://api.zipply.my/api/code')
  assert.equal(initialZipply.model, 'glm-5-3-flash-uncensored')
  assert.equal(initialZipply.classifierModel, 'liquid/d1.3-ultra')
  assert.equal(initialZipply.embeddingModel, 'mongodb/voyage-code-4')
  assert.equal(initialZipply.contextLength, 65536)
  assert.equal(initialZipply.reasoningEffort, 'low')
  assert.equal(initialZipply.requestTransport, fakeTransport)

  store.setActiveModel('deepseek-v4-1-flash-1017-uncensored', 'max')
  const updatedZipply = store.getChatConfig()
  assert.equal(updatedZipply.model, 'deepseek-v4-1-flash-1017-uncensored')
  assert.equal(updatedZipply.contextLength, 131072)
  assert.equal(updatedZipply.reasoningEffort, 'max')

  const savedGuest = store.save({
    authMode: 'guest',
    baseUrl: 'http://localhost:11434/v1/',
    apiMode: 'responses',
    model: 'qwen2.5-coder:32b',
    fastModel: 'qwen2.5:3b',
    classifierModel: 'qwen2.5:3b',
    embeddingModel: 'nomic-embed-text',
    apiKey: ''
  })
  assert.equal(savedGuest.authMode, 'guest')
  assert.equal(savedGuest.baseUrl, 'http://localhost:11434/v1')
  assert.equal(store.getChatConfig().apiMode, 'responses')
})
```

Also update `tests/embedding-provider.test.cjs:24-49` to test `authMode: 'zipply'` without `apiKey` returning `isAvailable('api') === true`, while `authMode: 'guest'` with empty `baseUrl` returns `false`.

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test tests/provider-settings.test.cjs tests/embedding-provider.test.cjs`  
Expected: FAIL (`Could not resolve: "src/main/services/ProviderSettings.ts"`).

- [ ] **Step 3: Implement `ProviderSettings.ts`, update `types.ts`, `ChatService.ts`, `EmbeddingProvider.ts`, and remove `OpenRouterSettings.ts` + `openrouter-settings.test.cjs`**

`src/main/services/ProviderSettings.ts`:
```ts
import type { AuthMode, ZipplyAuthState, ZipplyCodeModel } from '../../shared/auth'
import { DEFAULT_GUEST_MODELS, getModelContextLength } from '../../shared/models'
import type { ApiMode, ProviderStatus } from '../../shared/provider'
import type { ChatConfig } from '../agent/services/chat/types'
import type { SecretStore } from './SecretStore'

const STORAGE_KEY_V2 = 'provider_settings_v2'
const LEGACY_STORAGE_KEY_V1 = 'openrouter_settings_v1'
const TAVILY_SECRET_KEY = 'tavilyApiKey'
const FISH_AUDIO_SECRET_KEY = 'fishAudioApiKey'
const MODEL_ID = /^[!-~]{1,256}$/
export const ZIPPLY_CODE_BASE_URL = 'https://api.zipply.my/api/code'

export interface ZipplyAuthBridge {
  hasTokens(): boolean
  createAuthorizedFetch(): typeof fetch
  getState(): ZipplyAuthState
  setAuthMode?(mode: AuthMode): void
}

interface StoredProviderSettingsV2 {
  authMode: AuthMode
  zipplyModel: string
  zipplyFastModel: string
  zipplyClassifierModel: string
  zipplyEmbeddingModel: string
  guestBaseUrl: string
  guestApiMode: ApiMode
  guestModel: string
  guestFastModel: string
  guestClassifierModel: string
  guestEmbeddingModel: string
  guestApiKey: string
  reasoningByModel: Record<string, string>
  voiceModel: string
  fishAudioVoiceId: string
  fishAudioEnabled: boolean
}

function normalizeModelId(raw: unknown, label: string, required: boolean, fallback: string): string {
  if (raw === undefined || raw === null) {
    if (required) throw new Error(`Укажите корректный ID модели (${label}).`)
    return fallback
  }
  if (typeof raw !== 'string') throw new Error(`Укажите корректный ID модели (${label}).`)
  const trimmed = raw.trim()
  if (!trimmed) {
    if (required) throw new Error(`Укажите корректный ID модели (${label}).`)
    return fallback
  }
  if (!MODEL_ID.test(trimmed)) throw new Error(`Некорректный ID модели (${label}).`)
  return trimmed
}

function normalizeGuestBaseUrl(raw: unknown, required: boolean): string {
  const candidate = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : ''
  if (!candidate) {
    if (required) throw new Error('Укажите Base URL для OpenAI-совместимого сервера.')
    return ''
  }
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error('Укажите корректный Base URL (http:// или https://).')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL должен начинаться с http:// или https://.')
  }
  return candidate
}

function pickDefaultCategoryModel(models: readonly ZipplyCodeModel[], category: ZipplyCodeModel['category']): ZipplyCodeModel | undefined {
  const byCategory = models.filter(m => m.category === category)
  return byCategory.find(m => m.is_default) ?? byCategory[0]
}

function defaultState(): StoredProviderSettingsV2 {
  return {
    authMode: 'unselected',
    zipplyModel: '',
    zipplyFastModel: '',
    zipplyClassifierModel: '',
    zipplyEmbeddingModel: '',
    guestBaseUrl: '',
    guestApiMode: 'chat_completions',
    guestModel: DEFAULT_GUEST_MODELS.model,
    guestFastModel: DEFAULT_GUEST_MODELS.fastModel,
    guestClassifierModel: DEFAULT_GUEST_MODELS.classifierModel,
    guestEmbeddingModel: DEFAULT_GUEST_MODELS.embeddingModel,
    guestApiKey: '',
    reasoningByModel: {},
    voiceModel: DEFAULT_GUEST_MODELS.voiceModel,
    fishAudioVoiceId: '',
    fishAudioEnabled: true
  }
}

export class ProviderSettings {
  constructor(
    private readonly secrets: Pick<SecretStore, 'get' | 'set'>,
    private readonly auth?: ZipplyAuthBridge
  ) {}

  private load(): StoredProviderSettingsV2 {
    const rawV2 = this.secrets.get(STORAGE_KEY_V2)
    if (rawV2) {
      const parsed = JSON.parse(rawV2) as Partial<StoredProviderSettingsV2>
      const base = defaultState()
      const authMode: AuthMode = parsed.authMode === 'zipply' || parsed.authMode === 'guest'
        ? parsed.authMode
        : this.auth?.hasTokens() ? 'zipply' : 'unselected'
      return {
        ...base,
        ...parsed,
        authMode,
        guestApiMode: parsed.guestApiMode === 'responses' ? 'responses' : 'chat_completions',
        reasoningByModel: parsed.reasoningByModel && typeof parsed.reasoningByModel === 'object' ? parsed.reasoningByModel : {},
        voiceModel: parsed.voiceModel?.trim() || DEFAULT_GUEST_MODELS.voiceModel,
        fishAudioVoiceId: typeof parsed.fishAudioVoiceId === 'string' ? parsed.fishAudioVoiceId.trim() : '',
        fishAudioEnabled: parsed.fishAudioEnabled !== false
      }
    }

    const base = defaultState()
    const rawLegacy = this.secrets.get(LEGACY_STORAGE_KEY_V1)
    if (rawLegacy) {
      try {
        const legacy = JSON.parse(rawLegacy) as Record<string, unknown>
        const legacyKey = typeof legacy.apiKey === 'string' ? legacy.apiKey.trim() : ''
        const legacyRouter = legacy.router === 'custom' ? 'custom' : 'openrouter'
        const legacyUrl = typeof legacy.baseUrl === 'string' && legacy.baseUrl.trim()
          ? legacy.baseUrl.trim().replace(/\/+$/, '')
          : 'https://openrouter.ai/api/v1'
        const hasLegacyGuestConfig = Boolean(legacyKey) || (legacyRouter === 'custom' && Boolean(legacy.baseUrl))
        const migrated: StoredProviderSettingsV2 = {
          ...base,
          authMode: this.auth?.hasTokens() ? 'zipply' : hasLegacyGuestConfig ? 'guest' : 'unselected',
          guestBaseUrl: hasLegacyGuestConfig ? legacyUrl : '',
          guestApiMode: legacy.apiMode === 'responses' ? 'responses' : 'chat_completions',
          guestModel: typeof legacy.model === 'string' && legacy.model.trim() ? legacy.model.trim() : base.guestModel,
          guestFastModel: typeof legacy.fastModel === 'string' && legacy.fastModel.trim() ? legacy.fastModel.trim() : base.guestFastModel,
          guestClassifierModel: typeof legacy.classifierModel === 'string' && legacy.classifierModel.trim() ? legacy.classifierModel.trim() : base.guestClassifierModel,
          guestEmbeddingModel: typeof legacy.embeddingModel === 'string' && legacy.embeddingModel.trim() ? legacy.embeddingModel.trim() : base.guestEmbeddingModel,
          guestApiKey: legacyKey,
          voiceModel: typeof legacy.voiceModel === 'string' && legacy.voiceModel.trim() ? legacy.voiceModel.trim() : base.voiceModel,
          fishAudioVoiceId: typeof legacy.fishAudioVoiceId === 'string' ? legacy.fishAudioVoiceId.trim() : '',
          fishAudioEnabled: legacy.fishAudioEnabled !== false
        }
        this.secrets.set(STORAGE_KEY_V2, JSON.stringify(migrated))
        return migrated
      } catch { /* ignore corrupted legacy payload */ }
    }

    if (this.auth?.hasTokens()) {
      return { ...base, authMode: 'zipply' }
    }
    return base
  }

  private resolveZipplyModels(saved: StoredProviderSettingsV2): {
    chatModel: ZipplyCodeModel | undefined
    model: string
    fastModel: string
    classifierModel: string
    embeddingModel: string
    reasoningEffort: string
  } {
    const models = this.auth?.getState().models ?? []
    const chatModels = models.filter(m => m.category === 'chat')
    const defaultChat = pickDefaultCategoryModel(models, 'chat')
    const chatModel = chatModels.find(m => m.id === saved.zipplyModel) ?? defaultChat
    const model = chatModel?.id || saved.zipplyModel || 'glm-5-3-flash-uncensored'
    const fastModel = (saved.zipplyFastModel && chatModels.some(m => m.id === saved.zipplyFastModel)
      ? saved.zipplyFastModel
      : defaultChat?.id) || model
    const classifierModels = models.filter(m => m.category === 'classifier')
    const defaultClassifier = pickDefaultCategoryModel(models, 'classifier')
    const classifierModel = (saved.zipplyClassifierModel && classifierModels.some(m => m.id === saved.zipplyClassifierModel)
      ? saved.zipplyClassifierModel
      : defaultClassifier?.id) || fastModel
    const embeddingModels = models.filter(m => m.category === 'embeddings')
    const defaultEmbedding = pickDefaultCategoryModel(models, 'embeddings')
    const embeddingModel = (saved.zipplyEmbeddingModel && embeddingModels.some(m => m.id === saved.zipplyEmbeddingModel)
      ? saved.zipplyEmbeddingModel
      : defaultEmbedding?.id) || 'mongodb/voyage-code-4'

    const allowedLevels = chatModel?.reasoning_levels ?? []
    const storedEffort = saved.reasoningByModel[model]
    const fallbackEffort = chatModel?.default_reasoning_effort || allowedLevels[0] || 'default'
    const reasoningEffort = storedEffort && (allowedLevels.length === 0 || allowedLevels.includes(storedEffort))
      ? storedEffort
      : fallbackEffort

    return { chatModel, model, fastModel, classifierModel, embeddingModel, reasoningEffort }
  }

  public getStatus(): ProviderStatus {
    const saved = this.load()
    const authMode: AuthMode = this.auth ? this.auth.getState().authMode : saved.authMode
    const tavilyKey = (this.secrets.get(TAVILY_SECRET_KEY) || '').trim()
    const fishKey = (this.secrets.get(FISH_AUDIO_SECRET_KEY) || '').trim()

    if (authMode === 'zipply') {
      const resolved = this.resolveZipplyModels(saved)
      return {
        authMode,
        baseUrl: ZIPPLY_CODE_BASE_URL,
        apiMode: 'chat_completions',
        model: resolved.model,
        reasoningEffort: resolved.reasoningEffort,
        reasoningByModel: { ...saved.reasoningByModel },
        fastModel: resolved.fastModel,
        classifierModel: resolved.classifierModel,
        embeddingModel: resolved.embeddingModel,
        voiceModel: saved.voiceModel,
        hasKey: Boolean(this.auth?.hasTokens()),
        hasTavilyKey: Boolean(tavilyKey),
        hasFishAudioKey: Boolean(fishKey),
        fishAudioVoiceId: saved.fishAudioVoiceId,
        fishAudioEnabled: saved.fishAudioEnabled
      }
    }

    const activeGuestModel = saved.guestModel || DEFAULT_GUEST_MODELS.model
    return {
      authMode,
      baseUrl: saved.guestBaseUrl,
      apiMode: saved.guestApiMode,
      model: activeGuestModel,
      reasoningEffort: saved.reasoningByModel[activeGuestModel] || 'medium',
      reasoningByModel: { ...saved.reasoningByModel },
      fastModel: saved.guestFastModel || DEFAULT_GUEST_MODELS.fastModel,
      classifierModel: saved.guestClassifierModel || DEFAULT_GUEST_MODELS.classifierModel,
      embeddingModel: saved.guestEmbeddingModel || DEFAULT_GUEST_MODELS.embeddingModel,
      voiceModel: saved.voiceModel,
      hasKey: Boolean(saved.guestApiKey),
      hasTavilyKey: Boolean(tavilyKey),
      hasFishAudioKey: Boolean(fishKey),
      fishAudioVoiceId: saved.fishAudioVoiceId,
      fishAudioEnabled: saved.fishAudioEnabled
    }
  }

  public setActiveModel(model: string, reasoningEffort?: string): ProviderStatus {
    const saved = this.load()
    const cleanModel = normalizeModelId(model, 'основная', true, saved.guestModel)
    const authMode: AuthMode = this.auth ? this.auth.getState().authMode : saved.authMode
    const nextReasoning = { ...saved.reasoningByModel }
    if (typeof reasoningEffort === 'string' && reasoningEffort.trim()) {
      nextReasoning[cleanModel] = reasoningEffort.trim()
    }
    const next: StoredProviderSettingsV2 = authMode === 'zipply'
      ? { ...saved, authMode, zipplyModel: cleanModel, reasoningByModel: nextReasoning }
      : { ...saved, guestModel: cleanModel, reasoningByModel: nextReasoning }
    this.secrets.set(STORAGE_KEY_V2, JSON.stringify(next))
    return this.getStatus()
  }

  public setVoiceModel(voiceModel: string): ProviderStatus {
    const saved = this.load()
    const clean = normalizeModelId(voiceModel, 'распознавание речи', false, saved.voiceModel || DEFAULT_GUEST_MODELS.voiceModel)
    this.secrets.set(STORAGE_KEY_V2, JSON.stringify({ ...saved, voiceModel: clean }))
    return this.getStatus()
  }

  public save(input: unknown): ProviderStatus {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Некорректные настройки провайдера.')
    }
    const raw = input as Record<string, unknown>
    const previous = this.load()
    const targetMode: AuthMode =
      raw.authMode === 'zipply' || raw.authMode === 'guest' || raw.authMode === 'unselected'
        ? raw.authMode
        : (this.auth ? this.auth.getState().authMode : previous.authMode)

    const voiceModel = normalizeModelId(raw.voiceModel, 'распознавание речи', false, previous.voiceModel || DEFAULT_GUEST_MODELS.voiceModel)
    const fishAudioVoiceId = typeof raw.fishAudioVoiceId === 'string' ? raw.fishAudioVoiceId.trim() : previous.fishAudioVoiceId
    const fishAudioEnabled = typeof raw.fishAudioEnabled === 'boolean' ? raw.fishAudioEnabled : previous.fishAudioEnabled
    const nextReasoning = { ...previous.reasoningByModel }

    let next: StoredProviderSettingsV2
    if (targetMode === 'zipply') {
      const model = raw.model ? normalizeModelId(raw.model, 'основная', false, previous.zipplyModel) : ''
      const fastModel = raw.fastModel ? normalizeModelId(raw.fastModel, 'быстрая', false, previous.zipplyFastModel) : ''
      const classifierModel = raw.classifierModel ? normalizeModelId(raw.classifierModel, 'классификатор', false, previous.zipplyClassifierModel) : ''
      const embeddingModel = raw.embeddingModel ? normalizeModelId(raw.embeddingModel, 'векторизация', false, previous.zipplyEmbeddingModel) : ''
      if (model && typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()) {
        nextReasoning[model] = raw.reasoningEffort.trim()
      }
      next = {
        ...previous,
        authMode: 'zipply',
        zipplyModel: model,
        zipplyFastModel: fastModel,
        zipplyClassifierModel: classifierModel,
        zipplyEmbeddingModel: embeddingModel,
        reasoningByModel: nextReasoning,
        voiceModel,
        fishAudioVoiceId,
        fishAudioEnabled
      }
    } else {
      const guestBaseUrl = normalizeGuestBaseUrl(raw.baseUrl ?? previous.guestBaseUrl, targetMode === 'guest')
      const guestApiMode: ApiMode = raw.apiMode === 'responses' ? 'responses' : 'chat_completions'
      const guestModel = normalizeModelId(raw.model, 'основная', true, previous.guestModel || DEFAULT_GUEST_MODELS.model)
      const guestFastModel = normalizeModelId(raw.fastModel, 'быстрая', false, previous.guestFastModel || DEFAULT_GUEST_MODELS.fastModel)
      const guestClassifierModel = normalizeModelId(raw.classifierModel, 'классификатор', false, previous.guestClassifierModel || DEFAULT_GUEST_MODELS.classifierModel)
      const guestEmbeddingModel = normalizeModelId(raw.embeddingModel, 'векторизация', false, previous.guestEmbeddingModel || DEFAULT_GUEST_MODELS.embeddingModel)
      if (typeof raw.apiKey !== 'undefined' && typeof raw.apiKey !== 'string') {
        throw new Error('Некорректный API-ключ.')
      }
      const incomingKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
      const guestApiKey = incomingKey || previous.guestApiKey
      if (guestApiKey && (guestApiKey.length > 1024 || /[^!-~]/.test(guestApiKey))) {
        throw new Error('API-ключ содержит недопустимые символы.')
      }
      if (typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()) {
        nextReasoning[guestModel] = raw.reasoningEffort.trim()
      }
      next = {
        ...previous,
        authMode: targetMode,
        guestBaseUrl,
        guestApiMode,
        guestModel,
        guestFastModel,
        guestClassifierModel,
        guestEmbeddingModel,
        guestApiKey,
        reasoningByModel: nextReasoning,
        voiceModel,
        fishAudioVoiceId,
        fishAudioEnabled
      }
    }

    this.secrets.set(STORAGE_KEY_V2, JSON.stringify(next))
    this.auth?.setAuthMode?.(next.authMode)

    if (typeof raw.tavilyApiKey === 'string' && raw.tavilyApiKey.trim()) {
      const incomingTavily = raw.tavilyApiKey.trim()
      if (incomingTavily.length > 1024 || /[^!-~]/.test(incomingTavily)) {
        throw new Error('Tavily API-ключ содержит недопустимые символы.')
      }
      this.secrets.set(TAVILY_SECRET_KEY, incomingTavily)
    }

    if (typeof raw.fishAudioApiKey === 'string' && raw.fishAudioApiKey.trim()) {
      const incomingFish = raw.fishAudioApiKey.trim()
      if (incomingFish.length > 1024 || /[^!-~]/.test(incomingFish)) {
        throw new Error('Fish Audio API-ключ содержит недопустимые символы.')
      }
      this.secrets.set(FISH_AUDIO_SECRET_KEY, incomingFish)
    }

    return this.getStatus()
  }

  public getFishAudioConfig(): { apiKey: string; voiceId: string; enabled: boolean } {
    const saved = this.load()
    const envKey = typeof process.env.FISH_AUDIO_API_KEY === 'string' ? process.env.FISH_AUDIO_API_KEY.trim() : ''
    const apiKey = (this.secrets.get(FISH_AUDIO_SECRET_KEY) || '').trim() || envKey
    return {
      apiKey,
      voiceId: saved.fishAudioVoiceId.trim(),
      enabled: saved.fishAudioEnabled
    }
  }

  public getChatConfig(): ChatConfig {
    const saved = this.load()
    const authMode: AuthMode = this.auth ? this.auth.getState().authMode : saved.authMode
    if (authMode === 'unselected') {
      throw new Error('Войдите через Zipply или выберите гостевой режим «Свой API» в настройках.')
    }

    if (authMode === 'zipply') {
      if (!this.auth || !this.auth.hasTokens()) {
        throw new Error('Сессия Zipply не активна. Войдите через Zipply или переключитесь на свой API.')
      }
      const resolved = this.resolveZipplyModels(saved)
      return {
        authMode: 'zipply',
        apiKey: '',
        model: resolved.model,
        fastModel: resolved.fastModel,
        classifierModel: resolved.classifierModel,
        embeddingModel: resolved.embeddingModel,
        voiceModel: saved.voiceModel,
        baseUrl: ZIPPLY_CODE_BASE_URL,
        apiMode: 'chat_completions',
        reasoningEffort: resolved.reasoningEffort,
        contextLength: getModelContextLength(resolved.model, resolved.chatModel?.context_length),
        requestTransport: this.auth.createAuthorizedFetch()
      }
    }

    if (!saved.guestBaseUrl.trim()) {
      throw new Error('Укажите Base URL сервера в настройках «Провайдер и модели».')
    }
    if (!saved.guestModel.trim()) {
      throw new Error('Укажите основную модель в настройках «Провайдер и модели».')
    }
    const tavilyKey = (this.secrets.get(TAVILY_SECRET_KEY) || '').trim()
    return {
      authMode: 'guest',
      apiKey: saved.guestApiKey,
      model: saved.guestModel,
      fastModel: saved.guestFastModel || DEFAULT_GUEST_MODELS.fastModel,
      classifierModel: saved.guestClassifierModel || DEFAULT_GUEST_MODELS.classifierModel,
      embeddingModel: saved.guestEmbeddingModel || DEFAULT_GUEST_MODELS.embeddingModel,
      voiceModel: saved.voiceModel,
      baseUrl: saved.guestBaseUrl,
      apiMode: saved.guestApiMode,
      reasoningEffort: saved.reasoningByModel[saved.guestModel] || 'medium',
      contextLength: getModelContextLength(saved.guestModel),
      ...(tavilyKey ? { tavilyKey } : {})
    }
  }

  public getSpeechConfig(): { voiceModel: string } {
    const saved = this.load()
    return { voiceModel: saved.voiceModel || DEFAULT_GUEST_MODELS.voiceModel }
  }

  public getTitleConfig(): ChatConfig {
    const base = this.getChatConfig()
    return { ...base, model: base.fastModel?.trim() || base.model }
  }
}
```

In `src/main/agent/services/chat/types.ts:8-11`:
- Add `import type { AuthMode } from '../../../../shared/auth'` and `authMode?: AuthMode` on `ChatConfig`.

In `src/main/agent/services/ChatService.ts:140-224`:
- Replace `X-OpenRouter-Title` with clean headers (`Content-Type`, `HTTP-Referer`, `X-Title: 'Zipply'`, `User-Agent`).
- Only attach `Authorization: Bearer ...` when `config.apiKey?.trim()` is non-empty (in `zipply` mode `requestTransport` (`authorizedFetch`) injects the rotated Bearer token cleanly without clobbering!).
- Map `off` reasoningEffort identically to `none` in `completionsProtocol.ts:53-61` (`effort: config.reasoningEffort === 'off' ? 'off' : config.reasoningEffort`, and `if (config.reasoningEffort !== 'default' && config.reasoningEffort !== 'off')` or pass `reasoning_effort` for Zipply `/api/code/chat/completions` which explicitly accepts `off`/`none`/`low`/`high`/`max`).

In `src/main/services/context/EmbeddingProvider.ts:61-73`:
```ts
  getUnavailableReason(mode: EmbeddingMode): string | null {
    if (mode === 'bm25-only') return null
    const config = this.safeGetConfig()
    if (!config) return 'Подключите аккаунт Zipply или настройте свой API.'
    if (!config.embeddingModel?.trim()) {
      return 'Укажите модель векторизации в настройках.'
    }
    if (config.authMode === 'zipply') return null
    if (!config.baseUrl?.trim()) {
      return 'Укажите Base URL сервера в настройках для API-векторизации.'
    }
    return null
  }
```
Delete `src/main/services/OpenRouterSettings.ts` and `tests/openrouter-settings.test.cjs` after migrating imports (temporary build check passes after Task 6 wiring).

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test tests/provider-settings.test.cjs tests/embedding-provider.test.cjs`  
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/services/ProviderSettings.ts src/main/agent/services/chat/types.ts src/main/agent/services/ChatService.ts src/main/services/context/EmbeddingProvider.ts tests/provider-settings.test.cjs tests/embedding-provider.test.cjs
git rm src/main/services/OpenRouterSettings.ts tests/openrouter-settings.test.cjs
git commit -m "feat(provider): replace OpenRouterSettings with ProviderSettings for Zipply OAuth and guest custom API"
```

---

### Task 4: Unified `WebSearchClient`, `TavilySearchTool`, `VoiceQaPipeline`, and Local-Only `SpeechRecognitionService`

**Files:**
- Create: `src/main/services/WebSearchClient.ts`
- Modify: `src/main/agent/tools/TavilySearchTool.ts:1-300`
- Modify: `src/main/services/voice/VoiceQaPipeline.ts:415-477`
- Modify: `src/main/services/SpeechRecognitionService.ts:1-267`
- Modify: `tests/tavily-search-tool.test.cjs:1-125`
- Modify: `tests/wakeword.test.cjs:647-731,3120-3142`

**Interfaces:**
- Produces `src/main/services/WebSearchClient.ts`:
  - `WebSearchParams = { query: string; searchDepth?: 'basic' | 'advanced'; topic?: 'general' | 'news' | 'finance'; maxResults?: number; timeRange?: string; includeDomains?: string[]; excludeDomains?: string[]; includeAnswer?: boolean }`
  - `WebSearchOutput = { formattedText: string; resultCount: number }`
  - `resolveGuestTavilyKey(config?: { tavilyKey?: string; workspacePath?: string }): Promise<string>`
  - `executeWebSearch(params: WebSearchParams, config: { authMode?: AuthMode; tavilyKey?: string; workspacePath?: string; requestTransport?: typeof fetch } | undefined, abortSignal?: AbortSignal, fallbackTransport?: typeof fetch): Promise<WebSearchOutput>`
- Produces in `SpeechRecognitionService`:
  - `SpeechRecognitionConfig = { voiceModel: string }`
  - `warmup()` and `transcribeWav()` exclusively invoke `LocalSttService`.

- [ ] **Step 1: Write failing tests in `tests/tavily-search-tool.test.cjs` and update `tests/wakeword.test.cjs`**

Add test to `tests/tavily-search-tool.test.cjs`:
```js
test('TavilySearchTool (web_search) routes Zipply OAuth mode to /api/code/tools/search without Tavily key', async () => {
  const { TavilySearchTool } = load('src/main/agent/tools/TavilySearchTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const captured = []
  const tool = new TavilySearchTool(async (url, init) => {
    captured.push({ url: String(url), body: JSON.parse(init.body) })
    return Response.json({
      query: 'zipply oauth',
      sources: [
        { title: 'Zipply Docs', url: 'https://web.zipply.my/docs', domain: 'web.zipply.my' }
      ],
      snippets: 'OAuth 2.0 + PKCE flow details.'
    })
  })

  const board = new Blackboard()
  board.setArtifact('config', { authMode: 'zipply' })
  const res = await tool.execute(JSON.stringify({ query: 'zipply oauth' }), board)
  assert.equal(res.success, true)
  assert.equal(captured[0].url, 'https://api.zipply.my/api/code/tools/search')
  assert.deepEqual(captured[0].body, { query: 'zipply oauth' })
  assert.match(res.formattedContent, /OAuth 2\.0 \+ PKCE/)
  assert.match(res.formattedContent, /https:\/\/web\.zipply\.my\/docs/)
  assert.deepEqual(res.data, { toolIcon: 'search', query: 'zipply oauth', resultCount: 1 })
})
```
Update `tests/wakeword.test.cjs:647-731` so it tests `SpeechRecognitionService` throwing when `LocalSttService` is missing or no local model is installed, and transcribing via `LocalSttService` with `protocol: 'local_whisper'`.

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test tests/tavily-search-tool.test.cjs`  
Expected: FAIL (`POST /api/code/tools/search` not called; tool asks for Tavily API key).

- [ ] **Step 3: Implement `WebSearchClient.ts`, wire `TavilySearchTool.ts` + `VoiceQaPipeline.ts`, and simplify `SpeechRecognitionService.ts` to local-only**

Create `src/main/services/WebSearchClient.ts`:
```ts
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { ZIPPLY_CODE_API_BASE_URL, type AuthMode } from '../../shared/auth'

const TAVILY_SEARCH_URL = 'https://api.tavily.com/search'
const ZIPPLY_SEARCH_URL = `${ZIPPLY_CODE_API_BASE_URL}/tools/search`
const SEARCH_TIMEOUT_MS = 20_000
const MAX_SNIPPET_CHARS = 400
const MAX_ANSWER_CHARS = 800

export interface WebSearchParams {
  query: string
  searchDepth?: 'basic' | 'advanced'
  topic?: 'general' | 'news' | 'finance'
  maxResults?: number
  timeRange?: string
  includeDomains?: string[]
  excludeDomains?: string[]
  includeAnswer?: boolean
}

export interface WebSearchConfigContext {
  authMode?: AuthMode
  tavilyKey?: string
  workspacePath?: string
  requestTransport?: typeof fetch
}

export interface WebSearchOutput {
  formattedText: string
  resultCount: number
}

function trimSnippet(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/\s+/gu, ' ').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`
}

function parseDotTavilyContent(raw: string): string {
  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex > 0) {
      const keyName = line.slice(0, eqIndex).trim().toUpperCase()
      if (keyName === 'TAVILY_API_KEY' || keyName === 'API_KEY' || keyName === 'KEY') {
        return line.slice(eqIndex + 1).trim().replace(/^["']|["']$/gu, '')
      }
      continue
    }
    return line.replace(/^["']|["']$/gu, '')
  }
  return ''
}

export async function resolveGuestTavilyKey(config?: WebSearchConfigContext): Promise<string> {
  if (typeof config?.tavilyKey === 'string' && config.tavilyKey.trim()) {
    return config.tavilyKey.trim()
  }
  const candidates = [
    config?.workspacePath?.trim() ? path.join(config.workspacePath.trim(), '.tavily') : '',
    path.join(process.cwd(), '.tavily'),
    path.join(os.homedir(), '.tavily')
  ].filter(Boolean)
  const seen = new Set<string>()
  for (const filePath of candidates) {
    const resolved = path.resolve(filePath)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    try {
      const key = parseDotTavilyContent(await fs.readFile(resolved, 'utf8'))
      if (key) return key
    } catch { /* ignore */ }
  }
  return typeof process.env.TAVILY_API_KEY === 'string' ? process.env.TAVILY_API_KEY.trim() : ''
}

async function runWithTimeout<T>(abortSignal: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)
  const onParentAbort = (): void => controller.abort()
  abortSignal?.addEventListener('abort', onParentAbort, { once: true })
  try {
    return await fn(controller.signal)
  } finally {
    clearTimeout(timer)
    abortSignal?.removeEventListener('abort', onParentAbort)
  }
}

export async function executeWebSearch(
  params: WebSearchParams,
  config: WebSearchConfigContext | undefined,
  abortSignal?: AbortSignal,
  fallbackTransport: typeof fetch = fetch
): Promise<WebSearchOutput> {
  const transport = config?.requestTransport ?? fallbackTransport
  const query = params.query.trim()

  if (config?.authMode === 'zipply') {
    const response = await runWithTimeout(abortSignal, signal =>
      transport(ZIPPLY_SEARCH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query }),
        signal
      })
    )
    if (!response.ok) {
      let errText = `HTTP ${response.status}`
      try {
        const body = (await response.json()) as { message?: string; error?: { message?: string } | string }
        errText = (typeof body.message === 'string' && body.message) ||
          (typeof body.error === 'string' ? body.error : body.error?.message) ||
          errText
      } catch {}
      throw new Error(`Ошибка поиска Zipply: ${errText}`)
    }
    const data = (await response.json()) as {
      snippets?: string
      sources?: Array<{ title?: string; url?: string; domain?: string }>
      answer?: string
      results?: Array<{ title?: string; url?: string; content?: string }>
    }
    const lines: string[] = []
    const snippets = typeof data.snippets === 'string' ? data.snippets.trim() : ''
    const answer = trimSnippet(data.answer, MAX_ANSWER_CHARS)
    if (answer) lines.push(`Краткий ответ: ${answer}`)
    if (snippets) lines.push(snippets.slice(0, 2400))

    const sources = Array.isArray(data.sources) ? data.sources : []
    const tavilyFallback = Array.isArray(data.results) ? data.results : []
    if (sources.length > 0) {
      sources.forEach((src, index) => {
        const title = trimSnippet(src.title, 160) || src.domain || 'Источник'
        const url = typeof src.url === 'string' ? src.url.trim() : ''
        lines.push(`${index + 1}. ${title}${url ? `\n   ${url}` : ''}`)
      })
    } else if (tavilyFallback.length > 0) {
      tavilyFallback.forEach((item, index) => {
        const title = trimSnippet(item.title, 160) || 'Без названия'
        const url = typeof item.url === 'string' ? item.url.trim() : ''
        const snippet = trimSnippet(item.content, MAX_SNIPPET_CHARS)
        lines.push(`${index + 1}. ${title}${url ? `\n   ${url}` : ''}${snippet ? `\n   ${snippet}` : ''}`)
      })
    } else if (lines.length === 0) {
      lines.push('Результаты не найдены.')
    }
    return {
      formattedText: lines.join('\n\n'),
      resultCount: sources.length || tavilyFallback.length
    }
  }

  const apiKey = await resolveGuestTavilyKey(config)
  if (!apiKey) {
    throw new Error('Не задан API-ключ Tavily. Укажите его в настройках («Провайдер и модели» → Tavily API-ключ) или в файле `.tavily`.')
  }

  const payload: Record<string, unknown> = {
    api_key: apiKey,
    query,
    search_depth: params.searchDepth || 'basic',
    topic: params.topic || 'general',
    max_results: params.maxResults ?? 5,
    include_answer: params.includeAnswer !== false
  }
  if (params.timeRange) payload.time_range = params.timeRange
  if (params.includeDomains?.length) payload.include_domains = params.includeDomains.map(d => d.trim())
  if (params.excludeDomains?.length) payload.exclude_domains = params.excludeDomains.map(d => d.trim())

  const response = await runWithTimeout(abortSignal, signal =>
    transport(TAVILY_SEARCH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal
    })
  )
  if (!response.ok) {
    let errText = `HTTP ${response.status}`
    try {
      const body = (await response.json()) as { detail?: { error?: string }; error?: string; message?: string }
      errText = body?.detail?.error || body?.error || body?.message || errText
    } catch {}
    throw new Error(`Ошибка Tavily Search: ${errText}`)
  }

  const data = (await response.json()) as {
    answer?: string
    results?: Array<{ title?: string; url?: string; content?: string }>
  }
  const results = Array.isArray(data.results) ? data.results : []
  const lines: string[] = []
  const answer = trimSnippet(data.answer, MAX_ANSWER_CHARS)
  if (answer) lines.push(`Краткий ответ: ${answer}`)
  if (results.length === 0) {
    lines.push('Результаты не найдены.')
  } else {
    results.forEach((item, index) => {
      const title = trimSnippet(item.title, 160) || 'Без названия'
      const url = typeof item.url === 'string' ? item.url.trim() : ''
      const snippet = trimSnippet(item.content, MAX_SNIPPET_CHARS)
      lines.push(`${index + 1}. ${title}${url ? `\n   ${url}` : ''}${snippet ? `\n   ${snippet}` : ''}`)
    })
  }
  return { formattedText: lines.join('\n\n'), resultCount: results.length }
}
```

Update `TavilySearchTool.ts:205-299` to call `executeWebSearch(...)` passing `board.getArtifact<WebSearchConfigContext>('config')`, preserving `tool.name === 'web_search'` and handling `AbortSignal`.
Update `VoiceQaPipeline.ts:415-477` (`searchWeb`) to call `executeWebSearch({ query, maxResults: 4, includeAnswer: true }, { ...config, workspacePath }, abortSignal, this.fetchImpl)` and convert thrown errors into `{ note }` cleanly.

Simplify `src/main/services/SpeechRecognitionService.ts` to local-only:
```ts
import type { VoiceRecognitionLanguage, VoiceTranscribeResult } from '../../shared/wakeWord'
import type { LocalSttService } from './LocalSttService'

export interface SpeechRecognitionConfig {
  voiceModel: string
}

export class SpeechRecognitionService {
  constructor(
    private readonly getConfig: () => SpeechRecognitionConfig,
    private readonly localStt?: LocalSttService
  ) {}

  private resolveInstalledLocalModel(requestedModel: string): string | null {
    if (!this.localStt) return null
    if (this.localStt.isModelInstalled(requestedModel)) return requestedModel
    return this.localStt.listModels().find(m => m.installed)?.id ?? null
  }

  async warmup(): Promise<{ ready: boolean; mode: 'local'; installed: boolean }> {
    if (!this.localStt) return { ready: false, mode: 'local', installed: false }
    const localModel = this.resolveInstalledLocalModel(this.getConfig().voiceModel)
    if (!localModel) return { ready: false, mode: 'local', installed: false }
    await this.localStt.ensureRunning(localModel)
    return { ready: true, mode: 'local', installed: true }
  }

  async transcribeWav(
    wavBuffer: Buffer,
    prompt?: string,
    opts?: { preferLocal?: boolean; language?: VoiceRecognitionLanguage }
  ): Promise<VoiceTranscribeResult> {
    if (!wavBuffer || wavBuffer.length <= 44) {
      throw new Error('Запись слишком короткая для распознавания.')
    }
    if (!this.localStt) {
      throw new Error('Локальный сервис распознавания речи не подключён.')
    }
    const localModel = this.resolveInstalledLocalModel(this.getConfig().voiceModel)
    if (!localModel) {
      throw new Error('Нет установленной локальной модели распознавания речи.')
    }
    return this.localStt.transcribeWav(wavBuffer, localModel, prompt, opts?.language)
  }
}
```

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test tests/tavily-search-tool.test.cjs tests/wakeword.test.cjs`  
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/services/WebSearchClient.ts src/main/agent/tools/TavilySearchTool.ts src/main/services/voice/VoiceQaPipeline.ts src/main/services/SpeechRecognitionService.ts tests/tavily-search-tool.test.cjs tests/wakeword.test.cjs
git commit -m "feat(tools,voice): route web_search to Zipply Code API and make speech recognition local-only"
```

---

### Task 5: `UpdateService` Migration to `/api/oauth/apps/zipply-code/update`

**Files:**
- Modify: `src/main/services/UpdateService.ts:1-217`
- Modify: `tests/update-service.test.cjs:34-87`

**Interfaces:**
- Consumes: `ZIPPLY_UPDATE_API_URL`, `isUpdateAvailable`, `normalizeVersion`, `UpdateState` from `src/shared/updates.ts`
- Produces: `UpdateService.checkForUpdates()` querying `GET ${updateUrl}?currentVersion=${encodeURIComponent(currentVersion)}` and reading `{ clientId, displayName, latestVersion, downloadUrl, releaseNotes, hasUpdate, updatedAtUtc }`.

- [ ] **Step 1: Update failing test in `tests/update-service.test.cjs`**

```js
test('UpdateService checks Zipply OAuth update API, preserves releaseNotes & downloadUrl, and handles errors', async () => {
  const { UpdateService } = load('src/main/services/UpdateService.ts')
  const opened = []
  let mode = 'up-to-date'
  const seenUrls = []

  const service = new UpdateService({
    currentVersion: '0.1.0',
    isPackaged: false,
    openExternal: async (url) => { opened.push(url) },
    fetchFn: async (url) => {
      seenUrls.push(String(url))
      if (mode === 'up-to-date') {
        return Response.json({
          clientId: 'zipply-code',
          displayName: 'Zipply Code',
          latestVersion: '0.1.0',
          downloadUrl: 'https://zipply.my/download',
          releaseNotes: null,
          hasUpdate: false
        })
      }
      if (mode === 'available') {
        return Response.json({
          clientId: 'zipply-code',
          displayName: 'Zipply Code 0.2.0',
          latestVersion: '0.2.0',
          downloadUrl: 'https://zipply.my/releases/0.2.0',
          releaseNotes: 'Поддержка OAuth и динамических моделей.',
          hasUpdate: true
        })
      }
      throw new Error('offline')
    }
  })

  const upToDate = await service.checkForUpdates({ manual: true })
  assert.match(seenUrls[0], /^https:\/\/api\.zipply\.my\/api\/oauth\/apps\/zipply-code\/update\?currentVersion=0\.1\.0$/)
  assert.equal(upToDate.status, 'up-to-date')
  assert.equal(upToDate.releaseNotes, null)

  mode = 'available'
  const available = await service.checkForUpdates({ manual: true })
  assert.equal(available.status, 'available')
  assert.equal(available.latestVersion, '0.2.0')
  assert.equal(available.releaseUrl, 'https://zipply.my/releases/0.2.0')
  assert.equal(available.releaseNotes, 'Поддержка OAuth и динамических моделей.')

  mode = 'error'
  const bgError = await service.checkForUpdates({ manual: false })
  assert.equal(bgError.status, 'available')

  const manualError = await service.checkForUpdates({ manual: true })
  assert.equal(manualError.status, 'error')

  await service.openDownloadPage()
  assert.deepEqual(opened, ['https://zipply.my/releases/0.2.0'])
})
```

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/update-service.test.cjs`  
Expected: FAIL (URL still hits `api.github.com` and `releaseNotes` is undefined).

- [ ] **Step 3: Implement `UpdateService.ts`**

Update `src/main/services/UpdateService.ts`:
```ts
import { EventEmitter } from 'events'
import {
  isUpdateAvailable,
  normalizeVersion,
  type UpdateState,
  ZIPPLY_DOWNLOAD_URL,
  ZIPPLY_UPDATE_API_URL
} from '../../shared/updates'

const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
const DEFAULT_INITIAL_DELAY_MS = 5000
const REQUEST_TIMEOUT_MS = 10_000

interface ZipplyAppUpdateResponse {
  clientId?: string
  displayName?: string
  latestVersion?: string
  downloadUrl?: string
  releaseNotes?: string | null
  hasUpdate?: boolean
  updatedAtUtc?: string | null
}

export interface UpdateServiceDeps {
  currentVersion: string
  isPackaged: boolean
  openExternal: (url: string) => Promise<void>
  fetchFn?: typeof fetch
  updateApiUrl?: string
  downloadUrl?: string
  checkIntervalMs?: number
  initialDelayMs?: number
}

function safeHttpsUrl(candidate: unknown, fallback: string): string {
  if (typeof candidate !== 'string' || !candidate.trim()) return fallback
  try {
    const parsed = new URL(candidate.trim())
    return parsed.protocol === 'https:' ? parsed.toString() : fallback
  } catch {
    return fallback
  }
}

export class UpdateService extends EventEmitter {
  private state: UpdateState
  private inflight: Promise<UpdateState> | null = null
  private initialTimer: NodeJS.Timeout | null = null
  private intervalTimer: NodeJS.Timeout | null = null
  private readonly fetchFn: typeof fetch
  private readonly updateApiUrl: string
  private readonly downloadUrl: string
  private readonly checkIntervalMs: number
  private readonly initialDelayMs: number

  constructor(private readonly deps: UpdateServiceDeps) {
    super()
    this.fetchFn = deps.fetchFn ?? fetch
    this.updateApiUrl = deps.updateApiUrl ?? ZIPPLY_UPDATE_API_URL
    this.downloadUrl = deps.downloadUrl ?? ZIPPLY_DOWNLOAD_URL
    this.checkIntervalMs = deps.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS
    this.initialDelayMs = deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS
    this.state = {
      currentVersion: normalizeVersion(deps.currentVersion),
      status: 'idle',
      latestVersion: null,
      releaseName: null,
      releaseUrl: this.downloadUrl,
      releaseNotes: null,
      publishedAt: null,
      checkedAt: null,
      error: null
    }
  }

  public getState(): UpdateState {
    return { ...this.state }
  }

  public start(): void {
    if (!this.deps.isPackaged || this.initialTimer || this.intervalTimer) return
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null
      void this.checkForUpdates()
    }, this.initialDelayMs)
    this.initialTimer.unref?.()
    this.intervalTimer = setInterval(() => {
      void this.checkForUpdates()
    }, this.checkIntervalMs)
    this.intervalTimer.unref?.()
  }

  public dispose(): void {
    if (this.initialTimer) { clearTimeout(this.initialTimer); this.initialTimer = null }
    if (this.intervalTimer) { clearInterval(this.intervalTimer); this.intervalTimer = null }
  }

  public async openDownloadPage(): Promise<void> {
    const parsed = new URL(this.state.releaseUrl || this.downloadUrl)
    if (parsed.protocol !== 'https:') {
      throw new Error('Недопустимый протокол ссылки обновления.')
    }
    await this.deps.openExternal(parsed.toString())
  }

  public async checkForUpdates(options: { manual?: boolean } = {}): Promise<UpdateState> {
    if (this.inflight) return this.inflight
    const run = this.performCheck(options.manual === true).finally(() => {
      this.inflight = null
    })
    this.inflight = run
    return run
  }

  private async performCheck(manual: boolean): Promise<UpdateState> {
    this.setState({ ...this.state, status: 'checking', error: null })
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const url = new URL(this.updateApiUrl)
      url.searchParams.set('currentVersion', this.state.currentVersion)
      const response = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': `Zipply/${this.state.currentVersion}`
        },
        signal: controller.signal
      })
      if (response.status === 404) {
        return this.setState({
          ...this.state,
          status: 'up-to-date',
          latestVersion: this.state.currentVersion,
          releaseName: null,
          releaseNotes: null,
          publishedAt: null,
          checkedAt: Date.now(),
          error: null
        })
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)

      const payload = (await response.json()) as ZipplyAppUpdateResponse
      const latestVersion = payload.latestVersion ? normalizeVersion(payload.latestVersion) : this.state.currentVersion
      const available = Boolean(payload.hasUpdate) || (Boolean(payload.latestVersion) && isUpdateAvailable(this.state.currentVersion, latestVersion))
      return this.setState({
        ...this.state,
        status: available ? 'available' : 'up-to-date',
        latestVersion,
        releaseName: payload.displayName?.trim() || null,
        releaseUrl: safeHttpsUrl(payload.downloadUrl, this.downloadUrl),
        releaseNotes: typeof payload.releaseNotes === 'string' && payload.releaseNotes.trim() ? payload.releaseNotes.trim() : null,
        publishedAt: payload.updatedAtUtc || null,
        checkedAt: Date.now(),
        error: null
      })
    } catch (error) {
      const message = error instanceof Error && error.name === 'AbortError'
        ? 'Таймаут проверки обновлений.'
        : 'Не удалось проверить обновления.'
      if (!manual && this.state.status === 'available' && this.state.latestVersion) {
        return this.setState({ ...this.state, status: 'available', checkedAt: Date.now() })
      }
      return this.setState({ ...this.state, status: 'error', checkedAt: Date.now(), error: message })
    } finally {
      clearTimeout(timeout)
    }
  }

  private setState(next: UpdateState): UpdateState {
    this.state = next
    this.emit('state-changed', this.getState())
    return this.getState()
  }
}
```

- [ ] **Step 4: Run test to verify pass**

Run: `node --test tests/update-service.test.cjs`  
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/services/UpdateService.ts tests/update-service.test.cjs
git commit -m "feat(updates): migrate UpdateService to Zipply OAuth apps update endpoint"
```

---

### Task 6: Main Process Wiring, Deep-Link (`zipplycode://`), `AuthIpcHandler`, `AgentRunService`, and Preload Bridge

**Files:**
- Create: `src/main/ipc/AuthIpcHandler.ts`
- Modify: `electron-builder.yml:1-15`
- Modify: `src/main/index.ts:1-220`
- Modify: `src/main/services/AgentRunService.ts:106-125,356-360`
- Modify: `src/preload/index.ts:63-89`
- Modify: `src/preload/index.d.ts:45-63`
- Test: `tests/auth-ipc.test.cjs`

**Interfaces:**
- Produces `AuthIpcHandler` (`src/main/ipc/AuthIpcHandler.ts`):
  - Registers `auth:getState`, `auth:getAvatar`, `auth:signIn`, `auth:cancelSignIn`, `auth:signOut`, `auth:refreshProfileAndLimits`, `auth:refreshModels`, `auth:enterGuestMode`, `auth:openSessionsWeb` (all guarded with `requireMainFrame`)
  - Forwards `authService` `'state-changed'` to all open `BrowserWindow`s on `'auth:stateChanged'`
- Produces in `src/preload/index.ts` & `src/preload/index.d.ts`:
  - `window.api.auth` (`getState`, `getAvatar`, `signIn`, `cancelSignIn`, `signOut`, `refreshProfileAndLimits`, `refreshModels`, `enterGuestMode`, `openSessionsWeb`, `onStateChanged`)
  - `window.api.provider.setActiveModel(model: string, reasoningEffort?: string)`
  - `window.api.provider.setVoiceModel(voiceModel: string)`

- [ ] **Step 1: Write failing test `tests/auth-ipc.test.cjs`**

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const { EventEmitter } = require('node:events')

function loadWithMockedElectron(file, ipcMainMock) {
  const originalLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        ipcMain: ipcMainMock,
        BrowserWindow: { getAllWindows: () => [] }
      }
    }
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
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
  } finally {
    Module._load = originalLoad
  }
}

test('AuthIpcHandler registers all auth channels, enforces mainFrame, and opens web.zipply.my safely', async () => {
  const handlers = new Map()
  const ipcMainMock = {
    handle: (ch, fn) => handlers.set(ch, fn),
    on: (ch, fn) => handlers.set(ch, fn)
  }
  const { AuthIpcHandler } = loadWithMockedElectron('src/main/ipc/AuthIpcHandler.ts', ipcMainMock)
  const emitter = new EventEmitter()
  const opened = []
  const fakeAuth = Object.assign(emitter, {
    getState: () => ({ authMode: 'zipply', sessionStatus: 'authenticated' }),
    getAvatar: async () => null,
    startSignIn: async () => ({ authMode: 'zipply', sessionStatus: 'authenticated' }),
    cancelSignIn: () => {},
    signOut: async () => ({ authMode: 'unselected', sessionStatus: 'signed_out' }),
    refreshProfileAndLimits: async () => ({ authMode: 'zipply', sessionStatus: 'authenticated' }),
    refreshModels: async () => ({ authMode: 'zipply', sessionStatus: 'authenticated' }),
    enterGuestMode: () => ({ authMode: 'guest', sessionStatus: 'signed_out' })
  })

  new AuthIpcHandler(fakeAuth, async url => opened.push(url)).register()

  for (const ch of [
    'auth:getState',
    'auth:getAvatar',
    'auth:signIn',
    'auth:cancelSignIn',
    'auth:signOut',
    'auth:refreshProfileAndLimits',
    'auth:refreshModels',
    'auth:enterGuestMode',
    'auth:openSessionsWeb'
  ]) {
    assert.equal(handlers.has(ch), true, `Missing ${ch}`)
  }

  const mainFrame = {}
  const badEvent = { senderFrame: {}, sender: { mainFrame } }
  assert.throws(() => handlers.get('auth:getState')(badEvent))

  const okEvent = { senderFrame: mainFrame, sender: { mainFrame } }
  assert.equal(handlers.get('auth:getState')(okEvent).authMode, 'zipply')
  await handlers.get('auth:openSessionsWeb')(okEvent)
  assert.deepEqual(opened, ['https://web.zipply.my'])
})
```

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/auth-ipc.test.cjs`  
Expected: FAIL (`Could not resolve: "src/main/ipc/AuthIpcHandler.ts"`).

- [ ] **Step 3: Implement `AuthIpcHandler.ts`, update `electron-builder.yml`, `src/main/index.ts`, `AgentRunService.ts`, `src/preload/index.ts`, `src/preload/index.d.ts`**

`src/main/ipc/AuthIpcHandler.ts`:
```ts
import { BrowserWindow, ipcMain } from 'electron'
import { ZIPPLY_WEB_APP_URL } from '../../shared/auth'
import type { ZipplyAuthService } from '../services/ZipplyAuthService'
import { requireMainFrame } from './agentIpcTypes'

export class AuthIpcHandler {
  constructor(
    private readonly auth: ZipplyAuthService,
    private readonly openExternal: (url: string) => Promise<void>
  ) {}

  register(): void {
    ipcMain.handle('auth:getState', event => {
      requireMainFrame(event)
      return this.auth.getState()
    })
    ipcMain.handle('auth:getAvatar', event => {
      requireMainFrame(event)
      return this.auth.getAvatar()
    })
    ipcMain.handle('auth:signIn', event => {
      requireMainFrame(event)
      return this.auth.startSignIn()
    })
    ipcMain.on('auth:cancelSignIn', event => {
      if (event.senderFrame !== event.sender.mainFrame) return
      this.auth.cancelSignIn()
    })
    ipcMain.handle('auth:signOut', event => {
      requireMainFrame(event)
      return this.auth.signOut()
    })
    ipcMain.handle('auth:refreshProfileAndLimits', event => {
      requireMainFrame(event)
      return this.auth.refreshProfileAndLimits()
    })
    ipcMain.handle('auth:refreshModels', event => {
      requireMainFrame(event)
      return this.auth.refreshModels()
    })
    ipcMain.handle('auth:enterGuestMode', event => {
      requireMainFrame(event)
      return this.auth.enterGuestMode()
    })
    ipcMain.handle('auth:openSessionsWeb', event => {
      requireMainFrame(event)
      return this.openExternal(ZIPPLY_WEB_APP_URL)
    })

    this.auth.on('state-changed', state => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send('auth:stateChanged', state)
        }
      }
    })
  }
}
```

In `electron-builder.yml` (after line 3):
```yaml
protocols:
  - name: Zipply
    schemes:
      - zipplycode
```

In `src/main/index.ts`:
```ts
const extractDeepLink = (argv: readonly string[]): string | undefined =>
  argv.find(arg => typeof arg === 'string' && arg.startsWith('zipplycode://'))

if (!process.env.ZIPPLY_E2E_ROOT && typeof app?.requestSingleInstanceLock === 'function') {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
  }
}

let pendingDeepLinkUrl = extractDeepLink(process.argv)
let activeAuthService: ZipplyAuthService | undefined

app.on('second-instance', (_event, argv) => {
  const url = extractDeepLink(argv)
  const main = windowManager.getMainWindow()
  if (main) {
    if (main.isMinimized()) main.restore()
    main.focus()
  }
  if (url) {
    if (activeAuthService) void activeAuthService.handleCallbackUrl(url)
    else pendingDeepLinkUrl = url
  }
})

app.on('open-url', (event, url) => {
  event.preventDefault()
  if (!url.startsWith('zipplycode://')) return
  if (activeAuthService) void activeAuthService.handleCallbackUrl(url)
  else pendingDeepLinkUrl = url
})
```
Inside `app.whenReady()`:
```ts
if (!process.env.ZIPPLY_E2E_ROOT && typeof app.setAsDefaultProtocolClient === 'function') {
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('zipplycode', process.execPath, [path.resolve(process.argv[1])])
  } else {
    app.setAsDefaultProtocolClient('zipplycode')
  }
}

const authService = new ZipplyAuthService({
  userDataDir: app.getPath('userData'),
  secrets,
  storage,
  openExternal: url => shell.openExternal(url),
  focusWindow: () => {
    const main = windowManager.getMainWindow()
    if (!main || main.isDestroyed()) return
    if (main.isMinimized()) main.restore()
    main.focus()
  }
})
activeAuthService = authService
if (pendingDeepLinkUrl) {
  const url = pendingDeepLinkUrl
  pendingDeepLinkUrl = undefined
  void authService.handleCallbackUrl(url)
}

const provider = new ProviderSettings(secrets, authService)
new AuthIpcHandler(authService, url => shell.openExternal(url)).register()
ipcMain.handle('provider:setActiveModel', (event, { model, reasoningEffort }: { model: string; reasoningEffort?: string }) => {
  requireMainFrame(event)
  return provider.setActiveModel(model, reasoningEffort)
})
ipcMain.handle('provider:setVoiceModel', (event, { voiceModel }: { voiceModel: string }) => {
  requireMainFrame(event)
  return provider.setVoiceModel(voiceModel)
})
```
After `createMainWindow()`:
```ts
void authService.syncInBackground().catch(() => {})
app.on('before-quit', () => authService.dispose())
```

In `src/main/services/AgentRunService.ts:106-125` & `356-360`:
- Strip renderer-supplied `model`, `reasoningEffort`, `baseUrl`, `apiKey`, `apiMode`, `authMode`, `requestTransport` from `safeRendererSettings` so `providerConfig` from `ProviderSettings.getChatConfig()` is authoritative.
- If caught error is `ZipplyAuthExpiredError`, surface its message cleanly as `terminalEvent = { type: 'error', message: err.message }`.

In `src/preload/index.ts:65-72` & `src/preload/index.d.ts:47-55`:
```ts
  auth: {
    getState: (): Promise<ZipplyAuthState> => ipcRenderer.invoke('auth:getState'),
    getAvatar: (): Promise<ZipplyAvatarPayload | null> => ipcRenderer.invoke('auth:getAvatar'),
    signIn: (): Promise<ZipplyAuthState> => ipcRenderer.invoke('auth:signIn'),
    cancelSignIn: (): void => ipcRenderer.send('auth:cancelSignIn'),
    signOut: (): Promise<ZipplyAuthState> => ipcRenderer.invoke('auth:signOut'),
    refreshProfileAndLimits: (): Promise<ZipplyAuthState> => ipcRenderer.invoke('auth:refreshProfileAndLimits'),
    refreshModels: (): Promise<ZipplyAuthState> => ipcRenderer.invoke('auth:refreshModels'),
    enterGuestMode: (): Promise<ZipplyAuthState> => ipcRenderer.invoke('auth:enterGuestMode'),
    openSessionsWeb: (): Promise<void> => ipcRenderer.invoke('auth:openSessionsWeb'),
    onStateChanged: (callback: (state: ZipplyAuthState) => void): (() => void) => {
      const listener = (_: unknown, state: ZipplyAuthState) => callback(state)
      ipcRenderer.on('auth:stateChanged', listener)
      return () => ipcRenderer.removeListener('auth:stateChanged', listener)
    }
  },
  provider: {
    getStatus: (): Promise<ProviderStatus> => ipcRenderer.invoke('provider:getStatus'),
    save: (settings: ProviderSettingsInput): Promise<ProviderStatus> => ipcRenderer.invoke('provider:save', settings),
    setActiveModel: (model: string, reasoningEffort?: string): Promise<ProviderStatus> =>
      ipcRenderer.invoke('provider:setActiveModel', { model, reasoningEffort }),
    setVoiceModel: (voiceModel: string): Promise<ProviderStatus> =>
      ipcRenderer.invoke('provider:setVoiceModel', { voiceModel })
  },
```

- [ ] **Step 4: Run test & typecheck**

Run: `node --test tests/auth-ipc.test.cjs && npm run typecheck:node`  
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add electron-builder.yml src/main/ipc/AuthIpcHandler.ts src/main/index.ts src/main/services/AgentRunService.ts src/preload/index.ts src/preload/index.d.ts tests/auth-ipc.test.cjs
git commit -m "feat(main,preload): wire ZipplyAuthService, deep-link handler, AuthIpcHandler, and ProviderSettings IPC"
```

---

### Task 7: Renderer State, `#auth-gate`, `#sidebar-profile`, and Dynamic `#model-picker`

**Files:**
- Create: `src/renderer/src/services/authService.ts`
- Create: `src/renderer/src/auth-gate.ts`
- Create: `src/renderer/src/assets/auth-gate.css`
- Modify: `src/renderer/src/services/settingsService.ts:58-62,280-427`
- Modify: `src/renderer/src/model-picker.ts:1-160`
- Modify: `src/renderer/src/assets/model-picker.css:300-355`
- Modify: `src/renderer/src/assets/sidebar.css:944-1007`
- Modify: `src/renderer/src/voice/voice-view.ts:1700-1723`
- Modify: `src/renderer/index.html:1-95,362-512,1175-1186`
- Test: `tests/auth-renderer-state.test.cjs`

**Interfaces:**
- Produces `src/renderer/src/services/authService.ts`:
  - `isElectronAuthAvailable(): boolean`
  - `loadAuthState(): Promise<ZipplyAuthState>`
  - `subscribeAuthState(cb: (state: ZipplyAuthState) => void): () => void`
  - `resolveAuthAvatarUrl(state: ZipplyAuthState): Promise<string | null>` (caches `URL.createObjectURL(Blob)` per `avatarVersion`, revokes old blob URLs)
  - `startZipplySignIn()`, `cancelZipplySignIn()`, `signOutZipply()`, `enterGuestMode()`, `refreshProfileAndLimits()`, `refreshZipplyModels()`, `openZipplySessionsWeb()`
- Produces in `src/renderer/src/services/settingsService.ts`:
  - `saveActiveModel(model: string, reasoningEffort?: string): Promise<ProviderStatus>`
  - `saveVoiceModel(voiceModel: string): Promise<ProviderStatus>`
  - `loadRouterStatus()` / `saveRouterSettings()` updated to `AuthMode` (`unselected | zipply | guest`) and `voiceModel` only (no `router: 'openrouter'` or `voiceProvider`).
- Produces `#auth-gate` overlay in `index.html` + `auth-gate.ts`:
  - Visible only when `isElectronAuthAvailable() && state.authMode === 'unselected'`.
  - Updates `#sidebar-profile` avatar (`img`), name (`Гость` or `profile.displayName`), and low-limit warning badge (`data-limit-warning`).
  - Dispatches `'zipply:auth-state-changed'` window event for `#model-picker` and `#settings-workspace`.

- [ ] **Step 1: Write failing test `tests/auth-renderer-state.test.cjs`**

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

test('settingsService handles local guest defaults without OpenRouter and saves active model/voice model cleanly', async () => {
  const store = new Map()
  global.localStorage = {
    getItem: k => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
    get length() { return store.size },
    key: i => Array.from(store.keys())[i] ?? null
  }
  const {
    loadRouterStatus,
    saveRouterSettings,
    saveActiveModel,
    saveVoiceModel
  } = load('src/renderer/src/services/settingsService.ts')

  const initial = await loadRouterStatus()
  assert.equal(initial.authMode, 'guest')
  assert.equal(initial.baseUrl, '')

  const saved = await saveRouterSettings({
    authMode: 'guest',
    baseUrl: 'http://localhost:11434/v1/',
    apiMode: 'responses',
    model: 'qwen2.5-coder:32b',
    fastModel: 'qwen2.5:3b',
    classifierModel: 'qwen2.5:3b',
    embeddingModel: 'nomic-embed-text',
    voiceModel: 'gigaam-v3'
  })
  assert.equal(saved.authMode, 'guest')
  assert.equal(saved.baseUrl, 'http://localhost:11434/v1')
  assert.equal(saved.model, 'qwen2.5-coder:32b')

  const afterModel = await saveActiveModel('deepseek-coder-v2', 'high')
  assert.equal(afterModel.model, 'deepseek-coder-v2')
  assert.equal(afterModel.reasoningEffort, 'high')

  const afterVoice = await saveVoiceModel('gigaam-v4')
  assert.equal(afterVoice.voiceModel, 'gigaam-v4')
  delete global.localStorage
})
```

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/auth-renderer-state.test.cjs`  
Expected: FAIL (`saveActiveModel` and `authMode` do not exist yet in `settingsService.ts`).

- [ ] **Step 3: Implement `authService.ts`, `auth-gate.ts`, `auth-gate.css`, update `settingsService.ts`, `model-picker.ts`, `voice-view.ts`, `sidebar.css`, and `index.html`**

Key code details:
- In `src/renderer/src/services/authService.ts`:
  ```ts
  import type { ZipplyAuthState } from '../../../shared/auth'

  const DEFAULT_BROWSER_STATE: ZipplyAuthState = {
    authMode: 'guest',
    sessionStatus: 'signed_out',
    profile: null,
    avatarVersion: 0,
    limits: null,
    models: [],
    modelsFetchedAt: null,
    lastError: null
  }

  let cachedBlobUrl: string | null = null
  let cachedAvatarVersion = -1

  export function isElectronAuthAvailable(): boolean {
    return typeof window !== 'undefined' && typeof window.api?.auth?.getState === 'function'
  }

  export async function loadAuthState(): Promise<ZipplyAuthState> {
    if (!isElectronAuthAvailable()) return { ...DEFAULT_BROWSER_STATE }
    return window.api!.auth!.getState()
  }

  export async function resolveAuthAvatarUrl(state: ZipplyAuthState): Promise<string | null> {
    if (!isElectronAuthAvailable() || state.sessionStatus !== 'authenticated') {
      if (cachedBlobUrl) { URL.revokeObjectURL(cachedBlobUrl); cachedBlobUrl = null }
      cachedAvatarVersion = -1
      return null
    }
    if (cachedBlobUrl && cachedAvatarVersion === state.avatarVersion) return cachedBlobUrl
    const payload = await window.api!.auth!.getAvatar()
    if (cachedBlobUrl) { URL.revokeObjectURL(cachedBlobUrl); cachedBlobUrl = null }
    cachedAvatarVersion = state.avatarVersion
    if (!payload?.bytes?.length) return null
    cachedBlobUrl = URL.createObjectURL(new Blob([new Uint8Array(payload.bytes)], { type: payload.mimeType || 'image/png' }))
    return cachedBlobUrl
  }
  ```
- In `src/renderer/src/services/settingsService.ts:280-427`:
  ```ts
  export async function saveActiveModel(model: string, reasoningEffort?: string): Promise<ProviderStatus> {
    const api = typeof window !== 'undefined' ? window.api?.provider : undefined
    if (api?.setActiveModel) {
      const saved = await api.setActiveModel(model, reasoningEffort)
      window.dispatchEvent(new CustomEvent('zipply:provider-changed', { detail: saved }))
      return saved
    }
    const prev = loadLocalRouterStatus()
    const saved = await saveRouterSettings({
      ...prev,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {})
    })
    window.dispatchEvent(new CustomEvent('zipply:provider-changed', { detail: saved }))
    return saved
  }

  export async function saveVoiceModel(voiceModel: string): Promise<ProviderStatus> {
    const api = typeof window !== 'undefined' ? window.api?.provider : undefined
    if (api?.setVoiceModel) return api.setVoiceModel(voiceModel)
    const prev = loadLocalRouterStatus()
    return saveRouterSettings({ ...prev, voiceModel })
  }
  ```
- In `src/renderer/src/auth-gate.ts`:
  ```ts
  import {
    cancelZipplySignIn,
    enterGuestMode,
    isElectronAuthAvailable,
    loadAuthState,
    resolveAuthAvatarUrl,
    startZipplySignIn,
    subscribeAuthState
  } from './services/authService'
  import { saveRouterSettings } from './services/settingsService'
  import { DEFAULT_GUEST_MODELS } from '../../shared/models'
  import type { ZipplyAuthState } from '../../shared/auth'

  const gate = document.querySelector<HTMLElement>('#auth-gate')
  const profileBtn = document.querySelector<HTMLButtonElement>('#sidebar-profile')
  const profileImg = profileBtn?.querySelector<HTMLImageElement>('img')
  const profileName = profileBtn?.querySelector<HTMLElement>('.sidebar-profile-name')
  const DEFAULT_AVATAR_SRC = './src/assets/sidebar-avatar.png'

  const syncSidebarProfile = async (state: ZipplyAuthState): Promise<void> => {
    if (!profileBtn || !profileName || !profileImg) return
    if (state.authMode === 'zipply' && state.profile) {
      profileName.textContent = state.profile.displayName
      const blobUrl = await resolveAuthAvatarUrl(state)
      profileImg.src = blobUrl || DEFAULT_AVATAR_SRC
      const five = state.limits?.fiveHours
      const nearLimit = Boolean(five && five.limit > 0 && (five.spent / five.limit >= 0.85))
      profileBtn.dataset.limitWarning = String(nearLimit || state.sessionStatus === 'expired')
    } else {
      profileName.textContent = 'Гость'
      profileImg.src = DEFAULT_AVATAR_SRC
      delete profileBtn.dataset.limitWarning
    }
  }

  const renderAuthGate = (state: ZipplyAuthState): void => {
    const show = isElectronAuthAvailable() && state.authMode === 'unselected'
    if (gate) gate.hidden = !show
    if (show) document.body.dataset.authGate = 'true'
    else delete document.body.dataset.authGate

    const waitingBox = document.querySelector<HTMLElement>('#auth-gate-waiting')
    const errorBox = document.querySelector<HTMLElement>('#auth-gate-error')
    if (waitingBox) waitingBox.hidden = state.sessionStatus !== 'authorizing'
    if (errorBox) {
      errorBox.hidden = !state.lastError
      errorBox.textContent = state.lastError || ''
    }
    void syncSidebarProfile(state)
    window.dispatchEvent(new CustomEvent('zipply:auth-state-changed', { detail: state }))
  }
  ```
  Wire `#auth-gate-zipply` (`void startZipplySignIn()`), `#auth-gate-cancel` (`cancelZipplySignIn()`), `#auth-gate-guest-toggle` (toggles `#auth-gate-guest-form`), `#auth-gate-guest-form` submit (`saveRouterSettings({ authMode: 'guest', baseUrl, apiMode, apiKey, model: model || DEFAULT_GUEST_MODELS.model })`), and `#auth-gate-guest-skip` (`void enterGuestMode()`).
- In `src/renderer/src/model-picker.ts`:
  - Listen for `'zipply:auth-state-changed'` and `'zipply:provider-changed'`.
  - When `isElectronAuthAvailable()` is true:
    - In `zipply` mode: group `state.models.filter(m => m.category === 'chat')` by `resolveModelBrand(m.id, m.icon_key)`, render buttons with `value={m.id}`, `data-model-brand={brand}`, optional `style="--model-brand-image: url(...)"` for validated `https:` `icon_url`, `m.display_name`, and `<span class="model-cyber-badge">Cyber</span>` when `m.is_cybersecurity`. Update `#model-effort` `min="0"` `max={Math.max(0, levels.length - 1)}` (`levels = selected.reasoning_levels ?? []`) and label via `formatReasoningLabel(levels[idx])`. Hide `.model-slider` when `levels.length <= 1`.
    - In `guest` mode: render the active guest model (and `['low', 'medium', 'high']` levels mapped to `Low / Pro / Max`) plus a «Настроить модели…» button opening `#settings-workspace` (`zipply:open-settings` `{ panel: 'providers' }`).
    - On model click or slider change: call `void saveActiveModel(selectedId, selectedEffort)`.
- In `src/renderer/src/voice/voice-view.ts:1700-1713`:
  ```ts
  const applySelectedVoiceModel = async (modelId: string, downloaded = false): Promise<void> => {
    try {
      await saveVoiceModel(modelId)
      showTransientBanner(
        downloaded ? `Модель ${getShortModelLabel(modelId)} готова` : `Выбрана ${getShortModelLabel(modelId)}`,
        'detected',
        2400
      )
      void window.api?.voice?.warmup?.().catch(() => {})
    } catch {
      /* ignore */
    }
  }
  ```
- In `src/renderer/index.html`:
  - Add `<link rel="stylesheet" href="./src/assets/auth-gate.css" />`
  - Change `<span class="sidebar-profile-name">Amnesia</span>` to `<span class="sidebar-profile-name">Гость</span>`
  - Add `<section class="auth-gate" id="auth-gate" aria-label="Вход в Zipply" hidden>` with `#auth-gate-zipply`, `#auth-gate-waiting`, `#auth-gate-cancel`, `#auth-gate-guest-toggle`, `#auth-gate-guest-form` (`#auth-gate-guest-base-url`, `#auth-gate-guest-api-key`, `#auth-gate-guest-model`, `#auth-gate-guest-submit`, `#auth-gate-guest-skip`).
  - Add `<script type="module" src="./src/auth-gate.ts"></script>`.

- [ ] **Step 4: Run test & typecheck**

Run: `node --test tests/auth-renderer-state.test.cjs && npm run typecheck:web`  
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/renderer/src/services/authService.ts src/renderer/src/auth-gate.ts src/renderer/src/assets/auth-gate.css src/renderer/src/services/settingsService.ts src/renderer/src/model-picker.ts src/renderer/src/assets/model-picker.css src/renderer/src/assets/sidebar.css src/renderer/src/voice/voice-view.ts src/renderer/index.html tests/auth-renderer-state.test.cjs
git commit -m "feat(ui): add #auth-gate onboarding, dynamic #sidebar-profile, and live #model-picker"
```

---

### Task 8: Settings UI (Account Tab, Mode-Aware Providers, Local-Only Voice, Updates Notes) & Full E2E Verification

**Files:**
- Create: `src/renderer/src/settings/sections/account.ts`
- Modify: `src/renderer/src/settings/settings-controls.ts:146-228` (`bindModelCombobox` returns `{ setPresets(presets: readonly string[]): void }`)
- Modify: `src/renderer/src/settings/sections/providers-models.ts:1-254`
- Modify: `src/renderer/src/settings/sections/system-data.ts:162-185`
- Modify: `src/renderer/src/settings-view.ts:13-79,124-150`
- Modify: `src/renderer/src/assets/settings-view.css`
- Modify: `src/renderer/index.html:514-857,1158-1170`
- Modify: `tests/e2e/demo-renderer.test.cjs:982-1095`
- Create: `tests/e2e/electron-oauth-guest.test.cjs`

**Interfaces:**
- Produces `mountAccountSection(ctx)` in `src/renderer/src/settings/sections/account.ts`:
  - `sync(authState: ZipplyAuthState): void`
  - Renders profile card, 5h & weekly limit progress bars (`spent` / `limit`, reset time), `requiresTelegramLink` banner with link to `web.zipply.my`, refresh button, «Управлять сессиями в браузере», «Переключиться на гостя (свой API)», «Войти через Zipply», and «Выйти».
- Updates `mountProvidersModelsSection`:
  - Shows `#settings-provider-zipply-card` when `authMode === 'zipply'` (status + «Обновить список моделей» + «Перейти на свой API», hides Base URL / ApiKey / Tavily card, sets combobox presets from `/api/code/models` by category, adds «По умолчанию сервера» reset button).
  - Shows `#settings-provider-guest-card` + `#settings-tavily-card` when `authMode === 'guest'` (no OpenRouter segment at all).
- Updates `#settings-panel-voice`:
  - Removes `[data-setting="voiceProvider"]` segment and `#settings-model-voice` row completely; `#settings-local-stt-row` is always visible.
- Updates `#settings-panel-data`:
  - Displays `releaseNotes` under «О приложении» when an update is available and adds «Скачать обновление» calling `updates.openDownload()`.

- [ ] **Step 1: Update `tests/e2e/demo-renderer.test.cjs` and create `tests/e2e/electron-oauth-guest.test.cjs`**

Update `tests/e2e/demo-renderer.test.cjs:1014-1085`:
- Expect 7 tabs (`Аккаунт`, `Основные`, `Провайдер и модели`, `Голос`, `Агент`, `Терминал`, `Система`).
- Remove assertions clicking `Провайдер` -> `Свой API` radio and `Источник распознавания речи` -> `Через API` / `#settings-model-voice`.
- Fill `#settings-router-base-url` (`http://localhost:11434/v1`), `#settings-model-main`, `#settings-model-fast`, `#settings-model-classifier`, `#settings-model-embedding`, save, reload, and verify persistence!

In `tests/e2e/electron-user-prompt.test.cjs` and `tests/e2e/electron-scheduled-tasks.test.cjs`:
- Update `electron-scheduled-tasks.test.cjs:106-108` to enter guest mode cleanly and pass `authMode: 'guest'`:
  ```js
  await page.evaluate(baseUrl => window.api.provider.save({ authMode: 'guest', baseUrl, model: 'test-model' }),
    `http://127.0.0.1:${server.address().port}/v1`)
  ```
- In `electron-user-prompt.test.cjs:23-25`, dismiss `#auth-gate` on fresh profiles via `await page.evaluate(() => window.api.auth.enterGuestMode())` before clicking `#sidebar-profile`.

Create `tests/e2e/electron-oauth-guest.test.cjs`:
```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { _electron: electron } = require('playwright-core')

test('Electron app boots into #auth-gate when unselected, switches to Guest custom API, and preserves shared workspace', { timeout: 30000 }, async t => {
  const profile = await fs.mkdtemp(path.join(tmpdir(), 'zipply-oauth-e2e-'))
  t.after(() => fs.rm(profile, { recursive: true, force: true }))
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.resolve(__dirname, '../..'), `--user-data-dir=${profile}`],
    env: { ...process.env, ZIPPLY_E2E_ROOT: profile, XDG_DATA_HOME: profile }
  })

  try {
    const page = await app.firstWindow()
    await page.waitForSelector('#auth-gate:not([hidden])', { timeout: 15000 })
    assert.equal(await page.locator('#auth-gate-zipply').isVisible(), true)
    assert.equal(await page.locator('#auth-gate-guest-toggle').isVisible(), true)

    await page.locator('#auth-gate-guest-toggle').click()
    await page.locator('#auth-gate-guest-base-url').fill('http://127.0.0.1:11434/v1')
    await page.locator('#auth-gate-guest-model').fill('qwen2.5-coder:32b')
    await page.locator('#auth-gate-guest-submit').click()

    await page.waitForSelector('#auth-gate[hidden]', { timeout: 10000 })
    assert.equal(await page.locator('#sidebar-profile .sidebar-profile-name').textContent(), 'Гость')

    await page.locator('#sidebar-profile').click()
    await page.waitForSelector('#settings-workspace:not([hidden])')
    await page.getByRole('tab', { name: 'Аккаунт' }).click()
    assert.equal(await page.locator('#settings-account-guest-card').isVisible(), true)
    await page.getByRole('tab', { name: 'Голос' }).click()
    assert.equal(await page.locator('[data-setting="voiceProvider"]').count(), 0)
    assert.equal(await page.locator('#settings-local-stt-row').isVisible(), true)
  } finally {
    await app.close()
  }
})
```

- [ ] **Step 2: Run E2E test to verify failure**

Run: `npm run build && node --test tests/e2e/electron-oauth-guest.test.cjs`  
Expected: FAIL (`#auth-gate` and `#settings-account-guest-card` not implemented yet).

- [ ] **Step 3: Implement `account.ts`, `settings-controls.ts`, `providers-models.ts`, `system-data.ts`, `settings-view.ts`, `settings-view.css`, and `index.html`**

- Add `#settings-tab-account` (first tab in `.settings-tablist`) and `#settings-panel-account` in `src/renderer/index.html`, containing `#settings-account-zipply-card` (avatar `#settings-account-avatar`, name `#settings-account-name`, subtitle `#settings-account-meta`, plan badge `#settings-account-plan`, 5h & weekly bars `#settings-limit-5h-fill` / `#settings-limit-week-fill`, `#settings-account-telegram-alert`, `#settings-account-refresh`, `#settings-account-sessions`, `#settings-account-switch-guest`, `#settings-account-signout`) and `#settings-account-guest-card` (`#settings-account-signin`).
- In `src/renderer/src/settings/sections/account.ts`:
  ```ts
  export function mountAccountSection(ctx: AccountSectionContext): AccountSectionHandle {
    const renderLimitsWindow = (fillEl: HTMLElement | null, textEl: HTMLElement | null, win: UsageWindowSnapshot): void => {
      const pct = win.limit > 0 ? Math.min(100, Math.round((win.spent / win.limit) * 100)) : 0
      if (fillEl) fillEl.style.width = `${pct}%`
      if (textEl) {
        const reset = win.resetsAt ? ` · сброс ${new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(win.resetsAt))}` : ''
        textEl.textContent = `$${win.spent.toFixed(2)} / $${win.limit.toFixed(2)} (${pct}%)${reset}`
      }
    }

    const sync = (state: ZipplyAuthState): void => {
      const isZipply = state.authMode === 'zipply'
      if (zipplyCard) zipplyCard.hidden = !isZipply
      if (guestCard) guestCard.hidden = isZipply
      if (isZipply) {
        if (nameEl) nameEl.textContent = state.profile?.displayName || 'Аккаунт Zipply'
        if (planEl) planEl.textContent = state.limits?.activePlanId ? `Тариф: ${state.limits.activePlanId}` : 'Бесплатный тариф'
        if (tgAlert) tgAlert.hidden = !state.limits?.requiresTelegramLink
        if (state.limits) {
          renderLimitsWindow(fiveFill, fiveText, state.limits.fiveHours)
          renderLimitsWindow(weekFill, weekText, state.limits.week)
        }
        void resolveAuthAvatarUrl(state).then(url => {
          if (avatarEl) avatarEl.src = url || './src/assets/sidebar-avatar.png'
        })
      }
    }
    return { sync }
  }
  ```
- Remove OpenRouter radio segment from `#settings-panel-providers`; split `#settings-panel-providers` into `#settings-provider-zipply-card`, `#settings-provider-guest-card`, `#settings-models-card` (with `#settings-models-reset` button hidden in guest mode), and `#settings-tavily-card`.
- Remove `[data-setting="voiceProvider"]` and `#settings-model-voice` row from `#settings-panel-voice`.
- Update `bindModelCombobox` in `src/renderer/src/settings/settings-controls.ts:146-228` to hold a mutable `activePresets = [...presets]` and return `{ setPresets: (next: readonly string[]) => { activePresets = [...next] } }`.
- In `src/renderer/src/settings/sections/providers-models.ts`:
  - Subscribe to `zipply:auth-state-changed` and toggle `#settings-provider-zipply-card.hidden = !isZipply`, `#settings-provider-guest-card.hidden = isZipply`, `#settings-tavily-card.hidden = isZipply`, `#settings-models-reset.hidden = !isZipply`.
  - Update combobox presets via `.setPresets(...)` with `authState.models` filtered by category (`chat`, `classifier`, `embeddings`) in `zipply` mode vs `GUEST_*_MODEL_PRESETS` in `guest` mode.
  - Wire `#settings-models-reset` to clear custom Zipply model overrides (`saveRouterSettings({ authMode: 'zipply', model: '', fastModel: '', classifierModel: '', embeddingModel: '' })`).
- In `src/renderer/src/settings/sections/system-data.ts`: render `state.releaseNotes` inside `#settings-update-notes` and wire `#settings-update-download` -> `updater.openDownload()`.
- In `src/renderer/src/settings-view.ts`: add `account: { title: 'Аккаунт', subtitle: 'Профиль Zipply, квоты использования и режим работы' }` to `PANEL_META`, mount `accountSection`, and sync it with `loadAuthState()` / `subscribeAuthState()`.

- [ ] **Step 4: Run full verification suite**

Run:
- `npm run typecheck`
- `npm test`
- `npm run build`
- `npm run test:e2e`
Expected: ALL tests and typechecks PASS with 0 failures!

- [ ] **Step 5: Commit**

```bash
git add src/renderer/src/settings/sections/account.ts src/renderer/src/settings/settings-controls.ts src/renderer/src/settings/sections/providers-models.ts src/renderer/src/settings/sections/system-data.ts src/renderer/src/settings-view.ts src/renderer/src/assets/settings-view.css src/renderer/index.html tests/e2e/demo-renderer.test.cjs tests/e2e/electron-oauth-guest.test.cjs
git commit -m "feat(settings): add Account tab, mode-aware Providers, local-only Voice UI, and E2E tests"
```

---

## Self-Review Check
- **Spec coverage:** Every section of `docs/superpowers/specs/2026-12-06-oauth-and-guest-mode-design.md` maps directly to Tasks 1–8 (PKCE/discovery/loopback/deep-link/rotation/revoke -> Task 2 & 6; `ProviderSettings` + legacy migration + dynamic models + embeddings -> Task 3; `WebSearchClient` + local-only STT -> Task 4; `UpdateService` -> Task 5; `#auth-gate`, `#sidebar-profile`, `#model-picker` -> Task 7; Account/Providers/Voice/System settings + E2E -> Task 8).
- **Placeholder scan:** No TBD/TODO, no omitted signatures or skipped tests.
- **Type consistency:** `AuthMode`, `ZipplySessionStatus`, `ZipplyCodeModel`, `ZipplyAuthState`, `ProviderStatus`, `ProviderSettings`, `WebSearchClient`, `SpeechRecognitionConfig`, and `UpdateState` signatures match cleanly across Tasks 1–8.
