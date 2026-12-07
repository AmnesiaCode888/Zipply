# API Provider Presets & Native Anthropic Messages Support

**Date:** 2026-12-07
**Status:** Ready for user review

## Scope

Add a curated set of **15 non-overlapping API presets** (plus **«Свой URL»**) for Zipply's Custom API mode (`authMode === 'guest'`), with isolated per-preset credentials and model configurations, native **Anthropic Messages API** (`/v1/messages`) support, and preset selection in both **Settings → Провайдер и модели** and the first-run **Auth Gate (`Своя API`)**.

OpenCode Zen is explicitly excluded per user decision.

---

## 1. Curated Preset Registry (`src/shared/apiPresets.ts`)

Single source of truth shared between `main`, `preload`, and `renderer`.

### 1.1 Preset Identifiers & Catalog (15 Presets + `custom`)

| # | `id` | Display Name | Group | Base URL | Default `apiMode` | Supported `apiModes` | Auth Scheme | Embeddings | Key Placeholder |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `openai` | OpenAI | Прямые провайдеры | `https://api.openai.com/v1` | `chat_completions` | `chat_completions`, `responses` | `bearer` | Yes | `sk-...` |
| 2 | `anthropic` | Anthropic | Прямые провайдеры | `https://api.anthropic.com/v1` | `anthropic_messages` | `anthropic_messages` | `anthropic_x_api_key` | No | `sk-ant-...` |
| 3 | `google` | Google Gemini | Прямые провайдеры | `https://generativelanguage.googleapis.com/v1beta/openai` | `chat_completions` | `chat_completions` | `bearer` | Yes | `AIza...` |
| 4 | `openrouter` | OpenRouter | Роутеры и облака | `https://openrouter.ai/api/v1` | `chat_completions` | `chat_completions`, `responses` | `bearer` | Yes | `sk-or-v1-...` |
| 5 | `deepseek` | DeepSeek | Прямые провайдеры | `https://api.deepseek.com/v1` | `chat_completions` | `chat_completions` | `bearer` | No | `sk-...` |
| 6 | `xai` | xAI (Grok) | Прямые провайдеры | `https://api.x.ai/v1` | `chat_completions` | `chat_completions`, `responses` | `bearer` | No | `xai-...` |
| 7 | `groq` | Groq | Роутеры и облака | `https://api.groq.com/openai/v1` | `chat_completions` | `chat_completions` | `bearer` | No | `gsk_...` |
| 8 | `mistral` | Mistral AI | Прямые провайдеры | `https://api.mistral.ai/v1` | `chat_completions` | `chat_completions` | `bearer` | Yes | `...` |
| 9 | `together` | Together AI | Роутеры и облака | `https://api.together.xyz/v1` | `chat_completions` | `chat_completions` | `bearer` | Yes | `...` |
| 10 | `fireworks` | Fireworks AI | Роутеры и облака | `https://api.fireworks.ai/inference/v1` | `chat_completions` | `chat_completions` | `bearer` | Yes | `fw_...` |
| 11 | `deepinfra` | DeepInfra | Роутеры и облака | `https://api.deepinfra.com/v1/openai` | `chat_completions` | `chat_completions` | `bearer` | Yes | `...` |
| 12 | `cerebras` | Cerebras | Роутеры и облака | `https://api.cerebras.ai/v1` | `chat_completions` | `chat_completions` | `bearer` | No | `csk-...` |
| 13 | `zai` | Z.ai (GLM) | Прямые провайдеры | `https://api.z.ai/api/paas/v4` | `chat_completions` | `chat_completions` | `bearer` | Yes | `...` |
| 14 | `moonshot` | Moonshot AI (Kimi) | Прямые провайдеры | `https://api.moonshot.ai/v1` | `chat_completions` | `chat_completions` | `bearer` | No | `sk-...` |
| 15 | `ollama` | Ollama | Локальные | `http://localhost:11434/v1` | `chat_completions` | `chat_completions`, `responses` | `bearer` (`requiresApiKey: false`) | Yes | `Необязательно для Ollama` |
| 16 | `custom` | Свой URL | Другое | `''` | `chat_completions` | `chat_completions`, `responses`, `anthropic_messages` | `dynamic` (depends on `apiMode`) | Yes | `sk-... (необязательно для локального API)` |

### 1.2 Preset Metadata & Starter Models

Each `ApiPresetDefinition` also defines:
- `requiresApiKey: boolean` (`false` for `ollama` and `custom`, `true` for cloud presets).
- `defaultModels`: `{ model, fastModel, classifierModel, embeddingModel }` tailored to that provider (empty string for `embeddingModel` when `supportsEmbeddings === false`).
- `starterModels`: curated `ZipplyCodeModel[]` / IDs for each preset (used in dropdowns before the user imports live `/models` from the server, so picking e.g. Anthropic immediately populates `claude-sonnet-4-5`, `claude-haiku-4-5`, `claude-opus-4-5`, etc.).
- Helpers:
  - `getApiPreset(id)`: returns definition with `'custom'` fallback.
  - `matchApiPresetByBaseUrl(baseUrl)`: normalizes trailing slashes/case on scheme+host+path and matches canonical preset URLs (returning `'custom'` when unmatched or empty).
  - `resolvePresetAuthScheme(presetId, apiMode)`: returns `'anthropic_x_api_key'` for `anthropic` or when `apiMode === 'anthropic_messages'`, otherwise `'bearer'`.

---

## 2. Shared Contracts & Per-Preset Profile Persistence

### 2.1 Types (`src/shared/provider.ts`)

- Extend `ApiMode`:
  ```ts
  export type ApiMode = 'chat_completions' | 'responses' | 'anthropic_messages'
  ```
- Add `CustomPresetProfile`:
  ```ts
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
  ```
- Extend `CustomApiSnapshot` and `ProviderStatus`:
  - `presetId?: ApiPresetId` (active preset in Custom API mode; defaults to matched URL or `'custom'`).
  - `presetProfiles?: Partial<Record<ApiPresetId, CustomPresetProfile>>` (safe snapshots with `hasKey` boolean, never raw secret strings).
- Extend `ProviderSettingsInput`:
  - `presetId?: ApiPresetId`.

### 2.2 Storage & Migration (`src/main/services/ProviderSettings.ts`, `src/renderer/src/services/settingsService.ts`)

- `StoredProviderSettingsV2` adds:
  - `guestPresetId: ApiPresetId`
  - `guestPresetProfiles: Partial<Record<ApiPresetId, StoredCustomPresetProfile>>` (stored encrypted inside `SecretStore` under `provider_settings_v2`, including each preset's `apiKey`).
- **Backward Compatibility & Migration**:
  - When loading legacy `openrouter_settings_v1` or `provider_settings_v2` without `guestPresetId` / `guestPresetProfiles`:
    - Determine `presetId = matchApiPresetByBaseUrl(guestBaseUrl)` (defaults to `'custom'` if blank or unknown).
    - Seed `guestPresetProfiles[presetId]` with existing `guestBaseUrl`, `guestApiMode`, `guestModel`, `guestFastModel`, `guestClassifierModel`, `guestEmbeddingModel`, `guestApiKey`, and `guestModels`.
  - Flat fields (`guestBaseUrl`, `guestApiMode`, `guestModel`, `guestFastModel`, `guestClassifierModel`, `guestEmbeddingModel`, `guestApiKey`, `guestModels`) continue to mirror the active preset profile so all existing callers and `ProviderStatus` projections stay compatible.
- **Switching & Saving Semantics**:
  - Calling `save({ authMode: 'guest', presetId, ... })` writes to `guestPresetProfiles[resolvedPresetId]` and sets `guestPresetId = resolvedPresetId`. Other presets in `guestPresetProfiles` remain untouched.
  - If `presetId` is omitted in `save()`, infer it by `matchApiPresetByBaseUrl(incomingBaseUrl)` when `baseUrl` changes (or retain `previous.guestPresetId` if `baseUrl` is unchanged).
  - For non-`custom` presets, if `baseUrl` is omitted or blank, default to the preset's canonical `baseUrl`. If a caller passes a `baseUrl` whose normalized value differs from the named preset's `baseUrl`, switch `resolvedPresetId` to `matchApiPresetByBaseUrl(baseUrl)` (which resolves to `'custom'` for custom proxies/URLs).
  - `hasOriginChanged` only clears the stored `apiKey` and `models` when changing the `baseUrl` origin **within `'custom'`** (preventing secret leakage to a new custom host while preserving saved keys across all presets).
  - `setActiveModel(model, reasoningEffort)` in guest mode updates both the flat `guestModel` and `guestPresetProfiles[guestPresetId].model`.
  - `importGuestModels(overrideBaseUrl?, overrideApiKey?, overridePresetId?)`:
    - Resolves `targetPresetId` from explicit `overridePresetId`, or `matchApiPresetByBaseUrl(overrideBaseUrl)`, or `previous.guestPresetId`.
    - Updates `guestPresetProfiles[targetPresetId]` (and mirrors flat fields) with the fetched models and selected default roles.
  - `settingsService.ts` browser/local fallback mirrors `presetId` and `presetProfiles` cleanly inside `zipply_router_settings_v2` / `zipply_router_local_key_<presetId>`.

---

## 3. Native Anthropic Messages Protocol & Embeddings Guard

### 3.1 `anthropicProtocol.ts` (`src/main/agent/services/chat/anthropicProtocol.ts`)

Follows the same isolated module pattern as `completionsProtocol.ts` and `responsesProtocol.ts`.

- **Activation (`src/main/agent/services/chat/types.ts`, `ChatService.ts`)**:
  - `usesAnthropicApi(config)` returns `true` when `config?.apiMode === 'anthropic_messages'` or `/\/messages\/*$/.test(config?.baseUrl || '')`.
  - Endpoint URL: `baseUrl.endsWith('/messages') ? baseUrl : `${baseUrl}/messages``.
  - Request headers:
    - `Content-Type: application/json`
    - `Accept-Encoding: gzip, br`
    - `anthropic-version: 2023-06-01`
    - `x-api-key: config.apiKey.trim()` (when present; no conflicting `Authorization: Bearer` header on `anthropic_messages` calls).
- **Message & Tool Translation (`buildAnthropicBody`)**:
  - Extract leading `system` / `developer` messages into Anthropic's top-level `system` array (`[{ type: 'text', text, cache_control: { type: 'ephemeral' } }]`).
  - Map remaining `messages` to alternating `user` / `assistant` turns:
    - Merge consecutive `user` / `tool` entries into a single `user` turn with ordered content blocks (`text`, `image`, `tool_result`).
    - Convert OpenAI `image_url` data URIs (`data:<mediaType>;base64,<data>`) to `{ type: 'image', source: { type: 'base64', media_type, data } }`, and HTTP/HTTPS image URLs to `{ type: 'image', source: { type: 'url', url } }`.
    - Convert `role: 'tool'` messages into `{ type: 'tool_result', tool_use_id, content }`.
    - For `role: 'assistant'`: if `msg.anthropicBlocks?.length` is present (in-memory during the current agent run), emit those blocks verbatim so `thinking` + `signature` + `tool_use` pass Anthropic validation cleanly; otherwise reconstruct `text` and `tool_use` blocks from `content` and `tool_calls`.
  - Convert `OpenAiToolDefinition[]` to Anthropic `{ name, description, input_schema: parameters }` (adding `cache_control: { type: 'ephemeral' }` on the final tool definition when tools are provided) and set `tool_choice: { type: 'auto' }`.
  - **Reasoning / Extended Thinking**:
    - Map `config.reasoningEffort` (`low` → 2048, `medium` → 8192, `high` → 16384, `xhigh` → 24576, `max` → 32000) to `thinking: { type: 'enabled', budget_tokens }`.
    - Ensure `max_tokens` is always provided (default `16384`, or `Math.max(requestedMaxTokens, budget_tokens + 4096)` when `thinking` is enabled).
    - Omit `temperature` when `thinking` is enabled (Anthropic rejects custom temperature alongside extended thinking); otherwise clamp `temperature` to `[0, 1]`.
- **Response & SSE Stream Parsing (`parseAnthropicJson`, `parseAnthropicStream`)**:
  - Handle SSE event pairs (`event:` / `data:`):
    - `message_start`: extract initial usage (`input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`).
    - `content_block_start`: initialize block slot by `index` (`thinking`, `redacted_thinking`, `text`, `tool_use`).
    - `content_block_delta`:
      - `thinking_delta` → append to block & invoke `onReasoningChunk`
      - `signature_delta` → append to block `signature`
      - `text_delta` → append to block & invoke `onContentChunk`
      - `input_json_delta` → append `partial_json` & invoke `onToolCallChunk(id, name, delta, fullArgs)`
    - `content_block_stop`: parse completed `tool_use` JSON input safely (falling back to `{}` on invalid JSON only in stored block if needed, while keeping raw `argumentsJson` in `toolCalls`).
    - `message_delta`: record `stop_reason` and `usage.output_tokens`. Map `stop_reason === 'max_tokens'` to `status: 'incomplete', incompleteReason: 'max_output_tokens'`.
    - `error`: throw a clear `Error` with `event.error.message`.
  - Return `anthropicBlocks` on `ChatResponse` alongside `content`, `reasoningContent`, `toolCalls`, `usage`, `status`, `finishReason`, `incompleteReason`.
  - Total `promptTokens` = `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`; `totalTokens = promptTokens + output_tokens`.
- **In-Memory Run Preservation (`ContextCompactor.ts`, `messageSanitizer.ts`, `AgentRunner.ts`)**:
  - Add `anthropicBlocks?: readonly AnthropicContentBlock[]` to `OpenAiMessage` and `ChatResponse`.
  - Preserve `anthropicBlocks` in `AgentRunner.ts` (for `interimMsg`, `pushInterimAssistant`, and tool-call assistant turns) and `messageSanitizer.ts` (`keepAnthropicBlocks = usesAnthropicApi(config)`).
  - Strip `anthropicBlocks` alongside `responsesOutput` in `AgentRunner.ts`'s `toSavedHistory` before persisting conversation history.

### 3.2 Model Import (`/models`) & Embeddings Guard

- **`ProviderSettings.importGuestModels` & IPC (`src/main/index.ts`, `src/preload/index.ts`, `src/preload/index.d.ts`, `settingsService.ts`)**:
  - Accept optional `presetId` parameter alongside `baseUrl`, `apiKey`, `mode`.
  - When `resolvePresetAuthScheme(targetPresetId, targetApiMode) === 'anthropic_x_api_key'`, send `x-api-key` + `anthropic-version: 2023-06-01` (instead of `Authorization: Bearer`) to `GET <baseUrl>/models`.
  - Enrich imported Anthropic model entries (and known preset entries) with fallback `context_length` / `reasoning_levels` when `/models` omits them.
- **`EmbeddingProvider.ts` & `ProviderSettings.getChatConfig`**:
  - Include `presetId` on `ChatConfig`.
  - In `EmbeddingProvider.getUnavailableReason`: if `config.authMode === 'guest'`, resolve `effectivePresetId = config.presetId ?? matchApiPresetByBaseUrl(config.baseUrl)`. If `config.apiMode === 'anthropic_messages'` or `getApiPreset(effectivePresetId).supportsEmbeddings === false` (Anthropic, DeepSeek, xAI, Groq, Cerebras, Moonshot), return a clear diagnostic message (`Провайдер <Label> не поддерживает API эмбеддингов — используется текстовый поиск по коду.`) instead of sending failing `/embeddings` HTTP requests.

---

## 4. UI Design (Settings & Auth Gate)

### 4.1 Settings (`src/renderer/index.html`, `src/renderer/src/settings/sections/providers-models.ts`, `src/renderer/src/settings/settings-controls.ts`, `src/renderer/src/assets/settings-view.css`)

- Extend `bindCustomSelect` (`settings-controls.ts`) with optional `group?: string` headers (rendered as non-selectable `.zipply-dropdown-group` headings inside `.zipply-dropdown-menu`) while preserving keyboard navigation over `[role="option"]`.
- Inside `#settings-guest-connection-card`:
  - Add a new row at the top: **«Пресет API»** with `.zipply-select#settings-router-preset-select` containing the 15 presets grouped into `Прямые провайдеры`, `Роутеры и облака`, `Локальные`, plus `Свой URL`.
  - Presets that already have a saved key (`hasKey === true`) display a subtle `Ключ` badge inside the dropdown option.
  - Keep **«Адрес сервера (Base URL)»** visible and editable below the preset selector. Editing Base URL manually updates the selected preset automatically (`matchApiPresetByBaseUrl`, switching to `custom` if custom URL).
  - Add a third segment button inside `[data-setting="apiMode"]`:
    - `Chat Completions` (`chat_completions`)
    - `Responses` (`responses`)
    - `Anthropic` (`anthropic_messages`)
  - Show/enable only the `supportedApiModes` for the active preset (hidden/disabled cleanly when unsupported; e.g., Anthropic shows only `Anthropic`, DeepSeek/Groq/Gemini/etc. show `Chat Completions`, OpenAI/OpenRouter/xAI/Ollama show `Chat Completions` + `Responses`, `Свой URL` shows all three).
  - Keep an in-memory draft map per `presetId` while the Settings view is open so switching between presets before clicking «Сохранить» preserves unsaved edits (`apiKey`, `baseUrl`, `apiMode`, models).
  - Update key input `placeholder` from the preset's `keyPlaceholder` and display a compact hint under `#settings-model-embedding-row` (`#settings-model-embedding-note`) when the active preset has `supportsEmbeddings === false`.
  - Keep existing `.zipply-select` model selectors, `formatModelDisplayName`/`resolveModelBrand` brand matching, and the `"Указать ID вручную…"` fallback intact, populating preset starter models when `/models` has not been imported yet.

### 4.2 Auth Gate (`src/renderer/index.html`, `src/renderer/src/auth-gate.ts`, `src/renderer/src/assets/auth-gate.css`)

- Inside `#auth-gate-guest-form`, add a compact `.zipply-select#auth-guest-preset-select` (**«Провайдер»**) right above `Base URL`.
- Selecting a preset fills `Base URL`, updates `API-ключ` placeholder (`sk-ant-...`, `sk-or-v1-...`, etc.) and sets the recommended default model ID in `#auth-guest-model` (unless the user already typed a custom model for that edit, or cleanly updating when switching presets).
- Submitting `#auth-gate-guest-form` sends `{ authMode: 'guest', presetId, baseUrl, apiMode: preset.defaultApiMode, model, apiKey }`.
- In `auth-gate.css`: allow `.auth-gate-stage` overflow visibility once a pane transition completes (or toggle `.auth-gate-stage[data-dropdown-open="true"]`) so `#auth-guest-preset-select` dropdown menu is never clipped, while keeping `overflow: clip` during stage height animations and strictly respecting `0.4px` outlines and `clip-path` motion rules from `DESIGN.md`.

### 4.3 Documentation & Testing

- Update `DESIGN.md` section on «Провайдер и модели» / auth gate to reflect the 15 API presets, per-preset credential profiles, and native Anthropic Messages support.
- Tests:
  - `tests/api-presets.test.cjs`: verify 15 unique presets + `custom`, URL matching, auth scheme resolution, starter models.
  - `tests/provider-settings.test.cjs`: verify per-preset profile isolation (switching OpenRouter ↔ OpenAI ↔ Anthropic preserves keys & models), legacy migration, `custom` origin-change reset, and Anthropic `importGuestModels` headers (`x-api-key`, `anthropic-version`).
  - `tests/anthropic-protocol.test.cjs`: verify `buildAnthropicBody` (`system`, multimodal `image`, `tool_use` / `tool_result`, `thinking` budget & `max_tokens`, `anthropicBlocks` signature preservation), `parseAnthropicJson`, `parseAnthropicStream` (`thinking_delta`, `signature_delta`, `text_delta`, `input_json_delta`, `message_delta`, `max_tokens` incomplete status), and `AgentRunner` history stripping.
  - `tests/code-context-vectorization.test.cjs` / `EmbeddingProvider`: verify graceful diagnostic when preset has `supportsEmbeddings: false`.
  - `tests/settings-overhaul.test.cjs` & `tests/e2e/electron-oauth-guest.test.cjs`: verify preset dropdown UI in Settings and Auth Gate (`#settings-router-preset-select`, `#auth-guest-preset-select`), segment availability, and saved profile persistence.
